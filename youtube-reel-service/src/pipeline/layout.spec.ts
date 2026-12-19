import { boxesFor, Box, checkSample, coverCrop, decideShot, iou, LayoutSample, lookTimes, mergeShots, parseCutTimes, RawFrameLayout, shotsFromCuts, typicalBoxes, wideShot } from './layout';
import { buildFullscreenAss, fullscreenSegmentChain, FS, HOST_H, HOST_Y, WIDE, wideFrame } from './fullscreen';
import { renderGraph } from './filtergraph';
import { buildTimeline } from './timeline';
import type { ReelTemplate } from './template';

const W = 1920;
const H = 1080;
// the boxes set by hand for the Diddy sample (host left, picture right)
const HOST_L: Box = { x: 0, y: 60, w: 700, h: 790 };
const PIC_R: Box = { x: 690, y: 112, w: 1170, h: 698 };
// what the vision model answered for the Diddy footage (head box + panel box, fractions of the frame), read on the server on 2026-10-31
const RAW_DIDDY: RawFrameLayout = { kind: 'host_left', confidence: 0.96, head: { x: 0.08, y: 0.02, w: 0.29, h: 0.47 }, picture: { x: 0.327, y: 0.1, w: 0.647, h: 0.72 } };
// ... and for the Lil Durk footage (host on the right)
const RAW_DURK: RawFrameLayout = { kind: 'host_right', confidence: 0.96, head: { x: 0.59, y: 0.13, w: 0.31, h: 0.56 }, picture: { x: 0.01, y: 0.13, w: 0.67, h: 0.75 } };
const DURK_HOST: Box = { x: 1030, y: 100, w: 870, h: 750 }; // set by hand for the approved Durk sample
const DURK_PIC: Box = { x: 15, y: 140, w: 1075, h: 705 };
const raw = (over: Partial<RawFrameLayout> = {}): RawFrameLayout => ({ ...RAW_DIDDY, ...over });

describe('checkSample', () => {
  it('derives crops from the head and the panel that match the ones set by hand for the approved samples', () => {
    const a = checkSample(RAW_DIDDY, 12, W, H, 0.7);
    expect(a.kind).toBe('host_left');
    expect(iou(a.host!, HOST_L)).toBeGreaterThan(0.85);
    expect(iou(a.picture!, PIC_R)).toBeGreaterThan(0.85);
    const d = checkSample(RAW_DURK, 12, W, H, 0.7);
    expect(d.kind).toBe('host_right');
    expect(iou(d.host!, DURK_HOST)).toBeGreaterThan(0.8);
    expect(iou(d.picture!, DURK_PIC)).toBeGreaterThan(0.8);
  });

  it('the host crop stops just past his head and the picture starts there, so neither shows the other', () => {
    const s = checkSample(RAW_DIDDY, 1, W, H, 0.7);
    expect(s.host!.x).toBe(0);
    expect(s.host!.x + s.host!.w).toBeGreaterThan(s.head!.x + s.head!.w);
    expect(s.picture!.x).toBeGreaterThanOrEqual(s.host!.x + s.host!.w);
    const r = checkSample(RAW_DURK, 1, W, H, 0.7);
    expect(r.host!.x + r.host!.w).toBe(W);
    expect(r.host!.x).toBeLessThan(r.head!.x);
    expect(r.picture!.x + r.picture!.w).toBeLessThanOrEqual(r.host!.x);
  });

  it('never lets a crop reach the phone-number ticker at the bottom', () => {
    const s = checkSample(raw({ picture: { x: 0.327, y: 0.1, w: 0.647, h: 0.9 } }), 1, W, H, 0.7);
    expect(s.kind).toBe('host_left');
    expect(s.host!.y + s.host!.h).toBeLessThanOrEqual(Math.round(H * 0.82));
    expect(s.picture!.y + s.picture!.h).toBeLessThanOrEqual(Math.round(H * 0.77));
  });

  it('rejects geometry that cannot be the studio set', () => {
    expect(checkSample(raw({ kind: 'host_right' }), 1, W, H, 0.7).kind).toBe('other'); // says right, boxes say left
    expect(checkSample(raw({ head: { x: 0.1, y: 0.1, w: 0.03, h: 0.1 } }), 1, W, H, 0.7).kind).toBe('other'); // head far too small
    expect(checkSample(raw({ picture: { x: 0.45, y: 0.1, w: 0.2, h: 0.6 } }), 1, W, H, 0.7).kind).toBe('other'); // panel too narrow
    expect(checkSample(raw({ head: null }), 1, W, H, 0.7).kind).toBe('other');
    expect(checkSample(raw({ head: null }), 1, W, H, 0.7).why).toContain('boxes missing');
  });

  it('accepts the variant with a tall panel and no gold frame (host left, panel from the middle to the right edge)', () => {
    const s = checkSample({ kind: 'host_left', confidence: 0.96, head: { x: 0.1, y: 0.03, w: 0.3, h: 0.46 }, picture: { x: 0.49, y: 0, w: 0.5, h: 0.82 } }, 1, W, H, 0.7);
    expect(s.kind).toBe('host_left');
    expect(s.picture!.x).toBeGreaterThanOrEqual(s.host!.x + s.host!.w);
  });

  it('refuses a layout where the picture is only a small inset over a background (panel stops short of the edge)', () => {
    const s = checkSample({ kind: 'host_left', confidence: 0.92, head: { x: 0.13, y: 0.05, w: 0.38, h: 0.59 }, picture: { x: 0.12, y: 0.06, w: 0.76, h: 0.85 } }, 1, W, H, 0.7);
    expect(s.kind).toBe('other');
    expect(s.why).toContain('stops short');
  });

  it('treats an unsure answer as other', () => {
    expect(checkSample(raw({ confidence: 0.5 }), 1, W, H, 0.7).kind).toBe('other');
    expect(checkSample(raw({ kind: 'other', head: null, picture: null }), 1, W, H, 0.7).kind).toBe('other');
  });
});

describe('typical boxes', () => {
  const sample = (t: number, host: Box, picture: Box, kind: LayoutSample['kind'] = 'host_left'): LayoutSample => ({ t, kind, conf: 0.9, host, picture });
  it('needs two confident samples, then uses the median', () => {
    const one = [sample(1, HOST_L, PIC_R)];
    expect(typicalBoxes(one, 'host_left')).toBeNull();
    const many = [sample(1, HOST_L, PIC_R), sample(2, { ...HOST_L, x: 10 }, { ...PIC_R, y: 120 }), sample(3, { ...HOST_L, x: 4 }, { ...PIC_R, y: 116 })];
    expect(typicalBoxes(many, 'host_left')).toEqual({ host: { ...HOST_L, x: 4 }, picture: { ...PIC_R, y: 116 } });
    expect(typicalBoxes(many, 'host_right')).toBeNull();
  });

  it('a sample that agrees with the video uses the typical boxes, one that does not keeps its own', () => {
    const base = [sample(1, HOST_L, PIC_R), sample(2, { ...HOST_L, x: 6 }, PIC_R), sample(3, HOST_L, { ...PIC_R, y: 114 })];
    const near = sample(4, { ...HOST_L, x: 8 }, PIC_R);
    expect(boxesFor(near, [...base, near])!.host).toEqual(typicalBoxes([...base, near], 'host_left')!.host);
    const zoomed = sample(5, { x: 0, y: 200, w: 560, h: 600 }, PIC_R);
    expect(boxesFor(zoomed, [...base, zoomed])!.host).toEqual(zoomed.host);
    expect(boxesFor({ t: 1, kind: 'other', conf: 0 }, base)).toBeNull();
  });
});

describe('shots', () => {
  it('splits a window at the cuts and ignores cuts that are too close to each other or to the ends', () => {
    expect(shotsFromCuts(30, [10.2, 10.5, 20])).toEqual([[0, 10.2], [10.2, 20], [20, 30]]);
    expect(shotsFromCuts(30, [0.3, 29.8])).toEqual([[0, 30]]);
    expect(shotsFromCuts(12, [])).toEqual([[0, 12]]);
  });

  it('reads cut times from ffmpeg showinfo output', () => {
    const err = '[Parsed_showinfo_2 @ 0x1] n:   0 pts:  9000 pts_time:10.2     pos: 1\n[Parsed_showinfo_2 @ 0x1] n: 1 pts: 18000 pts_time:20 pos: 2\n';
    expect(parseCutTimes(err)).toEqual([10.2, 20]);
  });

  it('looks once in a short shot and twice in a long one', () => {
    expect(lookTimes(0, 2)).toEqual([1]);
    expect(lookTimes(10, 30)).toEqual([15, 25]);
  });

  it('a shot is usable only when every look agrees on the studio set-up', () => {
    const l = (kind: LayoutSample['kind']): LayoutSample => ({ t: 1, kind, conf: 0.9, host: HOST_L, picture: PIC_R });
    expect(decideShot([l('host_left'), l('host_left')]).ok).toBe(true);
    expect(decideShot([l('host_left'), l('host_right')]).ok).toBe(false);
    expect(decideShot([l('host_left'), l('other')]).ok).toBe(false);
    expect(decideShot([]).ok).toBe(false);
  });

  it('joins neighbouring shots that crop the same way and keeps a real change apart', () => {
    const s = (from: number, to: number, kind: 'host_left' | 'host_right', host: Box, picture: Box) => ({ from, to, kind, host, picture });
    const merged = mergeShots([s(0, 5, 'host_left', HOST_L, PIC_R), s(5, 9, 'host_left', HOST_L, PIC_R), s(9, 14, 'host_right', { x: 1030, y: 100, w: 870, h: 750 }, { x: 15, y: 140, w: 1075, h: 705 })]);
    expect(merged.map((m) => [m.from, m.to, m.kind])).toEqual([[0, 9, 'host_left'], [9, 14, 'host_right']]);
  });
});

describe('coverCrop', () => {
  it('trims the longer side around the centre so the block is filled without stretching', () => {
    const c = coverCrop(PIC_R, 1080 / 680);
    expect(c.w / c.h).toBeCloseTo(1080 / 680, 1);
    expect(c.w).toBeLessThanOrEqual(PIC_R.w);
    expect(c.h).toBeLessThanOrEqual(PIC_R.h);
    expect(c.x + c.w / 2).toBeCloseTo(PIC_R.x + PIC_R.w / 2, 0);
    expect(c.w % 2 === 0 && c.h % 2 === 0).toBe(true);
  });
});

describe('full-screen render', () => {
  const layout = { from: 0, to: 10, kind: 'host_left' as const, host: HOST_L, picture: PIC_R };
  const template = { width: 1080, height: 1920, window: { x: 0, y: 480, w: 1080, h: 890 }, focusX: 0.5, focusY: 0.4 } as unknown as ReelTemplate;

  it('builds one 1080x1920 frame per segment from the host and picture crops', () => {
    const g = fullscreenSegmentChain(0, 10, layout);
    expect(g).toContain('[0:v]setpts=PTS-STARTPTS,fps=30,trim=duration=10.000');
    expect(g).toContain(`overlay=0:${HOST_Y}`);
    expect(g).toContain(`scale=${Math.round((HOST_L.w * HOST_H) / HOST_L.h / 2) * 2}:${HOST_H}`);
    expect(g).toContain('[v0]');
    expect(HOST_Y + HOST_H).toBe(1920);
  });

  it('puts the segments straight into the output with captions on top, no template canvas', () => {
    const clips = [
      { src: 'a', start: 0, duration: 6, layout },
      { src: 'a', start: 6, duration: 4, layout: { ...layout, kind: 'host_right' as const, host: { x: 1030, y: 100, w: 870, h: 750 }, picture: { x: 15, y: 140, w: 1075, h: 705 } } },
    ];
    const g = renderGraph({ clips, template, canvasInputIndex: 2, assFile: 'r.ass', fontsDir: 'f', measured: null, totalDuration: 10, look: 'fullscreen' });
    expect(g).toContain('[v0][a0][v1][a1]concat=n=2:v=1:a=1');
    expect(g).toContain('ass=r.ass:fontsdir=f,format=yuv420p[vout]');
    expect(g).not.toContain('[b1]');
    expect(g).not.toContain('2:v]'); // the canvas input is never read
  });

  it('refuses a full-screen clip without a layout', () => {
    expect(() => renderGraph({ clips: [{ src: 'a', start: 0, duration: 6 }], template, canvasInputIndex: 1, assFile: 'r.ass', fontsDir: 'f', measured: null, totalDuration: 6, look: 'fullscreen' })).toThrow('layout');
  });

  it('the timeline keeps each clip layout on its segments', () => {
    const tl = buildTimeline([{ src: 'a', start: 0, duration: 6, layout }], [], { speed: 1, voice: 'natural', semitones: 0, minGap: 0, keep: 0, maxSegments: 30 });
    expect(tl.segments[0].layout).toBe(layout);
  });

  it('captions, two-line headline with the second line yellow, and the first-comment line', () => {
    const ass = buildFullscreenAss({ words: [{ w: 'hello', s: 0, e: 0.5, eos: true }], headline: "Diddy's money can't open that steel door", duration: 10 });
    expect(ass).toContain('FULL STORY ON MY CHANNEL');
    expect(ass).not.toContain('CHECK DESCRIPTION');
    expect(ass).toContain('BOOK A CALL  1-917-680-9091');
    expect(ass).toMatch(/Head,,0,0,0,,\{\\an8\\pos\(540,52\)\\fs\d+\}[^\n]*\\N\{\\c&H0000D4FF\}[^\n]*/);
    expect(ass).toContain('Dialogue: 1,');
  });
});

describe('wide layout (shots that are not the studio set-up)', () => {
  it('a wide shot is the whole source frame, and neighbouring wide shots join', () => {
    const a = wideShot(0, 4, 1920, 1080);
    expect(a).toEqual({ from: 0, to: 4, kind: 'wide', host: { x: 0, y: 0, w: 1920, h: 1080 }, picture: { x: 0, y: 0, w: 1920, h: 1080 } });
    expect(mergeShots([a, wideShot(4, 9, 1920, 1080)]).map((m) => [m.from, m.to, m.kind])).toEqual([[0, 9, 'wide']]);
  });

  it('wide shots with different subjects are not joined', () => {
    expect(mergeShots([wideShot(0, 4, 1920, 1080, 0.3), wideShot(4, 9, 1920, 1080, 0.32)]).length).toBe(1);
    expect(mergeShots([wideShot(0, 4, 1920, 1080, 0.3), wideShot(4, 9, 1920, 1080, 0.7)]).length).toBe(2);
    expect(mergeShots([wideShot(0, 4, 1920, 1080, 0.3), wideShot(4, 9, 1920, 1080)]).length).toBe(2);
  });

  it('crops a 16:9 frame to a tall-ish block around the subject, without the header and the ticker', () => {
    const f = wideFrame({ w: 1920, h: 1080 }, 0.45);
    expect(f.w).toBe(1080);
    expect(f.h).toBeGreaterThan(800);
    expect(f.y).toBe(WIDE.top);
    expect(f.crop.y).toBe(108);
    expect(f.crop.y + f.crop.h).toBeLessThanOrEqual(Math.round(1080 * 0.82) + 1);
    expect(f.crop.x).toBeGreaterThanOrEqual(0);
    // a subject near the edge only moves the crop as far as the frame allows, and stays inside it
    const nearEdge = wideFrame({ w: 1920, h: 1080 }, 0.2);
    expect(nearEdge.crop.x).toBe(0);
    expect(0.2 * 1920).toBeLessThan(nearEdge.crop.x + nearEdge.crop.w);
    expect(f.crop.x + f.crop.w).toBeLessThanOrEqual(1920);
    expect(Math.abs(f.crop.x + f.crop.w / 2 - 0.45 * 1920)).toBeLessThanOrEqual(1);
  });

  it('keeps the crop inside the frame when the subject is at an edge, and is wider without a subject', () => {
    const edge = wideFrame({ w: 1920, h: 1080 }, 0.85);
    expect(edge.crop.x + edge.crop.w).toBeLessThanOrEqual(1920);
    const plain = wideFrame({ w: 1920, h: 1080 });
    const focused = wideFrame({ w: 1920, h: 1080 }, 0.5);
    expect(plain.crop.w).toBeGreaterThan(focused.crop.w);
    expect(plain.h).toBeLessThan(focused.h);
  });

  it('a narrow (tall) source keeps its whole width', () => {
    const t = wideFrame({ w: 1080, h: 1920 }, 0.5);
    expect(t.crop.w).toBe(1080);
    expect(t.crop.y + t.crop.h).toBeLessThanOrEqual(1920);
  });

  it('builds a 1080x1920 segment: blurred fill, the cropped frame in the safe area, gold lines, text strip high up', () => {
    const f = wideFrame({ w: 1920, h: 1080 }, 0.3);
    const g = fullscreenSegmentChain(2, 7, wideShot(0, 7, 1920, 1080, 0.3));
    expect(g).toContain('[2:v]setpts=PTS-STARTPTS,fps=30,trim=duration=7.000');
    expect(g).toContain(`crop=${f.crop.w}:${f.crop.h}:${f.crop.x}:${f.crop.y},scale=1080:${f.h}:flags=lanczos`);
    expect(g).toContain(`overlay=0:${WIDE.top}`);
    expect(g).toContain('gblur=sigma=9');
    expect(g).toContain('[v2]');
    expect(g).not.toContain(`overlay=0:${HOST_Y}`);
    expect(g).toContain(`drawbox=x=120:y=${FS.stripY}`);
  });

  it('a wide reel has its captions lower than a studio reel', () => {
    const words = [{ w: 'hello', s: 0, e: 0.5, eos: true }];
    const studio = buildFullscreenAss({ words, headline: null, duration: 5 });
    const wide = buildFullscreenAss({ words, headline: null, duration: 5, wide: true });
    expect(studio).toContain('1250');
    expect(wide).toContain(String(WIDE.captionY));
    expect(wide).not.toBe(studio);
    expect(WIDE.captionY).toBeGreaterThan(1250);
    expect(WIDE.captionY).toBeLessThan(1500); // still above the phone's caption bar
  });

  it('a reel can mix studio and wide segments in one concat', () => {
    const layout = { from: 0, to: 6, kind: 'host_left' as const, host: HOST_L, picture: PIC_R };
    const template = { width: 1080, height: 1920, window: { x: 0, y: 480, w: 1080, h: 890 }, focusX: 0.5, focusY: 0.4 } as unknown as ReelTemplate;
    const g = renderGraph({ clips: [{ src: 'a', start: 0, duration: 6, layout }, { src: 'a', start: 6, duration: 4, layout: wideShot(0, 4, 1920, 1080) }], template, canvasInputIndex: 2, assFile: 'r.ass', fontsDir: 'f', measured: null, totalDuration: 10, look: 'fullscreen' });
    expect(g).toContain('[v0][a0][v1][a1]concat=n=2:v=1:a=1');
  });
});
