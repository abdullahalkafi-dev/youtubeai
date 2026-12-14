// Step 8 check: the finished file is measured (black, frozen, silent stretches, loudness, length) and Sol looks at frames
// taken at the moments with text on screen. It reports; problems are for the developer, never shown to the client.
import fs from 'node:fs';
import path from 'node:path';
import { askJson, sh, pool } from '../lib.mjs';
import { PLACE } from './place.mjs';

export const QA = { frames: 24, batch: 6, black: 1, freeze: 5, silence: 5 };

const SYSTEM = `You are the final quality checker of a documentary-style YouTube video (narrated, with real clips). For each frame
you get its time and what should be on screen. Report only real problems a viewer would notice: text overlapping other
text, text unreadable or cut off, a station banner colliding with our text, a black, broken or very blurry picture, a
picture that clearly contradicts the words. Answer with JSON only: {"issues":[{"k":"f1","problem":"..."}]}`;

const spans = (log, re) => [...log.matchAll(re)].map((m) => ({ at: +(+m[1]).toFixed(1), seconds: +(+m[2]).toFixed(1) }));

export async function qa(job, edit, meta) {
  const file = path.join(job.dir, meta.file);
  const nice = (args, timeoutMs = 30 * 60_000) => sh('nice', ['-n', '19', 'ffmpeg', '-hide_banner', '-nostats', ...args], { timeoutMs });
  job.progress('checking the finished video');
  const v = await nice(['-i', file, '-vf', `scale=320:-2,blackdetect=d=${QA.black}:pix_th=0.08,freezedetect=n=-55dB:d=${QA.freeze}`, '-an', '-f', 'null', '-']);
  const a = await nice(['-i', file, '-vn', '-af', `silencedetect=n=-45dB:d=${QA.silence},ebur128`, '-f', 'null', '-']);
  const black = spans(v.err, /black_start:([\d.]+).*?black_duration:([\d.]+)/g);
  const frozen = [...v.err.matchAll(/freeze_start: ([\d.]+)/g)].map((m) => ({ at: +(+m[1]).toFixed(1) }));
  const silent = [...a.err.matchAll(/silence_end: ([\d.]+) \| silence_duration: ([\d.]+)/g)].map((m) => ({ at: +(m[1] - m[2]).toFixed(1), seconds: +(+m[2]).toFixed(1) }));
  const lufs = Number([...a.err.matchAll(/I:\s+(-?[\d.]+) LUFS/g)].pop()?.[1] ?? NaN);

  // frames at moments with our text, plus clips with sound, spread over the video
  const marks = edit.text.filter((t) => t.kind !== 'credit' && t.kind !== 'caption' && t.start < meta.seconds).map((t) => ({ at: t.start + Math.min(1.2, (t.end - t.start) / 2), what: `${t.kind}: ${t.text}` }))
    .concat(edit.sound.filter((s) => s.at < meta.seconds).map((s) => ({ at: s.at + s.seconds / 2, what: 'a real clip speaking, with captions' })))
    .sort((x, y) => x.at - y.at);
  const step = Math.max(1, marks.length / QA.frames);
  const chosen = Array.from({ length: Math.min(QA.frames, marks.length) }, (_, i) => marks[Math.floor(i * step)]);
  const dir = job.sub('qa');
  for (const [i, m] of chosen.entries()) {
    m.k = `f${i + 1}`; m.file = path.join(dir, `${m.k}.jpg`);
    await nice(['-loglevel', 'error', '-y', '-ss', m.at.toFixed(2), '-i', file, '-frames:v', '1', '-vf', 'scale=960:-2', '-q:v', '4', m.file], 60_000);
  }
  const have = chosen.filter((m) => fs.existsSync(m.file));
  const batches = [];
  for (let i = 0; i < have.length; i += QA.batch) batches.push(have.slice(i, i + QA.batch));
  const res = await pool(batches, 2, async (b) => askJson(job.L, { stage: 'qa', system: SYSTEM, user: b.map((m) => `${m.k} at ${m.at.toFixed(1)}s: ${m.what}`).join('\n') + '\nThe images follow in the same order.', images: b.map((m) => ({ path: m.file })), effort: 'low', maxTokens: 6000 }));
  const picture = res.flatMap((r) => r?.issues || []).map((x) => ({ at: +(have.find((m) => m.k === x.k)?.at || 0).toFixed(1), problem: String(x.problem).slice(0, 160) }));

  const soundSeconds = edit.sound.reduce((n, s) => n + s.seconds, 0);
  const share = +(soundSeconds / (edit.total || 1)).toFixed(3);
  const issues = [];
  for (const b of black) issues.push(`black picture at ${b.at}s for ${b.seconds}s`);
  for (const f of frozen) issues.push(`frozen picture at ${f.at}s`);
  for (const q of silent) issues.push(`silence at ${q.at}s for ${q.seconds}s`);
  if (Number.isFinite(lufs) && Math.abs(lufs + 14) > 1.5) issues.push(`loudness ${lufs} LUFS (target -14)`);
  if (share < PLACE.minShare) issues.push(`clips with sound ${Math.round(share * 100)}% (target ${PLACE.share * 100}%)`);
  if (edit.gaps.length) issues.push(`${edit.gaps.length} moments without footage`);
  const reused = edit.shots.filter((s) => s.reused).length;
  if (reused > edit.shots.length * 0.25) issues.push(`${reused} of ${edit.shots.length} shots repeat within a minute: too little footage`);
  for (const p of picture) issues.push(`at ${p.at}s: ${p.problem}`);
  for (const i of issues) job.log('qa:', i);
  return { pass: !issues.length, issues, lufs, soundShare: share, framesChecked: have.length, funnel: { issues: issues.length, soundShare: share } };
}
