import test from 'node:test';
import assert from 'node:assert/strict';
import { buildEdit } from '../src/steps/edit.mjs';
import { catalog, checkPlace } from '../src/steps/place.mjs';
import { cropFor } from '../src/steps/clean.mjs';
import { audioArgs, shotFilter } from '../src/steps/render.mjs';
import { buildAss } from '../src/render/ass.mjs';

const parsed = { title: 't', sections: [{ n: 1, title: 'One', items: [{ t: 'say', id: 'u1', text: 'He was arrested in 2025.' }, { t: 'say', id: 'u2', text: 'The judge said no.' }] }, { n: 2, title: 'Two', items: [{ t: 'say', id: 'u3', text: 'The end of it.' }] }] };
const voice = { timeline: { total: 30, items: [{ t: 'section', n: 1, title: 'One', at: 0 }, { t: 'say', id: 'u1', start: 0, end: 9 }, { t: 'say', id: 'u2', start: 9.25, end: 18 }, { t: 'section', n: 2, title: 'Two', at: 18.9 }, { t: 'say', id: 'u3', start: 18.9, end: 30 }] } };
const plan = { units: ['u1', 'u2', 'u3'].map((id, i) => ({ id, need: 'n1', card: null, section: i < 2 ? 1 : 2 })), sections: [] };
const clip = (key, needType, seconds, extra = {}) => ({ key, need: 'n1', needType, seconds, file: key + '.mp4', channel: 'ABC', videoId: key, strong: true, text: 'THE JUDGE SAID NO TODAY', ...extra });
const pools = { n1: [clip('a', 'broll', 12), clip('b', 'news', 10), clip('c', 'broll', 12), clip('d', 'words', 90)] };

test('place check keeps speaking clips inside the share cap and drops invented numbers', () => {
  const cat = catalog(pools);
  const k = (key) => cat.find((x) => x.clip.key === key).k;
  const out = checkPlace(parsed, voice, cat, { units: [{ id: 'u1', clips: [k('a'), 'k99'] }], sound: [{ after: 'u1', clip: k('b') }, { after: 'u2', clip: k('a') }, { after: 'u3', clip: k('d') }], overlays: [{ unit: 'u1', kind: 'fact', title: 'Arrest', lines: ['2025'] }, { unit: 'u2', kind: 'fact', title: 'Bail', lines: ['$500,000'] }] });
  assert.deepEqual(out.assign.u1, ['a']);
  assert.deepEqual(out.sound.map((s) => s.key), ['b']);
  assert.equal(out.overlays.length, 1);
  assert.equal(out.share, 0.25);
});

test('a clip with sound stops the voice and moves everything after it', () => {
  const e = buildEdit(parsed, plan, voice, pools, { place: { sound: [{ after: 'u1', key: 'b' }], assign: { u2: ['c'] }, overlays: [] } });
  assert.equal(e.total, 40);
  assert.equal(e.sound[0].at, 9.2);
  assert.deepEqual(e.voiceAt.map((v) => v.at), [0, 19.25, 28.9]);
  assert.equal(e.sections[1].at, 28.9);
  for (let i = 1; i < e.shots.length; i++) assert.ok(Math.abs(e.shots[i].start - e.shots[i - 1].end) < 0.02, `hole before shot ${i}`);
  assert.equal(e.shots.filter((s) => s.sound).length, 1);
  assert.ok(e.shots.filter((s) => !s.sound).every((s) => s.clip.key !== 'b'));
  assert.ok(e.text.some((t) => t.kind === 'caption' && t.start >= 9.2 && t.end <= 19.3));
});

test('crop, audio mix, filters and overlay styles', () => {
  assert.deepEqual(cropFor({ bottom: 0.18 }), { top: 0, bottom: 0.18 });
  assert.deepEqual(cropFor({ top: 0.2, bottom: 0.2 }), { top: 0, bottom: 0.2 });
  assert.equal(cropFor({}), null);
  assert.match(shotFilter(4, { crop: { top: 0, bottom: 0.2 } }), /^crop=iw:trunc\(ih\*0\.800/);
  const a = audioArgs('v.wav', [{ file: 'c.mp4', at: 12, seconds: 10 }], 2, 30, 'm.mp3', 'o.wav').join(' ');
  assert.match(a, /adelay=10000\|10000/);
  assert.match(a, /between\(t,10\.00,20\.00\)/);
  const ass = buildAss([{ kind: 'tag', text: 'guilty', start: 0, end: 3 }, { kind: 'fact', text: 'Sentence', lines: ['20 years'], start: 0, end: 3 }, { kind: 'name', text: 'Judge', start: 0, end: 3 }]);
  for (const s of [',Tag,', ',Fact,', ',Name,', 'GUILTY']) assert.ok(ass.includes(s), s);
});

test('fact card lines wrap at word ends', async () => {
  const { wrapLine } = await import('../src/steps/place.mjs');
  assert.deepEqual(wrapLine('FBI: federal human-trafficking charges'), ['FBI: federal human-trafficking', 'charges']);
});
