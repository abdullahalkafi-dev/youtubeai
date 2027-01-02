// Step 8: the edit decision list. Puts pictures, clips with sound, captions, cards and source lines on the clock that the voice
// step made. Pure code, no paid calls. Nothing is guessed here: every picture was chosen and looked at in the place step.
export const EDIT = { chapter: 2.6, tag: 3.6, fact: 6.5, name: 4.5 };

/** The developer's own corrections (fix.json in the job folder), free to repeat:
 *  { "slots": { "t5": "k31" or "k31@2.4" }, "drop": ["o2"], "captions": { "3": "top" | "bottom" | "raised" (above a station's headline bar) | "off" }, "chapters": { "2": "..." }, "words": { "Mondain": "Mondane" }, "labels": { "1": "..." } } */
export function applyFix(fix, place, choose, catalog = []) {
  if (!fix) return { place, choose };
  const byK = new Map(catalog.map((s) => [s.k, s])); const p = structuredClone(place), c = structuredClone(choose);
  for (const s of p.slots) {
    const v = fix.slots?.[s.id]; if (!v) continue; const [k, at] = String(v).split('@'); const shot = byK.get(k); if (!shot) throw new Error(`fix: no shot ${k}`);
    const len = s.end - s.start; if (shot.len + 0.02 < len) throw new Error(`fix: ${k} is ${shot.len} s, ${s.id} needs ${len.toFixed(2)} s`);
    const { k: _, ...rest } = shot; s.shot = rest; s.in = +(shot.a + Math.min(shot.len - len, at === undefined ? 0.2 : Number(at))).toFixed(3); s.spare = [];
  }
  Object.assign(p.chapters, fix.chapters || {});
  for (const [n, t] of Object.entries(fix.labels || {})) c.sound[n - 1].label = t;
  for (const s of c.sound) for (const w of s.words) for (const [a, b] of Object.entries(fix.words || {})) if (w.w.replace(/[^\p{L}'’-]/gu, '') === a) w.w = w.w.replace(a, b);
  p.overlays = p.overlays.map((o, i) => ({ ...o, id: `o${i + 1}` })).filter((o) => !(fix.drop || []).includes(o.id));
  return { place: p, choose: c };
}

/** Caption rows from real word times: at most 7 words or 38 characters, broken at sentence ends. */
export function captionRows(words, at) {
  const rows = []; let cur = [];
  const flush = (next) => { if (!cur.length) return; const end = cur[cur.length - 1].e; rows.push({ text: cur.map((w) => w.w).join(' '), start: +(at + cur[0].s).toFixed(2), end: +(at + Math.min(end + 0.35, next ?? end + 0.35)).toFixed(2) }); cur = []; };
  for (const w of words) {
    if (cur.length && (cur.length >= 7 || [...cur, w].map((x) => x.w).join(' ').length > 38)) flush(w.s);
    cur.push(w);
    if (/[.?!]["”’)]?$/.test(w.w) && cur.length >= 2) flush();
  }
  flush();
  for (let i = 1; i < rows.length; i++) if (rows[i - 1].end > rows[i].start) rows[i - 1].end = rows[i].start;
  return rows;
}

const SWEAR = /\b(shit|fuck|bitch|nigg|motherfuck|pussy|dick|hoe)(\w*)/gi;
export const star = (t) => String(t).replace(SWEAR, (m) => m[0] + '*'.repeat(Math.max(2, m.length - 2)) + (m.length > 3 ? m[m.length - 1] : ''));

/** A clip that speaks keeps its whole picture unless the cut is small: a big cut at top or bottom also cuts the sides, and with them the station's text. */
export const soundCrop = (c) => (!c ? null : (c.top || 0) + (c.bottom || 0) <= 0.12 ? c : c.left || c.right ? { ...c, top: 0, bottom: 0 } : null);

/** The picture under a spoken clip: the speaker, then in turn moving pictures of the person. The sound runs on, and the speaker's
 *  picture stays in step with it whenever it comes back. Cuts fall on word starts. */
export function cutIn(clip, words, others) {
  const first = 2.8, away = 1.6, back = 2.0;
  const len = clip.end - clip.start; if (!others?.length || len < first + away + 1.2) return [clip];
  const snap = (t) => { const near = words.map((w) => clip.start + w.s - 0.08).filter((s) => Math.abs(s - t) <= 0.35).sort((a, b) => Math.abs(a - t) - Math.abs(b - t))[0]; return +(near ?? t).toFixed(3); };
  const marks = [clip.start]; let t = clip.start + first, on = true;
  while (clip.end - t >= 1.2) { marks.push(snap(t)); t = marks[marks.length - 1] + (on ? away : back); on = !on; }
  marks.push(clip.end);
  let k = 0;
  return marks.slice(0, -1).map((from, i) => {
    const end = marks[i + 1];
    if (i % 2 === 0) return { ...clip, start: from, end, in: +(clip.in + from - clip.start).toFixed(3) };
    const o = others[k++ % others.length];
    return { start: from, end, file: o.file, in: o.in, crop: o.crop, channel: o.channel, videoId: o.videoId, title: o.title, cutaway: clip.clip };
  });
}

export function buildEdit(parsed, voice, choose0, place0, fix = null, catalog = []) {
  const { place, choose } = applyFix(fix, place0, choose0, catalog);
  const items = voice.timeline.items; const total = voice.timeline.total;
  const shots = [], text = [], sound = [];
  const slotById = new Map(place.slots.map((s) => [s.id, s]));
  for (const s of place.slots) shots.push({ start: s.start, end: s.end, file: s.shot.file, in: s.in, crop: s.shot.crop, channel: s.shot.channel, videoId: s.shot.videoId, title: s.shot.title, slot: s.id });
  for (const it of items.filter((i) => i.t === 'clip')) {
    const c = choose.sound[it.n - 1]; const look = choose.looks[c.key];
    shots.push(...cutIn({ start: it.start, end: it.end, file: c.file, in: c.in, crop: soundCrop(look?.crop), channel: c.channel, videoId: c.videoId, title: c.title, sound: true, clip: it.n }, c.words || [], place.cutaways?.[it.n]));
    sound.push({ n: it.n, file: c.file, in: c.in, at: it.start, seconds: +(it.end - it.start).toFixed(3) });
    const where = fix?.captions?.[it.n];
    // the station's own text at the bottom stays in the picture: our captions go to the top
    const banner = !!look?.crop?.bottom && !soundCrop(look.crop)?.bottom;
    if (where !== 'off') for (const r of captionRows(c.words, it.start)) text.push({ kind: 'caption', clip: it.n, ...(where === 'raised' ? { raised: true } : where === 'top' || (banner && where !== 'bottom') ? { top: true } : {}), text: star(r.text), start: r.start, end: Math.min(r.end, it.end) });
    if (c.label) text.push({ kind: 'name', clip: it.n, ...(fix?.names?.[it.n] === 'top' ? { top: true } : where === 'raised' ? { raised: true } : {}), text: c.label, start: it.start + 0.3, end: it.start + Math.min(EDIT.name, it.end - it.start) });
  }
  shots.sort((a, b) => a.start - b.start);
  // the picture never has a hole: a shot lasts until the next one starts (the air around a clip belongs to the shot before it)
  for (let i = 0; i < shots.length; i++) {
    const nx = shots[i + 1]?.start ?? total;
    if (shots[i].sound && nx > shots[i].end + 0.001) { shots[i + 1].start = shots[i].end; } else shots[i].end = nx;
  }
  const clips = items.filter((i) => i.t === 'clip');
  const cutAtClip = (a, b) => { const c = clips.find((x) => x.start < b && x.end > a); return c ? Math.min(b, c.start - 0.05) : b; };
  // jewels: the key line of a section on a dark card, for as long as it is read
  for (const u of items.filter((i) => i.t === 'say' && i.jewel)) text.push({ kind: 'jewel', text: u.text, said: (u.words || []).map((w) => +(w.s - Math.max(0, u.start - 0.15)).toFixed(2)), start: Math.max(0, u.start - 0.15), end: Math.min(total, u.end + 0.4) });
  const sections = items.filter((i) => i.t === 'section').map((s) => ({ n: s.n, title: place.chapters[s.n] || s.title, at: s.at }));
  for (const s of sections.filter((x) => x.n > 1)) text.push({ kind: 'flash', text: '', start: Math.max(0, s.at - 0.12), end: s.at + 0.22 });
  for (const s of sections.filter((x) => x.n > 1)) text.push({ kind: 'chapter', text: s.title, start: s.at + 0.05, end: cutAtClip(s.at + 0.05, s.at + EDIT.chapter) });
  for (const [i, o] of place.overlays.entries()) {
    const s = slotById.get(o.slot); if (!s) continue;
    // a big word comes with its word and stays only a moment
    if (o.kind === 'pop') { const at = s.start + (o.at || 0) + 0.06; text.push({ kind: 'pop', id: o.id || `o${i + 1}`, text: o.title, start: at, end: cutAtClip(at, Math.min(total, at + 1.1)) }); continue; }
    const from = s.start + 0.15; const len = o.kind === 'fact' ? EDIT.fact : o.kind === 'big' ? Math.max(1.8, s.end - s.start - 0.3) : Math.min(EDIT.tag, Math.max(1.8, s.end - s.start - 0.2)); // a tag names what is on screen: it leaves with its picture
    // and it never sits over somebody else: another known person coming on ends it
    const other = o.kind === 'tag' && place.slots.find((x) => x.start > s.start && x.start < from + len && (x.shot?.who || []).some((n) => !(s.shot?.who || []).includes(n)));
    const end = other ? Math.max(from + 0.7, other.start - 0.05) : from + len;
    text.push({ kind: o.kind, id: o.id || `o${i + 1}`, text: o.title, lines: o.lines, start: from, end: cutAtClip(from, Math.min(total, end)) });
  }
  return { shots, text: cleanText(text, total), sound, sections, total, funnel: { shots: shots.length, sound: sound.length, seconds: Math.round(total), soundShare: +(sound.reduce((n, s) => n + s.seconds, 0) / total).toFixed(3) } };
}

/** One text at a time in each place: jewels beat everything, a chapter title beats a tag, a big line stands alone. */
export function cleanText(text) {
  const hits = (x, k) => text.find((y) => y !== x && k.includes(y.kind) && x.start < y.end && x.end > y.start);
  const out = [];
  for (const x of text) {
    if (x.kind === 'pop' && hits(x, ['jewel', 'chapter'])) continue;
    if (['tag', 'fact', 'big'].includes(x.kind)) {
      const ch = hits(x, ['chapter']);
      if (ch) { const d = ch.end + 0.1 - x.start; x.start += d; if (x.kind !== 'big') x.end += d; }
      const j = hits(x, ['jewel']); if (j) { if (j.start - x.start >= 1.8) x.end = j.start - 0.05; else continue; }
      if (x.kind === 'tag' && hits(x, ['big'])) continue;
      if (x.kind === 'fact' && hits(x, ['big'])) continue;
      const same = out.find((y) => y.kind === x.kind && x.start < y.end && x.end > y.start); if (same) continue;
    }
    if (x.end - x.start < 0.25 && x.kind !== 'flash') continue;
    out.push(x);
  }
  return out.sort((a, b) => a.start - b.start);
}

/** The small source line under every shot, joined when the same channel follows itself. */
export function credits(shots) {
  const out = [];
  for (const s of shots) {
    if (!s.channel) continue;
    const t = `Source: ${s.channel}`; const p = out[out.length - 1];
    if (p && p.text === t && Math.abs(p.end - s.start) < 0.02) p.end = s.end; else out.push({ kind: 'credit', text: t, start: s.start, end: s.end });
  }
  return out;
}
