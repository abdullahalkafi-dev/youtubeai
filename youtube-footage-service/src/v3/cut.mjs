// Step 4 CUT: whole 720p video once into the shared cache (a deep section download was 10+ min in v2 tests), cut each window
// locally, 6 frames + one contact sheet per clip, on-device face check when we hold reference photos of the person.
// REPLAY=1: only videos already in the cache; nothing is downloaded.
// Dec 11: clip limits per ask type; broll/visuals shots come from the scan step (no words), words/news from group.
import fs from 'node:fs';
import path from 'node:path';
import { sh, sleep, mkdir, readJson, norm, CFG, REPLAY } from './lib.mjs';
import { withSharedCookies } from './cookies.mjs';
import { r2Fetch, sourceKey } from './r2.mjs';

const LIMITS = { words: [20, 3], news: [8, 2], broll: [56, 8], visuals: [56, 8] }; // [clips, per video]
const REFS = '/lab/fixtures/refs';

/** Mark a cached video as used now: the hourly storage sync only frees videos nobody used for a day. */
const used = (f) => { try { fs.utimesSync(f, new Date(), new Date()); } catch {} return f; };

/**
 * The whole video (720p) in the shared cache. headSec + totalSec: a video over 2 hours is not downloaded whole, only its first
 * headSec seconds (head.mp4; a section from the middle stalls on YouTube, a section from the start works). A whole copy
 * already in the cache always wins.
 */
export async function ensureVideo(job, videoId, { headSec = 0, totalSec = 0 } = {}) {
  const vdir = mkdir(path.join(CFG.mediaCache, `v_${videoId}`)); const full = path.join(vdir, 'src.mp4'); const headF = path.join(vdir, 'head.mp4'); const hd = path.join(vdir, 'hd.mp4');
  for (const f of [full, hd]) if (fs.existsSync(f)) { job.L.add({ stage: 'download', kind: 'download', cacheHit: true }); return used(f); }
  const head = headSec > 0 && totalSec > 2 * 3600;
  if (head && fs.existsSync(headF)) { job.L.add({ stage: 'download', kind: 'download', cacheHit: true }); return used(headF); }
  const src = head ? headF : full;
  if (REPLAY) { job.L.add({ stage: 'download', kind: 'download', replayMiss: true }); return null; }
  // our own storage first: faster than YouTube and it never refuses. A whole copy also serves when only the head
  // was asked; hd.mp4 is the copy the reel service stored
  const t0 = Date.now();
  for (const f of head ? [headF, full, hd] : [full, hd]) if (await r2Fetch(sourceKey(videoId, path.basename(f)), f)) { job.L.add({ stage: 'download', kind: 'download', fromStorage: true, seconds: (Date.now() - t0) / 1000 }); return f; }
  job.L.check('download');
  await sleep(4000 + Math.random() * 8000); // pacing, same as v1/v2
  const t = Date.now();
  // the ONE shared YouTube login (cookies.mjs, read-only copy); PO tokens come from the service's own pot sidecar
  await withSharedCookies((cookieArgs) => sh('yt-dlp', [...cookieArgs, '--config-locations', '/etc/yt-dlp-pot.conf', '--no-warnings', '--no-playlist', '--retries', '3', ...(head ? ['--download-sections', `*0-${headSec}`] : []),
    '-f', 'bv*[height<=720][vcodec^=avc1]+ba/bv*[height<=720]+ba/b[height<=720]/b', '--merge-output-format', 'mp4', '-o', src, `https://www.youtube.com/watch?v=${videoId}`], { timeoutMs: head ? 5 * 60_000 : 40 * 60_000 })); // a head section that stalls is given up on after 5 min (the scan carries on without that video)
  job.L.add({ stage: 'download', kind: 'download', seconds: (Date.now() - t) / 1000 });
  return src;
}

/** reference photo folders that belong to the people of this case */
export function refKeys(people) {
  // photo folders we shipped, plus people enrolled from photos uploaded on the People page (their embeddings live in refs.json)
  let have = fs.existsSync(REFS) ? fs.readdirSync(REFS) : [];
  try { const r = readJson('/lab/work/refs.json', {}); have = [...new Set([...have, ...Object.keys(r).filter((k) => r[k]?.length)])]; } catch {}
  if (!have.length) return [];
  const want = new Set((people || []).flatMap((p) => [p.name, ...(p.aliases || [])]).map((n) => norm(n).replace(/ /g, '_')));
  return have.filter((k) => want.has(k));
}

/** 64-bit difference hash of an image (9x8 gray): near-identical pictures differ in a few bits. */
async function dhash(img) {
  const raw = img + '.gray';
  await sh('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', img, '-vf', 'scale=9:8,format=gray', '-f', 'rawvideo', raw]);
  const b = fs.readFileSync(raw); fs.rmSync(raw, { force: true });
  let bits = '';
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) bits += b[y * 9 + x] > b[y * 9 + x + 1] ? '1' : '0';
  return bits;
}
const ham = (a, b) => { if (!a || !b) return 64; let n = 0; for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) n++; return n; };

export async function cut(job, groupOut, research) {
  const [MAX_CUT, PER_VIDEO] = [Number(process.env.CUT_MAX || LIMITS[research.type || 'words'][0]), LIMITS[research.type || 'words'][1]];
  const clipDir = mkdir(path.join(job.dir, 'clips'));
  const refs = research.type === 'visuals' ? [] : refKeys(research.case?.people);
  if (!refs.length && research.type !== 'visuals') job.warn('no reference photos for these people: face check skipped (judge uses frames and words only)');
  const clips = []; const stats = { tried: 0, cut: 0, notCached: 0, downloadFailed: 0, cutFailed: 0, faceChecked: 0 };
  const perVideo = {};
  for (const c of groupOut.picked) {
    if (clips.length >= MAX_CUT) break;
    // reserve clips fill gaps, but the per-video limit still holds (variety)
    if ((perVideo[c.videoId] || 0) >= PER_VIDEO) { stats.perVideoLimit = (stats.perVideoLimit || 0) + 1; continue; }
    stats.tried++;
    let src;
    try { src = await ensureVideo(job, c.videoId, c.head ? { headSec: c.head, totalSec: 99999 } : {}); } catch (e) { if (e.stop) throw e; stats.downloadFailed++; job.warn(`download failed ${c.videoId}: ${e.message.slice(0, 120)}`); continue; }
    if (!src) { stats.notCached++; continue; }
    const pad = c.quote ? 0.5 : 0; const s = Math.max(0, c.start - pad), e = c.end + pad;
    const mp4 = path.join(clipDir, `${c.id}.mp4`);
    try {
      await sh('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-ss', s.toFixed(2), '-t', (e - s).toFixed(2), '-i', src, '-c:v', 'libx264', '-preset', 'fast', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', mp4]);
      const dur = Number((await sh('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', mp4])).out.trim());
      const frames = [];
      for (let k = 0; k < 6; k++) { const f = path.join(clipDir, `${c.id}_f${k}.jpg`); await sh('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-ss', String(Math.max(0.2, (dur * (k + 0.5)) / 6)), '-i', mp4, '-frames:v', '1', '-vf', 'scale=640:-2', '-q:v', '4', f]); frames.push(f); }
      // shots: the same picture uploaded twice (one AP video on three channels) must not appear twice (audit Dec 11)
      if (!c.quote) {
        const hs = [];
        for (const f of frames) hs.push(await dhash(f));
        // any frame against any frame: copies from different uploads start at slightly different moments (audit Dec 11)
        const dup = clips.find((x) => x.hash && hs.filter((h) => x.hash.some((y) => ham(h, y) <= 8)).length >= 2);
        if (dup) { stats.duplicateShots = (stats.duplicateShots || 0) + 1; job.log(`${c.id} is the same picture as ${dup.id} (${dup.videoId}); skipped`); for (const f of frames) fs.rmSync(f, { force: true }); fs.rmSync(mp4, { force: true }); continue; }
        c.hash = hs;
      }
      const sheet = path.join(clipDir, `${c.id}_sheet.jpg`);
      await sh('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...frames.flatMap((f) => ['-i', f]), '-filter_complex', 'xstack=inputs=6:layout=0_0|w0_0|w0+w1_0|0_h0|w0_h0|w0+w1_h0', '-q:v', '4', sheet]);
      let face = null;
      if (refs.length) {
        try {
          const fj = path.join(clipDir, `${c.id}_face.json`);
          await sh('python3', ['/lab/face/face.py', 'scan', mp4, fj, '2', refs.join(',')], { timeoutMs: 20 * 60_000 });
          const scan = readJson(fj); face = {};
          for (const p of refs) { const best = scan.frames.map((f) => Math.max(0, ...f.faces.filter((x) => x.area >= 0.006).map((x) => x.scores[p] || 0))); face[p] = best.length ? +(best.filter((x) => x >= 0.42).length / best.length).toFixed(2) : 0; }
          stats.faceChecked++;
        } catch (err) { job.warn(`face check failed ${c.id}: ${err.message.slice(0, 80)}`); }
      }
      // share of the clip where the picture does not move (a mugshot or document held on screen)
      let frozen = 0;
      try { const fz = await sh('ffmpeg', ['-hide_banner', '-nostats', '-i', mp4, '-map', '0:v', '-vf', 'freezedetect=n=0.003:d=2', '-f', 'null', '-']); frozen = +Math.min(1, [...fz.err.matchAll(/freeze_duration: ([\d.]+)/g)].reduce((a, m) => a + Number(m[1]), 0) / dur).toFixed(2); } catch {}
      const caps = readJson(path.join(CFG.mediaCache, `caps_${c.videoId}.json`))?.caps || [];
      const text = caps.filter((x) => x.t >= s - 1 && x.t <= e).map((x) => x.text).join(' ');
      clips.push({ ...c, file: `clips/${c.id}.mp4`, sheet: `clips/${c.id}_sheet.jpg`, frames: frames.map((f) => path.relative(job.dir, f)), seconds: +dur.toFixed(1), face, frozen, text });
      stats.cut++; perVideo[c.videoId] = (perVideo[c.videoId] || 0) + 1;
      job.progress(`cut ${clips.length}/${MAX_CUT}`);
    } catch (err) { if (err.stop) throw err; stats.cutFailed++; job.warn(`cut failed ${c.id}: ${err.message.slice(0, 120)}`); }
  }
  job.log(`cut ${stats.cut} clips | not cached ${stats.notCached} | download failed ${stats.downloadFailed}`);
  return { clips, funnel: stats };
}
