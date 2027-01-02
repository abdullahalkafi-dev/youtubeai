// The main footage library: one pack (work/pack/main) that every checked video pack is added to, used with --pack.
//   node src/tools/mainpack.mjs add <pack folder> [name]   add the usable pieces; the same shot is never kept twice
//   node src/tools/mainpack.mjs stats                      what it holds, per person and per tag
//   node src/tools/mainpack.mjs find <words> ...           pieces whose people, tags or description hold every word
// To leave a piece out later, put its id in the library's drop.json.
import path from 'node:path';
import { readJson } from '../lib.mjs';
import { learn } from '../names.mjs';
import { addToPack, held, mainPack } from '../pack.mjs';

learn(Object.values(readJson(path.join(mainPack(), 'people.json'), {})));

const count = (list) => { const m = new Map(); for (const x of list) m.set(x, (m.get(x) || 0) + 1); return [...m].sort((a, b) => b[1] - a[1]); };

async function add(folder, name = path.basename(folder)) {
  const r = await addToPack(folder, name);
  console.log(`${name}: ${r.added} added, ${r.twice} already held (${r.upgraded} now certain who), ${r.unreadable} unreadable; the library holds ${r.total}`);
}

function stats() {
  const all = held();
  console.log(`${all.length} pieces: ${count(all.map((a) => a.kind)).map(([k, n]) => `${n} ${k}`).join(', ')}`);
  console.log('people:', count(all.flatMap((a) => (a.people || []).map((p) => p.name || p))).filter(([, n]) => n >= 5).map(([k, n]) => `${k} ${n}`).join(', '));
  console.log('without a name:', all.filter((a) => !(a.people || []).length).length);
  console.log('tags:', count(all.flatMap((a) => a.tags || [])).map(([k, n]) => `${k} ${n}`).join(', '));
}

function find(words) {
  const want = words.map((w) => w.toLowerCase());
  for (const a of held()) {
    const text = [a.desc, ...(a.tags || []), ...(a.people || []).map((p) => p.name || p)].join(' ').toLowerCase();
    if (want.every((w) => text.includes(w))) console.log(a.id, a.kind, `q${a.quality}`, a.desc);
  }
}

const [cmd, ...rest] = process.argv.slice(2);
if (cmd === 'add' && rest[0]) await add(path.resolve(rest[0]), rest[1]);
else if (cmd === 'stats') stats();
else if (cmd === 'find' && rest.length) find(rest);
else { console.error('usage: mainpack.mjs add <folder> [name] | stats | find <words>'); process.exit(1); }
