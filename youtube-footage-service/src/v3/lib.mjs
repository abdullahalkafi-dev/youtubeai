// v3 shared helpers: config, stop errors, ledger with hard per-request caps, model client (GLM by default),
// TranscriptAPI client, transcript store (Mongo), shell, small utils.
// Searches are NEVER reused in a live run (news changes by the hour); they are saved only so REPLAY can re-run a job offline.
// Transcripts never change, so every transcript is kept in Mongo youtube_ai.footage_transcripts and paid for once (Dec 11).
// REPLAY=1: no TranscriptAPI calls and no downloads at all; only saved data is used. A missing item is a "replay miss", not a failure.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const REPLAY = process.env.REPLAY === '1';
export const CFG = {
  model: process.env.V3_MODEL || 'z-ai/glm-5.3-flash',
  provider: process.env.V3_PROVIDER || null, // optional OpenRouter provider pin
  orKey: process.env.OPENROUTER_API_KEY,
  tapiBase: 'https://transcriptapi.com/api/v2/youtube',
  tapiKey: process.env.TRANSCRIPT_API_KEY,
  creditUsd: 2.5 / 1000,
  // hard caps per request; hitting one stops the job cleanly with a reason
  caps: {
    credits: Number(process.env.CAP_CREDITS || 160),
    usd: Number(process.env.CAP_USD || 0.4),
    minutes: Number(process.env.CAP_MINUTES || 90),
    downloads: Number(process.env.CAP_DOWNLOADS || 25),
  },
  searchCache: '/lab/runs/v2/search/cache', // written by live runs, read ONLY in REPLAY
  mediaCache: '/lab/work/cache', // caps_<id>.json (working copy) and v_<id>/src.mp4
  llmCache: '/lab/runs/v3/llm-cache',
  cookies: '/lab/work/cookies.txt', // the lab's own cookies, never the live reel service's
  mongoUrl: process.env.FOOTAGE_MONGO_URL || 'mongodb://mongodb:27017',
  mongoDb: 'youtube_ai',
  transcripts: 'footage_transcripts',
  noCaptionsRecheckDays: 7,
};

/** Clean stop of a job. kind: credits_out | key_refused | cap | search_failed | not_found | replay */
export class Stop extends Error { constructor(kind, msg) { super(`${kind}: ${msg}`); this.stop = kind; } }

export const mkdir = (p) => { fs.mkdirSync(p, { recursive: true }); return p; };
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const sha1 = (s) => crypto.createHash('sha1').update(s).digest('hex');
export const fmtT = (s) => { s = Math.round(s); const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60; return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(x).padStart(2, '0'); };
export const readJson = (f, d = null) => (fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : d);
export const writeJson = (f, o) => { fs.writeFileSync(f + '.tmp', JSON.stringify(o, null, 1)); fs.renameSync(f + '.tmp', f); };

/** Ledger: every paid, stored, cached or missed call, by stage. check() enforces the caps before each paid call. */
export class Ledger {
  constructor(callLog) { this.rows = []; this.t0 = Date.now(); this.usd = 0; this.credits = 0; this.downloads = 0; this.callLog = callLog; }
  add(row) { this.rows.push({ at: Date.now() - this.t0, ...row }); this.usd += row.usd || 0; this.credits += row.credits || 0; if (row.kind === 'download' && !row.cacheHit) this.downloads++; }
  check(kind) {
    const c = CFG.caps;
    if (this.usd >= c.usd) throw new Stop('cap', `model spend $${this.usd.toFixed(3)} reached the cap $${c.usd}`);
    if (this.credits >= c.credits) throw new Stop('cap', `${this.credits} transcript credits reached the cap ${c.credits}`);
    if ((Date.now() - this.t0) / 60000 >= c.minutes) throw new Stop('cap', `ran ${c.minutes} minutes`);
    if (kind === 'download' && this.downloads >= c.downloads) throw new Stop('cap', `${c.downloads} downloads`);
  }
  log(entry) { if (this.callLog) fs.appendFileSync(this.callLog, JSON.stringify({ t: new Date().toISOString(), ...entry }) + '\n'); }
  summary() {
    const by = {};
    for (const r of this.rows) {
      const b = (by[r.stage] ??= { calls: 0, usd: 0, credits: 0, cacheHits: 0, storeHits: 0, replayMiss: 0, failures: 0, seconds: 0, tokensIn: 0, tokensOut: 0 });
      b.calls++; b.usd += r.usd || 0; b.credits += r.credits || 0; b.seconds += r.seconds || 0; b.tokensIn += r.tokensIn || 0; b.tokensOut += r.tokensOut || 0;
      if (r.cacheHit) b.cacheHits++; if (r.storeHit) b.storeHits++; if (r.replayMiss) b.replayMiss++; if (r.failed) b.failures++;
    }
    for (const b of Object.values(by)) { b.usd = +b.usd.toFixed(4); b.seconds = Math.round(b.seconds); }
    const tapiRows = this.rows.filter((r) => r.kind === 'tapi' && !r.cacheHit && !r.replayMiss && !r.storeHit && r.endpoint);
    const searchCredits = tapiRows.filter((r) => r.endpoint !== 'transcript').reduce((a, r) => a + (r.credits || 0), 0);
    return {
      usd: +this.usd.toFixed(4), credits: this.credits, searchCredits, transcriptCredits: this.credits - searchCredits,
      transcriptsFromStore: this.rows.filter((r) => r.storeHit).length, creditsUsd: +(this.credits * CFG.creditUsd).toFixed(3),
      downloads: this.downloads, minutes: +((Date.now() - this.t0) / 60000).toFixed(1), byStage: by,
    };
  }
}

export function parseJson(raw) {
  const s = (raw || '').replace(/```json/gi, '').replace(/```/g, '').trim();
  try { return JSON.parse(s); } catch { const m = s.match(/\{[\s\S]*\}/); if (m) return JSON.parse(m[0]); throw new Error('bad json: ' + s.slice(0, 200)); }
}

/**
 * One model call returning JSON (OpenRouter). Every attempt goes to the call log with prompt and answer.
 * LLM_REUSE=1 returns a saved answer for an identical prompt (free, identical re-runs of later stages).
 */
export async function askJson(L, { stage, system, user, images = [], maxTokens = 6000, effort = 'low', web = false }) {
  const imgKey = images.map((im) => sha1(im.data)).join(',');
  const key = sha1([CFG.model, effort, web, system, user, imgKey].join('\n'));
  const cf = path.join(mkdir(CFG.llmCache), key + '.json');
  if (process.env.LLM_REUSE === '1' && fs.existsSync(cf)) { L.add({ stage, kind: 'llm', cacheHit: true }); return readJson(cf).answer; }
  const content = images.length ? [{ type: 'text', text: user }, ...images.map((im) => ({ type: 'image_url', image_url: { url: `data:${im.mime || 'image/jpeg'};base64,${im.data.toString('base64')}` } }))] : user;
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    L.check('llm');
    const t = Date.now();
    const body = {
      model: CFG.model, messages: [{ role: 'system', content: system }, { role: 'user', content }],
      max_tokens: maxTokens * 2 * attempt, usage: { include: true }, reasoning: { effort },
      provider: { require_parameters: true, allow_fallbacks: false, ...(CFG.provider ? { order: [CFG.provider] } : {}) },
      ...(web ? { plugins: [{ id: 'web', max_results: 8 }] } : { response_format: { type: 'json_object' } }),
    };
    const entry = { stage, model: CFG.model, attempt, nImages: images.length, system, user };
    try {
      const res = await fetch('https://openrouter.ai/api/v1/chat/completions', { method: 'POST', headers: { Authorization: `Bearer ${CFG.orKey}`, 'Content-Type': 'application/json', 'X-Title': 'footage-v3' }, body: JSON.stringify(body), signal: AbortSignal.timeout(300_000) });
      const j = await res.json();
      if (res.status === 402) throw new Stop('credits_out', 'OpenRouter key has no money left');
      if (res.status === 401 || res.status === 403) throw new Stop('key_refused', 'OpenRouter refused the key');
      if (!res.ok || j.error) throw new Error(`${res.status} ${JSON.stringify(j.error || j).slice(0, 300)}`);
      const u = j.usage || {}; const usd = Number(u.cost || 0); const msg = j.choices?.[0]?.message;
      const row = { stage, kind: 'llm', usd, tokensIn: u.prompt_tokens, tokensOut: u.completion_tokens, seconds: (Date.now() - t) / 1000 };
      Object.assign(entry, { usage: u, usd, finish: j.choices?.[0]?.finish_reason, response: msg?.content });
      let answer;
      try { answer = parseJson(msg?.content); } catch (pe) { L.add({ ...row, failed: 'bad-json' }); L.log({ ...entry, ok: false, error: pe.message }); throw pe; }
      L.add(row); L.log({ ...entry, ok: true });
      writeJson(cf, { stage, answer });
      return answer;
    } catch (e) {
      if (e.stop) throw e;
      lastErr = e;
      if (!entry.usage) { L.add({ stage, kind: 'llm', failed: 'http', seconds: (Date.now() - t) / 1000 }); L.log({ ...entry, ok: false, error: e.message.slice(0, 400) }); }
      if (attempt < 3) await sleep(attempt * 2500);
    }
  }
  throw lastErr;
}

/**
 * TranscriptAPI GET. Live: always a fresh call (no reuse); the answer is saved for REPLAY only.
 * Out of credits / key refused stops the job (never silently continues).
 * Returns null for "nothing found" and for replay misses; returns {error} after 3 failed tries of a transient error.
 */
export async function tapi(L, stage, endpoint, params) {
  const f = path.join(mkdir(CFG.searchCache), sha1(endpoint + JSON.stringify(params)) + '.json');
  if (REPLAY) {
    if (fs.existsSync(f)) { L.add({ stage, kind: 'tapi', cacheHit: true }); return readJson(f); }
    L.add({ stage, kind: 'tapi', replayMiss: true }); return null;
  }
  for (let attempt = 1; attempt <= 3; attempt++) {
    L.check('tapi');
    const t = Date.now();
    try {
      const res = await fetch(`${CFG.tapiBase}/${endpoint}?${new URLSearchParams(params)}`, { headers: { Authorization: `Bearer ${CFG.tapiKey}` }, signal: AbortSignal.timeout(40_000) });
      const credits = Number(res.headers.get('x-credits-charged') || 0);
      L.add({ stage, kind: 'tapi', endpoint, credits, status: res.status, seconds: (Date.now() - t) / 1000 });
      if (res.status === 402) throw new Stop('credits_out', 'TranscriptAPI is out of credits (top up, then re-run: finished steps are kept)');
      if (res.status === 401 || res.status === 403) throw new Stop('key_refused', `TranscriptAPI refused the key (HTTP ${res.status})`);
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const j = await res.json();
      if (endpoint !== 'transcript') writeJson(f, j); // transcripts live in the store, not here
      return j;
    } catch (e) {
      if (e.stop) throw e;
      if (attempt === 3) { L.add({ stage, kind: 'tapi', failed: true }); return { error: e.message }; }
      await sleep(attempt * 2000);
    }
  }
}

// ---- transcript store (Mongo). One document per video:
// {youtubeId, caps:[{t,d,text}]|null, hasCaptions, segments, source, fetchedAt, recheckAfter (only when no captions)}
let coll = null, client = null, mongoDown = false;
async function store() {
  if (coll || mongoDown) return coll;
  try {
    const { MongoClient } = await import('mongodb');
    client = await MongoClient.connect(CFG.mongoUrl, { serverSelectionTimeoutMS: 4000 });
    coll = client.db(CFG.mongoDb).collection(CFG.transcripts);
    await coll.createIndex({ youtubeId: 1 }, { unique: true });
  } catch (e) { mongoDown = true; console.error('[store] Mongo not reachable, local files only:', e.message.slice(0, 120)); }
  return coll;
}
export async function closeStore() { if (client) await client.close().catch(() => {}); client = null; coll = null; }
export async function storeGet(videoId) { const m = await store(); return m ? m.findOne({ youtubeId: videoId }) : null; }
export async function storePut(videoId, caps, source = 'transcriptapi', extra = {}) {
  const m = await store(); if (!m) return false;
  const now = new Date();
  await m.updateOne({ youtubeId: videoId }, { $set: { caps, hasCaptions: !!caps, segments: caps ? caps.length : 0, source, fetchedAt: now, recheckAfter: caps ? null : new Date(now.getTime() + CFG.noCaptionsRecheckDays * 864e5), ...extra } }, { upsert: true });
  return true;
}

/**
 * Timed captions [{t,d,text}] or null (video has no captions). undefined = not available (replay miss or transient error).
 * Order: Mongo store -> local file from older runs (copied into the store) -> TranscriptAPI (1 credit, then stored).
 * "No captions" is stored too and re-checked after 7 days.
 * The local file stays as a working copy because group/cut read the words around a moment from it.
 */
export async function captions(L, videoId, stage = 'captions') {
  const f = path.join(CFG.mediaCache, `caps_${videoId}.json`);
  const doc = await storeGet(videoId).catch(() => null);
  if (doc && (doc.hasCaptions || (doc.recheckAfter && doc.recheckAfter > new Date()))) {
    L.add({ stage, kind: 'tapi', storeHit: true });
    if (!fs.existsSync(f)) writeJson(mkdir(CFG.mediaCache) && f, { caps: doc.caps || null, source: 'store' });
    return doc.caps || null;
  }
  if (!doc && fs.existsSync(f)) {
    const caps = readJson(f).caps || null;
    if (caps) { await storePut(videoId, caps, 'lab-file').catch(() => {}); L.add({ stage, kind: 'tapi', storeHit: true }); return caps; }
  }
  if (REPLAY) { L.add({ stage, kind: 'tapi', replayMiss: true }); return undefined; }
  const j = await tapi(L, stage, 'transcript', { video_url: videoId, format: 'json', include_timestamp: 'true' });
  if (j?.error) return undefined;
  const caps = Array.isArray(j?.transcript) && j.transcript.length ? j.transcript.map((s) => ({ t: Math.round((s.start || 0) * 10) / 10, d: s.duration || 0, text: String(s.text || '').replace(/\s+/g, ' ').trim() })).filter((s) => s.text) : null;
  // store first: a paid transcript must never be lost to a local file problem (Dec 11 service test)
  await storePut(videoId, caps, 'transcriptapi').catch((e) => console.error('[store] save failed', videoId, e.message));
  writeJson(mkdir(CFG.mediaCache) && f, { caps, source: 'transcriptapi', credits: 1 });
  return caps;
}

export function sh(cmd, args, { timeoutMs = 30 * 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args);
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { err += d; });
    const timer = setTimeout(() => { p.kill('SIGKILL'); reject(new Error(`timeout ${cmd}`)); }, timeoutMs);
    p.on('close', (code) => { clearTimeout(timer); code === 0 ? resolve({ out, err }) : reject(new Error(`${cmd} exit ${code}: ${err.split('\n').filter(Boolean).slice(-2).join(' | ').slice(0, 400)}`)); });
  });
}

/** Run async fn over items with n in parallel; Stop errors abort everything. */
export async function pool(items, n, fn) {
  const out = new Array(items.length); let i = 0, stopErr = null;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length && !stopErr) { const k = i++; try { out[k] = await fn(items[k], k); } catch (e) { if (e.stop) stopErr = e; else out[k] = { error: e.message }; } }
  }));
  if (stopErr) throw stopErr;
  return out;
}

export const norm = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
export const slug = (s) => norm(s).replace(/ /g, '-');
/** "m3", "3", "M3 ", 3 -> "m3"; anything else -> null (models mix the two forms) */
export const mid = (x) => { const m = String(x ?? '').trim().match(/^m?\s*(\d+)$/i); return m ? 'm' + Number(m[1]) : null; };
export const ageDays = (t) => { const m = String(t || '').match(/(\d+)\s+(minute|hour|day|week|month|year)/); return m ? Math.round(+m[1] * { minute: 0, hour: 0.04, day: 1, week: 7, month: 30, year: 365 }[m[2]]) : null; };
export const secs = (t) => String(t || '').split(':').map(Number).reduce((a, n) => a * 60 + (n || 0), 0);
export const views = (t) => { const m = String(t || '').replace(/,/g, '').match(/([\d.]+)\s*([KMB])?/i); return m ? +m[1] * ({ k: 1e3, m: 1e6, b: 1e9 }[(m[2] || '').toLowerCase()] || 1) : 0; };
/** Ask types (doc 17). words = their own words; news = TV reports on the latest; broll = shots of a person; visuals = a place or thing, no person; original = the original upload of a pasted link. */
export const TYPES = ['words', 'news', 'broll', 'visuals', 'original'];
