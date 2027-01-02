// The main footage library as a folder (work/pack/main): catalog.json, motion.json, drop.json, clips/, photos/ and
// people.json (who we have looked for, and the words scripts use for them).
import fs from 'node:fs';
import path from 'node:path';
import { CFG, mkdir, readJson, writeJson, sha1, pool } from './lib.mjs';
import { motionOf, pictureHash, samePicture } from './motion.mjs';
import { canonical, namedIn } from './names.mjs';

export const mainPack = () => path.resolve(process.env.MAIN_PACK || path.join(CFG.root, 'work', 'pack', 'main'));

const videoOf = (a) => /(?:youtu\.be\/|[?&]v=|shorts\/)([\w-]{11})/.exec(String(a.source_url || ''))?.[1] || a.source_url || '';

/** Every piece of a pack folder that is meant to be used. */
function read(folder) {
  const drop = new Set(readJson(path.join(folder, 'drop.json'), []));
  const out = [];
  for (const f of fs.readdirSync(folder).filter((x) => /^catalog.*\.json$/.test(x)).sort()) {
    for (const a of readJson(path.join(folder, f), [])) {
      if (a?.id && a.file && !drop.has(a.id) && a.us !== 'no' && fs.existsSync(path.join(folder, a.file))) { drop.add(a.id); out.push(a); }
    }
  }
  return out;
}

async function hashes(file, a) {
  if (a.kind === 'photo') { const h = await pictureHash(file); return h ? [h, h] : []; }
  const s = a.seconds || 2;
  const out = [await pictureHash(file, s * 0.25), await pictureHash(file, s * 0.75)];
  return out.every(Boolean) ? out : [];
}

/** The same shot labelled again: a name known only from a title becomes certain when the new label saw the person. */
export function upgrade(kept, people = []) {
  let changed = false;
  for (const p of people) {
    if (!p?.name || !p.proof || p.proof === 'title-only') continue;
    const name = canonical(p.name); const held = kept.people || [];
    const i = held.findIndex((x) => canonical(x.name || x) === name);
    // another person already certain on this shot is left as it is
    if (i >= 0 ? held[i].proof !== 'title-only' : held.some((x) => x.proof !== 'title-only')) continue;
    kept.people = i >= 0 ? held.map((x, k) => (k === i ? { ...p, name } : x)) : [...held, { ...p, name }];
    changed = true;
  }
  return changed;
}

/** Add the usable pieces of a pack folder; the same shot is never kept twice. */
export async function addToPack(folder, name = path.basename(folder), target = mainPack()) {
  const at = (f) => path.join(target, f);
  mkdir(at('clips')); mkdir(at('photos'));
  const catalog = readJson(at('catalog.json'), []);
  const motion = readJson(at('motion.json'), {});
  const theirs = readJson(path.join(folder, 'motion.json'), {});
  const have = new Set(catalog.map((a) => a.from));
  const ids = new Set(catalog.map((a) => a.id));
  const bytes = new Set(catalog.map((a) => a.sha));
  const fresh = read(folder).filter((a) => !have.has(`${name}/${a.id}`));
  const measured = await pool(fresh, 6, async (a) => {
    const file = path.join(folder, a.file);
    return { a, file, sha: sha1(fs.readFileSync(file)), hash: await hashes(file, a), motion: a.kind === 'clip' ? theirs[a.id] || await motionOf(file) : null };
  });
  let added = 0, twice = 0, upgraded = 0;
  // the best first, so that of two equal shots the better one stays
  for (const m of measured.filter((x) => x && !x.error).sort((x, y) => (y.a.quality || 0) - (x.a.quality || 0))) {
    const { a } = m;
    const twin = catalog.find((c) => c.sha === m.sha) || (a.kind !== 'soundbite' && catalog.find((c) => c.kind !== 'soundbite' && samePicture(c.hash || [], m.hash, videoOf(c) === videoOf(a))));
    // only the very same video can vouch for who is in the shot
    if (twin || bytes.has(m.sha)) { twice++; if (twin && videoOf(twin) === videoOf(a) && upgrade(twin, a.people)) upgraded++; continue; }
    const id = ids.has(a.id) ? `${name}.${a.id}` : a.id;
    const file = `${a.kind === 'photo' ? 'photos' : 'clips'}/${id}${path.extname(a.file)}`;
    fs.copyFileSync(m.file, at(file));
    const people = (a.people || []).map((p) => (typeof p === 'string' ? { name: canonical(p), proof: '' } : { ...p, name: canonical(p.name) }));
    // an unnamed shot out of a video about a known person may well show them: it stays theirs and is never general scenery
    if (!people.length) people.push(...namedIn(a.source_title).map((n) => ({ name: n, proof: 'title-only' })));
    catalog.push({ ...a, people, id, file, from: `${name}/${a.id}`, sha: m.sha, hash: m.hash, added: new Date().toISOString().slice(0, 10) });
    if (m.motion?.length) motion[id] = m.motion;
    ids.add(id); bytes.add(m.sha); added++;
  }
  writeJson(at('catalog.json'), catalog); writeJson(at('motion.json'), motion);
  return { added, twice, upgraded, unreadable: measured.filter((x) => !x || x.error).length, total: catalog.length };
}

/** The usable pieces of the library. */
export function held(target = mainPack()) {
  const drop = new Set(readJson(path.join(target, 'drop.json'), []));
  return readJson(path.join(target, 'catalog.json'), []).filter((a) => !drop.has(a.id));
}

/** How many pieces show each person for certain (a name known only from a video title does not count). */
export function heldPeople(target = mainPack()) {
  const out = new Map();
  for (const a of held(target)) for (const p of a.people || []) if (p.proof !== 'title-only') { const n = canonical(p.name || p); out.set(n, (out.get(n) || 0) + 1); }
  return out;
}
