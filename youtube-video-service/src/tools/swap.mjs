// Changes single pictures of a finished run by hand, without asking a model again. Reads <run>/swap.json:
//   ban: [videoId]            never show these sources
//   slots: [slotId]           swap these pictures (weak or wrong)
//   cap: 10                   most pictures from one source
//   set: {slotId: {..shot, in}}  put exactly this shot here
//   shift: {slotId: seconds}  start the same shot later
// A replacement shows the same person (or the same kind of place). The old place.json is kept as place.before-swap.json.
//   node src/tools/swap.mjs <run folder>
import fs from 'node:fs';
import path from 'node:path';

const run = process.argv[2];
if (!run) throw new Error('usage: node src/tools/swap.mjs <run folder>');
const at = (f) => path.join(run, f);
const read = (f) => JSON.parse(fs.readFileSync(at(f), 'utf8'));
if (!fs.existsSync(at('place.before-swap.json'))) fs.copyFileSync(at('place.json'), at('place.before-swap.json'));
const place = read('place.before-swap.json'), spec = read('swap.json'), cat = Object.values(read('catalog.json'));
const ban = new Set(spec.ban || []), redo = new Set(spec.slots || []), cap = spec.cap || 10;

const NAMES = { diddy: /diddy|combs/i, durk: /durk/i, wallo: /wallo/i, tory: /tory lanez/i, sauce: /sauce walka/i };
const person = (s) => (s.library ? null : Object.keys(NAMES).find((n) => NAMES[n].test(s.title)) || null);
const PRISON = /prison|cell|jail|corridor|yard/i;
const group = (s) => person(s) || (PRISON.test(s.setting) ? 'prison' : s.setting);

const perVideo = {}, perShot = {};
const count = (s, n) => { perVideo[s.videoId] = (perVideo[s.videoId] || 0) + n; perShot[s.key] = (perShot[s.key] || 0) + n; };
const slots = place.slots;
for (const x of slots) if (x.shot) count(x.shot, 1);

for (const [id, v] of Object.entries(spec.shift || {})) { const x = slots.find((s) => s.id === id); x.in = +(x.in + v).toFixed(2); }
for (const [id, v] of Object.entries(spec.set || {})) {
  const x = slots.find((s) => s.id === id); const { in: from, ...shot } = v;
  count(x.shot, -1); x.shot = shot; x.in = from; x.spare = []; count(shot, 1);
}

const done = [], failed = [];
slots.forEach((x, i) => {
  if (!x.shot || spec.set?.[x.id]) return;
  const over = perVideo[x.shot.videoId] > cap && !x.shot.library;
  if (!ban.has(x.shot.videoId) && !redo.has(x.id) && !over) return;
  const want = group(x.shot), dur = x.end - x.start, near = [slots[i - 1], slots[i + 1]].map((n) => n?.shot?.videoId);
  const fits = (s, uses) => !ban.has(s.videoId) && s.key !== x.shot.key && (perShot[s.key] || 0) < uses && (s.library || (perVideo[s.videoId] || 0) < cap) && s.len >= dur;
  const score = (s) => s.quality - (perVideo[s.videoId] || 0) * 0.5 - (near.includes(s.videoId) ? 5 : 0) - (perShot[s.key] || 0) * 3;
  let pick = null;
  for (const [match, uses] of [[want, 1], [want, 2], [want, 3]]) {
    pick = cat.filter((s) => group(s) === match && fits(s, uses)).sort((a, b) => score(b) - score(a))[0];
    if (pick) break;
  }
  if (!pick) { failed.push(`${x.id} ${x.start.toFixed(0)}s ${want}`); return; }
  count(x.shot, -1); count(pick, 1);
  done.push(`${x.id} ${x.start.toFixed(0)}s [${want}] ${x.shot.videoId} -> ${pick.videoId}`);
  const { k, main, ...shot } = pick;
  x.shot = shot; x.in = +(pick.a + Math.min(0.2, Math.max(0, pick.len - dur))).toFixed(2); x.spare = []; x.why = 'swapped by hand';
});
fs.writeFileSync(at('place.json'), JSON.stringify(place));
console.log(`${done.length} swapped, ${failed.length} without a replacement`);
for (const l of done) console.log(' ', l);
for (const l of failed) console.log('  NONE', l);
