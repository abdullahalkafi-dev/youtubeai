import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { mentions, toFetch, COVER } from '../src/steps/cover.mjs';
import { mentioned, loadPack } from '../src/steps/beats.mjs';
import { learn, canonical, calledBy } from '../src/names.mjs';
import { decryptText } from '../src/youtube.mjs';
import { upgrade } from '../src/pack.mjs';
import { heldMatches } from '../src/held.mjs';

test('a name is counted once however many of its words match', () => {
  assert.equal(mentions(['lil durk', 'durk'], 'Lil Durk sat in court. Durk did not speak. Durkheim did.'), 2);
  assert.equal(mentions(['dua lipa'], 'Like Dua Lipa says, one kiss.'), 1);
  assert.equal(mentions(['dua lipa'], 'Nobody here.'), 0);
});

test('only thin or old names are searched, the most said first', () => {
  const now = new Date('2027-01-10');
  const p = (name, n, inTitle = false) => ({ name, mentions: n, inTitle });
  const counts = new Map([['Held Enough', 40], ['Passing Held', COVER.passing], ['Old Main', 40]]);
  const registry = { 'Tried Lately': { fetched: '2027-01-08' }, 'Old Main': { fetched: '2026-12-01' } };
  const got = toFetch([p('Held Enough', 9), p('Passing Held', 1), p('New Passing', 1), p('New Main', 6), p('Tried Lately', 2), p('Old Main', 5), p('In Title', 1, true)], counts, registry, now);
  assert.deepEqual(got.map((x) => [x.name, x.why]), [['In Title', 'thin'], ['New Main', 'thin'], ['Old Main', 'stale'], ['New Passing', 'thin']]);
});

test('a learned name is found in a script the way that script writes it', () => {
  learn([{ name: 'Beyoncé Knowles', words: ['beyoncé', 'queen bey'] }]);
  assert.equal(canonical('beyonce knowles'), 'Beyoncé Knowles');
  assert.ok(mentioned(['Beyoncé Knowles'], 'Even Queen Bey knows that.'));
  assert.ok(!mentioned(['Beyoncé Knowles'], 'The queen of the block.'));
  learn([{ name: 'Tupac Shakur', words: ['pac'] }]); // a known person learns another nickname
  assert.ok(calledBy('Tupac').includes('pac') && calledBy('Tupac').includes('2pac'));
});

test('a pack brings the names it learned', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pk-'));
  fs.writeFileSync(path.join(dir, 'x.mp4'), '');
  fs.writeFileSync(path.join(dir, 'catalog.json'), JSON.stringify([{ id: 'a-1', file: 'x.mp4', kind: 'clip', people: [{ name: 'Zed Quill', proof: 'featured' }] }]));
  fs.writeFileSync(path.join(dir, 'people.json'), JSON.stringify({ 'Zed Quill': { name: 'Zed Quill', words: ['the quill'] } }));
  assert.equal(loadPack(dir)[0].people[0].name, 'Zed Quill');
  assert.ok(mentioned(['Zed Quill'], 'They call him The Quill.'));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the same shot labelled again can only make a name certain', () => {
  const kept = { people: [{ name: 'Yella Beezy', proof: 'title-only' }] };
  assert.equal(upgrade(kept, [{ name: 'Yella Beezy', proof: 'title-only' }]), false);
  assert.equal(upgrade(kept, [{ name: 'Yella Beezy', proof: 'featured' }]), true);
  assert.deepEqual(kept.people, [{ name: 'Yella Beezy', proof: 'featured' }]);
  assert.equal(upgrade(kept, [{ name: 'Someone Else', proof: 'known-face' }]), false);
});

test('the shared login is opened in the reel service format', () => {
  const iv = crypto.randomBytes(12); const c = crypto.createCipheriv('aes-256-gcm', crypto.createHash('sha256').update('s3').digest(), iv);
  const enc = Buffer.concat([c.update('cookie text', 'utf8'), c.final()]);
  assert.equal(decryptText(Buffer.concat([iv, c.getAuthTag(), enc]).toString('base64'), 's3'), 'cookie text');
});

test('a stored video about the name is found, never the narrator\'s own', () => {
  const docs = [
    { _id: 'aaaaaaaaaaa', full: true, title: 'Lil Durk in court', channel: 'News' },
    { _id: 'bbbbbbbbbbb', full: true, title: 'Lil Durk talk', channel: 'Unique Mecca Audio' },
    { _id: 'ccccccccccc', hd: true, title: 'Trial day 3', channel: 'News', people: ['Lil Durk'], moments: [{ start: 42, who: 'Lil Durk at the table' }] },
    { _id: 'ddddddddddd', title: 'Lil Durk, no file', channel: 'News' },
  ];
  const got = heldMatches(docs, 'Lil Durk', ['lil durk', 'durk']);
  assert.deepEqual(got.map((v) => [v.id, v.stored, v.at]), [['ccccccccccc', 'hd.mp4', [42]], ['aaaaaaaaaaa', 'src.mp4', []]]);
});

test('a scene is fetched only when the library is short of it and it was not searched lately', async () => {
  const { sceneHeld, scenesToFetch } = await import('../src/steps/cover.mjs');
  const assets = [
    { kind: 'clip', desc: 'Man sits on a bunk in a small cell', tags: ['prison', 'cell'], people: [] },
    { kind: 'clip', desc: 'Two steel cell doors close', tags: ['cell-door'], people: [] },
    { kind: 'clip', desc: 'A hand holds a cell phone', tags: ['phone'], people: [] },
    { kind: 'clip', desc: 'Lil Durk in a cell', tags: ['cell'], people: [{ name: 'Lil Durk' }] },
  ];
  const cells = { name: 'Inside a cell', match: ['bunk', 'cell door', 'small cell'], need: 10 };
  assert.equal(sceneHeld(cells, assets), 2);
  assert.equal(sceneHeld({ match: ['bunk in the cell'] }, assets), 1); // the words, not the exact phrase
  assert.deepEqual(scenesToFetch([cells, { name: 'Steel doors', match: ['cell door'], need: 1 }], assets, {}).map((s) => [s.name, s.have]), [['Inside a cell', 2]]);
  assert.equal(scenesToFetch([cells], assets, { 'inside-a-cell': { fetched: new Date().toISOString().slice(0, 10) } }).length, 0);
});
