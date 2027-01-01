import { ConflictException, Inject, Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { AiService } from '../ai/ai.service';
import { errMsg } from '../common/errors';
import { truncate } from '../common/text';
import { DAILY_TZ, nyDate } from '../common/time';
import { AppConfig, CONFIG } from '../config/config';
import { ReelCampaign, ReelCampaignDocument, TERMINAL_CAMPAIGN_STATUSES } from '../db/schemas/reel-campaign.schema';
import { ReelDailyRun, ReelDailyRunDocument } from '../db/schemas/reel-daily-run.schema';
import { ReelSetting, ReelSettingDocument } from '../db/schemas/reel-misc.schema';
import { buildDailyTopicUser, DAILY_TOPIC_SYSTEM, DailyTopicResult, DailyTopicSchema } from '../prompts/daily-topic.prompt';
import { AnalyticsService } from '../publishing/analytics.service';
import { DEFAULT_SLOTS, freeSlots, lockAt, slot12 } from '../publishing/auto-plan';
import { LearningService } from '../publishing/learning.service';
import { OrchestratorService } from '../queue/orchestrator.service';
import { QueueService } from '../queue/queue.service';
import { BrainCandidate, CandidateEvidence, entityPattern, MAX_FALLBACKS, MIN_MAIN_MOMENTS, pickAnchors, scoreCandidate, ScoredCandidate, selectPortfolio } from './daily-brain';
import { freeDiskGb } from './media';
import { LanesService } from './lanes.service';
import { needsEarlyBackup } from './lanes';
import { isBrandEntity, PillarService } from './pillars.service';
import { matchTrend, SignalsService, TREND_USABLE_HOURS, velocityShareFor } from './signals.service';
import { campaignLength } from './reel-length';

export { DAILY_TZ, nyDate };
export const DAILY_HOUR = 4;
/** Reels asked of the two topic lanes (the new-video and best-of-old lanes add to these). */
export const MAIN_TOPIC_REELS = 3;
export const EXPLORE_TOPIC_REELS = 2;
/** Reels a day should end with (the posting plan fills five slots); below this the day is topped up, then given a backup campaign. */
/** Before Nov 6 2026 the day aimed at 5 reels; now the target is cfg.REEL_DAILY_REELS (2). Kept as the old default for reference. */
export const DAILY_REEL_FLOOR = 5;
/** The reason of a run the client switched off (the posting plan reads it). */
export const PAUSED_BY_CLIENT = 'Paused by you';
export const NO_TOPIC_REASON = 'Not enough matching footage for any topic today';

/** Next 4:00 AM New York (handles daylight-saving changes: NY offsets are whole hours). */
export function nextDailyRun(from = new Date()): Date {
  const t = new Date(from);
  t.setUTCMinutes(0, 0, 0);
  for (let i = 0; i < 50; i++) {
    t.setUTCHours(t.getUTCHours() + 1);
    const hour = Number(t.toLocaleString('en-US', { timeZone: DAILY_TZ, hour: 'numeric', hour12: false }));
    if (hour % 24 === DAILY_HOUR) return new Date(t);
  }
  return new Date(from.getTime() + 86_400_000);
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export interface HealthNote {
  level: 'info' | 'warn' | 'error';
  code: string;
  message: string;
}

type RunTopic = NonNullable<ReelDailyRun['topic']>;

/**
 * The nightly automatic campaign. The model proposes topics; the Daily Brain (daily-brain.ts) scores them from fresh
 * signals (trends, the channel's own traffic, coverage, material) and splits the day: a main topic plus an explore topic.
 * Never publishes by itself (auto-publish is a separate, switchable service).
 */
@Injectable()
export class DailyService {
  private readonly logger = new Logger(DailyService.name);

  constructor(
    @Inject(CONFIG) private readonly cfg: AppConfig,
    @InjectModel(ReelCampaign.name) private readonly campaigns: Model<ReelCampaignDocument>,
    @InjectModel(ReelDailyRun.name) private readonly runs: Model<ReelDailyRunDocument>,
    @InjectModel(ReelSetting.name) private readonly settings: Model<ReelSettingDocument>,
    private readonly ai: AiService,
    private readonly analytics: AnalyticsService,
    private readonly queues: QueueService,
    private readonly pillars: PillarService,
    private readonly signals: SignalsService,
    private readonly learning: LearningService,
    private readonly lanes: LanesService,
    private readonly orchestrator: OrchestratorService,
  ) {}

  async isEnabled(channelId: string): Promise<boolean> {
    const s = await this.settings.findOne({ key: `daily:${channelId}` }).lean();
    return s?.value?.enabled ?? true;
  }

  async setEnabled(channelId: string, enabled: boolean) {
    await this.settings.updateOne({ key: `daily:${channelId}` }, { $set: { value: { enabled, updatedAt: new Date() } } }, { upsert: true });
  }

  /** Scheduled entry point (4 AM NY, and a 6 AM NY retry): every channel that uses Reels Studio. */
  async runScheduled() {
    if (!this.cfg.REELS_ENABLED) return;
    const ids = (await this.campaigns.distinct('channelId')) as Types.ObjectId[];
    for (const id of ids) {
      try {
        await this.runForChannel(String(id), 'schedule');
      } catch (err) {
        this.logger.warn(`Daily campaign for channel ${id} failed: ${errMsg(err)}`);
      }
    }
  }

  /** One run per channel per NY day. A failed day may be retried once; a manual run is allowed if the day had none or failed/skipped. */
  async runForChannel(channelId: string, trigger: 'schedule' | 'manual') {
    const date = nyDate();
    const cid = new Types.ObjectId(channelId);
    const existing = await this.runs.findOne({ channelId: cid, date });
    if (existing) {
      // "Run today now" also works when the day started but its main campaign has since failed or was deleted (nothing is being made).
      let mainGone = false;
      if (trigger === 'manual' && existing.status === 'started' && existing.campaignId) {
        const main = await this.campaigns.findById(existing.campaignId).setOptions({ withDeleted: true }).select('status deletedAt').lean();
        mainGone = !main || !!main.deletedAt || main.status === 'failed';
      }
      const retryable = existing.status === 'failed' || (trigger === 'manual' && existing.status === 'skipped') || mainGone;
      if (!retryable || existing.attempts >= 3) {
        if (trigger === 'manual') throw new ConflictException(existing.status === 'started' || existing.status === 'running' ? "Today's daily campaign has already started." : "Today's daily campaign can't be run again.");
        return existing;
      }
    }
    const run =
      existing ??
      (await this.runs.create({ channelId: cid, date, status: 'running', trigger }).catch(async (err) => {
        if (err?.code === 11000) return null; // another worker won the race
        throw err;
      }));
    if (!run) return null;
    if (existing) await this.runs.updateOne({ _id: run._id }, { $set: { status: 'running', trigger, reason: null, fallbacks: [], fallbackCount: 0, rescueExhausted: false }, $inc: { attempts: 1 } });

    const skip = async (reason: string, extra: Record<string, unknown> = {}) => {
      await this.runs.updateOne({ _id: run._id }, { $set: { status: 'skipped', reason, ...extra } });
      this.logger.log(`Daily ${date} for ${channelId}: skipped (${reason})`);
      return this.runs.findById(run._id).lean();
    };
    if (trigger === 'schedule' && !(await this.isEnabled(channelId))) {
      // A paused day still records what the brain WOULD have chosen, so its choices can be judged before it is switched on.
      const shadow = await this.shadowPick(cid, date);
      return skip(PAUSED_BY_CLIENT, shadow ?? {});
    }
    if (freeDiskGb(this.cfg.REEL_WORK_DIR) < this.cfg.REEL_MIN_FREE_DISK_GB) return skip('Server disk is almost full');

    try {
      // Hot videos first (pipeline/hot.ts): the newest videos get the day's reels; the topic brain below only fills what they cannot give.
      const hot = this.cfg.REEL_HOT_MODE ? await this.startHot(cid, date) : null;
      const remaining = hot ? Math.max(0, this.cfg.REEL_DAILY_REELS - hot.already) : this.cfg.REEL_DAILY_REELS;
      if (hot && remaining === 0) return this.finishHot(run._id, hot);
      const decision = await this.decide(cid, date);
      if (!decision.main) {
        // No topic has real footage today: the footage-first lanes still run, so the day is not left without reels.
        const owner = await this.campaigns.db.collection('channels').findOne({ _id: cid }, { projection: { userId: 1 } });
        if (!this.cfg.REEL_HOT_MODE) {
          await this.lanes
            .createForDay(cid, date, owner?.userId ?? cid, { reels: this.cfg.REEL_DAILY_REELS, bank: false })
            .catch((err) => this.logger.warn(`Daily ${date}: footage-first lanes failed: ${errMsg(err)}`));
        }
        if (hot && hot.campaigns.length) return this.finishHot(run._id, hot);
        return skip(NO_TOPIC_REASON, { candidates: decision.candidates, degraded: decision.degraded });
      }
      // The topic lanes are capped (the footage-first lanes below add to them): about three reels on the main topic and two on a second one.
      // The second ("explore") topic is off unless switched on: it failed 7 of 10 runs and its reels averaged the fewest views (Oct 30 audit).
      const { main } = decision;
      const explore = this.cfg.REEL_EXPLORE_ENABLED ? decision.explore : null;
      // The day makes REEL_DAILY_REELS reels (2 since Nov 6 2026), all on the main topic.
      const mainReels = Math.min(explore ? Math.min(decision.mainReels, MAIN_TOPIC_REELS) : MAIN_TOPIC_REELS, remaining);
      const exploreReels = explore ? Math.min(decision.exploreReels, EXPLORE_TOPIC_REELS) : 0;
      const label = new Date(`${date}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
      const owner = await this.campaigns.db.collection('channels').findOne({ _id: cid }, { projection: { userId: 1 } });
      const make = (t: ScoredCandidate, reels: number, track: 'main' | 'explore', parent?: Types.ObjectId) =>
        this.campaigns.create({
          channelId: cid,
          userId: owner?.userId ?? cid, // system-created on behalf of the channel owner
          origin: 'daily',
          dailyDate: date,
          track,
          parentCampaignId: parent ?? null,
          name: truncate(track === 'main' ? `Daily ${label}: ${t.c.name}` : `Daily ${label} (explore): ${t.c.name}`, 80),
          brief: t.c.brief,
          status: 'queued',
          // the videos holding the passages the topic was written from are always used (Nov 1-2: the passage existed, the search missed it)
          settings: { targetReels: Math.min(reels, this.cfg.REEL_MAX_REELS_PER_CAMPAIGN), ...campaignLength(this.cfg), allowCrossVideo: true, templateName: 'default', seedVideoIds: t.ev.anchors ?? [] },
          progress: { stage: 'queued', message: `Daily ${track === 'main' ? 'campaign' : 'explore part'} — starting research` },
          log: [{ at: new Date(), level: 'info', msg: `Daily ${track} topic for ${date}: ${t.c.why}` }],
        });
      const campaign = await make(main, mainReels, 'main');
      const child = explore ? await make(explore, exploreReels, 'explore', campaign._id) : null;
      if (child) await this.campaigns.updateOne({ _id: campaign._id }, { $set: { exploreCampaignId: child._id } });
      await this.queues.campaign('research', String(campaign._id));
      if (child) await this.queues.campaign('research', String(child._id));
      const topicOf = (t: ScoredCandidate): RunTopic => ({ name: t.c.name, brief: t.c.brief, why: t.c.why, signal: t.c.signal, keywords: t.c.keywords, pillar: t.c.pillar, entity: t.c.entity, score: t.score });
      await this.runs.updateOne(
        { _id: run._id },
        {
          $set: {
            status: 'started',
            topic: topicOf(main),
            exploreTopic: explore ? topicOf(explore) : null,
            evidence: { moments: main.ev.moments, videos: main.ev.videos, strongMoments: main.ev.strongMoments, minableVideos: main.ev.minableVideos },
            candidates: decision.candidates,
            degraded: decision.degraded,
            mainReels,
            exploreReels,
            campaignId: campaign._id,
            exploreCampaignId: child?._id ?? null,
          },
        },
      );
      // Footage-first lanes only while the day aims above the main topic's share (5 a day before Nov 6 2026). At 2 a day the main topic
      // makes them all; a short day is filled by the floor (top-up, then one backup campaign) in superviseDay.
      const lanes =
        !this.cfg.REEL_HOT_MODE && this.cfg.REEL_DAILY_REELS > mainReels
          ? await this.lanes.createForDay(cid, date, owner?.userId ?? cid).catch((err) => {
              this.logger.warn(`Daily ${date}: footage-first lanes failed: ${errMsg(err)}`);
              return [];
            })
          : [];
      this.logger.log(`Daily ${date} for ${channelId}: main "${main.c.name}" (${mainReels} reels, score ${main.score})${explore ? `, explore "${explore.c.name}" (${exploreReels} reels, ${explore.exploreScore})` : ''} → campaign ${campaign._id}${lanes.length ? `; lanes: ${lanes.map((l) => l.track).join(', ')}` : ''}`);
      if (!hot?.campaigns.length) await this.earlyBackup(run._id, cid, date, owner?.userId ?? cid).catch((err) => this.logger.warn(`Daily ${date}: early backup failed: ${errMsg(err)}`));
      return this.runs.findById(run._id).lean();
    } catch (err) {
      await this.runs.updateOne({ _id: run._id }, { $set: { status: 'failed', reason: errMsg(err).slice(0, 300) } });
      throw err;
    }
  }

  // ------------------------------------------------------------------ plan B: a failed main topic is replaced the same day

  /**
   * Looks at today's run of every channel. When the MAIN campaign has failed (typically: the host's footage did not say what the topic
   * needed), the next-best candidate of the same run takes its place INSIDE THE SAME CARD, up to MAX_FALLBACKS times.
   * Cheap (one indexed query); called from the 10-minute maintenance tick.
   */
  async rescue() {
    if (!this.cfg.REELS_ENABLED) return;
    const date = nyDate();
    const runs = await this.runs.find({ date, status: 'started', rescueExhausted: { $ne: true } }).lean();
    for (const run of runs) {
      try {
        await this.rescueRun(run);
      } catch (err) {
        this.logger.warn(`Daily rescue for run ${run._id} failed: ${errMsg(err)}`);
      }
    }
    const days = await this.runs.find({ date, $or: [{ status: 'started' }, { status: 'skipped', reason: NO_TOPIC_REASON }] }).lean();
    for (const run of days) {
      try {
        await this.superviseDay(run);
      } catch (err) {
        this.logger.warn(`Daily floor check for run ${run._id} failed: ${errMsg(err)}`);
      }
    }
  }

  /**
   * The day's floor (Oct 29 - Nov 4: 12 campaigns ended partial and three days made 0-1 reels, with nothing retrying). Once every
   * campaign of the day has settled and the day has fewer than cfg.REEL_DAILY_REELS reels: each partial campaign that still has unreviewed
   * moments is topped up once; when that is done (or there is nothing to top up) one backup campaign is made from the strongest
   * footage of older videos. Silent for the client: it only adds reels; what happened is in the developer ops report.
   */
  private async superviseDay(run: ReelDailyRun & { _id: Types.ObjectId }) {
    const camps = await this.campaigns.find({ channelId: run.channelId, origin: 'daily', dailyDate: run.date }).lean();
    if (camps.some((c) => !TERMINAL_CAMPAIGN_STATUSES.includes(c.status))) return; // still working
    if (run.status === 'started' && !run.rescueExhausted && camps.find((c) => run.campaignId && c._id.equals(run.campaignId))?.status === 'failed') return; // a replacement topic comes first
    const made = await this.campaigns.db
      .collection('reels')
      .countDocuments({ campaignId: { $in: camps.map((c) => c._id) }, deletedAt: null, status: { $in: ['queued', 'rendering', 'todo', 'posted'] } });
    const short = this.cfg.REEL_DAILY_REELS - made;
    if (short <= 0) return;

    const topUps = camps.filter((c) => c.status === 'partial' && !c.autoTopupAt && !c.cancelRequested && (c.stats?.momentsShown ?? 0) < (c.stats?.momentsAvailable ?? 0));
    if (topUps.length) {
      for (const c of topUps) {
        const have = await this.campaigns.db.collection('reels').countDocuments({ campaignId: c._id, deletedAt: null, status: { $in: ['queued', 'rendering', 'todo', 'posted'] } });
        const add = Math.max(1, Math.min(3, short));
        if (await this.orchestrator.startTopUp(c._id, have + add, add, 'auto')) this.logger.log(`Daily ${run.date}: ${made} reels so far, topping up "${c.name}" by ${add}`);
      }
      return;
    }
    if (run.backupCampaignId !== undefined) return; // one backup per day
    const owner = await this.campaigns.db.collection('channels').findOne({ _id: run.channelId }, { projection: { userId: 1 } });
    const backup = await this.lanes.backupForDay(run.channelId, run.date, owner?.userId ?? run.channelId, short);
    await this.runs.updateOne({ _id: run._id }, { $set: { backupCampaignId: backup ? new Types.ObjectId(backup.campaignId) : null } });
    this.logger.log(`Daily ${run.date}: ${made} reels so far; ${backup ? `backup campaign ${backup.campaignId} (${backup.videos.length} videos, ${short} reels)` : 'no older video had enough strong footage for a backup'}`);
  }

  /**
   * The hot allocation of one day: two of the day's reels (three when something is strongly hot), the new-video lane's reels included,
   * are shared among the hot videos (LanesService.hotForDay). `already` = reels the day already has coming (new-video lane + hot campaigns).
   */
  private async startHot(cid: Types.ObjectId, date: string) {
    const news = await this.campaigns.find({ channelId: cid, origin: 'daily', dailyDate: date, track: 'news', status: { $nin: ['failed', 'cancelled'] } }).select('settings.targetReels').lean();
    const newsReels = news.reduce((a, c) => a + (c.settings?.targetReels ?? 1), 0);
    const owner = await this.campaigns.db.collection('channels').findOne({ _id: cid }, { projection: { userId: 1 } });
    try {
      const r = await this.lanes.hotForDay(cid, date, owner?.userId ?? cid, { target: this.cfg.REEL_DAILY_REELS, newsReels });
      this.logger.log(`Daily ${date}: hot videos gave ${r.reels} reel(s) in ${r.campaigns.length} campaign(s) (${newsReels} from the new-video lane)`);
      return { ...r, newsReels, already: newsReels + r.reels };
    } catch (err) {
      this.logger.warn(`Daily ${date}: hot allocation failed, the topic brain runs the day: ${errMsg(err)}`);
      return { groups: [], campaigns: [], reels: 0, newsReels, already: newsReels };
    }
  }

  /** The day is made of hot campaigns (and the new-video lane): the run record names them in place of a topic. */
  private async finishHot(runId: Types.ObjectId, hot: { campaigns: Array<{ campaignId: string; name: string; reels: number; entity: string | null }>; reels: number; newsReels: number }) {
    const names = hot.campaigns.map((c) => c.name).join(' | ');
    await this.runs.updateOne(
      { _id: runId },
      {
        $set: {
          status: 'started',
          topic: {
            name: truncate(`Newest videos: ${names || 'the new-video lane'}`, 120),
            brief: 'The day is cut from the newest videos the audience is watching right now.',
            why: `${hot.reels} reel(s) from hot videos and ${hot.newsReels} from the new-video lane`,
            signal: 'trend',
            keywords: [],
            pillar: null,
            entity: hot.campaigns[0]?.entity ?? null,
            score: 0,
          },
          mainReels: hot.reels,
          exploreReels: 0,
          campaignId: hot.campaigns[0] ? new Types.ObjectId(hot.campaigns[0].campaignId) : undefined,
          candidates: [],
          degraded: [],
        },
      },
    );
    return this.runs.findById(runId).lean();
  }

  /**
   * Low stock: the backup campaign starts with the day instead of after it fell short (Nov 13-15 2026: about one day of finished reels
   * left each day, and the backup only began in the evening, so a slot could go empty if the day failed). When fewer than
   * EARLY_BACKUP_DAYS days of unqueued finished reels are left, one backup of REEL_DAILY_REELS reels starts now; the floor in
   * superviseDay then only tops up (one backup per day).
   */
  private async earlyBackup(runId: Types.ObjectId, cid: Types.ObjectId, date: string, userId: Types.ObjectId) {
    const db = this.campaigns.db;
    // reels older than 10 days are leftovers the plan never picks: they are not stock (Nov 17: 3 of 7 'stock' reels were 2-4 weeks old)
    const todo = await db.collection('reels').countDocuments({ channelId: cid, status: 'todo', deletedAt: null, createdAt: { $gte: new Date(Date.now() - 10 * 86_400_000) } });
    const queued = await db.collection('reel_posts').countDocuments({ channelId: cid, platform: 'youtube', status: 'queued' });
    if (!needsEarlyBackup(todo - queued, this.cfg.REEL_DAILY_REELS)) return;
    const backup = await this.lanes.backupForDay(cid, date, userId, this.cfg.REEL_DAILY_REELS);
    if (!backup) return;
    await this.runs.updateOne({ _id: runId }, { $set: { backupCampaignId: new Types.ObjectId(backup.campaignId) } });
    this.logger.log(`Daily ${date}: stock is ${todo - queued} reel(s), so the backup campaign ${backup.campaignId} started with the day`);
  }

  private async rescueRun(run: ReelDailyRun & { _id: Types.ObjectId }) {
    if (!run.campaignId) return;
    const camp = await this.campaigns.findById(run.campaignId).lean();
    const stop = async (why: string) => {
      await this.runs.updateOne({ _id: run._id }, { $set: { rescueExhausted: true } });
      this.logger.log(`Daily ${run.date}: no replacement topic (${why})`);
    };
    if (!camp) return stop('the campaign was deleted');
    if (camp.status !== 'failed' || camp.cancelRequested) return; // still working, finished, or stopped by the client
    if (/credits/i.test(camp.error ?? '')) return stop('OpenAI credits are out');
    if ((run.fallbackCount ?? 0) >= MAX_FALLBACKS) return stop('limit reached');
    if (await this.campaigns.db.collection('reels').countDocuments({ campaignId: camp._id, deletedAt: null })) return stop('the failed campaign already has reels');

    const tried = new Set([run.topic?.name, run.exploreTopic?.name, ...(run.fallbacks ?? []).map((f) => f.name)].filter(Boolean) as string[]);
    const usedEntities = new Set([run.topic?.entity, run.exploreTopic?.entity, ...(run.fallbacks ?? []).map((f) => f.entity)].filter(Boolean) as string[]);
    const next = (run.candidates ?? [])
      .filter((c) => c.eligible !== false && c.brief && c.keywords?.length && !tried.has(c.name) && !(c.entity && usedEntities.has(c.entity)))
      .sort((a, b) => Number(a.thin ?? a.moments < MIN_MAIN_MOMENTS) - Number(b.thin ?? b.moments < MIN_MAIN_MOMENTS) || b.score - a.score)[0];
    if (!next) return stop('no other candidate had enough footage');

    const label = new Date(`${run.date}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
    const reset = await this.campaigns.updateOne(
      { _id: camp._id, status: 'failed', cancelRequested: { $ne: true } },
      {
        $set: {
          name: truncate(`Daily ${label}: ${next.name}`, 80),
          brief: next.brief,
          status: 'queued',
          sources: [],
          candidates: [],
          blockedReason: null,
          'settings.seedVideoIds': next.anchors ?? [],
          'progress.stage': 'queued',
          'progress.message': 'Starting research',
          stats: { candidates: 0, kept: 0, dropped: 0, rendered: 0, failed: 0, rounds: 0, momentsShown: 0, momentsAvailable: 0 },
        },
        $unset: { research: '', error: '', finishedAt: '', startedAt: '' },
        $push: { log: { $each: [{ at: new Date(), level: 'warn' as const, msg: `Main topic "${run.topic?.name}" failed (${truncate(camp.error ?? 'unknown reason', 200)}). Trying the next-best topic: ${next.name}` }], $slice: -300 } },
      },
    );
    if (!reset.modifiedCount) return;
    await this.queues.campaign('research', String(camp._id));
    await this.runs.updateOne(
      { _id: run._id },
      {
        $set: {
          topic: { name: next.name, brief: next.brief, why: next.why ?? '', signal: next.signal, keywords: next.keywords ?? [], pillar: next.pillar ?? null, entity: next.entity ?? null, score: next.score },
          evidence: { moments: next.moments, videos: next.videos, strongMoments: next.strongMoments, minableVideos: next.minableVideos },
        },
        $push: { fallbacks: { name: run.topic?.name ?? '', entity: run.topic?.entity ?? null, reason: truncate(camp.error ?? 'failed', 240), at: new Date() } },
        $inc: { fallbackCount: 1 },
      },
    );
    this.logger.log(`Daily ${run.date}: "${run.topic?.name}" failed, trying "${next.name}" in the same campaign (${(run.fallbackCount ?? 0) + 1} of ${MAX_FALLBACKS})`);
  }

  // ------------------------------------------------------------------ topic choice (the brain)

  /** What the brain would pick today, without creating anything. Costs one model call. */
  async preview(channelId: string) {
    const d = await this.decide(new Types.ObjectId(channelId), nyDate());
    return {
      main: d.main ? { name: d.main.c.name, why: d.main.c.why, score: d.main.score, reels: d.mainReels, pillar: d.main.c.pillar, entity: d.main.c.entity } : null,
      explore: d.explore ? { name: d.explore.c.name, why: d.explore.c.why, score: d.explore.exploreScore, reels: d.exploreReels, pillar: d.explore.c.pillar, entity: d.explore.c.entity } : null,
      candidates: d.candidates,
      degraded: d.degraded,
    };
  }

  private async shadowPick(cid: Types.ObjectId, date: string): Promise<Record<string, unknown> | null> {
    try {
      const d = await this.decide(cid, date);
      return { candidates: d.candidates, degraded: d.degraded, shadow: { topic: d.main?.c.name ?? null, exploreTopic: d.explore?.c.name ?? null, at: new Date() } };
    } catch (err) {
      this.logger.warn(`Daily shadow pick for ${cid} failed: ${errMsg(err)}`);
      return null;
    }
  }

  private async decide(channelId: Types.ObjectId, date: string) {
    const db = this.campaigns.db;
    // The brain needs the channel's pillars and today's signal snapshot; both are cheap and self-healing.
    await this.pillars.prepare(channelId).catch((err) => this.logger.warn(`Pillar prepare failed: ${errMsg(err)}`));
    const [pillarDefs, pillarState, snap, entityKeys, brands] = await Promise.all([this.pillars.list(channelId), this.pillars.state(channelId), this.signals.snapshot(channelId, date), this.signals.entityKeys(channelId), this.signals.brands(channelId)]);
    const pillarKeys = new Set(pillarDefs.map((p) => p.key));
    const usableTrends = snap.trendRows.filter((t) => (Date.now() - t.fetchedAt.getTime()) / 3_600_000 <= TREND_USABLE_HOURS);

    const [themes, entities, bank, bankPeople, recent, headlineRows] = await Promise.all([
      this.analytics.breakdown(String(channelId), 'theme', '30d').catch(() => ({ rows: [] as any[] })),
      this.analytics.breakdown(String(channelId), 'entity', '30d').catch(() => ({ rows: [] as any[] })),
      db.collection('reel_moments').aggregate([{ $match: { channelId } }, { $unwind: '$themes' }, { $group: { _id: '$themes', n: { $sum: 1 } } }, { $sort: { n: -1 } }, { $limit: 10 }]).toArray(),
      db.collection('reel_moments').aggregate([{ $match: { channelId } }, { $unwind: '$entityNames' }, { $group: { _id: '$entityNames', n: { $sum: 1 } } }, { $sort: { n: -1 } }, { $limit: 12 }]).toArray(),
      this.runs.find({ channelId, status: 'started', date: { $ne: date } }).sort({ date: -1 }).limit(14).select('topic exploreTopic').lean(),
      db.collection('reel_moments').find({ channelId, status: 'unused', standalone: { $gte: 8 } }, { projection: { title: 1, entityNames: 1, pillar: 1, standalone: 1, intensity: 1 } }).sort({ standalone: -1, intensity: -1 }).limit(120).toArray(),
    ]);
    // One line per passage, but no single person fills the list (otherwise the biggest pile of footage drowns everything else)
    const perWho = new Map<string, number>();
    const headlines = headlineRows
      .map((m: any) => ({ title: String(m.title ?? '').slice(0, 110), who: (m.entityNames ?? []).filter((n: string) => !isBrandEntity(String(n), brands)).slice(0, 2).join(', ') }))
      .filter((h) => {
        const k = h.who || '-';
        perWho.set(k, (perWho.get(k) ?? 0) + 1);
        return h.title && (perWho.get(k) ?? 0) <= 4;
      })
      .slice(0, 40);
    const trendNote = snap.degraded.find((d) => /trend|lite/i.test(d)) ?? null;
    const learned = await this.learning.learnedLines(channelId).catch(() => []);

    const res: DailyTopicResult = await this.ai.generateJson({
      task: `daily-topic:${channelId}:${date}`,
      system: DAILY_TOPIC_SYSTEM,
      user: buildDailyTopicUser({
        date,
        trending: usableTrends.slice(0, 15).map((t) => ({ title: t.title, score: t.score, ageHours: Math.round((Date.now() - t.fetchedAt.getTime()) / 360_000) / 10 })),
        trendNote,
        own: (snap.own?.byEntity ?? []).slice(0, 6).map((e) => ({ key: e.key, share: e.share3d })),
        performed: [...themes.rows, ...entities.rows].sort((a, b) => b.views - a.views).slice(0, 10).map((r) => ({ key: r.key, views: r.views, posts: r.posts })),
        pillars: pillarDefs.map((p) => ({ ...p, daysSinceCovered: pillarState[p.key]?.daysSinceCovered ?? null, lift: pillarState[p.key]?.lift ?? 1 })),
        learned,
        recent: recent.flatMap((r) => [r.topic?.name, r.exploreTopic?.name]).filter(Boolean) as string[],
        // the channel's own name is not a topic: it would otherwise top the "most present people" list
        headlines,
        bankThemes: [...bank, ...bankPeople].filter((b: any) => !isBrandEntity(String(b._id), brands)).map((b: any) => ({ key: String(b._id), n: b.n })),
      }),
      schema: DailyTopicSchema,
      schemaName: 'daily_topic',
      reasoningEffort: 'medium',
    });

    // The model may name a person by a nickname: map it to the canonical person key; never the channel brand.
    const canonical = (raw: string | null): string | null => {
      if (!raw) return null;
      const n = raw.trim().toLowerCase();
      if (!n) return null;
      return entityKeys.find((e) => e.key === n || e.names.includes(n))?.key ?? n;
    };

    const scored: ScoredCandidate[] = [];
    const candidates: any[] = [];
    // memory for the saturation rule: the entity that led each of the last 5 days (newest first)
    const mainRuns = await this.runs.find({ channelId, status: 'started', date: { $ne: date } }).sort({ date: -1 }).limit(5).select('topic.entity').lean();
    const ctxBase = { recentMainEntities: mainRuns.map((r) => canonical(r.topic?.entity ?? null)), pillars: pillarState };

    for (const c of res.candidates) {
      const words = [...new Set(c.keywords.map((k) => k.trim().toLowerCase()).filter((k) => k.length >= 3))].slice(0, 10);
      if (!words.length) continue;
      const cand: BrainCandidate = { name: c.name, brief: c.brief, why: c.why, keywords: words, signal: c.signal, pillar: pillarKeys.has(c.pillar) ? c.pillar : null, entity: canonical(c.entity) };
      // A topic about a person counts only moments (and catalog titles) that name that person: generic keywords like "son", "charges"
      // or "prison" match hundreds of unrelated moments (Nov 1-3: topics with 0 real footage were picked as the main topic three days
      // running). A topic without a person counts moments matching at least two of its keywords.
      const entityRe = cand.entity ? entityPattern([cand.entity, ...(entityKeys.find((e) => e.key === cand.entity)?.names ?? [])]) : null;
      const text = { $concat: [{ $ifNull: ['$title', ''] }, ' ', { $ifNull: ['$summary', ''] }, ' ', { $reduce: { input: { $concatArrays: [{ $ifNull: ['$entityNames', []] }, { $ifNull: ['$themes', []] }] }, initialValue: '', in: { $concat: ['$$value', ' ', '$$this'] } } }] };
      const hits = { $add: words.map((w) => ({ $cond: [{ $regexMatch: { input: text, regex: escapeRe(w), options: 'i' } }, 1, 0] })) };
      const onTopic = entityRe ? { named: true } : { hits: { $gte: Math.min(2, words.length) } };
      const rows = await db
        .collection('reel_moments')
        .aggregate<{ youtubeId: string; hits: number; standalone: number | null; strong: boolean; unused: boolean }>([
          { $match: { channelId } },
          {
            $project: {
              youtubeId: 1,
              standalone: 1,
              hits,
              named: entityRe ? { $regexMatch: { input: text, regex: entityRe, options: 'i' } } : true,
              unused: { $eq: ['$status', 'unused'] },
              strong: { $and: [{ $eq: ['$status', 'unused'] }, { $gte: [{ $ifNull: ['$standalone', 0] }, 7] }] },
            },
          },
          { $match: onTopic },
        ])
        .toArray();
      const m = { n: rows.length, strong: rows.filter((r) => r.strong).length };
      // the videos holding the passages the topic was written from: the campaign gets them as seeds, so it cannot miss them
      const anchors = pickAnchors(rows.filter((r) => r.unused));
      const titleRe = entityRe ? new RegExp(entityRe, 'i') : new RegExp(words.slice(0, 3).map(escapeRe).join('|'), 'i');
      const matching = (await db.collection('videos').find({ channelId, deletedFromYoutube: { $ne: true }, durationSeconds: { $gt: 240 }, title: titleRe }, { projection: { youtubeId: 1 } }).limit(600).toArray()).map((v: any) => v.youtubeId).filter(Boolean);
      const videos = matching.length;
      // matching videos nobody has analysed yet: the campaign can download and mine them
      const analysed = videos ? await db.collection('reel_sources').countDocuments({ youtubeId: { $in: matching }, momentCount: { $gt: 0 } }) : 0;
      const trend = matchTrend(cand, usableTrends);
      const ev: CandidateEvidence = { anchors, moments: m.n, videos, strongMoments: m.strong, minableVideos: Math.max(0, videos - analysed), trendMatch: trend.match, trendTitle: trend.title, velocityShare: velocityShareFor(cand, snap.own ? { ...snap.own, byEntity: snap.own.byEntity, byPillar: snap.own.byPillar } : undefined) };
      const s = scoreCandidate(cand, ev, { ...ctxBase, targetReels: 7 });
      scored.push(s);
    }

    // First pass at the full day to choose the main topic; its footage decides how many reels the day can bear, then split.
    const first = selectPortfolio(scored, { ...ctxBase, targetReels: 7 });
    const total = first.main ? Math.max(4, Math.min(7, Math.round((first.main.ev.moments + first.main.ev.videos) / 4))) : 0;
    const portfolio = first.main ? selectPortfolio(scored, { ...ctxBase, targetReels: total }) : first;
    const reelsFor = (s: ScoredCandidate) => (s === portfolio.main ? portfolio.mainReels : s === portfolio.explore ? portfolio.exploreReels : 0);
    for (const s of scored) {
      candidates.push({
        name: s.c.name,
        signal: s.c.signal,
        pillar: s.c.pillar,
        entity: s.c.entity,
        moments: s.ev.moments,
        videos: s.ev.videos,
        strongMoments: s.ev.strongMoments,
        minableVideos: s.ev.minableVideos,
        trendMatch: s.ev.trendMatch,
        trendTitle: s.ev.trendTitle,
        velocityShare: s.ev.velocityShare,
        components: s.components,
        score: s.score,
        exploreScore: s.exploreScore,
        eligible: s.eligible,
        reason: s.reason,
        picked: s === portfolio.main ? 'main' : s === portfolio.explore ? 'explore' : undefined,
        reels: reelsFor(s) || undefined,
        thin: s.thin,
        anchors: s.ev.anchors ?? [],
        brief: s.c.brief,
        why: s.c.why,
        keywords: s.c.keywords,
      });
    }
    candidates.sort((a, b) => b.score - a.score);
    return { main: portfolio.main, explore: portfolio.explore, mainReels: portfolio.mainReels, exploreReels: portfolio.exploreReels, candidates, degraded: snap.degraded };
  }

  // ------------------------------------------------------------------ health + what the brain knows

  async health(channelId: string): Promise<HealthNote[]> {
    const cid = new Types.ObjectId(channelId);
    const notes: HealthNote[] = [];
    if (!(await this.isEnabled(channelId))) notes.push({ level: 'warn', code: 'paused', message: 'Daily is paused: scheduled runs are skipped (each one still records what it would have picked).' });
    if (freeDiskGb(this.cfg.REEL_WORK_DIR) < this.cfg.REEL_MIN_FREE_DISK_GB) notes.push({ level: 'error', code: 'disk', message: 'Server disk is almost full: new daily campaigns are skipped until space is freed.' });

    const trends = await this.signals.trends(cid);
    const fresh = trends.find((t) => (Date.now() - t.fetchedAt.getTime()) / 3_600_000 <= TREND_USABLE_HOURS);
    if (!trends.length) notes.push({ level: 'warn', code: 'trends-missing', message: 'No trend scan in the last 72 hours: topics are chosen from the channel\'s own traffic and archive only.' });
    else if (!fresh) notes.push({ level: 'warn', code: 'trends-stale', message: `The newest trend scan is ${Math.round((Date.now() - trends[0].fetchedAt.getTime()) / 3_600_000)} hours old; it is ignored for picking topics.` });
    else if (!trends.some((t) => t.source && t.source !== 'lite' && (Date.now() - t.fetchedAt.getTime()) / 3_600_000 <= TREND_USABLE_HOURS)) notes.push({ level: 'info', code: 'trends-lite', message: 'Only quick trend scans are fresh; the full daily scan has not succeeded recently (check OpenAI credits).' });

    const recentRuns = await this.runs.find({ channelId: cid }).sort({ date: -1 }).limit(3).select('status reason date').lean();
    if (recentRuns.some((r) => /credits/i.test(r.reason ?? ''))) notes.push({ level: 'error', code: 'credits', message: 'OpenAI credits ran out during a recent daily run. Add credits, then press "Run today now".' });
    else if (recentRuns[0]?.status === 'failed') notes.push({ level: 'error', code: 'last-failed', message: `Yesterday's daily run failed: ${recentRuns[0].reason ?? 'unknown reason'}` });
    const failedCamp = await this.campaigns.findOne({ channelId: cid, origin: 'daily', status: 'failed', createdAt: { $gte: new Date(Date.now() - 3 * 86_400_000) } }).select('error').lean();
    if (failedCamp && /credits/i.test(failedCamp.error ?? '')) notes.push({ level: 'error', code: 'credits', message: 'OpenAI credits ran out while a daily campaign was running. Add credits and retry.' });
    // After the 7 AM lock every posting time of the day should have a reel; say so when it does not.
    const auto = await this.settings.findOne({ key: `autopublish:${channelId}` }).lean();
    if (auto?.value?.enabled && !auto.value.pausedReason) {
      const date = nyDate();
      const day = await this.campaigns.db.collection('reel_autopublish_days').findOne({ channelId: cid, date });
      const empty = freeSlots({ date, now: new Date(), slots: auto.value.slots ?? DEFAULT_SLOTS, extraSlots: auto.value.extraSlots ?? [], taken: (day?.items ?? []).map((i: { slot: string }) => i.slot), spacingMin: auto.value.spacingMin ?? 60 });
      if (Date.now() >= lockAt(date).getTime() && empty.length)
        notes.push({ level: 'warn', code: 'short-day', message: `${empty.length} of today's posting times (${empty.map(slot12).join(', ')}) still have no reel: there were not enough good finished reels. The stock is used first; more reels are being made.` });
    }
    return notes.filter((n, i, a) => a.findIndex((x) => x.code === n.code) === i);
  }

  /** What the brain knows today, without any model call: pillars (coverage + performance), own traffic, trend freshness. */
  async brain(channelId: string) {
    const cid = new Types.ObjectId(channelId);
    const [defs, state, latest] = await Promise.all([this.pillars.list(cid), this.pillars.state(cid), this.signals.latest(cid)]);
    return {
      pillars: defs.map((p) => ({ key: p.key, name: p.name, daysSinceCovered: state[p.key]?.daysSinceCovered ?? null, lift: Math.round((state[p.key]?.lift ?? 1) * 100) / 100, posts: state[p.key]?.posts ?? 0 })),
      own: latest?.own ? { through: latest.own.through, views3d: latest.own.views3d, byEntity: latest.own.byEntity.slice(0, 5) } : null,
      trends: latest?.trends ?? null,
      degraded: latest?.degraded ?? [],
      signalDate: latest?.date ?? null,
    };
  }

  // ------------------------------------------------------------------ Daily tab

  async overview(channelId: string) {
    const cid = new Types.ObjectId(channelId);
    const runs = await this.runs.find({ channelId: cid }).sort({ date: -1 }).limit(45).lean();
    const parentIds = runs.map((r) => r.campaignId).filter(Boolean) as Types.ObjectId[];
    const childIds = runs.map((r) => r.exploreCampaignId).filter(Boolean) as Types.ObjectId[];
    const allIds = [...parentIds, ...childIds];
    const [camps, reelCounts, views] = await Promise.all([
      this.campaigns.find({ _id: { $in: allIds } }).setOptions({ withDeleted: true }).select('status progress name deletedAt').lean(),
      this.campaigns.db
        .collection('reels')
        .aggregate<{ _id: { c: Types.ObjectId; s: string }; n: number }>([{ $match: { campaignId: { $in: allIds }, deletedAt: null } }, { $group: { _id: { c: '$campaignId', s: '$status' }, n: { $sum: 1 } } }])
        .toArray(),
      this.analytics.viewsByCampaign(allIds),
    ]);
    const campById = new Map(camps.map((c) => [String(c._id), c]));
    const days = runs.map((r) => {
      const id = r.campaignId ? String(r.campaignId) : null;
      const cid2 = r.exploreCampaignId ? String(r.exploreCampaignId) : null;
      const ids = [id, cid2].filter(Boolean) as string[];
      const counts = (s: string) => reelCounts.filter((x) => ids.includes(String(x._id.c)) && x._id.s === s).reduce((n, x) => n + x.n, 0);
      const c = id ? campById.get(id) : undefined;
      const ch = cid2 ? campById.get(cid2) : undefined;
      const v = ids.reduce((a, i) => ({ views: a.views + (views.get(i)?.views ?? 0), posts: a.posts + (views.get(i)?.posts ?? 0) }), { views: 0, posts: 0 });
      const deleted = !!c?.deletedAt;
      // The day is "running" until both parts are finished; the explore part is part of the same card.
      const running = [c, ch].find((x) => x && !TERMINAL_CAMPAIGN_STATUSES.includes(x.status));
      return {
        date: r.date,
        deleted,
        status: r.status,
        reason: r.reason ?? null,
        topic: r.topic ?? null,
        exploreTopic: r.exploreTopic ?? null,
        evidence: r.evidence ?? null,
        candidates: (r.candidates ?? []).slice(0, 8),
        degraded: r.degraded ?? [],
        shadow: r.shadow ?? null,
        replaced: (r.fallbacks ?? []).map((f) => ({ name: f.name, reason: f.reason })),
        mainReels: r.mainReels ?? null,
        exploreReels: r.exploreReels ?? null,
        campaignId: deleted ? null : id,
        campaignStatus: running?.status ?? c?.status ?? null,
        progress: running ? running.progress?.message ?? null : null,
        reelsReady: counts('todo') + counts('posted'),
        reelsPosted: counts('posted'),
        views: v.views,
        posts: v.posts,
      };
    });
    const published = days.filter((d) => d.posts > 0);
    const avgPerPost = published.length ? published.reduce((n, d) => n + d.views, 0) / published.reduce((n, d) => n + d.posts, 0) : 0;
    const bySignal = ['trend', 'performance', 'explore', 'archive'].map((s) => {
      const list = published.filter((d) => d.topic?.signal === s);
      const posts = list.reduce((n, d) => n + d.posts, 0);
      return { signal: s, days: list.length, views: list.reduce((n, d) => n + d.views, 0), avgPerPost: posts ? Math.round(list.reduce((n, d) => n + d.views, 0) / posts) : 0 };
    });
    const [enabled, health, brain, review] = await Promise.all([this.isEnabled(channelId), this.health(channelId), this.brain(channelId).catch(() => null), this.learning.latest(cid)]);
    return {
      enabled,
      nextRunAt: nextDailyRun(),
      timezone: DAILY_TZ,
      today: nyDate(),
      avgViewsPerPost: Math.round(avgPerPost),
      bySignal,
      health,
      brain,
      review: review ? { weekOf: review.weekOf, posts: review.posts, enoughData: review.enoughData, summary: review.summary ?? null, findings: review.findings } : null,
      days: days.map((d) => ({
        ...d,
        verdict: d.posts === 0 || !avgPerPost ? null : d.views / d.posts >= avgPerPost * 1.25 ? 'better' : d.views / d.posts <= avgPerPost * 0.8 ? 'worse' : 'similar',
      })),
    };
  }
}
