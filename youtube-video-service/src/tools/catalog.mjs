// The list of every full video we hold in storage (R2), with what is in it: title, channel, the people, and the moments
// earlier searches found. Look here before searching YouTube. Kept in Mongo (media_sources), so it is in the daily backup.
//   rclone lsjson ... | node src/tools/catalog.mjs update     called every hour by media-sync.sh; prints the full list
//   node src/tools/catalog.mjs find "Lil Durk" [court]        what we already hold (every word must match)
import fs from 'node:fs';
import path from 'node:path';
import { CFG, readJson } from '../lib.mjs';

const plain = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
/** v_<id>/src.mp4 rows of the listing -> { id: { full, hd, head, bytes } }. src = up to 720p, hd = up to 1080p (stored by the reel service) */
export function heldFiles(rows) {
  const out = {};
  for (const r of rows) {
    const m = /^v_([\w-]{11})\/(src|hd|head)\.mp4$/.exec(r.Path); if (!m) continue;
    const e = out[m[1]] ??= { full: false, hd: false, head: false, bytes: 0 }; e[m[2] === 'src' ? 'full' : m[2]] = true; e.bytes += r.Size;
  }
  return out;
}
/** Everything one finished search learned about each video it looked at. */
export function fromSearch(jobId, research, judged) {
  const out = {}; const ask = research?.subject || research?.parse?.subject || '';
  for (const v of research?.readList || []) if (v.videoId) out[v.videoId] = { title: v.title, channel: v.channel, moments: [] };
  for (const c of judged?.clips || []) {
    if (!c.videoId) continue;
    const e = out[c.videoId] ??= { title: c.title, channel: c.channel, moments: [] };
    e.moments.push({ job: jobId, clip: c.id, start: +(c.start || 0).toFixed?.(1), end: +(c.end || 0).toFixed?.(1), what: c.what || '', who: c.judge?.person_on_screen || c.speaker || '', verdict: c.final || '', text: String(c.text || c.quote || '').slice(0, 300) });
  }
  for (const e of Object.values(out)) e.asks = ask ? [ask] : [];
  return out;
}
/** Every word of the question must be somewhere in what we know. */
export const matches = (doc, words) => { const t = ` ${plain([doc.title, doc.channel, ...(doc.asks || []), ...(doc.people || []), ...(doc.moments || []).flatMap((m) => [m.what, m.who, m.text])].join(' '))} `; return words.every((w) => t.includes(` ${w}`)); };

async function withCol(fn) {
  const { MongoClient } = await import('mongodb');
  const c = new MongoClient(process.env.MONGO_URI, { serverSelectionTimeoutMS: 10_000 });
  try { await c.connect(); const db = c.db(process.env.MONGO_DB || 'youtube_ai'); return await fn(db.collection('media_sources'), db); } finally { await c.close(); }
}

async function update(rows) {
  const held = heldFiles(rows); const info = {};
  const add = (id, x) => { const e = info[id] ??= { asks: new Set(), people: new Set(), moments: new Map() }; e.title ||= x.title; e.channel ||= x.channel; for (const a of x.asks || []) e.asks.add(a); for (const p of x.people || []) e.people.add(p); for (const m of x.moments || []) e.moments.set(`${m.job}/${m.clip}`, m); };
  for (const j of fs.existsSync(CFG.footageRuns) ? fs.readdirSync(CFG.footageRuns) : []) {
    const dir = path.join(CFG.footageRuns, j); let research, judged;
    try { research = readJson(path.join(dir, 'research.json')); judged = readJson(path.join(dir, 'judge.json')); } catch { continue; }
    for (const [id, x] of Object.entries(fromSearch(j, research, judged))) if (held[id]) add(id, x);
  }
  for (const [id, x] of Object.entries(readJson(path.join(CFG.root, 'work', 'catalog', 'lab-meta.json'), {}))) if (held[id]) add(id, x);
  const audit = readJson(path.join(CFG.root, 'work', 'clips', 'audit.json'), {}); const inLibrary = {};
  for (const c of readJson(path.join(CFG.root, 'work', 'clips', 'index.json'), { clips: [] }).clips) if (held[c.videoId]) { add(c.videoId, { title: c.title, channel: c.channel, people: audit[c.key]?.people || [] }); inLibrary[c.videoId] = (inLibrary[c.videoId] || 0) + 1; }
  return withCol(async (col, db) => {
    // the client's own videos, stored by the reel service: their titles are in its records
    for (const s of await db.collection('reel_sources').find({ youtubeId: { $in: Object.keys(held) } }).project({ youtubeId: 1, title: 1 }).toArray()) add(s.youtubeId, { title: s.title, channel: 'Unique Mecca Audio', people: ['Unique Mecca Audio (the client)'] });
    const before = new Map((await col.find({}).toArray()).map((d) => [d._id, d])); const ops = [];
    for (const [id, h] of Object.entries(held)) {
      const old = before.get(id); const n = info[id]; // job folders go after 30 days: what we learned before stays
      const moments = new Map((old?.moments || []).map((m) => [`${m.job}/${m.clip}`, m])); for (const [k, m] of n?.moments || []) moments.set(k, m);
      const doc = { ...h, title: n?.title || old?.title || '', channel: n?.channel || old?.channel || '', asks: [...new Set([...(old?.asks || []), ...(n?.asks || [])])], people: [...new Set([...(old?.people || []), ...(n?.people || [])])], moments: [...moments.values()], libraryClips: inLibrary[id] || 0, key: `sources/youtube/v_${id}/` };
      const { _id, addedAt, ...was } = old || {};
      if (JSON.stringify(was) !== JSON.stringify(doc)) ops.push({ replaceOne: { filter: { _id: id }, replacement: { ...doc, addedAt: addedAt || new Date() }, upsert: true } });
    }
    if (ops.length) await col.bulkWrite(ops);
    return col.find({}).sort({ _id: 1 }).toArray();
  });
}

if (process.argv[1]?.endsWith('catalog.mjs')) {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === 'update') { let s = ''; for await (const c of process.stdin) s += c; process.stdout.write(JSON.stringify(await update(JSON.parse(s)), null, 1)); }
  else if (cmd === 'find') {
    const words = plain(rest.join(' ')).split(' '); const hits = (await withCol((c) => c.find({}).toArray())).filter((d) => matches(d, words));
    for (const d of hits) console.log(`${d._id} | ${(d.bytes / 1e6).toFixed(0)} MB | ${d.moments.length} moments, ${d.libraryClips} in the library | ${d.channel}: ${d.title}`);
    console.log(`${hits.length} full videos about "${rest.join(' ')}"`);
  } else console.log('update | find <words>');
}
