// v3: one command per client request. Finished steps are saved and skipped on the next run (resume after a top-up).
//   node src/v3/run.mjs <jobId> --ask "<his words>" [--context "<earlier chat>"] [--type words|news|broll|visuals|original]
//   node src/v3/run.mjs <jobId>                              resume
//   node src/v3/run.mjs <jobId> --redo read                  run a step (and everything after it) again
//   node src/v3/run.mjs <jobId> --from-v2 <search.json>      use a finished v2 search as step 1 (offline testing)
//   node src/v3/run.mjs <jobId> --until group                stop after a step
//   node src/v3/run.mjs <jobId> --score                      compare the judge with labels.json
// Paths by ask type (doc 18):
//   words, news     research -> read -> group -> cut -> judge -> review -> merge (one joined video) -> page
//   broll, visuals  research -> scan -> cut -> judge -> loop -> review -> page   (no transcripts)
//   original        research -> page                                            (no transcripts, no downloads)
// env: REPLAY=1 (saved data only, no TranscriptAPI, no downloads), LLM_REUSE=1 (reuse saved model answers),
//      CAP_CREDITS=160 CAP_USD=0.4 CAP_MINUTES=90 CAP_DOWNLOADS=40, READ_MAX, CUT_MAX, SCAN_MAX=16, SEARCH_PROVIDER=yt|tapi, SCAN_SECONDS=900
import { Job, STEPS } from './job.mjs';
import { CFG, REPLAY, writeJson, closeStore } from './lib.mjs';
import { research, importV2 } from './research.mjs';
import { read } from './read.mjs';
import { scan } from './scan.mjs';
import { group } from './group.mjs';
import { cut } from './cut.mjs';
import { judge, reverdict } from './judge.mjs';
import { loop } from './loop.mjs';
import { merge } from './merge.mjs';
import { review, score } from './review.mjs';
import { page } from './page.mjs';

const args = process.argv.slice(2);
const id = args[0];
const opt = (k) => { const i = args.indexOf(k); return i > 0 ? args[i + 1] : null; };
if (!id || id.startsWith('--')) { console.log('usage: node src/v3/run.mjs <jobId> [--ask "..."|--ask-id x] [--context "..."] [--type t] [--from-v2 file] [--redo step] [--until step] [--score]'); process.exit(1); }

let ask = opt('--ask');
if (opt('--ask-id')) ask = (await import('../v2/asks.mjs')).ASKS[opt('--ask-id')];
const job = new Job(id, ask, { context: opt('--context'), type: opt('--type') });

if (args.includes('--score')) { console.log(JSON.stringify(score(job), null, 1)); process.exit(0); }
if (opt('--redo')) job.redo(opt('--redo'));
// --reverdict: apply today's rules to the saved judge answers, then rebuild review, joined video and page
if (args.includes('--reverdict') && job.load('judge')) { const next = await reverdict(job, job.load('judge'), job.load('research')); job.redo('review'); writeJson(job.file('judge'), next); }
if (opt('--from-v2') && !job.load('research')) { const r = importV2(opt('--from-v2')); r._meta = { imported: true }; writeJson(job.file('research'), r); job.log('research imported from', opt('--from-v2')); }
const until = opt('--until');
if (!CFG.orKey) throw new Error('OPENROUTER_API_KEY missing');
if (!REPLAY && !CFG.tapiKey) throw new Error('TRANSCRIPT_API_KEY missing (or run with REPLAY=1)');
job.log(`job ${id} | ${REPLAY ? 'REPLAY (saved data only)' : 'LIVE'} | caps ${JSON.stringify(CFG.caps)} | model ${CFG.model}`);

let exitCode = 0;
try {
  const R = await job.step('research', () => research(job));
  const type = R.type || 'words';
  job.log('path for', type);
  const run = async (name, fn) => { if (until && STEPS.indexOf(name) > STEPS.indexOf(until)) return null; return job.step(name, fn); };
  if (type === 'original') {
    await run('page', () => page(job, null, R));
  } else {
    let picks;
    if (type === 'broll' || type === 'visuals') picks = await run('scan', () => scan(job, R));
    else { const Rd = await run('read', () => read(job, R)); picks = Rd && await run('group', () => group(job, Rd, R)); }
    const C = picks && await run('cut', () => cut(job, picks, R));
    const J = C && await run('judge', () => judge(job, C, R));
    const Lp = J && (type === 'broll' || type === 'visuals') ? await run('loop', () => loop(job, J, R)) : null;
    if (J) await run('review', () => review(job, J, R));
    // words / news: one extra video with every clip joined (an extra: it can never fail the job)
    if (J && (type === 'words' || type === 'news')) { try { await run('merge', () => merge(job)); } catch (e) { job.warn('merge skipped: ' + String(e.message || e).slice(0, 200)); } }
    if (J) await run('page', () => page(job, J, R, Lp));
  }
} catch (e) {
  if (!e.stop) { await closeStore(); throw e; }
  job.status.stopped = { kind: e.stop, message: e.message, step: job.status.step };
  job.log('STOPPED', e.message, '| finished steps are kept; run the same command again to continue');
  exitCode = 2;
}
const rep = job.finish();
job.log('REPORT', JSON.stringify({ stopped: rep.stopped?.kind || null, usd: rep.cost.usd, credits: rep.cost.credits, searchCredits: rep.cost.searchCredits, transcriptCredits: rep.cost.transcriptCredits, fromStore: rep.cost.transcriptsFromStore, minutes: rep.cost.minutes, warnings: rep.warnings.length }));
await closeStore();
process.exit(exitCode);
