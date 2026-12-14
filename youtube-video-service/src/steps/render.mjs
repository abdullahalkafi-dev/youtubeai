// Step 8: render. Every shot becomes a clean 1080p30 piece (fill the frame, slow push-in), the pieces are joined,
// the narration is laid from the unit wavs at their exact times, text goes on top (ASS), audio is levelled.
// ffmpeg runs at the lowest CPU priority. A range (from, to) renders only part of the video (rough cuts).
import fs from 'node:fs';
import path from 'node:path';
import { sh, writeJson, rel, pool } from '../lib.mjs';
import { buildAss } from '../render/ass.mjs';
import { layWav } from '../render/wav.mjs';

const FPS = 30;
const ff = (args, timeoutMs = 20 * 60_000) => sh('nice', ['-n', '19', 'ffmpeg', '-hide_banner', '-loglevel', 'error', '-y', ...args], { timeoutMs });

/** Filter for one shot: fill 1920x1080 (crop, no bars), then a slow push-in of 6% over the shot. */
export function shotFilter(dur) {
  const z = `(1+0.06*t/${dur.toFixed(3)})`;
  return [
    'scale=1920:1080:force_original_aspect_ratio=increase',
    'crop=1920:1080',
    'setsar=1',
    `scale=w='trunc(1920*${z}/2)*2':h='trunc(1080*${z}/2)*2':eval=frame`,
    'crop=1920:1080',
    `fps=${FPS}`,
    'format=yuv420p',
  ].join(',');
}

export async function render(job, edit, voice, { from = 0, to = null, name = 'final' } = {}) {
  const end = to ?? edit.total;
  const dir = job.sub('render');
  const pieces = job.sub(path.join('render', `pieces-${name}`));
  const shots = edit.shots.filter((s) => s.end > from + 0.01 && s.start < end - 0.01).map((s) => ({ ...s, start: Math.max(s.start, from), end: Math.min(s.end, end) }));
  if (!shots.length) throw new Error('no shots in range');
  const t0 = Date.now();

  // 1. pieces (2 at a time; each ffmpeg is single-threaded-ish at veryfast)
  job.progress(`rendering ${shots.length} shots`);
  const res = await pool(shots, 2, async (s, i) => {
    const dur = s.end - s.start;
    const out = path.join(pieces, `p${String(i).padStart(4, '0')}.mp4`);
    if (fs.existsSync(out)) return out;
    const r = await ff(['-ss', String(s.in), '-t', dur.toFixed(3), '-i', s.clip.file, '-vf', shotFilter(dur), '-an', '-r', String(FPS), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '16', '-threads', '2', out + '.tmp.mp4']);
    if (r.code !== 0) throw new Error(`piece ${i} failed: ${r.err.slice(-300)}`);
    fs.renameSync(out + '.tmp.mp4', out);
    return out;
  });
  const bad = res.find((r) => r?.error);
  if (bad) throw new Error(bad.error);

  // 2. join pieces (same codec settings: stream copy)
  const list = path.join(dir, `${name}-pieces.txt`);
  fs.writeFileSync(list, res.map((f) => `file '${f}'`).join('\n') + '\n');
  const video = path.join(dir, `${name}-video.mp4`);
  let r = await ff(['-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', video]);
  if (r.code !== 0) throw new Error('concat failed: ' + r.err.slice(-300));

  // 3. narration at exact unit times, shifted to the range start
  const placements = voice.timeline.items.filter((i) => i.t === 'say' && i.end > from && i.start < end).map((i) => ({ file: path.join(job.dir, voice.files[i.id]), at: Math.max(0, i.start - from) }));
  const narration = path.join(dir, `${name}-voice.wav`);
  layWav(narration, placements, end - from + 0.5);

  // 4. text layer, shifted to the range
  const ass = path.join(dir, `${name}.ass`);
  const text = edit.text.filter((x) => x.end > from && x.start < end).map((x) => ({ ...x, start: Math.max(0, x.start - from), end: Math.min(end, x.end) - from }));
  fs.writeFileSync(ass, buildAss(text));

  // 5. final: text on top, voice levelled to -14 LUFS / -1 dBTP, YouTube-friendly encode
  job.progress('final encode');
  const outDir = job.sub('out');
  const final = path.join(outDir, `${name}.mp4`);
  r = await ff(['-i', video, '-i', narration, '-filter_complex', `[0:v]ass='${ass.replace(/'/g, "\\'")}'[v];[1:a]highpass=f=70,acompressor=threshold=-20dB:ratio=3:attack=5:release=80,loudnorm=I=-14:TP=-1:LRA=11,aresample=48000[a]`, '-map', '[v]', '-map', '[a]', '-c:v', 'libx264', '-preset', 'slow', '-crf', '18', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', '-t', (end - from).toFixed(3), final + '.tmp.mp4'], 60 * 60_000);
  if (r.code !== 0) throw new Error('final encode failed: ' + r.err.slice(-400));
  fs.renameSync(final + '.tmp.mp4', final);
  const seconds = Math.round((Date.now() - t0) / 1000);
  const meta = { file: rel(job.dir, final), from, to: end, seconds: +(end - from).toFixed(2), shots: shots.length, renderSeconds: seconds, sizeMB: +(fs.statSync(final).size / 1e6).toFixed(1) };
  writeJson(path.join(dir, `${name}.json`), meta);
  job.log(`render ${name}: ${meta.seconds}s of video, ${shots.length} shots, took ${seconds}s, ${meta.sizeMB} MB`);
  return meta;
}
