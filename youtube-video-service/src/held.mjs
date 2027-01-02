// What our own storage (R2) already has, used before anything is searched on YouTube:
//   - the main library itself: a piece missing on this disk is copied back;
//   - the full videos we downloaded earlier (youtube_ai.media_sources, the list tools/catalog.mjs keeps): short stretches
//     are read straight out of storage, no YouTube and no login.
// Signed links carry a key, so nothing ffmpeg prints about them is ever passed on.
import fs from 'node:fs';
import path from 'node:path';
import { sh, pool, readJson } from './lib.mjs';
import { r2On, r2Link, r2Fetch, sourceKey } from './r2.mjs';
import { isHost } from './topics.mjs';

const PART = { seconds: 25, plain: [20, 90], most: 2 };
const norm = (s) => String(s || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/** Copy back what the library lists and this disk lacks. Returns how many files came from storage. */
export async function restorePack(pack, prefix = 'pack/main') {
  if (!r2On()) return 0;
  fs.mkdirSync(pack, { recursive: true });
  if (!fs.existsSync(path.join(pack, 'catalog.json'))) {
    for (const f of ['catalog.json', 'motion.json', 'drop.json', 'people.json']) await r2Fetch(`${prefix}/${f}`, path.join(pack, f));
  }
  const missing = readJson(path.join(pack, 'catalog.json'), []).filter((a) => a.file && !fs.existsSync(path.join(pack, a.file)));
  const got = await pool(missing, 8, async (a) => {
    fs.mkdirSync(path.dirname(path.join(pack, a.file)), { recursive: true });
    return r2Fetch(`${prefix}/${a.file}`, path.join(pack, a.file));
  });
  return got.filter((x) => x === true).length;
}

/** Stored videos that are about a name: its words in the title, or the name in the list of people seen. */
export function heldMatches(docs, name, words) {
  const out = [];
  for (const d of docs) {
    const file = d.full ? 'src.mp4' : d.hd ? 'hd.mp4' : d.head ? 'head.mp4' : '';
    if (!file || isHost(`${d.title} ${d.channel}`)) continue;
    const title = ` ${norm(d.title)} `;
    if (!words.some((w) => title.includes(` ${norm(w)} `)) && !(d.people || []).some((p) => norm(p) === norm(name))) continue;
    // where an earlier search saw them, those are the stretches to take
    const seen = (d.moments || []).filter((m) => m.start >= 0 && norm(m.who).includes(norm(name))).map((m) => m.start);
    out.push({ id: d._id, title: d.title, channel: d.channel || '', seconds: 0, stored: file, at: seen.slice(0, PART.most) });
  }
  // videos with a known moment first
  return out.sort((a, b) => b.at.length - a.at.length);
}

export async function storedList() {
  if (!r2On() || !process.env.MONGO_URI) return [];
  const { MongoClient } = await import('mongodb');
  const c = new MongoClient(process.env.MONGO_URI, { serverSelectionTimeoutMS: 10_000 });
  try { await c.connect(); return await c.db(process.env.MONGO_DB || 'youtube_ai').collection('media_sources').find({}, { projection: { title: 1, channel: 1, people: 1, moments: 1, full: 1, hd: 1, head: 1 } }).toArray(); }
  catch { return []; }
  finally { await c.close(); }
}

/** Stretches of one stored video into <dir>/<id>.<n>.mp4 (picture only). Returns the files made. */
export async function cutStored(v, dir) {
  const out = [];
  const starts = v.at.length ? v.at : PART.plain;
  for (const [i, at] of starts.entries()) {
    const file = path.join(dir, `${v.id}.${i}.mp4`);
    if (!fs.existsSync(file)) {
      const r = await sh('ffmpeg', ['-hide_banner', '-loglevel', 'quiet', '-nostdin', '-y', '-ss', String(at), '-t', String(PART.seconds), '-i', r2Link(sourceKey(v.id, v.stored)), '-map', '0:v:0', '-an', '-c', 'copy', file], { timeoutMs: 3 * 60_000 });
      if (r.code !== 0 || !fs.existsSync(file) || fs.statSync(file).size < 20_000) { fs.rmSync(file, { force: true }); continue; }
    }
    out.push(file);
  }
  return out;
}
