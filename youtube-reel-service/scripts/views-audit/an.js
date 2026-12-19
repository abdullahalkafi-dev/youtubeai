const d = require('./audit.json');
const med = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2); };
const avg = (a) => (a.length ? Math.round(a.reduce((x, y) => x + y, 0) / a.length) : null);
const reels = Object.fromEntries(d.reels.map((r) => [String(r._id), r]));
const camps = Object.fromEntries(d.camps.map((c) => [String(c._id), c]));
const ms = {}; for (const m of d.metrics) (ms[String(m.postId)] ||= []).push(m);
const now = Date.now();
const rows = d.posts.map((p) => {
  const r = reels[String(p.reelId)] || {}; const c = camps[String(r.campaignId)] || {};
  const snaps = (ms[String(p._id)] || []).sort((a, b) => a.ageHours - b.ageHours);
  // day-3 value: snapshot closest to 72h within 48..120h
  let d3 = null; let best = 1e9;
  for (const s of snaps) { const diff = Math.abs(s.ageHours - 72); if (s.ageHours >= 48 && s.ageHours <= 120 && diff < best) { best = diff; d3 = s; } }
  const pub = new Date(p.publishedAt);
  const ny = new Date(pub.toLocaleString('en-US', { timeZone: 'America/New_York' }));
  return { id: String(p._id), platform: p.platform, source: p.source, pub, ageH: (now - pub) / 3.6e6, hourNY: ny.getHours(), dow: ny.getDay(), v: p.latestMetrics?.views ?? 0, d3: d3 ? d3.views : null, d3s: d3, latest: p.latestMetrics || {}, dur: r.durationSec, look: r.look, shape: r.shape, pillar: r.pillar, themes: r.themes || [], ents: r.entityNames || [], score: r.scores?.overall, hook: r.hookText, title: p.metadata?.title || r.packaging?.title, concept: r.concept, camp: c.name, track: c.track || p.autoPlan?.track, origin: c.origin, slot: p.autoPlan?.slot, reelId: String(p.reelId), voice: r.timing?.voice, snaps };
});
module.exports = { rows, med, avg, d };
if (require.main === module) {
  const by = (k) => rows.reduce((o, r) => ((o[k(r)] ||= []).push(r), o), {});
  console.log('range', new Date(Math.min(...rows.map((r) => r.pub))).toISOString().slice(0, 10), '->', new Date(Math.max(...rows.map((r) => r.pub))).toISOString().slice(0, 10));
  console.log('\n== per platform: posts, with d3, median d3, avg d3, total latest views');
  for (const [k, a] of Object.entries(by((r) => r.platform))) { const x = a.filter((r) => r.d3 != null).map((r) => r.d3); console.log(k, a.length, x.length, med(x), avg(x), a.reduce((s, r) => s + r.v, 0)); }
  console.log('\n== per week x platform: n, median d3 (posts with d3)');
  const wk = (r) => { const t = new Date(r.pub); const day = (t.getUTCDay() + 6) % 7; t.setUTCDate(t.getUTCDate() - day); return t.toISOString().slice(0, 10); };
  const g = by((r) => wk(r) + ' ' + r.platform); for (const k of Object.keys(g).sort()) { const x = g[k].filter((r) => r.d3 != null).map((r) => r.d3); console.log(k.padEnd(22), String(g[k].length).padStart(3), String(x.length).padStart(3), med(x), avg(x)); }
  console.log('\n== source counts', JSON.stringify(Object.fromEntries(Object.entries(by((r) => r.platform + ':' + r.source)).map(([k, a]) => [k, a.length]))));
}
