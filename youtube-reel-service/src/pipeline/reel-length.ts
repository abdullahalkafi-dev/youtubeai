import type { ReelWord } from '../db/schemas/reel.schema';
import { tailFor } from './sfx';
import { buildTimeline, PaceOptions } from './timeline';

/**
 * The ONE place that decides how long a reel is (client decisions: 2026-11-30 one reel that every platform takes, so no per-platform versions
 * are made; 2026-12-01 that reel is 2 to 3 minutes, never reaching YouTube's 3:00 line, where a Short becomes a normal video).
 *
 * Two kinds of seconds are involved and they must never be mixed up:
 *  - FOOTAGE seconds: what the director picks from the host's video (clips added up). Pauses are cut and the voice is sped up afterwards,
 *    so the finished file is shorter than the footage.
 *  - FINISHED seconds: the length of the file that is uploaded (after pause cuts, speed-up and the ending sound). This is what every
 *    platform limit applies to.
 *
 * A campaign stores its own length when it is created (settings.minSec/maxSec in footage seconds, settings.finalMinSec/finalMaxSec in finished
 * seconds), so changing this file or the environment never changes a reel that was already planned.
 */

/**
 * The longest file each platform takes. YouTube: a Short is a video up to 3 minutes (longer is a normal video). Facebook: Meta's Reels Publishing
 * API guide says 3-90 s, but a real 163 s reel was accepted and published on 2026-12-01 (Meta reported length 163.46 s), so 180 s is used; 175 s itself
 * was not tested. Instagram takes up to 15 minutes; 180 keeps one file for all.
 */
export const PLATFORM_LIMITS_SEC = { youtube: 180, facebook: 180, instagram: 180 } as const;
/**
 * The longest reel Instagram's publishing API has actually taken from us (measured, not documented: Meta's page says 15 minutes).
 * Nov 26 - Dec 16 2026: 0 of 21 tries over 60 s were published (13 different reels). Longer reels are kept off Instagram.
 */
export const INSTAGRAM_API_MAX_SEC = 60;
/** The smallest of the platform limits: the one a reel has to respect to go everywhere. */
export const PLATFORM_REEL_MAX_SEC = Math.min(...Object.values(PLATFORM_LIMITS_SEC));
/** A reel's maximum stays this far under that (YouTube counts the file's own length: 180.0 s would already be a normal video). */
export const LENGTH_SAFETY_SEC = 5;

/** Seconds of transcript the director sees on each side of a mined story (a reel needs far more footage than one story holds). */
export const contextSecFor = (footageMaxSec: number) => Math.round(footageMaxSec * 0.4);
/** Most clips (joined passages) one reel may have: a 2-3 minute story needs a few more cuts that remove tangents. */
export const maxClipsFor = (finalMaxSec?: number) => (finalMaxSec && finalMaxSec > 120 ? 8 : 6);
/** Strong mined stories one reel is assumed to use up (hot-video allocation): about 50 s of speech each. */
export const momentsPerReelFor = (finalMaxSec?: number) => (finalMaxSec && finalMaxSec > 120 ? 3 : 2);

/** The longest ending sound the renderer ever adds (sfx.ts caps a sound at 2.5 s and adds 0.1 s of air). */
export const MAX_END_TAIL_SEC = tailFor(Number.POSITIVE_INFINITY);

/**
 * Share of the footage that pause cuts remove when the host TELLS A STORY for 2-3 minutes: about 15% (Dec 1 2026: four real plans of 146-162 s of
 * footage finished at 115-139 s, i.e. 0.72-0.87 finished seconds per footage second; on 296 random 96 s windows of 4 videos the median was 9% and the mean 14%,
 * silent and music-only stretches of a live stream pulling it up). Used ONLY to turn a finished length into the footage range shown to the director.
 * The real finished length is always computed from the actual cuts (expectedFinalSec), which matched 60 rendered reels within about 1.5 s. The ending
 * sound is assumed at its 2.6 s maximum although the real file adds 1.4 s, so the estimate runs about 1.2 s long (the safe side of the length limit).
 */
export const NOMINAL_PAUSE_CUT = 0.14;

/** The renderer may speed a reel up this far (instead of REEL_SPEED) when it would otherwise run over the limit. */
export const MAX_RESCUE_SPEED = 1.12;

export interface LengthEnv {
  REEL_LENGTH_MODE: 'short' | 'long';
  REEL_FINAL_MIN_SEC: number;
  REEL_FINAL_MAX_SEC: number;
  REEL_SPEED: number;
  REEL_END_SFX: boolean;
}

export interface CampaignLength {
  /** Footage range for the director, in footage seconds. */
  minSec: number;
  maxSec: number;
  /** Finished-file range. Present only for the long format; a campaign without it is planned the old way (footage range only). */
  finalMinSec?: number;
  finalMaxSec?: number;
}

/** The finished range reels are made for (also what the story-mining prompt is told). */
export function finishedRange(env: LengthEnv): { min: number; max: number } {
  return env.REEL_LENGTH_MODE === 'short' ? { min: 30, max: 60 } : { min: env.REEL_FINAL_MIN_SEC, max: env.REEL_FINAL_MAX_SEC };
}

/**
 * The part of the finished range a reel should AIM for (decision 2026-12-09: 40-90 s allowed, aim 45-60 s). Told to the director, the critic and the
 * story miner as a soft target; only the range itself is a hard rule. Computed from the range so no length is typed into a prompt.
 */
export function aimRange(min: number, max: number): { min: number; max: number } {
  return { min: Math.min(max, min + 5), max: Math.max(min + 5, Math.round(min + (max - min) * 0.4)) };
}

/** The length settings a NEW campaign is created with. */
export function campaignLength(env: LengthEnv): CampaignLength {
  if (env.REEL_LENGTH_MODE === 'short') return { minSec: 30, maxSec: 60 };
  const tail = env.REEL_END_SFX ? MAX_END_TAIL_SEC : 0;
  const perFootageSec = (1 - NOMINAL_PAUSE_CUT) / env.REEL_SPEED; // finished seconds produced by one second of footage
  return {
    minSec: Math.round((env.REEL_FINAL_MIN_SEC - tail) / perFootageSec),
    maxSec: Math.round((env.REEL_FINAL_MAX_SEC - tail) / perFootageSec),
    finalMinSec: env.REEL_FINAL_MIN_SEC,
    finalMaxSec: env.REEL_FINAL_MAX_SEC,
  };
}

/** Throws when the configured lengths cannot work (called when the configuration is loaded, so the service refuses to start). */
export function assertLengthConfig(env: Pick<LengthEnv, 'REEL_FINAL_MIN_SEC' | 'REEL_FINAL_MAX_SEC'>): void {
  if (env.REEL_FINAL_MAX_SEC > PLATFORM_REEL_MAX_SEC - LENGTH_SAFETY_SEC) {
    throw new Error(
      `REEL_FINAL_MAX_SEC (${env.REEL_FINAL_MAX_SEC}) must stay at least ${LENGTH_SAFETY_SEC} s under ${PLATFORM_REEL_MAX_SEC} s, the shortest file YouTube, Facebook and Instagram take (at ${PLATFORM_REEL_MAX_SEC} s a YouTube Short becomes a normal video)`,
    );
  }
  if (env.REEL_FINAL_MIN_SEC < 30 || env.REEL_FINAL_MAX_SEC < env.REEL_FINAL_MIN_SEC + 5) {
    throw new Error(`REEL_FINAL_MIN_SEC (${env.REEL_FINAL_MIN_SEC}) and REEL_FINAL_MAX_SEC (${env.REEL_FINAL_MAX_SEC}) leave no usable range`);
  }
}

/** The pace every reel is rendered with, and the one the plan check uses: ONE definition so the two can never disagree. */
export function paceFromConfig(env: { REEL_SPEED: number; REEL_VOICE: PaceOptions['voice']; REEL_PITCH_SEMITONES: number; REEL_TRIM_PAUSES: boolean; REEL_PAUSE_MIN_GAP_MS: number }): PaceOptions {
  return {
    speed: env.REEL_SPEED,
    voice: env.REEL_VOICE,
    semitones: env.REEL_PITCH_SEMITONES,
    minGap: env.REEL_TRIM_PAUSES ? env.REEL_PAUSE_MIN_GAP_MS / 1000 : 0,
    keep: 0.12,
    maxSegments: MAX_SEGMENTS,
  };
}

/** Most ffmpeg inputs (clips + pause cuts) in one reel. Sound and picture stay in step at this many (reel-length.spec); a 2-3 minute reel needs more cuts than a 35 s one. */
export const MAX_SEGMENTS = 60;

/**
 * How long the finished file will be for these clips: the same timeline the renderer builds (pause cuts, speed-up) plus the ending sound.
 * Word times here are the stored ones; the renderer measures them again on the audio and can only cut a little more at the clip edges.
 */
export function expectedFinalSec(clips: Array<{ start: number; end: number }>, words: ReelWord[], pace: PaceOptions, tail: number): number {
  const tl = buildTimeline(
    clips.map((c) => ({ src: '', start: c.start, duration: c.end - c.start })),
    words,
    pace,
  );
  return tl.duration + tail;
}

export interface FitResult {
  ok: boolean;
  /** Speed to render with (never below the configured speed). */
  speed: number;
  /** True when the ending sound has to be left out to stay under the limit. */
  dropSfx: boolean;
  /** Finished length with this speed (and without the sound when dropSfx). */
  finalSec: number;
}

/**
 * Last line of defence, used by the renderer right before encoding: when the finished file would run past `cap`, speed the reel up a little
 * (at most MAX_RESCUE_SPEED), then leave the ending sound out. `ok` is false only when even that is not enough; the reel must not be rendered.
 * Reels under the limit (every reel made before the long format) pass through unchanged.
 */
export function fitToCap(finalAt: (speed: number) => number, speed: number, tail: number, cap: number): FitResult {
  const at = (s: number, withTail: number) => finalAt(s) + withTail;
  if (at(speed, tail) <= cap) return { ok: true, speed, dropSfx: false, finalSec: at(speed, tail) };
  for (let s = Math.round(speed * 100) / 100 + 0.01; s <= MAX_RESCUE_SPEED + 1e-9; s = Math.round((s + 0.01) * 100) / 100) {
    if (at(s, tail) <= cap) return { ok: true, speed: s, dropSfx: false, finalSec: at(s, tail) };
  }
  const top = Math.max(speed, MAX_RESCUE_SPEED);
  if (tail > 0 && at(top, 0) <= cap) return { ok: true, speed: top, dropSfx: true, finalSec: at(top, 0) };
  return { ok: false, speed: top, dropSfx: tail > 0, finalSec: at(top, 0) };
}
