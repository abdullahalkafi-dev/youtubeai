const { rows, med, avg, d } = require('./an.js');
// day-1 (24h) views by week for fair recent comparison
const at = (r, h, tol = 6) => { let b = null, bd = 1e9; for (const s of r.snaps) { const df = Math.abs(s.ageHours - h); if (df <= tol && df < bd) { bd = df; b = s; } } return b ? b.views : null; };
const wk = (r) => { const t = new Date(r.pub); const day = (t.getUTCDay() + 6) % 7; t.setUTCDate(t.getUTCDate() - day); return t.toISOString().slice(0, 10); };
console.log('== median 24h views by week x platform');
for (const p of ['youtube', 'facebook', 'instagram']) { const g = {}; for (const r of rows.filter((x) => x.platform === p)) { const v = at(r, 24); if (v != null) (g[wk(r)] ||= []).push(v); } console.log(p, Object.keys(g).sort().map((k) => `${k.slice(5)}:${med(g[k])}(n${g[k].length})`).join('  ')); }
console.log('\n== posts Dec 12+ (latest views, age h)');
rows.filter((r) => r.pub >= new Date('2026-12-12')).sort((a, b) => a.pub - b.pub).forEach((r) => console.log(r.pub.toISOString().slice(5, 16), r.platform.padEnd(9), r.source.padEnd(11), 'age', String(Math.round(r.ageH)).padStart(3), 'v', String(r.v).padStart(6), 'd1', at(r, 24), Math.round(r.dur) + 's', (r.title || '').slice(0, 55)));
// subscribers
const yt = rows.filter((r) => r.platform === 'youtube');
console.log('\nYT total subscribersGained over reels:', yt.reduce((s, r) => s + (r.latest.subscribersGained || 0), 0), 'views', yt.reduce((s, r) => s + r.v, 0));
// daily YT view volume
const days = {}; for (const r of yt) { const k = r.pub.toISOString().slice(0, 10); days[k] = (days[k] || 0) + r.v; }
// long videos
const vids = d.videos.filter((v) => v.publishedAt && v.viewCount != null && v.durationSeconds > 240);
console.log('\nlong videos (>4 min):', vids.length, 'with views');
const now = Date.now();
const mo = {}; for (const v of vids) { const k = new Date(v.publishedAt).toISOString().slice(0, 7); (mo[k] ||= []).push(v.viewCount); }
console.log('by month published: count, median views (older months have had more time)');
Object.keys(mo).sort().slice(-9).forEach((k) => console.log(k, 'n', mo[k].length, 'median', med(mo[k]), 'avg', avg(mo[k])));
const recent = vids.filter((v) => now - new Date(v.publishedAt) < 40 * 86400000).sort((a, b) => b.viewCount - a.viewCount);
console.log('\nlast 40 days, n', recent.length, ' top 12 / bottom 6 by views');
const show = (v) => console.log(String(v.viewCount).padStart(7), new Date(v.publishedAt).toISOString().slice(5, 10), Math.round(v.durationSeconds / 60) + 'm', (v.title || '').slice(0, 85));
recent.slice(0, 12).forEach(show); console.log('...'); recent.slice(-6).forEach(show);
const words = {}; for (const v of recent) for (const w of new Set(String(v.title).toLowerCase().replace(/[^a-z0-9' ]/g, ' ').split(/\s+/).filter((x) => x.length > 3))) (words[w] ||= []).push(v.viewCount);
console.log('\nlong title words (recent, n>=4) median views');
Object.entries(words).filter(([, a]) => a.length >= 4).sort((a, b) => med(b[1]) - med(a[1])).slice(0, 18).forEach(([k, a]) => console.log(k.padEnd(14), a.length, med(a)));
