import { BadRequestException, Inject, Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { errMsg } from '../common/errors';
import { AppConfig, CONFIG } from '../config/config';
import { AutoDayItem, ReelAutoDay, ReelAutoDayDocument } from '../db/schemas/reel-autopublish.schema';
import { ReelCampaign, ReelCampaignDocument, ReelTrack, TERMINAL_CAMPAIGN_STATUSES } from '../db/schemas/reel-campaign.schema';
import { MAX_FALLBACKS } from '../pipeline/daily-brain';
import { ReelDailyRun, ReelDailyRunDocument } from '../db/schemas/reel-daily-run.schema';
import { ReelSetting, ReelSettingDocument } from '../db/schemas/reel-misc.schema';
import { ReelPostMetric, ReelPostMetricDocument } from '../db/schemas/reel-post-metric.schema';
import { ReelPost, ReelPostDocument } from '../db/schemas/reel-post.schema';
import { Reel, ReelDocument } from '../db/schemas/reel.schema';
import { SharedChannel, SharedChannelDocument, SourceVideo, SourceVideoDocument } from '../db/schemas/shared.readonly';
import { nyDate, PAUSED_BY_CLIENT } from '../pipeline/daily.service';
import { assignRotation, AutoSettings, autoBaseline, chooseReels, concreteness, DEFAULT_AUTO_SETTINGS, freeSlots, gateReason, jitterRunAt, LEGACY_VIEWS_PAUSE, lockAt, MIN_LEAD_MIN, parseSlot, PlanReel, platformTrouble, SLOW_DAYS, SLOW_POSTS, slowSlots, validSlot, viewsCollapse } from './auto-plan';
import { assignBandit, banditReady, DayPost, posteriors, rankObservations } from './slot-bandit';
import { AppealModel, ageTier, cosine, hotCheck, DEFAULT_APPEAL_MODEL, fitAppealModel, isCommentary, openerKind, SAME_STORY, SAME_STORY_DAYS, SOURCE_WINDOW_DAYS, sourcePostCap, topicKind, withAge } from './appeal-model';
import { PublishService } from './publish.service';
import { DEFAULT_STORY_MODEL, fitStoryModel, RECENT_SOURCE_DAYS, scoreHealth, StoryFacts, StoryModel, storyRows, storyScore } from './story-score';
import { FACTS_VERSION } from '../prompts/facts.prompt';
import { PublisherRegistry } from './registry';

const key = (channelId: string | Types.ObjectId) => `autopublish:${channelId}`;
const median = (a: number[]) => {
  const s = [...a].sort((x, y) => x - y);
  return s.length ? s[Math.floor(s.length / 2)] : 0;
};

export interface AutoSettingsPatch {
  enabled?: boolean;
  privacy?: 'public' | 'unlisted';
  slots?: string[];
  extraSlots?: string[];
  minScore?: number;
  maxPerDay?: number;
  /** true clears a pause (the client has looked at what happened). */
  resume?: boolean;
}

const isBrandName = (n: string) => /mecca|^unique$/i.test(n.trim());

/** What the ranking needs about a reel: who it is about, how much of the channel's traffic that person has, and how its source video is doing. */
export function appealInputs(
  reel: { entityNames?: string[]; packaging?: { title?: string }; hookText?: string; concept?: string; clips?: Array<{ youtubeId?: string }>; facts?: StoryFacts },
  source: { publishedAt: Date; views: number } | undefined,
  shares: Map<string, number>,
  now = Date.now(),
  recentUses: Map<string, number> = new Map(),
  model: AppealModel = DEFAULT_APPEAL_MODEL,
  personUses: Map<string, number> = new Map(),
  /** Hot mode: a reel from a newer source video gets the model's age lift. Off: age does not count. */
  hot = true,
  /** Story mode: the points for the reel's facts (null = off, ranked as before). */
  story: StoryModel | null = null,
): Pick<PlanReel, 'story' | 'named' | 'demand' | 'sourceVelocity' | 'sourceAgeDays' | 'concrete' | 'sourceIds' | 'recentSourceUses' | 'lift' | 'recentPersonUses' | 'commentary'> {
  const people = (reel.entityNames ?? []).filter((n) => !isBrandName(n)).map((n) => n.toLowerCase());
  const age = source ? (now - source.publishedAt.getTime()) / 86_400_000 : undefined;
  const sourceIds = [...new Set((reel.clips ?? []).map((c) => c.youtubeId).filter((x): x is string => !!x))];
  return {
    named: people.length > 0,
    demand: Math.max(0, ...people.map((n) => shares.get(n) ?? 0)),
    sourceVelocity: source && age !== undefined ? source.views / Math.max(3, age) : undefined,
    sourceAgeDays: age,
    concrete: concreteness(`${reel.packaging?.title ?? ''}. ${reel.hookText ?? ''}`),
    sourceIds,
    recentSourceUses: Math.max(0, ...sourceIds.map((id) => recentUses.get(id) ?? 0)),
    lift: model.opener[openerKind(reel.hookText)] + model.topic[topicKind(reelText(reel))] + (hot ? (model.age ?? DEFAULT_APPEAL_MODEL.age)[ageTier(age)] : 0),
    recentPersonUses: Math.max(0, ...people.map((n) => personUses.get(n) ?? 0)),
    // story mode: every reel that is only talk shares the one commentary place of the day
    commentary: story && reel.facts ? reel.facts.kind === 'talk' : isCommentary({ hook: reel.hookText, title: reel.packaging?.title, text: reelText(reel) }),
    ...(story && reel.facts ? { story: storyScore(reel.facts, story, { recent: age !== undefined && age <= RECENT_SOURCE_DAYS }) } : {}),
  };
}

/**
 * The source of a reel that sets its age: the YOUNGEST video among its clips (a reel mixing a new live with an old clip is a new-video
 * reel). Videos unknown to the catalog (uploads) are skipped; undefined when none is known.
 */
export function youngestSource<T extends { publishedAt: Date }>(clips: Array<{ youtubeId?: string }> | undefined, info: Map<string, T>): T | undefined {
  let best: T | undefined;
  for (const c of clips ?? []) {
    const s = c.youtubeId ? info.get(c.youtubeId) : undefined;
    if (s && (!best || s.publishedAt.getTime() > best.publishedAt.getTime())) best = s;
  }
  return best;
}

/** The words a reel's topic is judged on: its title, idea and opening line. */
export const reelText = (r: { packaging?: { title?: string }; concept?: string; hookText?: string }) => `${r.packaging?.title ?? ''}. ${r.concept ?? ''}. ${r.hookText ?? ''}`;

/**
 * Auto-publish: after the day's reels are made, the good ones go to YouTube by themselves at New York times the system chooses
 * (the client's list of slots; the order is randomised at first so each slot gets a fair test). Only ever active while the client's
 * Auto-publish switch is on. Every post can still be cancelled, moved or published now until its upload starts, and the system
 * stops itself when YouTube flags something or results collapse. It never deletes anything from YouTube.
 */
@Injectable()
export class AutoPublishService {
  private readonly logger = new Logger(AutoPublishService.name);

  constructor(
    @Inject(CONFIG) private readonly cfg: AppConfig,
    @InjectModel(ReelSetting.name) private readonly settingsModel: Model<ReelSettingDocument>,
    @InjectModel(ReelAutoDay.name) private readonly days: Model<ReelAutoDayDocument>,
    @InjectModel(ReelDailyRun.name) private readonly runs: Model<ReelDailyRunDocument>,
    @InjectModel(ReelCampaign.name) private readonly campaigns: Model<ReelCampaignDocument>,
    @InjectModel(Reel.name) private readonly reels: Model<ReelDocument>,
    @InjectModel(ReelPost.name) private readonly posts: Model<ReelPostDocument>,
    @InjectModel(ReelPostMetric.name) private readonly metrics: Model<ReelPostMetricDocument>,
    @InjectModel(SharedChannel.name) private readonly channels: Model<SharedChannelDocument>,
    @InjectModel(SourceVideo.name) private readonly videos: Model<SourceVideoDocument>,
    private readonly publish: PublishService,
    private readonly registry: PublisherRegistry,
  ) {}

  // ------------------------------------------------------------------ settings

  async settings(channelId: string): Promise<AutoSettings> {
    const doc = await this.settingsModel.findOne({ key: key(channelId) }).lean();
    const v = (doc?.value ?? {}) as Partial<AutoSettings>;
    return { ...DEFAULT_AUTO_SETTINGS, ...v, pausedAt: v.pausedAt ? new Date(v.pausedAt) : null, slowUntil: v.slowUntil ? new Date(v.slowUntil) : null };
  }

  async update(channelId: string, patch: AutoSettingsPatch): Promise<AutoSettings> {
    const cur = await this.settings(channelId);
    const next: AutoSettings = { ...cur };
    if (patch.privacy) next.privacy = patch.privacy;
    if (patch.slots) {
      const ok = [...new Set(patch.slots.map((x) => parseSlot(x) ?? x))].filter(validSlot).sort();
      if (!ok.length) throw new BadRequestException('Give at least one valid time, like 8:00 AM (New York time)');
      next.slots = ok;
    }
    if (patch.extraSlots) next.extraSlots = [...new Set(patch.extraSlots.map((x) => parseSlot(x) ?? x))].filter(validSlot).sort();
    if (patch.minScore !== undefined) next.minScore = Math.max(0, Math.min(100, Math.round(patch.minScore)));
    if (patch.maxPerDay !== undefined) next.maxPerDay = Math.max(1, Math.min(10, Math.round(patch.maxPerDay)));
    if (patch.resume) {
      next.pausedReason = null;
      next.pausedAt = null;
    }
    if (patch.enabled !== undefined) {
      next.enabled = patch.enabled;
      if (patch.enabled) {
        next.pausedReason = null;
        next.pausedAt = null;
      }
    }
    await this.settingsModel.updateOne({ key: key(channelId) }, { $set: { value: { ...next, updatedAt: new Date() } } }, { upsert: true });
    return next;
  }

  /** Channels whose switch is on. */
  private async enabledChannels(): Promise<string[]> {
    const docs = await this.settingsModel.find({ key: /^autopublish:/, 'value.enabled': true }).select('key').lean();
    return docs.map((d) => d.key.slice('autopublish:'.length));
  }

  // ------------------------------------------------------------------ the periodic job

  async runDue() {
    for (const channelId of await this.enabledChannels()) {
      try {
        await this.guard(channelId);
        await this.plan(channelId);
      } catch (err) {
        this.logger.warn(`Auto-publish for channel ${channelId}: ${errMsg(err)}`);
      }
    }
  }

  /**
   * What "normal" is for the reels themselves: the median views of our own automatic posts from 3 to 17 days ago. (It used to be the median
   * of every Short on the channel in 540 days, which our hand-picked first reels had pushed to about 1,950, so a normal week looked like a collapse.)
   */
  async shortsBaseline(channelId: string): Promise<number | null> {
    const rows = await this.posts
      .find({ channelId: new Types.ObjectId(channelId), platform: 'youtube', source: 'auto', status: 'published', publishedAt: { $gte: new Date(Date.now() - 18 * 86_400_000) } })
      .select('publishedAt')
      .lean();
    // views after about a day for every post, so a week-old post is not measured by a week of views against a new post's first day
    const snaps = await this.metrics.find({ postId: { $in: rows.map((p) => p._id) }, checkpoint: '24h' }).select('postId views').lean();
    const at24 = new Map(snaps.map((s) => [String(s.postId), s.views]));
    return autoBaseline(rows.map((p) => ({ publishedAt: p.publishedAt ? new Date(p.publishedAt) : null, views: at24.get(String(p._id)) ?? null })));
  }

  /** Each settled automatic post with its views after about a day (the 24h snapshot, else the latest numbers once it is over 36 hours old). */
  async slotPosts(channelId: string, days = 90): Promise<DayPost[]> {
    const cid = new Types.ObjectId(channelId);
    const posts = await this.posts
      .find({ channelId: cid, platform: 'youtube', source: 'auto', status: 'published', 'autoPlan.slot': { $exists: true }, publishedAt: { $gte: new Date(Date.now() - days * 86_400_000) } })
      .select('autoPlan publishedAt latestMetrics.views')
      .lean();
    const snaps = await this.metrics.find({ postId: { $in: posts.map((p) => p._id) }, checkpoint: '24h' }).select('postId views').lean();
    const at24 = new Map(snaps.map((s) => [String(s.postId), s.views]));
    const out: DayPost[] = [];
    for (const p of posts) {
      const age = Date.now() - new Date(p.publishedAt!).getTime();
      const views = at24.get(String(p._id)) ?? (age >= 36 * 3600_000 ? p.latestMetrics?.views : undefined);
      if (views === undefined || !p.autoPlan) continue;
      out.push({ id: String(p._id), date: p.autoPlan.planDate, slot: p.autoPlan.slot, views });
    }
    return out;
  }

  /** What each slot has shown so far (mean rank inside the day, with how many posts it rests on). */
  async slotReport(channelId: string) {
    const s = await this.settings(channelId);
    const slots = [...new Set([...s.slots, ...s.extraSlots])].sort();
    const obs = rankObservations(await this.slotPosts(channelId));
    return { ready: banditReady(obs, s.slots), observations: obs.length, slots: posteriors(obs, slots).map((p) => ({ slot: p.slot, posts: p.n, score: Math.round(p.mean * 100) / 100 })) };
  }

  /** Stops auto-publish (and cancels what has not started uploading) when YouTube flags something or the results collapse. */
  async guard(channelId: string) {
    const s = await this.settings(channelId);
    // A pause an older version wrote for views alone is judged again with the current rules; any other pause stays until the client resumes.
    const legacyViewsPause = !!s.pausedReason && LEGACY_VIEWS_PAUSE.test(s.pausedReason);
    if (!s.enabled || (s.pausedReason && !legacyViewsPause)) return null;
    const cid = new Types.ObjectId(channelId);
    const recent = await this.posts
      .find({ channelId: cid, platform: 'youtube', source: 'auto', createdAt: { $gte: new Date(Date.now() - 10 * 86_400_000) } })
      .sort({ createdAt: -1 })
      .select('status publishedAt latestMetrics.views warnings errorCode')
      .lean();
    const guardPosts = recent.map((p) => ({ status: p.status, publishedAt: p.publishedAt ? new Date(p.publishedAt) : null, views: p.latestMetrics?.views ?? null, warnings: p.warnings ?? [], errorCode: p.errorCode }));
    const trouble = platformTrouble(guardPosts);
    if (trouble) {
      if (!s.pausedReason) await this.pause(channelId, trouble);
      return trouble;
    }
    const slowing = !!s.slowUntil && s.slowUntil.getTime() > Date.now();
    const collapse = slowing && !legacyViewsPause ? null : viewsCollapse(guardPosts, await this.shortsBaseline(channelId));
    const next = { ...s } as AutoSettings;
    let changed = false;
    if (legacyViewsPause) {
      next.pausedReason = null;
      next.pausedAt = null;
      changed = true;
      this.logger.log(`Auto-publish for ${channelId}: the old views-only pause is lifted (it is judged by the new rules now)`);
    }
    if (collapse) {
      next.slowUntil = new Date(Date.now() + SLOW_DAYS * 86_400_000);
      next.slowReason = `Slowed down to ${SLOW_POSTS} posts a day for ${SLOW_DAYS} days: ${collapse}`;
      changed = true;
      this.logger.warn(`Auto-publish for ${channelId}: ${next.slowReason}`);
    }
    if (changed) await this.settingsModel.updateOne({ key: key(channelId) }, { $set: { value: { ...next, updatedAt: new Date() } } }, { upsert: true });
    return collapse;
  }

  async pause(channelId: string, reason: string) {
    const cur = await this.settings(channelId);
    await this.settingsModel.updateOne({ key: key(channelId) }, { $set: { value: { ...cur, pausedReason: reason, pausedAt: new Date(), updatedAt: new Date() } } }, { upsert: true });
    const queued = await this.posts.find({ channelId: new Types.ObjectId(channelId), platform: 'youtube', source: 'auto', status: 'queued' }).select('_id').lean();
    for (const p of queued) await this.publish.cancel(channelId, String(p._id)).catch(() => undefined);
    this.logger.warn(`Auto-publish paused for ${channelId}: ${reason} (${queued.length} waiting posts cancelled)`);
  }

  /** When the source videos went up and how many views they have (youtubeId -> info); uploads and unknown ids are simply missing. */
  private async sourceInfo(ids: Array<string | undefined>): Promise<Map<string, { publishedAt: Date; views: number }>> {
    const wanted = [...new Set(ids.filter((x): x is string => !!x && !x.startsWith('up_')))];
    if (!wanted.length) return new Map();
    const docs = await this.videos.find({ youtubeId: { $in: wanted } }).select('youtubeId publishedAt viewCount').lean();
    return new Map(docs.filter((d) => d.publishedAt).map((d) => [d.youtubeId, { publishedAt: new Date(d.publishedAt as Date), views: d.viewCount ?? 0 }]));
  }

  /** How many of the last 3 days' posts (not cancelled) were cut from each source video (youtubeId -> count). */
  private async recentSourceUses(channelId: Types.ObjectId, now: Date): Promise<Map<string, number>> {
    const since = new Date(now.getTime() - 3 * 86_400_000);
    const posts = await this.posts.find({ channelId, platform: 'youtube', createdAt: { $gte: since }, status: { $nin: ['cancelled', 'failed'] } }).select('reelId').lean();
    const reels = posts.length ? await this.reels.find({ _id: { $in: posts.map((p) => p.reelId) } }).select('clips.youtubeId').lean() : [];
    const out = new Map<string, number>();
    for (const r of reels) for (const id of new Set((r.clips ?? []).map((c) => c.youtubeId).filter(Boolean))) out.set(id as string, (out.get(id as string) ?? 0) + 1);
    return out;
  }

  /**
   * What was posted lately, for the repeat rules (Nov 13 audit): the stories of the last SAME_STORY_DAYS days (embeddings), posts per
   * source video in the last SOURCE_WINDOW_DAYS, and posts per person in the last 7 days.
   */
  private async postedHistory(channelId: Types.ObjectId, now: Date) {
    const since = new Date(now.getTime() - SAME_STORY_DAYS * 86_400_000);
    const posts = await this.posts.find({ channelId, platform: 'youtube', createdAt: { $gte: since }, status: { $nin: ['cancelled', 'failed'] } }).select('reelId createdAt').lean();
    const when = new Map(posts.map((p) => [String(p.reelId), new Date(p.createdAt as Date).getTime()]));
    const reels = posts.length ? await this.reels.find({ _id: { $in: posts.map((p) => p.reelId) } }).select('+embedding clips.youtubeId entityNames').lean() : [];
    const stories: number[][] = [];
    const sourcePosts = new Map<string, number>();
    const personUses = new Map<string, number>();
    for (const r of reels) {
      const at = when.get(String(r._id)) ?? 0;
      if ((r as any).embedding?.length) stories.push((r as any).embedding);
      if (at >= now.getTime() - SOURCE_WINDOW_DAYS * 86_400_000) {
        for (const id of new Set((r.clips ?? []).map((c) => c.youtubeId).filter(Boolean))) sourcePosts.set(id as string, (sourcePosts.get(id as string) ?? 0) + 1);
      }
      if (at >= now.getTime() - 7 * 86_400_000) {
        for (const n of new Set((r.entityNames ?? []).filter((x) => !isBrandName(x)).map((x) => x.toLowerCase()))) personUses.set(n, (personUses.get(n) ?? 0) + 1);
      }
    }
    return { stories, sourcePosts, personUses };
  }

  /** Why a reel would repeat what the channel just posted (null = it does not). */
  private repeatReason(
    r: { embedding?: number[]; clips?: Array<{ youtubeId?: string }>; critique?: { story?: boolean } },
    h: { stories: number[][]; sourcePosts: Map<string, number> },
    info: Map<string, { publishedAt: Date; views: number }> = new Map(),
  ): string | null {
    const sim = Math.max(0, ...h.stories.map((e) => cosine(r.embedding, e)));
    if (sim >= SAME_STORY) return 'Same story as a reel posted in the last 30 days';
    for (const id of new Set((r.clips ?? []).map((c) => c.youtubeId).filter((x): x is string => !!x))) {
      const used = h.sourcePosts.get(id) ?? 0;
      const s = info.get(id);
      // a big video that is still new may give more posts (sourcePostCap); hot mode off: the old limit of 2
      const cap = this.cfg.REEL_HOT_MODE && s ? sourcePostCap(s.views, (Date.now() - s.publishedAt.getTime()) / 86_400_000, this.cfg.REEL_STORY_MODE && !!r.critique?.story) : sourcePostCap(undefined, undefined);
      if (used >= cap) return `Its video already gave ${used} posts in the last ${SOURCE_WINDOW_DAYS} days`;
    }
    return null;
  }

  /** The ranking lifts learned from this channel's own posts (appeal-model.ts); refit at most once a day, defaults until enough posts. */
  async appealModel(channelId: Types.ObjectId, now = new Date()): Promise<AppealModel> {
    const k = `appeal-model:${channelId}`;
    const doc = await this.settingsModel.findOne({ key: k }).lean();
    const stored = doc?.value as AppealModel | undefined;
    const cur = stored?.opener && stored?.topic ? withAge(stored) : undefined; // a model stored before the age tiers keeps its lifts
    if (cur?.fittedAt && now.getTime() - new Date(cur.fittedAt).getTime() < 24 * 3_600_000) return cur;
    try {
      const fitted = await this.refitAppealModel(channelId, now);
      await this.settingsModel.updateOne({ key: k }, { $set: { value: fitted } }, { upsert: true });
      if (fitted.n) this.logger.log(`Appeal model refit on ${fitted.n} posts: opener ${JSON.stringify(fitted.opener)}, topic ${JSON.stringify(fitted.topic)}, age ${JSON.stringify(fitted.age)}`);
      return fitted;
    } catch (err) {
      this.logger.warn(`Appeal model refit failed: ${errMsg(err)}`);
      return cur ?? DEFAULT_APPEAL_MODEL;
    }
  }

  /**
   * The points of the story score, learned from this channel's own posts on every platform (views three days after posting), at most once a
   * day. A fit that does not rank reels it has not seen is not used (MIN_RHO). Null when story mode is off. The result of the daily
   * self-check, for the new score and for the old critic score side by side, is kept in `story-health:<channel>` (developer report).
   */
  async storyModel(channelId: Types.ObjectId, now = new Date()): Promise<StoryModel | null> {
    if (!this.cfg.REEL_STORY_MODE) return null;
    const k = `story-model:${channelId}`;
    const stored = (await this.settingsModel.findOne({ key: k }).lean())?.value as (StoryModel & { version?: string; checkedAt?: string }) | undefined;
    const cur: StoryModel = stored?.weights && stored.version === FACTS_VERSION ? stored : DEFAULT_STORY_MODEL;
    if (stored?.version === FACTS_VERSION && stored.checkedAt && now.getTime() - new Date(stored.checkedAt).getTime() < 24 * 3_600_000) return cur;
    try {
      const posts = await this.posts.find({ channelId, status: 'published', publishedAt: { $lte: new Date(now.getTime() - 72 * 3_600_000) } }).select('_id reelId platform publishedAt').lean();
      const snaps = await this.metrics.find({ postId: { $in: posts.map((p) => p._id) }, checkpoint: { $in: ['48h', '3d'] } }).select('postId checkpoint views').lean();
      const views = new Map<string, number>();
      for (const c of ['48h', '3d']) for (const s of snaps) if (s.checkpoint === c) views.set(String(s.postId), s.views ?? 0); // 3 days wins when both exist
      const reels = await this.reels.find({ _id: { $in: posts.map((p) => p.reelId) }, factsVersion: FACTS_VERSION }).select('facts scores.overall clips.youtubeId').lean();
      const byId = new Map(reels.map((r) => [String(r._id), r]));
      const info = await this.sourceInfo(reels.flatMap((r) => (r.clips ?? []).map((c) => c.youtubeId)));
      const input = posts.flatMap((p) => {
        const r = byId.get(String(p.reelId));
        const v = views.get(String(p._id));
        if (!r?.facts || v === undefined || !p.publishedAt) return [];
        const at = new Date(p.publishedAt);
        const src = youngestSource(r.clips, info);
        return [{ reelId: String(r._id), platform: p.platform, views: v, at, facts: r.facts, recent: !!src && (at.getTime() - src.publishedAt.getTime()) / 86_400_000 <= RECENT_SOURCE_DAYS }];
      });
      const rows = storyRows(input);
      const fit = fitStoryModel(rows, now);
      const next = fit.used ? fit.model : cur;
      await this.settingsModel.updateOne({ key: k }, { $set: { value: { ...next, version: FACTS_VERSION, checkedAt: now.toISOString() } } }, { upsert: true });
      const ids = [...new Set(input.map((x) => x.reelId))]; // storyRows keeps this order
      const health = {
        at: now.toISOString(),
        reels: rows.length,
        story: scoreHealth(rows.map((r) => ({ score: storyScore(r.facts, next, { recent: r.recent }), lift: r.lift, at: r.at }))),
        critic: scoreHealth(rows.map((r, i) => ({ score: byId.get(ids[i])?.scores?.overall ?? 0, lift: r.lift, at: r.at }))),
        heldOut: fit.rho === null ? null : Math.round(fit.rho * 100) / 100,
        refit: fit.used,
      };
      await this.settingsModel.updateOne({ key: `story-health:${channelId}` }, { $set: { value: health } }, { upsert: true });
      this.logger.log(`Story score: ${rows.length} reels, held-out match ${health.heldOut ?? 'n/a'} (${fit.used ? 'points refit' : 'points kept'}); last ${health.story.n} reels: story ${health.story.rho}, critic ${health.critic.rho}`);
      return next;
    } catch (err) {
      this.logger.warn(`Story score refit failed: ${errMsg(err)}`);
      return cur;
    }
  }

  /** Fits the lifts on every posted YouTube reel's views about 48 hours after posting. */
  async refitAppealModel(channelId: Types.ObjectId, now = new Date()): Promise<AppealModel> {
    const posts = await this.posts.find({ channelId, platform: 'youtube', status: 'published', publishedAt: { $lte: new Date(now.getTime() - 48 * 3_600_000) } }).select('_id reelId latestMetrics publishedAt').lean();
    if (!posts.length) return { ...DEFAULT_APPEAL_MODEL, fittedAt: now.toISOString() };
    const at48 = await this.metrics.find({ postId: { $in: posts.map((p) => p._id) }, checkpoint: '48h' }).select('postId views').lean();
    const v48 = new Map(at48.map((m) => [String(m.postId), m.views ?? 0]));
    const reels = await this.reels.find({ _id: { $in: posts.map((p) => p.reelId) } }).select('hookText concept packaging.title clips.youtubeId openingMode').lean();
    const byId = new Map(reels.map((r) => [String(r._id), r]));
    const info = await this.sourceInfo(reels.flatMap((r) => (r.clips ?? []).map((c) => c.youtubeId)));
    const rows = posts
      .map((p) => {
        const r = byId.get(String(p.reelId));
        const views = v48.get(String(p._id)) ?? (p as any).latestMetrics?.views;
        if (!r || !Number.isFinite(views)) return null;
        const src = youngestSource(r.clips, info);
        const at = p.publishedAt ? new Date(p.publishedAt as Date).getTime() : null;
        return {
          hook: r.hookText ?? '',
          text: reelText(r),
          views: Number(views),
          ageDays: src && at ? (at - src.publishedAt.getTime()) / 86_400_000 : null,
          postedDaysAgo: at ? (now.getTime() - at) / 86_400_000 : undefined,
          relaxed: (r as any).openingMode === 'relaxed',
          srcViews: src?.views,
        };
      })
      .filter((x): x is NonNullable<typeof x> => !!x);
    // the self-check of the new-video system (hotCheck): the lanes read it when they make a campaign
    try {
      const check = { ...hotCheck(rows), at: now.toISOString() };
      await this.settingsModel.updateOne({ key: `hot-check:${channelId}` }, { $set: { value: check } }, { upsert: true });
      if (!check.relaxedEnabled) this.logger.warn(`Relaxed opening rules are OFF for ${channelId}: ${check.relaxed.n} relaxed reels have median ${check.relaxed.median} views against ${check.strict.median} for ${check.strict.n} strict ones`);
    } catch (err) {
      this.logger.warn(`Hot check failed: ${errMsg(err)}`);
    }
    return { ...fitAppealModel(rows, now), fittedAt: now.toISOString() };
  }

  /** The channel's own last-3-day traffic share by person (lowercase name -> 0..1), from the latest signal snapshot. */
  private async ownShares(channelId: Types.ObjectId): Promise<Map<string, number>> {
    try {
      const snap: any = await this.posts.db.collection('reel_signals').findOne({ channelId }, { sort: { date: -1 }, projection: { 'own.byEntity': 1 } });
      return new Map<string, number>((snap?.own?.byEntity ?? []).map((e: any) => [String(e.key).toLowerCase(), Number(e.share3d) || 0]));
    } catch {
      return new Map();
    }
  }

  // ------------------------------------------------------------------ planning

  /**
   * Fills today's posting slots. Safe to call often (every 10 minutes): it does nothing when the switch is off, when no slot is empty,
   * or when there is nothing to add. The day is built in two steps:
   *  - before 7:00 AM New York: only reels made today, and only once today's campaigns are finished (a top-up may still be coming);
   *  - from 7:00 AM: whatever slots are still empty are filled from the stock of finished, unposted reels of earlier days, so the day
   *    always has its five posts. Later calls add reels that finish late to slots that are still empty.
   * A person appears in at most two posts a day (see chooseReels).
   */
  async plan(channelId: string, now = new Date()) {
    const s = await this.settings(channelId);
    if (!s.enabled) return { status: 'off' as const };
    if (s.pausedReason) return { status: 'paused' as const, reason: s.pausedReason };
    const cid = new Types.ObjectId(channelId);
    const date = nyDate(now);
    const beforeLock = now.getTime() < lockAt(date).getTime();

    // Cheap exit first: no empty slot left today means nothing to do.
    const existing = await this.days.findOne({ channelId: cid, date }).lean();
    const taken = (existing?.items ?? []).map((i) => i.slot);
    const slowed = !!s.slowUntil && s.slowUntil.getTime() > now.getTime();
    const empty = freeSlots({ date, now, slots: slowed ? slowSlots(s.slots) : s.slots, extraSlots: slowed ? [] : s.extraSlots, taken, spacingMin: s.spacingMin });
    if (!empty.length) return { status: 'already-planned' as const };

    const run = await this.runs.findOne({ channelId: cid, date }).lean();
    // A day whose run was skipped or failed still has its posts: after the lock they come from the stock of finished reels (Dec 31 2026: the disk was
    // full, the run was skipped and ready reels waited unposted). A run the client paused stays silent, as before.
    const stockOnly = !!run && !beforeLock && ['skipped', 'failed'].includes(run.status) && run.reason !== PAUSED_BY_CLIENT;
    if (!run || (!stockOnly && (run.status !== 'started' || !run.campaignId))) return { status: 'no-run' as const };
    const camps = await this.campaigns
      .find({ $or: [{ _id: { $in: [run.campaignId, run.exploreCampaignId].filter(Boolean) } }, { channelId: cid, origin: 'daily', dailyDate: date }] })
      .select('status track')
      .lean();
    const ids = camps.map((c) => c._id as Types.ObjectId);
    const stillMaking = camps.some((c) => !TERMINAL_CAMPAIGN_STATUSES.includes(c.status));
    // a failed main topic is about to be replaced by the next-best one (see DailyService.rescue): wait for it instead of planning a half day
    const mainCamp = camps.find((c) => String(c._id) === String(run.campaignId));
    const replacementComing = mainCamp?.status === 'failed' && !run.rescueExhausted && (run.fallbackCount ?? 0) < MAX_FALLBACKS;
    if (beforeLock && (stillMaking || replacementComing)) return { status: 'still-making' as const };

    const publisher = this.registry.get('youtube');
    const account = publisher ? await publisher.getAccountStatus(channelId).catch(() => null) : null;
    if (!account || account.state !== 'ok') return { status: 'youtube-not-connected' as const };

    // claim the day for this pass (a second worker or a repeated tick finds it claimed and stops)
    const staleBefore = new Date(now.getTime() - 10 * 60_000);
    if (!existing) {
      try {
        await this.days.create({ channelId: cid, date, status: 'planning', mode: 'rotation', fillingAt: now });
      } catch (err: any) {
        if (err?.code === 11000) return { status: 'already-planned' as const };
        throw err;
      }
    } else {
      const claimed = await this.days.updateOne({ _id: existing._id, $or: [{ fillingAt: null }, { fillingAt: { $exists: false } }, { fillingAt: { $lt: staleBefore } }] }, { $set: { fillingAt: now } });
      if (!claimed.modifiedCount) return { status: 'already-planned' as const };
    }

    try {
      const trackOf = new Map(camps.map((c) => [String(c._id), (c.track ?? 'main') as ReelTrack]));
      const plannedIds = new Set((existing?.items ?? []).map((i) => String(i.reelId)));
      const plannedReels = plannedIds.size ? await this.reels.find({ _id: { $in: [...plannedIds].map((x) => new Types.ObjectId(x)) } }).select('entitySlugs clips.youtubeId packaging.title hookText concept').lean() : [];
      const held: Array<{ reelId: Types.ObjectId; title: string; reason: string }> = [...(existing?.held ?? [])];
      const heldIds = new Set(held.map((h) => String(h.reelId)));

      const shares = await this.ownShares(cid);
      const recentUses = await this.recentSourceUses(cid, now);
      const model = await this.appealModel(cid, now);
      const story = await this.storyModel(cid, now);
      const history = await this.postedHistory(cid, now).catch((err) => {
        this.logger.warn(`Posted history unavailable, repeat rules skipped this pass: ${errMsg(err)}`);
        return { stories: [] as number[][], sourcePosts: new Map<string, number>(), personUses: new Map<string, number>() };
      });
      // Repeats (same story within 30 days, or a video that already gave MAX_POSTS_PER_SOURCE posts in 14 days) are kept aside and
      // used only when the day cannot be filled otherwise (Nov 13 audit: a re-posted story earned 260 views after 13,148).
      const repeats: Array<PlanReel & { title: string; campaignId: Types.ObjectId; source: 'fresh' | 'stock'; why: string }> = [];
      const candidates = async (filter: Record<string, unknown>, limit: number, source: 'fresh' | 'stock', want: number) => {
        // newest first, NOT by critic score: the score does not predict views, the ranking below picks (appeal)
        const rows = await this.reels
          .find({ channelId: cid, status: 'todo', _id: { $nin: [...plannedIds].map((x) => new Types.ObjectId(x)) }, ...filter })
          .select('+embedding campaignId facts scores.overall critique.verdict critique.story packaging.title concept hookText entitySlugs entityNames createdAt clips.youtubeId')
          .sort({ createdAt: -1 })
          .limit(limit)
          .lean();
        const good: Array<PlanReel & { title: string; campaignId: Types.ObjectId }> = [];
        // what ranks a reel: the age and speed of its source video and the channel's own traffic for the person it is about (see appeal)
        const info = await this.sourceInfo(rows.flatMap((r) => (r.clips ?? []).map((c) => c.youtubeId)));
        for (const r of rows) {
          if (good.length >= Math.max(want * 3, 12)) break; // a wider pool than the slots, so the ranking (not the critic's order) picks
          const title = r.packaging?.title || r.concept || 'Reel';
          const pre = await this.publish.preflight(channelId, String(r._id), 'youtube', { privacy: s.privacy, scheduleAt: null }).catch((e) => ({ canPublish: false, issues: [{ level: 'error', message: errMsg(e) }] }));
          const errors = (pre.issues as Array<{ level: string; message: string }>).filter((i) => i.level === 'error').map((i) => i.message);
          const reason = gateReason({ score: r.scores?.overall ?? null, verdict: r.critique?.verdict ?? null, preflightErrors: errors, hasActivePost: false, minScore: s.minScore, story: !!story && !!r.critique?.story });
          if (reason) {
            if (source === 'fresh' && !heldIds.has(String(r._id))) {
              held.push({ reelId: r._id, title, reason });
              heldIds.add(String(r._id));
            }
            continue;
          }
          const item = { id: String(r._id), score: r.scores?.overall ?? 0, entities: r.entitySlugs ?? [], createdAt: new Date(r.createdAt as Date).getTime(), title, campaignId: r.campaignId as Types.ObjectId, track: source === 'fresh' ? trackOf.get(String(r.campaignId)) : undefined, ...appealInputs(r, youngestSource(r.clips, info), shares, Date.now(), recentUses, model, history.personUses, this.cfg.REEL_HOT_MODE, story) };
          const why = this.repeatReason(r as any, history, info);
          if (why) {
            repeats.push({ ...item, source, why });
            continue;
          }
          good.push(item);
        }
        return good;
      };

      let fresh = await candidates({ campaignId: { $in: ids } }, 40, 'fresh', empty.length);
      // The stock is only used after the lock, and only for as many slots as are still empty after today's own reels.
      let stock = !beforeLock && fresh.length < empty.length ? await candidates({ campaignId: { $nin: ids } }, 60, 'stock', empty.length * 2) : [];
      if (!beforeLock && fresh.length + stock.length < empty.length && repeats.length) {
        // not enough new stories: a repeat is better than an empty slot (it still loses to every non-repeat)
        fresh = [...fresh, ...repeats.filter((r) => r.source === 'fresh')];
        stock = [...stock, ...repeats.filter((r) => r.source === 'stock')];
      } else {
        for (const r of repeats) if (r.source === 'fresh' && !heldIds.has(r.id)) {
          held.push({ reelId: new Types.ObjectId(r.id), title: r.title, reason: r.why });
          heldIds.add(r.id);
        }
      }
      const brandSlug = (slug: string) => /mecca|^unique$/.test(slug);
      const picks = chooseReels({ need: empty.length, fresh, stock, useStock: !beforeLock, plannedEntities: plannedReels.map((r) => r.entitySlugs ?? []), plannedSources: plannedReels.map((r) => (r.clips ?? []).map((c) => c.youtubeId).filter((x): x is string => !!x)), plannedTracks: (existing?.items ?? []).map((i) => i.track), plannedCommentary: plannedReels.filter((r) => isCommentary({ hook: r.hookText, title: r.packaging?.title, text: reelText(r) })).length, maxCommentary: this.cfg.REEL_COMMENTARY_PER_DAY, ignore: brandSlug });

      if (!picks.length) {
        if (!existing?.items?.length) {
          const reason = beforeLock ? 'No reel passed the checks yet' : 'No reel passed the checks today';
          await this.days.updateOne({ channelId: cid, date }, { $set: { status: 'skipped', reason, held, fillingAt: null } });
          return { status: 'skipped' as const, reason };
        }
        await this.days.updateOne({ channelId: cid, date }, { $set: { held, fillingAt: null } });
        return { status: 'nothing-to-add' as const };
      }

      // The strongest reels are kept when there are fewer slots than reels. Until the slots have shown enough, the order is random (a fair
      // test of every slot); afterwards slots are chosen by Thompson sampling, with an exploration floor so no slot is ever dropped.
      const obs = rankObservations(await this.slotPosts(channelId));
      const useBandit = banditReady(obs, empty);
      const mode: 'rotation' | 'bandit' = useBandit ? 'bandit' : 'rotation';
      const seed = `${channelId}:${date}:${taken.length}`;
      const assigned = useBandit ? assignBandit(picks, empty, posteriors(obs, empty), seed) : assignRotation(picks, empty, seed);
      const owner = await this.channels.findOne({ _id: cid }).select('userId').lean();
      if (!owner?.userId) throw new Error('Channel owner not found');
      const meta = new Map([...fresh, ...stock].map((x) => [x.id, x]));
      const items: AutoDayItem[] = [];
      // Each post goes out at a random time within 30 minutes either side of its slot (never within 12 minutes of another post).
      const times = (existing?.items ?? []).map((i) => new Date(i.runAt).getTime());
      for (const { item, slot } of [...assigned].sort((x, y) => x.slot.localeCompare(y.slot))) {
        const runAt = jitterRunAt({ date, slot, seed: `${channelId}:${date}:${slot}`, earliest: now.getTime() + MIN_LEAD_MIN * 60_000, others: times });
        times.push(runAt.getTime());
        const info = meta.get(item.id)!;
        const track: ReelTrack = item.source === 'stock' ? 'stock' : (trackOf.get(String(info.campaignId)) ?? 'main');
        try {
          const post = await this.publish.createAutoPost(channelId, String(owner.userId), item.id, { runAt, slot, planDate: date, mode, privacy: s.privacy, track, score: item.score });
          items.push({ reelId: new Types.ObjectId(item.id), postId: new Types.ObjectId(post.id), slot, runAt, score: item.score, track, title: info.title });
        } catch (err) {
          if (!heldIds.has(item.id)) held.push({ reelId: new Types.ObjectId(item.id), title: info.title, reason: errMsg(err) });
        }
      }
      await this.days.updateOne(
        { channelId: cid, date },
        { $set: { status: 'planned', mode, held, fillingAt: null }, $unset: { reason: '' }, ...(items.length ? { $push: { items: { $each: items } } } : {}) },
      );
      const fromStock = items.filter((i) => i.track === 'stock').length;
      this.logger.log(
        `Auto-publish ${date} for ${channelId}: ${items.length} post(s) added (${items.map((i) => i.slot).join(', ')}), ${fromStock} from the stock, ${empty.length - items.length} slot(s) still empty`,
      );
      return { status: 'planned' as const, planned: items.length, fromStock, held: held.length, mode };
    } catch (err) {
      // release the claim; a day that was only just created is removed so the next tick starts clean
      if (!existing) await this.days.deleteOne({ channelId: cid, date, status: 'planning' });
      else await this.days.updateOne({ _id: existing._id }, { $set: { fillingAt: null } });
      throw err;
    }
  }

  // ------------------------------------------------------------------ what the Daily tab shows

  async overview(channelId: string) {
    const cid = new Types.ObjectId(channelId);
    const [s, today, recentDays, baseline] = await Promise.all([
      this.settings(channelId),
      this.days.findOne({ channelId: cid, date: nyDate() }).lean(),
      this.days.find({ channelId: cid }).sort({ date: -1 }).limit(7).lean(),
      this.shortsBaseline(channelId),
    ]);
    const postIds = recentDays.flatMap((d) => d.items.map((i) => i.postId));
    const posts = postIds.length ? await this.posts.find({ _id: { $in: postIds } }).select('status url publishedAt latestMetrics.views error warnings autoPlan').lean() : [];
    const byId = new Map(posts.map((p) => [String(p._id), p]));
    const shape = (d: (typeof recentDays)[number]) => ({
      date: d.date,
      status: d.status,
      reason: d.reason ?? null,
      mode: d.mode,
      items: d.items
        .map((i) => {
          const p = byId.get(String(i.postId));
          return {
            postId: String(i.postId),
            reelId: String(i.reelId),
            title: i.title,
            slot: i.slot,
            runAt: p?.autoPlan?.runAt ?? i.runAt,
            moved: !!p?.autoPlan?.movedByClient,
            track: i.track,
            score: i.score,
            status: p?.status ?? 'queued',
            url: p?.url ?? null,
            views: p?.latestMetrics?.views ?? null,
            error: p?.error ?? null,
          };
        })
        .sort((a, b) => new Date(a.runAt).getTime() - new Date(b.runAt).getTime()),
      held: (d.held ?? []).map((h) => ({ reelId: String(h.reelId), title: h.title, reason: h.reason })),
    });
    return {
      settings: { enabled: s.enabled, privacy: s.privacy, slots: s.slots, extraSlots: s.extraSlots, minScore: s.minScore, maxPerDay: s.maxPerDay, pausedReason: s.pausedReason, pausedAt: s.pausedAt, slowUntil: s.slowUntil ?? null, slowReason: s.slowReason ?? null },
      timezone: 'America/New_York',
      shortsBaseline: baseline ? Math.round(baseline) : null,
      slotReport: await this.slotReport(channelId),
      today: today ? shape(today) : null,
      recent: recentDays.filter((d) => d.date !== nyDate()).map(shape),
    };
  }
}
