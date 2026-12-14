// Step 6a: place. Sol sees every sentence and every checked clip, and decides which clip shows on which sentence,
// where the voice stops and a clip plays with its own sound, and what appears on screen. It also names what is still
// missing (one more search round follows). Code then checks every choice.
import { askJson } from '../lib.mjs';

export const PLACE = { share: 0.25, minShare: 0.2, maxShare: 0.35, soundMin: 6, soundMax: 30, retryNeeds: 2 };

const SYSTEM = `You are the senior editor of a faceless documentary channel. The host's voice narrates; real clips play.
You get every narration sentence (units) and every clip we found (clips). Decide:

1. "units": for each unit, the clips (1-3 ids) that play MUTED under it, best first. The picture must match the
   sentence: the right person, event or place. Never show a different person as the person talked about. If nothing
   matches, give an empty list (mood footage is used).
2. "sound": moments where the voice STOPS and a clip plays WITH ITS OWN SOUND, right after a unit: the person's own
   words, testimony, a reporter or judge saying the fact the narration just set up. The clip must have speech that
   makes sense on its own and follows from that unit. Sharp and short (8-20 s) beats long; skip rambling talk. Never use a clip that only repeats what the narration said.
   Aim for about {TARGET} seconds in total (about a quarter of the video), spread through the video, the first one
   early. Fewer is right when the clips are weak: never pad. Each clip at most once.
3. "overlays": what appears on screen, only where it helps. kinds: "tag" (1-3 word keyword, top-left), "fact" (side
   card: title and 2-3 short lines of hard facts), "name" (bottom-left: who is on screen, the first time only).
   Every fact, name and number must be in the script or in that clip's own data. At most one "fact" per section.
4. "missing": up to 2 searches that would fill the worst gaps, only if important: {"type":"news|words|broll|visuals",
   "ask":"...","why":"..."}. Empty when coverage is good.

Answer with JSON only:
{"units":[{"id":"u1","clips":["k3"]}],"sound":[{"after":"u4","clip":"k9","why":""}],
"overlays":[{"unit":"u1","kind":"tag|fact|name","title":"...","lines":["..."]}],"missing":[]}`;

export function catalog(pools, verdicts = {}) {
  const clips = [...new Map(Object.values(pools).flat().map((c) => [c.key, c])).values()].filter((c) => verdicts[c.key]?.usable !== false);
  return clips.map((c, i) => ({ k: `k${i + 1}`, clip: c }));
}

export const canSound = (c) => ['words', 'news'].includes(c.needType) && !!(c.text || c.quote) && c.seconds >= PLACE.soundMin && c.seconds <= PLACE.soundMax;

export function placeInput(parsed, plan, voice, cat) {
  const dur = new Map(voice.timeline.items.filter((i) => i.t === 'say').map((i) => [i.id, i.end - i.start]));
  const planned = new Map(plan.units.map((u) => [u.id, u]));
  const out = [`TITLE: ${parsed.title}`, `Narration: ${Math.round(voice.timeline.total)} s`, '', 'UNITS'];
  for (const s of parsed.sections) {
    out.push(`## SECTION ${s.n}: ${s.title}`);
    for (const it of s.items.filter((i) => i.t === 'say')) {
      const u = planned.get(it.id) || {};
      out.push(`${it.id} (${(dur.get(it.id) || 0).toFixed(1)}s): ${it.text}${u.see ? `  [wanted picture: ${u.see}]` : ''}${u.evidence ? `  [the script points to a clip: ${u.evidence.what}]` : ''}`);
    }
  }
  out.push('', 'CLIPS');
  for (const { k, clip: c } of cat) {
    out.push(`${k} | ${c.needType} | ${Math.round(c.seconds)}s${canSound(c) ? ' | can play with sound' : ''} | ${c.strong ? 'strong' : 'maybe'} | ${c.channel} | ${c.title || ''} | ${c.speaker || ''} | ${c.what || ''}${c.text ? ` | says: ${String(c.text).slice(0, 320)}` : ''}`);
  }
  return out.join('\n');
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

const numbersIn = (s) => (String(s).match(/\d[\d,]*/g) || []).map((x) => x.replace(/,/g, ''));

/** Keep only choices that hold up: known ids, speech clips within the length limits, share cap, grounded numbers. */
export function checkPlace(parsed, voice, cat, raw) {
  const fixes = [];
  const byK = new Map(cat.map((x) => [x.k, x.clip]));
  const units = parsed.sections.flatMap((s) => s.items.filter((i) => i.t === 'say').map((i) => ({ id: i.id, text: i.text, section: s.n })));
  const unitById = new Map(units.map((u) => [u.id, u]));
  const assign = {};
  for (const u of raw.units || []) if (unitById.has(u.id)) assign[u.id] = (u.clips || []).map((k) => byK.get(k)?.key).filter(Boolean).slice(0, 3);
  const narration = voice.timeline.total;
  const maxSound = (narration * PLACE.maxShare) / (1 - PLACE.maxShare);
  const sound = []; const used = new Set(); let seconds = 0;
  const order = new Map(units.map((u, i) => [u.id, i]));
  for (const s of [...(raw.sound || [])].sort((a, b) => (order.get(a.after) ?? 0) - (order.get(b.after) ?? 0))) {
    const c = byK.get(s.clip);
    if (!unitById.has(s.after) || !c) { fixes.push(`sound ${s.clip} after ${s.after}: unknown id`); continue; }
    if (!canSound(c)) { fixes.push(`sound ${s.clip}: not a usable speaking clip`); continue; }
    if (used.has(c.key) || sound.some((x) => x.after === s.after)) { fixes.push(`sound ${s.clip}: repeated`); continue; }
    if (seconds + c.seconds > maxSound) { fixes.push(`sound ${s.clip}: over the ${PLACE.maxShare * 100}% share`); continue; }
    used.add(c.key); seconds += c.seconds; sound.push({ after: s.after, key: c.key, seconds: c.seconds });
  }
  const scriptNumbers = new Set(numbersIn(units.map((u) => u.text).join(' ')));
  const clipNumbers = new Set(numbersIn(cat.map((x) => `${x.clip.text || ''} ${x.clip.title || ''} ${x.clip.what || ''}`).join(' ')));
  const overlays = []; const factSections = new Set(); const named = new Set();
  let tags = 0; const tagBudget = Math.max(1, Math.round(units.length / 6));
  for (const o of raw.overlays || []) {
    const u = unitById.get(o.unit);
    if (!u || !['tag', 'fact', 'name'].includes(o.kind) || !o.title) continue;
    const title = String(o.title).slice(0, o.kind === 'tag' ? 26 : 40);
    const lines = (Array.isArray(o.lines) ? o.lines : []).slice(0, 3).flatMap((l) => wrapLine(l));
    const unknown = numbersIn([title, ...lines].join(' ')).filter((n) => !scriptNumbers.has(n) && !clipNumbers.has(n));
    if (unknown.length) { fixes.push(`overlay "${title}": number ${unknown.join(',')} is not in the script or clips`); continue; }
    if (o.kind === 'fact') { if (factSections.has(u.section) || !lines.length) continue; factSections.add(u.section); }
    if (o.kind === 'name') { if (named.has(title.toLowerCase())) continue; named.add(title.toLowerCase()); }
    if (o.kind === 'tag' && ++tags > tagBudget) continue;
    overlays.push({ unit: u.id, kind: o.kind, title, lines });
  }
  const missing = (raw.missing || []).filter((m) => m?.ask && ['news', 'words', 'broll', 'visuals'].includes(m.type)).slice(0, PLACE.retryNeeds);
  return { assign, sound, overlays, missing, share: +(seconds / (narration + seconds || 1)).toFixed(3), fixes };
}

export async function placeClips(job, parsed, plan, voice, pools, verdicts) {
  const cat = catalog(pools, verdicts);
  if (!cat.length) throw new Error('no usable clips at all');
  const target = Math.round((voice.timeline.total * PLACE.share) / (1 - PLACE.share));
  const raw = await askJson(job.L, { stage: 'place', system: SYSTEM.replace('{TARGET}', String(target)), user: placeInput(parsed, plan, voice, cat), effort: 'high', maxTokens: 40000 });
  const out = checkPlace(parsed, voice, cat, raw);
  for (const f of out.fixes) job.log('place fix:', f);
  job.log(`place: ${out.sound.length} clips with sound (${Math.round(out.share * 100)}%), ${out.overlays.length} overlays, ${out.missing.length} still missing`);
  if (out.share < PLACE.minShare) job.warn(`clips with sound are ${Math.round(out.share * 100)}% (target ${PLACE.share * 100}%): not enough strong speaking clips`);
  return out;
}
