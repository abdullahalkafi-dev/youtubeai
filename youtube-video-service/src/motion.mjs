// Small measurements on a footage piece: how much it moves and what its picture looks like (to find the same shot twice).
import { spawn } from 'node:child_process';

/** Run ffmpeg and keep the raw bytes it writes. */
const raw = (args) => new Promise((resolve) => {
  const p = spawn('ffmpeg', ['-v', 'error', '-nostdin', ...args, '-f', 'rawvideo', '-'], { windowsHide: true });
  const parts = []; p.stdout.on('data', (d) => parts.push(d)); p.stderr.on('data', () => {});
  const t = setTimeout(() => p.kill('SIGKILL'), 120_000);
  p.on('close', () => { clearTimeout(t); resolve(Buffer.concat(parts)); });
  p.on('error', () => { clearTimeout(t); resolve(Buffer.alloc(0)); });
});

const W = 96, H = 54;
/** One movement value per quarter second: the mean change between frames, with hard cuts held down (a cut is not movement). */
export async function motionOf(file, { from = 0, seconds = 0 } = {}) {
  const b = await raw(['-threads', '1', ...(from ? ['-ss', from.toFixed(2)] : []), ...(seconds ? ['-t', seconds.toFixed(2)] : []), '-i', file, '-an', '-vf', `fps=12,scale=${W}:${H},format=gray`]);
  const size = W * H, n = Math.floor(b.length / size); if (n < 2) return null;
  const d = [];
  for (let f = 1; f < n; f++) { let s = 0; for (let i = 0, a = f * size, z = a - size; i < size; i++) s += Math.abs(b[a + i] - b[z + i]); d.push(Math.min(40, s / size)); }
  const out = [];
  for (let i = 0; i < d.length; i += 3) { const v = d.slice(i, i + 3); out.push(+(v.reduce((x, y) => x + y, 0) / v.length).toFixed(2)); }
  return out;
}

/** 64-bit difference hash of the picture at one time, as 16 hex characters. */
export async function pictureHash(file, at = 0) {
  const b = await raw([...(at ? ['-ss', at.toFixed(2)] : []), '-i', file, '-frames:v', '1', '-vf', 'scale=9:8,format=gray']);
  if (b.length < 72) return '';
  let bits = 0n;
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) bits = (bits << 1n) | (b[y * 9 + x] > b[y * 9 + x + 1] ? 1n : 0n);
  return bits.toString(16).padStart(16, '0');
}

export function distance(a, b) {
  if (!a || !b) return 64;
  let v = BigInt('0x' + a) ^ BigInt('0x' + b), n = 0;
  while (v) { n += Number(v & 1n); v >>= 1n; }
  return n;
}

/** The same shot: both looked-at pictures nearly equal. Footage of one video may differ a little more than of two videos. */
export const samePicture = (a, b, sameVideo) => {
  const limit = sameVideo ? 10 : 4;
  return a.length === 2 && b.length === 2 && distance(a[0], b[0]) <= limit && distance(a[1], b[1]) <= limit;
};

/** The single shots of a clip that are long enough and not marked unusable, with what the earlier look said about each. */
export function shotsOf(seconds, cuts, looked = [], { min = 1.5, trim = 0.08 } = {}) {
  const edges = [...new Set([0, ...cuts, ...looked.flatMap((s) => [s.a, s.b]), seconds].map((t) => +Math.min(seconds, Math.max(0, t)).toFixed(2)))].sort((a, b) => a - b);
  const out = [];
  for (let i = 0; i + 1 < edges.length; i++) {
    const a = edges[i] + trim, b = edges[i + 1] - trim; if (b - a < min) continue;
    const mid = (a + b) / 2; const look = looked.find((s) => mid >= s.a && mid < s.b);
    if (look && look.usable === false) continue;
    out.push({ a: +a.toFixed(2), b: +b.toFixed(2), look: look || null });
  }
  return out;
}
