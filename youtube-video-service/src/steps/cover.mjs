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
import { addToPack, held, heldPeople, mainPack } from '../pack.mjs';
import { restorePack, storedList, heldMatches, cutStored } from '../held.mjs';

// main: said this often, or in a title; want/passing: pieces enough for such a name; retry: days before a thin name is
// searched again; stale: days before a main name gets newer footage
// misses: a name that got too little this many times in a row rests like any other
export const COVER = { main: 3, want: 24, passing: 8, retry: 7, stale: 14, maxNames: 15, videos: 8, misses: 2, results: 8, parts: ['*20-50', '*90-115'], minSeconds: 30, maxSeconds: 3600, minFreeGb: 10 };
// scenes (not people): kinds looked for in one video, videos per kind, stretches cut out of each video
export const SCENES = { max: 14, videos: 4, perClip: 6, parts: ['*40-75', '*200-235'], retry: 30 };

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
export async function ask(job, waiting, key, q) {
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
async function download(job, p, videos, { parts = COVER.parts, perClip = 4 } = {}) {
  const dir = mkdir(path.join(CFG.root, 'work', 'fetched', slug(p.name)));
  const got = []; const errors = [];
  const source = (v, file) => ({ file, videoId: v.id, title: v.title, channel: v.channel, people: [], shows: `searched for ${p.name}`, shots: [], perClip });
  await pool(videos, 3, async (v) => {
    if (v.stored) {
      const files = await cutStored(v, dir);
      if (!files.length) errors.push('storage read failed');
      for (const file of files) { writeJson(file.replace(/mp4$/, 'json'), { videoId: v.id, title: v.title, channel: v.channel, person: p.name }); got.push(source(v, file)); }
      return;
    }
    for (const [i, part] of parts.entries()) {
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
async function addOne(job, waiting, pack, p, videos, { rule = personRule(p), from = 'auto', parts, perClip } = {}) {
  const dir = mkdir(path.join(job.dir, 'fetch', slug(p.name)));
  const doneFile = path.join(dir, 'result.json'); const done = readJson(doneFile);
  if (done) return done;
  const piecesFile = path.join(dir, 'pieces.json');
  const failedFile = path.join(dir, 'failed.json');
  let pieces = readJson(piecesFile);
  if (!pieces) {
    const { got, failed } = await download(job, p, videos, { parts, perClip });
    if (!got.length) return videos.length ? null : { added: 0 };
    const used = new Map(); pieces = (await pool(got, 3, (s) => cutSource(s, dir, used))).flatMap((x) => (Array.isArray(x) ? x : []));
    writeJson(failedFile, failed); writeJson(piecesFile, pieces);
  }
  if (!pieces.length) return { added: 0 };
  const sheets = await makeSheets(dir, pieces, path.join(dir, 'q'), rule);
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
  const r = await addToPack(dir, `${from}-${slug(p.name)}`, pack);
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

// ---- scenes: what the script needs to show besides people -----------------------------------------------------------------------------

export const SCENES_SYSTEM = `You plan the footage for a narrated American street documentary watched by an urban, hip-hop audience. The narrator served 26
years in federal prison. Every picture must show what is being said at that moment, and the viewers want gritty, real pictures with action.
List the kinds of shots this script needs that do not show a named person: the things, places and actions it actually says (inside a prison cell, a
steel cell door, an officer's keys, a police arrest, a courtroom, a street corner at night, luxury cars, jewelry, friends arguing, a mother and child,
a man alone thinking) and the gritty street pictures that fit its lines. No weapons pointed at anyone, no violence, no drug use.
For each: "name" (2 to 5 words), "match" (3 to 8 short lower-case phrases that a one-sentence description of such a shot would contain; specific ones,
never a single common word like "man" or "street"), "need" (how many different shots this video can use, 6 to 30), "searches" (3 YouTube searches that
find real United States footage of it: documentary, news, b-roll), "keep" (one sentence: what a kept shot shows).
At most ${SCENES.max} kinds, the most needed first.
Answer with JSON only: {"scenes":[{"name":"","match":[""],"need":12,"searches":[""],"keep":""}]}`;

export const SCENE_PICK_SYSTEM = `You choose YouTube videos to cut short silent shots from. For each scene pick up to ${SCENES.videos} ids from its list, fewer when fewer
are any good. Good ones SHOW the scene in real United States footage: documentaries, TV news, police body cameras, b-roll, official music videos.
Skip talking heads, podcasts, reaction and commentary videos, movie or TV drama, games, AI or animated videos, slideshows and lyric videos.
Answer with JSON only: {"picks":{"<scene name>":["id"]}}`;

const sceneRule = (s) => `
This sheet was fetched to show: ${s.name}. Wanted: ${s.keep} A clear shot of it is meaningful even without a person (an empty cell, a steel door, a bunk,
keys, a car, jewelry): keep it. Everything listed above is still left out.
`;

/** How many unnamed pieces of the library already show a scene. */
export function sceneHeld(scene, assets) {
  // a phrase fits when the shot has two of its telling words, in any order ("men outside corner store": "corner" and "store")
  const word = (w) => w.replace(/(es|s)$/, '');
  const phrases = (scene.match || []).map((m) => norm(m).split(' ').filter((w) => w.length >= 3 && !SMALL.has(w)).map(word)).filter((p) => p.length);
  return assets.filter((a) => {
    if (a.kind === 'soundbite' || (a.people || []).length) return false;
    const has = new Set(norm(`${a.desc} ${(a.tags || []).join(' ')}`).split(' ').map(word));
    return phrases.some((p) => p.filter((w) => has.has(w)).length >= Math.min(2, p.length));
  }).length;
}
const SMALL = new Set(['the', 'and', 'with', 'his', 'her', 'their', 'for', 'from', 'into', 'over', 'man', 'men', 'two', 'people', 'person']);

/** The scenes the library is short of, the shortest first; one searched lately is left alone. */
export function scenesToFetch(scenes, assets, registry, now = new Date()) {
  const out = [];
  for (const s of scenes) {
    const name = String(s?.name || '').trim(); const need = Math.min(30, Number(s?.need) || 0); const last = registry[slug(name)]?.fetched;
    if (!slug(name) || !need || (last && days(last, now) < SCENES.retry)) continue;
    const have = sceneHeld(s, assets);
    if (have < need) out.push({ name, need, have, match: s.match || [], searches: (s.searches || []).map(String).slice(0, 3), keep: String(s.keep || name).slice(0, 200) });
  }
  return out.sort((a, b) => a.have / a.need - b.have / b.need).slice(0, SCENES.max);
}

async function pickScenes(job, wanted, registry) {
  const cacheFile = path.join(job.sub('fetch'), 'scene-search.json');
  const lists = readJson(cacheFile) || await pool(wanted, 3, async (s) => {
    const seen = new Set(registry[slug(s.name)]?.videos || []); const found = new Map();
    for (const q of s.searches.length ? s.searches : [`${s.name} documentary b-roll`]) {
      for (const v of await search(q, COVER.results)) {
        if (!seen.has(v.id) && !isHost(`${v.title} ${v.channel}`) && v.seconds >= COVER.minSeconds && v.seconds <= COVER.maxSeconds) found.set(v.id, v);
      }
    }
    return { s, videos: [...found.values()].slice(0, 20) };
  });
  if (lists.every((l) => l?.videos)) writeJson(cacheFile, lists);
  const some = lists.filter((l) => l?.videos?.length);
  if (!some.length) return [];
  const waiting = [];
  const ans = await ask(job, waiting, 'scene-pick', { stage: 'scene-pick', effort: 'low', maxTokens: 8000, system: SCENE_PICK_SYSTEM, user: some.map((l) => `SCENE: ${l.s.name} (${l.s.keep})\n${l.videos.map((v) => `${v.id} | ${v.channel} | ${v.seconds}s | ${v.title}`).join('\n')}`).join('\n\n') });
  stopIfWaiting(job, waiting);
  const picks = new Map(Object.entries(ans?.picks || {}).map(([k, v]) => [norm(k), new Set(v)]));
  // one video serves one scene
  const taken = new Set();
  return some.map((l) => ({ s: l.s, videos: l.videos.filter((v) => picks.get(norm(l.s.name))?.has(v.id) && !taken.has(v.id)).slice(0, SCENES.videos).map((v) => { taken.add(v.id); return v; }) }));
}

/** The step's second half: after it, the library has shots of the things this script says, as far as YouTube gave them. */
export async function coverScenes(job, parsed, pack = mainPack()) {
  const registryFile = path.join(pack, 'scenes.json'); const registry = readJson(registryFile, {});
  const planFile = path.join(job.sub('fetch'), 'scene-plan.json'); const saved = readJson(planFile);
  let wanted = saved?.wanted;
  if (!wanted) {
    const text = parsed.sections.map((s) => `## ${s.title}\n${s.items.map((i) => i.text || '').filter(Boolean).join('\n')}`).join('\n\n');
    const waiting = [];
    const ans = await ask(job, waiting, 'scenes', { stage: 'scenes', effort: 'medium', maxTokens: 12000, system: SCENES_SYSTEM, user: `TITLE: ${parsed.title}\n\n${text}` });
    stopIfWaiting(job, waiting);
    wanted = scenesToFetch(ans?.scenes || [], held(pack), registry);
  }
  job.log(`scenes: ${wanted.length} the library is short of${wanted.length ? ` (${wanted.map((s) => `${s.name} ${s.have}/${s.need}`).join(', ')})` : ''}`);
  if (!wanted.length) return [];
  if (freeGb(pack) < Number(process.env.FOOTAGE_MIN_FREE_GB || COVER.minFreeGb)) { job.warn('not enough disk space to fetch new footage'); return []; }
  const picked = saved?.picked || await pickScenes(job, wanted, registry);
  writeJson(planFile, { wanted, picked });
  const waiting = []; const out = []; const today = new Date().toISOString().slice(0, 10); let done = 0;
  for (const { s, videos } of picked) {
    job.progress(`new footage ${++done}/${picked.length}: ${s.name}`);
    const name = `scene ${s.name}`;
    try {
      const r = await addOne(job, waiting, pack, { name }, videos, { rule: sceneRule(s), from: 'auto', parts: SCENES.parts, perClip: SCENES.perClip });
      if (!r) continue;
      out.push({ name: s.name, had: s.have, added: r.added });
      if (!r.short) registry[slug(s.name)] = { name: s.name, fetched: today, videos: [...new Set([...(registry[slug(s.name)]?.videos || []), ...videos.map((v) => v.id)])] };
    } catch (e) { if (e instanceof CapError) throw e; job.warn(`${s.name}: new footage failed (${String(e.message).slice(0, 200)})`); }
  }
  writeJson(registryFile, registry);
  stopIfWaiting(job, waiting);
  job.log(`scenes: ${out.reduce((n, x) => n + x.added, 0)} new shots added`);
  return out;
}
