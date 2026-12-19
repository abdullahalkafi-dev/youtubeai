const { rows, med, avg } = require('./an.js');
const pm = { youtube: 1633, facebook: 3498, instagram: 2633 };
const a = rows.filter((r) => r.d3 != null && r.title);
const feats = {
  'first-person story (I/My/Me in title)': (r) => /\b(i|my|me|i'm|i've|i was|mine)\b/i.test(r.title),
  'has a number/$ in title': (r) => /\d/.test(r.title),
  'has $ amount': (r) => /\$\d/.test(r.title),
  'names a celebrity (entity tagged)': (r) => r.ents.some((e) => e !== 'Unique Mecca Audio'),
  'title has a ? or "Why"': (r) => /\?|\bwhy\b/i.test(r.title),
  'abstract lesson words (trap/risk/reputation/consequence/pride)': (r) => /\b(trap|risk|reputation|consequence|pride|justify|reported|unverified|may|could|claim|allegedly)\b/i.test(r.title),
  'news/legal words (court/trial/murder/charge/indict/sentenc)': (r) => /\b(court|trial|murder|charge|indict|prosecut|defense|weapon|conviction|judge)\b/i.test(r.title),
  'physical object/place words (food/cell/tray/toilet/bunk/dayroom/door/box/floor)': (r) => /\b(honey|commissary|tray|toilet|bunk|dayroom|door|box|floor|cell|food|pancake|dinner|soap|laundry|shrimp|mail|phone|call)\b/i.test(r.title),
};
for (const [name, f] of Object.entries(feats)) {
  const out = [];
  for (const p of ['youtube', 'facebook', 'instagram']) {
    const y = a.filter((r) => r.platform === p && f(r)).map((r) => r.d3 / pm[p]);
    const n = a.filter((r) => r.platform === p && !f(r)).map((r) => r.d3 / pm[p]);
    out.push(`${p.slice(0, 2)} yes n${y.length} x${med(y.map((v) => Math.round(v * 100))) / 100} | no n${n.length} x${med(n.map((v) => Math.round(v * 100))) / 100}`);
  }
  console.log(name.padEnd(70), out.join('   '));
}
// bank/stock: when used
const tr = {}; for (const r of rows) { const k = (r.track || 'none') + ' ' + r.pub.toISOString().slice(0, 7); tr[k] = (tr[k] || 0) + 1; }
console.log('\nposts by track x month (all platforms)', JSON.stringify(tr));
// reels never used on yt but posted elsewhere? posts per reel
console.log('\nreels distinct posted:', new Set(rows.map((r) => r.reelId)).size);
