// Footage service: runs the v3 footage engine (src/v3), one job per ask (from the Find Clips page, or the chat when on).
//   POST /api/footage/internal/jobs        backend only (x-footage-key): queue a job, returns {jobId}
//   GET  /api/footage/jobs?channelId=      Find Clips page: his asks on this channel, newest first (owner or admin)
//   POST /api/footage/jobs {channelId,ask} Find Clips page: a new ask (owner or admin)
//   GET  /api/footage/jobs/:id             the client's view (same login as the main app; owner or admin), with his marks
//   DELETE /api/footage/jobs/:id           take an ask off his list (kept in Mongo, only hidden)
//   POST /api/footage/jobs/:id/marks       {clipId, pick?, vote?, reason?}: star a clip, thumbs up/down (the feedback loop)
//   GET  /api/footage/picks?channelId=     his starred clips across asks
//   POST /api/footage/zip {items:[{jobId,clipId}]}  one zip of the chosen clips + sources.txt (same login)
//   GET  /api/footage/files/:id/<file>?k=  clip / poster / loop file; k is a per-job signature (video tags cannot send a login)
//   POST /api/footage/jobs/:id/more        "Find more": the same ask again, skipping the videos the first run used
//   GET/POST /api/footage/people?channelId=  the People page: people he follows, with their latest clips per tab
//   POST /api/footage/people/:id/ask {tab}   news | talking | background | court: a ready-made ask about that person
//   POST /api/footage/people/:id/photos      a photo of the person (the face check then confirms shots of them)
//   DELETE /api/footage/people/:id           remove a person from the list
//   GET  /api/footage/health
// The queue lives in Mongo youtube_ai.footage_jobs, so a restart resumes jobs (run.mjs skips finished steps).
// Problems are written to the job document (error, stopped) and the log for the developer; the client only ever sees
// "working", the clips, or a calm "no usable clips this time".
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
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
  merge: 'Joining the clips into one video',
  page: 'Almost done',
};

// ---------- Mongo ----------
let db, jobs, users, channels, marks, people;
async function connect() {
  const client = await MongoClient.connect(C.mongoUrl, { serverSelectionTimeoutMS: 10_000 });
  db = client.db(C.dbName);
  jobs = db.collection('footage_jobs');
  users = db.collection('users');
  channels = db.collection('channels');
  marks = db.collection('footage_marks');
  people = db.collection('footage_people');
  await jobs.createIndex({ status: 1, createdAt: 1 });
  await jobs.createIndex({ threadId: 1, createdAt: -1 });
  await jobs.createIndex({ channelId: 1, createdAt: -1 });
  await marks.createIndex({ userId: 1, jobId: 1, clipId: 1 }, { unique: true });
  await marks.createIndex({ channelId: 1, userId: 1, pick: 1 });
  await people.createIndex({ channelId: 1, key: 1 }, { unique: true });
  await jobs.createIndex({ channelId: 1, personId: 1, createdAt: -1 });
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

/** The logged-in user of this request (same JWT as the main app), or an HTTP code. */
async function whoIs(req) {
  const auth = req.headers.authorization || '';
  const payload = verifyJwt(auth.startsWith('Bearer ') ? auth.slice(7) : '');
  if (!payload?.sub || !ObjectId.isValid(payload.sub)) return 401;
  const user = await users.findOne({ _id: new ObjectId(payload.sub) }, { projection: { role: 1 } });
  return user || 401;
}
/** 0 when the user may use this channel's jobs (owner, or admin), else 403. */
async function ownsChannel(user, channelId) {
  if (user.role === 'ADMIN') return 0;
  if (!channelId || !ObjectId.isValid(String(channelId))) return 403;
  const ch = await channels.findOne({ _id: new ObjectId(String(channelId)) }, { projection: { userId: 1 } });
  return ch && String(ch.userId) === String(user._id) ? 0 : 403;
}
async function canSee(req, job) {
  const user = await whoIs(req);
  return user === 401 ? 401 : ownsChannel(user, job.channelId);
}

/** Queue one job. The same ask in the same chat / on the same channel within 3 minutes (double click, retry) is one job. */
async function queueJob({ ask, context = null, type = null, userId = null, channelId = null, threadId = null, source, personId = null, tab = null, moreOf = null, exclude = null }) {
  const dupWhere = threadId ? { threadId: String(threadId) } : { channelId: channelId ? String(channelId) : null, source, ...(moreOf ? { moreOf } : {}) };
  const dup = await jobs.findOne({ ...dupWhere, ask, createdAt: { $gt: new Date(Date.now() - 180_000) } });
  if (dup) return { id: dup._id, existing: true };
  const id = `fj-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${crypto.randomBytes(6).toString('hex')}`;
  await jobs.insertOne({
    _id: id, status: 'queued', ask, context: context ? String(context).slice(-6000) : null,
    type: ['words', 'news', 'broll', 'visuals', 'original'].includes(type) ? type : null,
    userId: userId ? String(userId) : null, channelId: channelId ? String(channelId) : null, threadId: threadId ? String(threadId) : null,
    source, attempts: 0, createdAt: new Date(),
    ...(personId ? { personId, tab } : {}), ...(moreOf ? { moreOf } : {}),
  });
  // "find more": the engine skips these videos (src/v3/job.mjs reads exclude.json)
  if (exclude?.length) { fs.mkdirSync(jobDir(id), { recursive: true }); fs.writeFileSync(path.join(jobDir(id), 'exclude.json'), JSON.stringify(exclude)); }
  log(`[${id}] queued from ${source}${threadId ? ' thread ' + threadId : ''}`);
  setImmediate(pump);
  return { id, existing: false };
}

// ---------- the client's view of a job ----------
function liveStatus(id) {
  const st = readJson(path.join(jobDir(id), 'status.json'));
  const type = readJson(path.join(jobDir(id), 'research.json'))?.type || null;
  // the engine's own progress words ("scanned 6/12 videos, 15 shots"): plain enough for the client, never an error
  const detail = st?.progress && st.progress !== 'starting' && !/error|fail|warn/i.test(st.progress) ? String(st.progress).slice(0, 90) : null;
  return { step: st?.step || null, type, detail };
}

function view(job) {
  const sign = (f) => (f ? `/api/footage/files/${job._id}/${f}?k=${fileKey(job._id)}` : null);
  const base = { id: job._id, status: job.status, createdAt: job.createdAt, finishedAt: job.finishedAt || null, ask: job.ask, moreOf: job.moreOf || null, personId: job.personId || null, tab: job.tab || null };
  if (job.status === 'queued' || job.status === 'running') {
    const live = job.status === 'running' ? liveStatus(job._id) : { step: null, type: job.type || null };
    return { ...base, status: 'working', step: live.step, stepText: live.step ? STEP_TEXT[live.step] || 'Working' : 'Waiting to start', detail: live.detail || null, type: live.type || job.type || null };
  }
  const r = job.result;
  if (job.status === 'done' && r && r.shown > 0) {
    const expired = !!job.expired;
    const clip = (c) => ({ ...c, file: expired ? null : sign(c.file), poster: expired ? null : sign(c.poster), link: `https://youtu.be/${c.videoId}${c.start ? `?t=${c.start}` : ''}` });
    return {
      ...base, status: 'done', type: r.type, lead: r.lead, subject: r.subject || null, people: r.people || [], note: r.note, expired, shown: r.shown, strong: r.strong,
      loop: r.loop && !expired ? { ...r.loop, file: sign(r.loop.file) } : null,
      sections: (r.sections || []).map((s) => ({ ...s, clips: s.clips.map(clip) })),
      source: r.source, originals: r.originals || [],
    };
  }
  return { ...base, status: 'empty', type: r?.type || job.type || null, note: r?.note || null };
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
          await splitBackground(job);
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

/** One message that asked for talking clips AND a background video: the background runs as its own request. */
async function splitBackground(job) {
  const r = readJson(path.join(jobDir(job._id), 'research.json'));
  if (job.type || job.moreOf || !r?.parse?.also_background || !['words', 'news'].includes(r.type)) return;
  const q = await queueJob({ ask: job.ask, context: job.context, type: 'broll', userId: job.userId, channelId: job.channelId, threadId: job.threadId, source: job.source === 'chat' ? 'chat' : 'clips-page' })
    .catch((e) => { log(`[${job._id}] background split failed`, e.message); return null; });
  if (q) log(`[${job._id}] background video queued as ${q.id}`);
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

const TYPES = ['words', 'news', 'broll', 'visuals', 'original'];
const mmss = (t) => { t = Math.max(0, Math.round(t)); return `${Math.floor(t / 60)}-${String(t % 60).padStart(2, '0')}`; };

/** The signed view of a clip of a finished job (same shape the page gets), or null. */
function clipOf(job, clipId) {
  if (!job || job.expired || job.status !== 'done') return null;
  const v = view(job);
  for (const sec of v.sections || []) for (const c of sec.clips) if (c.id === clipId) return c;
  return null;
}

/** Streams a store-only zip (mp4 is already compressed): no temp file, no dependency. Files up to 4 GB each. */
async function sendZip(res, files, zipName) {
  res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="${zipName}"`, 'Cache-Control': 'no-store' });
  let offset = 0;
  const write = async (buf) => { offset += buf.length; if (!res.write(buf)) await new Promise((r) => res.once('drain', r)); };
  const d = new Date();
  const dosTime = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const dosDate = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  const central = [];
  for (const f of files) {
    const name = Buffer.from(f.name, 'utf8');
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(20, 4); head.writeUInt16LE(0x0808, 6); head.writeUInt16LE(0, 8);
    head.writeUInt16LE(dosTime, 10); head.writeUInt16LE(dosDate, 12); head.writeUInt16LE(name.length, 26);
    const at = offset;
    await write(head); await write(name);
    let crc = 0; let size = 0;
    if (f.buffer) { crc = zlib.crc32(f.buffer); size = f.buffer.length; await write(f.buffer); }
    else for await (const chunk of fs.createReadStream(f.path)) { crc = zlib.crc32(chunk, crc); size += chunk.length; await write(chunk); }
    const desc = Buffer.alloc(16);
    desc.writeUInt32LE(0x08074b50, 0); desc.writeUInt32LE(crc, 4); desc.writeUInt32LE(size, 8); desc.writeUInt32LE(size, 12);
    await write(desc);
    central.push({ name, crc, size, at });
  }
  const cdStart = offset;
  for (const c of central) {
    const h = Buffer.alloc(46);
    h.writeUInt32LE(0x02014b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(20, 6); h.writeUInt16LE(0x0808, 8); h.writeUInt16LE(0, 10);
    h.writeUInt16LE(dosTime, 12); h.writeUInt16LE(dosDate, 14); h.writeUInt32LE(c.crc, 16); h.writeUInt32LE(c.size, 20); h.writeUInt32LE(c.size, 24);
    h.writeUInt16LE(c.name.length, 28); h.writeUInt32LE(c.at, 42);
    await write(h); await write(c.name);
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(central.length, 8); end.writeUInt16LE(central.length, 10);
  end.writeUInt32LE(offset - cdStart, 12); end.writeUInt32LE(cdStart, 16);
  res.end(end);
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

const keyOf = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/ /g, '_');
// the People page: one ready-made ask per tab. The words are what he would say himself and are lab-tested (Dec 12): a stricter
// background ask ("arriving and leaving court, newest first") made the judge reject most shots (0-1 best matches instead of 10).
const TABS = {
  news: { label: 'Latest news', type: 'news', ask: (n) => `Give me the news reports on ${n}. The latest first.` },
  talking: { label: 'Talking', type: 'words', ask: (n) => `Clips of ${n} talking in their own words: interviews, podcasts and statements.` },
  background: { label: 'Background', type: 'broll', ask: (n) => `I need background footage of ${n}. Clips of them in court, walking in, and anything from their life before. Short clean shots to play behind me.` },
  court: { label: 'Court & police', type: 'news', ask: (n) => `Court, police and jail video about ${n}: the arrest, court hearings, bodycam and surveillance footage. Not commentary.` },
};
const PHOTO_LIMIT = 8;
const run = (cmd, args, ms = 120_000) => new Promise((resolve) => { const p = spawn(cmd, args, { cwd: '/lab' }); let out = ''; p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { out += d; }); const t = setTimeout(() => p.kill('SIGKILL'), ms); p.on('close', (code) => { clearTimeout(t); resolve({ code, out }); }); });
const personView = (p, tabJobs) => ({ id: p._id, name: p.name, photos: p.photos || 0, createdAt: p.createdAt, tabs: Object.fromEntries(Object.keys(TABS).map((t) => { const j = tabJobs?.get(t); if (!j) return [t, null]; const v = view(j); return [t, { jobId: j._id, status: v.status, stepText: v.stepText || null, shown: v.shown || 0, strong: v.strong || 0, createdAt: j.createdAt, finishedAt: j.finishedAt || null }]; })) });
async function personOf(req, res) {
  const m = /^\/api\/footage\/people\/(fp-[a-f0-9]{12})/.exec(new URL(req.url, 'http://x').pathname);
  const person = m && await people.findOne({ _id: m[1], hidden: { $ne: true } });
  if (!person) { send(res, 404, { message: 'not found' }); return null; }
  const user = await whoIs(req);
  if (user === 401) { send(res, 401, { message: 'login' }); return null; }
  if (await ownsChannel(user, person.channelId)) { send(res, 403, { message: 'not yours' }); return null; }
  return { person, user };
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
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, DELETE, OPTIONS');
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
    const q = await queueJob({ ask, context: b.context, type: b.type, userId: b.userId, channelId: b.channelId, threadId: b.threadId, source: 'chat' });
    return send(res, q.existing ? 200 : 201, { jobId: q.id, ...(q.existing ? { existing: true } : {}) });
  }

  // the Find Clips page: his asks on this channel, and a new ask
  if (p === '/api/footage/jobs') {
    const user = await whoIs(req);
    if (user === 401) return send(res, 401, { message: 'login' });
    if (req.method === 'GET') {
      const channelId = url.searchParams.get('channelId');
      const denied = await ownsChannel(user, channelId);
      if (denied) return send(res, denied, { message: 'not yours' });
      const list = await jobs.find({ channelId: String(channelId), hidden: { $ne: true } }).sort({ createdAt: -1 }).limit(100).toArray();
      return send(res, 200, { enabled: C.enabled, jobs: list.map((j) => { const v = view(j); return { id: v.id, ask: v.ask, moreOf: v.moreOf, personId: v.personId, tab: v.tab, status: v.status, stepText: v.stepText || null, detail: v.detail || null, type: v.type || null, shown: v.shown || 0, strong: v.strong || 0, createdAt: v.createdAt, finishedAt: v.finishedAt }; }) });
    }
    if (req.method === 'POST') {
      const b = await body(req);
      const denied = await ownsChannel(user, b.channelId);
      if (denied) return send(res, denied, { message: 'not yours' });
      if (!C.enabled) return send(res, 503, { message: 'Finding clips is paused right now. Try again later.' });
      const ask = String(b.ask || '').trim().slice(0, 4000);
      if (ask.length < 3) return send(res, 400, { message: 'Tell it what clips you need.' });
      const q = await queueJob({ ask, type: TYPES.includes(b.type) ? b.type : null, userId: user._id, channelId: b.channelId, source: 'clips-page' });
      return send(res, q.existing ? 200 : 201, view(await jobs.findOne({ _id: q.id })));
    }
  }

  let m = /^\/api\/footage\/jobs\/([^/]+)$/.exec(p);
  if (m && req.method === 'GET') {
    if (!ID_RE.test(m[1])) return send(res, 404, { message: 'not found' });
    const job = await jobs.findOne({ _id: m[1] });
    if (!job) return send(res, 404, { message: 'not found' });
    const user = await whoIs(req);
    if (user === 401) return send(res, 401, { message: 'login' });
    const denied = await ownsChannel(user, job.channelId);
    if (denied) return send(res, denied, { message: 'not yours' });
    const mine = await marks.find({ userId: String(user._id), jobId: job._id }).toArray();
    return send(res, 200, { ...view(job), marks: Object.fromEntries(mine.map((x) => [x.clipId, { pick: !!x.pick, vote: x.vote || null, reason: x.reason || null }])) });
  }
  if (m && req.method === 'DELETE') {
    if (!ID_RE.test(m[1])) return send(res, 404, { message: 'not found' });
    const job = await jobs.findOne({ _id: m[1] });
    if (!job) return send(res, 404, { message: 'not found' });
    const denied = await canSee(req, job);
    if (denied) return send(res, denied, { message: denied === 401 ? 'login' : 'not yours' });
    await jobs.updateOne({ _id: job._id }, { $set: { hidden: true, hiddenAt: new Date() } });
    return send(res, 200, { ok: true });
  }

  // star / thumbs on one clip (the feedback the developer reads to improve the finder)
  m = /^\/api\/footage\/jobs\/([^/]+)\/marks$/.exec(p);
  if (m && req.method === 'POST') {
    if (!ID_RE.test(m[1])) return send(res, 404, { message: 'not found' });
    const job = await jobs.findOne({ _id: m[1] });
    if (!job) return send(res, 404, { message: 'not found' });
    const user = await whoIs(req);
    if (user === 401) return send(res, 401, { message: 'login' });
    const denied = await ownsChannel(user, job.channelId);
    if (denied) return send(res, denied, { message: 'not yours' });
    const b = await body(req);
    const clipId = String(b.clipId || '');
    if (!/^[a-z0-9_]{2,12}$/.test(clipId) || !clipOf(job, clipId)) return send(res, 404, { message: 'no such clip' });
    const set = { channelId: job.channelId, updatedAt: new Date() };
    if (typeof b.pick === 'boolean') set.pick = b.pick;
    if (b.vote === 'up' || b.vote === 'down' || b.vote === null) set.vote = b.vote;
    if (typeof b.reason === 'string') set.reason = b.reason.slice(0, 80);
    if (b.vote !== 'down' && b.vote !== undefined) set.reason = null;
    await marks.updateOne({ userId: String(user._id), jobId: job._id, clipId }, { $set: set, $setOnInsert: { createdAt: new Date(), type: job.result?.type || null } }, { upsert: true });
    return send(res, 200, { ok: true });
  }

  if (p === '/api/footage/picks' && req.method === 'GET') {
    const user = await whoIs(req);
    if (user === 401) return send(res, 401, { message: 'login' });
    const channelId = url.searchParams.get('channelId');
    const denied = await ownsChannel(user, channelId);
    if (denied) return send(res, denied, { message: 'not yours' });
    const picked = await marks.find({ userId: String(user._id), channelId: String(channelId), pick: true }).sort({ updatedAt: -1 }).limit(200).toArray();
    const jobsById = new Map((await jobs.find({ _id: { $in: [...new Set(picked.map((x) => x.jobId))] } }).toArray()).map((j) => [j._id, j]));
    const out = [];
    for (const x of picked) { const j = jobsById.get(x.jobId); const clip = clipOf(j, x.clipId); if (clip) out.push({ jobId: x.jobId, ask: j.ask, clip }); }
    return send(res, 200, { picks: out });
  }

  // one zip of chosen clips (from one or several asks): the files + sources.txt with the YouTube links
  if (p === '/api/footage/zip' && req.method === 'POST') {
    const user = await whoIs(req);
    if (user === 401) return send(res, 401, { message: 'login' });
    const b = await body(req);
    const items = (Array.isArray(b.items) ? b.items : []).slice(0, 40);
    if (!items.length) return send(res, 400, { message: 'Choose at least one clip.' });
    const files = []; const lines = []; const used = new Set(); let total = 0;
    const cache = new Map();
    for (const it of items) {
      const id = String(it.jobId || '');
      if (!ID_RE.test(id)) continue;
      if (!cache.has(id)) cache.set(id, await jobs.findOne({ _id: id }));
      const job = cache.get(id);
      if (!job || (await ownsChannel(user, job.channelId))) continue;
      const clip = clipOf(job, String(it.clipId || ''));
      const rel = clip && (job.result?.sections || []).flatMap((s) => s.clips).find((c) => c.id === clip.id)?.file;
      if (!rel || !FILE_RE.test(rel)) continue;
      const file = path.join(jobDir(id), rel);
      if (!fs.existsSync(file)) continue;
      total += fs.statSync(file).size;
      let name = `${String(files.length + 1).padStart(2, '0')}-${safeName(clip.title).slice(0, 45)}-${mmss(clip.start)}.mp4`;
      while (used.has(name)) name = '1' + name;
      used.add(name);
      files.push({ name, path: file });
      lines.push(`${name}\n  ${clip.title} (${clip.channel}, ${clip.age})\n  ${clip.link}\n`);
    }
    if (!files.length) return send(res, 404, { message: 'Those clips are no longer available.' });
    if (total > 1.5e9) return send(res, 413, { message: 'That is too much to zip at once. Choose fewer clips.' });
    files.push({ name: 'sources.txt', buffer: Buffer.from(`Where each clip comes from (credit the channel when you use it):\n\n${lines.join('\n')}`, 'utf8') });
    return sendZip(res, files, `clips-${new Date().toISOString().slice(0, 10)}.zip`);
  }

  // "Find more": the same ask, skipping the videos the first run used (and wider lists)
  m = /^\/api\/footage\/jobs\/([^/]+)\/more$/.exec(p);
  if (m && req.method === 'POST') {
    if (!ID_RE.test(m[1])) return send(res, 404, { message: 'not found' });
    const job = await jobs.findOne({ _id: m[1] });
    if (!job) return send(res, 404, { message: 'not found' });
    const user = await whoIs(req);
    if (user === 401) return send(res, 401, { message: 'login' });
    const denied = await ownsChannel(user, job.channelId);
    if (denied) return send(res, denied, { message: 'not yours' });
    if (!C.enabled) return send(res, 503, { message: 'Finding clips is paused right now. Try again later.' });
    const type = job.result?.type || job.type;
    if (job.status === 'queued' || job.status === 'running') return send(res, 409, { message: 'This ask is still working.' });
    if (type === 'original') return send(res, 400, { message: 'There is nothing more to find for an original: the list above is every likely upload.' });
    const research = job.expired ? null : readJson(path.join(jobDir(job._id), 'research.json'));
    if (!research?.readList) return send(res, 410, { message: 'Those results are too old to extend. Ask again.' });
    const used = [...new Set([...(readJson(path.join(jobDir(job._id), 'exclude.json')) || []), ...research.readList.map((v) => v.videoId)])];
    const q = await queueJob({ ask: job.ask, context: job.context, type, userId: user._id, channelId: job.channelId, source: 'clips-more', moreOf: job._id, personId: job.personId, tab: job.tab, exclude: used });
    return send(res, q.existing ? 200 : 201, view(await jobs.findOne({ _id: q.id })));
  }

  // ---------- People ----------
  if (p === '/api/footage/people') {
    const user = await whoIs(req);
    if (user === 401) return send(res, 401, { message: 'login' });
    if (req.method === 'GET') {
      const channelId = url.searchParams.get('channelId');
      const denied = await ownsChannel(user, channelId);
      if (denied) return send(res, denied, { message: 'not yours' });
      const list = await people.find({ channelId: String(channelId), hidden: { $ne: true } }).sort({ createdAt: -1 }).limit(100).toArray();
      const js = list.length ? await jobs.find({ channelId: String(channelId), personId: { $in: list.map((x) => x._id) }, hidden: { $ne: true }, moreOf: { $exists: false } }).sort({ createdAt: -1 }).limit(600).toArray() : [];
      const byPerson = new Map();
      for (const j of js) { const m1 = byPerson.get(j.personId) || new Map(); if (!m1.has(j.tab)) m1.set(j.tab, j); byPerson.set(j.personId, m1); }
      // names he could add: the people his earlier asks were about
      const known = new Set(list.map((x) => x.key));
      const seen = await jobs.find({ channelId: String(channelId), status: 'done', 'result.people.0': { $exists: true } }).sort({ createdAt: -1 }).limit(150).project({ 'result.people': 1 }).toArray();
      const suggestions = [...new Set(seen.flatMap((j) => j.result?.people || []).filter((n) => n && !known.has(keyOf(n))))].slice(0, 30);
      return send(res, 200, { enabled: C.enabled, people: list.map((x) => personView(x, byPerson.get(x._id))), suggestions, tabs: Object.fromEntries(Object.entries(TABS).map(([k, v]) => [k, v.label])) });
    }
    if (req.method === 'POST') {
      const b = await body(req);
      const denied = await ownsChannel(user, b.channelId);
      if (denied) return send(res, denied, { message: 'not yours' });
      const name = String(b.name || '').replace(/\s+/g, ' ').trim().slice(0, 60);
      const key = keyOf(name);
      if (name.length < 2 || key.length < 2) return send(res, 400, { message: 'Type the name of the person.' });
      const have = await people.findOne({ channelId: String(b.channelId), key });
      if (have && !have.hidden) return send(res, 200, personView(have, null));
      if (have) { await people.updateOne({ _id: have._id }, { $set: { hidden: false, name } }); return send(res, 200, personView({ ...have, name }, null)); }
      const doc = { _id: `fp-${crypto.randomBytes(6).toString('hex')}`, channelId: String(b.channelId), userId: String(user._id), name, key, photos: 0, createdAt: new Date() };
      await people.insertOne(doc);
      return send(res, 201, personView(doc, null));
    }
  }
  m = /^\/api\/footage\/people\/(fp-[a-f0-9]{12})(\/ask|\/photos)?$/.exec(p);
  if (m && req.method === 'DELETE' && !m[2]) {
    const got = await personOf(req, res); if (!got) return;
    // photos he uploaded stop counting: their face data goes, and the picture files with it
    if (got.person.photos > 0) { await run('python3', ['/lab/face/face.py', 'unref', got.person.key, String(got.person.photos)]); fs.rmSync(path.join('/lab/work/people', got.person.key), { recursive: true, force: true }); }
    await people.updateOne({ _id: got.person._id }, { $set: { hidden: true, hiddenAt: new Date(), photos: 0 } });
    return send(res, 200, { ok: true });
  }
  if (m && m[2] === '/ask' && req.method === 'POST') {
    const got = await personOf(req, res); if (!got) return;
    if (!C.enabled) return send(res, 503, { message: 'Finding clips is paused right now. Try again later.' });
    const tab = TABS[String((await body(req)).tab || '')];
    if (!tab) return send(res, 400, { message: 'Choose what you want about this person.' });
    const tabKey = Object.keys(TABS).find((k) => TABS[k] === tab);
    const busy = await jobs.findOne({ personId: got.person._id, tab: tabKey, status: { $in: ['queued', 'running'] } });
    if (busy) return send(res, 200, view(busy));
    const q = await queueJob({ ask: tab.ask(got.person.name), type: tab.type, userId: got.user._id, channelId: got.person.channelId, source: 'people', personId: got.person._id, tab: tabKey });
    return send(res, q.existing ? 200 : 201, view(await jobs.findOne({ _id: q.id })));
  }
  // a photo of the person: the face check uses it to confirm shots of them (needs a big, clear, front-facing face)
  if (m && m[2] === '/photos' && req.method === 'POST') {
    const got = await personOf(req, res); if (!got) return;
    const person = got.person;
    if ((person.photos || 0) >= PHOTO_LIMIT) return send(res, 400, { message: `That is enough photos (${PHOTO_LIMIT}). Remove the person and add them again to start over.` });
    const b = await body(req, 9_000_000);
    const mt = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(b.image || ''));
    if (!mt) return send(res, 400, { message: 'Use a JPG, PNG or WEBP photo.' });
    const buf = Buffer.from(mt[2], 'base64');
    if (buf.length < 5_000 || buf.length > 6_000_000) return send(res, 400, { message: 'The photo is too small or too big (up to 6 MB).' });
    const dir = path.join('/lab/work/people', person.key); fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${Date.now()}.${mt[1] === 'jpeg' ? 'jpg' : mt[1]}`);
    fs.writeFileSync(file, buf);
    const r = await run('python3', ['/lab/face/face.py', 'ref', person.key, file]);
    if (!/added 1/.test(r.out)) { fs.rmSync(file, { force: true }); log(`[people ${person._id}] photo refused: ${r.out.slice(-120).replace(/\n/g, ' ')}`); return send(res, 422, { message: 'No clear face found in that photo. Use one where the face is big and looks at the camera.' }); }
    await people.updateOne({ _id: person._id }, { $inc: { photos: 1 } });
    return send(res, 200, { ok: true, photos: (person.photos || 0) + 1 });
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
  http.createServer((req, res) => handle(req, res).catch((e) => { log('request error', e.message); if (!res.headersSent) send(res, 500, { message: 'error' }); })).listen(C.port, () => log(`footage service on :${C.port} | enabled=${C.enabled} concurrency=${C.concurrency}`));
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
