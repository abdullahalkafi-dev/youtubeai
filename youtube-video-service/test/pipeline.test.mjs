import test from 'node:test';
import assert from 'node:assert/strict';
import { numbersIn } from '../src/lib.mjs';
import { sentences, checkSound } from '../src/steps/choose.mjs';
import { GAP, sequence, layTimeline, alignUnits, wordError } from '../src/steps/voice.mjs';
import { makeSlots, fit, checkOverlays, wrapLine } from '../src/steps/place.mjs';
import { splitShots, cropFor } from '../src/steps/look.mjs';
import { buildEdit, captionRows, cleanText, star } from '../src/steps/edit.mjs';
import { framePlan, shotFilter, audioArgs, FPS } from '../src/steps/render.mjs';
import { sameStory } from '../src/steps/footage.mjs';
import { syncOffset } from '../src/steps/qa.mjs';
import { srt } from '../src/steps/deliver.mjs';
import { buildAss, jewelRows } from '../src/render/ass.mjs';

const wordsAt = (text, s, step = 0.4) => text.split(' ').map((w, i) => ({ w, s: +(s + i * step).toFixed(2), e: +(s + i * step + step * 0.8).toFixed(2) }));
const tr = (parts) => ({ text: parts.map((p) => p[0]).join(' '), words: parts.flatMap(([t, s]) => wordsAt(t.replace(/[.,?!]/g, ''), s)) });

test('numbers written in words count as numbers', () => {
  const n = numbersIn('I did twenty-six years. In twenty twenty-six he paid $1,500.');
  for (const x of ['26', '2026', '1500']) assert.ok(n.includes(x), x);
});

test('speech is cut into whole sentences with their real times', () => {
  const s = sentences(tr([['The judge said no.', 1], ['He must answer every question.', 5]]));
  assert.deepEqual(s.map((x) => x.text), ['The judge said no.', 'He must answer every question.']);
  assert.equal(s[1].s, 5);
});

const units = ['u1', 'u2', 'u3', 'u4', 'u5', 'u6', 'u7', 'u8'].map((id, i) => ({ id, text: 'He was ordered to answer.', jewel: i === 3 }));
const heard = (n = 3, end = '.') => ({ file: 'src.mp4', from: 10, len: 60, sentences: sentences(tr(Array.from({ length: n }, (_, i) => [`This is what the judge told him that day in court then he left the room again${i === n - 1 ? end : '.'}`, 1 + i * 8]))) });
const cat = [1, 2, 3, 4].map((i) => ({ k: `k${i}`, clip: { key: `c${i}`, videoId: `v${i}`, title: 'Court', channel: 'WSVN' }, heard: heard(3, i === 4 ? '' : '.') }));

test('clips with sound: whole sentences, spacing, never after a jewel, risky and cut-off ones are refused', () => {
  const r = checkSound(units, cat, { sound: [
    { after: 'u1', clip: 'k1', from: 1, to: 1, lead: 'Listen to the judge.', risk: 'none' },
    { after: 'u2', clip: 'k2', from: 1, to: 1, risk: 'none' },
    { after: 'u4', clip: 'k2', from: 1, to: 1, lead: 'He got 99 years.', risk: 'low' },
    { after: 'u6', clip: 'k3', from: 1, to: 1, risk: 'high' },
    { after: 'u7', clip: 'k4', from: 3, to: 3, risk: 'none' },
  ] }, 300);
  assert.deepEqual(r.sound.map((s) => [s.after, s.key]), [['u1', 'c1'], ['u3', 'c2']]);
  assert.equal(r.sound[0].lead, 'Listen to the judge.');
  assert.equal(r.sound[1].lead, '', 'a lead-in with an invented number is dropped');
  assert.ok(r.sound[0].in >= 10.8 && r.sound[0].in < 11 && r.sound[0].words[0].s >= 0);
  assert.equal(r.fixes.length, 3);
});

const parsed = { title: 'T: one', sections: [{ n: 1, title: 'ONE', items: [{ t: 'say', id: 'u1', text: 'He got the call at two in the morning, and he went outside to the car.' }, { t: 'pause', seconds: 0.7 }, { t: 'say', id: 'u2', text: 'The judge said no. He must answer every question they ask him in that room.' }] }, { n: 2, title: 'TWO', items: [{ t: 'say', id: 'u3', text: 'Protect your freedom. Nobody can serve your time.', jewel: true }] }] };
const sound = [{ after: 'u1', key: 'c1', file: 's.mp4', in: 11, out: 17, seconds: 6, lead: 'Listen to the judge.', react: '', label: 'Judge', words: wordsAt('He must answer every single question today.', 0.1), channel: 'WSVN', videoId: 'v1' }];
function made() {
  const seq = sequence(parsed, sound); const len = new Map(seq.filter((s) => s.t === 'say').map((s) => { const w = wordsAt(s.text, 0.05); return [s.id, { seconds: w[w.length - 1].e + 0.1, gap: 0.3, words: w }]; }));
  const timeline = layTimeline(seq, len);
  for (const it of timeline.items) if (it.t === 'say') it.words = len.get(it.id).words.map((w) => ({ w: w.w, s: it.start + w.s, e: it.start + w.e }));
  return { timeline, files: {} };
}

test('the lead-in is spoken right before its clip and everything after moves', () => {
  const v = made(); const order = v.timeline.items.filter((i) => i.t !== 'section').map((i) => i.id || 'clip');
  assert.deepEqual(order, ['u1', 'lead1', 'clip', 'u2', 'u3']);
  const it = v.timeline.items.filter((i) => i.t !== 'section');
  for (let i = 1; i < it.length; i++) assert.ok(it[i].start >= it[i - 1].end);
  assert.ok(it[1].start - it[0].end <= GAP.max + 0.001);
});

test('picture slots cover all narration, no holes, sensible lengths', () => {
  const v = made(); const slots = makeSlots(v.timeline); const clip = v.timeline.items.find((i) => i.t === 'clip');
  assert.equal(slots[0].start, 0); assert.equal(slots[slots.length - 1].end, v.timeline.total);
  for (let i = 1; i < slots.length; i++) assert.ok(Math.abs(slots[i].start - slots[i - 1].end) < 0.002 || (Math.abs(slots[i - 1].end - clip.start) < 0.002 && Math.abs(slots[i].start - clip.end) < 0.002));
  assert.ok(slots.every((s) => s.end - s.start > 1.2 && s.end - s.start < 7.5), JSON.stringify(slots.map((s) => s.end - s.start)));
  assert.equal(slots.map((s) => s.text).join(' ').split(' ').length, v.timeline.items.filter((i) => i.t === 'say').reduce((n, i) => n + i.words.length, 0));
});

test('a shot is not used when too short, too soon again, or too often', () => {
  const shot = { key: 'a', a: 1, b: 11, len: 10 }; const uses = new Map();
  assert.equal(fit({ ...shot, len: 3 }, { start: 0, end: 4 }, uses), null);
  assert.equal(fit(shot, { start: 0, end: 4 }, uses), 1.2);
  uses.set('a', [{ at: 0, in: 1.2 }]);
  assert.equal(fit(shot, { start: 50, end: 54 }, uses), null);
  assert.equal(fit(shot, { start: 200, end: 204 }, uses), 7);
});

test('a clip is split at its hard cuts and banners or side frames are cropped', () => {
  assert.deepEqual(splitShots(10, [4]).map((s) => [s.a, s.b]), [[0, 3.92], [4.08, 10]]);
  assert.equal(splitShots(3, [1, 2])[0].montage, true);
  assert.deepEqual(cropFor({ bottom: 0.18 }), { top: 0, bottom: 0.18, left: 0, right: 0 });
  assert.equal(cropFor({}), null);
});

test('edit: pictures without holes, clip captions at the real word times, text never fights', () => {
  const v = made(); const slots = makeSlots(v.timeline).map((s) => ({ ...s, shot: { file: 'm.mp4', a: 0, crop: null, channel: 'ABC', videoId: 'x', title: '' }, in: 0.2 }));
  const e = buildEdit(parsed, v, { sound, looks: {} }, { slots, overlays: [{ slot: slots[0].id, kind: 'tag', title: '2 AM', lines: [] }], chapters: { 2: 'Protect it' } });
  assert.equal(e.shots[0].start, 0); assert.equal(e.shots[e.shots.length - 1].end, e.total);
  for (let i = 1; i < e.shots.length; i++) assert.ok(Math.abs(e.shots[i].start - e.shots[i - 1].end) < 0.002);
  const clip = v.timeline.items.find((i) => i.t === 'clip'); const cap = e.text.find((t) => t.kind === 'caption');
  assert.ok(Math.abs(cap.start - (clip.start + 0.1)) < 0.02);
  assert.ok(srt(e, v).includes('-->'));
  const p = framePlan(e.shots, e.total); assert.equal(p.reduce((n, s) => n + s.frames, 0), Math.round(e.total * FPS));
});

test('overlays: numbers must be in the script, one fact per section', () => {
  const slots = [{ id: 't1', section: 1 }, { id: 't2', section: 1 }, { id: 't3', section: 1, jewel: true }];
  const p = { sections: [{ items: [{ text: 'He served thirty-eight years.' }] }] };
  const r = checkOverlays(slots, [{ t: 't1', kind: 'big', title: '38 years' }, { t: 't2', kind: 'tag', title: '40 years' }, { t: 't3', kind: 'tag', title: 'No' }], p);
  assert.deepEqual(r.overlays.map((o) => o.title), ['38 years']); assert.equal(r.fixes.length, 1);
  assert.deepEqual(wrapLine('FBI: federal human-trafficking charges'), ['FBI: federal human-trafficking', 'charges']);
  assert.equal(cleanText([{ kind: 'jewel', start: 0, end: 5 }, { kind: 'tag', start: 1, end: 3 }]).length, 1);
});

test('voice: units are found in the section audio, missing words are noticed, sync is measured', () => {
  const text = 'Hello there my man.\n\nSecond line here now.'; const chars = [...text];
  const al = alignUnits([{ id: 'a', say: 'Hello there my man.' }, { id: 'b', say: 'Second line here now.' }], { chars, starts: chars.map((_, i) => i / 10), ends: chars.map((_, i) => i / 10 + 0.1) });
  assert.equal(al[1].s, 2.1); assert.equal(al[0].words.length, 4);
  assert.equal(wordError('one two three four', 'one two three four'), 0); assert.ok(wordError('ride with me tonight', 'ride tonight') === 0.5);
  const it = [{ t: 'say', words: wordsAt('we go home tonight', 5) }];
  assert.equal(syncOffset(it, wordsAt('we go home tonight', 5.1)).median, 0.1);
});

test('filters, captions, jewels, names', () => {
  assert.match(shotFilter(4, { size: { w: 608, h: 1080 } }), /gblur/);
  assert.match(shotFilter(4, { still: true }), /zoompan/);
  assert.match(audioArgs('v.wav', [{ file: 'c.mp4', in: 2, at: 12, seconds: 10 }], 30, 'm.mp3', 'o.wav').join(' '), /adelay=12000\|12000/);
  assert.equal(captionRows(wordsAt('one two three. four five six seven eight nine ten', 0), 10)[0].start, 10);
  assert.equal(star('That shit is real'), 'That s**t is real');
  assert.equal(jewelRows('Protect your freedom before it is gone. Think.').length, 2);
  assert.ok(buildAss([{ kind: 'big', text: '38 years', start: 0, end: 2 }]).includes(',Big,'));
  assert.ok(sameStory('a video with ynw Melly the rapper and Fredro Bang', ['YNW Melly'])); assert.ok(!sameStory('Give me clips of the Jacky Liang case', ['Guy Fisher']));
  assert.ok(sameStory("I'm going to do a video on sauce Walka", ['Sauce Walka'])); assert.ok(!sameStory('footage of Lil Durk', ['Fredo Bang']));
});

test('a picture never runs across a section change', async () => {
  const { makeSlots } = await import('../src/steps/place.mjs');
  const say = (id, section, at, n) => ({ t: 'say', id, section, start: at, end: at + n, words: Array.from({ length: n * 2 }, (_, i) => ({ w: i === n * 2 - 1 ? 'end.' : 'word', s: at + i / 2, e: at + i / 2 + 0.4 })) });
  const slots = makeSlots({ items: [say('u1', 1, 0, 5), { t: 'section', n: 2, at: 6 }, say('u2', 2, 6, 5)], total: 12 });
  assert.ok(slots.some((s) => s.end === 6) && slots.some((s) => s.start === 6));
  for (let i = 1; i < slots.length; i++) assert.equal(slots[i].start, slots[i - 1].end);
});
test('Whisper\'s "U S" becomes "U.S." in the captions', async () => {
  const { sentences } = await import('../src/steps/choose.mjs');
  const w = ['Arrested', 'by', 'U', 'S', 'Marshals'].map((x, i) => ({ w: x, s: i, e: i + 0.5 }));
  assert.equal(sentences({ text: 'Arrested by U.S. Marshals.', words: w })[0].text, 'Arrested by U.S. Marshals.');
});
test('file names are readable; speaking clips keep their text', async () => {
  const { slug } = await import('../src/steps/deliver.mjs'); const { soundCrop } = await import('../src/steps/edit.mjs');
  assert.equal(slug('FREDO BANG: THE IMMUNITY TRAP'), 'FREDO-BANG-THE-IMMUNITY-TRAP');
  assert.equal(slug('SAUCE WALKA’S FEDERAL ARREST—STREET IMAGE, ONLYFANS AND THE PRICE OF CONTROL'), 'SAUCE-WALKAS-FEDERAL-ARREST-STREET-IMAGE-ONLYFANS-AND-THE-PRICE-OF');
  assert.equal(soundCrop({ top: 0.15, bottom: 0.1, left: 0, right: 0 }), null);
  assert.equal(soundCrop({ top: 0, bottom: 0.1, left: 0, right: 0 }).bottom, 0.1);
});
test('the narration breathes: sentences get room, words stay in time with the sound', async () => {
  const { breathe, pauseAfter, blocks, BREATH } = await import('../src/steps/voice.mjs');
  const rate = 1000; const w = ['He', 'did', 'the', 'whole', 'long', 'time.', 'Nobody', 'came.'].map((x, i) => ({ w: x, s: i * 0.3, e: i * 0.3 + 0.25 }));
  assert.equal(pauseAfter(w, 5), BREATH.sentence); assert.equal(pauseAfter(w, 2), 0); assert.equal(pauseAfter(w, 7), 0);
  const pcm = Buffer.alloc(2.4 * rate * 2, 1); const r = breathe(pcm, rate, w);
  assert.ok(Math.abs(r.words[6].s - r.words[5].e - BREATH.sentence) < 0.01);
  assert.ok(Math.abs((r.pcm.length - pcm.length) / 2 / rate - (BREATH.sentence - 0.05)) < 0.01);
  assert.equal(blocks('One. Two? "Three."'), 'One.\n\nTwo?\n\n"Three."');
});
test('voice credits: counted from the job\'s own list; short lines in a row get a quick breath', async () => {
  const { creditsUsed, pauseAfter, BREATH, estimateSeconds } = await import('../src/steps/voice.mjs'); const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path');
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'v-')), 'c.jsonl'); fs.writeFileSync(f, '{"stage":"voice","credits":900}\n{"stage":"plan","usd":1}\n{"stage":"voice","credits":100}\n');
  assert.equal(creditsUsed(f), 1000); assert.equal(creditsUsed(f + 'x'), 0);
  const w = 'That same bunk. That same door. You can walk outside whenever you want. Who pays?'.split(' ').map((x) => ({ w: x }));
  assert.equal(pauseAfter(w, 2), BREATH.run); assert.equal(pauseAfter(w, 5), BREATH.land); assert.equal(pauseAfter(w, 12), BREATH.sentence);
  assert.ok(estimateSeconds({ sections: [{ n: 1, title: 'a', items: [{ t: 'say', id: 'u1', text: 'One two three four five six seven eight nine ten.' }] }] }) > 3);
});
test('fix.json: the developer can swap a picture, drop a text, move captions, correct a word', async () => {
  const { applyFix } = await import('../src/steps/edit.mjs');
  const place = { slots: [{ id: 't1', start: 0, end: 4, in: 1, shot: { file: 'a' } }], overlays: [{ slot: 't1', title: 'x' }, { slot: 't1', title: 'y' }], chapters: { 1: 'A' } };
  const choose = { sound: [{ label: 'X', words: [{ w: 'Mondain,' }] }] }; const cat = [{ k: 'k9', a: 2, len: 6, file: 'b' }, { k: 'k8', a: 0, len: 2, file: 'c' }];
  const r = applyFix({ slots: { t1: 'k9@1' }, drop: ['o1'], words: { Mondain: 'Mondane' }, chapters: { 1: 'B' } }, place, choose, cat);
  assert.equal(r.place.slots[0].shot.file, 'b'); assert.equal(r.place.slots[0].in, 3); assert.equal(r.place.overlays.length, 1); assert.equal(r.place.overlays[0].id, 'o2');
  assert.equal(r.choose.sound[0].words[0].w, 'Mondane,'); assert.equal(r.place.chapters[1], 'B'); assert.equal(place.slots[0].shot.file, 'a');
  assert.throws(() => applyFix({ slots: { t1: 'k8' } }, place, choose, cat), /needs/);
});

test('a flash of the picture next door is cut off', async () => {
  const { moveOffFlashes } = await import('../src/steps/render.mjs');
  const shots = [{ start: 0, end: 5, in: 1 }, { start: 5, end: 9, in: 20, sound: true }, { start: 9, end: 14, in: 3 }];
  const r = moveOffFlashes(shots, [{ first: 0.06 }, { first: 0.36, last: 0.1 }, {}]);
  assert.equal(r.moved, 2); assert.equal(r.shots[0].in, 1.1); assert.equal(r.shots[0].end, 5.4); assert.equal(r.shots[1].start, 5.4); assert.equal(r.shots[1].in, 20.4);
  assert.equal(r.shots[1].end, 8.86); assert.equal(r.shots[2].start, 8.86); assert.equal(r.shots[2].in, 2.86);
});

test('faces of the story come first: named shots are marked, and only harmless words get one', async () => {
  const { markMain, faceSlots } = await import('../src/steps/place.mjs');
  const cat = markMain([{ title: 'Diddy walks in Miami', people: 'identifiable' }, { title: 'Diddy case documents', people: 'none' }, { title: 'A man', people: 'identifiable' }], [{ name: 'Sean Diddy Combs', main: true }]);
  assert.deepEqual(cat.map((s) => s.main), [true, false, false]);
  const slots = [{ id: 'a', text: 'Diddy knows that reality.' }, { id: 'b', text: 'He was accused of assault.' }, { id: 'c', text: 'He is behind that cell door.' }, { id: 'd', text: 'Think about him.', jewel: true }, { id: 'e', text: 'I spent 26 years, he did not.' }, { id: 'f', text: 'Would you do the same?' }].map((s, i) => ({ ...s, start: i * 4, end: i * 4 + 4 }));
  const r = faceSlots(slots, () => false, 0.5);
  assert.equal(r.need, 12, 'seconds of screen time, not a number of slots');
  assert.deepEqual(r.open.map((s) => s.id), ['a', 'f']);
});

test('a line about a main person\'s party gets its own search only when we hold no such clips', async () => {
  const { addSituationNeeds } = await import('../src/steps/plan.mjs');
  const parsed = { sections: [{ items: [{ t: 'say', id: 'u1', text: 'He threw a big party that night.' }] }] };
  const make = () => ({ story: { people: [{ name: 'Sauce Walka', main: true }] }, needs: [], units: [{ id: 'u1', mode: 'broll', names: ['Sauce Walka'], need: null }] });
  const lacking = make();
  assert.deepEqual(addSituationNeeds(parsed, lacking, () => 0), ['Sauce Walka (party)']);
  assert.equal(lacking.units[0].need, 's1');
  assert.deepEqual(addSituationNeeds(parsed, make(), () => 9), []);
});

const tmpDir = async () => { const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path'); return { fs, path, root: fs.mkdtempSync(path.join(os.tmpdir(), 'vs-')) }; };
const look = (o = {}) => ({ usable: true, text: 'none', quality: 8, setting: 'street_day', people: 'identifiable', talking: false, studio: false, shows: 'Lil Durk walking to a car', ...o });
const clip = (key, shots, o = {}) => ({ key, videoId: key, title: 'Lil Durk', channel: 'WGN', file: 'x.mp4', start: 0, needType: 'broll', look: { ...shots[0], shots: shots.map((s, i) => ({ a: i * 20, b: i * 20 + 12, ...s })) }, ...o });
/** Run with paid calls answered by `answer(system, user)`. */
async function faked(answer, fn) {
  const { CFG } = await import('../src/lib.mjs'); const real = globalThis.fetch; const key = CFG.openaiKey; CFG.openaiKey = 'test';
  globalThis.fetch = async (_url, o) => { const [s, u] = JSON.parse(o.body).messages; return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify(answer(s.content, u.content)) } }] }) }; };
  try { return await fn(); } finally { globalThis.fetch = real; CFG.openaiKey = key; }
}

test('the host is never shown, heard or searched for', async () => {
  const { isHost } = await import('../src/topics.mjs'); const { shotCatalog } = await import('../src/steps/place.mjs'); const { checkPlan } = await import('../src/steps/plan.mjs');
  assert.ok(isHost('Unique Mecca Audio')); assert.ok(!isHost('Lil Durk'));
  const pools = { n1: [clip('a', [look()]), clip('b', [look()], { channel: 'Unique Mecca Audio' }), clip('c', [look({ shows: 'Mecca at a desk' })]), clip('d', [look()], { speaker: 'Mecca' })] };
  assert.deepEqual(shotCatalog(pools, {}, [], [], { subjects: ['Lil Durk'] }).map((s) => s.videoId), ['a']);
  const p = { sections: [{ n: 1, title: 'A', items: [{ t: 'say', id: 'u1', text: 'Hello.' }] }] };
  const r = checkPlan(p, { needs: [{ id: 'n1', type: 'words', ask: 'Clips of Unique Mecca talking in their own words.' }, { id: 'n2', type: 'news', ask: 'News on Lil Durk.' }], sections: [], units: [{ id: 'u1', mode: 'broll', need: 'n1', evidence: { need: 'n1', what: 'a quote' } }] });
  assert.deepEqual(r.plan.needs, []);
  assert.equal(r.plan.units[0].need, null); assert.equal(r.plan.units[0].evidence, null);
});

test('other people who talk, holiday pictures and foreign prisons are not shown', async () => {
  const { shotCatalog } = await import('../src/steps/place.mjs');
  const pools = { n1: [clip('own', [look({ talking: true })]), clip('guest', [look({ talking: true, shows: 'man with glasses talking in a podcast studio' })], { title: 'Podcast about the case' }),
    clip('anchor', [look({ studio: true, shows: 'news anchor at a desk, Lil Durk photo behind' })]), clip('quiet', [look({ shows: 'man in a suit walking', people: 'anonymous' })]),
    clip('xmas', [look({ shows: 'Christmas tree with presents', people: 'none' })]), clip('uk', [look({ shows: 'prison cell corridor', setting: 'prison', people: 'none' })], { title: 'Inside HMP Ashwell' }),
    clip('nm', [look({ shows: 'prison yard', setting: 'prison', people: 'none' })], { title: 'New Mexico prison' }), clip('london', [look()], { title: 'Lil Durk in London' })] };
  const ids = (script) => shotCatalog(pools, {}, [], [], { script, subjects: ['Lil Durk'] }).map((s) => s.videoId);
  assert.deepEqual(ids('The case in Chicago.'), ['own', 'quiet', 'nm', 'london']);
  assert.deepEqual(ids('At Christmas he sat in a British jail.'), ['own', 'quiet', 'xmas', 'uk', 'nm', 'london']);
});

test('the main person: calm over thought, loud only over career, never free over prison, at most twice and 100 s apart', async () => {
  const { suits, fit, markMain, faceGap, PLACE } = await import('../src/steps/place.mjs');
  const calm = { main: true, setting: 'car', shows: 'Lil Durk in a car' }; const loud = { main: true, setting: 'stage', shows: 'Lil Durk on stage' };
  assert.ok(suits(calm, { text: 'Would you do the same?' })); assert.ok(!suits(loud, { text: 'Would you do the same?' }));
  assert.ok(suits(loud, { text: 'His music made him famous.' })); assert.ok(!suits(calm, { text: 'He sits in a prison cell.' }));
  assert.ok(suits({ main: true, setting: 'courtroom', shows: 'court drawing' }, { text: 'He waits in jail.' }));
  assert.ok(suits({ main: false, setting: 'money', shows: 'cash' }, { text: 'Think.' }));
  assert.deepEqual(markMain([{ people: 'identifiable', title: 'Lil Durk case', shows: 'a man' }, { people: 'identifiable', title: 'x', shows: 'Judge Smith' }], [{ name: 'Lil Durk', main: true }, { name: 'Judge Smith', main: false }]).map((s) => s.main), [true, false]);
  assert.equal(PLACE.main.share, 0.38);
  const shot = { key: 'a', main: true, a: 0, b: 30, len: 30 };
  assert.equal(fit(shot, { start: 90, end: 94 }, new Map([['a', [{ at: 0, in: 0.2 }]]])), null);
  assert.equal(fit(shot, { start: 400, end: 404 }, new Map([['a', [{ at: 0, in: 0.2 }, { at: 200, in: 26 }]]])), null);
  const slots = [0, 1, 2, 3].map((i) => ({ start: i * 10, end: i * 10 + 10 }));
  assert.equal(faceGap(slots, 1, (s) => s === slots[0]), 30);
});

test('the last way out is ordered and takes no filler', async () => {
  const { fallbacks } = await import('../src/steps/place.mjs');
  const s = (k, o) => ({ k, main: false, people: 'none', setting: 'other', shows: '', ...o });
  const cat = [s('face', { main: true, people: 'identifiable' }), s('ring', { setting: 'jewellery', shows: 'gold rings' }), s('meat', { shows: 'raw meat on a plate' }), s('court', { setting: 'courthouse', shows: 'courthouse steps' }), s('kids', { shows: 'family with children at home' }), s('cell', { setting: 'prison', shows: 'empty cell' }), s('phone', { setting: 'phone', shows: 'smartphone screen' })];
  const ks = (text) => fallbacks(cat, { text }).map((l) => l.map((x) => x.k));
  assert.deepEqual(ks('Can your son grow up without you?'), [['face'], ['kids'], ['cell'], ['kids', 'cell', 'phone']]);
  assert.deepEqual(ks('The judge in court.')[1], ['court']);
  assert.deepEqual(ks('Your wife asks what is wrong.')[3], ['cell', 'phone']);
});

test('a whole placing: later parts know what is taken, open slots are asked once more, the face gets its share', async () => {
  const { placeClips, contactSheets, awaitsEye } = await import('../src/steps/place.mjs'); const { Job } = await import('../src/job.mjs'); const { CFG } = await import('../src/lib.mjs');
  const { fs, path, root } = await tmpDir(); const old = CFG.root; CFG.root = root; process.env.AUDIT = 'manual';
  try {
    const words = (n, at) => Array.from({ length: n }, (_, i) => ({ w: i % 10 === 9 ? 'now.' : 'think', s: at + i * 0.4, e: at + i * 0.4 + 0.3 }));
    const timeline = { items: [{ t: 'say', id: 'u1', section: 1, start: 0, end: 200, words: words(500, 0) }], total: 200 };
    const pools = { n1: [...Array.from({ length: 25 }, (_, i) => clip(`durk${i}`, [look()])), ...Array.from({ length: 40 }, (_, i) => clip(`cell${i}`, [look({ people: 'none', setting: 'prison', shows: 'empty cell' })], { title: 'Prison' }))] };
    const job = new Job('t1', { script: 'x' }); const stages = [];
    const parsed = { title: 'Lil Durk', sections: [{ n: 1, title: 'A', items: [{ t: 'say', id: 'u1', text: 'think' }] }] };
    const r = await faked((system, user) => { stages.push(user); return { slots: [], overlays: [], chapters: [] }; },
      () => placeClips(job, parsed, { story: { people: [{ name: 'Lil Durk', main: true }] }, units: [] }, { timeline }, { pools, looks: {}, sound: [] }));
    assert.ok(stages.some((u) => u.includes('OPEN SLOTS')));
    const total = r.slots.reduce((n, s) => n + s.end - s.start, 0); const face = r.slots.filter((s) => s.shot.title === 'Lil Durk').reduce((n, s) => n + s.end - s.start, 0);
    assert.ok(face / total >= 0.37, `face share ${face / total}`);
    let from = 0; for (const s of r.slots) if (s.shot.title === 'Lil Durk') { assert.ok(s.start - from <= 25.01, `gap before ${s.start}`); from = s.end; }
    assert.ok(awaitsEye(job.dir));
    await contactSheets(job, r);
    assert.equal(fs.readFileSync(path.join(job.dir, 'sheets', 'slots.txt'), 'utf8').trim().split('\n').length, r.slots.length);
    fs.writeFileSync(path.join(job.dir, 'approved'), ''); assert.ok(!awaitsEye(job.dir));
    fs.writeFileSync(job.file('choose'), '{"sound":[]}'); job.redo('choose');
    assert.ok(awaitsEye(job.dir), 'new pictures need a new approval'); assert.ok(fs.existsSync(job.file('choose.prev')));
  } finally { CFG.root = old; delete process.env.AUDIT; fs.rmSync(root, { recursive: true, force: true }); }
});

test('the searches for the main person are guaranteed unless the store covers him', async () => {
  const { addMainNeeds, checkPlan, PLAN_CAPS } = await import('../src/steps/plan.mjs'); const { covers } = await import('../src/clipstore.mjs');
  const durk = { name: 'Lil Durk', main: true };
  const plan = { story: { people: [durk, { name: 'Judge Smith', main: false }] }, needs: [{ id: 'n1', type: 'news', ask: 'News on the Lil Durk trial.' }] };
  assert.deepEqual(addMainNeeds(plan, () => false), ['Lil Durk (words)', 'Lil Durk (broll)', 'Lil Durk (broll)']);
  assert.equal(plan.needs.length, 4); assert.ok(plan.needs.every((n) => n.main));
  assert.deepEqual(addMainNeeds({ story: { people: [durk] }, needs: [] }, () => true), []);
  assert.equal(addMainNeeds({ story: { people: [durk, { name: 'King Von' }] }, needs: [] }, () => false).length, 4);
  assert.ok(!covers({ clips: 59, videos: 30 })); assert.ok(!covers({ clips: 80, videos: 19 })); assert.ok(covers({ clips: 60, videos: 20 }));
  // over the cap the needs about him stay
  const n = PLAN_CAPS.needs + 2; const ids = Array.from({ length: n }, (_, i) => `u${i}`);
  const needs = ids.map((id, i) => ({ id: `n${i}`, type: 'news', ask: i === n - 1 ? 'News on Lil Durk.' : 'News on a court.' }));
  const r = checkPlan({ sections: [{ n: 1, title: 'A', items: ids.map((id) => ({ t: 'say', id, text: 'x' })) }] }, { story: { people: [durk] }, needs, sections: [], units: ids.map((id, i) => ({ id, mode: 'broll', need: `n${i}` })) });
  assert.equal(r.plan.needs.length, PLAN_CAPS.needs); assert.ok(r.plan.needs.some((x) => x.ask === 'News on Lil Durk.'));
});

test('the store: host clips left out, visuals filled only when they really match', async () => {
  const { storeClips, storeMatches, matchesAsk, heldCounts } = await import('../src/clipstore.mjs'); const { CFG } = await import('../src/lib.mjs');
  assert.ok(matchesAsk('Footage of a prison commissary: shelves and bags of food. Clean shots, no text on screen. United States only.', 'prison commissary window with shelves and bags of food'));
  assert.ok(!matchesAsk('Footage of a prison commissary: shelves and bags of food.', 'empty prison cell'));
  assert.ok(!matchesAsk('Footage of ADX Florence prison exterior.', 'prison exterior with fence', 'Prison tour'));
  assert.ok(matchesAsk('Footage of ADX Florence prison exterior.', 'prison exterior with fence', 'ADX Florence from above'));
  const { fs, path, root } = await tmpDir(); const old = CFG.root; CFG.root = root;
  try {
    const dir = path.join(root, 'work', 'clips'); fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'a.mp4'), '');
    const c = (key, o) => ({ key, videoId: key.slice(0, 2), file: 'a.mp4', title: 'Lil Durk', strong: true, look: { shots: [{ shows: 'prison cell block with tiers', people: 'none' }] }, ...o });
    fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify({ clips: [c('v1a'), c('v1b'), c('v2a'), c('v3a', { channel: 'Unique Mecca Audio' })] }));
    assert.equal(storeClips(['Lil Durk']).length, 3);
    assert.deepEqual(heldCounts('Lil Durk'), { clips: 3, videos: 2 });
    assert.equal(storeMatches('Footage of a prison cell block.').length, 3);
  } finally { CFG.root = old; fs.rmSync(root, { recursive: true, force: true }); }
});

test('clip sound: full share on a long video, host left out, a recorded voice stays valid', async () => {
  const { chooseSound, checkSound, keepRecorded, SOUND } = await import('../src/steps/choose.mjs'); const { Job } = await import('../src/job.mjs'); const { CFG } = await import('../src/lib.mjs');
  const many = Array.from({ length: 40 }, (_, i) => ({ id: `u${i + 1}`, text: 'He was ordered to answer.' }));
  const clips = many.map((_, i) => ({ k: `k${i}`, clip: { key: `c${i}`, videoId: `v${i}`, title: 'Court', channel: 'W' }, heard: heard(3) }));
  const r = checkSound(many, clips, { sound: clips.slice(0, 20).map((c, i) => ({ after: `u${i * 2 + 1}`, clip: c.k, from: 1, to: 1 })) }, 849);
  assert.equal(r.sound.length, 20, `${Math.round(r.seconds)} s on 849 s of narration`); assert.ok(SOUND.maxTotal === undefined);
  const prev = [{ after: 'u3', key: 'a', in: 0, out: 6, seconds: 6, lead: 'Listen.', react: 'Hm.' }];
  const now = [{ after: 'u3', at: 2, key: 'b', in: 0, out: 6, seconds: 6, lead: 'New words.', react: '' }, { after: 'u9', at: 8, key: 'c', in: 0, out: 6, seconds: 6, lead: 'More words.', react: 'x' }];
  const kept = keepRecorded(many, prev, now);
  assert.deepEqual(kept.map((s) => [s.key, s.lead, s.react]), [['a', 'Listen.', 'Hm.'], ['c', '', '']]);
  // a moment without lead or react leaves the section text as it was
  const said = (sound) => sequence(parsed, sound).filter((x) => x.t === 'say').map((x) => x.text);
  assert.deepEqual(said([{ after: 'u1', seconds: 6, lead: '', react: '' }]), said([]));

  const { fs, path, root } = await tmpDir(); const old = CFG.root; CFG.root = root; process.env.SOUND_KEEP_VOICE = '1';
  try {
    const job = new Job('t2', { script: 'x' }); job.sub('audio'); fs.writeFileSync(path.join(root, 's.mp4'), '');
    fs.writeFileSync(job.file('choose.prev'), JSON.stringify({ sound: [{ ...prev[0], after: 'u1', file: path.join(root, 's.mp4'), words: [], label: '', text: 'Old words.' }] }));
    for (const key of ['good', 'host']) fs.writeFileSync(path.join(job.sub('speech'), `${key}.m4a.json`), JSON.stringify(heard(3)));
    fs.writeFileSync(job.file('pick'), JSON.stringify({ sound: [{ after: 'u3', key: 'good', from: 1, to: 1, lead: 'Here he is.' }, { after: 'u6', key: 'host', from: 1, to: 1 }] }));
    const c = (key, channel) => ({ key, videoId: key, title: 'T', channel, needType: 'words', note: '' });
    const script = { title: 'T', sections: [{ n: 1, title: 'A', items: many.map((u) => ({ t: 'say', ...u })) }] };
    const looks = { good: { quality: 8, shows: 'man' }, host: { quality: 8, shows: 'man' } };
    const out = await faked(() => ({ moments: [] }), () => chooseSound(job, script, { story: { people: [] } }, { n1: [c('good', 'WGN'), c('host', 'Unique Mecca Audio')] }, looks));
    assert.deepEqual(out.sound.map((s) => [s.key, s.lead]), [['a', 'Listen.'], ['good', '']]);
  } finally { CFG.root = old; delete process.env.SOUND_KEEP_VOICE; fs.rmSync(root, { recursive: true, force: true }); }
});

test('no new search on a nearly full disk', async () => {
  const { checkDisk } = await import('../src/steps/footage.mjs'); const free = (gb) => () => ({ bavail: gb * 1e6, bsize: 1000 });
  assert.throws(() => checkDisk('/', free(14)), /disk space/); checkDisk('/', free(16));
  process.env.FOOTAGE_MIN_FREE_GB = '5'; try { checkDisk('/', free(6)); assert.throws(() => checkDisk('/', free(4)), /disk space/); } finally { delete process.env.FOOTAGE_MIN_FREE_GB; }
});

test('captions go above a station banner that stays in the picture', () => {
  const v = made(); const slots = makeSlots(v.timeline).map((s) => ({ ...s, shot: { file: 'm.mp4', a: 0, crop: null }, in: 0.2 }));
  const top = (crop, fix) => buildEdit(parsed, v, { sound, looks: { c1: { crop } } }, { slots, overlays: [], chapters: {} }, fix).text.find((t) => t.kind === 'caption').top || false;
  assert.equal(top({ top: 0, bottom: 0.2, left: 0, right: 0 }), true);
  assert.equal(top({ top: 0, bottom: 0.1, left: 0, right: 0 }), false, 'a small banner is cut off');
  assert.equal(top(null), false);
  assert.equal(top({ top: 0, bottom: 0.2, left: 0, right: 0 }, { captions: { 1: 'bottom' } }), false);
});
