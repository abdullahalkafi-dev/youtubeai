// Step 2b SCAN (broll and visuals asks, doc 17 types B and V): no transcripts at all. Shots of a person or a place are found
// by LOOKING at the video: one frame every 2 s, 16 numbered frames per sheet, GLM marks the frames that are clean shots of
// what he wants; when we hold reference photos of the person, the on-device face check confirms it is really them.
// Consecutive good frames become shots of 4-10 s, cut later by the cut step.
// Dec 12: a video longer than the scan budget is sampled in three windows (start, 40%, 75%) instead of only its first 15 minutes;
// a video over 2 hours downloads only its first 15 minutes (a seek into the middle of a stream stalls); sheets are read 4 at a time.
import fs from 'node:fs';
import path from 'node:path';
import { askJson, pool, sh, mkdir, readJson, norm, CFG } from './lib.mjs';
import { ensureVideo, refKeys } from './cut.mjs';

const STEP = 2; // seconds between frames
const GRID = 16; // frames per sheet (4x4)
const FONT = '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf';

export async function scan(job, research) {
  const { L, ask } = job;
  const type = research.type;
  const maxVideos = Number(process.env.SCAN_MAX || 16);
  const scanSec = Number(process.env.SCAN_SECONDS || 900); // look at 15 min of each video at most
  const WIN = 300; const HEAD_ONLY_OVER = 2 * 3600;
  const people = (research.case?.people || []).filter((p) => p.is_main);
  const who = people.map((p) => p.name).join(' / ');
  const refs = type === 'broll' ? refKeys(research.case?.people) : [];
  if (type === 'broll' && !refs.length) job.warn(`no reference photos for ${who || 'this person'}: shots rest on the frames and the video title only`);
  // shorter videos first among the best: a 3-minute "arrives at court" clip beats a 2-hour stream
  const list = [...research.readList].sort((a, b) => (b.rank ?? b.score) - (a.rank ?? a.score) || (a.sec || 9e9) - (b.sec || 9e9)).slice(0, maxVideos);
  const stats = { videos: list.length, downloaded: 0, downloadFailed: 0, notCached: 0, sheets: 0, goodFrames: 0, faceConfirmed: 0, shots: 0 };
  const wantLine = type === 'broll'
    ? `clean shots where ${who} is on camera: arriving, leaving, walking, in court, on stage, in public. A person in the frame should plausibly be ${who} given the video title, captions and setting`
    : `clean shots that SHOW: ${research.parse?.footage_wanted || research.subject}`;
  const system = `You look at a sheet of ${GRID} video frames for a commentary host who plays silent background footage behind him. Frames are numbered in yellow (top-left), ${STEP} seconds apart, in time order.
He wants ${wantLine}.
A frame is GOOD only if it is real camera footage of that. NOT good: a news anchor, host or YouTuber talking to the camera in a studio or room, a still photo or slideshow, a graphic or title card, mostly text, split screen, reaction box, black or blurry frame, an unrelated person or place.
Return JSON {"good":[frame numbers],"text_heavy":[frame numbers with big text or graphics over the picture],"note":"<=20 words on what the sheet shows"}`;

  let vdone = 0; const allShots = [];
  await pool(list, 2, async (v) => {
    const headOnly = !!v.sec && v.sec > HEAD_ONLY_OVER;
    let src;
    try { src = await ensureVideo(job, v.videoId, headOnly ? { headSec: scanSec, totalSec: v.sec } : {}); } catch (e) { if (e.stop) throw e; stats.downloadFailed++; job.warn(`download failed ${v.videoId}: ${e.message.slice(0, 120)}`); return; }
    if (!src) { stats.notCached++; return; }
    stats.downloaded++;
    const dir = mkdir(path.join(job.dir, 'scan', v.videoId));
    // the windows to look at: the whole video when it fits, else three spread over it (a head-only file has just its start)
    let total = 0;
    try { total = Number((await sh('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', src])).out.trim()) || 0; } catch {}
    total = total || v.sec || scanSec;
    let wins;
    if (total <= scanSec + 30) wins = [{ k: 0, start: 0, len: Math.min(total, scanSec) }];
    else if (headOnly) wins = [{ k: 0, start: 0, len: scanSec }];
    else wins = [0, 0.4, 0.75].map((p, k) => ({ k, start: Math.max(0, Math.min(Math.floor(total * p), total - WIN - 5)), len: WIN }));
    const good = new Map(); // window k -> Set of frame numbers
    const heavy = new Map(); const faceAt = new Map();
    for (const w of wins) {
      const pre = `w${w.k}_`;
      if (!fs.readdirSync(dir).some((f) => f.startsWith(pre + 'sheet_'))) {
        await sh('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-ss', String(w.start), '-t', String(w.len), '-i', src, '-vf',
          `fps=1/${STEP},scale=320:180:force_original_aspect_ratio=decrease,pad=320:180:(ow-iw)/2:(oh-ih)/2,drawtext=fontfile=${FONT}:text='%{eif\\:n+1\\:d}':x=6:y=6:fontsize=24:fontcolor=yellow:box=1:boxcolor=black@0.7,tile=4x4`,
          '-q:v', '5', path.join(dir, pre + 'sheet_%03d.jpg')], { timeoutMs: 20 * 60_000 });
      }
      // face check at the same rate as the sheets: frame k (1-based) is at (k-1)*STEP seconds into the window
      if (refs.length) {
        const fj = path.join(dir, pre + 'face.json');
        try {
          if (!fs.existsSync(fj)) {
            const part = path.join(dir, pre + 'part.mp4');
            await sh('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-ss', String(w.start), '-t', String(w.len), '-i', src, '-c', 'copy', part]);
            await sh('python3', ['/lab/face/face.py', 'scan', part, fj, String(1 / STEP), refs.join(',')], { timeoutMs: 30 * 60_000 });
            fs.rmSync(part, { force: true });
          }
          faceAt.set(w.k, readJson(fj).frames.map((f) => Math.max(0, ...f.faces.filter((x) => x.area >= 0.004).flatMap((x) => refs.map((p) => x.scores[p] || 0)))));
        } catch (e) { job.warn(`face scan failed ${v.videoId}: ${e.message.slice(0, 80)}`); }
      }
      const sheets = fs.readdirSync(dir).filter((f) => f.startsWith(pre) && /sheet_\d+\.jpg$/.test(f)).sort();
      const g = new Set(), h = new Set();
      await pool(sheets, 4, async (sheet, i) => {
        stats.sheets++;
        try {
          const o = await askJson(L, { stage: 'scan', effort: 'low', maxTokens: 1500, system, images: [{ data: fs.readFileSync(path.join(dir, sheet)) }],
            user: `HIS REQUEST: ${ask}\nVIDEO: "${v.title}" | ${v.channel} | ${v.length} | ${v.age}\nSHEET ${i + 1} of ${sheets.length}: frames ${i * GRID + 1}-${(i + 1) * GRID}${w.start ? ` (the part from ${Math.round(w.start / 60)} min in)` : ''}` });
          for (const k of o.good || []) if (Number.isInteger(k) && k > i * GRID && k <= (i + 1) * GRID) g.add(k);
          for (const k of o.text_heavy || []) h.add(k);
        } catch (e) { if (e.stop) throw e; job.warn(`scan failed ${v.videoId} sheet ${i + 1}: ${e.message.slice(0, 80)}`); }
      });
      good.set(w.k, g); heavy.set(w.k, h);
    }
    const shots = [];
    for (const w of wins) {
      const g = good.get(w.k) || new Set(); for (const k of heavy.get(w.k) || []) g.delete(k);
      stats.goodFrames += g.size;
      // runs of consecutive good frames -> shots of 4-10 s (a single good frame is too short to use)
      const ks = [...g].sort((x, y) => x - y); const runs = [];
      for (const k of ks) { const r = runs[runs.length - 1]; if (r && k === r[1] + 1) r[1] = k; else runs.push([k, k]); }
      for (const [a, b] of runs) {
        if (b - a + 1 < 2) continue;
        // one piece per run, two only for long runs (four 10 s pieces of one interview looked like one shot repeating, audit Dec 11)
        const n = b - a + 1; const starts = n > 12 ? [a + Math.floor(n / 6), a + Math.floor(n * 4 / 6)] : [a + Math.max(0, Math.floor((n - 5) / 2))];
        for (const st of starts) {
          if (shots.length >= 10) break;
          const e = Math.min(b, st + 4); if (e - st + 1 < 2) continue;
          const frames = Array.from({ length: e - st + 1 }, (_, j) => st + j);
          const fa = faceAt.get(w.k);
          const face = fa ? Math.max(...frames.map((k) => fa[k - 1] || 0)) : null;
          if (face != null && face >= 0.42) stats.faceConfirmed++;
          shots.push({ start: w.start + (st - 1) * STEP, end: w.start + e * STEP, frames: frames.length, faceScore: face, ...(headOnly ? { head: scanSec } : {}) });
        }
      }
    }
    for (const sh1 of shots) allShots.push({ ...sh1, videoId: v.videoId, title: v.title, channel: v.channel, verified: !!v.verified, age: v.age, ageDays: v.ageDays ?? null, lane: v.lane, videoScore: v.score });
    stats.shots += shots.length;
    stats.windows = (stats.windows || 0) + wins.length;
    job.progress(`scanned ${++vdone}/${list.length} videos, ${allShots.length} shots`);
  });
  // rank: face-confirmed first (broll), longer runs, better videos; variety: at most 6 shots per video
  const conf = (s) => (s.faceScore == null ? 0 : s.faceScore >= 0.42 ? 2 : s.faceScore >= 0.3 ? 1 : -1);
  allShots.sort((a, b) => conf(b) - conf(a) || (b.videoScore || 0) - (a.videoScore || 0) || b.frames - a.frames || a.start - b.start);
  const maxCut = Number(process.env.CUT_MAX || 32); const per = {}; const picked = [];
  for (const s of allShots) { if ((per[s.videoId] || 0) >= 6 || picked.length >= maxCut * 2) continue; per[s.videoId] = (per[s.videoId] || 0) + 1; picked.push(s); }
  const out = picked.map((s, i) => ({ id: `s${String(i + 1).padStart(2, '0')}`, reserve: i >= maxCut, speaker: '', speaker_is: type === 'broll' ? 'main' : 'scene', quote: '', what: '', match: 0, standalone: 0, value: conf(s) * 3 + (s.videoScore || 0) + s.frames, ...s }));
  job.log(`shots ${allShots.length} from ${stats.downloaded} videos | face-confirmed frames-runs ${stats.faceConfirmed} | sheets ${stats.sheets}`);
  return { picked: out, funnel: stats };
}
