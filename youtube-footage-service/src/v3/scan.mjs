// Step 2b SCAN (broll and visuals asks, doc 17 types B and V): no transcripts at all. Shots of a person or a place are found
// by LOOKING at the video: one frame every 2 s, 16 numbered frames per sheet, GLM marks the frames that are clean shots of
// what he wants; when we hold reference photos of the person, the on-device face check confirms it is really them.
// Consecutive good frames become shots of 4-10 s, cut later by the cut step.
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
  const maxVideos = Number(process.env.SCAN_MAX || 12);
  const scanSec = Number(process.env.SCAN_SECONDS || 900); // look at the first 15 min of each video at most
  const people = (research.case?.people || []).filter((p) => p.is_main);
  const who = people.map((p) => p.name).join(' / ');
  const refs = type === 'broll' ? refKeys(research.case?.people) : [];
  if (type === 'broll' && !refs.length) job.warn(`no reference photos for ${who || 'this person'}: shots rest on the frames and the video title only`);
  // shorter videos first among the best: a 3-minute "arrives at court" clip beats a 2-hour stream
  const list = [...research.readList].sort((a, b) => (b.rank ?? b.score) - (a.rank ?? a.score) || (a.sec || 9e9) - (b.sec || 9e9)).filter((v) => !v.sec || v.sec <= 3 * 3600).slice(0, maxVideos);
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
    let src;
    try { src = await ensureVideo(job, v.videoId); } catch (e) { if (e.stop) throw e; stats.downloadFailed++; job.warn(`download failed ${v.videoId}: ${e.message.slice(0, 120)}`); return; }
    if (!src) { stats.notCached++; return; }
    stats.downloaded++;
    const dir = mkdir(path.join(job.dir, 'scan', v.videoId));
    if (!fs.readdirSync(dir).some((f) => f.startsWith('sheet_'))) {
      await sh('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-t', String(scanSec), '-i', src, '-vf',
        `fps=1/${STEP},scale=320:180:force_original_aspect_ratio=decrease,pad=320:180:(ow-iw)/2:(oh-ih)/2,drawtext=fontfile=${FONT}:text='%{eif\\:n+1\\:d}':x=6:y=6:fontsize=24:fontcolor=yellow:box=1:boxcolor=black@0.7,tile=4x4`,
        '-q:v', '5', path.join(dir, 'sheet_%03d.jpg')], { timeoutMs: 20 * 60_000 });
    }
    const sheets = fs.readdirSync(dir).filter((f) => /^sheet_\d+\.jpg$/.test(f)).sort();
    // face check at the same rate as the sheets: frame k (1-based) is at (k-1)*STEP seconds
    let faceAt = null;
    if (refs.length) {
      const fj = path.join(dir, 'face.json');
      try {
        if (!fs.existsSync(fj)) {
          const part = path.join(dir, 'part.mp4');
          await sh('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-t', String(scanSec), '-i', src, '-c', 'copy', part]);
          await sh('python3', ['/lab/face/face.py', 'scan', part, fj, String(1 / STEP), refs.join(',')], { timeoutMs: 30 * 60_000 });
          fs.rmSync(part, { force: true });
        }
        faceAt = readJson(fj).frames.map((f) => Math.max(0, ...f.faces.filter((x) => x.area >= 0.004).flatMap((x) => refs.map((p) => x.scores[p] || 0))));
      } catch (e) { job.warn(`face scan failed ${v.videoId}: ${e.message.slice(0, 80)}`); }
    }
    const good = new Set(), heavy = new Set();
    for (const [i, s] of sheets.entries()) {
      stats.sheets++;
      try {
        const o = await askJson(L, { stage: 'scan', effort: 'low', maxTokens: 1500, system, images: [{ data: fs.readFileSync(path.join(dir, s)) }],
          user: `HIS REQUEST: ${ask}\nVIDEO: "${v.title}" | ${v.channel} | ${v.length} | ${v.age}\nSHEET ${i + 1} of ${sheets.length}: frames ${i * GRID + 1}-${(i + 1) * GRID}` });
        for (const k of o.good || []) if (Number.isInteger(k) && k > i * GRID && k <= (i + 1) * GRID) good.add(k);
        for (const k of o.text_heavy || []) heavy.add(k);
      } catch (e) { if (e.stop) throw e; job.warn(`scan failed ${v.videoId} sheet ${i + 1}: ${e.message.slice(0, 80)}`); }
    }
    for (const k of heavy) good.delete(k);
    stats.goodFrames += good.size;
    // runs of consecutive good frames -> shots of 4-10 s (a single good frame is too short to use)
    const ks = [...good].sort((a, b) => a - b); const runs = [];
    for (const k of ks) { const r = runs[runs.length - 1]; if (r && k === r[1] + 1) r[1] = k; else runs.push([k, k]); }
    const shots = [];
    for (const [a, b] of runs) {
      if (b - a + 1 < 2) continue;
      // one piece per run, two only for long runs (four 10 s pieces of one interview looked like one shot repeating, audit Dec 11)
      const n = b - a + 1; const starts = n > 12 ? [a + Math.floor(n / 6), a + Math.floor(n * 4 / 6)] : [a + Math.max(0, Math.floor((n - 5) / 2))];
      for (const s of starts) {
        if (shots.length >= 8) break;
        const e = Math.min(b, s + 4); if (e - s + 1 < 2) continue;
        const frames = Array.from({ length: e - s + 1 }, (_, j) => s + j);
        const face = faceAt ? Math.max(...frames.map((k) => faceAt[k - 1] || 0)) : null;
        if (face != null && face >= 0.42) stats.faceConfirmed++;
        shots.push({ start: (s - 1) * STEP, end: e * STEP, frames: frames.length, faceScore: face });
      }
    }
    for (const s of shots) allShots.push({ ...s, videoId: v.videoId, title: v.title, channel: v.channel, verified: !!v.verified, age: v.age, ageDays: v.ageDays ?? null, lane: v.lane, videoScore: v.score });
    stats.shots += shots.length;
    job.progress(`scanned ${++vdone}/${list.length} videos, ${allShots.length} shots`);
  });
  // rank: face-confirmed first (broll), longer runs, better videos; variety: at most 6 shots per video
  const conf = (s) => (s.faceScore == null ? 0 : s.faceScore >= 0.42 ? 2 : s.faceScore >= 0.3 ? 1 : -1);
  allShots.sort((a, b) => conf(b) - conf(a) || (b.videoScore || 0) - (a.videoScore || 0) || b.frames - a.frames || a.start - b.start);
  const maxCut = Number(process.env.CUT_MAX || 24); const per = {}; const picked = [];
  for (const s of allShots) { if ((per[s.videoId] || 0) >= 6 || picked.length >= maxCut * 2) continue; per[s.videoId] = (per[s.videoId] || 0) + 1; picked.push(s); }
  const out = picked.map((s, i) => ({ id: `s${String(i + 1).padStart(2, '0')}`, reserve: i >= maxCut, speaker: '', speaker_is: type === 'broll' ? 'main' : 'scene', quote: '', what: '', match: 0, standalone: 0, value: conf(s) * 3 + (s.videoScore || 0) + s.frames, ...s }));
  job.log(`shots ${allShots.length} from ${stats.downloaded} videos | face-confirmed frames-runs ${stats.faceConfirmed} | sheets ${stats.sheets}`);
  return { picked: out, funnel: stats };
}
