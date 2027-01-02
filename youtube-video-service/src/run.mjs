// Run one video job from the command line (inside the container) or from the queue (server.mjs):
//   node src/run.mjs <jobId> --file /vs/work/script.md        start from a script file
//   node src/run.mjs <jobId> --script-id <mongoId>            start from a Script-library entry (read-only)
//   node src/run.mjs <jobId> [--until plan] [--redo voice]    resume; --redo deletes that step and later ones
//     --footage "n1=fj-a,fj-b;n2=fj-c"   use finished Find Clips jobs for those needs (no new search for them)
//     AUDIT=manual (env)                  no paid second checks: the run stops after place with sheets/; the developer looks,
//                                         corrects in fix.json (steps/edit.mjs), creates the file "approved" and runs again
//     SOUND_KEEP_VOICE=1 (env)            a new choice of clips keeps the recorded voice valid (steps/choose.mjs)
//     FOOTAGE_MIN_FREE_GB (env)           no new search below this much free disk (default 15)
//     --no-retry                          skip the second search round
//     --pack /vs/work/pack/<name>         word-synced pictures from a footage pack (steps/beats.mjs): no searches, no look step;
//                                         soundbites.json in the job folder may say which spoken clip follows which line
//     VIDEO_PACK (env)                    the pack used when --pack is not given; /vs/work/pack/main = the main library
//     AUTO_FETCH=off (env)                with the main library, names and scenes it lacks are no longer fetched (steps/cover.mjs)
//     SCENE_FETCH=off (env)               names are still fetched, scenes (cells, arrests, cars) are not
//     PICTURE_CHECK=off (env)             no second look at each picture against its words (steps/beats.mjs)
//     EYE_CHECK=off (env)                 no look at the frames of the chosen shots (steps/eye.mjs)
// Order (docs/auto-video/08): script, cover (main library only), plan, footage, look, choose (clips with sound), voice, place, edit, render, qa, deliver.
// Env: OPENAI_API_KEY (Sol, Whisper), ELEVENLABS_API_KEY + ELEVENLABS_VOICE_ID, MONGO_URI, CAP_USD (default 6, voice included),
//      VOICE_PROVIDER (elevenlabs | piper), SOUND_DIR (default /vs/work: beats and effects from tools/make-sounds.mjs).
import fs from 'node:fs';
import path from 'node:path';
import { Job, STEPS } from './job.mjs';
import { CapError, readJson, writeJson } from './lib.mjs';
import { parseScript } from './steps/script.mjs';
import { makePlan } from './steps/plan.mjs';
import { getFootage } from './steps/footage.mjs';

const args = process.argv.slice(2);
const id = args[0];
const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
if (!id || id.startsWith('--')) { console.error('usage: node src/run.mjs <jobId> [--file f | --script-id id] [--until step] [--redo step] [--footage map]'); process.exit(2); }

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
class Stop extends Error {}
const step = async (name, fn) => {
  const out = await job.step(name, fn);
  if (until === name) throw new Stop();
  return out;
};
const given = Object.fromEntries(String(opt('--footage') || '').split(';').filter(Boolean).map((part) => { const [need, list] = part.split('='); return [need.trim(), list.split(',').map((v) => v.trim()).filter(Boolean)]; }));
if (until && !STEPS.includes(until)) { console.error('unknown step', until); process.exit(2); }

try {
  const parsed = await step('script', async () => {
    const p = parseScript(job.script, { title: job.request.title || '' });
    for (const w of p.warnings) job.warn(w);
    if (p.kind !== 'narration') throw new Error('this is a bullet sheet for live freestyle, not a narration script');
    if (!p.stats.units) throw new Error('no spoken lines found');
    job.log(`"${p.title}": ${p.stats.sections} sections, ${p.stats.units} voice units, ${p.stats.chars} characters, ~${Math.round(p.stats.estSeconds / 60)} min`);
    return { ...p, funnel: p.stats };
  });
  const packDir = opt('--pack') || job.request.pack || process.env.VIDEO_PACK || null;
  if (packDir && !job.request.pack) { job.request.pack = packDir; writeJson(job.file('request'), job.request); }
  let beats = null, assets = null;
  if (packDir) {
    // the main library grows first: whoever the script names and it lacks is fetched, labelled and added
    await step('cover', async () => {
      const { mainPack } = await import('./pack.mjs');
      if (process.env.AUTO_FETCH === 'off' || path.resolve(packDir) !== mainPack()) return { names: [] };
      const { coverNames, coverScenes } = await import('./steps/cover.mjs');
      const names = await coverNames(job, parsed);
      // then the things the script says (cells, arrests, cars), fetched when the library is short of them
      return process.env.SCENE_FETCH === 'off' ? names : { ...names, scenes: await coverScenes(job, parsed) };
    });
    beats = await import('./steps/beats.mjs'); assets = await beats.preparePack(job, packDir);
  }
  const plan = await step('plan', () => (packDir ? { needs: [], units: [], story: { people: [...new Set(assets.flatMap((a) => a.people.map((p) => p.name)))].map((name) => ({ name, role: 'in the script' })) } } : makePlan(job, parsed)));
  const footage = await step('footage', () => (packDir ? { pools: {} } : getFootage(job, plan.needs, plan.story, { given })));
  const { lookAt } = await import('./steps/look.mjs');
  const look = await step('look', () => (packDir ? { looks: {} } : lookAt(job, footage.pools)));
  try { const { keepClips } = await import('./clipstore.mjs'); const n = keepClips(Object.values(footage.pools).flat(), look.looks); if (n) job.log(`${n} new clips kept in our store`); }
  catch (e) { job.warn('clips could not be stored: ' + e.message); }
  const { chooseSound } = await import('./steps/choose.mjs');
  const choose = await step('choose', async () => {
    if (packDir) return beats.soundFromPack(job, parsed, assets);
    let pools = footage.pools, looks = look.looks;
    let ch = await chooseSound(job, parsed, plan, pools, looks);
    if (ch.missing.length && !opt('--no-retry')) {
      const more = await getFootage(job, ch.missing, plan.story, { reuse: false });
      if (Object.values(more.pools).some((p) => p.length)) {
        looks = { ...looks, ...(await lookAt(job, more.pools)).looks }; pools = { ...pools, ...more.pools };
        ch = await chooseSound(job, parsed, plan, pools, looks, { last: true });
      }
    }
    return { ...ch, pools, looks };
  });
  const { makeVoice } = await import('./steps/voice.mjs');
  const voice = await step('voice', () => makeVoice(job, parsed, choose.sound));
  const { placeClips } = await import('./steps/place.mjs');
  const place = await job.step('place', () => (packDir ? beats.placeBeats(job, parsed, voice, assets, choose.sound, path.resolve(packDir)) : placeClips(job, parsed, plan, voice, choose)));
  const { awaitsEye, contactSheets } = await import('./steps/place.mjs');
  if (awaitsEye(job.dir)) {
    await contactSheets(job, place);
    job.log(`stopped for the eye check: look at sheets/, correct in fix.json, then create the file "approved" in ${job.dir} and run again`);
    throw new Stop('place');
  }
  if (until === 'place') throw new Stop();
  const { buildEdit } = await import('./steps/edit.mjs');
  const edit = await step('edit', async () => buildEdit(parsed, voice, choose, place, readJson(job.file('fix')), readJson(job.file('catalog'), [])));
  const { render } = await import('./steps/render.mjs');
  const meta = await step('render', () => render(job, edit, voice, place));
  const { qa } = await import('./steps/qa.mjs');
  const check = await step('qa', () => qa(job, edit, voice, meta));
  const { deliver } = await import('./steps/deliver.mjs');
  await step('deliver', () => deliver(job, parsed, meta.edit || edit, voice, meta, check));
  job.finish();
  job.log('finished | cost', JSON.stringify(job.L.summary()));
} catch (e) {
  if (e instanceof Stop) { job.finish(); job.log(`stopped after ${e.message || until}`); process.exit(0); }
  job.status.stopped = e instanceof CapError ? 'cap' : 'error';
  job.log('STOPPED:', e.message);
  if (!(e instanceof CapError)) console.error(e.stack);
  job.finish({ error: e.message });
  process.exitCode = 1;
}
