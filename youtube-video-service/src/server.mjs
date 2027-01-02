// Auto Video service: one finished video per script, one at a time (rendering is the heaviest work on the box).
//   GET    /api/video/health
//   GET    /api/video/jobs?channelId=              videos of this channel, newest first (owner or admin)
//   POST   /api/video/jobs {channelId, scriptId}   make a video from a Script-library entry of this channel
//   GET    /api/video/jobs/:id
//   DELETE /api/video/jobs/:id                     take it off the list (only hidden; a waiting one is cancelled)
//   GET    /api/video/files/:id/(video|captions|notes)?k=   k is a per-job signature (video tags cannot send a login)
// Login is the main app's own token. The queue is Mongo youtube_ai.video_jobs, so a restart resumes (run.mjs skips
// finished steps). Problems go to the job document and the log for the developer; the page only says it needs a look.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { parseScript } from './steps/script.mjs';

const env = process.env;
const C = {
  port: Number(env.PORT || 5006),
  enabled: (env.VIDEO_ENABLED || 'true') !== 'false',
  jwtSecret: env.JWT_SECRET || '',
  fileSecret: env.VIDEO_FILE_SECRET || `${env.JWT_SECRET || ''}::video-files`,
  runs: path.join(env.VIDEO_ROOT || '/vs', 'runs'),
  maxAttempts: 2,
};
const ID_RE = /^vj-\d{8}-[a-f0-9]{12}$/;
const STEP_TEXT = {
  script: 'Reading the script', cover: 'Finding footage for new names', plan: 'Planning the video', footage: 'Finding real footage', look: 'Watching the footage',
  choose: 'Choosing the moments with sound', voice: 'Recording the narration', place: 'Matching pictures to the words',
  edit: 'Putting it together', render: 'Making the video file', qa: 'Watching the finished video', deliver: 'Almost done',
};
const STEPS = Object.keys(STEP_TEXT);
const log = (...a) => console.log(new Date().toISOString(), ...a);
const jobDir = (id) => path.join(C.runs, id);
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };

let jobs, users, channels, scripts, ObjectId;
async function connect() {
  const mongo = await import('mongodb'); ObjectId = mongo.ObjectId;
  const client = await mongo.MongoClient.connect(env.MONGO_URI, { serverSelectionTimeoutMS: 10_000 });
  const db = client.db(env.MONGO_DB || 'youtube_ai');
  jobs = db.collection('video_jobs'); users = db.collection('users'); channels = db.collection('channels'); scripts = db.collection('scripts');
  await jobs.createIndex({ status: 1, createdAt: 1 });
  await jobs.createIndex({ channelId: 1, createdAt: -1 });
}

// ---------- login ----------
const b64json = (s) => JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));
export function verifyJwt(token, secret = C.jwtSecret, now = Date.now()) {
  const [h, p, s] = String(token || '').split('.');
  if (!h || !p || !s || !secret) return null;
  try {
    if (b64json(h).alg !== 'HS256') return null;
    const want = crypto.createHmac('sha256', secret).update(`${h}.${p}`).digest();
    const got = Buffer.from(s, 'base64url');
    if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return null;
    const payload = b64json(p);
    return payload.exp && payload.exp * 1000 < now ? null : payload;
  } catch { return null; }
}
const fileKey = (id) => crypto.createHmac('sha256', C.fileSecret).update(id).digest('base64url').slice(0, 32);
const sameKey = (a, b) => { const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || '')); return x.length === y.length && crypto.timingSafeEqual(x, y); };
class Refuse extends Error { constructor(code, message) { super(message); this.code = code; } }
async function login(req, channelId) {
  const auth = req.headers.authorization || '';
  const payload = verifyJwt(auth.startsWith('Bearer ') ? auth.slice(7) : '');
  const user = payload?.sub && ObjectId.isValid(payload.sub) ? await users.findOne({ _id: new ObjectId(payload.sub) }, { projection: { role: 1 } }) : null;
  if (!user) throw new Refuse(401, 'login');
  if (!ObjectId.isValid(String(channelId || ''))) throw new Refuse(404, 'not found');
  const ch = await channels.findOne({ _id: new ObjectId(String(channelId)) }, { projection: { userId: 1 } });
  if (!ch) throw new Refuse(404, 'not found');
  if (user.role !== 'ADMIN' && String(ch.userId) !== String(user._id)) throw new Refuse(403, 'not yours');
  return user;
}

/** What the page gets. A problem is never explained there; the reason stays in the job document. */
export function view(job, live = null, sign = fileKey) {
  const base = { id: job._id, title: job.title, scriptId: job.scriptId, createdAt: job.createdAt, finishedAt: job.finishedAt || null };
  if (job.status === 'queued') return { ...base, status: 'working', step: 0, steps: STEPS.length, stepText: 'Waiting to start' };
  if (job.status === 'running') return { ...base, status: 'working', step: Math.max(0, STEPS.indexOf(live?.step)), steps: STEPS.length, stepText: STEP_TEXT[live?.step] || 'Starting' };
  if (job.status !== 'done') return { ...base, status: 'held' };
  const f = (kind) => `/api/video/files/${job._id}/${kind}?k=${sign(job._id)}`;
  return { ...base, status: 'done', seconds: job.result.seconds, sizeMB: job.result.sizeMB, video: f('video'), captions: f('captions'), notes: f('notes') };
}
const show = (job) => view(job, job.status === 'running' ? readJson(path.join(jobDir(job._id), 'status.json')) : null);

// ---------- queue ----------
let child = null, busy = false;
async function pump() {
  if (busy || !C.enabled) return;
  busy = true;
  try {
    for (;;) {
      const job = await jobs.findOneAndUpdate({ status: 'queued' }, { $set: { status: 'running', startedAt: new Date() }, $inc: { attempts: 1 } }, { sort: { createdAt: 1 }, returnDocument: 'after' });
      if (!job) break;
      await runJob(job);
    }
  } catch (e) { log('queue:', e.message); } finally { busy = false; }
}
async function runJob(job) {
  const dir = jobDir(job._id); fs.mkdirSync(dir, { recursive: true });
  log(`[${job._id}] start (attempt ${job.attempts}) script=${job.scriptId}`);
  const out = fs.openSync(path.join(dir, 'run.out'), 'a');
  const code = await new Promise((resolve) => {
    child = spawn('node', ['src/run.mjs', job._id, '--script-id', job.scriptId], { env, stdio: ['ignore', out, out] });
    child.on('error', () => resolve(-1)); child.on('close', resolve);
  });
  child = null; fs.closeSync(out);
  const report = readJson(path.join(dir, 'report.json')); const done = readJson(path.join(dir, 'deliver.json'));
  const set = { cost: report?.cost || null, warnings: report?.warnings?.length || 0 };
  if (code === 0 && done) await jobs.updateOne({ _id: job._id }, { $set: { ...set, status: 'done', result: done, finishedAt: new Date() } });
  else if (report?.stopped !== 'cap' && job.attempts < C.maxAttempts) await jobs.updateOne({ _id: job._id }, { $set: { ...set, status: 'queued', lastError: report?.error || `exit ${code}` } });
  else await jobs.updateOne({ _id: job._id }, { $set: { ...set, status: 'failed', error: report?.error || `exit ${code}`, finishedAt: new Date() } });
  log(`[${job._id}] exit ${code} cost=${report?.cost?.usd ?? '-'} ${code ? report?.error || '' : ''}`);
}

// ---------- http ----------
const send = (res, code, body) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(body)); };
async function body(req) {
  let s = ''; for await (const c of req) { s += c; if (s.length > 20_000) throw new Refuse(413, 'too large'); }
  try { return s ? JSON.parse(s) : {}; } catch { throw new Refuse(400, 'bad request'); }
}
const TYPES = { video: 'video/mp4', captions: 'application/x-subrip; charset=utf-8', notes: 'text/plain; charset=utf-8' };
/** Byte range of a request: null = the whole file, false = impossible. */
export function range(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header || '');
  if (!m || (m[1] === '' && m[2] === '')) return null;
  const start = m[1] === '' ? Math.max(0, size - Number(m[2])) : Number(m[1]);
  const end = m[1] !== '' && m[2] !== '' ? Math.min(Number(m[2]), size - 1) : size - 1;
  return start > end ? false : { start, end };
}
function sendFile(req, res, file, kind, download) {
  const size = fs.statSync(file).size;
  const h = { 'Content-Type': TYPES[kind], 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, max-age=3600', ...(download ? { 'Content-Disposition': `attachment; filename="${path.basename(file)}"` } : {}) };
  const r = range(req.headers.range, size);
  if (r === false) { res.writeHead(416, { 'Content-Range': `bytes */${size}` }); return res.end(); }
  res.writeHead(r ? 206 : 200, { ...h, 'Content-Length': r ? r.end - r.start + 1 : size, ...(r ? { 'Content-Range': `bytes ${r.start}-${r.end}/${size}` } : {}) });
  if (req.method === 'HEAD') return res.end();
  const s = fs.createReadStream(file, r || {}); s.on('error', () => res.destroy()); res.on('close', () => s.destroy()); s.pipe(res);
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://x'); const p = url.pathname;
  if (p === '/api/video/health') return send(res, 200, { ok: true, enabled: C.enabled, working: !!child });
  if (p === '/api/video/jobs' && req.method === 'GET') {
    const channelId = url.searchParams.get('channelId'); await login(req, channelId);
    const list = await jobs.find({ channelId: String(channelId), hidden: { $ne: true } }).sort({ createdAt: -1 }).limit(50).toArray();
    return send(res, 200, { enabled: C.enabled, jobs: list.map(show) });
  }
  if (p === '/api/video/jobs' && req.method === 'POST') {
    const b = await body(req); const user = await login(req, b.channelId);
    if (!C.enabled) throw new Refuse(503, 'Making videos is paused right now. Try again later.');
    const script = ObjectId.isValid(String(b.scriptId || '')) ? await scripts.findOne({ _id: new ObjectId(String(b.scriptId)) }, { projection: { title: 1, channelId: 1, content: 1 } }) : null;
    if (!script || String(script.channelId) !== String(b.channelId)) throw new Refuse(404, 'Choose a script first.');
    const parsed = parseScript(script.content || '', { title: script.title || '' });
    if (parsed.kind !== 'narration' || !parsed.stats.units) throw new Refuse(400, 'This one is a bullet sheet. Choose a full script.');
    const same = await jobs.findOne({ scriptId: String(script._id), status: { $in: ['queued', 'running'] }, hidden: { $ne: true } });
    if (same) return send(res, 200, show(same));
    const doc = { _id: `vj-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${crypto.randomBytes(6).toString('hex')}`, status: 'queued', title: String(script.title || 'Video').slice(0, 200), scriptId: String(script._id), channelId: String(b.channelId), userId: String(user._id), attempts: 0, createdAt: new Date() };
    await jobs.insertOne(doc); log(`[${doc._id}] queued`); setImmediate(pump);
    return send(res, 201, show(doc));
  }
  let m = /^\/api\/video\/jobs\/([^/]+)$/.exec(p);
  if (m && ID_RE.test(m[1])) {
    const job = await jobs.findOne({ _id: m[1] }); if (!job) throw new Refuse(404, 'not found');
    await login(req, job.channelId);
    if (req.method === 'GET') return send(res, 200, show(job));
    if (req.method === 'DELETE') {
      await jobs.updateOne({ _id: job._id }, { $set: { hidden: true } });
      await jobs.updateOne({ _id: job._id, status: 'queued' }, { $set: { status: 'cancelled' } });
      return send(res, 200, { ok: true });
    }
  }
  m = /^\/api\/video\/files\/([^/]+)\/(video|captions|notes)$/.exec(p);
  if (m && ID_RE.test(m[1]) && ['GET', 'HEAD'].includes(req.method) && sameKey(url.searchParams.get('k'), fileKey(m[1]))) {
    const r = readJson(path.join(jobDir(m[1]), 'deliver.json')); const file = r && path.join(jobDir(m[1]), r[m[2]]);
    if (file && fs.existsSync(file)) return sendFile(req, res, file, m[2], !!url.searchParams.get('dl'));
  }
  throw new Refuse(404, 'not found');
}

/** Not on the website yet (switched off, no login secret): only the health check answers; jobs are run by hand with run.mjs. */
export const healthOnly = (c = C) => !c.enabled && !c.jwtSecret;

async function main() {
  if (healthOnly()) {
    http.createServer((req, res) => (req.url === '/api/video/health' ? send(res, 200, { ok: true, enabled: false, working: false }) : send(res, 503, { message: 'off' })))
      .listen(C.port, () => log(`video service on :${C.port} | health check only`));
    return;
  }
  if (!C.jwtSecret) throw new Error('JWT_SECRET missing');
  await connect();
  const back = await jobs.updateMany({ status: 'running' }, { $set: { status: 'queued' }, $inc: { attempts: -1 } });
  if (back.modifiedCount) log(`resumed ${back.modifiedCount} interrupted job(s)`);
  http.createServer((req, res) => handle(req, res).catch((e) => {
    if (!(e instanceof Refuse)) log('request error', e.message);
    if (res.headersSent) return res.destroy();
    send(res, e instanceof Refuse ? e.code : 500, { message: e instanceof Refuse ? e.message : 'error' });
  })).listen(C.port, () => log(`video service on :${C.port} | enabled=${C.enabled}`));
  setInterval(() => void pump(), 15_000); void pump();
}
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => process.exit(0));
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch((e) => { console.error(e.message); process.exit(1); });
