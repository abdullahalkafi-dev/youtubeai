// Footage for every name a script says (docs/auto-video/14). Order: the library on this disk, then our storage (the library's
// own copy and the full videos downloaded earlier, preferred), then YouTube. What is found is cut into short shots, labelled by a model that sees pictures, and added to the library, so the next video
// that says the name finds it there. A passing mention counts. A failure never stops the video: it is a warning for the
// developer, and the pictures fall back to general scenes.
import fs from 'node:fs';
import path from 'node:path';
import { CFG, askJson, parseJson, readJson, writeJson, mkdir, sha1, pool, CapError } from '../lib.mjs';
import { isHost } from '../topics.mjs';
import { canonical, calledBy, learn } from '../names.mjs';
import { search, downloadPart } from '../youtube.mjs';
import { cutSource, makeSheets, toCatalog } from '../pieces.mjs';
import { addToPack, heldPeople, mainPack } from '../pack.mjs';
import { restorePack, storedList, heldMatches, cutStored } from '../held.mjs';

// main: said this often, or in a title; want/passing: pieces enough for such a name; retry: days before a thin name is
// searched again; stale: days before a main name gets newer footage
// misses: a name that got too little this many times in a row rests like any other
export const COVER = { main: 3, want: 24, passing: 8, retry: 7, stale: 14, maxNames: 15, videos: 8, misses: 2, results: 8, parts: ['*20-50', '*90-115'], minSeconds: 30, maxSeconds: 3600, minFreeGb: 10 };

export const NAMES_SYSTEM = `You read a narration script for an American documentary channel and list who must be SEEN. When the narrator says a name, the
viewer must see that person at that moment, even if the name comes once, in passing or as a comparison.
List every real, publicly known person or music/street group the script names, by full name or nickname. Leave out: the narrator himself, people
without a name ("my cellmate", "the judge"), private people with no public footage (his family, friends, men he knew who never made news), fictional
characters, companies, apps and places.
For each one:
- "name": the public name most footage uses. If it is one of the names the library already has, copy that exactly.
- "who": 3 to 10 words that tell them apart from others with the same name.
- "words": every way THIS script writes them, lower case. Only words that surely mean this person.
- "searches": 3 YouTube searches that find real footage of them (as fits who they are: news, interview, official music video, documentary).
Answer with JSON only: {"people":[{"name":"","who":"","words":[""],"searches":[""]}]}`;

export const PICK_SYSTEM = `You choose YouTube videos to take short shots of real people from. For each person pick ${COVER.videos} ids from their list, fewer only
when fewer are any good. Good ones SHOW that person (read who they are): TV news about their arrest, case or career (it shows their mugshot, court or
footage of them), their official music videos and performances, their own interviews. Videos marked "stored" cost nothing to use: take the good ones
among them first, then add others. Skip videos where other people only talk about them (reaction, commentary, podcast clips about a feud), fan edits,
compilations, lyric or audio-only videos, AI or animated videos, movie clips, songs that only carry their name, and other people who share the name.
Answer with JSON only: {"picks":{"<person's name>":["id"]}}`;

const personRule = (p) => `
This sheet was fetched to show ${p.name} (${p.who}). When a piece clearly shows ${p.name} as its subject, list that name with a proof:
name-on-screen | court-or-news | known-face | featured (the lead performer, or the person the video is about, in a video by or about them). When you
cannot tell that it is ${p.name}, use proof title-only. Hosts, reporters, fans and bystanders never get this name. A performer in their own
official music video or concert is kept even when facing the camera, and footage of ${p.name} is kept wherever it was filmed (never us "no").
`;

const norm = (s) => String(s || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
export const slug = (s) => norm(s).replace(/ /g, '-').slice(0, 60);

/** How often a script says someone, by any of their words (overlapping words, "lil durk" and "durk", count once). */
export function mentions(words, text) {
  let t = ` ${norm(text)} `; let n = 0;
  for (const w of [...new Set(words.map(norm).filter(Boolean))].sort((a, b) => b.length - a.length)) {
    const parts = t.split(` ${w} `); n += parts.length - 1; t = parts.join(' | ');
  }
  return n;
}

const days = (from, now) => (now - new Date(from)) / 864e5;

/** Which names need a search: too few pieces held, or a main name whose footage is old. Most said first. */
export function toFetch(people, counts, registry, now = new Date()) {
  const out = [];
  for (const p of people) {
    const main = p.mentions >= COVER.main || p.inTitle; const have = counts.get(p.name) || 0; const last = registry[p.name]?.fetched;
    if (have < (main ? COVER.want : COVER.passing)) { if (!last || days(last, now) >= COVER.retry) out.push({ ...p, have, why: 'thin' }); }
    // a name the library holds from elsewhere (no search date) is left alone
    else if (main && last && days(last, now) >= COVER.stale) out.push({ ...p, have, why: 'stale' });
  }
  return out.sort((a, b) => Number(b.inTitle) - Number(a.inTitle) || b.mentions - a.mentions).slice(0, COVER.maxNames);
}

/** A model question. LLM_BY_HAND writes it to asks/ (a developer answers it with a subscription tool) and returns null. */
async function ask(job, waiting, key, q) {
  if (!process.env.LLM_BY_HAND) return askJson(job.L, q);
  const dir = job.sub('asks'); const stem = path.join(dir, `${key}-${sha1(q.system + q.user).slice(0, 8)}`);
  if (fs.existsSync(stem + '.json')) return parseJson(fs.readFileSync(stem + '.json', 'utf8'));
  fs.writeFileSync(stem + '.txt', `${q.system}\n\n${q.user}\n`);
  if (q.images?.[0]) fs.copyFileSync(q.images[0].path, stem + '.jpg');
  waiting.push(path.basename(stem));
  return null;
}
const stopIfWaiting = (job, waiting) => { if (waiting.length) throw new Error(`${waiting.length} questions wait for an answer in ${job.sub('asks')}`); };

async function findNames(job, parsed, held) {
  const text = parsed.sections.map((s) => `## ${s.title}\n${s.items.map((i) => i.text || '').filter(Boolean).join('\n')}`).join('\n\n');
  const waiting = [];
  const ans = await ask(job, waiting, 'names', { stage: 'names', effort: 'medium', maxTokens: 12000, system: NAMES_SYSTEM, user: `NAMES THE LIBRARY ALREADY HAS\n${held.join(', ')}\n\nTITLE: ${parsed.title}\n\n${text}` });
  stopIfWaiting(job, waiting);
  const out = new Map();
  for (const p of ans?.people || []) {
    const name = canonical(p?.name); if (!norm(name) || isHost(name)) continue;
    learn([{ name, words: p.words }]);
    const words = calledBy(name);
    const n = mentions(words, `${parsed.title}\n${text}`); if (!n) continue; // never a name the script does not say
    out.set(name, { name, who: String(p.who || '').slice(0, 120), words: (p.words || []).map(norm).filter((w) => w.length >= 3), searches: (p.searches || []).map(String).slice(0, 3), mentions: n, inTitle: mentions(words, parsed.title) > 0 });
  }
  return [...out.values()];
}

/** For each name: search results that carry the name, then a model drops the wrong person and the useless kinds. */
async function pickVideos(job, wanted, registry) {
  // kept with the job: a re-run asks about the same list
  const cacheFile = path.join(job.sub('fetch'), 'search.json');
  const stored = readJson(cacheFile) ? [] : await storedList();
  const lists = readJson(cacheFile) || await pool(wanted, 3, async (p) => {
    const seen = new Set(registry[p.name]?.videos || []); const found = new Map();
    // what we downloaded earlier comes first; a name due for newer footage still goes to YouTube
    for (const v of heldMatches(stored, p.name, calledBy(p.name))) if (!seen.has(v.id) && found.size < COVER.videos * 2) found.set(v.id, v);
    const searches = p.why === 'stale' ? [`${p.name} news this week`] : p.searches.length ? p.searches : [`${p.name} news`, `${p.name} interview`];
    for (const q of searches) {
      for (const v of await search(q, COVER.results)) {
        const text = norm(`${v.title} ${v.channel}`);
        if (found.has(v.id) || seen.has(v.id) || isHost(`${v.title} ${v.channel}`) || v.seconds < COVER.minSeconds || v.seconds > COVER.maxSeconds) continue;
        if (calledBy(p.name).some((w) => ` ${text} `.includes(` ${w} `) || text.replace(/ /g, '').includes(w.replace(/ /g, '')))) found.set(v.id, v);
      }
    }
    return { p, videos: [...found.values()].slice(0, 30) };
  });
  if (lists.every((l) => l?.videos)) writeJson(cacheFile, lists);
  // a name whose search failed is not in the answer at all, so it is tried again next time
  const searched = lists.filter((l) => l?.videos);
  const some = searched.filter((l) => l.videos.length);
  if (!some.length) return searched;
  const waiting = [];
  const ans = await ask(job, waiting, 'pick', { stage: 'pick', effort: 'low', maxTokens: 8000, system: PICK_SYSTEM, user: some.map((l) => `PERSON: ${l.p.name} (${l.p.who})\n${l.videos.map((v) => `${v.id} | ${v.channel} | ${v.stored ? 'stored' : `${v.seconds}s`} | ${v.title}`).join('\n')}`).join('\n\n') });
  stopIfWaiting(job, waiting);
  const picks = new Map(Object.entries(ans?.picks || {}).map(([k, v]) => [norm(k), new Set(v)]));
  return searched.map((l) => ({ p: l.p, videos: l.videos.filter((v) => picks.get(norm(l.p.name))?.has(v.id)).slice(0, COVER.videos) }));
}

/** Short stretches of each picked video into work/fetched/<name>; kept, so a re-run or a re-cut downloads nothing. */
async function download(job, p, videos) {
  const dir = mkdir(path.join(CFG.root, 'work', 'fetched', slug(p.name)));
  const got = []; const errors = [];
  const source = (v, file) => ({ file, videoId: v.id, title: v.title, channel: v.channel, people: [], shows: `searched for ${p.name}`, shots: [], perClip: 4 });
  await pool(videos, 3, async (v) => {
    if (v.stored) {
      const files = await cutStored(v, dir);
      if (!files.length) errors.push('storage read failed');
      for (const file of files) { writeJson(file.replace(/mp4$/, 'json'), { videoId: v.id, title: v.title, channel: v.channel, person: p.name }); got.push(source(v, file)); }
      return;
    }
    for (const [i, part] of COVER.parts.entries()) {
      const stem = path.join(dir, `${v.id}.${i}`);
      if (Number(part.split('-')[0].slice(1)) >= v.seconds - 10) continue;
      if (!fs.existsSync(stem + '.mp4')) {
        const why = await downloadPart(v.id, part, stem);
        if (why) { errors.push(why); break; }
        writeJson(stem + '.json', { videoId: v.id, title: v.title, channel: v.channel, person: p.name });
      }
      got.push(source(v, stem + '.mp4'));
    }
  });
  if (errors.length) job.warn(`${p.name}: ${errors.length} stretches not fetched (${errors[0]})`);
  return { got, failed: errors.length };
}

/**
 * Download, cut, label and add one name. Returns { added, short } (short: downloads failed and little came of it, so it is
 * searched again next time), or null when nothing could be done.
 */
async function addOne(job, waiting, pack, p, videos) {
  const dir = mkdir(path.join(job.dir, 'fetch', slug(p.name)));
  const doneFile = path.join(dir, 'result.json'); const done = readJson(doneFile);
  if (done) return done;
  const piecesFile = path.join(dir, 'pieces.json');
  const failedFile = path.join(dir, 'failed.json');
  let pieces = readJson(piecesFile);
  if (!pieces) {
    const { got, failed } = await download(job, p, videos);
    if (!got.length) return videos.length ? null : { added: 0 };
    const used = new Map(); pieces = (await pool(got, 3, (s) => cutSource(s, dir, used))).flatMap((x) => (Array.isArray(x) ? x : []));
    writeJson(failedFile, failed); writeJson(piecesFile, pieces);
  }
  if (!pieces.length) return { added: 0 };
  const sheets = await makeSheets(dir, pieces, path.join(dir, 'q'), personRule(p));
  const answers = new Map(); const before = waiting.length;
  const res = await pool(sheets, 3, async (s) => {
    const ans = await ask(job, waiting, `label-${slug(p.name)}`, { stage: 'label', effort: 'low', maxTokens: 16000, system: 'You label video pieces and answer with JSON only.', user: s.text, images: [{ path: s.jpg }] });
    for (const a of ans?.pieces || []) answers.set(String(a.n), a);
  });
  const cap = res.find((r) => /cost cap/.test(r?.error || '')); if (cap) throw new CapError(cap.error);
  const bad = res.find((r) => r?.error); if (bad) job.warn(`${p.name}: a sheet was not labelled (${bad.error.slice(0, 120)})`);
  if (waiting.length > before) return null;
  for (const a of answers.values()) if (a.us === 'no' && (a.people || []).some((x) => canonical(x?.name) === p.name && x.proof !== 'title-only')) a.us = 'unsure';
  const { catalog } = toCatalog(pieces, answers);
  writeJson(path.join(dir, 'catalog-auto.json'), catalog);
  const r = await addToPack(dir, `auto-${slug(p.name)}`, pack);
  const gained = r.added + r.upgraded;
  if (bad && !gained) return null;
  const out = { added: gained, short: readJson(failedFile, 0) > 0 && gained < COVER.passing };
  writeJson(doneFile, out);
  // the staging copies are in the library now
  for (const d of ['clips', 'rows', 'q']) fs.rmSync(path.join(dir, d), { recursive: true, force: true });
  return out;
}

const freeGb = (dir) => { const s = fs.statfsSync(dir); return (s.bavail * s.bsize) / 1e9; };

/** The step: after it, the library holds what this script names, as far as YouTube gave it. */
export async function coverNames(job, parsed, pack = mainPack()) {
  const back = await restorePack(pack);
  if (back) job.log(`${back} library files copied back from storage`);
  const registryFile = path.join(pack, 'people.json');
  const registry = readJson(registryFile, {});
  learn(Object.values(registry));
  const counts = heldPeople(pack);
  const people = await findNames(job, parsed, [...new Set([...counts.keys(), ...Object.keys(registry)])].sort());
  // what to fetch and from which videos is decided once per job: a re-run goes on where it stopped
  const planFile = path.join(job.sub('fetch'), 'plan.json'); const saved = readJson(planFile);
  const wanted = saved?.wanted || toFetch(people, counts, registry);
  job.log(`names: ${people.length} in the script, ${wanted.length} to fetch${wanted.length ? ` (${wanted.map((p) => `${p.name} ${p.have}`).join(', ')})` : ''}`);
  const results = new Map(); const waiting = [];
  if (wanted.length && freeGb(pack) < Number(process.env.FOOTAGE_MIN_FREE_GB || COVER.minFreeGb)) job.warn('not enough disk space to fetch new footage');
  else if (wanted.length) {
    const picked = saved?.picked || await pickVideos(job, wanted, registry);
    writeJson(planFile, { wanted, picked });
    // one name at a time: the library files are written after each
    let done = 0;
    for (const { p, videos } of picked) {
      job.progress(`new footage ${++done}/${picked.length}: ${p.name}`);
      try { const out = await addOne(job, waiting, pack, p, videos); if (out) results.set(p.name, { ...out, videos: videos.map((v) => v.id) }); }
      catch (e) { if (e instanceof CapError) throw e; job.warn(`${p.name}: new footage failed (${String(e.message).slice(0, 200)})`); }
    }
    stopIfWaiting(job, waiting);
  }
  // remember the words of every name, and what was searched
  const after = heldPeople(pack); const today = new Date().toISOString().slice(0, 10);
  for (const p of people) {
    const old = registry[p.name] || {}; const r = results.get(p.name); const used = r && !r.short;
    // too little came of it: the videos are spent, but the name does not rest until it has missed twice
    const misses = !used ? old.misses || 0 : r.added >= COVER.passing || (after.get(p.name) || 0) >= COVER.passing ? 0 : (old.misses || 0) + 1;
    const rested = used && (misses === 0 || misses >= COVER.misses);
    registry[p.name] = { name: p.name, who: p.who || old.who || '', words: [...new Set([...(old.words || []), ...p.words])], misses, fetched: rested ? today : old.fetched || null, videos: [...new Set([...(old.videos || []), ...(used ? r.videos : [])])] };
    if (!after.get(p.name)) job.warn(`no footage of ${p.name}: general pictures will show while they are named`);
  }
  mkdir(pack); writeJson(registryFile, registry);
  return { names: people.map((p) => ({ name: p.name, mentions: p.mentions, held: after.get(p.name) || 0, added: results.get(p.name)?.added || 0 })) };
}
