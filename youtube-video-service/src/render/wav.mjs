// Minimal PCM WAV read/write, used to lay every voice unit at its exact start time in one narration track.
import fs from 'node:fs';

export function readWav(file) {
  const b = fs.readFileSync(file);
  if (b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WAVE') throw new Error('not a wav: ' + file);
  let off = 12, fmt = null, data = null;
  while (off + 8 <= b.length) {
    const id = b.toString('ascii', off, off + 4), size = b.readUInt32LE(off + 4);
    if (id === 'fmt ') fmt = { channels: b.readUInt16LE(off + 10), rate: b.readUInt32LE(off + 12), bits: b.readUInt16LE(off + 22), format: b.readUInt16LE(off + 8) };
    if (id === 'data') { data = b.subarray(off + 8, Math.min(b.length, off + 8 + size)); break; }
    off += 8 + size + (size % 2);
  }
  if (!fmt || !data) throw new Error('wav without fmt/data: ' + file);
  if (fmt.format !== 1 || fmt.bits !== 16) throw new Error(`only 16-bit PCM wav supported (${file})`);
  return { ...fmt, data };
}

export function wavHeader(rate, channels, bytes) {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + bytes, 4); h.write('WAVE', 8); h.write('fmt ', 12);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(channels, 22); h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * channels * 2, 28); h.writeUInt16LE(channels * 2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(bytes, 40);
  return h;
}

/** Place clips [{file, at}] (seconds) on silence of `total` seconds; all inputs must share rate/channels. */
export function layWav(out, placements, total) {
  if (!placements.length) throw new Error('nothing to lay');
  const first = readWav(placements[0].file);
  const { rate, channels } = first;
  const frame = channels * 2;
  const buf = Buffer.alloc(Math.ceil(total * rate) * frame);
  for (const p of placements) {
    const w = p.file === placements[0].file ? first : readWav(p.file);
    if (w.rate !== rate || w.channels !== channels) throw new Error(`mixed wav formats: ${p.file}`);
    const at = Math.round(p.at * rate) * frame;
    w.data.copy(buf, at, 0, Math.max(0, Math.min(w.data.length, buf.length - at)));
  }
  fs.writeFileSync(out, Buffer.concat([wavHeader(rate, channels, buf.length), buf]));
  return { rate, channels, seconds: buf.length / frame / rate };
}
