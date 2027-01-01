import { Inject, Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { AiService, UsageSink } from '../ai/ai.service';
import { errMsg } from '../common/errors';
import { AppConfig, CONFIG } from '../config/config';
import { ReelMoment, ReelMomentDocument } from '../db/schemas/reel-moment.schema';
import { ReelSetting, ReelSettingDocument } from '../db/schemas/reel-misc.schema';
import { ReelTranscript, ReelTranscriptDocument } from '../db/schemas/reel-transcript.schema';
import { Reel, ReelDocument } from '../db/schemas/reel.schema';
import { buildFactsUser, FACTS_SYSTEM, FACTS_VERSION, FactsInput, FactsSchema, firstSentence } from '../prompts/facts.prompt';
import { DEFAULT_STORY_MODEL, StoryFacts, StoryModel } from '../publishing/story-score';

const BATCH = 6;
const WIDTH = 6;
/** Labelled per 10-minute tick at most: the whole bank (about 2,700 moments) is done within a few hours of switching it on. */
export const MOMENTS_PER_TICK = 180;
export const REELS_PER_TICK = 60;

export const storyModelKey = (channelId: Types.ObjectId | string) => `story-model:${channelId}`;

/** Reads the facts of moments and reels (publishing/story-score.ts) and keeps them on the record, once per text. */
@Injectable()
export class StoryFactsService {
  private readonly logger = new Logger(StoryFactsService.name);

  constructor(
    @Inject(CONFIG) private readonly cfg: AppConfig,
    private readonly ai: AiService,
    @InjectModel(ReelMoment.name) private readonly moments: Model<ReelMomentDocument>,
    @InjectModel(ReelTranscript.name) private readonly transcripts: Model<ReelTranscriptDocument>,
    @InjectModel(Reel.name) private readonly reels: Model<ReelDocument>,
    @InjectModel(ReelSetting.name) private readonly settings: Model<ReelSettingDocument>,
  ) {}

  get enabled() {
    return this.cfg.REEL_STORY_MODE;
  }

  /** The points in use: the channel's last good fit, or the audit's. */
  async model(channelId: Types.ObjectId | string): Promise<StoryModel> {
    const v = (await this.settings.findOne({ key: storyModelKey(channelId) }).lean())?.value as (StoryModel & { version?: string }) | undefined;
    return v?.weights && v.version === FACTS_VERSION ? v : DEFAULT_STORY_MODEL;
  }

  /** Facts by id. A batch that fails is left out (the caller goes on without them); never throws. */
  async label(items: FactsInput[], usage?: UsageSink): Promise<Map<string, StoryFacts>> {
    const out = new Map<string, StoryFacts>();
    const wanted = new Set(items.map((x) => x.id));
    const batches: FactsInput[][] = [];
    for (let i = 0; i < items.length; i += BATCH) batches.push(items.slice(i, i + BATCH));
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.min(WIDTH, batches.length) }, async () => {
        while (next < batches.length) {
          const b = batches[next++];
          try {
            const res = await this.ai.generateJson({ task: 'story-facts', tier: 'fast', reasoningEffort: 'low', system: FACTS_SYSTEM, user: buildFactsUser(b), schema: FactsSchema, schemaName: 'facts', usage });
            for (const { id, ...facts } of res.items) if (wanted.has(id)) out.set(id, facts);
          } catch (err) {
            this.logger.warn(`Story facts failed for ${b.length} text(s): ${errMsg(err)}`);
          }
        }
      }),
    );
    return out;
  }

  /** Labels what has no facts yet, newest first, so today's material is ready first. Called from the 10-minute tick. */
  async backfill(momentLimit = MOMENTS_PER_TICK, reelLimit = REELS_PER_TICK): Promise<{ moments: number; reels: number }> {
    if (!this.enabled) return { moments: 0, reels: 0 };
    const reels = await this.reels
      .find({ factsVersion: { $ne: FACTS_VERSION }, status: { $in: ['todo', 'posted'] }, 'clips.0': { $exists: true } })
      .sort({ createdAt: -1 })
      .limit(reelLimit)
      .select('hookText clips.text')
      .lean();
    const rf = await this.label(reels.map((r) => ({ id: String(r._id), firstSentence: r.hookText ?? '', text: r.clips.map((c) => c.text).join(' … ') })));
    for (const [id, facts] of rf) await this.reels.updateOne({ _id: id }, { $set: { facts, factsVersion: FACTS_VERSION } }, { timestamps: false });

    const rows = await this.moments.find({ factsVersion: { $ne: FACTS_VERSION }, status: 'unused' }).sort({ _id: -1 }).limit(momentLimit).select('youtubeId startLine endLine').lean();
    const mf = await this.labelMoments(rows);
    if (rf.size || mf.size) this.logger.log(`Story facts: ${mf.size} moment(s) and ${rf.size} reel(s) labelled`);
    return { moments: mf.size, reels: rf.size };
  }

  /** Labels these moments from their transcript and keeps the facts on them. Also called by the composer, so a video mined minutes ago is scored too. */
  async labelMoments(rows: Array<{ _id: unknown; youtubeId: string; startLine: number; endLine: number }>, usage?: UsageSink): Promise<Map<string, StoryFacts>> {
    const lines = new Map<string, Array<{ t: string }>>();
    for (const yt of new Set(rows.map((m) => m.youtubeId))) lines.set(yt, (await this.transcripts.findOne({ youtubeId: yt }).select('lines').lean())?.lines ?? []);
    const texts = rows.map((m) => ({ id: String(m._id), text: (lines.get(m.youtubeId) ?? []).slice(m.startLine, m.endLine + 1).map((l) => l.t).join(' ') })).filter((x) => x.text);
    const mf = await this.label(texts.map((x) => ({ ...x, firstSentence: firstSentence(x.text) })), usage);
    for (const [id, facts] of mf) await this.moments.updateOne({ _id: id }, { $set: { facts, factsVersion: FACTS_VERSION } }, { timestamps: false });
    return mf;
  }
}
