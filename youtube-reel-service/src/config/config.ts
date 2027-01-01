import { z } from 'zod';
import * as path from 'path';
import { assertLengthConfig } from '../pipeline/reel-length';

const bool = (def: boolean) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v === '' ? def : ['1', 'true', 'yes', 'on'].includes(v.toLowerCase())));

const int = (def: number) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v === '' ? def : parseInt(v, 10)))
    .pipe(z.number().int());

const str = (def: string) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v === '' ? def : v));

const EnvSchema = z.object({
  NODE_ENV: str('production'),
  PORT: int(5002),

  MONGODB_URI: z.string().min(1),
  REDIS_URL: str('redis://redis:6379'),

  MINIO_ENDPOINT: str('minio'),
  MINIO_PORT: int(9000),
  MINIO_USE_SSL: bool(false),
  MINIO_ACCESS_KEY: z.string().min(1),
  MINIO_SECRET_KEY: z.string().min(1),

  JWT_SECRET: z.string().min(1),
  REEL_SECRET_KEY: str(''),

  OPENAI_API_KEY: z.string().min(1),
  OPENAI_BASE_URL: str(''),
  OPENAI_REEL_MODEL: str('gpt-6.1-sol'),
  OPENAI_REEL_FAST_MODEL: str('gpt-6-luna'),
  OPENAI_REEL_REASONING_EFFORT: str('high'),
  /** Send some kinds of calls to another model, e.g. "mining=gpt-6-luna,source-select=gpt-6-luna" (empty = the primary/fast split below). */
  OPENAI_REEL_TASK_MODELS: str(''),
  /** Reasoning effort per kind of call, e.g. "mining=medium" (empty = each call's own setting). */
  OPENAI_REEL_TASK_EFFORT: str(''),
  /** US dollars per 1M tokens as "model=in:out", used only to show an estimated cost per campaign. */
  OPENAI_REEL_PRICES: str('gpt-6.1-sol=2:10,gpt-6-luna=0.1:0.5,gpt-6-astra=10:50'),
  /** Transcript parts mined at the same time for one video. */
  REEL_MINING_CONCURRENCY: int(3),
  OPENAI_STT_MODEL: str('whisper-1'),
  OPENAI_EMBED_MODEL: str('text-embedding-3-small'),

  REELS_ENABLED: bool(true),

  REEL_WORK_DIR: str('/work'),
  REEL_ASSETS_DIR: str(''),
  YTDLP_BIN: str('yt-dlp'),
  FFMPEG_BIN: str('ffmpeg'),
  FFPROBE_BIN: str('ffprobe'),

  // One render at a time: a 175 s reel peaks near 4 GB of the worker's 6 GB (measured Dec 1 2026), so two together can be killed for memory.
  REEL_RENDER_CONCURRENCY: int(1),
  REEL_FFMPEG_THREADS: int(2),
  REEL_DOWNLOAD_CONCURRENCY: int(2),
  REEL_ANALYZE_CONCURRENCY: int(2),
  REEL_CAMPAIGN_CONCURRENCY: int(2),
  REEL_MAX_REELS_PER_CAMPAIGN: int(10),
  /**
   * Reels the daily run makes per day (the day's floor too). 2 from Nov 6 2026 (a test: the reels did not slow the long videos, Nov 13
   * audit), 3 from Nov 13. The posting side is the channel's auto-publish slots (07:00, 11:00 and 21:00 New York).
   */
  REEL_DAILY_REELS: int(3),
  /**
   * Developer alerts (pipeline/alerts.ts) are POSTed here: an ntfy.sh topic URL (push to a phone, plain text) or a Slack/Discord-style
   * webhook (JSON). Empty: alerts are only logged and kept in reel_settings "ops-alerts" (`ops:alerts`).
   */
  ALERT_WEBHOOK_URL: str(''),
  /** The daily run's second "explore" topic (off: the day is the main topic plus the new-video lane). */
  REEL_EXPLORE_ENABLED: bool(false),
  /**
   * Hot videos first (pipeline/hot.ts, Nov 17 2026): the day's reels are cut from the newest long videos (last 15 days) in proportion to
   * how fast they are being watched; the topic brain only fills what they cannot give. Off (false): the daily run works as before Nov 17,
   * and the posting plan stops counting the age of the source video.
   */
  REEL_HOT_MODE: bool(true),
  /**
   * Story score (publishing/story-score.ts, Jan 1 2027): reels are chosen by facts about the story with points learned from real views; the critic only
   * rejects what is broken or unsafe. Off (false): moments, cuts and posts are ranked exactly as before.
   */
  REEL_STORY_MODE: bool(true),
  REEL_MAX_SOURCES_PER_CAMPAIGN: int(10),
  REEL_TOKEN_BUDGET: int(3_000_000),
  REEL_RANGE_COOLDOWN_DAYS: int(120),
  // Moments the director was shown in a daily campaign that made no reel rest this many days (0 = off): Dec 3-6 2026 the same footage was retried every day (about 60% of the tokens spent on campaigns that made nothing).
  // 3 -> 1 on 2026-12-17: with few new videos every usable moment was resting and whole runs made nothing (Dec 9-16).
  REEL_FAIL_REST_DAYS: int(1),
  REEL_MIN_FREE_DISK_GB: int(10),
  REEL_DOWNLOAD_DAILY_CAP: int(40),
  REEL_SOURCE_CACHE_GB: int(40),
  // Shared video storage (Cloudflare R2, docs: youtube-storage/README.md). A source video is looked up there before YouTube is asked, and only
  // leaves this server after its copy is stored. Empty = off (videos come from YouTube only).
  R2_ENDPOINT: str(''),
  R2_ACCESS_KEY_ID: str(''),
  R2_SECRET_ACCESS_KEY: str(''),
  R2_BUCKET_MEDIA: str(''),
  // Rendered reel videos of posts older than this many days are deleted (cover, captions and the record stay). 0 = keep everything.
  REEL_VIDEO_KEEP_DAYS: int(90),
  // Pace: pauses inside clips are cut, then the reel is sped up. chipmunk = pitch rises ("Mickey Mouse" voice).
  // 1.08 plus the pause cuts is about 1.19x real speed on the host (measured); the voice itself is only time-stretched.
  REEL_SPEED: str('1.08').transform((v) => parseFloat(v)).pipe(z.number().min(1).max(1.6)),
  // energetic: pitch raise in semitones (voice character kept); ignored by chipmunk/natural.
  REEL_PITCH_SEMITONES: str('1.5').transform((v) => parseFloat(v)).pipe(z.number().min(0).max(4)),
  // natural = atempo only (pitch and voice colour untouched, the client's choice); energetic = rubberband +pitch; chipmunk = legacy.
  REEL_VOICE: z.enum(['energetic', 'chipmunk', 'natural']).default('natural'),
  REEL_TRIM_PAUSES: bool(true),
  REEL_PAUSE_MIN_GAP_MS: int(450),
  // Reel length (pipeline/reel-length.ts is the only place that reads these). 'long' = one reel of 2-3 minutes for every platform (client decision
  // 2026-11-30); 'short' = the old 30-60 s of footage. Only campaigns created AFTER a change get the new length; reels already made keep theirs.
  REEL_LENGTH_MODE: z.enum(['short', 'long']).default('long'),
  // Length of the FINISHED file (after pause cuts, speed-up and the ending sound): 2 to 3 minutes (client decision 2026-12-01). The maximum must stay 5 s under the shortest platform limit (YouTube turns a Short of 3:00 into a normal video); the service refuses to start otherwise.
  // Client decision 2026-12-06: 2-3 minutes is not a fixed rule, the story decides (80-90 s is fine when the story fits). 2026-12-01 to 12-05 the floor was 120 s and 16 of 27 campaigns made nothing (stitching passages to reach the floor).
  // Decision 2026-12-09 (audit Nov 17-Dec 9, YouTube views at 3 days): all 8 best reels ever were 28-43 s; under 45 s median ~2,600, 45-70 s ~2,900,
  // 70-100 s ~1,000, over 100 s ~1,900; since the 2-3 minute switch the median fell to ~1,600, and Instagram refused every reel over ~60 s.
  // So 40-90 s, and the prompts AIM for the short part of it (reel-length.ts aimRange: 45-60 s) and go longer only when the story needs it.
  // 40-90 -> 35-59 on 2026-12-17 (client: reels need not be long). Instagram's API took nothing over 60 s, and YouTube's best reels are under 45 s.
  REEL_FINAL_MIN_SEC: int(35),
  REEL_FINAL_MAX_SEC: int(59),
  // Measure word times on the reel's own audio (one short transcription per render) so cuts, captions and pictures sit on the voice.
  REEL_STT_REALIGN: bool(true),
  // Ending sound effect: one recorded, license-free file (assets/sfx) plays in a short tail after the last word.
  REEL_END_SFX: bool(true),
  // The sound file: a name inside assets/sfx (or an absolute path). Replace the file or change this to change the sound.
  REEL_END_SFX_FILE: str('end.wav'),
  REEL_END_SFX_VOLUME: str('0.7').transform((v) => parseFloat(v)).pipe(z.number().min(0.1).max(1)),
  // Visual rhythm (none of these changes a clip length): punch-in on jump cuts, flash + settle (+ whoosh) at topic changes, progress line.
  REEL_FX_PUNCH: bool(true),
  REEL_FX_JOIN: bool(true),
  REEL_FX_WHOOSH: bool(true),
  REEL_FX_BAR: bool(true),
  // Reel look: 'fullscreen' (headline, story picture and host cropped from the studio frame, found automatically per shot) or
  // 'classic' (the small video window on the template canvas). A fullscreen reel whose shots cannot all be read falls back to classic.
  REEL_LOOK: z.enum(['classic', 'fullscreen']).default('fullscreen'),
  // 2026-12-19: shots that are not the studio set-up (host alone, a full-screen clip, a card) are shown as the whole frame ("wide" layout) so the reel keeps
  // the full-screen look instead of falling back to classic. Off until the owner approves the sample; on = every reel is full-screen (studio + wide shots).
  REEL_WIDE_FALLBACK: bool(false),
  // Which reels the Facebook and Instagram lanes may post: 'fullscreen' = only reels rendered in the full-screen look (client decision 2026-11-27: the
  // old classic layout must not go there; this also excludes older reels with no recorded look). 'any' turns the filter off. YouTube is not affected.
  SOCIAL_LOOK_ONLY: z.enum(['fullscreen', 'any']).default('fullscreen'),
  // 2026-12-17 (owner's choice): classic-layout reels MADE from this moment on also go to Facebook and Instagram. Older classic reels still never do. Empty = never.
  SOCIAL_CLASSIC_SINCE: str('2026-12-17T00:00:00-05:00'),
  // 2026-12-17: Facebook's late evening is weak (median 3-day views 894 at 9 PM, about 6,000 at 7 AM to noon), so a YouTube post from this New York time on is copied to Facebook the next morning. Empty = copy at once.
  FACEBOOK_EVENING_HOLD_FROM_ET: str('19:00'),
  FACEBOOK_EVENING_POST_AT_ET: str('09:00'),
  // The studio-layout check (vision): the model to use (task key "layout" in OPENAI_REEL_TASK_MODELS overrides it) and how sure it must be.
  REEL_LAYOUT_MODEL: str(''),
  REEL_LAYOUT_MIN_CONF: str('0.7').transform((v) => parseFloat(v)).pipe(z.number().min(0.3).max(1)),
  // A frame-to-frame change above this (0..1) counts as a camera cut when splitting a clip into shots. Low on purpose: the studio swaps sides with a short slide (scores 0.13-0.24), and extra cuts only cost a few more looks.
  REEL_LAYOUT_SCENE_THRESHOLD: str('0.12').transform((v) => parseFloat(v)).pipe(z.number().min(0.1).max(0.9)),
  // GPT Image model for the thumbnail scenes (the reels themselves carry no AI images). Low quality keeps each image around a cent.
  REEL_IMAGE_MODEL: str('gpt-image-2.5-flare'),
  REEL_IMAGE_QUALITY: z.enum(['low', 'medium', 'high', 'xhigh', 'max', 'auto']).default('low'),
  REEL_THUMBNAILS_ENABLED: bool(true),
  /** The main app's MinIO bucket (read-only use: its subject photos, host cutouts). */
  MAIN_MINIO_BUCKET: str('thumbnails'),

  // Publishing (manual, YouTube first). Google client = the same OAuth client the main app uses.
  GOOGLE_CLIENT_ID: str(''),
  GOOGLE_CLIENT_SECRET: str(''),
  PUBLISH_CONCURRENCY: int(1),
  PUBLISH_YT_DAILY_CAP: int(10),
  PUBLISH_CHUNK_MB: int(8),
  PUBLISH_DEFAULT_PRIVACY: z.enum(['private', 'unlisted', 'public']).default('unlisted'),
  METRICS_MAX_AGE_DAYS: int(90),

  // Facebook Page Reels lanes (client decision 2026-11-23). Safe defaults: the lanes run without any of these set.
  // FACEBOOK_AUTO=off is the kill switch for the whole Facebook lane (YouTube is never affected by it).
  FACEBOOK_AUTO: z.enum(['on', 'off']).default('on'),
  // 2026-12-19 (views audit): commentary reels (news / legal / a famous name discussed from outside) earned 0.74x of normal views; the daily plan keeps at most this many unless a slot would stay empty. 99 = no limit.
  REEL_COMMENTARY_PER_DAY: int(1),
  FACEBOOK_NEW_PER_DAY: int(3), // mirror + extra new reels
  FACEBOOK_BACKLOG_PER_DAY: int(2), // reels already on YouTube, not yet on Facebook
  FACEBOOK_BACKLOG_DAYS: int(30),
  /** Which old reel goes next: 'retention' (YouTube average view % first, weak ones last) or 'newest' (the original order). */
  FACEBOOK_BACKLOG_ORDER: z.enum(['retention', 'newest']).default('retention'),
  FACEBOOK_EXTRA_SLOT_ET: str('15:00'),
  FACEBOOK_BACKLOG_SLOTS_ET: str('12:30,18:30'),
  /** ISO time before which a YouTube post is NOT mirrored. Empty = the moment the lane first runs (stored in reel_settings). */
  FACEBOOK_AUTO_SINCE: str(''),
  /**
   * The ONE Facebook Page reels are published to. Set it when a login shares more than one Page (e.g. a second Page that only
   * carries the Instagram link). Empty = the first Page in the login. When set but absent from the login, publishing stops.
   */
  FACEBOOK_PAGE_ID: str(''),

  // Instagram Reels lanes (client decision 2026-11-26): the same reels as Facebook, 3 new + 2 backlog a day, each at a random time within
  // 2 minutes of its slot. INSTAGRAM_AUTO=off is the kill switch (default off: it is switched on in the server env once the first post is checked).
  INSTAGRAM_AUTO: z.enum(['on', 'off']).default('off'),
  INSTAGRAM_NEW_PER_DAY: int(3),
  INSTAGRAM_BACKLOG_PER_DAY: int(2),
  INSTAGRAM_BACKLOG_DAYS: int(30),
  INSTAGRAM_BACKLOG_ORDER: z.enum(['retention', 'newest']).default('retention'),
  INSTAGRAM_EXTRA_SLOT_ET: str('16:30'),
  INSTAGRAM_BACKLOG_SLOTS_ET: str('13:30,19:30'),
  /** Random posting time: within this many minutes either side of the slot (YouTube uses 30). */
  INSTAGRAM_JITTER_MIN: int(2),
  /** ISO time before which a YouTube post is NOT mirrored to Instagram. Empty = the moment the lane first runs. */
  INSTAGRAM_AUTO_SINCE: str(''),
  /** The ONE Instagram account reels are published to (its numeric id). Empty = the first Instagram account in the Facebook logins. */
  INSTAGRAM_ACCOUNT_ID: str(''),

  // Facebook comment replies (client ask 2026-11-26). off = nothing runs (the default); dry = comments are read and replies are written and
  // stored but NOTHING is posted; on = replies are posted. See FACEBOOK-COMMENT-REPLIES.md.
  FACEBOOK_REPLY_AUTO: z.enum(['off', 'dry', 'on']).default('off'),
  /** The most replies posted per New York day (a dry run counts what it would have posted against the same number). */
  FACEBOOK_REPLY_DAILY_CAP: int(35),
  /** Only reels published in the last N days, and comments not older than that, are answered. */
  FACEBOOK_REPLY_REEL_DAYS: int(7),
});

export type AppConfig = z.infer<typeof EnvSchema> & {
  assetsDir: string;
  fontsDir: string;
  secretKey: string;
};

let cached: AppConfig | null = null;

export function loadConfig(): AppConfig {
  if (cached) return cached;
  const parsed = EnvSchema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid reel-service environment: ${issues}`);
  }
  const env = parsed.data;
  assertLengthConfig(env); // refuses to start when the reel length cannot work on every platform
  const assetsDir = env.REEL_ASSETS_DIR || path.resolve(__dirname, '..', '..', 'assets');
  cached = {
    ...env,
    assetsDir,
    fontsDir: path.join(assetsDir, 'fonts'),
    // Cookie encryption key: dedicated secret if provided, otherwise derived from JWT secret.
    secretKey: env.REEL_SECRET_KEY || `${env.JWT_SECRET}::reel-secrets`,
  };
  return cached;
}

export const CONFIG = Symbol('REEL_CONFIG');
