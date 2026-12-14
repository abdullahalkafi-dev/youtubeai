// Step 6: the edit decision list. Lays footage shots under every voice unit (3-6 s each), text cards, jewel cards,
// chapter titles, captions and source credits on the voice timeline. Pure code, no paid calls.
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
    .map((c) => ({ key: `${jobId}/${c.id}`, job: jobId, file: path.join(dir, c.file), seconds: Math.max(1, (c.end || 0) - (c.start || 0)), channel: c.channel || '', videoId: c.videoId, strong: c.final === 'KEEP', logo: (c.judge?.problems || []).includes('big_logo'), identity: c.identity || null, what: c.what || c.quote || '' }))
    .sort((a, b) => Number(b.strong) - Number(a.strong));
}

/** Split a span into k shots of about SHOT.target seconds (each between min and max when possible). */
export function shotLengths(span) {
  if (span <= SHOT.max) return [span];
  const k = Math.max(1, Math.round(span / SHOT.target));
  return Array.from({ length: k }, () => span / k);
}

/**
 * parsed (script step), plan (plan step), voice (voice step), pools: { needId: [clip] }.
 * Returns { shots: [{start, end, clip, in, need, unit}], text: [{kind, text, start, end}], total, gaps }.
 */
export function buildEdit(parsed, plan, voice, pools) {
  const items = voice.timeline.items;
  const total = voice.timeline.total;
  const say = items.filter((i) => i.t === 'say');
  const unitPlan = new Map(plan.units.map((u) => [u.id, u]));
  const unitText = new Map(parsed.sections.flatMap((s) => s.items.filter((i) => i.t === 'say').map((i) => [i.id, i.text])));
  const all = Object.values(pools).flat();
  const lastUse = new Map(); const offset = new Map();
  const shots = [], text = [], gaps = [];

  const pick = (needIds, at, dur, prevVideo) => {
    for (const n of needIds) {
      const pool = (pools[n] || []).filter((c) => c.seconds >= Math.min(dur, SHOT.min));
      if (!pool.length) continue;
      const fresh = pool.filter((c) => at - (lastUse.get(c.key) ?? -1e9) >= SHOT.reuseGap);
      const cands = (fresh.length ? fresh : pool).slice().sort((a, b) => (lastUse.get(a.key) ?? -1e9) - (lastUse.get(b.key) ?? -1e9) || Number(a.videoId === prevVideo) - Number(b.videoId === prevVideo));
      return { clip: cands[0], need: n, reused: !fresh.length };
    }
    return null;
  };

  // each unit owns the time from its start to the next unit's start (its pauses and gaps included)
  for (let i = 0; i < say.length; i++) {
    const s = say[i];
    const end = i + 1 < say.length ? say[i + 1].start : total;
    const u = unitPlan.get(s.id) || {};
    const sec = plan.sections.find((x) => x.n === u.section);
    const needIds = [u.need, sec?.loopNeed, ...Object.keys(pools)].filter(Boolean);
    let t = s.start;
    for (const len of shotLengths(end - s.start)) {
      const prev = shots[shots.length - 1];
      const got = pick(needIds, t, len, prev?.clip?.videoId);
      if (!got && !all.length) { gaps.push({ unit: s.id, start: t, end: t + len }); t += len; continue; }
      const clip = got?.clip || all[0];
      const room = Math.max(0, clip.seconds - len);
      const off = offset.get(clip.key) || 0;
      const inPt = room > 0 ? off % (room + 0.001) : 0;
      offset.set(clip.key, off + len + 1.5);
      lastUse.set(clip.key, t);
      shots.push({ start: +t.toFixed(3), end: +(t + len).toFixed(3), clip, in: +inPt.toFixed(2), need: got?.need || null, unit: s.id, reused: !!got?.reused });
      t += len;
    }
    // text on screen
    for (const c of captionChunks(unitText.get(s.id) || '', s.start, s.end)) text.push({ kind: 'caption', ...c });
    if (u.card?.style === 'jewel') text.push({ kind: 'jewel', text: u.card.text, start: s.start, end: Math.min(end, s.end + 0.6) });
    else if (u.card) text.push({ kind: 'card', text: u.card.text, start: s.start, end: s.end });
  }
  // chapter titles at each section start (not the first one: the video opens on the hook)
  for (const it of items.filter((x) => x.t === 'section' && x.n > 1)) text.push({ kind: 'chapter', text: it.title, start: it.at, end: it.at + SHOT.chapter });
  // source credit for every shot from a named channel
  let credit = null;
  for (const sh of shots) {
    const t = sh.clip.channel ? `Source: ${sh.clip.channel}` : null;
    if (credit && t === credit.text && Math.abs(credit.end - sh.start) < 0.01) { credit.end = sh.end; continue; }
    credit = t ? { kind: 'credit', text: t, start: sh.start, end: sh.end } : null;
    if (credit) text.push(credit);
  }
  // jewel cards hide the captions under them
  const jewels = text.filter((x) => x.kind === 'jewel');
  const out = text.filter((x) => x.kind !== 'caption' || !jewels.some((j) => x.start < j.end && x.end > j.start));
  return { shots, text: out.sort((a, b) => a.start - b.start), total, gaps };
}
