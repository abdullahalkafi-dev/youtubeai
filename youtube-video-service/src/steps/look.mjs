// Step 4: look. Sol looks at 3 frames of every clip and writes down what is really in the picture (the video's title says
// little: every shot of one prison tour has the same title), how good it looks, and what must be cropped away.
// Later steps choose clips from these descriptions. Answers are kept in one shared file, so a clip is paid for once.
import fs from 'node:fs';
import path from 'node:path';
import { askJson, sh, pool, readJson, writeJson, mkdir, CFG, CapError } from '../lib.mjs';

export const LOOK = { batch: 7, maxClips: 260, maxCrop: 0.3, minQuality: 5, minShot: 2.6, shotsPerClip: 5 };
export const LOOKS_FILE = () => path.join(CFG.root, 'work', 'looks.json');

const SYSTEM = `You log footage for a documentary editor. For each clip you get 2 or 3 frames in time order and what the uploader called it.
Describe only what is really visible; the title is a hint about WHO or WHERE, never proof of what the picture shows.
Answer with JSON only: {"clips":[{"k":"k1","shows":"","setting":"","quality":0,"usable":true,"why":"","people":"none","talking":false,"studio":false,"text":"none","top":0,"bottom":0,"left":0,"right":0}]}
- shows: at most 20 words, concrete: who (use a name only when the title or on-screen text names the person), what they do, where. Example: "empty prison cell with steel bunk and toilet, door open".
- setting: one of prison | courthouse | courtroom | police | street_day | street_night | car | home | studio | stage | crowd | phone | money | jewellery | document | nature | building | other
- quality 0-10: 8+ sharp and well framed, 5 = acceptable full screen, below 5 = blurry, shaky, very dark or tiny picture.
- usable false: news intro animation, title slate, end screen, mostly-text graphic, black or blank picture, a stock-library or agency watermark across the picture, big burnt-in sentences that belong to another video, a cartoon or AI-made picture, a reaction box.
- people: none | anonymous (nobody recognisable) | identifiable
- talking: a person speaks to a camera or microphone. studio: a news anchor desk, podcast studio or webcam room.
- text: none | small | large (words burnt into the picture that a viewer would start reading).
- top / bottom: fraction of the height (0 to 0.3) taken by a station banner, headline strip, ticker or caption at that edge, 0 when none. Small corner logos do not count.
- left / right: fraction of the width (0 to 0.4) taken by black bars, blurred side fill or a coloured frame around a smaller or vertical picture, 0 when the picture fills the frame.`;

const n = (x, max) => Math.max(0, Math.min(max, Number(x) || 0));
/** Crop box from the look: banners (never more than maxCrop of the height) and side frames. null when nothing to cut. */
export function cropFor(v) {
  let top = n(v?.top, 0.3), bottom = n(v?.bottom, 0.3);
  if (top + bottom > LOOK.maxCrop) { if (bottom <= LOOK.maxCrop) top = 0; else { top = 0; bottom = 0; } }
  let left = n(v?.left, 0.4), right = n(v?.right, 0.4);
  if (left + right < 0.06) { left = 0; right = 0; }
  return top || bottom || left || right ? { top: +top.toFixed(3), bottom: +bottom.toFixed(3), left: +left.toFixed(3), right: +right.toFixed(3) } : null;
}

export async function frameAt(file, at, out, width = 512) {
  if (fs.existsSync(out)) return out;
  const r = await sh('nice', ['-n', '19', 'ffmpeg', '-hide_banner', '-loglevel', 'error', '-y', '-ss', Math.max(0, at).toFixed(2), '-i', file, '-frames:v', '1', '-vf', `scale=${width}:-2`, '-q:v', '4', out], { timeoutMs: 60_000 });
  return r.code === 0 && fs.existsSync(out) ? out : null;
}

/** The single shots inside a clip (split at hard cuts), seconds in the clip's file. A fast montage stays one piece. */
export async function shotsOf(clip) {
  const r = await sh('nice', ['-n', '19', 'ffmpeg', '-hide_banner', '-nostats', '-i', clip.file, '-an', '-vf', "scale=320:-2,select='gt(scene,0.28)',showinfo", '-f', 'null', '-'], { timeoutMs: 3 * 60_000 });
  const cuts = [...r.err.matchAll(/pts_time:([\d.]+)/g)].map((m) => Number(m[1])).filter((t) => t > 0.3 && t < clip.seconds - 0.3);
  return splitShots(clip.seconds, cuts);
}
export function splitShots(seconds, cuts) {
  const edges = [0, ...cuts, seconds]; const out = [];
  for (let i = 1; i < edges.length; i++) { const a = edges[i - 1] + (i > 1 ? 0.08 : 0), b = edges[i] - (i < edges.length - 1 ? 0.08 : 0); if (b - a >= LOOK.minShot) out.push({ a: +a.toFixed(2), b: +b.toFixed(2) }); }
  return out.length ? out : [{ a: 0, b: +seconds.toFixed(2), montage: cuts.length > 0 }];
}

/** clips -> { key: look }. A look describes the clip's longest shot and lists every shot with its own description. */
export async function lookClips(job, clips, { ask = askJson } = {}) {
  const store = readJson(LOOKS_FILE(), {});
  const todo = clips.filter((c) => !store[c.key]);
  const dir = job.sub('frames');
  let cutDone = 0;
  const pieces = (await pool(todo, 3, async (c) => { const sh1 = await shotsOf(c); job.progress(`split ${++cutDone}/${todo.length} clips`); return sh1.sort((x, y) => (y.b - y.a) - (x.b - x.a)).slice(0, LOOK.shotsPerClip).map((x) => ({ c, ...x })); })).flatMap((x) => (Array.isArray(x) ? x : []));
  const batches = [];
  for (let i = 0; i < pieces.length; i += LOOK.batch) batches.push(pieces.slice(i, i + LOOK.batch));
  let done = 0; const fresh = {};
  const res = await pool(batches, 4, async (batch, b) => {
    const images = [], lines = [], keys = [];
    for (const [i, p] of batch.entries()) {
      const { c } = p; const k = `k${b * LOOK.batch + i + 1}`; const base = path.join(dir, `${c.key.replace(/\W/g, '_')}_${Math.round(p.a * 10)}`);
      const fr = (await Promise.all((p.montage ? [0.15, 0.5, 0.85] : [0.2, 0.75]).map((q, x) => frameAt(c.file, p.a + (p.b - p.a) * q, `${base}_${x}.jpg`)))).filter(Boolean);
      if (!fr.length) continue;
      lines.push(`${k}: the next ${fr.length} images. Uploader's title: "${c.title}" (${c.channel || 'unknown channel'})`); keys.push([k, p]);
      images.push(...fr.map((f) => ({ path: f })));
    }
    if (!images.length) return;
    const ans = await ask(job.L, { stage: 'look', system: SYSTEM, user: lines.join('\n'), images, effort: 'low', maxTokens: 9000 });
    for (const [k, p] of keys) {
      const v = (ans.clips || []).find((x) => x.k === k);
      if (!v) continue;
      const q = Number(v.quality) || 0;
      (fresh[p.c.key] ??= []).push({ a: p.a, b: p.b, usable: v.usable !== false && q >= LOOK.minQuality, quality: q, shows: String(v.shows || '').slice(0, 200), setting: String(v.setting || 'other'), people: v.people || 'none', talking: !!v.talking, studio: !!v.studio, text: v.text || 'none', crop: cropFor(v), why: String(v.why || '').slice(0, 120) });
    }
    job.progress(`looked at ${done += batch.length}/${pieces.length} shots`);
  });
  const looked = Object.fromEntries(Object.entries(fresh).map(([key, shots]) => { shots.sort((x, y) => (y.b - y.a) - (x.b - x.a)); return [key, { ...shots[0], shots }]; }));
  if (Object.keys(looked).length) { mkdir(path.dirname(LOOKS_FILE())); writeJson(LOOKS_FILE(), { ...readJson(LOOKS_FILE(), {}), ...looked }); }
  const failed = res.filter((r) => r?.error);
  if (failed.some((r) => /cost cap/.test(r.error))) throw new CapError(failed[0].error);
  if (failed.length) job.warn(`${failed.length} look batches failed: ${failed[0].error}`);
  const all = { ...store, ...looked };
  return Object.fromEntries(clips.filter((c) => all[c.key]).map((c) => [c.key, all[c.key]]));
}

/** pools -> { looks }. A clip nobody looked at is never used later. */
export async function lookAt(job, pools) {
  const all = [...new Map(Object.values(pools).flat().map((c) => [c.key, c])).values()];
  // the limit is about what we pay to describe: a clip described before does not count
  const seen = readJson(LOOKS_FILE(), {}); const sorted = all.sort((a, b) => Number(b.strong) - Number(a.strong));
  const clips = [...sorted.filter((c) => seen[c.key]), ...sorted.filter((c) => !seen[c.key]).slice(0, LOOK.maxClips)];
  if (clips.length < all.length) job.warn(`${all.length - clips.length} clips over the look limit are left out`);
  const looks = await lookClips(job, clips);
  const ok = Object.values(looks).filter((v) => v.shots.some((x) => x.usable)).length;
  job.log(`look: ${Object.keys(looks).length} of ${all.length} clips described (${Object.values(looks).reduce((n, v) => n + v.shots.length, 0)} shots), ${ok} usable`);
  return { looks, funnel: { clips: all.length, looked: Object.keys(looks).length, usable: ok } };
}
