// Fill the stores ahead of time with footage the scripts keep asking for, so later videos search less.
//   node src/tools/collect.mjs [wanted.json]     run the searches (a re-run waits for the same jobs, nothing is paid twice)
// Every usable clip goes to the clip store, undescribed (no paid picture check here). Descriptions are written afterwards
// from contact sheets; a video pays for a description only when it first uses a clip that has none.
import path from 'node:path';
import { readJson } from '../lib.mjs';
import { Job } from '../job.mjs';
import { getFootage } from '../steps/footage.mjs';
import { keepClips } from '../clipstore.mjs';

const WANTED = readJson(process.argv[2] || path.join(import.meta.dirname, 'wanted.json'));
const job = new Job(process.env.COLLECT_ID || 'collect-1', { script: 'collect', cap: Number(process.env.COLLECT_CAP || 3) });

const r = await getFootage(job, WANTED, null, { reuse: false });
const clips = Object.values(r.pools).flat();
job.log(`stored ${keepClips(clips)} new clips`);
job.log(`collect done, spent $${job.L.usd.toFixed(3)}`);
job.finish();
