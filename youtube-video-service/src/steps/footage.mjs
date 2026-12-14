// Step 4: footage. Every plan need becomes one Find Clips job (the existing footage engine, internal API). No channel or
// user id is sent, so these asks never show up in the client's Find Clips list. At most 2 of ours are in the queue at
// a time (the engine runs 2 at once), so a real ask from the client waits for one of ours at most.
// Submitted job ids are saved at once (footage-jobs.json): a re-run waits for them instead of paying again.
import path from 'node:path';
import fs from 'node:fs';
import { CFG, CapError, readJson, writeJson, sleep, pool } from '../lib.mjs';
import { footageClips } from './edit.mjs';

export const FOOTAGE = { inFlight: 2, pollMs: 20_000, waitMs: 90 * 60_000, creditUsd: 0.0025 };

async function submit(need, story) {
  const res = await fetch(`${CFG.footageUrl}/api/footage/internal/jobs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-footage-key': CFG.footageKey },
    body: JSON.stringify({ ask: need.ask, type: need.type, context: story?.subject ? `The video is about: ${story.subject}` : null }),
    signal: AbortSignal.timeout(30_000),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || !j.jobId) throw new Error(`Find Clips refused the search (HTTP ${res.status})`);
  return j.jobId;
}

async function withJobs(fn) {
  const { MongoClient } = await import('mongodb');
  const c = new MongoClient(process.env.MONGO_URI, { serverSelectionTimeoutMS: 10_000 });
  try { await c.connect(); return await fn(c.db(process.env.MONGO_DB || 'youtube_ai').collection('footage_jobs')); }
  finally { await c.close(); }
}

/** Run the searches for `needs`; given = { needId: [footage job ids] } skips the search. Returns { pools, jobs }. */
export async function getFootage(job, needs, story, given = {}) {
  const file = path.join(job.dir, 'footage-jobs.json');
  const saved = readJson(file, {});
  const ids = { ...saved };
  for (const [k, v] of Object.entries(given)) ids[k] = v;
  const todo = needs.filter((n) => !ids[n.id]);
  if (todo.length && !CFG.footageKey) throw new Error('FOOTAGE_INTERNAL_KEY missing');
  const jobs = {};
  await withJobs(async (col) => {
    const wait = async (jobId) => {
      const until = Date.now() + FOOTAGE.waitMs;
      while (Date.now() < until) {
        const d = await col.findOne({ _id: jobId }, { projection: { status: 1, cost: 1, 'result.shown': 1, 'result.strong': 1 } });
        if (!d) return { status: 'gone' };
        if (!['queued', 'running'].includes(d.status)) return d;
        await sleep(FOOTAGE.pollMs);
      }
      return { status: 'timeout' };
    };
    let done = 0;
    await pool(needs, FOOTAGE.inFlight, async (n) => {
      try {
        const fresh = !ids[n.id];
        if (fresh) {
          job.L.check();
          ids[n.id] = [await submit(n, story)];
          saved[n.id] = ids[n.id]; writeJson(file, saved);
          job.log(`footage ${n.id} (${n.type}) -> ${ids[n.id][0]}: ${n.ask.slice(0, 100)}`);
        }
        for (const id of ids[n.id]) {
          const d = await wait(id);
          jobs[id] = { need: n.id, status: d.status, shown: d.result?.shown || 0, strong: d.result?.strong || 0 };
          // count the search cost once, and only for searches this job started
          if (saved[n.id]?.includes(id) && d.cost) {
            const marker = path.join(job.dir, `cost-${id}`);
            if (!fs.existsSync(marker)) {
              job.L.write({ stage: 'footage', footageJob: id, credits: d.cost.credits || 0, usd: +((d.cost.usd || 0) + (d.cost.credits || 0) * FOOTAGE.creditUsd).toFixed(5) });
              fs.writeFileSync(marker, '');
            }
          }
          job.log(`footage ${n.id}: ${d.status}, ${d.result?.shown || 0} clips (${d.result?.strong || 0} strong)`);
        }
      } catch (e) {
        if (e instanceof CapError) throw e;
        job.warn(`footage ${n.id} failed: ${e.message}`);
      }
      job.progress(`footage ${++done}/${needs.length}`);
    });
  });
  const pools = {};
  for (const n of needs) pools[n.id] = (ids[n.id] || []).flatMap((id) => footageClips(id)).map((c) => ({ ...c, need: n.id, needType: n.type }));
  for (const n of needs) if (!pools[n.id].length) job.warn(`no usable clips for ${n.id}: ${n.ask.slice(0, 100)}`);
  return { pools, jobs, funnel: Object.fromEntries(needs.map((n) => [n.id, pools[n.id].length])) };
}
