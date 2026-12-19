const { rows, med, avg, d } = require('./an.js');
const pm = { youtube: 1633, facebook: 3498, instagram: 2633 };
// 1. cross-platform consistency
const byReel = {}; for (const r of rows) if (r.d3 != null) (byReel[r.reelId] ||= {})[r.platform] = r.d3;
const rank = (arr) => { const s = [...arr].map((v, i) => [v, i]).sort((a, b) => a[0] - b[0]); const out = []; s.forEach(([v, i], k) => (out[i] = k)); return out; };
function spearman(a, b) { const ra = rank(a), rb = rank(b), n = a.length; const ma = (n - 1) / 2; let num = 0, da = 0, db = 0; for (let i = 0; i < n; i++) { num += (ra[i] - ma) * (rb[i] - ma); da += (ra[i] - ma) ** 2; db += (rb[i] - ma) ** 2; } return num / Math.sqrt(da * db); }
for (const [x, y] of [['youtube', 'facebook'], ['youtube', 'instagram'], ['facebook', 'instagram']]) { const k = Object.values(byReel).filter((o) => o[x] != null && o[y] != null); console.log(`rank corr ${x}~${y}: n=${k.length} rho=${spearman(k.map((o) => o[x]), k.map((o) => o[y])).toFixed(2)}`); }
// 2. quality score vs views (youtube)
const yt = rows.filter((r) => r.platform === 'youtube' && r.d3 != null && r.score != null);
console.log('score~views rho (yt):', spearman(yt.map((r) => r.score), yt.map((r) => r.d3)).toFixed(2), 'n', yt.length);
const yd = rows.filter((r) => r.platform === 'youtube' && r.d3 != null && r.dur != null);
console.log('duration~views rho (yt):', spearman(yd.map((r) => r.dur), yd.map((r) => r.d3)).toFixed(2));
// 3. retention / engagement per platform
for (const p of ['youtube', 'facebook', 'instagram']) {
  const a = rows.filter((r) => r.platform === p && r.d3s);
  const f = (k) => a.map((r) => r.d3s[k]).filter((x) => x != null);
  const rate = (k) => med(a.filter((r) => r.d3s[k] != null && r.d3s.views > 200).map((r) => (1000 * r.d3s[k]) / r.d3s.views));
  console.log(`\n${p}: avgViewPct med ${med(f('avgViewPct'))} (n${f('avgViewPct').length}) | avgViewDur med ${med(f('avgViewDurationSec'))}s | per 1k views: likes ${rate('likes')} comments ${rate('comments')} shares ${rate('shares')} saves ${rate('saves')} subs ${rate('subscribersGained')} | impressions n${f('impressions').length} ctr n${f('ctr').length}`);
}
// retention by length (yt)
console.log('\nYT avgViewPct by length');
for (const [lo, hi] of [[0, 30], [30, 40], [40, 50], [50, 80], [80, 999]]) { const a = rows.filter((r) => r.platform === 'youtube' && r.d3s && r.dur >= lo && r.dur < hi && r.d3s.avgViewPct != null); console.log(`${lo}-${hi}s n${a.length} avgViewPct med ${med(a.map((r) => r.d3s.avgViewPct))} avgDur ${med(a.map((r) => r.d3s.avgViewDurationSec))}s`); }
// retention: winners vs losers (yt)
const ys = rows.filter((r) => r.platform === 'youtube' && r.d3s && r.d3s.avgViewPct != null).sort((a, b) => b.d3 - a.d3);
const q = Math.floor(ys.length / 4);
console.log('\nYT top quarter avgViewPct', med(ys.slice(0, q).map((r) => r.d3s.avgViewPct)), 'bottom quarter', med(ys.slice(-q).map((r) => r.d3s.avgViewPct)), 'n/quarter', q);
// 4. how fast views arrive: share of d3 reached by 6h / 24h
for (const p of ['youtube', 'facebook', 'instagram']) {
  const sh = { 6: [], 24: [] };
  for (const r of rows.filter((x) => x.platform === p && x.d3 > 500)) for (const h of [6, 24]) { const s = r.snaps.filter((m) => m.ageHours <= h + 2 && m.ageHours >= h - 3).pop(); if (s) sh[h].push(s.views / r.d3); }
  console.log(`${p}: share of day-3 views reached by 6h med ${(med(sh[6].map((x) => Math.round(x * 100))))}% (n${sh[6].length}), by 24h ${(med(sh[24].map((x) => Math.round(x * 100))))}% (n${sh[24].length})`);
}
// 5. trend by half-month, normalised to day-3
console.log('\nTREND median d3 by 2-week block');
for (const p of ['youtube', 'facebook', 'instagram']) {
  const g = {}; for (const r of rows.filter((x) => x.platform === p && x.d3 != null)) { const dt = r.pub; const blk = dt.toISOString().slice(0, 7) + (dt.getUTCDate() <= 15 ? 'a' : 'b'); (g[blk] ||= []).push(r.d3); }
  console.log(p, Object.keys(g).sort().map((k) => `${k}:${med(g[k])}(n${g[k].length})`).join('  '));
}
// 6. posts/day gaps since Nov 1
for (const p of ['youtube', 'facebook', 'instagram']) {
  const days = {}; for (const r of rows.filter((x) => x.platform === p)) days[r.pub.toISOString().slice(0, 10)] = (days[r.pub.toISOString().slice(0, 10)] || 0) + 1;
  const all = []; for (let t = new Date('2026-11-01'); t <= new Date('2026-12-19'); t = new Date(t.getTime() + 86400000)) all.push(t.toISOString().slice(0, 10));
  const zero = all.filter((x) => !days[x]);
  console.log(`${p}: days with 0 posts since Nov 1 = ${zero.length}/${all.length}: ${zero.join(' ')}`);
}
// 7. look era
const g = {}; for (const r of rows.filter((x) => x.platform === 'youtube')) { const k = r.pub.toISOString().slice(0, 7) + ' ' + (r.look || 'none'); g[k] = (g[k] || 0) + 1; }
console.log('\nYT posts by month x look', JSON.stringify(g));
