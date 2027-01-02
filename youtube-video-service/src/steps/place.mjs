// Step 7: place. The narration is cut into picture slots of 2.5-6 seconds at the natural breaks of the speech, using the real
// time of every word. Sol gives every slot a shot, reading what each shot really shows. Then Sol LOOKS at the exact frame
// chosen for every slot together with the words spoken over it; a picture that does not fit is replaced and checked again.
import fs from 'node:fs';
import path from 'node:path';
import { askJson, numbersIn, pool, sh, sha1, writeJson, fmtT, CapError } from '../lib.mjs';
import { libraryClips } from '../library.mjs';
import { hostClip, subjectsOf, topicsOf } from '../topics.mjs';

// A shot of the people in the story may stay longer than a place or an object shown for one word.
export const PLACE = { min: 2.2, person: { target: 4.8, max: 6 }, other: { target: 3, max: 4.2 }, reuseGap: 100, maxUses: 2, rounds: 3, pass: 6, batch: 10, ask: 35, perVideo: 12, share: { courthouse: 0.08, courtroom: 0.12 },
  // the people the video is about are what viewers came for: this much of the screen time, never long without them
  main: { share: 0.38, maxGap: 25, maxUses: 2, reuseGap: 100, perVideo: 40 } };

/** Cut every stretch of narration into slots at sentence, comma and unit ends. */
export function makeSlots(timeline, names = []) {
  const who = new Set(['he', 'him', 'his', ...names.flatMap((n) => String(n).toLowerCase().split(/\s+/)).filter((w) => w.length >= 4 && !['young', 'king', 'judge'].includes(w))]);
  const person = (ws) => ws.some((w) => who.has(w.w.toLowerCase().replace(/['\u2019]s$/, '').replace(/[^a-z0-9]/g, '')));
  const items = timeline.items.filter((i) => i.t === 'say' || i.t === 'clip');
  const runs = []; let run = null;
  for (const [i, it] of items.entries()) {
    if (it.t === 'clip') { run = null; continue; }
    if (run && run.says[run.says.length - 1].section !== it.section) { run.to = it.start; run = null; } // a new section starts with its own picture
    if (!run) { run = { from: i === 0 ? 0 : items[i - 1].t === 'clip' ? items[i - 1].end : it.start, says: [] }; runs.push(run); }
    run.says.push(it);
    const nx = items[i + 1]; run.to = nx ? (nx.t === 'clip' ? nx.start : null) : timeline.total;
  }
  const slots = [];
  for (const r of runs) {
    const last = r.says[r.says.length - 1]; const to = r.to ?? last.end;
    // possible cut points: strong at unit and sentence ends, weaker at commas, weakest between any two words
    const cuts = []; const words = r.says.flatMap((u) => u.words.map((w, k) => ({ ...w, unit: u.id, section: u.section, jewel: u.jewel, lastInUnit: k === u.words.length - 1 })));
    for (let i = 0; i < words.length - 1; i++) { const w = words[i]; cuts.push({ i, at: (w.e + words[i + 1].s) / 2, cost: w.lastInUnit ? 0 : /[.?!]["”’)]?$/.test(w.w) ? 0.3 : /[,;:]$/.test(w.w) ? 1 : 3 }); }
    // best path over the cut points (cost of the cut + distance from the target length)
    const pts = [{ at: r.from, i: -1, cost: 0 }, ...cuts, { at: to, i: words.length - 1, cost: 0 }];
    const best = pts.map(() => ({ c: Infinity, p: -1 })); best[0].c = 0;
    for (let b = 1; b < pts.length; b++) for (let a = b - 1; a >= 0; a--) {
      const len = pts[b].at - pts[a].at; if (len > 14) break;
      const kind = person(words.slice(pts[a].i + 1, pts[b].i + 1)) ? PLACE.person : PLACE.other;
      const off = len < PLACE.min ? (PLACE.min - len) * 6 : len > kind.max ? (len - kind.max) * 6 : Math.abs(len - kind.target) * 0.5;
      const c = best[a].c + off + pts[b].cost; if (c < best[b].c) best[b] = { c, p: a };
    }
    const path1 = []; for (let b = pts.length - 1; b > 0; b = best[b].p) path1.unshift([best[b].p, b]);
    for (const [a, b] of path1) {
      const ws = words.slice(pts[a].i + 1, pts[b].i + 1);
      slots.push({ start: +pts[a].at.toFixed(3), end: +pts[b].at.toFixed(3), text: ws.map((w) => w.w).join(' '), unit: ws[0]?.unit || null, section: ws[0]?.section || null, jewel: ws.length > 0 && ws.every((w) => w.jewel) });
    }
  }
  return slots.map((s, i) => ({ id: `t${i + 1}`, ...s }));
}

// someone else in the picture by their job: not the person the video is about, unless the description names him
const OTHER_ROLE = /\b(anchor|reporter|correspondent|host|lawyer|attorney|prosecutor|judge|officer|commentator|interviewer)\b/i;
const HOLIDAY_SHOT = /\b(christmas|xmas|holidays?|thanksgiving|snow\w*|elf|elves|santa|presents|gifts?|new year'?s)\b/i;
const HOLIDAY_SCRIPT = /christmas|xmas|thanksgiving|holiday|new year|easter|\bsnow/i;
const LAW_SHOT = /prison|jail|court|police|inmate|custody|correction|\bhmp\b|most haunted/i;
// [how a shot shows the country, how a script names it]
const FOREIGN = [
  [/\b(uk|u\.k\.|britain|british|england|scotland|wales|london|itv|hmp|ashwell)\b/i, /\b(uk|u\.k\.|britain|british|england|scotland|wales|london)\b/i],
  [/most haunted/i, /haunted/i],
  [/canada|canadian|ontario|toronto/i], [/singapore/i], [/romania|rahova|bucharest/i], [/(?<!new )\bmexic(o|an)\b/i], [/brazil/i],
  [/el salvador|salvadoran|\bcecot\b/i], [/russia|siberia/i], [/norway|norwegian|halden/i], [/australia/i], [/philippines|filipino/i], [/thailand|\bthai\b/i], [/japan/i], [/\b(china|chinese)\b/i],
].map(([shot, script = shot]) => [shot, script]);

const named = (text, subjects) => {
  const t = String(text || '').toLowerCase();
  return subjects.some((p) => { const n = String(p).toLowerCase(); return t.includes(n) || n.split(/\s+/).some((w) => w.length >= 4 && !['young', 'king', 'judge', 'walker', 'walka'].includes(w) && t.includes(w)); });
};

/** Every shot that may be shown muted: from the searches and from our library, each with its own description. */
export function shotCatalog(pools, looks, sound, library = [], { script = '', subjects = [] } = {}) {
  const holiday = HOLIDAY_SCRIPT.test(script);
  const usedSound = new Set(sound.map((s) => s.videoId + '@' + Math.round(s.in / 10)));
  const out = [];
  const clips = [...new Map(Object.values(pools).flat().map((c) => [c.key, c])).values()];
  const seen = new Set();
  for (const c of [...clips, ...library]) {
    const look = c.look || looks[c.key]; if (!look || hostClip(c, look)) continue;
    for (const s of look.shots || []) {
      if (!s.usable || s.text === 'large') continue;
      if (s.studio && s.people !== 'identifiable') continue;
      // anyone else talking is heard with their own sound or not shown at all
      if (s.people === 'identifiable' && (s.talking || s.studio) && (OTHER_ROLE.test(s.shows) || !(named(s.shows, subjects) || (named(c.title, subjects) && (c.identity === 'face' || c.who === 'main'))))) continue;
      const text = `${c.title} ${c.channel} ${s.shows}`;
      if (!holiday && HOLIDAY_SHOT.test(`${c.title} ${s.shows}`)) continue;
      if (LAW_SHOT.test(`${s.setting} ${text}`) && FOREIGN.some(([shot, inScript]) => shot.test(text) && !inScript.test(script))) continue;
      const id = `${c.videoId}@${Math.round((c.start || 0) + s.a)}@${c.job === 'library' ? c.key : ''}`; if (seen.has(id)) continue; seen.add(id);
      if (c.job !== 'library' && usedSound.has(c.videoId + '@' + Math.round(((c.start || 0) + s.a) / 10))) continue;
      out.push({ key: `${c.key}#${s.a}`, file: c.file, a: s.a, b: s.b, len: +(s.b - s.a).toFixed(2), videoId: c.videoId, channel: c.channel, title: c.title, type: c.needType, library: c.job === 'library', identity: c.identity || '', shows: s.shows, setting: s.setting, quality: s.quality, people: s.people, talking: s.talking, studio: s.studio, crop: s.crop, montage: !!s.montage });
    }
  }
  return out.map((s, i) => ({ k: `k${i + 1}`, ...s }));
}

const SYSTEM = `You are the picture editor of a faceless documentary channel (like the YouTube channel RapTime). The host's cloned voice narrates about real
legal cases, prison life and consequences. Every "slot" is a few seconds of narration with the exact words spoken. Give every slot the shot that
makes the viewer SEE what the words say.

How to choose:
- The picture follows what the words SAY, before who they are about. Words about prison, a cell, count, rules, food, a meal, commissary, a visit
  or a phone call show exactly that, even when a famous person is named. Someone walking free, on a stage or a red carpet never goes over words about
  their time inside: use a jail, a kitchen, a tray, prison walls or a court drawing of them.
- Words about a named person: show that person (the shot's description or title must name them). Never show a different named or recognisable person
  as if they were the one talked about, and never put a real person's face under words about crime, guilt or victims that are not about them.
- Words about an event, court, order, phone, car, prison routine, family, money, Christmas ...: show exactly that thing. "You hear the keys" = keys or a corridor.
- Viewers come for the person the video is about: shots marked MAIN show that person. They fill 35-40% of the screen time, and
  no more than about 25 seconds pass without one, unless the lines there are concretely about prison, court or another named
  thing. Reflective lines, questions, advice and "you" lines are open to a MAIN shot, not only lines with the name or "he".
- Loud MAIN pictures (stage, party, club, cash, laughing with a crowd) only on lines about career, money, fame or the name;
  calm ones (car, portrait, close-up, walking, street, court, news still) on reflective lines. On lines about prison, cells
  or time inside the picture stays prison, never that person walking free.
- Never show anyone else talking as a silent picture.
- Words with nothing concrete to show (a thought, advice, a question) get a calm MAIN shot or continue the scene around them.
  Never fill them with food, jewellery, money, a holiday, a family with children or a courthouse.
- A general picture (prison, court, Christmas, money) only when the words name that thing, and the same kind of general picture not again soon.
- The first 5 slots are the hook: the strongest, most specific pictures.
- Courthouses and empty courtrooms are the lazy choice: use them only when the words are about a court, a judge or a charge, never twice in a row.
- Vary: not the same source video in two slots in a row when there is a choice; a shot at most twice in the whole video, at
  least 100 seconds apart, a photo or portrait too. Prefer quality 7+.
- A shot must be at least as long as its slot.
- People talking to a camera are acceptable only when they are the person the words are about.
For each slot give 6 different shots, best first. Do not wish for a shot listed as already taken unless the slot is more than
100 seconds away from that time and it was taken only once.
Also:
- "overlays": few, only where text helps. kinds: "tag" (1-3 word keyword, a place, date or name when it first matters), "fact" (title and 2-3 short
  lines of hard facts, at most one per section, never on a jewel slot), "big" (one short number or phrase in the centre, like "38 YEARS", at the moment it is spoken; at most 4 in
  the video). Every fact and number must be in the script. About {OVERLAYS} overlays in total.
- "chapters": a short title for viewers for every section (2-5 words, no numbering, no internal wording like "opening" or "twist").
Answer with JSON only: {"slots":[{"t":"t1","shots":["k3","k9","k12","k20","k31","k44"]}],"overlays":[{"t":"t4","kind":"tag|fact|big","title":"...","lines":["..."]}],"chapters":[{"n":1,"title":"..."}]}`;

const CHECK = `You check the picture edit of a documentary. For each slot you get the words the viewer hears and one image with three moments of the shot on
screen (its start, middle and end, left to right), plus what the source says it is. Score 0-10 how well the picture fits the words: 9-10 shows exactly this; 7-8 clearly belongs; 6 = acceptable mood picture for a thought; 4-5 = random or
confusing (a calm picture of the main person over a reflective line, a question or advice is 6 or better); 0-3 = wrong: a person walking free, performing or posing over words about prison, food or their time inside; another person shown as the one talked about, contradicts the words, an unrelated place, blurry, a picture mostly of text or a logo, or it insults the
victims. The WHOLE shot counts: when any of the three moments shows something else (another scene, a quote or document that is not about these words, a name
banner of a stranger, an empty or blank picture), the score is 3 or lower. Be strict: a viewer should never ask "why am I seeing this?".
"want": when the score is below 6, say in at most 8 words what the picture should be.
Answer with JSON only: {"slots":[{"t":"t1","score":0,"why":"","want":""}]}`;

const line = (s) => `${s.k}${s.main ? ' MAIN' : ''} | ${s.len.toFixed(1)}s | ${s.library ? 'library' : s.type} | q${s.quality} | ${s.setting} | ${s.shows}${s.library ? '' : ` | title: ${s.title.slice(0, 80)}`}${s.talking ? ' | talking to camera or mic' : ''}`;

/** Mark the shots that show the person the video is about (someone recognisable, named by the source or the description). */
export function markMain(cat, people) {
  const subjects = subjectsOf(people);
  for (const s of cat) s.main = s.people === 'identifiable' && named(`${s.title || ''} ${s.shows || ''} ${s.identity || ''}`, subjects) && (!OTHER_ROLE.test(s.shows || '') || named(s.shows, subjects));
  return cat;
}

/** Words that must not get a face of the story over them: crimes, harm and victims. And words that name a thing to show. */
const NO_FACE = /\b(murder\w*|kill\w*|shot|shoot\w*|dead|death|rape\w*|assault\w*|abus\w*|victim\w*|traffick\w*|drugs?)\b/i;
const NAMED_THING = /\b(court\w*|judge|cells?|doors?|bars|fence|gate|phone|presents?|tree|toys|menu|meal|food|sandwich|potato|dinner|family|children|child|mother|yard|officer|count|christmas|holidays?|thanksgiving|letters?)\b/i;

/** Words about time inside, or the host's own life: what is shown must be that, never a famous face. */
const INSIDE = /\b(prison\w*|jail\w*|incarcerat\w*|inmate\w*|custody|institution\w*|locked|behind|count|bars|sentence\w*|commissary|tray|kitchen|i|i'm|i've|my)\b/i;
const PRISON_LINE = /\b(prison\w*|jail\w*|incarcerat\w*|inmate\w*|locked (up|in)|cells?|commissary|behind bars|time inside|doing time)\b/i;
const CAREER_LINE = /\b(career|music|songs?|albums?|rap\w*|money|cash|rich|paid|millions?|fame|famous|name|brand|stars?|stage|concerts?|fans?|label|records?|success\w*|tour\w*)\b/i;
const LOUD_SHOT = /\b(stage|perform\w*|concert|part(y|ies|ying)|night ?club|club|cash|money|bills|laughing|celebrat\w*|danc\w*)\b/i;

/** May this shot of the main person go over these words? Anything else always may. */
export function suits(shot, slot) {
  if (!shot.main) return true;
  const t = slot.text || '';
  if (PRISON_LINE.test(t) && !['prison', 'courtroom'].includes(shot.setting)) return false;
  return !(['stage', 'money', 'jewellery', 'crowd'].includes(shot.setting) || LOUD_SHOT.test(shot.shows || '')) || CAREER_LINE.test(t);
}
const openToFace = (text) => !NO_FACE.test(text) && !NAMED_THING.test(text) && !INSIDE.test(text);

/** Which slots may get a face and how many more seconds of it are needed. */
export function faceSlots(slots, isMain, share = PLACE.main.share) {
  const seconds = (list) => list.reduce((n, s) => n + s.end - s.start, 0);
  const need = Math.max(0, share * seconds(slots) - seconds(slots.filter((s) => isMain(s))));
  return { need, open: slots.filter((s) => !isMain(s) && !s.jewel && openToFace(s.text)) };
}

/** Seconds without the main person around this slot. */
export function faceGap(slots, i, isMain) {
  let a = i - 1; while (a >= 0 && !isMain(slots[a])) a--;
  let b = i + 1; while (b < slots.length && !isMain(slots[b])) b++;
  return (b < slots.length ? slots[b].start : slots[slots.length - 1].end) - (a >= 0 ? slots[a].end : slots[0].start);
}

// pictures that never fill a line that does not name them: [how the shot shows it, how the words name it]
const FILLER = [
  [/\b(food|meals?|meat|sandwich|tray|kitchen|dinner|cooking|burger|plate)\b/i, /\b(food|meals?|meat|sandwich|tray|kitchen|dinner|cook\w*|eat\w*|commissary)\b/i],
  [/jewell?ery|\b(rings?|jewels?|necklace|diamonds?|watch|chains(?!.link))\b/i, /jewel|\b(rings?|chains?|diamonds?|watch)\b/i],
  [/\b(money|cash|dollars?|banknotes|bills)\b/i, /\b(money|cash|dollars?|paid|pay|rich|bills|fee)\b/i],
  [HOLIDAY_SHOT, HOLIDAY_SCRIPT],
  [/\b(child|children|kids?|family|baby|toddler)\b/i, /\b(child|children|kids?|family|famil\w+|sons?|daughters?|father|mother|dad|mom|parents?)\b/i],
  [/court(house|room)/i, /\b(court\w*|judge|jury|charge\w*|trial|hearing|sentenc\w*|plea\w*|prosecut\w*)\b/i],
];
export const filler = (shot, text) => FILLER.some(([shows, words]) => shows.test(`${shot.setting} ${shot.shows}`) && !words.test(text));
const isMood = (s) => ['prison', 'street_night'].includes(s.setting) || /\b(cells?|corridors?|hallway|night|sky|clouds)\b/i.test(s.shows || '');

/** The ways to fill a slot nothing was wished for, best first; each a list of shots. */
export function fallbacks(cat, slot) {
  const text = slot.text || '';
  const plain = cat.filter((x) => !x.main && x.people !== 'identifiable' && !filler(x, text));
  const topics = topicsOf(text);
  return [
    !slot.jewel && openToFace(text) ? cat.filter((x) => x.main) : [],
    cat.filter((x) => (x.main ? !NO_FACE.test(text) : x.people !== 'identifiable') && !filler(x, text) && topicsOf(x.shows).some((t) => topics.includes(t))),
    plain.filter(isMood),
    plain,
  ];
}

/** Start, middle and end of the part of a shot that will be seen, side by side and cropped like the video: a shot can fade into another scene. */
async function strip(shot, inPt, len, out) {
  if (fs.existsSync(out)) return out;
  const c = { top: 0, bottom: 0, left: 0, right: 0, ...(shot.crop || {}) };
  const one = `crop=iw*${(1 - c.left - c.right).toFixed(3)}:ih*${(1 - c.top - c.bottom).toFixed(3)}:iw*${c.left}:ih*${c.top},scale=448:252:force_original_aspect_ratio=decrease,pad=448:252:(ow-iw)/2:(oh-ih)/2,setsar=1`;
  const at = [0.06, 0.5, 0.94].flatMap((q) => ['-ss', (inPt + len * q).toFixed(2), '-i', shot.file]);
  const r = await sh('nice', ['-n', '19', 'ffmpeg', '-hide_banner', '-loglevel', 'error', '-y', ...at, '-filter_complex', `[0:v]${one}[a];[1:v]${one}[b];[2:v]${one}[c];[a][b][c]hstack=inputs=3`, '-frames:v', '1', '-q:v', '4', out], { timeoutMs: 90_000 });
  return r.code === 0 && fs.existsSync(out) ? out : null;
}

/** Which part of the shot is used: the first time from its start, the second time from its end. null when it cannot be used here. */
export function fit(shot, slot, uses) {
  const len = slot.end - slot.start; const u = uses.get(shot.key) || [];
  const lim = shot.main ? PLACE.main : PLACE;
  if (shot.len + 0.02 < len || u.length >= lim.maxUses) return null;
  if (u.some((x) => Math.abs(x.at - slot.start) < lim.reuseGap)) return null;
  // every new use starts at another place in the shot: from the start, from the end, then in between
  const free = shot.len - len; const inPt = [Math.min(free, 0.2), free, free / 2, free / 4][u.length % 4];
  if (u.length && Math.abs(inPt - u[0].in) < 0.8 && free < 0.8 && slot.start - u[0].at < PLACE.reuseGap * 1.5) return null;
  return +(shot.a + Math.max(0, inPt)).toFixed(3);
}

export async function placeClips(job, parsed, plan, voice, choose) {
  const slots = makeSlots(voice.timeline, (plan.story.people || []).map((x) => x.name));
  const script = [parsed.title, ...parsed.sections.flatMap((s) => [s.title, ...s.items.map((i) => i.text || '')])].join(' ');
  const cat = markMain(shotCatalog(choose.pools, choose.looks, choose.sound, libraryClips(), { script, subjects: subjectsOf(plan.story.people) }), plan.story.people || []);
  if (cat.length < 20) throw new Error(`only ${cat.length} usable shots`);
  const byK = new Map(cat.map((s) => [s.k, s]));
  const plannedSee = new Map(plan.units.map((u) => [u.id, u.see]));
  const secTitle = new Map(parsed.sections.map((s) => [s.n, s.title]));
  const rows = (list) => { let sec = null, unit = null; return list.flatMap((s) => { const o = []; if (s.section !== sec) { sec = s.section; o.push(`## section ${sec}: ${secTitle.get(sec) || ''}`); } if (s.unit !== unit) { unit = s.unit; if (plannedSee.get(unit)) o.push(`(planned picture: ${plannedSee.get(unit)})`); } o.push(`${s.id} (${(s.end - s.start).toFixed(1)}s)${s.jewel ? ' [JEWEL: dark text card over the picture, any calm mood shot]' : ''}: ${s.text}`); return o; }); };
  job.progress(`placing ${slots.length} pictures from ${cat.length} shots`);
  const people = (plan.story.people || []).map((p) => `${p.name} (${p.role})`).join('; ');
  const raw = { slots: [], overlays: [], chapters: [] };
  const idx = new Map(slots.map((s, i) => [s.id, i]));
  const uses = new Map(); const chosen = new Map(); const tried = new Map(slots.map((s) => [s.id, new Set()])); const perVideo = {};
  const put = (slot, shot, inPt) => { chosen.set(slot.id, { k: shot.k, in: inPt }); uses.set(shot.key, [...(uses.get(shot.key) || []), { at: slot.start, in: inPt, slot: slot.id }]); tried.get(slot.id).add(shot.k); perVideo[shot.videoId] = (perVideo[shot.videoId] || 0) + 1; };
  const take = (slot) => { const c = chosen.get(slot.id); if (!c) return; const shot = byK.get(c.k); uses.set(shot.key, (uses.get(shot.key) || []).filter((x) => x.slot !== slot.id)); perVideo[shot.videoId]--; chosen.delete(slot.id); };
  const limit = (setting) => Math.max(2, Math.ceil(slots.length * (PLACE.share[setting] ?? 1)));
  const full = (shot) => shot.library && [...chosen.values()].filter((c) => { const x = byK.get(c.k); return x.library && x.setting === shot.setting; }).length >= limit(shot.setting);
  const beside = (slot) => { const i = idx.get(slot.id); return [i - 1, i + 1].map((j) => slots[j] && chosen.get(slots[j].id)).filter(Boolean).map((c) => byK.get(c.k)); };
  const tryPut = (slot, ks, loose = false) => {
    // another source video than the pictures next to it, when there is a choice
    const near = new Set(beside(slot).map((x) => x.videoId));
    const list = (ks || []).map((k) => byK.get(k)).filter(Boolean).sort((a, b) => Number(near.has(a.videoId)) - Number(near.has(b.videoId)));
    for (const shot of list) {
      if (!suits(shot, slot) || (tried.get(slot.id).has(shot.k) && !loose) || (!loose && full(shot)) || (!shot.library && (perVideo[shot.videoId] || 0) >= (shot.main ? PLACE.main.perVideo : PLACE.perVideo))) continue;
      const at = fit(shot, slot, uses); if (at != null) { put(slot, shot, at); return true; }
    }
    return false;
  };
  // the last way out, in order: the main person where the words allow it, the same situation, a neutral mood picture
  const anyMood = (s) => {
    const near = beside(s).map((x) => x.setting); const used = (x) => (uses.get(x.key) || []).length;
    const ranked = (list) => [...list].sort((a, b) => used(a) - used(b) || Number(near.includes(b.setting)) - Number(near.includes(a.setting)) || b.quality - a.quality).map((x) => x.k);
    for (const list of fallbacks(cat, s)) if (tryPut(s, ranked(list), true)) return true;
    const ok = tryPut(s, ranked(cat.filter((x) => x.library)), true);
    if (ok) job.warn(`only a filler picture was left for ${s.id}: ${s.text}`);
    return ok;
  };
  const dir = job.sub('match'); const scores = new Map(); const kept = new Map();
  const want = new Map(); const wish = new Map();
  const takenList = () => [...uses].flatMap(([key, u]) => { const k = cat.find((x) => x.key === key)?.k; return u.length ? [`${k} at ${u.map((x) => Math.round(x.at)).join(', ')}s`] : []; }).join('; ');

  // a long video is placed in parts: one request for everything runs past the 5 minute network limit.
  // Each part is put in place at once and the next one is told what is taken.
  for (let i = 0; i < slots.length; i += PLACE.ask) {
    const part = slots.slice(i, i + PLACE.ask); job.progress(`placing pictures ${i + 1}-${i + part.length} of ${slots.length}`);
    const taken = takenList();
    const ans = await askJson(job.L, { stage: 'place', effort: 'medium', maxTokens: 40000, system: SYSTEM.replace('{OVERLAYS}', String(Math.max(2, Math.round(part.length / 9)))), user: [`TITLE: ${parsed.title}`, `PEOPLE: ${people}`, '', `SLOTS (the first starts at ${Math.round(part[0].start)}s)`, ...rows(part), ...(taken ? ['', 'ALREADY TAKEN (shot at second)', taken] : []), '', 'SHOTS (id | length | from | quality | setting | what it shows)', ...cat.map(line)].join('\n') });
    for (const k of ['slots', 'overlays', 'chapters']) raw[k].push(...(ans[k] || []));
    for (const s of ans.slots || []) want.set(s.t, s.shots);
    for (const s of part) tryPut(s, want.get(s.id));
  }

  // one more ask for the slots still open, again in parts
  async function askOpen() {
    const all = slots.filter((s) => !chosen.has(s.id));
    for (let n = 0; n < all.length; n += PLACE.ask) {
      const open = all.slice(n, n + PLACE.ask);
      const free = cat.filter((s) => (uses.get(s.key) || []).length < PLACE.maxUses && !full(s));
      const ctx = open.map((s) => { const i = idx.get(s.id); const near = (j) => { const c = slots[j] && chosen.get(slots[j].id); return c ? byK.get(c.k).shows : '-'; }; return `${s.id} (${(s.end - s.start).toFixed(1)}s, at ${Math.round(s.start)}s)${s.jewel ? ' [JEWEL]' : ''}: ${s.text}\n   before: "${slots[i - 1]?.text || ''}" (picture: ${near(i - 1)}) | after: "${slots[i + 1]?.text || ''}" (picture: ${near(i + 1)})${wish.get(s.id) ? `\n   wanted: ${wish.get(s.id)}` : ''}\n   already refused: ${[...tried.get(s.id)].join(', ') || '-'}`; });
      const again = await askJson(job.L, { stage: 'place-again', effort: 'medium', maxTokens: 30000, system: SYSTEM.replace('{OVERLAYS}', '0') + '\nOnly the listed slots are still open. Give 6 different shots for each, best first, no overlays and no chapters. A shot already used within 100 seconds of the slot cannot be used.', user: [`TITLE: ${parsed.title}`, `PEOPLE: ${people}`, '', 'OPEN SLOTS', ...ctx, '', 'SHOTS STILL FREE', ...free.map((s) => line(s) + ((uses.get(s.key) || []).length ? ` | used at ${uses.get(s.key).map((x) => Math.round(x.at)).join(', ')}s` : ''))].join('\n') });
      const more = new Map((again.slots || []).map((s) => [s.t, s.shots]));
      for (const s of open) tryPut(s, more.get(s.id));
    }
  }

  writeJson(path.join(job.dir, 'catalog.json'), cat);
  if (process.env.AUDIT === 'manual') { // no paid checks: every slot gets a picture, the developer looks at the strips and corrects them in fix.json
    await askOpen();
    morePeople();
    for (const s of slots) if (!chosen.has(s.id)) { anyMood(s); job.log(`no wished picture was free for ${s.id}: ${s.text}`); }
    fs.rmSync(path.join(job.dir, 'strips'), { recursive: true, force: true }); // a strip of an earlier placing could have the same name
    const sd = job.sub('strips'); await pool(slots.filter((s) => chosen.has(s.id)), 3, (s) => { const c = chosen.get(s.id); return strip(byK.get(c.k), c.in, s.end - s.start, path.join(sd, `${s.id}_${c.k}.jpg`)); });
    return finish();
  }

  // ask again for slots without a usable shot, look at every new choice, replace what does not fit
  for (let round = 1; round <= PLACE.rounds; round++) {
    const open = slots.filter((s) => !chosen.has(s.id));
    if (open.length) {
      await askOpen();
      for (const s of open) if (!chosen.has(s.id)) {
        // nothing new fits: go back to the best picture seen before, else the ordered way out
        const b = kept.get(s.id); const ok = b && fit(byK.get(b.k), s, uses);
        if (b && ok != null) put(s, byK.get(b.k), ok);
        else anyMood(s);
      }
    }
    const look = slots.filter((s) => chosen.has(s.id) && scores.get(s.id)?.k !== chosen.get(s.id).k);
    const batches = []; for (let i = 0; i < look.length; i += PLACE.batch) batches.push(look.slice(i, i + PLACE.batch));
    const res = await pool(batches, 4, async (b) => {
      const list = []; const images = [];
      for (const s of b) { const c = chosen.get(s.id); const shot = byK.get(c.k); const f = await strip(shot, c.in, s.end - s.start, path.join(dir, `${s.id}_${shot.k}_${Math.round(c.in * 100)}.jpg`)); if (f) { list.push([s, shot]); images.push({ path: f }); } }
      if (!images.length) return;
      const ans = await askJson(job.L, { stage: 'match', effort: 'low', maxTokens: 8000, system: CHECK, images, user: `VIDEO: ${parsed.title}\nPEOPLE: ${people}\n` + list.map(([s, shot]) => `${s.id}${s.jewel ? ' (dark text card over it: any calm mood picture is fine)' : ''}: "${s.text}" | source: ${shot.library ? 'library' : shot.title}`).join('\n') + '\nThe images follow in the same order.' });
      for (const [s, shot] of list) { const v = (ans.slots || []).find((x) => x.t === s.id); if (v) scores.set(s.id, { k: shot.k, score: Number(v.score) || 0, why: String(v.why || '').slice(0, 160), want: String(v.want || '').slice(0, 80) }); }
    });
    if (res.some((r) => /cost cap/.test(r?.error || ''))) throw new CapError(res.find((r) => r?.error).error);
    const weak = slots.filter((s) => chosen.has(s.id) && scores.get(s.id)?.k === chosen.get(s.id).k && scores.get(s.id).score < PLACE.pass);
    job.log(`picture check round ${round}: ${look.length} looked at, ${weak.length} do not fit, ${slots.length - chosen.size} open`);
    if (round === PLACE.rounds || (!weak.length && chosen.size === slots.length)) break;
    for (const s of weak) { const v = scores.get(s.id); if (!kept.has(s.id) || kept.get(s.id).score < v.score) kept.set(s.id, { k: v.k, score: v.score }); wish.set(s.id, v.want); take(s); }
  }
  for (const s of slots) { // the best of all rounds wins
    const b = kept.get(s.id); const now = scores.get(s.id);
    if (b && now && b.score > now.score) { take(s); const at = fit(byK.get(b.k), s, uses); if (at != null) { put(s, byK.get(b.k), at); scores.set(s.id, { k: b.k, score: b.score, why: 'best of the rounds' }); } else tryPut(s, [now.k], true) || anyMood(s); }
  }
  morePeople();
  return finish();

  function morePeople() {
    const isMain = (s) => !!byK.get(chosen.get(s.id)?.k)?.main;
    const mains = cat.filter((x) => x.main);
    const left = new Set(faceSlots(slots, isMain).open);
    const mid = (s) => (s.start + s.end) / 2;
    let done = 0;
    while (mains.length && left.size) {
      const { need } = faceSlots(slots, isMain);
      // first break the long stretches without the face, then spread the rest as far from each other as possible
      const faces = slots.filter(isMain).map(mid);
      const next = [...left].map((s) => ({ s, long: faceGap(slots, idx.get(s.id), isMain) > PLACE.main.maxGap, far: Math.min(1e9, ...faces.map((x) => Math.abs(x - mid(s)))) }))
        .filter((x) => need > 0 || x.long).sort((a, b) => Number(b.long) - Number(a.long) || b.far - a.far)[0];
      if (!next) break;
      const s = next.s; left.delete(s);
      const old = chosen.get(s.id); const oldShot = old && byK.get(old.k); if (old) take(s);
      // the least shown face first
      const ks = [...mains].sort((a, b) => (uses.get(a.key) || []).length - (uses.get(b.key) || []).length || b.quality - a.quality).map((x) => x.k);
      if (tryPut(s, ks, true)) done++; else if (oldShot) put(s, oldShot, old.in);
    }
    const seconds = slots.filter(isMain).reduce((n, s) => n + s.end - s.start, 0);
    const share = seconds / slots.reduce((n, s) => n + s.end - s.start, 0);
    job.log(`faces: the main person is on screen ${Math.round(100 * share)}% of the narration pictures (${done} added, ${mains.length} shots of them)`);
    if (mains.length && share < 0.35) job.warn('the main person is on screen less than 35% of the time: too few usable shots or open lines');
  }

  function finish() {
  const out = slots.map((s) => { const c = chosen.get(s.id); if (!c) return { ...s, shot: null }; const { k, ...shot } = byK.get(c.k); return { ...s, shot, in: c.in, score: scores.get(s.id)?.k === k ? scores.get(s.id).score : null, why: scores.get(s.id)?.why || '', spare: (want.get(s.id) || []).filter((x) => x !== k && byK.has(x)).map((x) => byK.get(x)).filter((x) => x.len >= s.end - s.start && !uses.get(x.key)?.length && suits(x, s)).slice(0, 2) }; });
  const missing = out.filter((s) => !s.shot);
  if (missing.length) throw new Error(`${missing.length} moments have no picture`);
  const { overlays, fixes } = checkOverlays(slots, raw.overlays, parsed);
  for (const f of fixes) job.log('overlay fix:', f);
  const chapters = Object.fromEntries((raw.chapters || []).filter((c) => c?.title).map((c) => [c.n, String(c.title).replace(/^\d+[.)]\s*/, '').slice(0, 44)]));
  const sc = out.map((s) => s.score).filter((x) => x != null); const avg = +(sc.reduce((a, b) => a + b, 0) / (sc.length || 1)).toFixed(2);
  const weak = out.filter((s) => s.score != null && s.score < PLACE.pass).length;
  job.log(`place: ${out.length} pictures, average fit ${avg}, ${weak} still weak, ${out.filter((s) => s.shot.library).length} from the library, ${overlays.length} overlays`);
  if (weak > out.length * 0.08) job.warn(`${weak} of ${out.length} pictures are weak: too little fitting footage`);
  return { slots: out, overlays, chapters, funnel: { slots: out.length, shots: cat.length, avgFit: avg, weak, library: out.filter((s) => s.shot.library).length } };
  }
}

/** AUDIT=manual: nothing is rendered before a person has looked at the pictures and made the file "approved". */
export const awaitsEye = (dir) => process.env.AUDIT === 'manual' && !fs.existsSync(path.join(dir, 'approved'));

/** Every picture on sheets of 20 (strip + slot id) as sheets/pNN.jpg, and sheets/slots.txt with the words and the source. */
export async function contactSheets(job, place) {
  const strips = job.sub('strips'); const out = job.sub('sheets'); const have = fs.readdirSync(strips);
  for (const f of fs.readdirSync(out)) fs.rmSync(path.join(out, f), { force: true });
  // a saved strip is only reused for the very same piece: slot numbers stay when their pictures change
  const files = await pool(place.slots, 3, (s) => { const f = `${s.id}_${sha1(JSON.stringify([s.shot.file, s.in, +(s.end - s.start).toFixed(3)])).slice(0, 10)}.jpg`; return have.includes(f) ? path.join(strips, f) : strip(s.shot, s.in, s.end - s.start, path.join(strips, f)); });
  fs.writeFileSync(path.join(out, 'slots.txt'), place.slots.map((s) => [s.id, `${fmtT(s.start)} (${(s.end - s.start).toFixed(1)}s)`, s.text, s.shot.shows, `${s.shot.library ? 'library' : s.shot.channel} | ${s.shot.title} | ${s.shot.videoId}`].join('\t')).join('\n') + '\n');
  for (let p = 0; p * 20 < place.slots.length; p++) {
    const part = place.slots.slice(p * 20, p * 20 + 20); const name = `p${String(p + 1).padStart(2, '0')}`;
    const inputs = part.flatMap((_, i) => { const f = files[p * 20 + i]; return typeof f === 'string' ? ['-i', path.resolve(f)] : ['-f', 'lavfi', '-i', 'color=c=gray:s=672x126:d=0.04']; });
    fs.writeFileSync(path.join(out, `${name}.ass`), ['[Script Info]', 'ScriptType: v4.00+', 'PlayResX: 1344', 'PlayResY: 1260', '', '[V4+ Styles]',
      'Format: Name, Fontname, Fontsize, PrimaryColour, OutlineColour, Bold, BorderStyle, Outline, Alignment', 'Style: Id,Roboto,30,&H0000FFFF,&H00000000,-1,3,3,7', '', '[Events]', 'Format: Layer, Start, End, Style, Text',
      ...part.map((s, i) => `Dialogue: 0,0:00:00.00,0:10:00.00,Id,{\\pos(${(i % 2) * 672 + 4},${Math.floor(i / 2) * 126 + 4})}${s.id}`)].join('\n') + '\n');
    const chain = part.map((_, i) => `[${i}:v]scale=672:126,setsar=1[v${i}]`).join(';') + `;${part.map((_, i) => `[v${i}]`).join('')}concat=n=${part.length}:v=1:a=0,tile=2x10,ass=${name}.ass[s]`;
    const r = await sh('nice', ['-n', '19', 'ffmpeg', '-hide_banner', '-loglevel', 'error', '-y', ...inputs, '-filter_complex', chain, '-map', '[s]', '-frames:v', '1', '-q:v', '4', `${name}.jpg`], { cwd: out, timeoutMs: 5 * 60_000 });
    if (r.code !== 0) job.warn(`contact sheet ${name} failed: ${r.err.slice(-200)}`);
    fs.rmSync(path.join(out, `${name}.ass`), { force: true });
  }
}

/** Break a card line at word ends (never cut a word); at most 2 rows. */
export function wrapLine(text, width = 34) {
  const rows = [''];
  for (const w of String(text).split(/\s+/).filter(Boolean)) {
    const next = rows[rows.length - 1] ? `${rows[rows.length - 1]} ${w}` : w;
    if (next.length <= width || !rows[rows.length - 1]) rows[rows.length - 1] = next; else rows.push(w);
  }
  return rows.slice(0, 2);
}

/** Overlays that hold up: known slot, numbers that are in the script, one fact per section, few big ones, none on a jewel. */
export function checkOverlays(slots, raw, parsed) {
  const fixes = []; const byId = new Map(slots.map((s) => [s.id, s])); const out = [];
  const nums = new Set(numbersIn(parsed.sections.flatMap((s) => s.items.map((i) => i.text || '')).join(' ')));
  const facts = new Set(); let big = 0; const busy = new Set();
  for (const o of raw || []) {
    const s = byId.get(o.t); if (!s || !['tag', 'fact', 'big'].includes(o.kind) || !o.title || s.jewel || busy.has(s.id)) continue;
    const title = String(o.title).slice(0, o.kind === 'fact' ? 40 : 28); const lines = o.kind === 'fact' ? (o.lines || []).slice(0, 3).flatMap((l) => wrapLine(l)) : [];
    const bad = numbersIn([title, ...lines].join(' ')).filter((n) => !nums.has(n));
    if (bad.length) { fixes.push(`"${title}": number ${bad.join(', ')} is not in the script`); continue; }
    if (o.kind === 'fact') { if (facts.has(s.section) || !lines.length) continue; facts.add(s.section); }
    if (o.kind === 'big' && ++big > 4) continue;
    busy.add(s.id); out.push({ slot: s.id, kind: o.kind, title, lines });
  }
  return { overlays: out, fixes };
}
