// Our own background beats and sound effects, computed here: no licence, no cost, the same result every time.
//   node src/tools/make-sounds.mjs /vs/work
// Writes <dir>/music/1-crime.wav ... 4-aftermath.wav (one mood per pair of sections) and <dir>/sfx/{hit,whoosh,riser,door}.wav.
import fs from 'node:fs';
import path from 'node:path';
import { wavHeader } from '../render/wav.mjs';

const R = 44100, TAU = Math.PI * 2;
let seed = 7;
const noise = () => { seed = (seed * 16807) % 2147483647; return (seed / 2147483647) * 2 - 1; };
const hz = (midi) => 440 * 2 ** ((midi - 69) / 12);
const buf = (seconds) => new Float32Array(Math.round(seconds * R));
/** Add a sound that lasts `len` seconds at `at`; f(t) gives the sample. Wraps round the end, so a beat loops cleanly. */
function add(out, at, len, f, gain = 1) {
  const from = Math.round(at * R);
  for (let i = 0; i < len * R; i++) out[(from + i) % out.length] += f(i / R) * gain;
}
/** One-pole low-pass, to take the edge off. */
const soft = (cut) => { let y = 0; const a = 1 - Math.exp((-TAU * cut) / R); return (x) => (y += a * (x - y)); };
const env = (t, len, attack = 0.005, release = 0.05) => Math.min(1, t / attack, Math.max(0, (len - t) / release));

const kick = (t) => Math.sin(TAU * (48 * t + (110 / 30) * (1 - Math.exp(-30 * t)))) * Math.exp(-7 * t);
const bass = (midi, len) => { const f = hz(midi); return (t) => Math.tanh(2.2 * Math.sin(TAU * f * t + 1.6 * Math.exp(-18 * t))) * env(t, len, 0.008, 0.12) * Math.exp(-0.7 * t); };
const clap = () => { const lp = soft(2600), hp = soft(700); return (t) => { const n = noise(); return (lp(n) - hp(n)) * Math.exp(-16 * t) * (t < 0.03 ? 1 + Math.sin(TAU * 90 * t) : 1); }; };
const hat = () => { const hp = soft(6000); return (t) => { const n = noise(); return (n - hp(n)) * Math.exp(-70 * t); }; };
const key = (midi) => { const f = hz(midi); const lp = soft(1400); const tri = (t) => 1 - 4 * Math.abs(((f * t + 0.25) % 1) - 0.5); return (t) => lp(0.75 * tri(t) + 0.25 * Math.sin(TAU * f * t)) * Math.min(1, t / 0.008) * Math.exp(-5 * t); };
function pad(midis, len) {
  const lp = soft(620); const saw = (f, t) => 2 * ((f * t) % 1) - 1;
  return (t) => lp(midis.reduce((a, m) => a + saw(hz(m) * 0.9965, t) + saw(hz(m), t) + saw(hz(m) * 1.0035, t), 0) / (midis.length * 3)) * env(t, len, 0.5, 1.5);
}

// bass root and chord per bar, a sparse melody (eighth step, note) over two bars, and how busy the drums are
const BEDS = {
  '1-crime': { bpm: 72, roots: [33, 33, 29, 31], chords: [[57, 60, 64], [57, 60, 64], [53, 57, 60], [55, 58, 62]], tune: [[0, 76], [3, 72], [6, 71], [8, 72], [13, 69]], drums: 1 },
  '2-suspense': { bpm: 76, roots: [31, 31, 27, 29], chords: [[55, 58, 62], [55, 58, 62], [51, 55, 58], [53, 56, 60]], tune: [[0, 74], [2, 74], [5, 70], [10, 67], [12, 68]], drums: 1 },
  '3-danger': { bpm: 82, roots: [28, 28, 29, 28], chords: [[52, 55, 59], [52, 55, 59], [53, 57, 60], [52, 55, 58]], tune: [[0, 64], [4, 65], [8, 64], [11, 71]], drums: 2 },
  '4-aftermath': { bpm: 65, roots: [26, 22, 24, 21], chords: [[50, 53, 57], [46, 50, 53], [48, 52, 55], [45, 49, 52]], tune: [[0, 74], [4, 77], [8, 76], [10, 72], [14, 69]], drums: 0 },
};

function bed({ bpm, roots, chords, tune, drums }) {
  const beat = 60 / bpm, bar = beat * 4, out = buf(bar * 8);
  for (let b = 0; b < 8; b++) {
    const t = b * bar, i = b % 4;
    add(out, t, bar + 1.2, pad(chords[i], bar + 1.2), 0.4);
    for (let q = 0; q < 4; q++) add(out, t + q * beat, 0.4, (s) => Math.tanh(1.8 * Math.sin(TAU * 56 * s)) * Math.sin((Math.PI * s) / 0.4) ** 2, 0.12);
    add(out, t, beat * 2.4, bass(roots[i], beat * 2.4), drums ? 0.55 : 0.4);
    if (drums) {
      add(out, t + beat * 2.5, beat * 1.4, bass(roots[i] + (b % 2 ? 7 : 0), beat * 1.4), 0.4);
      add(out, t, 0.5, kick, 0.6); add(out, t + beat * 2.5, 0.5, kick, 0.45);
      if (drums > 1) add(out, t + beat * 1.75, 0.5, kick, 0.35);
      add(out, t + beat * 2, 0.07, clap(), 0.27);
      for (let e = 0; e < 8; e++) add(out, t + (e * beat) / 2, 0.08, hat(), e % 2 ? 0.1 : 0.17);
    }
    if (b % 2 === 0) for (const [step, note] of tune.filter((_, k) => k % 2 === 0)) { const at = t + (step * beat) / 2; add(out, at, 0.9, key(note - 12), 0.22); add(out, at + beat * 0.75, 0.9, key(note - 12), 0.08); }
  }
  return out;
}

const SFX = {
  hit: () => { const out = buf(2.4), lp = soft(900); add(out, 0, 2.3, (t) => Math.sin(TAU * (34 * t + (90 / 14) * (1 - Math.exp(-14 * t)))) * Math.exp(-2.2 * t), 0.9); add(out, 0, 1.2, (t) => lp(noise()) * Math.exp(-5 * t), 0.5); return out; },
  whoosh: () => { const out = buf(0.9); let y = 0; add(out, 0, 0.9, (t) => { const k = Math.sin((Math.PI * t) / 0.9); y += (1 - Math.exp((-TAU * (300 + 4500 * k * k)) / R)) * (noise() - y); return y * k * k; }, 1); return out; },
  riser: () => { const out = buf(1.8); let y = 0; add(out, 0, 1.8, (t) => { const k = t / 1.8; y += (1 - Math.exp((-TAU * (200 + 5000 * k * k)) / R)) * (noise() - y); return (y * 0.8 + 0.25 * Math.sin(TAU * (90 * t + 80 * t * t))) * k * k * env(t, 1.8, 0.01, 0.03); }, 1); return out; },
  door: () => { const out = buf(2); const lp = soft(3000); const clank = (t) => [112, 187, 303, 461, 733, 1180].reduce((a, f, i) => a + Math.sin(TAU * f * t + i) * Math.exp(-(2.5 + i * 1.3) * t), 0) / 3 + lp(noise()) * Math.exp(-35 * t); add(out, 0, 0.3, (t) => lp(noise()) * Math.sin((Math.PI * t) / 0.3) ** 2 * 0.25); add(out, 0.3, 1.6, clank, 0.9); return out; },
};

function write(file, x) {
  let top = 0; for (const v of x) top = Math.max(top, Math.abs(v));
  const pcm = Buffer.alloc(x.length * 2); for (let i = 0; i < x.length; i++) pcm.writeInt16LE(Math.round((x[i] / (top || 1)) * 0.85 * 32767), i * 2);
  fs.writeFileSync(file, Buffer.concat([wavHeader(R, 1, pcm.length), pcm]));
}

const root = process.argv[2];
if (!root) { console.error('usage: node src/tools/make-sounds.mjs <dir>'); process.exit(2); }
for (const d of ['music', 'sfx']) fs.mkdirSync(path.join(root, d), { recursive: true });
for (const [name, b] of Object.entries(BEDS)) write(path.join(root, 'music', `${name}.wav`), bed(b));
for (const [name, make] of Object.entries(SFX)) write(path.join(root, 'sfx', `${name}.wav`), make());
console.log('written', Object.keys(BEDS).join(' '), '|', Object.keys(SFX).join(' '));
