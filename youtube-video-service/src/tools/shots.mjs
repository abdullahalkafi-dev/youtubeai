// Turn the clip store and the picture library (long clips, cuts inside) into short single-shot pieces for the main footage pack.
//   node src/tools/shots.mjs cut <staging folder>    cut every new good or fetched clip into 1.5-3.5 s shots
//   node src/tools/shots.mjs ask <staging folder>    contact sheets and one question per sheet, for pieces not labelled yet
//   node src/tools/shots.mjs take <staging folder>   read the answers, write <folder>/catalog-store.json (the pack format)
// The questions are answered by any model that sees pictures (tools/answer.sh), then: node src/tools/mainpack.mjs add <folder>
// Every step can be run again: finished work is skipped.
import fs from 'node:fs';
import path from 'node:path';
import { CFG, mkdir, readJson, writeJson, pool } from '../lib.mjs';
import { hostClip, isHost } from '../topics.mjs';
import { cutSource, makeSheets, toCatalog } from '../pieces.mjs';

const [cmd, folder] = process.argv.slice(2);
if (!folder) { console.error('usage: shots.mjs cut|ask|take <staging folder>'); process.exit(1); }
const dir = mkdir(path.resolve(folder));
const work = path.join(CFG.root, 'work');
const piecesFile = path.join(dir, 'pieces.json');
const pieces = readJson(piecesFile, []);
const doneFile = path.join(dir, 'done.json');
const done = new Set(readJson(doneFile, []));

/** Good stored clips and picture-library shots, in one shape. */
function sources() {
  const out = [];
  const audit = readJson(path.join(work, 'clips', 'audit.json'), {});
  for (const c of readJson(path.join(work, 'clips', 'index.json'), { clips: [] }).clips) {
    const a = audit[c.key] || {};
    if (!['good', undefined].includes(a.verdict) || hostClip(c)) continue;
    out.push({ file: path.join(work, 'clips', c.file), videoId: c.videoId, title: c.title || '', channel: c.channel || '', people: (a.people || []).filter((p) => !isHost(p)), shows: a.shows || c.what || '', shots: c.look?.shots || [] });
  }
  for (const c of readJson(path.join(work, 'library', 'index.json'), { clips: [] }).clips) {
    if (c.off || hostClip(c)) continue;
    out.push({ file: path.join(work, 'library', c.file), videoId: c.videoId, title: c.title || '', channel: c.channel || '', people: [], shows: c.look?.shows || '', shots: [{ a: 0, b: c.seconds, usable: true, crop: c.look?.crop, shows: c.look?.shows }] });
  }
  // footage fetched for one person (tools/fetch.mjs or a video's own search): longer stretches, so more shots may come out of each
  const fetched = path.join(work, 'fetched');
  for (const who of fs.existsSync(fetched) ? fs.readdirSync(fetched) : []) {
    for (const f of fs.readdirSync(path.join(fetched, who)).filter((x) => x.endsWith('.json'))) {
      const m = readJson(path.join(fetched, who, f));
      out.push({ file: path.join(fetched, who, f.replace(/json$/, 'mp4')), videoId: m.videoId, title: m.title, channel: m.channel, people: [], shows: `searched for ${m.person}`, shots: [], perClip: 4 });
    }
  }
  return out.filter((s) => fs.existsSync(s.file));
}

async function cut() {
  const used = new Map(); for (const p of pieces) { const v = p.source_url.split('v=')[1]; used.set(v, (used.get(v) || 0) + 1); }
  const todo = sources().filter((s) => !done.has(path.basename(s.file)));
  console.log(`${todo.length} clips to cut`);
  let n = 0;
  await pool(todo, 4, async (s) => {
    pieces.push(...await cutSource(s, dir, used)); done.add(path.basename(s.file));
    if (++n % 50 === 0) { writeJson(piecesFile, pieces); writeJson(doneFile, [...done]); console.log(`${n} clips, ${pieces.length} pieces`); }
  });
  writeJson(piecesFile, pieces); writeJson(doneFile, [...done]);
  console.log(`${pieces.length} pieces`);
}

const answersFor = () => {
  const out = new Map(); const q = path.join(dir, 'q');
  for (const f of fs.existsSync(q) ? fs.readdirSync(q).filter((x) => x.endsWith('.json')) : []) {
    const raw = fs.readFileSync(path.join(q, f), 'utf8');
    try { for (const p of JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1)).pieces || []) out.set(String(p.n), p); } catch { console.log('unreadable answer', f); }
  }
  return out;
};

async function ask() {
  const q = mkdir(path.join(dir, 'q'));
  const known = answersFor();
  for (const f of fs.readdirSync(q)) if (!fs.existsSync(path.join(q, f.replace(/\.(txt|jpg)$/, '.json'))) && !f.endsWith('.json')) fs.unlinkSync(path.join(q, f));
  const open = pieces.filter((p) => !known.has(p.id.slice(2))).sort((a, b) => a.source_url.localeCompare(b.source_url));
  const sheets = await makeSheets(dir, open, q);
  for (const s of sheets) fs.writeFileSync(path.join(q, s.name + '.txt'), s.text);
  console.log(`${open.length} pieces on ${sheets.length} sheets`);
}

function take() {
  const { catalog, rejected, open } = toCatalog(pieces, answersFor());
  writeJson(path.join(dir, 'catalog-store.json'), catalog);
  console.log(`${catalog.length} kept, ${rejected} rejected, ${open} without an answer`);
}

if (cmd === 'cut') await cut();
else if (cmd === 'ask') await ask();
else if (cmd === 'take') take();
else { console.error('unknown command'); process.exit(1); }
