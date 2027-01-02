// A second look at the frames of the shots a video wants to use. Labels are made from small frames and let some through:
// another person talking to camera, blur, burnt-in subtitles. Each shot is looked at once: the verdict is kept in the
// library (looked.json: id -> '' or why not), so later videos pay only for new footage.
import path from 'node:path';
import { readJson, writeJson, mkdir, sha1, pool, CapError } from '../lib.mjs';
import { makeSheets } from '../pieces.mjs';
import { ask } from './cover.mjs';

export const EYE_SYSTEM = `You check shots from a footage library, three frames per shot with its yellow number. They play silently under a narrator, a Black
American man who is heard and never seen. Report only shots that cannot be used:
"talker": ONLY an interview or presenter shot: one person facing the viewer (or an interviewer right beside the camera) and talking to them,
  usually framed from the chest up. NOT a talker: people talking with each other, a judge, lawyer, witness or defendant in court, a rapper or singer
  performing (also with a microphone), someone on a phone, a crowd, anybody not addressing the viewer
"blurry": so blurred, dark or tightly cropped that a viewer cannot tell what it shows
"subtitles": lines of what somebody says written across the picture (a station logo, a name bar or a news headline banner is fine)
"unusable": a title card, a text graphic, a photo inside a frame or border, a cartoon or an AI-made picture
When in doubt, leave the shot in.
Answer with JSON only: {"bad":[{"n":"1","why":"talker"}]}`;

const WHY = new Set(['talker', 'blurry', 'subtitles', 'unusable']);

/**
 * id -> '' (fine) or why not, for the shots of one sheet. A named person talking is the person being spoken about, so that
 * is fine; subtitles run through a whole video, so every shot of that source gets the same verdict.
 */
export function judged(batch, answer, all = batch) {
  const out = Object.fromEntries(batch.map((a) => [a.id, '']));
  for (const b of answer?.bad || []) {
    const a = batch[Number(b?.n) - 1]; const why = String(b?.why || '');
    if (!a || !WHY.has(why) || (why === 'talker' && a.people?.length)) continue;
    out[a.id] = why;
    if (why === 'subtitles' && a.source_url) for (const x of all) if (x.source_url === a.source_url) out[x.id] = why;
  }
  return out;
}

/** The verdicts of the library, extended by a look at every shot of `shots` that has none yet. */
export async function lookAtShots(job, pack, shots, all = shots) {
  const file = path.join(pack, 'looked.json'); const looked = readJson(file, {});
  const todo = [...new Map(shots.filter((a) => looked[a.id] === undefined).map((a) => [a.id, a])).values()].sort((a, b) => String(a.id).localeCompare(String(b.id)));
  const batches = []; for (let i = 0; i < todo.length; i += 20) batches.push(todo.slice(i, i + 20));
  const waiting = [];
  // the pictures are made one sheet after another, the questions about them go out together
  const made = [];
  for (const batch of batches) {
    const key = sha1(batch.map((a) => a.id).join()).slice(0, 10); const dir = mkdir(path.join(job.dir, 'eye', key));
    const sheets = await makeSheets(dir, batch.map((a, i) => ({ id: `e-${i + 1}`, file: path.relative(dir, a.file), seconds: a.seconds, source_title: '', hints: {} })), path.join(dir, 'q'));
    made.push({ batch, key, sheet: sheets[0] });
  }
  const res = await pool(made, 3, async ({ batch, key, sheet }) => {
    if (!sheet) throw new Error('no picture of the shots could be made');
    const answer = await ask(job, waiting, `eye-${key}`, { stage: 'eye', effort: 'low', maxTokens: 8000, system: EYE_SYSTEM, user: `Shots 1 to ${batch.length}.`, images: [{ path: sheet.jpg }] });
    if (!answer) return null;
    // only a shot that is on the sheet has been looked at; one without a picture stays unjudged
    const verdict = judged(batch, answer, all);
    batch.forEach((a, i) => { if (!sheet.ids.includes(`e-${i + 1}`)) delete verdict[a.id]; });
    return verdict;
  });
  const cap = res.find((r) => /cost cap/.test(r?.error || '')); if (cap) throw new CapError(cap.error);
  const failed = res.find((r) => r?.error); if (failed) job.warn(`some shots were not looked at (${failed.error.slice(0, 160)})`);
  // a verdict once given against a shot stays, whatever a later sheet of the same source says
  for (const r of res) if (r && !r.error) for (const [id, why] of Object.entries(r)) looked[id] = why || looked[id] || '';
  // what was answered is kept, also when some questions still wait
  if (res.some((r) => r && !r.error)) { mkdir(pack); writeJson(file, looked); }
  if (waiting.length) throw new Error(`${waiting.length} questions wait for an answer in ${job.sub('asks')}`);
  if (todo.length) job.log(`looked at ${todo.length} shots, ${todo.filter((a) => looked[a.id]).length} left out`);
  return looked;
}
