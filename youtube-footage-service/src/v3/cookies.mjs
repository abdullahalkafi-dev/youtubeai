// ONE YouTube login for every live service (decision 2026-12-18). The reel service owns it: the client uploads cookies in the website
// (Reels -> YouTube session) or a developer runs `node dist/cli/reel-cli.js cookies:import <file>` in the reel worker; it is stored
// encrypted in youtube_ai.reel_settings {key:'youtube-session'}. Reels, the podcast service and Find Clips all read that one copy,
// so replacing it once fixes all three. Only the reel service ever writes it: here each yt-dlp call gets its own temporary copy and
// whatever yt-dlp writes back into that copy is thrown away (two writers would overwrite each other and break the login).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { CFG } from './lib.mjs';

/** The key the reel service encrypts with: REEL_SECRET_KEY, else derived from JWT_SECRET (same rule as the reel and podcast services). */
export function secretKey(env = process.env) {
  if (env.REEL_SECRET_KEY) return env.REEL_SECRET_KEY;
  if (env.JWT_SECRET) return `${env.JWT_SECRET}::reel-secrets`;
  return null;
}

/** AES-256-GCM, base64(iv 12 | tag 16 | ciphertext), key = sha256(secret): the reel service's format. Decrypt only. */
export function decryptText(payload, secret) {
  const raw = Buffer.from(payload, 'base64');
  const key = crypto.createHash('sha256').update(secret).digest();
  const d = crypto.createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
  d.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8');
}

let client = null;
let warned = '';
const warnOnce = (msg) => { if (msg !== warned) { warned = msg; console.error(`[cookies] ${msg}`); } };

/** The shared cookies text, or null (no session stored, no key, Mongo down). Read fresh on every call so a new upload counts at once. */
export async function sharedCookies() {
  const secret = secretKey();
  if (!secret) { warnOnce('no REEL_SECRET_KEY/JWT_SECRET: downloading without the shared YouTube login'); return null; }
  try {
    if (!client) { const { MongoClient } = await import('mongodb'); client = await MongoClient.connect(CFG.mongoUrl, { serverSelectionTimeoutMS: 4000 }); }
    const doc = await client.db(CFG.mongoDb).collection('reel_settings').findOne({ key: 'youtube-session' });
    const enc = doc?.value?.cookiesEnc;
    if (!enc) { warnOnce('no YouTube session stored yet (upload cookies in the website: Reels -> YouTube session)'); return null; }
    return decryptText(enc, secret);
  } catch (e) {
    warnOnce(`could not read the shared YouTube login: ${String(e.message).slice(0, 120)}`);
    return null;
  }
}

/**
 * Runs fn(args) where args are the yt-dlp cookie arguments (['--cookies', tmpFile] or [] without a login). The temporary file is
 * deleted afterwards, together with anything yt-dlp wrote into it.
 */
export async function withSharedCookies(fn) {
  const text = await sharedCookies();
  if (!text) return fn([]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytc-'));
  const file = path.join(dir, 'cookies.txt');
  fs.writeFileSync(file, text, { mode: 0o600 });
  try {
    return await fn(['--cookies', file]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
