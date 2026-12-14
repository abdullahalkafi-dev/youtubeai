// Step 6: the edit decision list. Lays footage shots under every voice unit (3-6 s each), text cards, jewel cards,
// chapter titles, clips with sound, overlays and source credits on the voice timeline. Pure code, no paid calls.
import fs from 'node:fs';
import path from 'node:path';
import { CFG, readJson } from '../lib.mjs';
import { captionChunks } from '../render/ass.mjs';

export const SHOT = { min: 3, target: 4.5, max: 6, reuseGap: 60, chapter: 2.2 };

/** Usable clips of one finished footage job (KEEP first, never sensitive), with absolute file paths. */
export function footageClips(jobId, root = CFG.footageRuns) {
  const dir = path.join(root, jobId);
  const j = readJson(path.join(dir, 'judge.json'));
  if (!j) return [];
  return (j.clips || [])
    .filter((c) => (c.final === 'KEEP' || c.final === 'MAYBE') && c.file && fs.existsSync(path.join(dir, c.file)))
    .filter((c) => !c.sensitive && !(c.judge?.tags || []).includes('sensitive'))
    .map((c) => ({ key: `${jobId}/${c.id}`, job: jobId, file: path.join(dir, c.file), seconds: Math.max(1, (c.end || 0) - (c.start || 0)), channel: c.channel || '', videoId: c.videoId, strong: c.final === 'KEEP', logo: (c.judge?.problems || []).includes('big_logo'), identity: c.identity || null, what: c.what || c.quote || '', title: c.title || '', speaker: c.speaker || '', quote: c.quote || '', text: c.text || '' }))
    .sort((a, b) => Number(b.strong) - Number(a.strong));
}

/** Split a span into k shots of about SHOT.target seconds (each between min and max when possible). */
export function shotLengths(span) {
  if (span <= SHOT.max) return [span];
  const k = Math.max(1, Math.round(span / SHOT.target));
  return Array.from({ length: k }, () => span / k);
}

/** Sentence-like caption chunks for a clip's own speech (transcript text, spread over the clip by length). */
export const soundCaptions = (clip, start, end) => captionChunks(String(clip.text || clip.quote || '').toUpperCase(), start, end);

/**
 * parsed (script step), plan (plan step), voice (voice step), pools: { needId: [clip] }.
 * opts: { place (place step), verdicts (clean step), captions: 'clips' | 'all' }.
 * A clip with sound stops the voice: everything after it moves later by its length.
 * Returns { shots, text, voiceAt: [{id, at, end}], sound: [{file, at, seconds}], sections, total, gaps }.
 */
export function buildEdit(parsed, plan, voice, pools, { place = null, verdicts = {}, captions = 'clips' } = {}) {
  const items = voice.timeline.items;
  const narration = voice.timeline.total;
  const say = items.filter((i) => i.t === 'say');
  const unitPlan = new Map(plan.units.map((u) => [u.id, u]));
  const unitText = new Map(parsed.sections.flatMap((s) => s.items.filter((i) => i.t === 'say').map((i) => [i.id, i.text])));
  const usable = (c) => verdicts[c.key]?.usable !== false;
  const clean = Object.fromEntries(Object.entries(pools).map(([k, v]) => [k, v.filter(usable)]));
  const all = Object.values(clean).flat();
  const byKey = new Map(all.map((c) => [c.key, c]));
  const soundAfter = new Map((place?.sound || []).filter((x) => byKey.has(x.key)).map((x) => [x.after, byKey.get(x.key)]));
  const soundKeys = new Set([...soundAfter.values()].map((c) => c.key));
  const lastUse = new Map(); const offset = new Map();
  const shots = [], text = [], gaps = [], sound = [];

  // the time each unit owns (start to next unit's start), in narration time; a break splits it right after the voice
  const spans = say.map((s, i) => ({ s, a: s.start, b: i + 1 < say.length ? say[i + 1].start : narration }));
  const breaks = [];
  for (let i = 0; i < spans.length; i++) {
    const clip = soundAfter.get(spans[i].s.id);
    if (!clip) continue;
    const at = Math.min(spans[i].b, spans[i].s.end + 0.2);
    breaks.push({ at, len: clip.seconds, clip, unit: spans[i].s.id });
    spans[i].b = at;
    if (spans[i + 1]) spans[i + 1].a = at;
  }
  const lenBefore = (t, incl) => breaks.reduce((n, b) => n + (b.at < t - 1e-6 || (incl && Math.abs(b.at - t) <= 1e-6) ? b.len : 0), 0);
  const onStart = (t) => t + lenBefore(t, true);
  const onEnd = (t) => t + lenBefore(t, false);
  const total = +(narration + breaks.reduce((n, b) => n + b.len, 0)).toFixed(3);

  const addShot = (clip, start, len, extra) => {
    const room = Math.max(0, clip.seconds - len);
    const off = offset.get(clip.key) || 0;
    const inPt = room > 0 ? off % (room + 0.001) : 0;
    offset.set(clip.key, off + len + 1.5);
    lastUse.set(clip.key, start);
    shots.push({ start: +start.toFixed(3), end: +(start + len).toFixed(3), clip, in: +inPt.toFixed(2), crop: verdicts[clip.key]?.crop || null, ...extra });
  };
  const pick = (needIds, at, dur, prevVideo) => {
    for (const n of needIds) {
      const pool = (clean[n] || []).filter((c) => c.seconds >= Math.min(dur, SHOT.min) && !soundKeys.has(c.key) && !(c.needType === 'visuals' && verdicts[c.key]?.talking));
      if (!pool.length) continue;
      const fresh = pool.filter((c) => at - (lastUse.get(c.key) ?? -1e9) >= SHOT.reuseGap);
      const cands = (fresh.length ? fresh : pool).slice().sort((a, b) => (lastUse.get(a.key) ?? -1e9) - (lastUse.get(b.key) ?? -1e9) || Number(a.videoId === prevVideo) - Number(b.videoId === prevVideo));
      return { clip: cands[0], need: n, reused: !fresh.length };
    }
    return null;
  };

  for (const { s, a, b } of spans) {
    const u = unitPlan.get(s.id) || {};
    const sec = plan.sections.find((x) => x.n === u.section);
    const needIds = [u.need, sec?.loopNeed, ...Object.keys(clean).filter((k) => ['broll', 'visuals', undefined].includes(clean[k][0]?.needType))].filter(Boolean);
    const assigned = (place?.assign?.[s.id] || []).map((k) => byKey.get(k)).filter(Boolean);
    const start = onStart(a), end = onEnd(b);
    let t = start;
    for (const len of shotLengths(end - start)) {
      const prev = shots[shots.length - 1];
      // the placed clips first (not the same one twice in a row), then the need's pool
      const chosen = assigned.find((c) => c.key !== prev?.clip.key && t - (lastUse.get(c.key) ?? -1e9) >= SHOT.reuseGap) || assigned.find((c) => c.key !== prev?.clip.key);
      const got = chosen ? { clip: chosen, need: chosen.need || u.need, reused: false } : pick(needIds, t, len, prev?.clip?.videoId);
      if (!got && !all.length) { gaps.push({ unit: s.id, start: t, end: t + len }); t += len; continue; }
      addShot(got?.clip || all[0], t, len, { need: got?.need || null, unit: s.id, reused: !!got?.reused });
      t += len;
    }
    // text on screen
    const from = onStart(s.start), to = from + (s.end - s.start);
    if (captions === 'all') for (const c of captionChunks(unitText.get(s.id) || '', from, to)) text.push({ kind: 'caption', ...c });
    if (u.card?.style === 'jewel') text.push({ kind: 'jewel', text: u.card.text, start: from, end: Math.min(end, to + 0.6) });
    else if (u.card) text.push({ kind: 'card', text: u.card.text, start: from, end: to });
    // the clip with sound after this unit
    const br = breaks.find((x) => x.unit === s.id);
    if (br) {
      const at = onEnd(br.at);
      addShot(br.clip, at, br.len, { need: br.clip.need || null, unit: s.id, sound: true });
      shots[shots.length - 1].in = 0;
      sound.push({ file: br.clip.file, at: +at.toFixed(3), seconds: br.len, unit: s.id });
      for (const c of soundCaptions(br.clip, at, at + br.len)) text.push({ kind: 'caption', ...c });
      if (br.clip.speaker && br.clip.needType === 'words') text.push({ kind: 'name', text: br.clip.speaker, start: at + 0.3, end: at + Math.min(br.len, 5) });
    }
  }
  const unitStart = new Map(spans.map(({ s }) => [s.id, onStart(s.start)]));
  for (const o of place?.overlays || []) {
    const at = unitStart.get(o.unit);
    if (at == null) continue;
    text.push({ kind: o.kind, text: o.title, lines: o.lines, start: at + 0.2, end: Math.min(total, at + (o.kind === 'fact' ? 6 : 4)) });
  }
  // chapter titles at each section start (not the first one: the video opens on the hook)
  const sections = items.filter((x) => x.t === 'section').map((x) => ({ n: x.n, title: x.title, at: +onStart(x.at).toFixed(3) }));
  for (const x of sections.filter((c) => c.n > 1)) text.push({ kind: 'chapter', text: x.title, start: x.at, end: x.at + SHOT.chapter });
  // source credit for every shot from a named channel
  let credit = null;
  for (const sh of shots) {
    const t = sh.clip.channel ? `Source: ${sh.clip.channel}` : null;
    if (credit && t === credit.text && Math.abs(credit.end - sh.start) < 0.01) { credit.end = sh.end; continue; }
    credit = t ? { kind: 'credit', text: t, start: sh.start, end: sh.end } : null;
    if (credit) text.push(credit);
  }
  // full-screen cards hide what is under them; a tag never sits on a chapter title
  const over = (x, list) => list.some((j) => x.start < j.end && x.end > j.start);
  const jewels = text.filter((x) => x.kind === 'jewel');
  const chapters = text.filter((x) => x.kind === 'chapter');
  const out = text.filter((x) => !(['caption', 'tag', 'fact', 'name'].includes(x.kind) && over(x, jewels)) && !(x.kind === 'tag' && over(x, chapters)));
  const voiceAt = say.map((s) => ({ id: s.id, at: +onStart(s.start).toFixed(3), end: +(onStart(s.start) + s.end - s.start).toFixed(3) }));
  return { shots, text: out.sort((x, y) => x.start - y.start), voiceAt, sound, sections, total, gaps };
}
