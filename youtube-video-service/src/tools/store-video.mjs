// Send a finished video from this PC to storage, with one clear name: videos/<date>_<title>_<version>.mp4
//   node src/tools/store-video.mjs <file.mp4> 2026-12-31_lil-durk_v1
// Keys: .env.r2 in the project root (git-ignored). A name that is already used is never overwritten.
import fs from 'node:fs';
import path from 'node:path';
import https from 'node:https';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream/promises';
import { r2Link, r2Size } from '../r2.mjs';

const envFile = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../.env.r2');
if (fs.existsSync(envFile)) for (const l of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) { const m = /^(R2_\w+)=(.*)$/.exec(l); if (m) process.env[m[1]] ??= m[2]; }
const [file, name] = process.argv.slice(2);
if (!file || !/^\d{4}-\d\d-\d\d_[a-z0-9-]+_v\d+[a-z0-9-]*$/.test(name || '')) { console.error('use: store-video.mjs <file.mp4> 2026-12-31_lil-durk_v1'); process.exit(1); }
const key = `videos/${name}${path.extname(file).toLowerCase()}`; const size = fs.statSync(file).size;
const held = await r2Size(key);
if (held) { console.log(held === size ? `already stored: ${key}` : `NOT stored: ${key} exists with another size, use a new version name`); process.exit(held === size ? 0 : 1); }
await new Promise((resolve, reject) => {
  const req = https.request(r2Link(key, { method: 'PUT' }), { method: 'PUT', headers: { 'Content-Length': size } }, (res) => { res.resume(); res.on('end', () => (res.statusCode === 200 ? resolve() : reject(new Error(`HTTP ${res.statusCode}`)))); });
  req.on('error', reject); pipeline(fs.createReadStream(file), req).catch(reject);
});
if (await r2Size(key) !== size) throw new Error('the stored size is wrong');
console.log(`stored: ${key} (${Math.round(size / 1e6)} MB)`);
