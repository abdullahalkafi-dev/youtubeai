// Step 3 GROUP + PICK (words and news asks): same moment in several uploads -> one group (word 4-gram overlap of the real
// transcript window), best copy kept, then a ranked, varied pick for cutting.
// Dec 11: ties no longer fall back to the video id (alphabetical order decided the top clips, doc 16 #9); the kept copy
// prefers the original upload (verified / first-hand / older) over re-uploads (doc 16 #10); news asks prefer new reports.
import path from 'node:path';
import { readJson, norm, CFG, mid } from './lib.mjs';

const PER_VIDEO = 3;
const LANE_RANK = { first_hand: 6, court_police: 5, news: 4, music: 4, other_podcast: 2, commentary: 1 };
const SPEAKER_BONUS = { main: 3, connected: 2, court: 2, event: 2, reporter: 1, song: 1, unclear: 0, commentator: -3 };
const NEWS_SPEAKER = { reporter: 3, court: 3, event: 3, main: 2, connected: 2, song: 0, unclear: 0, commentator: -3 };

const capsCache = new Map();
const windowText = (m) => {
  if (!capsCache.has(m.videoId)) capsCache.set(m.videoId, readJson(path.join(CFG.mediaCache, `caps_${m.videoId}.json`))?.caps || []);
  return capsCache.get(m.videoId).filter((c) => c.t >= m.start - 1 && c.t <= m.end).map((c) => c.text).join(' ');
};
const grams = (s) => { const w = norm(s).split(' ').filter(Boolean); const g = new Set(); for (let i = 0; i + 4 <= w.length; i++) g.add(w.slice(i, i + 4).join(' ')); return g; };
const overlap = (a, b) => { if (!a.size || !b.size) return 0; let n = 0; for (const x of a) if (b.has(x)) n++; return n / Math.min(a.size, b.size); };
export const value = (m, type = 'words', recency = 'any') => {
  const sp = (type === 'news' ? NEWS_SPEAKER : SPEAKER_BONUS)[m.speaker_is] ?? 0;
  const fresh = type === 'news' && recency === 'latest' && m.ageDays != null ? (m.ageDays <= 3 ? 3 : m.ageDays <= 14 ? 2 : m.ageDays <= 60 ? 0 : -2) : 0;
  return m.match * 2 + (m.standalone || 0) + sp * 2 + (LANE_RANK[m.lane] || 0) + fresh;
};
// tie-breaks after value: the video looked better from its title, clip makes sense alone, length near 40 s, then time order
const tie = (a, b) => (b.videoScore || 0) - (a.videoScore || 0) || (b.standalone || 0) - (a.standalone || 0) || Math.abs(a.end - a.start - 40) - Math.abs(b.end - b.start - 40) || a.start - b.start;
// the copy we keep: best value, then the original upload (verified, first-hand lane, uploaded earlier), then longer
const originalFirst = (a, b) => b.value - a.value || (b.verified ? 1 : 0) - (a.verified ? 1 : 0) || (LANE_RANK[b.lane] || 0) - (LANE_RANK[a.lane] || 0) || (b.ageDays ?? 0) - (a.ageDays ?? 0) || (b.end - b.start) - (a.end - a.start);

export function group(job, read, research) {
  const type = research.type || 'words';
  const maxCut = Number(process.env.CUT_MAX || (type === 'news' ? 8 : 20));
  const ms = read.moments.filter((m) => m.match >= 6 && m.speaker_is !== 'commentator').map((m) => ({ ...m, milestone: mid(m.milestone), g: grams(windowText(m)), value: value(m, type, research.recency) }));
  const dropped = { weak: read.moments.filter((m) => m.match < 6).length, commentator: read.moments.filter((m) => m.match >= 6 && m.speaker_is === 'commentator').length };
  ms.sort((a, b) => b.value - a.value || tie(a, b));
  const groups = [];
  for (const m of ms) {
    const g = groups.find((x) => x.items.some((y) => (y.videoId === m.videoId && Math.min(y.end, m.end) - Math.max(y.start, m.start) > 0.5 * Math.min(y.end - y.start, m.end - m.start)) || overlap(y.g, m.g) >= 0.35));
    if (g) g.items.push(m); else groups.push({ items: [m] });
  }
  for (const g of groups) { g.items.sort(originalFirst); g.main = g.items[0]; g.value = g.main.value; }
  groups.sort((a, b) => b.value - a.value || b.items.length - a.items.length || tie(a.main, b.main));
  // pick: one per case milestone first (history coverage, words asks), then by value, max PER_VIDEO per video
  const picked = [], perVideo = {}, seenM = new Set();
  const can = (g) => (perVideo[g.main.videoId] || 0) < (type === 'news' ? 2 : PER_VIDEO) && picked.length < maxCut;
  const take = (g) => { picked.push(g); perVideo[g.main.videoId] = (perVideo[g.main.videoId] || 0) + 1; };
  if (type === 'words') for (const g of groups) if (g.main.milestone && !seenM.has(g.main.milestone) && can(g)) { seenM.add(g.main.milestone); take(g); }
  for (const g of groups) if (!picked.includes(g) && can(g)) take(g);
  const reserve = groups.filter((g) => !picked.includes(g)).slice(0, maxCut);
  const strip = ({ g, ...m }) => m;
  const out = [...picked, ...reserve].map((g, i) => ({ id: `c${String(i + 1).padStart(2, '0')}`, reserve: i >= picked.length, ...strip(g.main), copies: g.items.slice(1).map((c) => ({ videoId: c.videoId, channel: c.channel, title: c.title, start: c.start, end: c.end })) }));
  const milestones = research.case?.milestones || [];
  return {
    picked: out,
    funnel: { moments: read.moments.length, ...dropped, kept: ms.length, groups: groups.length, duplicatesMerged: ms.length - groups.length, picked: picked.length, reserve: reserve.length, milestonesCovered: new Set(out.filter((c) => !c.reserve).map((c) => c.milestone).filter(Boolean)).size, milestones: milestones.length },
  };
}
