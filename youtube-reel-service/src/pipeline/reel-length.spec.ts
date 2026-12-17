import * as fs from 'fs';
import * as path from 'path';
import { assemble, Material } from './assembly';
import { roundWidth, widenWindow } from './composer.service';
import { longCritic } from '../prompts/critic.prompt';
import { longDirector } from '../prompts/director.prompt';
import { miningSystem } from '../prompts/mining.prompt';
import {
  assertLengthConfig,
  campaignLength,
  contextSecFor,
  finishedRange,
  LENGTH_SAFETY_SEC,
  maxClipsFor,
  momentsPerReelFor,
  PLATFORM_LIMITS_SEC,
  expectedFinalSec,
  fitToCap,
  LengthEnv,
  MAX_END_TAIL_SEC,
  MAX_RESCUE_SPEED,
  MAX_SEGMENTS,
  paceFromConfig,
  PLATFORM_REEL_MAX_SEC,
} from './reel-length';
import { buildTimeline } from './timeline';

const env: LengthEnv = { REEL_LENGTH_MODE: 'long', REEL_FINAL_MIN_SEC: 120, REEL_FINAL_MAX_SEC: 175, REEL_SPEED: 1.08, REEL_END_SFX: true };
const pace = paceFromConfig({ REEL_SPEED: 1.08, REEL_VOICE: 'natural', REEL_PITCH_SEMITONES: 1.5, REEL_TRIM_PAUSES: true, REEL_PAUSE_MIN_GAP_MS: 450 });

/**
 * A long talk: 10-word sentences (one line each), words 0.40 s long with 0.08 s between them, and a 0.9 s pause after every 4th word
 * (about what this host does: the real reels lose ~9% of the footage to pause cuts).
 */
function talk(lines = 40): Material {
  const words: Material['words'] = [];
  const out: Material['lines'] = [];
  let t = 0;
  for (let l = 0; l < lines; l++) {
    const w0 = words.length;
    const s = t;
    for (let i = 0; i < 10; i++) {
      words.push({ w: i === 9 ? `end${l}.` : `w${l}_${i}`, s: t, e: t + 0.4 });
      t += 0.4 + (i % 4 === 3 ? 0.9 : 0.08);
    }
    out.push({ s, e: words[words.length - 1].e, t: words.slice(w0).map((w) => w.w).join(' '), w0, w1: words.length - 1 });
    t += 0.3;
  }
  return { key: 'V1', youtubeId: 'ytV1', videoId: 'vid1', title: 'Test', viewCount: 1, durationSec: Math.ceil(t) + 5, lines: out, words };
}

describe('the one place that sets the reel length', () => {
  it('the long format asks the director for the footage that finishes at 120-175 s', () => {
    const len = campaignLength(env);
    expect(len.finalMinSec).toBe(120);
    expect(len.finalMaxSec).toBe(175);
    // footage seconds: (final - ending sound) / ((1 - 14% pause cuts) / speed)
    expect(len.minSec).toBeGreaterThanOrEqual(144);
    expect(len.minSec).toBeLessThanOrEqual(150);
    expect(len.maxSec).toBeGreaterThanOrEqual(212);
    expect(len.maxSec).toBeLessThanOrEqual(220);
  });

  it('short mode is exactly the old campaign (30-60 footage, no finished-length check)', () => {
    expect(campaignLength({ ...env, REEL_LENGTH_MODE: 'short' })).toEqual({ minSec: 30, maxSec: 60 });
  });

  it('changing the speed or the ending sound moves the footage range with it (no number to keep in step by hand)', () => {
    const slow = campaignLength({ ...env, REEL_SPEED: 1.0 });
    const fast = campaignLength({ ...env, REEL_SPEED: 1.2 });
    expect(fast.maxSec).toBeGreaterThan(slow.maxSec);
    expect(campaignLength({ ...env, REEL_END_SFX: false }).maxSec).toBeGreaterThan(campaignLength(env).maxSec);
  });

  it('the service refuses to start when a reel could touch the platform limit (a 3:00 Short is a normal video)', () => {
    expect(() => assertLengthConfig({ REEL_FINAL_MIN_SEC: 120, REEL_FINAL_MAX_SEC: 175 })).not.toThrow();
    expect(() => assertLengthConfig({ REEL_FINAL_MIN_SEC: 120, REEL_FINAL_MAX_SEC: PLATFORM_REEL_MAX_SEC - LENGTH_SAFETY_SEC + 1 })).toThrow(/YouTube, Facebook and Instagram/);
    expect(() => assertLengthConfig({ REEL_FINAL_MIN_SEC: 120, REEL_FINAL_MAX_SEC: 180 })).toThrow();
    expect(() => assertLengthConfig({ REEL_FINAL_MIN_SEC: 170, REEL_FINAL_MAX_SEC: 172 })).toThrow(/no usable range/);
  });

  it('every platform limit comes from one table, and the safe maximum is under the smallest of them', () => {
    expect(PLATFORM_REEL_MAX_SEC).toBe(Math.min(...Object.values(PLATFORM_LIMITS_SEC)));
    expect(env.REEL_FINAL_MAX_SEC).toBeLessThanOrEqual(PLATFORM_REEL_MAX_SEC - LENGTH_SAFETY_SEC);
    expect(finishedRange(env)).toEqual({ min: 120, max: 175 });
    expect(finishedRange({ ...env, REEL_LENGTH_MODE: 'short' })).toEqual({ min: 30, max: 60 });
  });

  it('what the length changes follows the range: context, clip limit, stories per reel', () => {
    expect(contextSecFor(campaignLength(env).maxSec)).toBeGreaterThanOrEqual(80);
    expect(maxClipsFor(175)).toBe(8);
    expect(maxClipsFor(88)).toBe(6);
    expect(maxClipsFor(undefined)).toBe(6);
    expect(momentsPerReelFor(175)).toBe(3);
    expect(momentsPerReelFor(undefined)).toBe(2);
  });

  it('the plan check and the renderer use the same pace', () => {
    expect(pace.maxSegments).toBe(MAX_SEGMENTS);
    expect(MAX_SEGMENTS).toBeGreaterThanOrEqual(60);
    expect(MAX_END_TAIL_SEC).toBe(2.6);
  });
});

describe('the finished length is checked on the real cuts, before anything is rendered', () => {
  const m = talk();
  const mats = new Map([[m.key, m]]);
  const rules = { minSec: 147, maxSec: 217, allowCrossVideo: false, final: { minSec: 120, maxSec: 175, pace, tail: MAX_END_TAIL_SEC } };
  const clip = (a: number, b: number) => [{ video: 'V1', startLine: a, endLine: b, role: 'build' as const }];

  it('a story that finishes inside 120-175 s passes, and reports its finished length', () => {
    // find a range of lines whose finished length is inside the window
    let found: ReturnType<typeof assemble> | undefined;
    for (let b = 14; b < 40 && !found; b++) {
      const a = assemble(clip(0, b), mats, rules);
      if (a.ok) found = a;
    }
    expect(found).toBeDefined();
    expect(found!.expectedFinal!).toBeGreaterThanOrEqual(120);
    expect(found!.expectedFinal!).toBeLessThanOrEqual(175);
    // the footage is longer than the finished reel: pauses are cut and the voice sped up
    expect(found!.duration).toBeGreaterThan(found!.expectedFinal!);
  });

  it('a reel that would finish over 175 s is refused, with the number of seconds to cut in FOOTAGE seconds', () => {
    const a = assemble(clip(0, 39), mats, rules);
    expect(a.ok).toBe(false);
    expect(a.errors.join(' ')).toMatch(/may not pass 175s — cut about \d+s of footage/);
    expect(a.expectedFinal!).toBeGreaterThan(175);
  });

  it('a reel that is too short is refused too', () => {
    const a = assemble(clip(0, 5), mats, rules);
    expect(a.ok).toBe(false);
    expect(a.errors.join(' ')).toMatch(/must reach 120s — add about \d+s of story/);
  });

  it('every reel that passes is inside the platform limit, whatever lines are chosen', () => {
    let passed = 0;
    for (let a0 = 0; a0 < 12; a0++) {
      for (let b = a0 + 8; b < 40; b++) {
        const r = assemble(clip(a0, b), mats, rules);
        if (!r.ok) continue;
        passed++;
        expect(r.expectedFinal!).toBeLessThanOrEqual(175);
        expect(r.expectedFinal!).toBeLessThan(PLATFORM_REEL_MAX_SEC - 1); // never on YouTube's 3:00 line
      }
    }
    expect(passed).toBeGreaterThan(10);
  });

  it('an old campaign (no finished-length rule) is checked exactly as before', () => {
    const old = assemble(clip(0, 17), mats, { minSec: 30, maxSec: 60, allowCrossVideo: false });
    expect(old.expectedFinal).toBeUndefined();
    expect(old.errors.join(' ')).toMatch(/above the 60s maximum/);
  });

  it('expectedFinalSec is the same timeline the renderer builds, plus the ending sound', () => {
    const a = assemble(clip(0, 20), mats, { minSec: 1, maxSec: 999, allowCrossVideo: false });
    const tl = buildTimeline(a.clips.map((c) => ({ src: '', start: c.start, duration: c.end - c.start })), a.words, pace);
    expect(expectedFinalSec(a.clips, a.words, pace, 2.6)).toBeCloseTo(tl.duration + 2.6, 6);
  });
});

describe('the render step never lets a reel pass the limit', () => {
  const m = talk();
  const long = assemble([{ video: 'V1', startLine: 0, endLine: 39, role: 'build' }], new Map([[m.key, m]]), { minSec: 1, maxSec: 999, allowCrossVideo: false });
  const clips = long.clips.map((c) => ({ src: '', start: c.start, duration: c.end - c.start }));
  const finalAt = (speed: number) => buildTimeline(clips, long.words, { ...pace, speed }).duration;

  it('a reel already under the limit is left exactly as it is (every reel made before today)', () => {
    const fit = fitToCap(() => 35, 1.08, 2.4, 88);
    expect(fit).toEqual({ ok: true, speed: 1.08, dropSfx: false, finalSec: 37.4 });
  });

  it('a reel a little over is sped up just enough, never above the rescue speed', () => {
    const base = finalAt(1.08);
    const cap = base + 2.6 - 1; // 1 s over
    const fit = fitToCap(finalAt, 1.08, 2.6, cap);
    expect(fit.ok).toBe(true);
    expect(fit.speed).toBeGreaterThan(1.08);
    expect(fit.speed).toBeLessThanOrEqual(MAX_RESCUE_SPEED);
    expect(fit.finalSec).toBeLessThanOrEqual(cap);
    expect(fit.dropSfx).toBe(false);
  });

  it('when speed alone is not enough the ending sound goes, and when even that is not enough nothing is rendered', () => {
    const top = finalAt(MAX_RESCUE_SPEED);
    const noSound = fitToCap(finalAt, 1.08, 2.6, top + 0.5);
    expect(noSound).toMatchObject({ ok: true, dropSfx: true, speed: MAX_RESCUE_SPEED });
    const hopeless = fitToCap(finalAt, 1.08, 2.6, top - 5);
    expect(hopeless.ok).toBe(false);
  });
});

describe('many pause cuts keep sound and picture together', () => {
  it('at the long format cut budget the end of the reel is still where the audio ends', () => {
    const m = talk();
    const a = assemble([{ video: 'V1', startLine: 0, endLine: 39, role: 'build' }], new Map([[m.key, m]]), { minSec: 1, maxSec: 999, allowCrossVideo: false });
    const tl = buildTimeline(a.clips.map((c) => ({ src: '', start: c.start, duration: c.end - c.start })), a.words, pace);
    expect(tl.cuts.length).toBeGreaterThan(30); // more than the old limit of 30 segments allowed
    expect(tl.segments.length).toBeLessThanOrEqual(MAX_SEGMENTS);
    for (const sg of tl.segments) expect(Math.abs(sg.duration * 30 - Math.round(sg.duration * 30))).toBeLessThan(0.02); // whole frames
    const kept = tl.segments.reduce((n, sg) => n + sg.duration, 0) / tl.speed;
    expect(kept).toBeCloseTo(tl.duration, 2);
    expect(tl.map(a.duration)).toBeCloseTo(tl.duration, 2);
  });
});

describe('the clip limit and the stories shown per round follow the length', () => {
  const m = talk();
  const mats = new Map([[m.key, m]]);
  const eight = Array.from({ length: 8 }, (_, i) => ({ video: 'V1', startLine: i * 4, endLine: i * 4 + 3, role: 'build' as const }));
  it('a long reel may have 8 clips, an older campaign still only 6', () => {
    expect(assemble(eight, mats, { minSec: 1, maxSec: 999, allowCrossVideo: false, maxClips: 8 }).errors.join(' ')).not.toMatch(/clips \(max/);
    expect(assemble(eight, mats, { minSec: 1, maxSec: 999, allowCrossVideo: false }).errors.join(' ')).toMatch(/8 clips \(max 6\)/);
  });
  it('the director gets fewer, longer stories per round in the long format', () => {
    expect(roundWidth(1, 3, true)).toBeLessThan(roundWidth(1, 3, false));
    expect(roundWidth(2, 2, true)).toBeLessThan(roundWidth(2, 2, false));
    expect(roundWidth(1, 3)).toBe(40);
  });
});

describe('no prompt carries a length of its own', () => {
  it('the long-format texts are built from the range they are given', () => {
    const d = longDirector(120, 175);
    const c = longCritic(120, 175);
    expect(d).toMatch(/120-175 seconds/);
    expect(c).toMatch(/120-175 seconds/);
    expect(d).toMatch(/2-8 clips/);
    expect(miningSystem({ min: 120, max: 175 })).toMatch(/120-175 seconds/);
    expect(longDirector(80, 88)).toMatch(/80-88 seconds/);
    expect(longDirector(80, 88)).toMatch(/2-6 clips/);
  });
  it('no prompt file has a reel length typed into it', () => {
    const dir = path.resolve(__dirname, '..', 'prompts');
    for (const f of fs.readdirSync(dir).filter((x) => /\.ts$/.test(x) && !/\.spec\.ts$/.test(x))) {
      const text = fs.readFileSync(path.join(dir, f), 'utf8');
      expect({ f, hit: /\b(80|85|120|175)\s?[-–]\s?(88|90|175)\s?(s\b|sec|seconds)/.exec(text)?.[0] ?? null }).toEqual({ f, hit: null });
      expect({ f, hit: /about 85 s/.exec(text)?.[0] ?? null }).toEqual({ f, hit: null });
    }
  });
});

describe('the director sees the whole story around a moment, not four lines', () => {
  const lines = Array.from({ length: 100 }, (_, i) => ({ s: i * 5, e: i * 5 + 4.5 }));
  it('does nothing in the old format', () => {
    expect(widenWindow(lines, 40, 45, 0)).toEqual([40, 45]);
  });
  it('adds the seconds asked for on each side, and never leaves the transcript', () => {
    const ctx = contextSecFor(campaignLength(env).maxSec);
    const [a, b] = widenWindow(lines, 40, 45, ctx);
    expect(lines[40].s - lines[a].s).toBeGreaterThanOrEqual(ctx - 5);
    expect(lines[b].e - lines[45].e).toBeGreaterThanOrEqual(ctx - 5);
    expect(widenWindow(lines, 0, 2, 40)[0]).toBe(0);
    expect(widenWindow(lines, 97, 99, 40)[1]).toBe(99);
  });
});

describe('no length is written twice (the 100-here, 150-there problem)', () => {
  const src = path.resolve(__dirname, '..');
  const files: string[] = [];
  (function walk(d: string) {
    for (const f of fs.readdirSync(d)) {
      const p = path.join(d, f);
      if (fs.statSync(p).isDirectory()) walk(p);
      else if (/\.ts$/.test(f) && !/\.spec\.ts$/.test(f)) files.push(p);
    }
  })(src);
  const rel = (p: string) => path.relative(src, p).replace(/\\/g, '/');
  const read = (p: string) => fs.readFileSync(p, 'utf8');

  it('no campaign is created with a typed-in length', () => {
    const bad = files.filter((f) => /\bminSec:\s*\d+\s*,\s*maxSec:\s*\d+/.test(read(f)) && rel(f) !== 'pipeline/reel-length.ts').map(rel);
    expect(bad).toEqual([]);
  });

  it('every campaign creation reads the one setting', () => {
    for (const f of ['pipeline/daily.service.ts', 'pipeline/lanes.service.ts', 'api/reels-api.service.ts', 'cli/reel-cli.ts']) {
      expect(read(path.join(src, f))).toMatch(/campaignLength\(/);
    }
  });

  it('the platform limits come from the shared constant, and the renderer uses the shared pace', () => {
    for (const f of ['publishing/facebook.publisher.ts', 'publishing/instagram.publisher.ts']) {
      const text = read(path.join(src, f));
      // Instagram: the measured API limit, which lives in the same file as the table.
      expect(text).toMatch(/maxDurationSec:\s*(PLATFORM_LIMITS_SEC\.|INSTAGRAM_API_MAX_SEC)/);
      expect(text).not.toMatch(/maxDurationSec:\s*\d+/);
    }
    const renderer = read(path.join(src, 'pipeline/renderer.service.ts'));
    expect(renderer).toMatch(/paceFromConfig\(this\.cfg\)/);
    expect(renderer).not.toMatch(/maxSegments:\s*\d+/);
  });

  it('the YouTube limit comes from the same table', () => {
    const yt = read(path.join(src, 'publishing/youtube.publisher.ts'));
    expect(yt).toMatch(/maxDurationSec:\s*PLATFORM_LIMITS_SEC\.youtube/);
    expect(PLATFORM_LIMITS_SEC.youtube).toBe(180); // a Short is a video up to 3 minutes
  });
});

describe('a reel with many pieces must not run the worker out of threads (Dec 1 2026)', () => {
  it('the main render keeps ffmpeg filters on one thread', () => {
    const renderer = fs.readFileSync(path.resolve(__dirname, 'renderer.service.ts'), 'utf8');
    // the 512 process limit of the worker was hit at ~18 pieces: every scale filter started its own worker threads
    expect(renderer).toMatch(/'-filter_complex_threads',\s*'1',\s*'-filter_complex',\s*renderGraph/);
  });
});
