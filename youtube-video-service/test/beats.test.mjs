// Word-synced pictures from a footage pack: the times of the beats and which picture may be used again.
import test from 'node:test';
import assert from 'node:assert/strict';
import { BEAT, slotTimes, fill, mend, placeOf, lively, liveStarts, narrationRuns, pickSound, subjects, mentioned, menuFor } from '../src/steps/beats.mjs';
import { canonical, namedIn } from '../src/names.mjs';
import { cutIn } from '../src/steps/edit.mjs';

// one word every 0.5 s
const run = (n, from = 0) => ({ from, to: from + n * 0.5, section: 1, words: Array.from({ length: n }, (_, i) => ({ w: 'w' + i, s: from + i * 0.5, e: from + i * 0.5 + 0.4, unit: 'u1', jewel: false })) });
const asset = (id, extra = {}) => ({ id, kind: 'clip', seconds: 3, people: [], tags: [], quality: 3, ...extra });

test('a picture starts just before its word, and the beats cover the whole stretch', () => {
  const s = slotTimes(run(9), [{ w: 0, a: 'x' }, { w: 3, a: 'y' }, { w: 6, a: 'z' }]);
  assert.deepEqual(s.map((x) => x.start), [0, +(1.5 - BEAT.lead).toFixed(3), +(3 - BEAT.lead).toFixed(3)]);
  assert.equal(s[s.length - 1].end, 4.5);
  for (let i = 1; i < s.length; i++) assert.equal(s[i].start, s[i - 1].end);
});

test('beats closer than the minimum are joined, long ones are cut again', () => {
  const close = slotTimes(run(6), [{ w: 0, a: 'x' }, { w: 1, a: 'y', tag: 'LIL DURK' }, { w: 3, a: 'z' }]);
  assert.equal(close.length, 2);
  assert.equal(close[0].tag, 'LIL DURK');
  const long = slotTimes(run(16), [{ w: 0, a: 'x', b: ['y', 'z', 'q'] }]);
  assert.ok(long.length >= 4);
  for (const x of long) { assert.ok(x.end - x.start <= BEAT.max + 0.001, `${x.end - x.start}`); assert.ok(x.end - x.start >= BEAT.min - 0.001); }
  assert.notEqual(long[0].want[0], long[1].want[0]);
});

test('a picture is not shown again at once, and one named person never stands in for another', () => {
  const durk = { name: 'Lil Durk' }, diddy = { name: 'Diddy' };
  const assets = [asset('d1', { people: [durk] }), asset('d2', { people: [durk] }), asset('p1', { people: [diddy] }), asset('s1', { tags: ['police'] })];
  const slots = [0, 2, 4].map((t) => ({ start: t, end: t + 2, text: 'x', want: ['d1'] }));
  fill(slots, assets);
  assert.notEqual(slots[0].asset.id, slots[1].asset.id);
  for (const s of slots) assert.equal(s.asset.people[0]?.name, 'Lil Durk');
});

test('the words of one stretch run from the last spoken clip to the next one', () => {
  const say = (id, start, n, section = 1) => ({ t: 'say', id, section, start, end: start + n * 0.5, words: Array.from({ length: n }, (_, i) => ({ w: 'a', s: start + i * 0.5, e: start + i * 0.5 + 0.4 })) });
  const runs = narrationRuns({ total: 20, items: [say('u1', 1, 4), { t: 'clip', n: 1, start: 4, end: 10 }, say('u2', 10.5, 4), say('u3', 14, 4, 2)] });
  assert.deepEqual(runs.map((r) => [r.from, r.to]), [[0, 4], [10, 14], [14, 20]]);
});

test('a section about a person gets that person\'s spoken clip after its first line', () => {
  const parsed = { sections: [{ n: 3, title: 'LIL DURK', items: [{ t: 'say', id: 'a', text: 'Lil Durk is in a cell.' }, { t: 'say', id: 'b', text: 'He waits.' }] }] };
  const picked = pickSound(parsed, [asset('sb1', { kind: 'soundbite', people: [{ name: 'Lil Durk' }] })]);
  assert.deepEqual(picked.map((p) => [p.id, p.after]), [['sb1', 'a']]);
});

test("somebody's footage is only used where the script talks about them", () => {
  const who = subjects([asset('p-diddy-001', { people: [{ name: 'Sean Combs (Diddy)' }] }), asset('p-diddy-002'), asset('p-harlem-001')]);
  assert.deepEqual(who.get('p-diddy-002'), ['Sean Combs (Diddy)']);
  assert.deepEqual(who.get('p-harlem-001'), []);
  assert.equal(mentioned(who.get('p-diddy-002'), 'Whatever you think about Diddy, there is a lesson.'), true);
  assert.equal(mentioned(who.get('p-diddy-002'), 'Put your pride down.'), false);
});

test('a clip that hardly moves waits for one that does, and a clip starts at its liveliest moment', () => {
  const still = asset('a', { motion: [0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1], tags: ['street'] });
  const moving = asset('b', { motion: [1, 1, 1, 1, 1, 1, 9, 9, 9, 9, 1, 1], tags: ['street'] });
  assert.equal(lively(still), false);
  assert.equal(liveStarts(moving, 1)[0], 1.5);
  const slots = [{ start: 0, end: 1, text: 'x', want: ['a', 'b'] }];
  fill(slots, [still, moving]);
  assert.equal(slots[0].asset.id, 'b');
  assert.equal(slots[0].in, 1.5);
});

test('a spoken clip is broken up by other pictures and its own picture stays in step with its sound', () => {
  const clip = { start: 10, end: 22, file: 'bite.mp4', in: 1, sound: true, clip: 1 };
  const shots = cutIn(clip, [], [{ file: 'a.mp4', in: 0 }, { file: 'b.mp4', in: 0 }]);
  assert.equal(shots[0].start, 10);
  assert.equal(shots.at(-1).end, 22);
  for (const [i, s] of shots.entries()) { if (i) assert.equal(s.start, shots[i - 1].end); assert.ok(s.end - s.start <= 3.2); if (s.sound) assert.equal(s.in, +(1 + s.start - 10).toFixed(3)); }
  assert.deepEqual(shots.filter((s) => !s.sound).map((s) => s.file).slice(0, 2), ['a.mp4', 'b.mp4']);
  assert.deepEqual(cutIn(clip, [], undefined), [clip]);
});

test('a wished face that is not allowed here is replaced by a picture without that person', () => {
  const durk = { name: 'Lil Durk' };
  const assets = [asset('d1', { people: [durk], tags: ['studio'] }), asset('s1', { tags: ['studio'] }), asset('s2', { tags: ['beach'] })];
  const slots = [{ start: 0, end: 1, text: 'welcome back', want: ['d1'] }];
  fill(slots, assets, (a) => !a.people.length);
  assert.equal(slots[0].asset.id, 's1');
});

test('footage named only by its source title still counts as that person for where it may be used', () => {
  const who = subjects([asset('p-durk-1', { about: ['Lil Durk'] }), asset('p-durk-2'), asset('p-durk-3', { about: ['Lil Durk'] })]);
  assert.deepEqual(who.get('p-durk-1'), ['Lil Durk']);
  assert.deepEqual(who.get('p-durk-2'), ['Lil Durk']);
});

test('a large library is listed in part: each person keeps pieces, the scenery follows the words', () => {
  const durk = { name: 'Lil Durk' };
  const list = [...Array.from({ length: 30 }, (_, i) => asset('p' + i, { people: [durk] })), ...Array.from({ length: 40 }, (_, i) => asset('s' + i, { tags: ['street'] })), ...Array.from({ length: 40 }, (_, i) => asset('k' + i, { tags: ['prison'] }))];
  const who = subjects(list.map((a) => ({ ...a })));
  assert.equal(menuFor(list, who, 'anything', 500).length, list.length);
  const menu = menuFor(list, who, 'years in prison', 60);
  assert.equal(menu.length, 60);
  assert.equal(menu.filter((a) => a.people.length).length, 30);
  assert.ok(menu.filter((a) => a.tags[0] === 'prison').length >= menu.filter((a) => a.tags[0] === 'street').length);
});

test('a person is found under the name the script uses, and a common word is not a name', () => {
  assert.ok(mentioned(['Tupac'], 'the Tupac interview'));
  assert.ok(mentioned(['Diddy'], 'what Sean Combs lost'));
  assert.ok(mentioned(['Sauce Walka'], 'SAUCE WALKER'));
  assert.ok(!mentioned(['Lil Baby'], 'her baby was born'));
  assert.ok(!mentioned(['Fredo Bang'], 'one loud bang'));
  assert.equal(canonical('Dr. Guy Fisher'), 'Guy Fisher');
  assert.equal(canonical('Sean Combs (Diddy)'), 'Diddy');
  assert.deepEqual(namedIn('Nicky Barnes and Frank Lucas: phone call'), ['Nicky Barnes']);
});

test('the picture asked for comes first, also when it is calm or was shown before', () => {
  const calm = asset('cell', { tags: ['cell'], motion: [0.1, 0.1, 0.1, 0.1] });
  const other = asset('van', { tags: ['prison', 'cell'], desc: 'Correction van at a prison' });
  const slots = [[0, 'cell'], [15, 'van'], [30, 'cell']].map(([t, id]) => ({ start: t, end: t + 2, text: 'cell', want: [id] }));
  const stats = fill(slots, [calm, other]);
  assert.deepEqual(slots.map((s) => s.asset.id), ['cell', 'van', 'cell']);
  assert.equal(stats.asWished, 3);
});

test('a stand-in for a cell picture is also inside a cell', () => {
  const cell = (id) => asset(id, { tags: ['prison', 'cell'], desc: 'Bunk in a cell' });
  const outside = asset('wall', { tags: ['prison', 'police'], desc: 'Prison fence and guard tower', quality: 5 });
  assert.equal(placeOf(outside), 'outside');
  assert.equal(placeOf(cell('a')), 'cell');
  assert.equal(placeOf(asset('p', { tags: ['phone-scrolling'], desc: 'A hand holds a cell phone' })), '');
  const slots = [0, 2, 4].map((t) => ({ start: t, end: t + 2, text: 'cell', want: ['c1'] }));
  fill(slots, [cell('c1'), cell('c2'), outside]);
  for (const s of slots) assert.equal(placeOf(s.asset), 'cell');
});

test('the picture check only changes a picture to one that may be shown there', () => {
  const assets = [asset('a'), asset('b'), asset('c'), asset('d')];
  const slots = [{ start: 0, end: 1, asset: assets[0] }, { start: 1, end: 2, asset: assets[1] }];
  assert.equal(mend(slots, [{ n: 1, ids: ['b', 'nope', 'c'] }, { n: 9, ids: ['d'] }, { n: 2, ids: ['d'] }], assets, (a) => a.id !== 'd'), 1);
  assert.deepEqual(slots.map((s) => s.asset.id), ['c', 'b']);
});

test('the eye leaves out talkers, blur and every shot of a subtitled video, but not the named person speaking', async () => {
  const { judged } = await import('../src/steps/eye.mjs');
  const a = asset('a', { source_url: 'v1' }), b = asset('b', { people: [{ name: 'Guy Fisher' }] }), c = asset('c', { source_url: 'v2' }), d = asset('d', { source_url: 'v2' });
  const out = judged([a, b, c], { bad: [{ n: '1', why: 'talker' }, { n: 2, why: 'talker' }, { n: '3', why: 'subtitles' }, { n: 9, why: 'blurry' }, { n: 1, why: 'ugly' }] }, [a, b, c, d]);
  assert.deepEqual(out, { a: 'talker', b: '', c: 'subtitles', d: 'subtitles' });
});
