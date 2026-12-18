// Step MERGE (words and news asks): every clip the page shows, joined into ONE video, in the order the page shows them.
// The clips keep their own sound (levelled to the same loudness) and carry a small "Source: channel" line.
// It is an extra: a problem here must never change the job's result (run.mjs ignores errors from this step).
// Only clips whose PICTURES the check found violent or abusive are left out. A news report that merely has "killed" in its
// title stays (crime news would otherwise often leave nothing to join); the page still tags it "Sensitive".
// broll / visuals asks keep their own silent background loop (loop.mjs); nothing about it changes.
import fs from 'node:fs';
import path from 'node:path';
import { sh, mkdir, pool, readJson } from './lib.mjs';
import { buildResult } from '../result.mjs';

export const MERGE = { maxClips: 40, maxSeconds: 25 * 60, parallel: 2, partTimeoutMs: 6 * 60_000, font: '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf' };

/** The page's clips in page order (sections in order, strong first inside each), without sensitive ones or repeats. */
export function mergeList(result, { maxClips, maxSeconds } = MERGE, violent = new Set()) {
  const clips = []; const seen = new Set(); let seconds = 0;
  for (const s of result?.sections || []) {
    for (const c of s.clips || []) {
      if (!c.file || violent.has(c.id) || seen.has(c.id)) continue;
      if (clips.length >= maxClips || seconds + (c.seconds || 0) > maxSeconds) continue;
      seen.add(c.id); clips.push(c); seconds += c.seconds || 0;
    }
  }
  return { clips, seconds };
}

/** Video filter for one part: 1280x720 (letterbox), 30 fps, and the small source line at the bottom right. */
export function partFilter(textFile) {
  return ['scale=1280:720:force_original_aspect_ratio=decrease', 'pad=1280:720:(ow-iw)/2:(oh-ih)/2', 'setsar=1', 'fps=30',
    ...(textFile ? [`drawtext=fontfile=${MERGE.font}:textfile=${textFile}:x=w-tw-24:y=h-th-22:fontsize=22:fontcolor=white:box=1:boxcolor=black@0.55:boxborderw=8`] : [])].join(',');
}

export async function merge(job) {
  const result = buildResult(job.dir);
  const judged = readJson(path.join(job.dir, 'judge.json'), { clips: [] });
  const violent = new Set((judged.clips || []).filter((c) => (c.judge?.problems || []).some((p) => p === 'graphic_violence_or_drugs' || p === 'violence_or_abuse')).map((c) => c.id));
  const { clips } = mergeList(result, MERGE, violent);
  if (clips.length < 2) { job.log(`merge: ${clips.length} usable clip(s), nothing to join`); return { file: null, funnel: { shots: clips.length, seconds: 0 } }; }
  const dir = mkdir(path.join(job.dir, 'loop'));
  const t0 = Date.now();
  job.progress(`joining ${clips.length} clips`);
  const parts = await pool(clips, MERGE.parallel, async (c, i) => {
    const src = path.join(job.dir, c.file);
    const p = path.join(dir, `p${String(i).padStart(3, '0')}.mp4`);
    // this module's sh() throws when the command fails
    const hasAudio = await sh('ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', src], { timeoutMs: 30_000 }).then((r) => r.out.includes('audio'), () => false);
    const credit = String(c.channel || '').replace(/[\r\n%]/g, ' ').trim();
    let txt = null;
    if (credit) { txt = path.join(dir, `p${i}.txt`); fs.writeFileSync(txt, `Source: ${credit.slice(0, 60)}`); }
    const args = ['-hide_banner', '-loglevel', 'error', '-y', '-i', src, ...(hasAudio ? [] : ['-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo']),
      '-vf', partFilter(txt), ...(hasAudio ? ['-af', 'loudnorm=I=-16:TP=-1.5:LRA=11,aresample=48000,aformat=channel_layouts=stereo'] : []),
      '-map', '0:v:0', '-map', hasAudio ? '0:a:0' : '1:a:0', '-shortest',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-pix_fmt', 'yuv420p', '-r', '30', '-c:a', 'aac', '-b:a', '160k', '-ar', '48000', '-ac', '2', p];
    try { await sh('nice', ['-n', '10', 'ffmpeg', ...args], { timeoutMs: MERGE.partTimeoutMs }); } catch (e) { job.warn(`merge: ${c.id} could not be joined (${String(e.message).slice(0, 160)})`); return null; }
    if (!fs.existsSync(p)) return null;
    return { id: c.id, file: p, videoId: c.videoId, seconds: c.seconds };
  });
  const ok = parts.filter((x) => x && !x.error);
  if (ok.length < 2) { job.warn('merge: fewer than 2 clips could be joined'); return { file: null, funnel: { shots: ok.length, seconds: 0 } }; }
  const list = path.join(dir, 'merge-list.txt');
  fs.writeFileSync(list, ok.map((x) => `file '${x.file}'`).join('\n'));
  const out = path.join(dir, 'loop.mp4');
  let joinError = null;
  try { await sh('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', '-movflags', '+faststart', out], { timeoutMs: 5 * 60_000 }); } catch (e) { joinError = e.message; }
  for (const f of fs.readdirSync(dir)) if (/^p\d+\.(mp4|txt)$/.test(f) || f === 'merge-list.txt') fs.rmSync(path.join(dir, f), { force: true });
  if (joinError || !fs.existsSync(out)) throw new Error('joining failed: ' + String(joinError).slice(0, 200));
  const seconds = Math.round(ok.reduce((n, x) => n + (x.seconds || 0), 0));
  job.log(`merge: ${seconds}s from ${ok.length} clips of ${new Set(ok.map((x) => x.videoId)).size} videos, took ${Math.round((Date.now() - t0) / 1000)}s`);
  return { file: 'loop/loop.mp4', sound: true, shots: ok.length, funnel: { shots: ok.length, videos: new Set(ok.map((x) => x.videoId)).size, seconds, target: seconds } };
}
