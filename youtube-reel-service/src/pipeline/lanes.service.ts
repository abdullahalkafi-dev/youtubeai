import { Inject, Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { errMsg } from '../common/errors';
import { parseIsoDuration, truncate } from '../common/text';
import { AppConfig, CONFIG } from '../config/config';
import { ReelCampaign, ReelCampaignDocument, ReelTrack } from '../db/schemas/reel-campaign.schema';
import { ReelMoment, ReelMomentDocument } from '../db/schemas/reel-moment.schema';
import { ReelSetting, ReelSettingDocument } from '../db/schemas/reel-misc.schema';
import { ReelSource, ReelSourceDocument } from '../db/schemas/reel-source.schema';
import { Reel, ReelDocument } from '../db/schemas/reel.schema';
import { SourceVideo, SourceVideoDocument } from '../db/schemas/shared.readonly';
import { MINING_VERSION } from '../prompts/mining.prompt';
import { QueueService } from '../queue/queue.service';
import { CampaignRunnerService } from './campaign-runner.service';
import { DEFAULT_INTEREST_WEIGHT, hotBrief, HotGroup, isRelaxedCampaign, pickHotBackup, planHotDay } from './hot';
import { bankBrief, entityOf, FRESH_LANE_REELS, freshBrief, isSourceable, LaneVideo, needsAnalysis, newsRetryBrief, newsRetryPicks, pickBackup, pickBank, pickFresh, STOCK_TARGET } from './lanes';
import { freeDiskGb } from './media';
import { nyDate } from '../common/time';
import { matchTrend, SignalsService } from './signals.service';
import { StoryFactsService } from './story-facts.service';
import { isStrongMoment } from '../publishing/story-score';
import { campaignLength, momentsPerReelFor } from './reel-length';

const UPLOAD_CHECK_EVERY_MS = 45 * 60_000;
/** A long video gets its same-day "news" reel when it is analyzed within this many hours of going up. */
export const NEWS_WINDOW_HOURS = 36;
export const NEWS_REELS = 1;
/** A new video's reel is tried at most this many times: once on the video alone, then once with related older videos (newsRetryPicks). */
export const NEWS_TRIES = 2;
const MAX_KICKS_PER_CHECK = 4;
/** Videos mined to nothing get this many more passes (the miner is not deterministic: a 17-minute video with 4,800 views once gave zero moments). */
const MAX_REMINES_PER_CHECK = 2;

/**
 * The footage-first lanes of the daily run: reels from videos uploaded in the last 30 days ("fresh") and from the best of the older
 * content ("bank"), plus keeping new uploads analyzed so their reels can be made the same day. The topic lanes (main, explore) stay in
 * DailyService; these never depend on the archive containing a topic.
 */
@Injectable()
export class LanesService {
  private readonly logger = new Logger(LanesService.name);

  constructor(
    @Inject(CONFIG) private readonly cfg: AppConfig,
    @InjectModel(ReelCampaign.name) private readonly campaigns: Model<ReelCampaignDocument>,
    @InjectModel(ReelMoment.name) private readonly moments: Model<ReelMomentDocument>,
    @InjectModel(ReelSource.name) private readonly sources: Model<ReelSourceDocument>,
    @InjectModel(Reel.name) private readonly reels: Model<ReelDocument>,
    @InjectModel(SourceVideo.name) private readonly videos: Model<SourceVideoDocument>,
    @InjectModel(ReelSetting.name) private readonly settings: Model<ReelSettingDocument>,
    private readonly runner: CampaignRunnerService,
    private readonly queues: QueueService,
    private readonly signals: SignalsService,
    private readonly story: StoryFactsService,
  ) {}

  /** The channel's public long videos with what we know about their analysis and footage. */
  async catalog(channelId: Types.ObjectId): Promise<LaneVideo[]> {
    const docs = await this.videos
      .find({ channelId, privacyStatus: 'public', deletedAt: null, deletedFromYoutube: { $ne: true } })
      .select('youtubeId title publishedAt viewCount duration durationSeconds liveBroadcastContent')
      .lean();
    const now = new Date();
    const rows = docs.filter((d) => d.youtubeId && isSourceable(d, now));
    const ready = new Set(
      (await this.sources.find({ stage: 'ready', minedVersion: MINING_VERSION, youtubeId: { $in: rows.map((r) => r.youtubeId) } }).select('youtubeId').lean()).map((s) => s.youtubeId),
    );
    const stats = await this.moments.aggregate<{ _id: string; strong: number; used: number }>([
      { $match: { channelId, promptVersion: MINING_VERSION } },
      {
        $group: {
          _id: '$youtubeId',
          strong: { $sum: { $cond: [{ $and: [{ $eq: ['$status', 'unused'] }, { $gte: ['$standalone', 8] }, { $gte: ['$intensity', 7] }] }, 1, 0] } },
          used: { $sum: { $cond: [{ $eq: ['$status', 'used'] }, 1, 0] } },
        },
      },
    ]);
    const byYt = new Map(stats.map((s) => [s._id, s]));
    if (this.story.enabled) await this.countStories(channelId, byYt);
    // who each video is about, and how much of the channel's own last-3-day traffic that person has (demand the reels should follow)
    let entities: Array<{ key: string; names: string[] }> = [];
    let trends: Awaited<ReturnType<SignalsService['trends']>> = [];
    const share = new Map<string, number>();
    try {
      trends = await this.signals.trends(channelId).catch(() => []);
      entities = await this.signals.entityKeys(channelId);
      for (const e of (await this.signals.latest(channelId))?.own?.byEntity ?? []) share.set(e.key, e.share3d);
    } catch (err) {
      this.logger.warn(`Demand signals unavailable for the lanes: ${errMsg(err)}`);
    }
    return rows.map((d) => {
      const entity = entityOf(d.title ?? '', entities);
      return {
        youtubeId: d.youtubeId,
        videoId: String(d._id),
        title: d.title ?? '',
        publishedAt: d.publishedAt ? new Date(d.publishedAt) : null,
        views: d.viewCount ?? 0,
        durationSec: d.durationSeconds || parseIsoDuration(d.duration),
        analyzed: ready.has(d.youtubeId),
        strongMoments: byYt.get(d.youtubeId)?.strong ?? 0,
        usedMoments: byYt.get(d.youtubeId)?.used ?? 0,
        entity,
        demand: entity ? share.get(entity) ?? 0 : 0,
        // a current trend about this person (a normal-view video on a trending topic is still hot)
        trend: entity && trends.length ? matchTrend({ keywords: [], entity }, trends).match : 0,
      };
    });
  }

  /**
   * Story mode: a video's strong moments are its unused true stories (story-score.ts), not the miner's taste marks: of the 822 moments those
   * marks called strong, 461 were talk. A video whose moments are not labelled yet keeps the old count.
   */
  private async countStories(channelId: Types.ObjectId, byYt: Map<string, { _id: string; strong: number; used: number }>) {
    const model = await this.story.model(channelId);
    const rows = await this.moments.find({ channelId, promptVersion: MINING_VERSION, status: 'unused', facts: { $exists: true } }).select('youtubeId facts').lean();
    const strong = new Map<string, number>();
    for (const m of rows) strong.set(m.youtubeId, (strong.get(m.youtubeId) ?? 0) + (m.facts && isStrongMoment(m.facts, model) ? 1 : 0));
    for (const [yt, n] of strong) byYt.set(yt, { _id: yt, used: byYt.get(yt)?.used ?? 0, strong: n });
  }

  /**
   * Creates today's footage-first campaigns (idempotent per day and lane): "fresh" always when there is a recent video, "bank" only when
   * the stock of finished unposted reels is below STOCK_TARGET. Returns what was created.
   */
  async createForDay(
    channelId: Types.ObjectId,
    date: string,
    userId: Types.ObjectId,
    opts: { reels?: number; bank?: boolean } = {},
  ): Promise<Array<{ track: ReelTrack; campaignId: string; videos: string[] }>> {
    const made: Array<{ track: ReelTrack; campaignId: string; videos: string[] }> = [];
    const catalog = await this.catalog(channelId);
    const now = new Date();

    // the videos this lane used on the last two days sit out today (Oct 26 - Nov 4 it took the same 2-3 Diddy videos day after day)
    const recent = await this.campaigns
      .find({ channelId, origin: 'daily', track: 'fresh', dailyDate: { $lt: date }, createdAt: { $gte: new Date(now.getTime() - 3 * 86_400_000) } })
      .select('settings.seedVideoIds')
      .lean();
    const rested = new Set(recent.flatMap((c) => c.settings?.seedVideoIds ?? []));
    const fresh = pickFresh(catalog, now, 3, rested);
    const one = await this.createLane(channelId, date, userId, 'fresh', fresh, freshBrief(fresh), opts.reels ?? FRESH_LANE_REELS, 'new videos');
    if (one) made.push(one);
    if (opts.bank === false) return made;
    const stock = await this.reels.countDocuments({ channelId, status: 'todo' });
    if (stock < STOCK_TARGET) {
      const picks = pickBank(catalog, now, 3);
      const two = await this.createLane(channelId, date, userId, 'bank', picks, bankBrief(picks), 3, 'best of the older videos');
      if (two) made.push(two);
    }
    return made;
  }

  /**
   * The day's backup (see DailyService.superviseDay): one campaign from the analyzed videos with the most strong unused footage, leaving
   * out the videos today's other lanes already used. Null when no video has enough strong footage left.
   */
  async backupForDay(channelId: Types.ObjectId, date: string, userId: Types.ObjectId, reels: number) {
    const today = await this.campaigns.find({ channelId, origin: 'daily', dailyDate: date }).select('status sources.youtubeId settings.seedVideoIds').lean();
    const idsOf = (list: typeof today) => new Set(list.flatMap((c) => [...(c.settings?.seedVideoIds ?? []), ...(c.sources ?? []).map((s) => s.youtubeId)]));
    const catalog = await this.catalog(channelId);
    // hot mode: the newest videos first, even when today already used them (only a failed campaign's videos are left out, they would fail again)
    const picks = this.cfg.REEL_HOT_MODE ? pickHotBackup(catalog, idsOf(today.filter((c) => c.status === 'failed')), new Date(), 3, (await this.hotSettings(channelId)).interestWeight) : pickBackup(catalog, idsOf(today), 3);
    return this.createLane(channelId, date, userId, 'best', picks, bankBrief(picks), Math.max(1, Math.min(5, reels)), 'strongest footage');
  }

  /**
   * Same-day reel from a new long video (Nov 13 audit: 69% of a reel's 7-day views come in its first 24 h and the news is hottest the
   * day the long video goes up, but a new video could wait days for a topic run to pick it). Every long video that went up in the last
   * NEWS_WINDOW_HOURS and is analyzed gets ONE "news" campaign of NEWS_REELS reel, once per video. Called from the 10-minute tick.
   */
  async newsReels(now = new Date()) {
    if (!this.cfg.REELS_ENABLED) return [];
    if (freeDiskGb(this.cfg.REEL_WORK_DIR) < this.cfg.REEL_MIN_FREE_DISK_GB) return [];
    const made: Array<{ campaignId: string; youtubeId: string }> = [];
    for (const channelId of (await this.campaigns.distinct('channelId')) as Types.ObjectId[]) {
      const since = now.getTime() - NEWS_WINDOW_HOURS * 3_600_000;
      const catalog = await this.catalog(channelId);
      const fresh = catalog.filter((v) => v.analyzed && v.publishedAt && v.publishedAt.getTime() >= since && v.publishedAt.getTime() <= now.getTime());
      if (!fresh.length) continue;
      const owner = await this.campaigns.db.collection('channels').findOne({ _id: channelId }, { projection: { userId: 1 } });
      const userId = (owner?.userId as Types.ObjectId) ?? channelId;
      for (const v of fresh) {
        const tries = await this.campaigns.find({ channelId, track: 'news', 'settings.seedVideoIds.0': v.youtubeId }).sort({ createdAt: 1 }).select('status settings.seedVideoIds').lean();
        if (!tries.length) {
          // hot mode: straight to the new video plus the related videos the audience is watching (a single video failed the critic 4 of 6 times)
          const related = this.cfg.REEL_HOT_MODE ? newsRetryPicks(v, catalog, 2, now) : [];
          const one = related.length
            ? await this.createLane(channelId, nyDate(now), userId, 'news', related, newsRetryBrief(v, related.slice(1)), NEWS_REELS, 'new video today')
            : await this.createLane(channelId, nyDate(now), userId, 'news', [v], freshBrief([v]), NEWS_REELS, 'new video today');
          if (one) made.push({ campaignId: one.campaignId, youtubeId: v.youtubeId });
          continue;
        }
        // one second try when a single-video first try made nothing: the new video plus videos about the same person
        if (tries.length >= NEWS_TRIES || tries[0].status !== 'failed' || (tries[0].settings?.seedVideoIds?.length ?? 1) > 1) continue;
        const picks = newsRetryPicks(v, catalog, 2, now);
        if (!picks.length) continue;
        const two = await this.createLane(channelId, nyDate(now), userId, 'news', picks, newsRetryBrief(v, picks.slice(1)), NEWS_REELS, 'new video today, 2nd try');
        if (two) made.push({ campaignId: two.campaignId, youtubeId: v.youtubeId });
      }
    }
    return made;
  }

  /** Creates one footage-first campaign for the day (idempotent per day and track). */
  private async createLane(channelId: Types.ObjectId, date: string, userId: Types.ObjectId, track: 'fresh' | 'bank' | 'best' | 'news', picks: LaneVideo[], brief: string, reels: number, tag: string, many = false) {
    if (!picks.length) return null;
    // one lane per day and track; a news reel is one per new video, and the hot campaigns are several a day (checked by the callers)
    if (track !== 'news' && !many && (await this.campaigns.exists({ channelId, origin: 'daily', dailyDate: date, track }))) return null;
    const label = new Date(`${date}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
    // a campaign on a video under 7 days old uses the relaxed opening rules, unless the self-check turned them off (hotCheck)
    const relaxed = this.cfg.REEL_HOT_MODE && isRelaxedCampaign(picks, new Date()) && (await this.hotSettings(channelId)).relaxedEnabled;
    const campaign = await this.campaigns.create({
      channelId,
      userId,
      origin: 'daily',
      dailyDate: date,
      track,
      parentCampaignId: null,
      name: truncate(`Daily ${label} (${tag}): ${picks[0].title}`, 80),
      brief,
      status: 'queued',
      settings: { targetReels: reels, ...campaignLength(this.cfg), allowCrossVideo: true, templateName: 'default', seedVideoIds: picks.map((p) => p.youtubeId), lane: track, ...(many ? { hot: true } : {}), ...(relaxed ? { relaxed: true } : {}) },
      progress: { stage: 'queued', message: `Daily ${tag} — starting` },
      log: [{ at: new Date(), level: 'info', msg: `Daily ${track} lane for ${date}: ${picks.map((p) => p.title).join(' | ')}` }],
    });
    await this.queues.campaign('research', String(campaign._id));
    this.logger.log(`Daily ${date}: ${track} lane campaign ${campaign._id} (${picks.length} video(s), ${reels} reels)`);
    return { track: track as ReelTrack, campaignId: String(campaign._id), videos: picks.map((p) => p.youtubeId) };
  }

  /** What the self-check of the new-video system says (hotCheck): are relaxed opening rules on, and how much do views count. */
  async hotSettings(channelId: Types.ObjectId): Promise<{ relaxedEnabled: boolean; interestWeight: number }> {
    try {
      const doc = await this.settings.findOne({ key: `hot-check:${channelId}` }).lean();
      const v = doc?.value as { relaxedEnabled?: boolean; interestWeight?: number } | undefined;
      return { relaxedEnabled: v?.relaxedEnabled !== false, interestWeight: typeof v?.interestWeight === 'number' ? v.interestWeight : DEFAULT_INTEREST_WEIGHT };
    } catch {
      return { relaxedEnabled: true, interestWeight: DEFAULT_INTEREST_WEIGHT };
    }
  }

  /**
   * The hot allocation of the daily run (pipeline/hot.ts): the newest videos get the day's reels first. Two of the `target` reels always
   * come from hot videos (the new-video lane's `newsReels` count), a third too when something is strongly hot; one footage-first
   * campaign is made per hot group. Nothing is created when the hot videos hold too little strong footage (the day then runs the old
   * way), or when hot campaigns already exist today (a retried run does not duplicate them).
   */
  async hotForDay(channelId: Types.ObjectId, date: string, userId: Types.ObjectId, input: { target: number; newsReels: number }) {
    type Made = { campaignId: string; name: string; reels: number; videos: string[]; entity: string | null };
    const none = { groups: [] as HotGroup[], campaigns: [] as Made[], reels: 0 };
    if (!this.cfg.REELS_ENABLED || input.target <= 0) return none;
    const existing = await this.campaigns.find({ channelId, origin: 'daily', dailyDate: date, 'settings.hot': true }).select('name settings.targetReels settings.seedVideoIds').lean();
    if (existing.length) {
      return {
        groups: [] as HotGroup[],
        campaigns: existing.map((c) => ({ campaignId: String(c._id), name: c.name, reels: c.settings.targetReels, videos: c.settings.seedVideoIds ?? [], entity: null })),
        reels: existing.reduce((a, c) => a + (c.settings.targetReels ?? 0), 0),
      };
    }
    const { groups } = planHotDay(await this.catalog(channelId), new Date(), { ...input, interestWeight: (await this.hotSettings(channelId)).interestWeight, momentsPerReel: momentsPerReelFor(campaignLength(this.cfg).finalMaxSec) });
    const campaigns: Made[] = [];
    for (const g of groups) {
      const made = await this.createLane(channelId, date, userId, 'fresh', g.videos, hotBrief(g), g.reels, 'newest videos', true);
      if (made) campaigns.push({ campaignId: made.campaignId, name: g.videos[0].title, reels: g.reels, videos: made.videos, entity: g.key === g.videos[0].youtubeId ? null : g.key });
    }
    return { groups, campaigns, reels: campaigns.reduce((a, c) => a + c.reels, 0) };
  }

  /** What the hot allocation would do right now, without creating anything. */
  async hotPreview(channelId: Types.ObjectId, target: number, newsReels = 0) {
    const settings = await this.hotSettings(channelId);
    const day = planHotDay(await this.catalog(channelId), new Date(), { target, newsReels, interestWeight: settings.interestWeight, momentsPerReel: momentsPerReelFor(campaignLength(this.cfg).finalMaxSec) });
    return { ...day, settings };
  }

  /** Videos become reel material: anything published in the last 30 days that is not downloaded yet is queued, the most-watched first. */
  async analyzeNewUploads(force = false): Promise<number> {
    if (!this.cfg.REELS_ENABLED) return 0;
    if (freeDiskGb(this.cfg.REEL_WORK_DIR) < this.cfg.REEL_MIN_FREE_DISK_GB) return 0;
    const key = 'lanes:uploads';
    const last = await this.settings.findOne({ key }).lean();
    if (!force && last?.value?.at && Date.now() - new Date(last.value.at).getTime() < UPLOAD_CHECK_EVERY_MS) return 0;
    await this.settings.updateOne({ key }, { $set: { value: { at: new Date() } } }, { upsert: true });

    let kicked = 0;
    for (const id of (await this.campaigns.distinct('channelId')) as Types.ObjectId[]) {
      try {
        const cat = await this.catalog(id);
        const known = new Set((await this.sources.find({ youtubeId: { $in: cat.map((c) => c.youtubeId) } }).select('youtubeId').lean()).map((s) => s.youtubeId));
        const todo = needsAnalysis(cat, known, new Date()).slice(0, MAX_KICKS_PER_CHECK - kicked);
        for (const yt of todo) {
          const v = cat.find((c) => c.youtubeId === yt)!;
          await this.runner.kickSource({ youtubeId: v.youtubeId, videoId: v.videoId, title: v.title }, id);
          kicked++;
          this.logger.log(`New upload "${truncate(v.title, 70)}" queued for analysis`);
        }
        const empty = await this.sources.find({ channelId: id, kind: 'youtube', stage: 'ready', momentCount: 0, remined: { $ne: true } }).select('youtubeId title').limit(MAX_REMINES_PER_CHECK).lean();
        for (const e of empty) {
          await this.sources.updateOne({ youtubeId: e.youtubeId }, { $set: { minedVersion: null, transcriptReady: false, remined: true } });
          await this.queues.analyze(e.youtubeId);
          kicked++;
          this.logger.log(`"${truncate(e.title ?? e.youtubeId, 70)}" gave no reel moments: mining it once more`);
        }
      } catch (err) {
        this.logger.warn(`New-upload check for channel ${id} failed: ${errMsg(err)}`);
      }
    }
    return kicked;
  }
}
