import { Inject, Injectable, Logger } from '@nestjs/common';
import { AutoPublishService } from '../publishing/auto-publish.service';
import { FacebookLaneService } from '../publishing/facebook-lane.service';
import { InstagramLaneService } from '../publishing/instagram-lane.service';
import { FacebookReplyService } from '../publishing/facebook-reply.service';
import { LanesService } from './lanes.service';
import { StoryFactsService } from './story-facts.service';
import { LearningService } from '../publishing/learning.service';
import { DailyService } from './daily.service';
import { OpsReportService } from './ops-report.service';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import * as fs from 'fs';
import * as path from 'path';
import { AppConfig, CONFIG } from '../config/config';
import { errMsg } from '../common/errors';
import { ReelCampaign, ReelCampaignDocument, TERMINAL_CAMPAIGN_STATUSES } from '../db/schemas/reel-campaign.schema';
import { Reel, ReelDocument } from '../db/schemas/reel.schema';
import { ReelSource, ReelSourceDocument } from '../db/schemas/reel-source.schema';
import { BUCKETS, StorageService } from '../storage/storage.service';
import { ArchiveService } from '../storage/archive.service';
import { OrchestratorService } from '../queue/orchestrator.service';
import { QueueService } from '../queue/queue.service';
import { CampaignRunnerService } from './campaign-runner.service';
import { removeDir } from './media';
import { videosToEvict } from './source-cache';
import { purgeOldReelVideos } from './reel-retention';
import { MetricsService } from '../publishing/metrics.service';
import { PublishService } from '../publishing/publish.service';
import { YouTubeSessionService } from './youtube-session.service';
import { AlertService } from './alert.service';

const STALE_CAMPAIGN_MS = 20 * 60_000;
const STALE_RENDER_MS = 30 * 60_000;
/** A video in an analysis stage this long with no job on it is stuck; it is restarted at most MAX_SOURCE_RECOVERIES times. */
const STUCK_SOURCE_MS = 3 * 60 * 60_000;
const MAX_SOURCE_RECOVERIES = 3;

/** Self-healing: crash recovery, YouTube session health, temp cleanup, source-cache eviction. */
@Injectable()
export class MaintenanceService {
  private readonly logger = new Logger(MaintenanceService.name);
  private archiving = false;

  constructor(
    @Inject(CONFIG) private readonly cfg: AppConfig,
    @InjectModel(ReelCampaign.name) private readonly campaigns: Model<ReelCampaignDocument>,
    @InjectModel(Reel.name) private readonly reels: Model<ReelDocument>,
    @InjectModel(ReelSource.name) private readonly sources: Model<ReelSourceDocument>,
    private readonly storage: StorageService,
    private readonly archive: ArchiveService,
    private readonly queues: QueueService,
    private readonly orchestrator: OrchestratorService,
    private readonly runner: CampaignRunnerService,
    private readonly session: YouTubeSessionService,
    private readonly publishing: PublishService,
    private readonly metrics: MetricsService,
    private readonly daily: DailyService,
    private readonly autoPublish: AutoPublishService,
    private readonly facebookLane: FacebookLaneService,
    private readonly instagramLane: InstagramLaneService,
    private readonly facebookReply: FacebookReplyService,
    private readonly learning: LearningService,
    private readonly lanes: LanesService,
    private readonly ops: OpsReportService,
    private readonly alerts: AlertService,
    private readonly storyFacts: StoryFactsService,
  ) {}

  async run(task: 'recover' | 'cookie-health' | 'cleanup' | 'metrics' | 'daily' | 'auto-publish' | 'facebook-lane' | 'instagram-lane' | 'facebook-reply' | 'facebook-reply-post' | 'weekly-review' | 'ops-report') {
    if (task === 'facebook-lane') return this.facebookLane.runDue();
    if (task === 'instagram-lane') return this.instagramLane.runDue();
    if (task === 'facebook-reply') return this.facebookReply.runDue();
    if (task === 'facebook-reply-post') return this.facebookReply.runPostDue();
    if (task === 'weekly-review') return this.learning.runWeekly();
    if (task === 'ops-report') return this.ops.buildAll();
    if (task === 'daily') return this.daily.runScheduled();
    if (task === 'auto-publish') return this.autoPublish.runDue();
    if (task === 'recover') return this.recover();
    if (task === 'metrics') return this.metrics.collectDue();
    if (task === 'cookie-health') return this.cookieHealth();
    if (task === 'cleanup') return this.cleanup();
  }

  private async pendingJobIds(queue: 'campaign' | 'render' | 'analyze' | 'download' | 'ingest', key: 'campaignId' | 'reelId' | 'youtubeId'): Promise<Set<string>> {
    const jobs = await this.queues.q[queue].getJobs(['waiting', 'active', 'delayed', 'paused']);
    return new Set(jobs.filter(Boolean).map((j) => String(j.data?.[key])));
  }

  /**
   * A video left in an analysis stage with no job working on it (the last retry timed out: a 107-minute, 15.8k-view video sat in
   * "transcribing" from Oct 30 to Nov 4, and nothing looks at a video that already has a record) is restarted, a few per tick. After
   * MAX_SOURCE_RECOVERIES restarts it is marked failed with the reason, which the ops report lists.
   */
  private async recoverStuckSources() {
    const cutoff = new Date(Date.now() - STUCK_SOURCE_MS);
    const stuck = await this.sources
      .find({ stage: { $in: ['downloaded', 'transcribing', 'mining'] }, updatedAt: { $lt: cutoff }, $or: [{ analyzeLockAt: null }, { analyzeLockAt: { $lt: cutoff } }] })
      .select('youtubeId stage recoveries')
      .limit(3)
      .lean();
    if (!stuck.length) return;
    const pending = await this.pendingJobIds('analyze', 'youtubeId');
    for (const s of stuck) {
      if (pending.has(s.youtubeId)) continue;
      if ((s.recoveries ?? 0) >= MAX_SOURCE_RECOVERIES) {
        await this.sources.updateOne({ youtubeId: s.youtubeId }, { $set: { stage: 'failed', analyzeLockAt: null, error: `stuck in ${s.stage} after ${s.recoveries} restarts` } });
        await this.orchestrator.onSourceSettled(s.youtubeId);
        this.logger.warn(`Video ${s.youtubeId} stayed stuck in ${s.stage} after ${s.recoveries} restarts: marked failed`);
        continue;
      }
      await this.sources.updateOne({ youtubeId: s.youtubeId }, { $inc: { recoveries: 1 }, $set: { analyzeLockAt: null } });
      await this.queues.analyze(s.youtubeId);
      this.logger.log(`Video ${s.youtubeId} was stuck in ${s.stage}: analysis restarted (${(s.recoveries ?? 0) + 1} of ${MAX_SOURCE_RECOVERIES})`);
    }
  }

  /**
   * The same for downloads (Nov 12-16 2026: the Big Meech & 50 Cent video, 22.6k views, and a Tory Lanez video sat in "downloading" for
   * 3+ days after their job was lost, and the stuck-video check above only looked at analysis stages). A video queued or downloading
   * for STUCK_SOURCE_MS with no download job is re-queued (lock cleared), at most MAX_SOURCE_RECOVERIES times, then marked failed.
   * Skipped while the YouTube session needs a login: those videos are parked as "blocked" and released on reconnect.
   */
  private async recoverStuckDownloads() {
    if ((await this.session.state()).status === 'needs_login') return;
    const cutoff = new Date(Date.now() - STUCK_SOURCE_MS);
    const stuck = await this.sources
      .find({ stage: { $in: ['queued', 'downloading'] }, updatedAt: { $lt: cutoff }, $or: [{ downloadLockAt: null }, { downloadLockAt: { $lt: cutoff } }] })
      .select('youtubeId stage recoveries')
      .limit(3)
      .lean();
    if (!stuck.length) return;
    const pending = new Set([...(await this.pendingJobIds('download', 'youtubeId')), ...(await this.pendingJobIds('ingest', 'youtubeId'))]);
    for (const s of stuck) {
      if (pending.has(s.youtubeId)) continue;
      if ((s.recoveries ?? 0) >= MAX_SOURCE_RECOVERIES) {
        await this.sources.updateOne({ youtubeId: s.youtubeId }, { $set: { stage: 'failed', downloadLockAt: null, error: `stuck in ${s.stage} after ${s.recoveries} restarts` } });
        await this.orchestrator.onSourceSettled(s.youtubeId);
        this.logger.warn(`Video ${s.youtubeId} stayed stuck in ${s.stage} after ${s.recoveries} restarts: marked failed`);
        continue;
      }
      await this.sources.updateOne({ youtubeId: s.youtubeId }, { $inc: { recoveries: 1 }, $set: { downloadLockAt: null } });
      await this.queues.download(s.youtubeId);
      this.logger.log(`Video ${s.youtubeId} was stuck in ${s.stage}: download restarted (${(s.recoveries ?? 0) + 1} of ${MAX_SOURCE_RECOVERIES})`);
    }
  }

  async recover() {
    // Publishing housekeeping first; it must never stop campaign recovery below.
    try {
      await this.publishing.resumeReconnectBlocked();
      await this.publishing.requeueStuck();
    } catch (err) {
      this.logger.warn(`Publish recovery failed: ${errMsg(err)}`);
    }
    try {
      await this.daily.rescue();
    } catch (err) {
      this.logger.warn(`Daily rescue failed: ${errMsg(err)}`);
    }
    try {
      await this.lanes.analyzeNewUploads(); // new uploads become reel material the same day (checked at most every 45 minutes)
    } catch (err) {
      this.logger.warn(`New-upload analysis failed: ${errMsg(err)}`);
    }
    try {
      await this.storyFacts.backfill(); // facts of new moments and reels, before anything is chosen from them
    } catch (err) {
      this.logger.warn(`Story facts failed: ${errMsg(err)}`);
    }
    try {
      await this.lanes.newsReels(); // a same-day reel from each new long video once it is analyzed
    } catch (err) {
      this.logger.warn(`News reels failed: ${errMsg(err)}`);
    }
    try {
      await this.recoverStuckSources();
    } catch (err) {
      this.logger.warn(`Stuck-video recovery failed: ${errMsg(err)}`);
    }
    try {
      await this.recoverStuckDownloads();
    } catch (err) {
      this.logger.warn(`Stuck-download recovery failed: ${errMsg(err)}`);
    }
    try {
      await this.alerts.check(); // developer push alerts (pipeline/alerts.ts), at most once per problem per 12 h
    } catch (err) {
      this.logger.warn(`Alert check failed: ${errMsg(err)}`);
    }
    const session = await this.session.state();
    // Re-login happened → release blocked sources.
    if (session.status === 'ok') {
      const blocked = await this.sources.find({ stage: 'blocked' }).select('youtubeId').lean();
      for (const b of blocked) {
        await this.sources.updateOne({ youtubeId: b.youtubeId, stage: 'blocked' }, { $set: { stage: 'queued', error: null } });
        await this.queues.download(b.youtubeId);
      }
    }

    const stale = await this.campaigns
      .find({ status: { $nin: TERMINAL_CAMPAIGN_STATUSES }, updatedAt: { $lt: new Date(Date.now() - STALE_CAMPAIGN_MS) } })
      .lean();
    if (!stale.length) return;
    const pendingCampaigns = await this.pendingJobIds('campaign', 'campaignId');
    const pendingRenders = await this.pendingJobIds('render', 'reelId');

    for (const c of stale) {
      const id = String(c._id);
      try {
        if (c.cancelRequested) continue;
        switch (c.status) {
          case 'queued':
          case 'researching':
            if (!pendingCampaigns.has(id)) await this.queues.campaign('research', id);
            break;
          case 'sourcing':
            if (!pendingCampaigns.has(id)) await this.queues.campaign('source', id);
            break;
          case 'composing':
            if (!pendingCampaigns.has(id)) await this.queues.campaign('compose', id);
            break;
          case 'preparing':
            for (const ref of c.sources.filter((s) => s.status === 'pending')) await this.runner.kickSource(ref, c.channelId);
            await this.orchestrator.refreshPreparing(id);
            break;
          case 'rendering': {
            const stuck = await this.reels
              .find({ campaignId: c._id, status: { $in: ['queued', 'rendering'] }, updatedAt: { $lt: new Date(Date.now() - STALE_RENDER_MS) } })
              .select('_id')
              .lean();
            for (const r of stuck) if (!pendingRenders.has(String(r._id))) await this.queues.render(String(r._id));
            await this.orchestrator.onReelSettled(id);
            break;
          }
        }
        await this.campaigns.updateOne({ _id: c._id }, { $set: { updatedAt: new Date() } });
      } catch (err) {
        this.logger.warn(`Recovery of campaign ${id} failed: ${errMsg(err)}`);
      }
    }
  }

  private async cookieHealth() {
    const s = await this.session.state();
    if (s.status === 'ok') await this.session.check();
  }

  private async cleanup() {
    // 1) Orphan job dirs (crashed jobs) older than 3h.
    const jobs = path.join(this.cfg.REEL_WORK_DIR, 'jobs');
    if (fs.existsSync(jobs)) {
      for (const d of fs.readdirSync(jobs)) {
        const full = path.join(jobs, d);
        try {
          if (Date.now() - fs.statSync(full).mtimeMs > 3 * 3600_000) removeDir(full);
        } catch {
          /* ignore */
        }
      }
    }

    // 2) Source-video cache (LRU). Transcripts/moments/audio stay; only the large mp4 is evicted.
    const capBytes = this.cfg.REEL_SOURCE_CACHE_GB * 1024 ** 3;
    await this.cleanupUploads();
    await this.cleanupOldReelVideos();
    const present = await this.sources.find({ videoPresent: true, kind: { $ne: 'upload' } }).sort({ lastUsedAt: 1 }).select('youtubeId videoKey sizeBytes lastUsedAt archivedAt').lean();
    const busy = new Set(
      (await this.reels.find({ status: { $in: ['queued', 'rendering'] } }).select('clips.youtubeId').lean()).flatMap((r) => r.clips.map((c) => c.youtubeId)),
    );
    const leaving = new Set(videosToEvict(present, { capBytes, busy, storageOn: this.archive.enabled }));
    for (const s of present) {
      if (!leaving.has(s.youtubeId) || !s.videoKey) continue;
      await this.storage.remove(BUCKETS.sources, s.videoKey);
      await this.sources.updateOne({ youtubeId: s.youtubeId }, { $set: { videoPresent: false } });
      this.logger.log(`Evicted cached source ${s.youtubeId} (${((s.sizeBytes ?? 0) / 1e6).toFixed(0)}MB)`);
    }
    // After the eviction, never beside it (Dec 31 2026: 19 videos left the server while their copy was still being made). In the background: a big
    // upload must not hold up the posting tasks in this queue.
    void this.archiveNew();
  }

  /** Copy source videos that are not in the shared storage yet, longest unused first (they leave the server first). Never throws. */
  private async archiveNew(max = 12) {
    if (!this.archive.enabled || this.archiving) return;
    this.archiving = true;
    try {
      const todo = await this.sources.find({ videoPresent: true, kind: { $ne: 'upload' }, archivedAt: null }).sort({ lastUsedAt: 1 }).limit(max).select('youtubeId videoKey').lean();
      for (const s of todo) {
        const stat = s.videoKey ? await this.storage.stat(BUCKETS.sources, s.videoKey) : null;
        if (!stat) continue;
        if (await this.archive.store(s.youtubeId, () => this.storage.getStream(BUCKETS.sources, s.videoKey!), stat.size)) {
          await this.sources.updateOne({ youtubeId: s.youtubeId }, { $set: { archivedAt: new Date() } });
          this.logger.log(`Stored a copy of ${s.youtubeId} (${(stat.size / 1e6).toFixed(0)}MB)`);
        } else this.logger.warn(`The stored copy of ${s.youtubeId} is not complete; trying again next hour`);
      }
    } catch (err) {
      this.logger.warn(`Storing source videos stopped: ${errMsg(err).slice(0, 200)}`);
    } finally {
      this.archiving = false;
    }
  }

  /** Rendered videos of reels posted more than REEL_VIDEO_KEEP_DAYS ago (a 2-3 minute reel is ~100 MB). Never fails the clean-up. */
  private async cleanupOldReelVideos() {
    try {
      const posts = this.reels.db.collection("reel_posts");
      const n = await purgeOldReelVideos(
        {
          findOld: async (cutoff, limit) =>
            (await this.reels.find({ status: 'posted', postedAt: { $lt: cutoff }, 'assets.videoKey': { $exists: true, $ne: null } }).sort({ postedAt: 1 }).limit(limit).select('assets.videoKey').lean()).map((r) => ({
              id: String(r._id),
              videoKey: String(r.assets?.videoKey ?? ''),
            })),
          hasActivePost: async (id) => (await posts.countDocuments({ reelId: new Types.ObjectId(id), status: { $in: ['queued', 'uploading', 'processing', 'scheduled', 'publishing'] } })) > 0,
          removeVideo: (key) => this.storage.remove(BUCKETS.reels, key),
          markPurged: async (id) => {
            await this.reels.updateOne({ _id: id }, { $unset: { 'assets.videoKey': 1 } });
          },
        },
        new Date(),
        this.cfg.REEL_VIDEO_KEEP_DAYS,
      );
      if (n) this.logger.log(`Deleted the video of ${n} reel(s) posted more than ${this.cfg.REEL_VIDEO_KEEP_DAYS} days ago`);
    } catch (err) {
      this.logger.warn(`Old reel video clean-up skipped: ${err instanceof Error ? err.message : err}`);
    }
  }

  /** Raw uploads: delete the original 24 h after its working copy exists (7 days at most); drop uploads abandoned for 3 days. */
  private async cleanupUploads() {
    const uploads = this.campaigns.db.collection('reel_uploads');
    const now = Date.now();
    const done = await uploads.find({ status: 'uploaded', rawDeletedAt: null }).toArray();
    for (const u of done) {
      const src = await this.sources.findOne({ youtubeId: u.sourceId }).select('videoPresent stage').lean();
      const age = now - new Date(u.completedAt ?? u.updatedAt).getTime();
      const ready = !!src?.videoPresent;
      if ((ready && age > 24 * 3600_000) || age > 7 * 24 * 3600_000) {
        fs.rmSync(path.dirname(String(u.rawPath)), { recursive: true, force: true });
        await uploads.updateOne({ _id: u._id }, { $set: { rawDeletedAt: new Date() } });
        await this.sources.updateOne({ youtubeId: u.sourceId }, { $unset: { rawPath: '' } });
        this.logger.log(`Deleted raw upload ${u._id} (${ready ? 'working copy ready' : 'expired'})`);
      }
    }
    const stale = await uploads.find({ status: 'uploading', updatedAt: { $lt: new Date(now - 3 * 24 * 3600_000) } }).toArray();
    for (const u of stale) {
      fs.rmSync(path.dirname(String(u.rawPath)), { recursive: true, force: true });
      await uploads.updateOne({ _id: u._id }, { $set: { status: 'expired', rawDeletedAt: new Date() } });
      this.logger.log(`Dropped abandoned upload ${u._id}`);
    }
  }
}
