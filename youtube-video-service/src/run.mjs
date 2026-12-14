// Run one video job from the command line (inside the container):
//   node src/run.mjs <jobId> --file /vs/work/script.md        start from a script file
//   node src/run.mjs <jobId> --script-id <mongoId>            start from a Script-library entry (read-only)
//   node src/run.mjs <jobId> [--until plan] [--redo voice]    resume; --redo deletes that step and later ones
//     --footage "n1=fj-a,fj-b;n2=fj-c"   use finished Find Clips jobs for those needs (no new search for them)
//     --section 1                         render only that section (rough cut)
//     --no-retry                          skip the second search round
// Env: OPENAI_API_KEY (Sol), MONGO_URI (only for --script-id), CAP_USD (default 7), VOICE_PROVIDER (piper | elevenlabs),
//      PLAN_REUSE=1 (re-check the last saved plan answer without a paid call),
//      CAPTIONS=all (also caption the narrator), MUSIC_FILE (default /vs/work/music/bed.mp3, used when present).
import fs from 'node:fs';
import { Job, STEPS } from './job.mjs';
import { CapError, sha1 } from './lib.mjs';
import { parseScript } from './steps/script.mjs';
import { makePlan } from './steps/plan.mjs';
import { makeVoice } from './steps/voice.mjs';
import { buildEdit } from './steps/edit.mjs';
import { getFootage } from './steps/footage.mjs';
import { cleanClips } from './steps/clean.mjs';
import { placeClips } from './steps/place.mjs';
import { qa } from './steps/qa.mjs';
import { render } from './steps/render.mjs';

const args = process.argv.slice(2);
const id = args[0];
const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
if (!id || id.startsWith('--')) { console.error('usage: node src/run.mjs <jobId> [--file f | --script-id id] [--until step] [--redo step] [--footage map] [--section n]'); process.exit(2); }

async function fromLibrary(scriptId) {
  const { MongoClient, ObjectId } = await import('mongodb');
  const c = new MongoClient(process.env.MONGO_URI, { serverSelectionTimeoutMS: 10_000 });
  try {
    await c.connect();
    const s = await c.db(process.env.MONGO_DB || 'youtube_ai').collection('scripts').findOne({ _id: new ObjectId(scriptId) }, { projection: { title: 1, content: 1 } });
    if (!s) throw new Error('script not found: ' + scriptId);
    return s;
  } finally { await c.close(); }
}

let script = null, title = null;
if (opt('--file')) script = fs.readFileSync(opt('--file'), 'utf8');
if (opt('--script-id') && !fs.existsSync(`/vs/runs/${id}/script.txt`)) { const s = await fromLibrary(opt('--script-id')); script = s.content; title = s.title; }
const job = new Job(id, { script, title, scriptId: opt('--script-id') });
if (opt('--redo')) job.redo(opt('--redo'));
const until = opt('--until');
const stopAfter = (name) => until && STEPS.indexOf(name) >= STEPS.indexOf(until);

/** "n1=fj-a,fj-b;n2=fj-c" -> { n1: ["fj-a","fj-b"], n2: ["fj-c"] }: use finished Find Clips jobs, no new search. */
function footageGiven(spec) {
  return Object.fromEntries(String(spec || '').split(';').filter(Boolean).map((part) => { const [need, list] = part.split('='); return [need.trim(), list.split(',').map((v) => v.trim()).filter(Boolean)]; }));
}

try {
  const parsed = await job.step('script', async () => {
    const p = parseScript(job.script, { title: job.request.title || '' });
    for (const w of p.warnings) job.warn(w);
    if (p.kind !== 'narration') throw new Error('this is a bullet sheet for live freestyle, not a narration script');
    if (!p.stats.units) throw new Error('no spoken lines found');
    job.log(`"${p.title}": ${p.stats.sections} sections, ${p.stats.units} voice units, ${p.stats.chars} characters, ~${Math.round(p.stats.estSeconds / 60)} min`);
    return { ...p, funnel: p.stats };
  });
  let plan, voice, edit;
  if (!stopAfter('script')) plan = await job.step('plan', () => makePlan(job, parsed));
  if (!stopAfter('plan')) voice = await job.step('voice', () => makeVoice(job, parsed));
  // footage: the plan's searches (or finished jobs given with --footage), then the extra searches placement asks for
  const given = footageGiven(opt('--footage'));
  let footage, clean;
  if (!stopAfter('voice')) footage = await job.step('footage', () => getFootage(job, plan.needs, plan.story, given));
  if (!stopAfter('footage')) clean = await job.step('clean', () => cleanClips(job, footage.pools));
  if (!stopAfter('clean')) {
    edit = await job.step('edit', async () => {
      let { pools } = footage; let { verdicts } = clean;
      let place = await placeClips(job, parsed, plan, voice, pools, verdicts);
      if (place.missing.length && !opt('--no-retry')) {
        const extra = place.missing.map((m, i) => ({ id: `x-${sha1(m.ask).slice(0, 8)}`, type: m.type, ask: m.ask }));
        const more = await getFootage(job, extra, plan.story);
        const checked = await cleanClips(job, more.pools);
        pools = { ...pools, ...more.pools }; verdicts = { ...verdicts, ...checked.verdicts };
        place = await placeClips(job, parsed, plan, voice, pools, verdicts);
      }
      const e = buildEdit(parsed, plan, voice, pools, { place, verdicts, captions: process.env.CAPTIONS || 'clips' });
      if (e.gaps.length) job.warn(`${e.gaps.length} moments without footage`);
      return { ...e, place, funnel: { shots: e.shots.length, reused: e.shots.filter((x) => x.reused).length, soundClips: e.sound.length, soundShare: place.share, seconds: Math.round(e.total) } };
    });
  }
  if (edit && !stopAfter('edit')) {
    const n = opt('--section');
    let meta, name = 'final';
    if (n) {
      const at = edit.sections.findIndex((x) => x.n === Number(n));
      if (at < 0) throw new Error('no section ' + n);
      name = `rough-s${n}`;
      meta = await render(job, edit, voice, { from: edit.sections[at].at, to: edit.sections[at + 1]?.at ?? edit.total, name });
    } else {
      meta = await job.step('render', () => render(job, edit, voice, { name }));
      if (!stopAfter('render')) await job.step('qa', () => qa(job, edit, meta));
    }
  }
  job.finish();
  job.log('finished | cost', JSON.stringify(job.L.summary()));
} catch (e) {
  job.status.stopped = e instanceof CapError ? 'cap' : 'error';
  job.log('STOPPED:', e.message);
  job.finish({ error: e.message });
  process.exitCode = 1;
}
