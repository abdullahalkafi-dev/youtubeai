// Our permanent store of found clips. Search results are cleaned after 30 days and source videos after 3, so every usable
// clip is copied here with what we know about it (who, what was said, what the picture shows). A later video about the same
// person starts from these, free.
//   node src/clipstore.mjs seed [folder with clips.json]   add every finished search (and a folder of hand-fetched clips)
//   node src/clipstore.mjs find "Sauce Walka" ...          what we hold about these people
import fs from 'node:fs';
import path from 'node:path';
import { CFG, mkdir, readJson, writeJson, sha1 } from './lib.mjs';
import { footageClips, sameStory } from './steps/footage.mjs';
import { LOOKS_FILE } from './steps/look.mjs';
import { topicsOf, isHost, hostClip } from './topics.mjs';

export const STORE = { perVideo: 14, maxBytes: 20e9, maxPerRun: 150 };
const dir = () => path.join(CFG.root, 'work', 'clips');
const indexFile = () => path.join(dir(), 'index.json');
const load = () => readJson(indexFile(), { clips: [] });
/** A hand check of stored clips: { key: { verdict: good|weak|reject, shows, contexts, people } }. Kept in its own file so
 *  that a run adding clips never writes over it. A clip not checked yet ranks between good and weak. */
const audits = () => readJson(path.join(dir(), 'audit.json'), {});
const VERDICT = { good: 20, weak: 0 };

/** Copy clips that are not stored yet. looks = { key: look }. needType = how they may be used (words and news clips can speak). */
export function keepClips(clips, looks = {}) {
  mkdir(dir());
  const idx = load(); const have = new Set(idx.clips.flatMap((c) => [c.key, c.from]));
  const per = {}; let bytes = 0;
  for (const c of idx.clips) { per[c.videoId] = (per[c.videoId] || 0) + 1; bytes += c.bytes || 0; }
  let added = 0;
  for (const c of clips) {
    const from = `${c.videoId}@${Math.round(c.start || 0)}`;
    const look = c.look || looks[c.key];
    if (have.has(c.key) || have.has(from) || (per[c.videoId] || 0) >= STORE.perVideo || !fs.existsSync(c.file)) continue;
    if (look && !(look.shots || []).some((s) => s.usable)) continue;
    const size = fs.statSync(c.file).size;
    if (bytes + size > STORE.maxBytes) break;
    const file = `${sha1(c.key).slice(0, 12)}.mp4`;
    fs.copyFileSync(c.file, path.join(dir(), file));
    idx.clips.push({ ...c, file, from, bytes: size, look: look || null, added: new Date().toISOString().slice(0, 10) });
    have.add(c.key); have.add(from); per[c.videoId] = (per[c.videoId] || 0) + 1; bytes += size; added++;
  }
  writeJson(indexFile(), idx);
  return added;
}

/** Everything a stored clip says about who and what it is. */
const textOf = (c, a) => [c.title, c.who, c.onScreen, c.what, c.speaker, c.note, ...(c.look?.shots || []).map((s) => s.shows), a?.shows, ...(a?.contexts || []), ...(a?.people || [])].join(' ');

/** Stored clips about these people, in the shape of search clips; the sure and sharp ones first. */
export function storeClips(people, max = STORE.maxPerRun) {
  if (!people?.length) return [];
  const rank = (c) => Number(c.identity === 'face') * 4 + Number(c.identity === 'caption') * 2 + Number(!!c.strong) * 2 + (c.look?.quality || 0) / 10;
  const checked = audits(); const score = (c) => (VERDICT[checked[c.key]?.verdict] ?? 10) + rank(c);
  return load().clips
    .filter((c) => checked[c.key]?.verdict !== 'reject' && !hostClip(c) && !isHost(textOf(c, checked[c.key])) && sameStory(textOf(c, checked[c.key]), people) && fs.existsSync(path.join(dir(), c.file)))
    .sort((a, b) => score(b) - score(a)).slice(0, max)
    .map((c) => ({ ...c, file: path.join(dir(), c.file), need: 'store', look: c.look || undefined }));
}

/** What the store must hold before we stop searching: a person (clips, from different videos), one situation, one place or thing. */
export const ENOUGH = { person: 60, videos: 20, situation: 5, visuals: 8 };
const topicsFor = (c, a) => topicsOf([a?.shows, ...(a?.contexts || []), c.what, c.note, ...(c.look?.shots || []).map((s) => s.shows)].join(' '));
/** Stored clips about one person, optionally in one situation. Weak clips do not count as covering anything. */
export function heldClips(person, topic = null) {
  const checked = audits();
  return storeClips([person], 1000).filter((c) => checked[c.key]?.verdict !== 'weak' && (!topic || topicsFor(c, checked[c.key]).includes(topic)));
}
export function heldCounts(person, topic = null) {
  const clips = heldClips(person, topic);
  return { clips: clips.length, videos: new Set(clips.map((c) => c.videoId)).size };
}
export const covers = ({ clips, videos }) => clips >= ENOUGH.person && videos >= ENOUGH.videos;

// words of an ask that say nothing about what is in the picture
const FILLERS = new Set('footage clip clips clean shot shots text screen only inside show give from with without that this the and are for not their his her them they america american a an of in on or to at as by is be it some any real scene scenes cinematic close video videos short play behind need no us'.split(' '));
const stem = (w) => w.replace(/ies$/, 'y').replace(/s$/, '');
const wordsOf = (t) => (String(t).toLowerCase().match(/[a-z0-9]{3,}/g) || []).map(stem);
/** Is a stored clip really what a "visuals" ask wants? Strict: same situations, most of the words, and every name in the ask. */
export function matchesAsk(ask, shows, title = '') {
  const clean = String(ask).replace(/\bunited states( only)?\b|\bno text[^.]*|\bclean shots?[^.]*/gi, '');
  const words = [...new Set(wordsOf(clean))].filter((w) => !FILLERS.has(w));
  const have = new Set(wordsOf(shows)); const named = new Set([...have, ...wordsOf(title)]);
  // a capital at the start of a sentence is not a name, unless the whole word is in capitals
  const names = [...clean.matchAll(/\b[A-Z][A-Za-z0-9]+\b/g)].filter((m) => m[0] === m[0].toUpperCase() || !/(^|[.:!?])\s*$/.test(clean.slice(0, m.index))).map((m) => stem(m[0].toLowerCase()));
  if (names.some((w) => !FILLERS.has(w) && !named.has(w))) return false;
  const mine = topicsOf(shows);
  return words.length >= 2 && topicsOf(clean).every((t) => mine.includes(t)) && words.filter((w) => named.has(w)).length / words.length >= 0.6;
}
/** Good stored clips of a place or thing (nobody recognisable) that match an ask. */
export function storeMatches(ask) {
  const checked = audits();
  return load().clips.filter((c) => {
    const a = checked[c.key];
    if (!(a?.verdict === 'good' || (!a && c.strong)) || c.look?.people === 'identifiable' || hostClip(c) || !fs.existsSync(path.join(dir(), c.file))) return false;
    return matchesAsk(ask, [a?.shows, ...(a?.contexts || []), c.what, ...(c.look?.shots || []).map((s) => s.shows)].join(' '), c.title);
  }).map((c) => ({ ...c, file: path.join(dir(), c.file), look: c.look || undefined }));
}
/** What we hold, person by person, for the planner: "Sauce Walka (90: court 12, party 8)". */
export function inventory(min = 8) {
  const checked = audits(); const by = new Map();
  for (const c of load().clips) {
    const a = checked[c.key]; if (a?.verdict !== 'good') continue;
    for (const p of (a.people || []).filter((x) => !isHost(x))) {
      const e = by.get(p) || { n: 0, t: {} }; e.n++; for (const t of topicsFor(c, a)) e.t[t] = (e.t[t] || 0) + 1; by.set(p, e);
    }
  }
  return [...by].filter(([, e]) => e.n >= min).sort((a, b) => b[1].n - a[1].n).slice(0, 25)
    .map(([p, e]) => `${p} (${e.n}: ${Object.entries(e.t).filter(([, n]) => n >= ENOUGH.situation).map(([t, n]) => `${t} ${n}`).join(', ') || 'no situation'})`).join('; ');
}

if (process.argv[1]?.endsWith('clipstore.mjs')) {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === 'seed') {
    const looks = readJson(LOOKS_FILE(), {});
    let n = 0;
    for (const id of fs.readdirSync(CFG.footageRuns)) {
      const type = readJson(path.join(CFG.footageRuns, id, 'research.json'), {})?.type || 'broll';
      n += keepClips(footageClips(id).map((c) => ({ ...c, needType: type })), looks);
    }
    console.log('from searches:', n);
    for (const folder of rest) {
      const saved = readJson(path.join(folder, 'clips.json'));
      if (saved) console.log('from', folder, keepClips(saved.clips.map((c) => ({ ...c, strong: true })), saved.looks));
    }
    const all = load().clips;
    console.log('stored', all.length, 'clips,', (all.reduce((a, c) => a + c.bytes, 0) / 1e9).toFixed(2), 'GB,', all.filter((c) => c.look).length, 'already described');
  } else if (cmd === 'inventory') console.log(inventory(Number(rest[0]) || 8));
  else if (cmd === 'find') for (const c of storeClips(rest, 1000)) console.log(c.key, c.identity || '-', c.title.slice(0, 80));
}
