const { rows, med, avg } = require('./an.js');
const DUR = [[0, 30], [30, 40], [40, 50], [50, 60], [60, 75], [75, 100], [100, 140], [140, 999]];
const dur = (r) => { if (r.dur == null) return 'unknown'; const b = DUR.find(([a, z]) => r.dur >= a && r.dur < z); return b ? `${b[0]}-${b[1]}s` : '?'; };
const scoreB = (r) => (r.score == null ? 'none' : r.score >= 80 ? '80+' : r.score >= 75 ? '75-79' : r.score >= 70 ? '70-74' : r.score >= 65 ? '65-69' : '<65');
function table(title, plat, keyFn, minN = 3, since) {
  const a = rows.filter((r) => r.platform === plat && r.d3 != null && (!since || r.pub >= new Date(since)));
  const g = {}; for (const r of a) { for (const k of [].concat(keyFn(r))) (g[k] ||= []).push(r.d3); }
  console.log(`\n## ${title} [${plat}] n=${a.length}`);
  Object.entries(g).filter(([, v]) => v.length >= minN).sort((x, y) => med(y[1]) - med(x[1])).forEach(([k, v]) => console.log(String(k).padEnd(28), 'n', String(v.length).padStart(3), 'median', String(med(v)).padStart(6), 'avg', String(avg(v)).padStart(6), 'max', Math.max(...v)));
}
const plats = process.argv[2] ? [process.argv[2]] : ['youtube', 'facebook', 'instagram'];
for (const p of plats) {
  table('length', p, dur, 2);
  table('hour NY', p, (r) => String(r.hourNY).padStart(2, '0') + 'h', 3);
  table('weekday', p, (r) => ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][r.dow], 3);
  table('look', p, (r) => r.look || 'none', 2);
  table('source', p, (r) => r.source, 2);
  table('track', p, (r) => r.track || 'none', 2);
  table('origin', p, (r) => r.origin || 'none', 2);
  table('pillar', p, (r) => r.pillar || 'none', 3);
  table('score band', p, scoreB, 3);
  table('shape', p, (r) => r.shape || 'none', 3);
}
