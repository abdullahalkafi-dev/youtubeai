// Step 7: place. The narration is cut into picture slots of 2.5-6 seconds at the natural breaks of the speech, using the real
// time of every word. Sol gives every slot a shot, reading what each shot really shows. Then Sol LOOKS at the exact frame
// chosen for every slot together with the words spoken over it; a picture that does not fit is replaced and checked again.
import fs from 'node:fs';
import path from 'node:path';
import { askJson, numbersIn, pool, sh, writeJson, CapError } from '../lib.mjs';
import { libraryClips } from '../library.mjs';

export const PLACE = { min: 2.6, target: 4.6, max: 6.8, reuseGap: 100, maxUses: 2, rounds: 3, pass: 6, batch: 10, perVideo: 12, share: { courthouse: 0.08, courtroom: 0.12 } };

/** Cut every stretch of narration into slots at sentence, comma and unit ends. */
export function makeSlots(timeline) {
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
      const off = len < PLACE.min ? (PLACE.min - len) * 6 : len > PLACE.max ? (len - PLACE.max) * 6 : Math.abs(len - PLACE.target) * 0.5;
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

/** Every shot that may be shown muted: from the searches and from our library, each with its own description. */
export function shotCatalog(pools, looks, sound, library = []) {
  const usedSound = new Set(sound.map((s) => s.videoId + '@' + Math.round(s.in / 10)));
  const out = [];
  const clips = [...new Map(Object.values(pools).flat().map((c) => [c.key, c])).values()];
  const seen = new Set();
  for (const c of [...clips, ...library]) {
    const look = c.look || looks[c.key]; if (!look) continue;
    for (const s of look.shots || []) {
      if (!s.usable || s.text === 'large') continue;
      if (s.studio && s.people !== 'identifiable') continue;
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
- Words about a named person: show that person (the shot's description or title must name them). Never show a different named or recognisable person
  as if they were the one talked about, and never put a real person's face under words about crime, guilt or victims that are not about them.
- Words about an event, court, order, phone, car, prison routine, family, money, Christmas ...: show exactly that thing. "You hear the keys" = keys or a corridor.
- Words that are a thought or a question: continue the scene of the words around it (the cell, the car at night, the courtroom), so shots tell one
  small scene and do not jump around at random.
- The first 5 slots are the hook: the strongest, most specific pictures.
- Courthouses and empty courtrooms are the lazy choice: use them only when the words are about a court, a judge or a charge, never twice in a row.
- Vary: do not use shots of one source video more than twice in a row; a shot at most twice in the whole video and far apart. Prefer quality 7+.
- A shot must be at least as long as its slot.
- People talking to a camera are acceptable only when they are the person the words are about.
For each slot give 3 different shots, best first.
Also:
- "overlays": few, only where text helps. kinds: "tag" (1-3 word keyword, a place, date or name when it first matters), "fact" (title and 2-3 short
  lines of hard facts, at most one per section, never on a jewel slot), "big" (one short number or phrase in the centre, like "38 YEARS", at the moment it is spoken; at most 4 in
  the video). Every fact and number must be in the script. About {OVERLAYS} overlays in total.
- "chapters": a short title for viewers for every section (2-5 words, no numbering, no internal wording like "opening" or "twist").
Answer with JSON only: {"slots":[{"t":"t1","shots":["k3","k9","k12"]}],"overlays":[{"t":"t4","kind":"tag|fact|big","title":"...","lines":["..."]}],"chapters":[{"n":1,"title":"..."}]}`;

const CHECK = `You check the picture edit of a documentary. For each slot you get the words the viewer hears and one image with three moments of the shot on
screen (its start, middle and end, left to right), plus what the source says it is. Score 0-10 how well the picture fits the words: 9-10 shows exactly this; 7-8 clearly belongs; 6 = acceptable mood picture for a thought; 4-5 = random or
confusing; 0-3 = wrong: another person shown as the one talked about, contradicts the words, an unrelated place, blurry, a picture mostly of text or a logo, or it insults the
victims. The WHOLE shot counts: when any of the three moments shows something else (another scene, a quote or document that is not about these words, a name
banner of a stranger, an empty or blank picture), the score is 3 or lower. Be strict: a viewer should never ask "why am I seeing this?".
"want": when the score is below 6, say in at most 8 words what the picture should be.
Answer with JSON only: {"slots":[{"t":"t1","score":0,"why":"","want":""}]}`;

const line = (s) => `${s.k} | ${s.len.toFixed(1)}s | ${s.library ? 'library' : s.type} | q${s.quality} | ${s.setting} | ${s.shows}${s.library ? '' : ` | title: ${s.title.slice(0, 80)}`}${s.talking ? ' | talking to camera or mic' : ''}`;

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
  if (shot.len + 0.02 < len || u.length >= PLACE.maxUses) return null;
  if (u.some((x) => Math.abs(x.at - slot.start) < PLACE.reuseGap)) return null;
  const free = shot.len - len; const inPt = u.length ? free : Math.min(free, 0.2);
  if (u.length && Math.abs(inPt - u[0].in) < 0.8 && free < 0.8 && slot.start - u[0].at < PLACE.reuseGap * 1.5) return null;
  return +(shot.a + Math.max(0, inPt)).toFixed(3);
}

export async function placeClips(job, parsed, plan, voice, choose) {
  const slots = makeSlots(voice.timeline);
  const cat = shotCatalog(choose.pools, choose.looks, choose.sound, libraryClips());
  if (cat.length < 20) throw new Error(`only ${cat.length} usable shots`);
  const byK = new Map(cat.map((s) => [s.k, s]));
  const plannedSee = new Map(plan.units.map((u) => [u.id, u.see]));
  const secTitle = new Map(parsed.sections.map((s) => [s.n, s.title]));
  const rows = (list) => { let sec = null, unit = null; return list.flatMap((s) => { const o = []; if (s.section !== sec) { sec = s.section; o.push(`## section ${sec}: ${secTitle.get(sec) || ''}`); } if (s.unit !== unit) { unit = s.unit; if (plannedSee.get(unit)) o.push(`(planned picture: ${plannedSee.get(unit)})`); } o.push(`${s.id} (${(s.end - s.start).toFixed(1)}s)${s.jewel ? ' [JEWEL: dark text card over the picture, any calm mood shot]' : ''}: ${s.text}`); return o; }); };
  job.progress(`placing ${slots.length} pictures from ${cat.length} shots`);
  const people = (plan.story.people || []).map((p) => `${p.name} (${p.role})`).join('; ');
  const raw = await askJson(job.L, { stage: 'place', effort: 'high', maxTokens: 60000, system: SYSTEM.replace('{OVERLAYS}', String(Math.max(5, Math.round(slots.length / 9)))), user: [`TITLE: ${parsed.title}`, `PEOPLE: ${people}`, '', 'SLOTS', ...rows(slots), '', 'SHOTS (id | length | from | quality | setting | what it shows)', ...cat.map(line)].join('\n') });

  const uses = new Map(); const chosen = new Map(); const tried = new Map(slots.map((s) => [s.id, new Set()])); const perVideo = {};
  const put = (slot, shot, inPt) => { chosen.set(slot.id, { k: shot.k, in: inPt }); uses.set(shot.key, [...(uses.get(shot.key) || []), { at: slot.start, in: inPt, slot: slot.id }]); tried.get(slot.id).add(shot.k); perVideo[shot.videoId] = (perVideo[shot.videoId] || 0) + 1; };
  const take = (slot) => { const c = chosen.get(slot.id); if (!c) return; const shot = byK.get(c.k); uses.set(shot.key, (uses.get(shot.key) || []).filter((x) => x.slot !== slot.id)); perVideo[shot.videoId]--; chosen.delete(slot.id); };
  const limit = (setting) => Math.max(2, Math.ceil(slots.length * (PLACE.share[setting] ?? 1)));
  const full = (shot) => shot.library && [...chosen.values()].filter((c) => { const x = byK.get(c.k); return x.library && x.setting === shot.setting; }).length >= limit(shot.setting);
  const tryPut = (slot, ks, loose = false) => { for (const k of ks || []) { const shot = byK.get(k); if (!shot || (tried.get(slot.id).has(k) && !loose) || (!loose && full(shot)) || (!shot.library && (perVideo[shot.videoId] || 0) >= PLACE.perVideo)) continue; const at = fit(shot, slot, uses); if (at != null) { put(slot, shot, at); return true; } } return false; };
  const idx = new Map(slots.map((s, i) => [s.id, i]));
  // last way out: a library shot of the same kind of place as the pictures around it
  const anyMood = (s) => { const i = idx.get(s.id); const near = [i - 1, i + 1].map((j) => slots[j] && chosen.get(slots[j].id)).filter(Boolean).map((c) => byK.get(c.k).setting); const ks = cat.filter((x) => x.library).sort((x, y) => Number(near.includes(y.setting)) - Number(near.includes(x.setting)) || y.quality - x.quality).map((x) => x.k); return tryPut(s, ks) || tryPut(s, ks, true); };
  const dir = job.sub('match'); const scores = new Map(); const kept = new Map();
  const want = new Map((raw.slots || []).map((s) => [s.t, s.shots])); const wish = new Map();
  for (const s of slots) tryPut(s, want.get(s.id));

  writeJson(path.join(job.dir, 'catalog.json'), cat);
  if (process.env.AUDIT === 'manual') { // no paid checks: every slot gets a picture, the developer looks at the strips and corrects them in fix.json
    for (const s of slots) if (!chosen.has(s.id)) { anyMood(s); job.log(`no wished picture was free for ${s.id}: ${s.text}`); }
    const sd = job.sub('strips'); await pool(slots.filter((s) => chosen.has(s.id)), 3, (s) => { const c = chosen.get(s.id); return strip(byK.get(c.k), c.in, s.end - s.start, path.join(sd, `${s.id}_${c.k}.jpg`)); });
    return finish();
  }

  // ask again for slots without a usable shot, look at every new choice, replace what does not fit
  for (let round = 1; round <= PLACE.rounds; round++) {
    const open = slots.filter((s) => !chosen.has(s.id));
    if (open.length) {
      const free = cat.filter((s) => (uses.get(s.key) || []).length < PLACE.maxUses && !full(s));
      const ctx = open.map((s) => { const i = idx.get(s.id); const near = (j) => { const c = slots[j] && chosen.get(slots[j].id); return c ? byK.get(c.k).shows : '-'; }; return `${s.id} (${(s.end - s.start).toFixed(1)}s, at ${Math.round(s.start)}s)${s.jewel ? ' [JEWEL]' : ''}: ${s.text}\n   before: "${slots[i - 1]?.text || ''}" (picture: ${near(i - 1)}) | after: "${slots[i + 1]?.text || ''}" (picture: ${near(i + 1)})${wish.get(s.id) ? `\n   wanted: ${wish.get(s.id)}` : ''}\n   already refused: ${[...tried.get(s.id)].join(', ') || '-'}`; });
      const again = await askJson(job.L, { stage: 'place-again', effort: 'medium', maxTokens: 30000, system: SYSTEM.replace('{OVERLAYS}', '0') + '\nOnly the listed slots are still open. Give 6 different shots for each, best first, no overlays and no chapters. A shot already used within 100 seconds of the slot cannot be used.', user: [`TITLE: ${parsed.title}`, `PEOPLE: ${people}`, '', 'OPEN SLOTS', ...ctx, '', 'SHOTS STILL FREE', ...free.map((s) => line(s) + ((uses.get(s.key) || []).length ? ` | used at ${uses.get(s.key).map((x) => Math.round(x.at)).join(', ')}s` : ''))].join('\n') });
      const more = new Map((again.slots || []).map((s) => [s.t, s.shots]));
      for (const s of open) if (!tryPut(s, more.get(s.id))) {
        // nothing new fits: go back to the best picture seen before, else any free library shot of the same scene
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
  return finish();

  function finish() {
  const out = slots.map((s) => { const c = chosen.get(s.id); if (!c) return { ...s, shot: null }; const { k, ...shot } = byK.get(c.k); return { ...s, shot, in: c.in, score: scores.get(s.id)?.k === k ? scores.get(s.id).score : null, why: scores.get(s.id)?.why || '', spare: (want.get(s.id) || []).filter((x) => x !== k && byK.has(x)).map((x) => byK.get(x)).filter((x) => x.len >= s.end - s.start && !uses.get(x.key)?.length).slice(0, 2) }; });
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
