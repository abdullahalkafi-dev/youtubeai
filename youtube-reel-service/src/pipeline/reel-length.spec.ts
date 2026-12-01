import * as fs from 'fs';
import * as path from 'path';
import { assemble, Material } from './assembly';
import { LONG_CONTEXT_SEC, widenWindow } from './composer.service';
import {
  assertLengthConfig,
  campaignLength,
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

const env: LengthEnv = { REEL_LENGTH_MODE: 'long', REEL_FINAL_MIN_SEC: 80, REEL_FINAL_MAX_SEC: 88, REEL_SPEED: 1.08, REEL_END_SFX: true };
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
  it('the long format asks the director for the footage that finishes at 80-88 s', () => {
    const len = campaignLength(env);
    expect(len.finalMinSec).toBe(80);
    expect(len.finalMaxSec).toBe(88);
    // footage seconds: (final - ending sound) / ((1 - 9% pause cuts) / speed)
    expect(len.minSec).toBeGreaterThanOrEqual(90);
    expect(len.minSec).toBeLessThanOrEqual(94);
    expect(len.maxSec).toBeGreaterThanOrEqual(99);
    expect(len.maxSec).toBeLessThanOrEqual(103);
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

  it('the service refuses to start when a reel could be over what Facebook and Instagram take', () => {
    expect(() => assertLengthConfig({ REEL_FINAL_MIN_SEC: 80, REEL_FINAL_MAX_SEC: 88 })).not.toThrow();
    expect(() => assertLengthConfig({ REEL_FINAL_MIN_SEC: 80, REEL_FINAL_MAX_SEC: PLATFORM_REEL_MAX_SEC })).toThrow(/Facebook and Instagram/);
    expect(() => assertLengthConfig({ REEL_FINAL_MIN_SEC: 90, REEL_FINAL_MAX_SEC: 92 })).toThrow();
    expect(() => assertLengthConfig({ REEL_FINAL_MIN_SEC: 85, REEL_FINAL_MAX_SEC: 86 })).toThrow(/no usable range/);
  });

  it('the plan check and the renderer use the same pace', () => {
    expect(pace.maxSegments).toBe(MAX_SEGMENTS);
    expect(MAX_SEGMENTS).toBeGreaterThan(30);
    expect(MAX_END_TAIL_SEC).toBe(2.6);
  });
});

describe('the finished length is checked on the real cuts, before anything is rendered', () => {
  const m = talk();
  const mats = new Map([[m.key, m]]);
  const rules = { minSec: 92, maxSec: 101, allowCrossVideo: false, final: { minSec: 80, maxSec: 88, pace, tail: MAX_END_TAIL_SEC } };
  const clip = (a: number, b: number) => [{ video: 'V1', startLine: a, endLine: b, role: 'build' as const }];

  it('a story that finishes inside 80-88 s passes, and reports its finished length', () => {
    // find a range of lines whose finished length is inside the window
    let found: ReturnType<typeof assemble> | undefined;
    for (let b = 14; b < 40 && !found; b++) {
      const a = assemble(clip(0, b), mats, rules);
      if (a.ok) found = a;
    }
    expect(found).toBeDefined();
    expect(found!.expectedFinal!).toBeGreaterThanOrEqual(80);
    expect(found!.expectedFinal!).toBeLessThanOrEqual(88);
    // the footage is longer than the finished reel: pauses are cut and the voice sped up
    expect(found!.duration).toBeGreaterThan(found!.expectedFinal!);
  });

  it('a reel that would finish over 88 s is refused, with the number of seconds to cut in FOOTAGE seconds', () => {
    const a = assemble(clip(0, 39), mats, rules);
    expect(a.ok).toBe(false);
    expect(a.errors.join(' ')).toMatch(/may not pass 88s — cut about \d+s of footage/);
    expect(a.expectedFinal!).toBeGreaterThan(88);
  });

  it('a reel that is too short is refused too', () => {
    const a = assemble(clip(0, 5), mats, rules);
    expect(a.ok).toBe(false);
    expect(a.errors.join(' ')).toMatch(/must reach 80s — add about \d+s of story/);
  });

  it('every reel that passes is inside the platform limit, whatever lines are chosen', () => {
    let passed = 0;
    for (let a0 = 0; a0 < 12; a0++) {
      for (let b = a0 + 8; b < 40; b++) {
        const r = assemble(clip(a0, b), mats, rules);
        if (!r.ok) continue;
        passed++;
        expect(r.expectedFinal!).toBeLessThanOrEqual(88);
        expect(r.expectedFinal!).toBeLessThan(PLATFORM_REEL_MAX_SEC);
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

describe('the director sees the whole story around a moment, not four lines', () => {
  const lines = Array.from({ length: 100 }, (_, i) => ({ s: i * 5, e: i * 5 + 4.5 }));
  it('does nothing in the old format', () => {
    expect(widenWindow(lines, 40, 45, 0)).toEqual([40, 45]);
  });
  it('adds the seconds asked for on each side, and never leaves the transcript', () => {
    const [a, b] = widenWindow(lines, 40, 45, LONG_CONTEXT_SEC);
    expect(lines[40].s - lines[a].s).toBeGreaterThanOrEqual(LONG_CONTEXT_SEC - 5);
    expect(lines[b].e - lines[45].e).toBeGreaterThanOrEqual(LONG_CONTEXT_SEC - 5);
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
      expect(text).toMatch(/maxDurationSec:\s*PLATFORM_REEL_MAX_SEC/);
      expect(text).not.toMatch(/maxDurationSec:\s*\d+/);
    }
    const renderer = read(path.join(src, 'pipeline/renderer.service.ts'));
    expect(renderer).toMatch(/paceFromConfig\(this\.cfg\)/);
    expect(renderer).not.toMatch(/maxSegments:\s*\d+/);
  });

  it('the YouTube Shorts limit is above the length every platform takes', () => {
    const yt = read(path.join(src, 'publishing/youtube.publisher.ts'));
    const m = /maxDurationSec:\s*(\d+)/.exec(yt);
    expect(Number(m?.[1])).toBeGreaterThanOrEqual(PLATFORM_REEL_MAX_SEC);
  });
});

describe('a reel with many pieces must not run the worker out of threads (Dec 1 2026)', () => {
  it('the main render keeps ffmpeg filters on one thread', () => {
    const renderer = fs.readFileSync(path.resolve(__dirname, 'renderer.service.ts'), 'utf8');
    // the 512 process limit of the worker was hit at ~18 pieces: every scale filter started its own worker threads
    expect(renderer).toMatch(/'-filter_complex_threads',\s*'1',\s*'-filter_complex',\s*renderGraph/);
  });
});
