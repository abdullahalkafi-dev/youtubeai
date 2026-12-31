// Our own storage (Cloudflare R2, S3 API): a video we downloaded once comes back from here instead of YouTube. Read only.
// Without the R2_* settings every call answers null and the caller goes on as before. No dependency: signed links (SigV4).
import crypto from 'node:crypto';
import fs from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const env = process.env;
export const r2On = () => !!(env.R2_ENDPOINT && env.R2_ACCESS_KEY_ID && env.R2_SECRET_ACCESS_KEY && env.R2_BUCKET_MEDIA);
export const sourceKey = (videoId, file = 'src.mp4') => `sources/youtube/v_${videoId}/${file}`;

const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const hmac = (k, s) => crypto.createHmac('sha256', k).update(s).digest();
/** A link to one private file that works for `seconds` (ffmpeg can seek in it, so a short piece needs no full download). */
export function r2Link(key, { method = 'GET', seconds = 6 * 3600, now = new Date() } = {}) {
  const base = new URL(env.R2_ENDPOINT); const at = now.toISOString().replace(/[-:]|\.\d{3}/g, ''); const day = at.slice(0, 8);
  const scope = `${day}/auto/s3/aws4_request`; const uri = `/${enc(env.R2_BUCKET_MEDIA)}/${key.split('/').map(enc).join('/')}`;
  const q = Object.entries({ 'X-Amz-Algorithm': 'AWS4-HMAC-SHA256', 'X-Amz-Credential': `${env.R2_ACCESS_KEY_ID}/${scope}`, 'X-Amz-Date': at, 'X-Amz-Expires': String(seconds), 'X-Amz-SignedHeaders': 'host' })
    .map(([k, v]) => `${enc(k)}=${enc(v)}`).sort().join('&');
  const text = ['AWS4-HMAC-SHA256', at, scope, crypto.createHash('sha256').update([method, uri, q, `host:${base.host}\n`, 'host', 'UNSIGNED-PAYLOAD'].join('\n')).digest('hex')].join('\n');
  const signing = ['auto', 's3', 'aws4_request'].reduce(hmac, hmac(`AWS4${env.R2_SECRET_ACCESS_KEY}`, day));
  return `${base.origin}${uri}?${q}&X-Amz-Signature=${crypto.createHmac('sha256', signing).update(text).digest('hex')}`;
}

/** Size in bytes, or null when we do not hold it (or storage does not answer). */
export async function r2Size(key) {
  if (!r2On()) return null;
  try { const r = await fetch(r2Link(key, { method: 'HEAD' }), { method: 'HEAD', signal: AbortSignal.timeout(15_000) }); return r.ok ? Number(r.headers.get('content-length')) : null; } catch { return null; }
}

/** Copy one stored file to `file`. True when it is there completely; never throws and never leaves half a file. */
export async function r2Fetch(key, file, { timeoutMs = 20 * 60_000 } = {}) {
  const size = await r2Size(key); if (!size) return false;
  const part = `${file}.r2part`;
  try {
    const r = await fetch(r2Link(key), { signal: AbortSignal.timeout(timeoutMs) }); if (!r.ok || !r.body) return false;
    await pipeline(Readable.fromWeb(r.body), fs.createWriteStream(part));
    if (fs.statSync(part).size !== size) throw new Error('incomplete');
    fs.renameSync(part, file); return true;
  } catch { fs.rmSync(part, { force: true }); return false; }
}
