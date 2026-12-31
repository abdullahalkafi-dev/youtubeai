// Step 3: footage. Every plan need becomes one Find Clips job (the existing footage engine, internal API). No channel or
// user id is sent, so these asks never show up in the client's Find Clips list. At most 2 of ours are in the queue at
// a time (the engine runs 2 at once), so a real ask from the client waits for one of ours at most.
// Submitted job ids are saved at once (footage-jobs.json): a re-run waits for them instead of paying again.
// Finished searches from the last weeks about the same people (his own Find Clips asks included) are reused for free.
import path from 'node:path';
import fs from 'node:fs';
import { CFG, CapError, readJson, writeJson, sleep, pool } from '../lib.mjs';
import { topicsOf, subjectsOf } from '../topics.mjs';

export const FOOTAGE = { inFlight: 2, pollMs: 15_000, waitMs: 90 * 60_000, creditUsd: 0.0025, reuseDays: 28, reuseMax: 8, minFreeGb: 15 };
class DiskError extends Error {}
/** A search downloads a lot: stop before the disk fills. */
export function checkDisk(root = CFG.root, statfs = fs.statfsSync) {
  const s = statfs(root); const free = (s.bavail * s.bsize) / 1e9; const min = Number(process.env.FOOTAGE_MIN_FREE_GB || FOOTAGE.minFreeGb);
  if (free < min) throw new DiskError(`not enough disk space for a search: ${free.toFixed(1)} GB free, ${min} GB needed (FOOTAGE_MIN_FREE_GB)`);
}
const VIOLENT = ['graphic_violence_or_drugs', 'violence_or_abuse'];

/** Usable clips of one finished footage job (strong first, never violent pictures) with everything the engine learned. */
export function footageClips(jobId, root = CFG.footageRuns) {
  const dir = path.join(root, jobId);
  const j = readJson(path.join(dir, 'judge.json'));
  if (!j) return [];
  return (j.clips || [])
    .filter((c) => (c.final === 'KEEP' || c.final === 'MAYBE') && c.file && fs.existsSync(path.join(dir, c.file)))
    .filter((c) => !(c.judge?.problems || []).some((p) => VIOLENT.includes(p)))
    .map((c) => ({
      key: `${jobId}/${c.id}`, job: jobId, file: path.join(dir, c.file), seconds: c.seconds || Math.max(1, (c.end || 0) - (c.start || 0)),
      start: c.start || 0, end: c.end || 0, channel: c.channel || '', videoId: c.videoId, title: c.title || '', strong: c.final === 'KEEP',
      identity: c.identity || c.judge?.identity_basis || null, who: c.judge?.who_is_talking || '', onScreen: c.judge?.person_on_screen || '',
      problems: c.judge?.problems || [], note: c.judge?.reason || '', what: c.what || '', speaker: c.speaker || '', text: c.text || c.quote || '',
    }))
    .sort((a, b) => Number(b.strong) - Number(a.strong));
}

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

const plain = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();

/** Does an earlier ask talk about one of these people? Dictated asks misspell names, so one name part is enough when it is rare. */
export function sameStory(ask, people) {
  const a = ` ${plain(ask)} `;
  const COMMON = new Set(['king', 'young', 'judge', 'walker', 'fisher', 'barnes', 'guy', 'lil', 'big', 'the', 'and', 'free']);
  return people.some((name) => {
    const n = plain(name); const parts = n.split(' ').filter((w) => w.length >= 5 && !COMMON.has(w));
    return n.length >= 5 && (a.includes(` ${n} `) || parts.some((w) => a.includes(` ${w} `)));
  });
}

/** Run the searches for `needs`; given = { needId: [footage job ids] } skips the search. Returns { pools, jobs }. */
export async function getFootage(job, needs, story, { given = {}, reuse = true } = {}) {
  // background shots of a person we already hold enough of are not searched again (news and quotes always are)
  const held = {};
  if (reuse && story) {
    const { heldClips, heldCounts, covers, storeMatches, ENOUGH } = await import('../clipstore.mjs');
    // needs marked main were added because the store does not cover the person: they are always searched
    for (const n of needs.filter((x) => ['broll', 'visuals'].includes(x.type) && !x.main && !given[x.id])) {
      if (n.type === 'visuals') {
        const found = storeMatches(n.ask);
        if (found.length < ENOUGH.visuals) continue;
        held[n.id] = found.slice(0, 60);
        job.log(`no search for ${n.id}: we already hold ${found.length} clips that match`);
        continue;
      }
      const person = (story.people || []).map((p) => p.name).find((p) => sameStory(n.ask, [p]));
      if (!person) continue;
      const topic = n.topic || topicsOf(n.ask.replace(/in court|court appearances/gi, '')).filter((t) => t !== 'interview')[0] || null;
      const clips = heldClips(person, topic);
      if (topic ? clips.length < ENOUGH.situation : !covers(heldCounts(person))) continue;
      held[n.id] = clips.slice(0, 60);
      job.log(`no search for ${n.id}: we already hold ${clips.length} clips of ${person}${topic ? ` (${topic})` : ''}`);
    }
  }
  const file = path.join(job.dir, 'footage-jobs.json');
  const saved = readJson(file, {});
  const ids = { ...saved, ...given };
  for (const id of Object.keys(held)) ids[id] ??= [];
  if (needs.some((n) => !ids[n.id]) && !CFG.footageKey) throw new Error('FOOTAGE_INTERNAL_KEY missing');
  const jobs = {}; const old = [];
  await withJobs(async (col) => {
    if (reuse) {
      const people = subjectsOf(story?.people);
      const since = new Date(Date.now() - FOOTAGE.reuseDays * 864e5);
      const mine = new Set(Object.values(ids).flat());
      const rows = await col.find({ status: 'done' }, { projection: { ask: 1, createdAt: 1, type: 1, 'result.type': 1, 'result.shown': 1 } }).sort({ createdAt: -1 }).limit(200).toArray();
      for (const r of rows) {
        if (mine.has(r._id) || new Date(r.createdAt) < since || !r.result?.shown || !sameStory(r.ask, people)) continue;
        old.push({ id: r._id, type: r.result?.type || r.type || 'broll' });
        if (old.length >= FOOTAGE.reuseMax) break;
      }
      if (old.length) job.log(`reusing ${old.length} earlier searches about the same people: ${old.map((o) => o.id).join(', ')}`);
    }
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
    const res = await pool(needs, FOOTAGE.inFlight, async (n) => {
      try {
        if (!ids[n.id]) {
          job.L.check();
          checkDisk();
          ids[n.id] = [await submit(n, story)];
          saved[n.id] = ids[n.id]; writeJson(file, saved);
          job.log(`footage ${n.id} (${n.type}) -> ${ids[n.id][0]}: ${n.ask.slice(0, 100)}`);
        }
        for (const id of ids[n.id]) {
          const d = await wait(id);
          jobs[id] = { need: n.id, status: d.status, shown: d.result?.shown || 0, strong: d.result?.strong || 0 };
          // count the search cost once, and only for searches this job started
          const marker = path.join(job.dir, `cost-${id}`);
          if (saved[n.id]?.includes(id) && d.cost && !fs.existsSync(marker)) {
            job.L.write({ stage: 'footage', footageJob: id, credits: d.cost.credits || 0, usd: +((d.cost.usd || 0) + (d.cost.credits || 0) * FOOTAGE.creditUsd).toFixed(5) });
            fs.writeFileSync(marker, '');
          }
          job.log(`footage ${n.id}: ${d.status}, ${d.result?.shown || 0} clips (${d.result?.strong || 0} strong)`);
        }
      } catch (e) {
        if (e instanceof CapError || e instanceof DiskError) throw e;
        job.warn(`footage ${n.id} failed: ${e.message}`);
      }
      job.progress(`footage ${++done}/${needs.length}`);
    });
    const cap = res.find((r) => /cost cap/.test(r?.error || '')); if (cap) throw new CapError(cap.error);
    const full = res.find((r) => /disk space/.test(r?.error || '')); if (full) throw new DiskError(full.error);
  });
  const pools = {};
  for (const n of needs) pools[n.id] = (ids[n.id] || []).flatMap((id) => footageClips(id)).map((c) => ({ ...c, need: n.id, needType: n.type }));
  for (const [id, clips] of Object.entries(held)) if (!pools[id].length) pools[id] = clips.map((c) => ({ ...c, need: id, needType: needs.find((n) => n.id === id).type }));
  for (const o of old) pools[`r-${o.id}`] = footageClips(o.id).map((c) => ({ ...c, need: `r-${o.id}`, needType: o.type }));
  if (reuse) {
    const { storeClips } = await import('../clipstore.mjs');
    const stored = storeClips(subjectsOf(story?.people));
    if (stored.length) { pools.store = stored; job.log(`${stored.length} clips about these people from our own store`); }
  }
  for (const n of needs) if (!pools[n.id].length) job.warn(`no usable clips for ${n.id}: ${n.ask.slice(0, 100)}`);
  return { pools, jobs, reused: old, funnel: Object.fromEntries(Object.entries(pools).map(([k, v]) => [k, v.length])) };
}
