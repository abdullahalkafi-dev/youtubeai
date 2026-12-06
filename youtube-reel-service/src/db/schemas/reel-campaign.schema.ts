import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Schema as MongooseSchema, Types } from 'mongoose';
import { softDelete } from './soft-delete';

export const CAMPAIGN_STATUSES = [
  'queued',
  'researching',
  'sourcing',
  'preparing', // downloading + transcribing + mining the chosen source videos
  'composing', // director -> critic -> revision -> packaging
  'rendering',
  'completed',
  'partial',
  'failed',
  'cancelled',
] as const;
export type CampaignStatus = (typeof CAMPAIGN_STATUSES)[number];
export const TERMINAL_CAMPAIGN_STATUSES: CampaignStatus[] = ['completed', 'partial', 'failed', 'cancelled'];

/** Where a campaign's reels come from: the topic of the day (main), a second topic (explore), the last 30 days of uploads (fresh), the best older footage (best), or the strongest unused footage whatever the topic (bank). 'stock' on a post means a reel from an earlier day. */
export type ReelTrack = 'main' | 'explore' | 'fresh' | 'best' | 'bank' | 'news' | 'stock';

export interface CampaignSettings {
  targetReels: number;
  minSec: number;
  maxSec: number;
  /**
   * Long format (pipeline/reel-length.ts): the range of the FINISHED file, in seconds. minSec/maxSec above are then the footage range shown to
   * the director. Absent on every campaign made before 2026-11-30, which keeps the old footage-only check.
   */
  finalMinSec?: number;
  finalMaxSec?: number;
  allowCrossVideo: boolean;
  templateName: string;
  seedVideoIds: string[]; // youtube ids the user explicitly wants used
  /** origin 'video': the uploaded source this campaign is built from. */
  uploadSourceId?: string;
  /** Footage-first daily lanes: the videos in seedVideoIds ARE the sources (no web research, no topic search). */
  lane?: 'fresh' | 'bank' | 'best' | 'news';
  /** Made by the hot-video allocation of the daily run (pipeline/hot.ts): several of these can exist on one day. */
  hot?: boolean;
  /**
   * Relaxed opening rules (prompts/director.prompt.ts RELAXED_DIRECTOR, critic.prompt.ts RELAXED_CRITIC): the campaign is built on a video
   * under 7 days old, whose story is current. Accuracy and safety rules stay as strict as ever.
   */
  relaxed?: boolean;
}

export interface CandidateLedgerEntry {
  round: number;
  ref: string;
  concept: string;
  shape: string;
  videos: string[];
  durationSec: number;
  overall: number | null;
  verdict: string | null;
  issues: string[];
  revised: boolean;
  outcome: 'kept' | 'spare' | 'dropped';
  reason: string;
}

export interface CampaignSourceRef {
  youtubeId: string;
  videoId: string;
  title: string;
  viewCount: number;
  durationSec: number;
  publishedAt?: Date;
  reason: string;
  fromBank: boolean; // already analyzed in an earlier campaign
  status: 'pending' | 'ready' | 'failed';
  error?: string;
}

@Schema({ timestamps: true, collection: 'reel_campaigns' })
export class ReelCampaign {
  @Prop({ type: MongooseSchema.Types.ObjectId, required: true, index: true }) channelId: Types.ObjectId;
  @Prop({ type: MongooseSchema.Types.ObjectId, required: true }) userId: Types.ObjectId;
  @Prop({ required: true }) name: string;
  @Prop({ required: true }) brief: string;
  /** manual: client typed a topic; video: from an uploaded raw video; daily: the nightly automatic campaign. */
  @Prop({ type: String, enum: ['manual', 'video', 'daily'], default: 'manual', index: true }) origin: 'manual' | 'video' | 'daily';
  /** Daily campaigns: the New York date they belong to (YYYY-MM-DD). */
  @Prop({ index: true }) dailyDate?: string;
  /** A hidden child of a daily campaign (its 'explore' part): shown inside the parent's card and details page, never on its own. */
  @Prop({ type: MongooseSchema.Types.ObjectId, default: null, index: true }) parentCampaignId?: Types.ObjectId | null;
  @Prop({ type: String, enum: ['main', 'explore', 'fresh', 'best', 'bank', 'news'], default: 'main' }) track?: ReelTrack;
  /** On the parent: its hidden explore child. */
  @Prop({ type: MongooseSchema.Types.ObjectId, default: null }) exploreCampaignId?: Types.ObjectId | null;
  @Prop({ type: String, enum: CAMPAIGN_STATUSES, default: 'queued', index: true }) status: CampaignStatus;
  @Prop({ type: Object, required: true }) settings: CampaignSettings;

  @Prop({ type: MongooseSchema.Types.Mixed }) research?: Record<string, any>;
  @Prop({ type: [Object], default: [] }) sources: CampaignSourceRef[];

  /** Human readable reason the campaign is waiting (e.g. YouTube login needed). */
  @Prop() blockedReason?: string;
  @Prop({ type: Object, default: () => ({ stage: 'queued', message: 'Waiting to start' }) })
  progress: { stage: string; message: string };

  @Prop({
    type: Object,
    default: () => ({ promptTokens: 0, completionTokens: 0, reasoningTokens: 0, sttSeconds: 0, embedTokens: 0, calls: 0 }),
  })
  usage: { promptTokens: number; completionTokens: number; reasoningTokens: number; sttSeconds: number; embedTokens: number; calls: number; images?: number };

  @Prop({
    type: Object,
    default: () => ({ candidates: 0, kept: 0, dropped: 0, rendered: 0, failed: 0, rounds: 0, momentsShown: 0, momentsAvailable: 0 }),
  })
  stats: {
    candidates: number;
    kept: number;
    dropped: number;
    rendered: number;
    failed: number;
    rounds: number;
    momentsShown: number;
    momentsAvailable: number;
  };

  /** Every reel idea the AI proposed, with what happened to it — answers "why only N reels?". */
  @Prop({ type: [Object], default: [] }) candidates: CandidateLedgerEntry[];
  /** Moments the director was shown in a campaign that made NO reel (written only then): the next daily campaigns rest them for REEL_FAIL_REST_DAYS. */
  @Prop({ type: [String], default: [] }) shownMomentIds?: string[];

  @Prop({ type: [Object], default: [] }) log: Array<{ at: Date; level: 'info' | 'warn' | 'error'; msg: string }>;

  @Prop() error?: string;
  /** Set when the daily supervisor topped this campaign up by itself (once per campaign). */
  @Prop() autoTopupAt?: Date;
  @Prop({ default: false }) cancelRequested: boolean;
  @Prop() startedAt?: Date;
  @Prop() finishedAt?: Date;
  /** Set when the client deletes the campaign (hidden everywhere; published videos are untouched). */
  @Prop({ type: Date, default: null, index: true }) deletedAt?: Date | null;

  createdAt: Date;
  updatedAt: Date;
}
export type ReelCampaignDocument = HydratedDocument<ReelCampaign>;
export const ReelCampaignSchema = SchemaFactory.createForClass(ReelCampaign);
ReelCampaignSchema.index({ channelId: 1, createdAt: -1 });
ReelCampaignSchema.index({ status: 1, updatedAt: 1 });
ReelCampaignSchema.plugin(softDelete);
