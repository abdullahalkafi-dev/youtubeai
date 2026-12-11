// Footage service: runs the v3 footage engine (src/v3) for asks that come from the chat, one job per ask.
//   POST /api/footage/internal/jobs        backend only (x-footage-key): queue a job, returns {jobId}
//   GET  /api/footage/jobs/:id             the client's view (same login as the main app; owner or admin)
//   GET  /api/footage/files/:id/<file>?k=  clip / poster / loop file; k is a per-job signature (video tags cannot send a login)
//   GET  /api/footage/health
// The queue lives in Mongo youtube_ai.footage_jobs, so a restart resumes jobs (run.mjs skips finished steps).
// Problems are written to the job document (error, stopped) and the log for the developer; the client only ever sees
// "working", the clips, or a calm "no usable clips this time".
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { MongoClient, ObjectId } from 'mongodb';
import { buildResult } from './result.mjs';

const env = process.env;
const num = (v, d) => (Number.isFinite(Number(v)) && v !== '' && v != null ? Number(v) : d);
const C = {
  port: num(env.PORT, 5005),
  enabled: (env.FOOTAGE_ENABLED || 'true') !== 'false',
  mongoUrl: env.FOOTAGE_MONGO_URL || 'mongodb://mongodb:27017',
  // jobs + the users/channels used for login checks (an end-to-end test instance points this at its own database)
  dbName: env.FOOTAGE_DB || 'youtube_ai',
  jwtSecret: env.JWT_SECRET || '',
  internalKey: env.FOOTAGE_INTERNAL_KEY || '',
  concurrency: num(env.FOOTAGE_CONCURRENCY, 2),
  dailyJobs: num(env.FOOTAGE_DAILY_JOBS, 40),
  staleHours: num(env.FOOTAGE_STALE_HOURS, 6),
  maxAttempts: 2,
  keepDays: num(env.FOOTAGE_KEEP_DAYS, 30),
  sourceDays: num(env.FOOTAGE_SOURCE_DAYS, 3),
  cacheDays: 14,
  jobsDir: '/lab/runs/v3/jobs',
  mediaCache: '/lab/work/cache',
};
C.fileSecret = env.FOOTAGE_FILE_SECRET || `${C.internalKey}::footage-files`;
// the site calls from its own domain (same origin behind nginx); other origins (a local test frontend) must be listed
C.origins = (env.FOOTAGE_CORS_ORIGINS || 'https://meccaaudio.com,https://www.meccaaudio.com').split(',').map((s) => s.trim()).filter(Boolean);

const log = (...a) => console.log(new Date().toISOString(), ...a);
const jobDir = (id) => path.join(C.jobsDir, id);
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const ID_RE = /^fj-\d{8}-[a-f0-9]{12}$/;
const FILE_RE = /^(clips\/[a-z0-9_]+\.(mp4|jpg)|loop\/loop\.mp4)$/;
const STEP_TEXT = {
  research: 'Searching YouTube',
  read: 'Reading what people say in the videos',
  scan: 'Watching the videos for good shots',
  group: 'Picking the best moments',
  cut: 'Cutting the clips',
  judge: 'Checking every clip',
  loop: 'Building the background loop',
  review: 'Almost done',
  page: 'Almost done',
};

// ---------- Mongo ----------
let db, jobs, users, channels;
async function connect() {
  const client = await MongoClient.connect(C.mongoUrl, { serverSelectionTimeoutMS: 10_000 });
  db = client.db(C.dbName);
  jobs = db.collection('footage_jobs');
  users = db.collection('users');
  channels = db.collection('channels');
  await jobs.createIndex({ status: 1, createdAt: 1 });
  await jobs.createIndex({ threadId: 1, createdAt: -1 });
}

// ---------- auth ----------
const b64json = (s) => JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));
function verifyJwt(token) {
  const [h, p, s] = String(token || '').split('.');
  if (!h || !p || !s || !C.jwtSecret) return null;
  try {
    if (b64json(h).alg !== 'HS256') return null;
    const want = crypto.createHmac('sha256', C.jwtSecret).update(`${h}.${p}`).digest();
    const got = Buffer.from(s, 'base64url');
    if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return null;
    const payload = b64json(p);
    if (payload.exp && payload.exp * 1000 < Date.now()) return null;
    return payload;
  } catch { return null; }
}
const fileKey = (id) => crypto.createHmac('sha256', C.fileSecret).update(id).digest('base64url').slice(0, 32);
const sameKey = (a, b) => { const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || '')); return x.length === y.length && crypto.timingSafeEqual(x, y); };

async function canSee(req, job) {
  const auth = req.headers.authorization || '';
  const payload = verifyJwt(auth.startsWith('Bearer ') ? auth.slice(7) : '');
  if (!payload?.sub || !ObjectId.isValid(payload.sub)) return 401;
  const user = await users.findOne({ _id: new ObjectId(payload.sub) }, { projection: { role: 1 } });
  if (!user) return 401;
  if (user.role === 'ADMIN') return 0;
  if (!job.channelId || !ObjectId.isValid(job.channelId)) return 403;
  const ch = await channels.findOne({ _id: new ObjectId(job.channelId) }, { projection: { userId: 1 } });
  return ch && String(ch.userId) === String(user._id) ? 0 : 403;
}

// ---------- the client's view of a job ----------
function liveStatus(id) {
  const st = readJson(path.join(jobDir(id), 'status.json'));
  const type = readJson(path.join(jobDir(id), 'research.json'))?.type || null;
  return { step: st?.step || null, type };
}

function view(job) {
  const sign = (f) => (f ? `/api/footage/files/${job._id}/${f}?k=${fileKey(job._id)}` : null);
  const base = { id: job._id, status: job.status, createdAt: job.createdAt, finishedAt: job.finishedAt || null, ask: job.ask };
  if (job.status === 'queued' || job.status === 'running') {
    const live = job.status === 'running' ? liveStatus(job._id) : { step: null, type: job.type || null };
    return { ...base, status: 'working', step: live.step, stepText: live.step ? STEP_TEXT[live.step] || 'Working' : 'Waiting to start', type: live.type || job.type || null };
  }
  const r = job.result;
  if (job.status === 'done' && r && r.shown > 0) {
    const expired = !!job.expired;
    const clip = (c) => ({ ...c, file: expired ? null : sign(c.file), poster: expired ? null : sign(c.poster), link: `https://youtu.be/${c.videoId}${c.start ? `?t=${c.start}` : ''}` });
    return {
      ...base, status: 'done', type: r.type, lead: r.lead, note: r.note, expired, shown: r.shown, strong: r.strong,
      loop: r.loop && !expired ? { ...r.loop, file: sign(r.loop.file) } : null,
      sections: (r.sections || []).map((s) => ({ ...s, clips: s.clips.map(clip) })),
      source: r.source, originals: r.originals || [],
    };
  }
  return { ...base, status: 'empty', type: r?.type || job.type || null };
}

// ---------- runner ----------
const running = new Map();
let pumping = false;
async function pump() {
  if (pumping || !C.enabled || !jobs) return;
  pumping = true;
  try {
    while (running.size < C.concurrency) {
      const job = await jobs.findOneAndUpdate(
        { status: 'queued' },
        { $set: { status: 'running', startedAt: new Date() }, $inc: { attempts: 1 } },
        { sort: { createdAt: 1 }, returnDocument: 'after' },
      );
      if (!job) break;
      if (Date.now() - new Date(job.createdAt).getTime() > C.staleHours * 3600_000) {
        await finish(job._id, { status: 'failed', error: `not started within ${C.staleHours} h` });
        continue;
      }
      running.set(job._id, null);
      runJob(job).catch((e) => log(`[${job._id}] runner error`, e.message)).finally(() => { running.delete(job._id); void pump(); });
    }
  } catch (e) { log('queue check failed', e.message); } finally { pumping = false; }
}

function runJob(job) {
  return new Promise((resolve) => {
    fs.mkdirSync(jobDir(job._id), { recursive: true });
    const args = ['src/v3/run.mjs', job._id, '--ask', job.ask];
    if (job.context) args.push('--context', job.context);
    if (job.type) args.push('--type', job.type);
    log(`[${job._id}] start (attempt ${job.attempts}) thread=${job.threadId || '-'}: ${job.ask.slice(0, 120)}`);
    const out = fs.openSync(path.join(jobDir(job._id), 'run.out'), 'a');
    const child = spawn('node', args, { cwd: '/lab', env: { ...env, REPLAY: '', LLM_REUSE: '' }, stdio: ['ignore', out, out] });
    running.set(job._id, child);
    child.on('close', async (code) => {
      fs.closeSync(out);
      try {
        const report = readJson(path.join(jobDir(job._id), 'report.json'));
        const cost = report?.cost ? { usd: report.cost.usd, credits: report.cost.credits, searchCredits: report.cost.searchCredits, transcriptCredits: report.cost.transcriptCredits, fromStore: report.cost.transcriptsFromStore, downloads: report.cost.downloads, minutes: report.cost.minutes } : null;
        if (code === 0) {
          const result = buildResult(jobDir(job._id));
          trim(job._id);
          // nothing to show is not an error for the client, but the developer should look at why (read.json / cut.json)
          await finish(job._id, { status: 'done', result, cost, warnings: (report?.warnings || []).length, ...(result?.shown ? {} : { error: 'finished with nothing to show' }) });
          log(`[${job._id}] done: ${result?.type} shown=${result?.shown} strong=${result?.strong} credits=${cost?.credits} usd=${cost?.usd}`);
        } else if (code === 2) {
          // clean stop (cap, out of credits, key refused, nothing found): developer-only reason
          const stopped = report?.stopped || null;
          const result = buildResult(jobDir(job._id));
          await finish(job._id, { status: result?.shown ? 'done' : 'stopped', result, cost, stopped, error: stopped?.message || 'stopped' });
          log(`[${job._id}] STOPPED ${stopped?.kind}: ${stopped?.message}`);
        } else if (job.attempts < C.maxAttempts) {
          await jobs.updateOne({ _id: job._id }, { $set: { status: 'queued', lastError: `exit ${code}` } });
          log(`[${job._id}] exit ${code}, queued again (finished steps are kept)`);
        } else {
          await finish(job._id, { status: 'failed', cost, error: `exit ${code} after ${job.attempts} attempts (see run.out)` });
          log(`[${job._id}] FAILED exit ${code}`);
        }
      } catch (e) { log(`[${job._id}] close handler`, e.message); }
      resolve();
    });
  });
}

const finish = (id, set) => jobs.updateOne({ _id: id }, { $set: { ...set, finishedAt: new Date() } });

/** After a job: drop what only the engine needed (frame sheets, the lab page's copies of the clips). */
function trim(id) {
  for (const sub of ['scan', 'page']) fs.rmSync(path.join(jobDir(id), sub), { recursive: true, force: true });
  const clips = path.join(jobDir(id), 'clips');
  if (fs.existsSync(clips)) for (const f of fs.readdirSync(clips)) if (/_(f[02-5]|sheet)\.jpg$|\.gray$/.test(f)) fs.rmSync(path.join(clips, f), { force: true });
}

async function cleanup() {
  const now = Date.now();
  let removed = 0;
  // downloaded source videos: re-downloaded if ever needed again
  if (fs.existsSync(C.mediaCache)) for (const d of fs.readdirSync(C.mediaCache)) {
    if (!d.startsWith('v_')) continue;
    const p = path.join(C.mediaCache, d);
    try { if (now - fs.statSync(p).mtimeMs > C.sourceDays * 864e5 && ![...running.keys()].length) { fs.rmSync(p, { recursive: true, force: true }); removed++; } } catch {}
  }
  // replay copies of searches and model answers (developer re-runs only)
  for (const dir of ['/lab/runs/v2/search/cache', '/lab/runs/v3/llm-cache']) if (fs.existsSync(dir)) for (const f of fs.readdirSync(dir)) {
    const p = path.join(dir, f);
    try { if (now - fs.statSync(p).mtimeMs > C.cacheDays * 864e5) fs.rmSync(p, { force: true }); } catch {}
  }
  // old jobs: files go, the result (links, quotes) stays in Mongo
  if (jobs) {
    const old = await jobs.find({ finishedAt: { $lt: new Date(now - C.keepDays * 864e5) }, expired: { $ne: true } }).project({ _id: 1 }).toArray();
    for (const j of old) { fs.rmSync(jobDir(j._id), { recursive: true, force: true }); await jobs.updateOne({ _id: j._id }, { $set: { expired: true } }); }
    if (old.length || removed) log(`cleanup: ${removed} source videos, ${old.length} old jobs`);
  }
}

// ---------- HTTP ----------
function send(res, code, body) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}
async function body(req, max = 200_000) {
  let s = '';
  for await (const chunk of req) { s += chunk; if (s.length > max) throw new Error('too large'); }
  return s ? JSON.parse(s) : {};
}

function sendFile(req, res, file, name, download) {
  const stat = fs.statSync(file);
  const type = file.endsWith('.mp4') ? 'video/mp4' : 'image/jpeg';
  const headers = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, max-age=86400' };
  if (download) headers['Content-Disposition'] = `attachment; filename="${name}"`;
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (m) {
    let start = m[1] === '' ? stat.size - Number(m[2]) : Number(m[1]);
    let end = m[1] !== '' && m[2] !== '' ? Number(m[2]) : stat.size - 1;
    start = Math.max(0, start); end = Math.min(end, stat.size - 1);
    if (start > end) { res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` }); return res.end(); }
    res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${stat.size}`, 'Content-Length': end - start + 1 });
    return fs.createReadStream(file, { start, end }).pipe(res);
  }
  res.writeHead(200, { ...headers, 'Content-Length': stat.size });
  fs.createReadStream(file).pipe(res);
}

const safeName = (s) => String(s || 'clip').normalize('NFKD').replace(/[^\w -]+/g, '').trim().replace(/\s+/g, '-').slice(0, 60) || 'clip';

async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  const origin = req.headers.origin;
  if (origin && C.origins.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Range');
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  }
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  if (p === '/api/footage/health') {
    return send(res, 200, { ok: !!jobs, enabled: C.enabled, running: running.size, queued: jobs ? await jobs.countDocuments({ status: 'queued' }) : null });
  }

  if (p === '/api/footage/internal/jobs' && req.method === 'POST') {
    if (!C.internalKey || !sameKey(req.headers['x-footage-key'], C.internalKey)) return send(res, 401, { message: 'no' });
    if (!C.enabled) return send(res, 503, { message: 'disabled' });
    const b = await body(req);
    const ask = String(b.ask || '').trim().slice(0, 4000);
    if (!ask) return send(res, 400, { message: 'ask missing' });
    const type = ['words', 'news', 'broll', 'visuals', 'original'].includes(b.type) ? b.type : null;
    // the same ask twice in one chat within 3 minutes (double send, retry) is one job
    if (b.threadId) {
      const dup = await jobs.findOne({ threadId: String(b.threadId), ask, createdAt: { $gt: new Date(Date.now() - 180_000) } });
      if (dup) return send(res, 200, { jobId: dup._id, existing: true });
    }
    const today = await jobs.countDocuments({ createdAt: { $gt: new Date(Date.now() - 864e5) } });
    if (today >= C.dailyJobs) { log(`daily cap ${C.dailyJobs} reached, ask refused: ${ask.slice(0, 80)}`); return send(res, 429, { message: 'daily cap' }); }
    const id = `fj-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${crypto.randomBytes(6).toString('hex')}`;
    await jobs.insertOne({
      _id: id, status: 'queued', ask, context: b.context ? String(b.context).slice(-6000) : null, type,
      userId: b.userId ? String(b.userId) : null, channelId: b.channelId ? String(b.channelId) : null, threadId: b.threadId ? String(b.threadId) : null,
      attempts: 0, createdAt: new Date(),
    });
    log(`[${id}] queued from thread ${b.threadId || '-'}`);
    setImmediate(pump);
    return send(res, 201, { jobId: id });
  }

  let m = /^\/api\/footage\/jobs\/([^/]+)$/.exec(p);
  if (m && req.method === 'GET') {
    if (!ID_RE.test(m[1])) return send(res, 404, { message: 'not found' });
    const job = await jobs.findOne({ _id: m[1] });
    if (!job) return send(res, 404, { message: 'not found' });
    const denied = await canSee(req, job);
    if (denied) return send(res, denied, { message: denied === 401 ? 'login' : 'not yours' });
    return send(res, 200, view(job));
  }

  m = /^\/api\/footage\/files\/([^/]+)\/(.+)$/.exec(p);
  if (m && (req.method === 'GET' || req.method === 'HEAD')) {
    const [, id, rel] = m;
    if (!ID_RE.test(id) || !FILE_RE.test(rel) || !sameKey(url.searchParams.get('k'), fileKey(id))) return send(res, 404, { message: 'not found' });
    const file = path.join(jobDir(id), rel);
    if (!fs.existsSync(file)) return send(res, 404, { message: 'not found' });
    let name = path.basename(rel);
    if (url.searchParams.get('dl')) {
      const job = await jobs.findOne({ _id: id }, { projection: { ask: 1 } });
      name = `${safeName(job?.ask?.split(/\s+/).slice(0, 6).join(' '))}-${path.basename(rel)}`;
    }
    return sendFile(req, res, file, name, !!url.searchParams.get('dl'));
  }
  send(res, 404, { message: 'not found' });
}

// ---------- start ----------
async function main() {
  if (!C.jwtSecret || !C.internalKey) log('WARNING: JWT_SECRET or FOOTAGE_INTERNAL_KEY missing: the client view / backend calls will be refused');
  if (!env.TRANSCRIPT_API_KEY || !env.OPENROUTER_API_KEY) log('WARNING: TRANSCRIPT_API_KEY or OPENROUTER_API_KEY missing: jobs will stop at the first paid call');
  for (const d of [C.jobsDir, C.mediaCache]) fs.mkdirSync(d, { recursive: true });
  await connect();
  // jobs that were running when the service stopped go back in line; run.mjs resumes from their saved steps
  const back = await jobs.updateMany({ status: 'running' }, { $set: { status: 'queued' } });
  if (back.modifiedCount) log(`resumed ${back.modifiedCount} interrupted job(s)`);
  http.createServer((req, res) => handle(req, res).catch((e) => { log('request error', e.message); if (!res.headersSent) send(res, 500, { message: 'error' }); })).listen(C.port, () => log(`footage service on :${C.port} | enabled=${C.enabled} concurrency=${C.concurrency} daily=${C.dailyJobs}`));
  setInterval(() => void pump(), 15_000);
  setInterval(() => void cleanup().catch((e) => log('cleanup failed', e.message)), 3600_000);
  void pump();
  void cleanup().catch((e) => log('cleanup failed', e.message));
}

for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => {
  // children are left to die with the container; their jobs are 'running' and resume on the next start
  log(`${sig}: stopping (${running.size} job(s) will resume on restart)`);
  process.exit(0);
});

main().catch((e) => { console.error(e); process.exit(1); });
