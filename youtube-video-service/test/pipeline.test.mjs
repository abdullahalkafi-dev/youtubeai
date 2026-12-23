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
