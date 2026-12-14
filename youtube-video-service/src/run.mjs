// Run one video job from the command line (inside the container):
//   node src/run.mjs <jobId> --file /vs/work/script.md        start from a script file
//   node src/run.mjs <jobId> --script-id <mongoId>            start from a Script-library entry (read-only)
//   node src/run.mjs <jobId> [--until plan] [--redo voice]    resume; --redo deletes that step and later ones
// Env: OPENAI_API_KEY (Sol), MONGO_URI (only for --script-id), CAP_USD (default 7), VOICE_PROVIDER (piper | elevenlabs).
import fs from 'node:fs';
import { Job, STEPS } from './job.mjs';
import { CapError } from './lib.mjs';
import { parseScript } from './steps/script.mjs';
import { makePlan } from './steps/plan.mjs';
import { makeVoice } from './steps/voice.mjs';

const args = process.argv.slice(2);
const id = args[0];
const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
if (!id || id.startsWith('--')) { console.error('usage: node src/run.mjs <jobId> [--file f | --script-id id] [--until step] [--redo step]'); process.exit(2); }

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
if (opt('--script-id')) { const s = await fromLibrary(opt('--script-id')); script = s.content; title = s.title; }
const job = new Job(id, { script, title, scriptId: opt('--script-id') });
if (opt('--redo')) job.redo(opt('--redo'));
const until = opt('--until');
const stopAfter = (name) => until && STEPS.indexOf(name) >= STEPS.indexOf(until);

try {
  const parsed = await job.step('script', async () => {
    const p = parseScript(job.script, { title: job.request.title || '' });
    for (const w of p.warnings) job.warn(w);
    if (p.kind !== 'narration') throw new Error('this is a bullet sheet for live freestyle, not a narration script');
    if (!p.stats.units) throw new Error('no spoken lines found');
    job.log(`"${p.title}": ${p.stats.sections} sections, ${p.stats.units} voice units, ${p.stats.chars} characters, ~${Math.round(p.stats.estSeconds / 60)} min`);
    return { ...p, funnel: p.stats };
  });
  if (!stopAfter('script')) {
    await job.step('plan', () => makePlan(job, parsed));
  }
  if (!stopAfter('plan')) {
    await job.step('voice', () => makeVoice(job, parsed));
  }
  job.finish();
  job.log('finished at', until || 'voice', '| cost', JSON.stringify(job.L.summary()));
} catch (e) {
  job.status.stopped = e instanceof CapError ? 'cap' : 'error';
  job.log('STOPPED:', e.message);
  job.finish({ error: e.message });
  process.exitCode = 1;
}
