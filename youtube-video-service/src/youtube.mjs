// YouTube search and short downloads. Searching needs no login. A server address is often refused for a download
// ("confirm you're not a bot"): only then is the ONE shared login used (youtube_ai.reel_settings 'youtube-session', which
// only the reel service writes), as a temporary copy that is deleted afterwards. Cookies are never logged.
//   YTDLP       the downloader when it is not on the path, e.g. "python|-m|yt_dlp"
//   YT_LOGIN    "off" never uses the shared login
//   YT_LOGIN_MAX  downloads with the shared login in one job (default 60): the reels depend on that login
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { sh, sleep } from './lib.mjs';

const POT = '/etc/yt-dlp-pot.conf';
const REFUSED = /sign in to confirm|not a bot|login required|HTTP Error 429/i;

function ytdlp(args, timeoutMs) {
  const [bin, ...first] = (process.env.YTDLP || 'yt-dlp').split('|');
  return sh(bin, [...first, '--no-warnings', '--js-runtimes', 'node', ...(fs.existsSync(POT) ? ['--config-locations', POT] : []), ...args], { timeoutMs });
}

/** The reel service's format: AES-256-GCM, base64(iv 12 | tag 16 | ciphertext), key = sha256(secret). Decrypt only. */
export function decryptText(payload, secret) {
  const raw = Buffer.from(payload, 'base64');
  const d = crypto.createDecipheriv('aes-256-gcm', crypto.createHash('sha256').update(secret).digest(), raw.subarray(0, 12));
  d.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8');
}

async function sharedCookies() {
  const env = process.env;
  const secret = env.REEL_SECRET_KEY || (env.JWT_SECRET ? `${env.JWT_SECRET}::reel-secrets` : '');
  if (env.YT_LOGIN === 'off' || !secret || !env.MONGO_URI) return null;
  const { MongoClient } = await import('mongodb');
  const c = new MongoClient(env.MONGO_URI, { serverSelectionTimeoutMS: 5000 });
  try {
    await c.connect();
    const doc = await c.db(env.MONGO_DB || 'youtube_ai').collection('reel_settings').findOne({ key: 'youtube-session' });
    return doc?.value?.cookiesEnc ? decryptText(doc.value.cookiesEnc, secret) : null;
  } catch { return null; }
  finally { await c.close(); }
}

let needLogin = false; let withLogin = 0;
/** Runs one download without a login, and again with the shared one when YouTube refuses. */
async function asVisitorFirst(args, timeoutMs) {
  if (!needLogin) {
    const r = await ytdlp(['--no-cookies', ...args], timeoutMs);
    if (r.code === 0 || !REFUSED.test(r.err)) return r;
  }
  if (withLogin >= Number(process.env.YT_LOGIN_MAX || 60)) return { code: 1, err: 'ERROR: the login download limit of one video is reached' };
  const text = await sharedCookies();
  if (!text) return { code: 1, err: 'ERROR: YouTube asks for a login and none is available' };
  needLogin = true; withLogin++;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytc-'));
  try {
    const file = path.join(dir, 'cookies.txt'); fs.writeFileSync(file, text, { mode: 0o600 });
    return await ytdlp(['--cookies', file, ...args], timeoutMs);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

/** [{id, title, channel, seconds}] for a search. */
export async function search(query, n = 8) {
  const r = await ytdlp(['--no-cookies', `ytsearch${n}:${query}`, '--flat-playlist', '--dump-json'], 2 * 60_000);
  if (r.code !== 0 && !String(r.out || '').trim()) throw new Error('search failed: ' + String(r.err || '').slice(0, 160));
  const out = [];
  for (const line of String(r.out || '').split('\n').filter(Boolean)) {
    try { const v = JSON.parse(line); if (v.id) out.push({ id: v.id, title: String(v.title || ''), channel: v.channel || v.uploader || '', seconds: Number(v.duration) || 0 }); } catch { /* not a result line */ }
  }
  return out;
}

/** One stretch ("*20-50") of a video to <stem>.mp4, picture only, 480-720p. Returns null, or why it failed. */
export async function downloadPart(videoId, part, stem, tries = 3) {
  let why = '';
  // a stretch is read straight off YouTube's servers, which drop some reads: the next try usually gets it
  for (let i = 1; i <= tries; i++) {
    const r = await asVisitorFirst([`https://www.youtube.com/watch?v=${videoId}`, '--no-playlist', '--force-overwrites', '--download-sections', part, '-f', 'bv*[height<=720][height>=480][ext=mp4]/b[height<=720][height>=480]', '--remux-video', 'mp4', '-o', stem + '.%(ext)s'], 5 * 60_000);
    if (r.code === 0 && fs.existsSync(stem + '.mp4')) return null;
    why = String(r.err || '').split('\n').find((l) => l.startsWith('ERROR'))?.slice(0, 160) || 'no file';
    fs.rmSync(stem + '.mp4', { force: true });
    if (/unavailable|private|removed|copyright|not a bot|login|Requested format/i.test(why)) break;
    await sleep(4000 * i);
  }
  return why;
}
