// Word-synced pictures from a footage pack (docs/auto-video/13): a picture starts on the word it shows and holds 0.6-1.9 s.
// A pack is a folder of single-shot clips and photos with catalog*.json files that say who and what each one shows.
// The model only says WHICH word needs WHICH picture; the times, the reuse rules and the gaps are code.
// Output has the shape of the place step, so edit and render work unchanged.
import fs from 'node:fs';
import path from 'node:path';
import { askJson, sh, pool, sha1, transcribe, fmtT, CapError } from '../lib.mjs';
import { canonical, calledBy, learn } from '../names.mjs';

export const BEAT = { lead: 0.08, min: 0.6, named: 0.45, max: 1.9, split: 1.2, apart: 25, again: 10, checkMenu: 400, checkPerson: 40, maxUses: 3, sceneUses: 2, perSource: 14, photoSeconds: 4, still: 1.5, cutaway: 1.6, menu: 800, menuPerson: 160 };

export const youtubeId = (u) => /(?:youtu\.be\/|[?&]v=|shorts\/)([\w-]{11})/.exec(String(u || ''))?.[1] || '';
const norm = (s) => String(s || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/** Every catalog*.json of the pack, with absolute file paths; entries whose file is missing are left out. */
export function loadPack(dir) {
  const registry = path.join(dir, 'people.json');
  if (fs.existsSync(registry)) learn(Object.values(JSON.parse(fs.readFileSync(registry, 'utf8'))));
  const files = fs.readdirSync(dir).filter((f) => /^catalog.*\.json$/.test(f)).sort();
  // drop.json: ids left out after a look by eye
  const seen = new Set(fs.existsSync(path.join(dir, 'drop.json')) ? JSON.parse(fs.readFileSync(path.join(dir, 'drop.json'), 'utf8')) : []); const out = [];
  for (const f of files) {
    for (const a of JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))) {
      if (!a?.id || !a.file || seen.has(a.id) || a.us === 'no') continue;
      const file = path.resolve(dir, a.file); if (!fs.existsSync(file)) continue;
      seen.add(a.id);
      const all = (a.people || []).map((p) => (typeof p === 'string' ? { name: p, proof: '' } : p)).filter((p) => p.name).map((p) => ({ ...p, name: canonical(p.name) }));
      // a name known only from the source's title is not shown as that person, but the piece stays theirs (`about`)
      out.push({ ...a, file, about: all.map((p) => p.name), people: all.filter((p) => p.proof !== 'title-only'), tags: a.tags || [], quality: Number(a.quality) || 3 });
    }
  }
  if (!out.length) throw new Error('empty footage pack: ' + dir);
  // motion.json (tools/mainpack.mjs): how much each clip moves, one value per quarter second
  const motion = fs.existsSync(path.join(dir, 'motion.json')) ? JSON.parse(fs.readFileSync(path.join(dir, 'motion.json'), 'utf8')) : {};
  for (const a of out) if (motion[a.id]?.length) a.motion = motion[a.id];
  return out;
}

const STEP = 0.25;
/** A photo moves by its push-in, and a clip without a measurement is taken as moving. */
export const lively = (a) => !a.motion || a.motion.reduce((n, v) => n + v, 0) / a.motion.length >= BEAT.still;

/** Where to start inside a piece: the liveliest stretches first, not overlapping each other. */
export function liveStarts(a, len) {
  const spare = Math.max(0, a.seconds - len - 0.05);
  if (!a.motion) return [spare * 0.1, spare * 0.9, spare * 0.5];
  const width = Math.max(1, Math.round(len / STEP));
  const windows = [];
  for (let i = 0; i * STEP <= spare + 1e-9; i++) { const v = a.motion.slice(i, i + width); windows.push({ at: i * STEP, v: v.reduce((n, x) => n + x, 0) / (v.length || 1) }); }
  const out = [];
  for (const w of windows.sort((x, y) => y.v - x.v)) if (out.every((t) => Math.abs(t - w.at) >= len)) out.push(w.at);
  return out.length ? out : [0];
}

/** Photos become short still videos: the renderer then gives them its slow push-in. */
async function stills(job, assets) {
  const dir = job.sub('stills');
  await pool(assets.filter((a) => a.kind === 'photo'), 2, async (a) => {
    const out = path.join(dir, a.id + '.mp4');
    if (!fs.existsSync(out)) {
      const r = await sh('nice', ['-n', '19', 'ffmpeg', '-hide_banner', '-loglevel', 'error', '-y', '-loop', '1', '-i', a.file, '-t', String(BEAT.photoSeconds), '-vf', "scale='min(1920,iw)':-2,scale=trunc(iw/2)*2:trunc(ih/2)*2,fps=30,format=yuv420p", '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '16', out], { timeoutMs: 120_000 });
      if (r.code !== 0) { a.bad = true; return; }
    }
    a.file = out; a.seconds = BEAT.photoSeconds;
  });
}

async function lengths(assets) {
  await pool(assets, 4, async (a) => {
    const r = await sh('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', a.file]);
    a.seconds = Number(r.out.trim()) || 0; if (!a.seconds) a.bad = true;
  });
}

/** Whose footage a piece is: its person, or for unnamed pieces of a person's set (same id prefix, e.g. that trial's courthouse) that person. */
export function subjects(assets) {
  const groups = new Map();
  const own = (a) => (a.people.length ? a.people.map((p) => p.name) : a.about || []);
  for (const a of assets) { const g = String(a.id).replace(/-[^-]*$/, ''); const x = groups.get(g) || { n: 0, names: new Map() }; x.n++; const first = own(a)[0]; if (first) x.names.set(first, (x.names.get(first) || 0) + 1); groups.set(g, x); }
  return new Map(assets.map((a) => {
    const names = own(a); if (names.length) return [a.id, names];
    const g = groups.get(String(a.id).replace(/-[^-]*$/, '')); const top = [...g.names].sort((x, y) => y[1] - x[1])[0];
    return [a.id, top && top[1] >= g.n / 2 ? [top[0]] : []];
  }));
}

/** Somebody's footage is only used in a part of the script that mentions them. */
export function mentioned(names, text) {
  const t = ` ${norm(text)} `;
  return !names.length || names.some((n) => calledBy(n).some((w) => t.includes(` ${w} `)));
}

/**
 * The pieces listed to the model for one part of the script. A large library does not fit one question: each person keeps their
 * best pieces, and the general scenery is taken tag by tag, the tags this part talks about first.
 */
export function menuFor(assets, who, text, cap = BEAT.menu, perPerson = BEAT.menuPerson) {
  if (assets.length <= cap) return assets;
  const words = new Set(norm(text).split(' ').map((w) => w.replace(/s$/, '')));
  const about = (a) => a.tags.filter((t) => norm(t).split(' ').some((w) => words.has(w.replace(/s$/, '')))).length;
  const worth = (a) => about(a) * 10 + a.quality + (lively(a) ? 2 : 0) + (a.kind === 'clip' ? 1 : 0);
  const best = (list) => [...list].sort((a, b) => worth(b) - worth(a) || String(a.id).localeCompare(String(b.id)));
  const people = new Map(); const scenes = new Map();
  for (const a of assets) {
    const name = who.get(a.id)?.[0]; const into = name ? people : scenes; const key = name || a.tags[0] || '';
    into.set(key, [...(into.get(key) || []), a]);
  }
  const out = [...people.values()].flatMap((list) => best(list).slice(0, perPerson));
  const queues = [...scenes.values()].map(best).sort((a, b) => worth(b[0]) - worth(a[0]) || String(a[0].id).localeCompare(String(b[0].id)));
  for (let i = 0; out.length < cap && queues.some((q) => i < q.length); i++) for (const q of queues) if (i < q.length && out.length < cap) out.push(q[i]);
  const keep = new Set(out);
  return assets.filter((a) => keep.has(a));
}

// ---- clips that play with their own sound -------------------------------------------------------------------------------------------

/** Which pack soundbite plays after which script line: the job's soundbites.json, else the first one of the person a section is about. */
export function pickSound(parsed, assets, wanted = null) {
  const bites = assets.filter((a) => a.kind === 'soundbite');
  const units = parsed.sections.flatMap((s) => s.items.filter((i) => i.t === 'say').map((i) => ({ id: i.id, section: s.n, jewel: !!i.jewel })));
  if (wanted) return wanted.map((w) => ({ ...w, asset: bites.find((b) => b.id === w.id) })).filter((w) => w.asset && units.some((u) => u.id === w.after));
  const out = []; const used = new Set();
  for (const s of parsed.sections) {
    const mine = units.filter((u) => u.section === s.n && !u.jewel); if (mine.length < 2) continue;
    const text = norm(`${s.title} ${s.items.map((i) => i.text || '').join(' ')}`);
    const b = bites.find((x) => !used.has(x.id) && x.people.some((p) => mentioned([p.name], text) && mentioned([p.name], s.title)));
    if (b) { used.add(b.id); out.push({ id: b.id, after: mine[0].id, asset: b }); }
  }
  return out;
}

/** The choose step's answer for a pack: each soundbite with the time of every word (for captions), heard once by Whisper. */
export async function soundFromPack(job, parsed, assets) {
  const wanted = job.load('soundbites')?.sound || null;
  const picks = pickSound(parsed, assets.filter((a) => !a.bad), wanted);
  const order = parsed.sections.flatMap((s) => s.items.filter((i) => i.t === 'say').map((i) => i.id));
  picks.sort((a, b) => order.indexOf(a.after) - order.indexOf(b.after));
  const sound = [];
  for (const p of picks) {
    const heard = await transcribe(job.L, p.asset.file, { stage: 'hear', prompt: p.asset.people.map((x) => x.name).join(', ') });
    if (!heard.words.length) { job.warn(`soundbite ${p.id} has no words, left out`); continue; }
    const inPt = Math.max(0, heard.words[0].s - 0.15), outPt = Math.min(p.asset.seconds, heard.words[heard.words.length - 1].e + 0.3);
    sound.push({ after: p.after, key: p.id, file: p.asset.file, in: +inPt.toFixed(3), out: +outPt.toFixed(3), seconds: +(outPt - inPt).toFixed(3), lead: p.lead || '', react: p.react || '', label: p.label || p.asset.people[0]?.name || '', text: heard.text, words: heard.words.map((w) => ({ w: w.w, s: +(w.s - inPt).toFixed(2), e: +(w.e - inPt).toFixed(2) })), channel: p.asset.channel || '', title: p.asset.source_title || '', videoId: youtubeId(p.asset.source_url) || p.asset.source_url || '' });
  }
  job.log(`sound: ${sound.length} clips play with their own sound, ${Math.round(sound.reduce((n, s) => n + s.seconds, 0))} s`);
  return { sound, pools: {}, looks: {}, missing: [], funnel: { sound: sound.length } };
}

// ---- the beats ----------------------------------------------------------------------------------------------------------------------

/** Stretches of narration between clips with sound; each has its words with global times. */
export function narrationRuns(timeline) {
  const items = timeline.items.filter((i) => i.t === 'say' || i.t === 'clip');
  const runs = []; let run = null;
  for (const [i, it] of items.entries()) {
    if (it.t === 'clip') { run = null; continue; }
    if (run && run.section !== it.section) { run.to = it.start; run = null; }
    if (!run) { run = { from: i === 0 ? 0 : items[i - 1].t === 'clip' ? items[i - 1].end : it.start, section: it.section, words: [] }; runs.push(run); }
    run.words.push(...it.words.map((w, k) => ({ ...w, unit: it.id, jewel: !!it.jewel, first: k === 0 })));
    const nx = items[i + 1]; run.to = nx ? nx.start : timeline.total;
  }
  return runs;
}

const line = (a) => `${a.id} | ${a.kind} | ${a.people.map((p) => p.name).join(', ') || '-'} | ${a.tags.join(' ')} | ${a.action || '-'} | ${a.mood || '-'} | ${a.desc}${a.text_on_screen ? ' (TV text on screen)' : ''}`;

export const SYSTEM = `You are the picture editor of a fast American street documentary channel (the style of "Rap Daily"). The narrator, a man who served 26 years
in US federal prison, is heard and never shown. The viewer must SEE each thing at the moment it is SAID.
The audience is urban and listens to hip-hop. Whenever it fits the words, pick gritty, real pictures with action in them (street corners, housing
blocks, crews, police stops and arrests, courtrooms, cells, cars, jewelry, night life, rap performances) over calm office, park, classroom or stock
pictures.

You get the footage list and the narration as numbered words. Cut the narration into beats. A beat starts at one word and shows one picture.
- The video must feel busy and exactly in step: many short pictures, each changing on its word.
- A new beat at every new person, thing, place, action or feeling: put it exactly on that word ("Lil Durk" -> the beat starts at "Lil"; "money" at "money";
  "prison cell" at "prison"). Beats are usually 2 to 4 words, never more than 5. Word 0 always starts a beat.
- A named person: show that person (the "people" column). Never show one named person for another. "a man", "you", "somebody" may be an unnamed person.
- Otherwise show exactly the thing said. Prefer a moving clip over a photo, people in action over empty places, close and clear over wide and dull.
- Words about a cell, bunk, tier, steel door, bars or toilet show the INSIDE of a jail or prison: never a building from outside, a bus or a van.
- Words about time inside show prison, never a famous person partying. Words about home and family show family. Neighborhood and brotherhood mean
  American, Black urban life. Lines with no concrete thing get a picture with the right feeling.
- A list ("pride, anger, fear") gets one beat per item when each is at least 2 words apart, else one beat for the group.
- Lines about the narrator himself, the viewer, or life in general never show a famous person: use unnamed people (unnamed performers, crews, cars
  and jewelry are fine on lines about money, success, music or night life).
- Advice and abstract words: a person doing the closest everyday thing in a real city setting (thinking alone, talking seriously, working, with family). No party,
  concert, smiling selfie or celebration on a serious line. Comments, likes, sharing, live chat: hands on a phone. His platform or show: a microphone or studio.
- Never a number, date or sign on screen that contradicts what is said; a piece marked (TV text on screen) only where that text cannot mislead.
- Vary: do not repeat a picture in nearby beats; use many different ones.
For each beat: "w" = the word number, "a" = best footage id, "b" = 5 other ids that show the same thing (used if "a" was just shown, or to split a long beat).
"pop": one or two of the words spoken in this beat, in capitals, shown big on screen at that moment ("26 YEARS", "GUILTY", "$100 MILLION"). Only for
a number, money, a verdict or the one strong word of a thought; about one beat in six; otherwise empty.
"tag": ONLY when the beat introduces a person by name, a place, a year or a big number for the first time: 1-3 words in capitals ("LIL DURK", "26 YEARS").
Answer with JSON only: {"beats":[{"w":0,"a":"id","b":["id","id","id","id","id"],"tag":"","pop":""}]}`;

/** From the model's beats to slot times: on the word, never shorter than BEAT.min, long ones split with the spare pictures. */
export function slotTimes(run, beats) {
  const n = run.words.length;
  const list = [...new Map((beats || []).filter((b) => Number.isInteger(b.w) && b.w >= 0 && b.w < n).map((b) => [b.w, b])).values()].sort((a, b) => a.w - b.w);
  if (!list.length || list[0].w !== 0) list.unshift({ w: 0, a: list[0]?.a, b: list[0]?.b || [] });
  const at = (i) => (i === 0 ? run.from : Math.max(run.from, run.words[i].s - BEAT.lead));
  const kept = [];
  for (const b of list) { const t = at(b.w); const p = kept[kept.length - 1]; if (p && t - p.start < (b.tag && p.tag ? BEAT.named : BEAT.min)) {
      // a name said too soon for its own picture takes over this one
      if (b.tag && !p.tag) { p.tag = b.tag; p.want = [b.a, ...(b.b || []), ...p.want]; } else p.want.push(b.a);
      if (!p.pop && b.pop) { p.pop = b.pop; p.popAt = t; }
      continue;
    } kept.push({ w: b.w, start: t, tag: b.tag || '', pop: b.pop || '', popAt: t, want: [b.a, ...(b.b || [])] }); }
  if (kept.length > 1 && run.to - kept[kept.length - 1].start < BEAT.min) kept.pop();
  const out = [];
  kept.forEach((k, i) => {
    const end = kept[i + 1]?.start ?? run.to; const lastWord = kept[i + 1]?.w ?? n;
    const cuts = [k.start];
    // a long beat is cut again at word starts, about every BEAT.split seconds
    while (end - cuts[cuts.length - 1] > BEAT.max) {
      const from = cuts[cuts.length - 1];
      const near = run.words.map((w) => w.s - BEAT.lead).filter((s) => s - from >= BEAT.min && end - s >= BEAT.min && s - from <= BEAT.max).sort((a, b) => Math.abs(a - from - BEAT.split) - Math.abs(b - from - BEAT.split))[0];
      cuts.push(near ?? Math.min(from + BEAT.split, end - BEAT.min));
    }
    cuts.forEach((c, j) => {
      const stop = cuts[j + 1] ?? end;
      const ws = run.words.slice(k.w, lastWord).filter((w) => w.s - BEAT.lead < stop - 0.001 && w.e > c);
      out.push({ start: +c.toFixed(3), end: +stop.toFixed(3), text: ws.map((w) => w.w).join(' '), unit: ws[0]?.unit || run.words[k.w].unit, section: run.section, jewel: ws.length > 0 && ws.every((w) => w.jewel), tag: j === 0 ? k.tag : '', pop: k.popAt >= c - 0.001 && k.popAt < stop ? k.pop : '', popAt: k.popAt, want: j ? [...k.want.slice(j), ...k.want.slice(0, j)] : k.want });
    });
  });
  return out;
}

/** Where a picture is, as far as prison words care: 'cell', 'inside' (elsewhere behind the walls), 'outside' or '' (not about prison). */
export function placeOf(a) {
  const t = `${(a.tags || []).join(' ')} ${a.desc || ''}`.toLowerCase();
  if (/\b(cells?(?![ -]?phones?)|cell-door|bunks?)\b/.test(t)) return 'cell';
  if (/\b(inmates?|dayroom|cellblock|prison yard|prison-yard|jail dorm|visiting room)\b/.test(t)) return 'inside';
  if (/\b(prison|jail|correction|corrections|detention)\b/.test(t)) return 'outside';
  return '';
}

/** A stand-in never takes the viewer out of the place that was asked for: a cell stays a cell, inside stays inside. */
const staysPut = (first, a) => {
  const want = first ? placeOf(first) : '';
  return want === 'cell' ? placeOf(a) === 'cell' : want === 'inside' ? ['cell', 'inside'].includes(placeOf(a)) : true;
};

/**
 * One picture for every slot. The picture asked for comes first, also when it is calm (every shot gets a camera move) or was
 * shown before; only then one like it; never one from another place.
 */
export function fill(slots, assets, ok = () => true) {
  const byId = new Map(assets.map((a) => [a.id, a])); const uses = new Map(); const perSource = {};
  const source = (a) => a.source_url || a.id;
  const limit = (a) => (a.people.length ? BEAT.maxUses : BEAT.sceneUses);
  const times = (a) => (uses.get(a.id) || []).length;
  const free = (a, s, gap) => a.kind !== 'soundbite' && !a.bad && ok(a, s) && a.seconds + 0.05 >= s.end - s.start && !(uses.get(a.id) || []).some((t) => Math.abs(t - s.start) < gap);
  const strict = (a, s) => lively(a) && free(a, s, BEAT.apart) && times(a) < limit(a) && (perSource[source(a)] || 0) < BEAT.perSource;
  let relaxed = 0; let asWished = 0; let prev = null;
  for (const s of slots) {
    // a wish that is not allowed here still says what kind of picture was meant: something like it, without that person
    const asked = s.want.map((id) => byId.get(id)).filter(Boolean);
    const wished = asked.filter((a) => ok(a, s));
    const first = wished[0] || (asked[0] && { people: [], tags: asked[0].tags, desc: asked[0].desc });
    const alike = (a) => (!first ? 0 : (a.people.some((p) => first.people.some((q) => q.name === p.name)) ? 100 : 0) + a.tags.filter((t) => first.tags.includes(t)).length * 10) + a.quality + (a.kind === 'clip' ? 3 : 0) - times(a) * 4;
    // never another person than the wished one
    const sameWho = (a) => !first || (first.people.length ? a.people.some((p) => first.people.some((q) => q.name === p.name)) : !a.people.length);
    const near = () => assets.filter((a) => sameWho(a) && staysPut(first, a)).sort((a, b) => alike(b) - alike(a));
    const close = (a) => !first || (first.people.length ? sameWho(a) : a.tags.filter((t) => first.tags.includes(t)).length >= Math.min(2, first.tags.length || 2));
    const asks = (gap, most) => (a) => a.id !== prev && free(a, s, gap) && times(a) < most(a);
    let pick = wished.find((a) => lively(a) && asks(BEAT.apart, () => 1)(a)) || wished.find(asks(BEAT.apart, () => 1))
      || wished.find(asks(BEAT.apart, limit)) || wished.find(asks(BEAT.again, (a) => limit(a) + 1));
    if (pick) asWished++;
    pick ||= near().find((a) => strict(a, s) && !times(a) && close(a) && a.id !== prev) || near().find((a) => strict(a, s) && alike(a) >= 10 && a.id !== prev);
    if (!pick) {
      const least = () => near().sort((a, b) => times(a) - times(b) || alike(b) - alike(a)); // bending a rule: the least shown one
      pick = least().find((a) => free(a, s, BEAT.again) && times(a) < 3 && alike(a) >= 10 && a.id !== prev) || wished.find((a) => free(a, s, 6) && a.id !== prev) || least().find((a) => free(a, s, 6) && a.id !== prev)
        || (first && (first.people.length || ['cell', 'inside'].includes(placeOf(first))) ? least().find((a) => free(a, s, 1) && a.id !== prev) : null) // sooner again rather than another person or place
        || assets.filter((a) => !a.people.length && free(a, s, 6) && a.id !== prev).sort((a, b) => Number(staysPut(first, b)) - Number(staysPut(first, a)) || times(a) - times(b) || alike(b) - alike(a))[0]; relaxed++; }
    if (!pick) throw new Error(`no picture for "${s.text}" at ${fmtT(s.start)}`);
    const len = s.end - s.start; const n = times(pick); const starts = liveStarts(pick, len);
    s.asset = pick; s.in = +starts[n % starts.length].toFixed(3);
    uses.set(pick.id, [...(uses.get(pick.id) || []), s.start]); perSource[source(pick)] = (perSource[source(pick)] || 0) + 1; prev = pick.id;
  }
  return { relaxed, asWished, used: uses.size };
}

export const CHECK_SYSTEM = `You check the pictures of a fast street documentary before it is made. Each row is one picture on screen while the words in
[brackets] are said; the words around them are context. Look for rows where a viewer would NOT see what is being said: the wrong place (words about
a cell must show the inside of a cell, not a building, bus or van), the wrong thing or action, a picture that contradicts the words, or one only
vaguely related while FOOTAGE holds a clearly closer one. For each such row give "ids": up to 3 footage ids that show it better, best first. Never
put one named person for another, and no famous person on lines about the narrator, the viewer or life in general. Leave every good row out.
Answer with JSON only: {"fix":[{"n":12,"ids":["id","id"]}]}`;

/** Replace the pictures a check found off, where a better one may be shown there. Returns how many changed. */
export function mend(slots, fixes, assets, ok = () => true) {
  const byId = new Map(assets.map((a) => [a.id, a])); let mended = 0;
  for (const f of fixes || []) {
    const i = Number(f?.n) - 1; const s = slots[i]; if (!s?.asset) continue;
    const others = (id) => slots.filter((x) => x !== s && x.asset?.id === id);
    const better = (f.ids || []).map((id) => byId.get(id)).find((a) => a && a.id !== s.asset.id && a.kind !== 'soundbite' && !a.bad && ok(a, s)
      && a.seconds + 0.05 >= s.end - s.start && a.id !== slots[i - 1]?.asset.id && a.id !== slots[i + 1]?.asset.id
      && others(a.id).length < (a.people.length ? BEAT.maxUses : BEAT.sceneUses) + 1 && others(a.id).every((x) => Math.abs(x.start - s.start) >= BEAT.again));
    if (!better) continue;
    const starts = liveStarts(better, s.end - s.start);
    s.asset = better; s.in = +starts[others(better.id).length % starts.length].toFixed(3); mended++;
  }
  return mended;
}

const shotOf = (a) => ({ file: a.file, videoId: youtubeId(a.source_url) || a.source_url || '', channel: a.channel || '', title: a.source_title || '', crop: a.crop || null });

/** Moving pictures of the person in a spoken clip, shown while it talks, so that no clip stands still on screen. */
export function cutawaysFor(sound, assets, who, slots, want = 8) {
  const used = new Map(); for (const s of slots) used.set(s.asset.id, (used.get(s.asset.id) || 0) + 1);
  const out = {}; const taken = new Set();
  sound.forEach((c, i) => {
    const names = who.get(c.key) || []; if (!names.length) return;
    const mine = assets.filter((a) => a.kind === 'clip' && !a.bad && !taken.has(a.id) && !a.text_on_screen && // a station's graphics would fight our captions
       a.seconds >= BEAT.cutaway + 0.1 && lively(a) && (who.get(a.id) || []).some((n) => names.includes(n)))
      .sort((a, b) => (used.get(a.id) || 0) - (used.get(b.id) || 0) || b.quality - a.quality).slice(0, want);
    for (const a of mine) taken.add(a.id);
    if (mine.length) out[i + 1] = mine.map((a) => ({ ...shotOf(a), in: +liveStarts(a, BEAT.cutaway)[0].toFixed(3), seconds: a.seconds }));
  });
  return out;
}

export async function placeBeats(job, parsed, voice, assets, sound = [], pack = null) {
  const usable = assets.filter((a) => a.kind !== 'soundbite' && !a.bad);
  const who = subjects(usable);
  const sectionText = new Map(parsed.sections.map((s) => [s.n, `${s.title} ${s.items.map((i) => i.text || '').join(' ')}`]));
  const allowed = (a, section) => mentioned(who.get(a.id) || [], sectionText.get(section) || '');
  const runs = narrationRuns(voice.timeline);
  job.progress(`beats for ${runs.length} stretches of narration, ${usable.length} pictures`);
  // LLM_BY_HAND: the questions are written to asks/ and answered outside the server (a subscription tool), no paid calls
  const hand = process.env.LLM_BY_HAND ? job.sub('asks') : null;
  let done = 0; const waiting = [];
  const parts = await pool(runs, 3, async (run, n) => {
    const words = run.words.map((w, i) => `${i}:${w.w}`).join(' ');
    const catalog = menuFor(usable.filter((a) => allowed(a, run.section)), who, sectionText.get(run.section)).map(line).join('\n');
    const system = `${SYSTEM}\n\nFOOTAGE (id | kind | people | tags | action | mood | what is seen)\n${catalog}`;
    const user = `VIDEO: ${parsed.title}\nSECTION: ${parsed.sections.find((s) => s.n === run.section)?.title || ''}\n\nWORDS\n${words}`;
    let ans;
    if (hand) {
      const key = `beats-${String(n + 1).padStart(2, '0')}-${sha1(system + user).slice(0, 8)}`; const file = path.join(hand, key + '.json');
      if (!fs.existsSync(file)) { fs.writeFileSync(path.join(hand, key + '.txt'), `${system}\n\n${user}\n`); waiting.push(key); return []; }
      const raw = fs.readFileSync(file, 'utf8'); ans = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1));
    } else ans = await askJson(job.L, { stage: 'beats', effort: 'medium', maxTokens: 30000, system, user });
    job.progress(`beats ${++done}/${runs.length}`);
    return slotTimes(run, ans.beats);
  });
  const bad = parts.find((p) => p?.error); if (bad) throw new Error(bad.error);
  if (waiting.length) throw new Error(`${waiting.length} questions wait for an answer in ${hand}`);
  const slots = parts.flat().sort((a, b) => a.start - b.start);
  // a known face only in the chapter about them, or while their name is being said
  const titles = new Map(parsed.sections.map((s) => [s.n, s.title]));
  slots.forEach((s, i) => { s.near = slots.slice(Math.max(0, i - 6), i + 5).map((x) => x.text).join(' '); });
  // ban.json of the job: pieces not to use in this video after a look (e.g. other people's podcast hosts, who read as the narrator)
  const ban = new Set(job.load('ban') || []);
  const fits = (a, s) => !ban.has(a.id) && allowed(a, s.section) && mentioned(who.get(a.id) || [], `${titles.get(s.section) || ''} ${s.near}`);
  // the frames of what the video wants are looked at first, so that a talking head, a blur or subtitles never get in (EYE_CHECK=off skips it)
  const byId = new Map(usable.map((a) => [a.id, a]));
  let looked = {};
  const look = async (list) => { if (pack && process.env.EYE_CHECK !== 'off') looked = await (await import('./eye.mjs')).lookAtShots(job, pack, list.filter(Boolean), usable); };
  await look(slots.flatMap((s) => s.want.map((id) => byId.get(id))));
  const clean = (a, s) => !looked[a.id] && fits(a, s);
  let stats;
  // a stand-in that was not asked for may be new to the eye: look, and place again without what fails
  for (let round = 0; round < 3; round++) {
    stats = fill(slots, usable, clean);
    await look(slots.map((s) => s.asset));
    if (!slots.some((s) => looked[s.asset.id])) break;
  }
  if (slots.some((s) => looked[s.asset.id])) stats = fill(slots, usable, clean);
  // a second look: every picture against its words, and the ones that are off are replaced (PICTURE_CHECK=off skips it)
  let mended = 0;
  if (process.env.PICTURE_CHECK !== 'off') {
    const number = new Map(slots.map((s, i) => [s, i + 1]));
    const rows = (part) => part.map((s) => { const i = number.get(s) - 1; return `${i + 1} | ${slots.slice(Math.max(0, i - 2), i).map((x) => x.text).join(' ')} [${s.text}] ${slots.slice(i + 1, i + 3).map((x) => x.text).join(' ')} | ${s.asset.id}: ${s.asset.desc}`; }).join('\n');
    const answers = await pool(runs, 3, async (run, n) => {
      const catalog = menuFor(usable.filter((a) => allowed(a, run.section) && !looked[a.id]), who, sectionText.get(run.section), BEAT.checkMenu, BEAT.checkPerson).map(line).join('\n');
      const system = `${CHECK_SYSTEM}\n\nFOOTAGE (id | kind | people | tags | action | mood | what is seen)\n${catalog}`;
      const user = `VIDEO: ${parsed.title}\nSECTION: ${parsed.sections.find((s) => s.n === run.section)?.title || ''}\n\nROWS (n | words | picture)\n${rows(parts[n])}`;
      if (!hand) return (await askJson(job.L, { stage: 'check', effort: 'low', maxTokens: 20000, system, user })).fix;
      const key = `check-${String(n + 1).padStart(2, '0')}-${sha1(system + user).slice(0, 8)}`; const file = path.join(hand, key + '.json');
      if (!fs.existsSync(file)) { fs.writeFileSync(path.join(hand, key + '.txt'), `${system}\n\n${user}\n`); waiting.push(key); return []; }
      const raw = fs.readFileSync(file, 'utf8'); return JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1)).fix;
    });
    if (waiting.length) throw new Error(`${waiting.length} questions wait for an answer in ${hand}`);
    const failed = answers.find((a) => a?.error);
    if (failed) { if (/cost cap/.test(failed.error)) throw new CapError(failed.error); job.warn(`some pictures were not checked (${failed.error.slice(0, 160)})`); }
    const fixes = answers.flatMap((a) => (Array.isArray(a) ? a : []));
    await look(fixes.flatMap((f) => (f?.ids || []).map((id) => byId.get(id))));
    mended = mend(slots, fixes, usable, clean);
  }
  const tagged = new Set(); const overlays = []; let lastPop = -10; const popped = new Map();
  const swap = job.load('swap') || {};
  const everybody = [...new Set(usable.flatMap((a) => a.people.map((p) => p.name)))];
  const out = slots.map((s, i) => {
    const id = `t${i + 1}`;
    // swap.json of the job: pictures replaced after a look ({ "t12": "<pack id>" })
    const other = swap[id] && usable.find((x) => x.id === swap[id] && x.seconds + 0.05 >= s.end - s.start && fits(x, s)); // a person's own choice is taken as it is
    const a = other || s.asset; if (other) s.in = +liveStarts(other, s.end - s.start)[0].toFixed(3);
    const tag = String(s.tag || '').trim().toUpperCase();
    const named = everybody.filter((n) => mentioned([n], tag));
    if (tag && tag.length <= 24 && !s.jewel && !tagged.has(tag) && (!named.length || a.people.some((p) => named.includes(p.name)))) { tagged.add(tag); overlays.push({ slot: id, kind: 'tag', title: tag, lines: [] }); }
    const pop = String(s.pop || '').trim().toUpperCase();
    // a big word on its own word: not on a jewel card, not over a name tag, not two in a row
    // only a word that is heard right then (numbers may be written as digits), and not the same one again soon
    const said = norm(s.text).split(' ');
    const heard = /\d/.test(pop) || norm(pop).split(' ').every((w) => said.includes(w));
    if (pop && heard && pop.length <= 18 && !s.jewel && s.start - lastPop >= 5 && s.start - (popped.get(pop) ?? -99) >= 60 && overlays.at(-1)?.slot !== id) { lastPop = s.start; popped.set(pop, s.start); overlays.push({ slot: id, kind: 'pop', title: pop, lines: [], at: +Math.max(0, s.popAt - s.start).toFixed(3) }); }
    return { id, start: s.start, end: s.end, text: s.text, unit: s.unit, section: s.section, jewel: s.jewel, in: s.in, score: null, why: '', spare: [], shot: { key: a.id, file: a.file, a: 0, b: a.seconds, len: a.seconds, videoId: youtubeId(a.source_url) || a.source_url || '', channel: a.channel || '', title: a.source_title || '', shows: a.desc, setting: a.tags[0] || '', quality: a.quality, people: a.people.length ? 'identifiable' : 'none', who: a.people.map((p) => p.name), crop: a.crop || null, main: false } };
  });
  const sec = out.map((s) => s.end - s.start).sort((a, b) => a - b);
  const clips = out.filter((s) => usable.find((a) => a.id === s.shot.key)?.kind === 'clip').length;
  job.log(`beats: ${out.length} pictures, middle length ${sec[sec.length >> 1]?.toFixed(2)} s, longest ${sec[sec.length - 1]?.toFixed(2)} s, ${stats.used} different, ${Math.round((100 * clips) / out.length)}% moving, ${stats.asWished} as asked, ${stats.relaxed} where the reuse rule had to bend, ${mended} changed by the picture check`);
  const cutaways = cutawaysFor(sound, assets.filter((a) => a.kind !== 'soundbite' && !looked[a.id]), subjects(assets), slots);
  return { slots: out, overlays, cutaways, chapters: {}, funnel: { slots: out.length, used: stats.used, clips, relaxed: stats.relaxed, asWished: stats.asWished, mended } };
}

export async function preparePack(job, dir) {
  const assets = loadPack(dir);
  await stills(job, assets);
  await lengths(assets.filter((a) => a.kind !== 'photo'));
  job.log(`pack: ${assets.filter((a) => !a.bad).length} usable pieces (${assets.filter((a) => a.kind === 'clip').length} clips, ${assets.filter((a) => a.kind === 'photo').length} photos, ${assets.filter((a) => a.kind === 'soundbite').length} soundbites)`);
  return assets;
}
