// Step 5: clean. Sol looks at 3 frames of every clip and says what would look wrong in our video: a station banner or
// ticker to crop away, a news intro animation or title slate that must not be used, a picture too poor to show.
// The render crops the banner; unusable clips are never placed.
import fs from 'node:fs';
import path from 'node:path';
import { askJson, sh, pool, CapError } from '../lib.mjs';

export const CLEAN = { batch: 5, maxClips: 90, maxCrop: 0.26 };

const SYSTEM = `You check real video clips before they go into a YouTube video. For each clip you get 3 frames (start, middle,
end). Answer with JSON only: {"clips":[{"k":"k1","usable":true,"why":"","top":0,"bottom":0,"talking":false}]}
- usable false: a news intro animation, station bumper, title slate, end screen, mostly-text graphic, black or blank
  picture, or a picture too blurry to show full screen. Also false for a stock-library or agency watermark across the
  picture, and for large burnt-in sentences or info graphics that belong to another video.
- top / bottom: the fraction of the frame height (0 to 0.3) covered by a station banner, headline strip, ticker or
  another channel's caption at that edge. 0 when there is none. Small corner logos do not count.
- talking: true when a person is speaking to the camera or a microphone in the frames.`;

/** Never crop more than CLEAN.maxCrop of the height in total; a thicker banner stays. */
export function cropFor(v) {
  const n = (x) => Math.max(0, Math.min(0.3, Number(x) || 0));
  let top = n(v?.top), bottom = n(v?.bottom);
  if (top + bottom > CLEAN.maxCrop) { if (bottom <= CLEAN.maxCrop) top = 0; else { top = 0; bottom = 0; } }
  return top || bottom ? { top: +top.toFixed(3), bottom: +bottom.toFixed(3) } : null;
}

async function frames(clip, dir, k) {
  const out = [];
  for (const [i, at] of [0.15, 0.5, 0.85].entries()) {
    const f = path.join(dir, `${k}_${i}.jpg`);
    if (!fs.existsSync(f)) {
      const r = await sh('nice', ['-n', '19', 'ffmpeg', '-hide_banner', '-loglevel', 'error', '-y', '-ss', (clip.seconds * at).toFixed(2), '-i', clip.file, '-frames:v', '1', '-vf', 'scale=640:-2', '-q:v', '4', f], { timeoutMs: 60_000 });
      if (r.code !== 0 || !fs.existsSync(f)) continue;
    }
    out.push(f);
  }
  return out;
}

/** pools -> { verdicts: { clipKey: {usable, crop, talking, why} } }. A clip that cannot be checked stays usable. */
export async function cleanClips(job, pools) {
  const dir = job.sub('frames');
  const all = [...new Map(Object.values(pools).flat().map((c) => [c.key, c])).values()];
  // strong clips first when there are more than we check
  const clips = all.sort((a, b) => Number(b.strong) - Number(a.strong)).slice(0, CLEAN.maxClips);
  const verdicts = {};
  const batches = [];
  for (let i = 0; i < clips.length; i += CLEAN.batch) batches.push(clips.slice(i, i + CLEAN.batch));
  let done = 0;
  const res = await pool(batches, 2, async (batch, b) => {
    const images = [], lines = [], keys = [];
    for (const [i, c] of batch.entries()) {
      const k = `k${b * CLEAN.batch + i + 1}`;
      const fr = await frames(c, dir, c.key.replace(/\W/g, '_'));
      if (!fr.length) continue;
      lines.push(`${k}: the next ${fr.length} images`); keys.push([k, c.key]);
      images.push(...fr.map((f) => ({ path: f })));
    }
    if (!images.length) return;
    const ans = await askJson(job.L, { stage: 'clean', system: SYSTEM, user: lines.join('\n'), images, effort: 'low', maxTokens: 6000 });
    for (const [k, key] of keys) {
      const v = (ans.clips || []).find((x) => x.k === k);
      if (v) verdicts[key] = { usable: v.usable !== false, crop: cropFor(v), talking: !!v.talking, why: String(v.why || '').slice(0, 120) };
    }
    job.progress(`checked ${done += batch.length}/${clips.length} clips`);
  });
  const failed = res.filter((r) => r?.error);
  if (failed.length) { if (job.L.usd >= job.L.cap) throw new CapError(failed[0].error); job.warn(`${failed.length} clip-check batches failed: ${failed[0].error}`); }
  const bad = Object.values(verdicts).filter((v) => !v.usable).length;
  job.log(`clean: ${Object.keys(verdicts).length} clips checked, ${bad} not usable, ${Object.values(verdicts).filter((v) => v.crop).length} need a crop`);
  return { verdicts, funnel: { clips: all.length, checked: Object.keys(verdicts).length, unusable: bad } };
}
