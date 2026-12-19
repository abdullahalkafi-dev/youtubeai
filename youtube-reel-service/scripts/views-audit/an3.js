const { rows, med, avg } = require('./an.js');
const t = (s, n = 70) => String(s || '').replace(/\s+/g, ' ').slice(0, n);
for (const p of ['youtube', 'facebook', 'instagram']) {
  const a = rows.filter((r) => r.platform === p && r.d3 != null).sort((x, y) => y.d3 - x.d3);
  console.log(`\n=== TOP 10 ${p}`);
  a.slice(0, 10).forEach((r) => console.log(String(r.d3).padStart(7), r.pub.toISOString().slice(5, 10), r.hourNY + 'h', Math.round(r.dur) + 's', (r.look || '-').slice(0, 4), (r.track || '-').padEnd(7), t(r.title, 80), '|', t(r.ents.join(','), 30)));
  console.log(`--- BOTTOM 8 ${p}`);
  a.slice(-8).forEach((r) => console.log(String(r.d3).padStart(7), r.pub.toISOString().slice(5, 10), r.hourNY + 'h', Math.round(r.dur) + 's', (r.look || '-').slice(0, 4), (r.track || '-').padEnd(7), t(r.title, 80), '|', t(r.ents.join(','), 30)));
}
// entities / themes across platforms, normalised by platform median so FB doesn't dominate
const pm = {}; for (const p of ['youtube', 'facebook', 'instagram']) pm[p] = med(rows.filter((r) => r.platform === p && r.d3 != null).map((r) => r.d3));
console.log('\nplatform medians', pm);
function rel(title, keyFn, minReels = 4) {
  const g = {};
  for (const r of rows) if (r.d3 != null) for (const k of [].concat(keyFn(r))) (g[k] ||= []).push(r.d3 / pm[r.platform]);
  console.log(`\n## ${title} (views vs platform median; 1.0 = typical)`);
  Object.entries(g).filter(([, v]) => v.length >= minReels).sort((x, y) => med(y[1]) - med(x[1])).forEach(([k, v]) => console.log(String(k).slice(0, 40).padEnd(42), 'n', String(v.length).padStart(3), 'x', (med(v)).toFixed(2)));
}
rel('entities', (r) => r.ents, 5);
rel('themes', (r) => r.themes, 6);
// words in hook/title
const stop = new Set('the a an and or of to in on at for with from is was he his i my it that this you your they them be as by are not but what who how why when after before about into out up'.split(' '));
const w = {};
for (const r of rows) if (r.d3 != null) { const seen = new Set(String(r.title || '').toLowerCase().replace(/[^a-z0-9' ]/g, ' ').split(/\s+/).filter((x) => x.length > 3 && !stop.has(x))); for (const x of seen) (w[x] ||= []).push(r.d3 / pm[r.platform]); }
console.log('\n## title words (n>=8)');
Object.entries(w).filter(([, v]) => v.length >= 8).sort((x, y) => med(y[1]) - med(x[1])).forEach(([k, v]) => console.log(k.padEnd(16), 'n', String(v.length).padStart(3), 'x', med(v).toFixed(2)));
