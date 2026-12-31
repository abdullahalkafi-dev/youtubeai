// Describe stored clips without the paid API (library building only; live videos use the API as usual).
//   node src/tools/describe.mjs        writes each open question to work/describe/todo/<id>.json (frames + prompt)
// Answer them with any vision model, put each answer in work/describe/answers/<id>.json ({"clips":[...]}) and run again:
// the answers are taken in exactly as the paid ones would be. Places and things then go into the picture library.
import fs from 'node:fs';
import path from 'node:path';
import { CFG, mkdir, readJson, writeJson, sha1 } from '../lib.mjs';
import { Job } from '../job.mjs';
import { lookClips } from '../steps/look.mjs';
import { addToLibrary } from '../library.mjs';

const root = path.join(CFG.root, 'work', 'describe'); const todo = mkdir(path.join(root, 'todo')); const answers = mkdir(path.join(root, 'answers'));
const clipsDir = path.join(CFG.root, 'work', 'clips');
const stored = readJson(path.join(clipsDir, 'index.json'), { clips: [] }).clips;
const audit = readJson(path.join(clipsDir, 'audit.json'), {});
const clips = stored.filter((c) => audit[c.key]?.verdict !== 'reject').map((c) => ({ ...c, file: path.join(clipsDir, c.file) })).filter((c) => fs.existsSync(c.file));
const job = new Job('describe', { script: 'describe', cap: 0.01 });
let open = 0;
const ask = async (_ledger, { system, user, images }) => {
  const id = sha1(user).slice(0, 16); const done = readJson(path.join(answers, `${id}.json`));
  if (done) return done;
  writeJson(path.join(todo, `${id}.json`), { system, user, images: images.map((i) => i.path) }); open++;
  return { clips: [] };
};
for (const f of fs.readdirSync(todo)) fs.unlinkSync(path.join(todo, f));
const looks = await lookClips(job, clips, { ask });
const places = clips.filter((c) => c.needType === 'visuals' && looks[c.key]);
if (places.length) await addToLibrary(job, places, looks);
job.log(`describe: ${Object.keys(looks).length} of ${clips.length} clips described, ${open} questions open`);
job.finish();
