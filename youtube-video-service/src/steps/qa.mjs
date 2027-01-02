// Step 10: the finished file is measured and LISTENED to: black, frozen or silent stretches, loudness, length, every word of the
// script really spoken, clips complete, and picture and sound in time. Problems go to the report for the developer.
import fs from 'node:fs';
import path from 'node:path';
import { sh, transcribe } from '../lib.mjs';
import { wordError } from './voice.mjs';

export const QA = { black: 0.5, freeze: 7, silence: 2.2, wer: 0.12, sync: 0.8 }; // sync: the words are heard by Whisper, which starts a word up to half a second early after a pause

/** Typical distance (seconds) between when words should be heard and when they are heard. */
export function syncOffset(items, heard) {
  const n = (w) => w.toLowerCase().replace(/[^a-z0-9]/g, ''); const d = [];
  for (const it of items.filter((i) => i.t === 'say' && i.words.length >= 4)) {
    const [a, b, c] = it.words.map((w) => n(w.w));
    const k = heard.findIndex((h, i) => Math.abs(h.s - it.words[0].s) < 4 && n(h.w) === a && n(heard[i + 1]?.w || '') === b && n(heard[i + 2]?.w || '') === c);
    if (k >= 0) d.push(heard[k].s - it.words[0].s);
  }
  d.sort((x, y) => x - y);
  return { checked: d.length, median: d.length ? +d[d.length >> 1].toFixed(2) : null, worst: d.length ? +Math.max(...d.map(Math.abs)).toFixed(2) : null };
}

export async function qa(job, edit0, voice, meta) {
  const edit = meta.edit || edit0; const file = path.join(job.dir, meta.file);
  const nice = (args) => sh('nice', ['-n', '19', 'ffmpeg', '-hide_banner', '-nostats', ...args], { timeoutMs: 60 * 60_000 });
  job.progress('watching and listening to the finished video');
  const [v, a, probe, heard] = await Promise.all([
    nice(['-i', file, '-vf', `scale=320:-2,blackdetect=d=${QA.black}:pix_th=0.06,freezedetect=n=-60dB:d=${QA.freeze}`, '-an', '-f', 'null', '-']),
    nice(['-i', file, '-vn', '-af', `silencedetect=n=-42dB:d=${QA.silence},ebur128=peak=true`, '-f', 'null', '-']),
    sh('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,duration,width,height', '-of', 'json', file]),
    transcribe(job.L, file, { stage: 'qa-listen' }),
  ]);
  const issues = [];
  for (const m of v.err.matchAll(/black_start:([\d.]+).*?black_duration:([\d.]+)/g)) issues.push(`black picture at ${(+m[1]).toFixed(1)} s for ${(+m[2]).toFixed(1)} s`);
  for (const m of v.err.matchAll(/freeze_start: ([\d.]+)/g)) { const s = edit.shots.find((x) => x.start <= +m[1] + 0.1 && x.end > +m[1] + 0.1); if (!s?.sound) issues.push(`frozen picture at ${(+m[1]).toFixed(1)} s`); }
  for (const m of a.err.matchAll(/silence_end: ([\d.]+) \| silence_duration: ([\d.]+)/g)) if (+m[1] < meta.seconds - 1) issues.push(`silence before ${(+m[1]).toFixed(1)} s for ${(+m[2]).toFixed(1)} s`);
  const lufs = Number([...a.err.matchAll(/I:\s+(-?[\d.]+) LUFS/g)].pop()?.[1] ?? NaN);
  if (Math.abs(lufs + 14) > 1.5) issues.push(`loudness ${lufs} LUFS (target -14)`);
  const st = JSON.parse(probe.out || '{}').streams || []; const dv = +st.find((s) => s.codec_type === 'video')?.duration, da = +st.find((s) => s.codec_type === 'audio')?.duration;
  if (Math.abs(dv - da) > 0.3 || Math.abs(dv - edit.total) > 0.3) issues.push(`length: picture ${dv} s, sound ${da} s, planned ${edit.total} s`);
  // every second of sound is really there: a hole in the packets is not silence and no length check sees it
  const raw = path.join(job.dir, 'qa-sound.raw');
  await nice(['-loglevel', 'error', '-y', '-i', file, '-vn', '-ac', '1', '-ar', '8000', '-f', 's16le', raw]);
  const heardSeconds = fs.existsSync(raw) ? fs.statSync(raw).size / 16000 : 0; fs.rmSync(raw, { force: true });
  if (edit.total - heardSeconds > 0.5) issues.push(`sound is missing: ${heardSeconds.toFixed(1)} s of ${edit.total.toFixed(1)} s`);
  const items = voice.timeline.items; const says = items.filter((i) => i.t === 'say');
  const inClip = (w) => edit.sound.some((s) => w.s >= s.at - 0.1 && w.s <= s.at + s.seconds);
  const wer = wordError(says.map((s) => s.text).join(' '), heard.words.filter((w) => !inClip(w)).map((w) => w.w).join(' '));
  if (wer > QA.wer) issues.push(`${Math.round(wer * 100)}% of the narration's words were not heard`);
  const sync = syncOffset(items, heard.words);
  if (sync.median != null && Math.abs(sync.median) > QA.sync) issues.push(`sound is ${sync.median} s off`);
  for (const s of edit.sound) if (!heard.words.some((w) => w.s >= s.at && w.s <= s.at + s.seconds)) issues.push(`no speech heard in the clip at ${s.at.toFixed(0)} s`);
  for (const f of meta.fixes.filter((x) => !x.fixed)) issues.push(`at ${f.at.toFixed(1)} s: ${f.problem} (left as it is)`);
  if (voice.stand_in) issues.push('made with the test voice, not for the client');
  const uses = {}; for (const s of edit.shots) uses[`${s.file}#${s.in}`] = (uses[`${s.file}#${s.in}`] || 0) + 1;
  const share = +(edit.sound.reduce((n, s) => n + s.seconds, 0) / edit.total).toFixed(3);
  for (const i of issues) job.log('qa:', i);
  job.log(`qa: ${lufs} LUFS, ${Math.round(share * 100)}% clips with sound, narration words missing ${Math.round(wer * 100)}%, sync ${JSON.stringify(sync)}, ${issues.length} notes`);
  return { pass: !issues.length, issues, lufs, soundShare: share, wer, sync, funnel: { issues: issues.length, soundShare: share } };
}
