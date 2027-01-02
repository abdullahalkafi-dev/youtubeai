// Step 6b LOOP (broll and visuals asks): his Oct 20 ask, "put it all together in one clip 3 minutes long ... loop".
// Strong shots first, videos alternated so the same scene does not sit back to back, sound removed, 1280x720 30 fps.
// Never repeats a shot to fill time: if there is less unique footage than asked, the loop is shorter and says so.
import fs from 'node:fs';
import path from 'node:path';
import { sh, mkdir } from './lib.mjs';
import { isSensitive } from './sensitive.mjs';

export async function loop(job, judged, research) {
  const target = Math.min(600, research.loopSeconds || 240);
  // sensitive footage (violence, abuse) stays on the page with a tag but is never put into the background loop
  const ok = judged.clips.filter((c) => c.final !== 'REJECT' && !isSensitive(c));
  const order = { KEEP: 0, MAYBE: 1 };
  const byVideo = {};
  for (const c of [...ok].sort((a, b) => order[a.final] - order[b.final] || (b.value || 0) - (a.value || 0))) (byVideo[c.videoId] ??= []).push(c);
  // 3 shots from one video first; when that is not enough for the length he asked, up to 6 (never the same shot twice)
  const seq = [];
  const turns = (from, to) => { for (let i = from; i < to; i++) for (const list of Object.values(byVideo)) if (list[i]) seq.push(list[i]); };
  turns(0, 3); turns(3, 6);
  const use = []; let total = 0;
  for (const c of seq) { if (total >= target) break; use.push(c); total += c.seconds; }
  if (!use.length) { job.warn('no usable shots for a loop'); return { file: null, funnel: { shots: 0, seconds: 0, target } }; }
  const dir = mkdir(path.join(job.dir, 'loop'));
  const list = path.join(dir, 'list.txt'); const parts = [];
  for (const [i, c] of use.entries()) {
    const p = path.join(dir, `p${String(i).padStart(3, '0')}.mp4`);
    await sh('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', path.join(job.dir, c.file), '-an', '-vf', 'scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30', '-c:v', 'libx264', '-preset', 'fast', '-crf', '21', '-pix_fmt', 'yuv420p', p]);
    parts.push(`file '${p}'`);
  }
  fs.writeFileSync(list, parts.join('\n'));
  const out = path.join(dir, 'loop.mp4');
  await sh('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', '-movflags', '+faststart', out]);
  for (const f of fs.readdirSync(dir)) if (/^p\d+\.mp4$/.test(f)) fs.rmSync(path.join(dir, f));
  const seconds = Math.round(total);
  if (seconds < target * 0.8) job.warn(`loop is ${seconds}s, less than the ${target}s asked: not enough unique usable shots`);
  job.log(`loop ${seconds}s from ${use.length} shots of ${new Set(use.map((c) => c.videoId)).size} videos`);
  return { file: 'loop/loop.mp4', shots: use.map((c) => c.id), funnel: { shots: use.length, videos: new Set(use.map((c) => c.videoId)).size, seconds, target } };
}
