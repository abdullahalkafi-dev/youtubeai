import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { heldFiles, fromSearch, matches } from '../src/tools/catalog.mjs';

test('storage off: nothing is held, nothing is fetched, nothing throws', async () => {
  for (const k of ['R2_ENDPOINT', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET_MEDIA']) delete process.env[k];
  const { r2On, r2Size, r2Fetch } = await import('../src/r2.mjs');
  assert.equal(r2On(), false); assert.equal(await r2Size('a'), null); assert.equal(await r2Fetch('a', '/nowhere/x.mp4'), false);
});
test('a storage link is signed for one file and hides the secret', async () => {
  Object.assign(process.env, { R2_ENDPOINT: 'https://acc.r2.cloudflarestorage.com', R2_ACCESS_KEY_ID: 'KEYID', R2_SECRET_ACCESS_KEY: 'topsecret', R2_BUCKET_MEDIA: 'media' });
  const { r2Link, sourceKey } = await import('../src/r2.mjs');
  const u = new URL(r2Link(sourceKey('-abc_DEF123'), { now: new Date('2026-12-31T10:00:00Z') }));
  assert.equal(u.pathname, '/media/sources/youtube/v_-abc_DEF123/src.mp4'); assert.match(u.searchParams.get('X-Amz-Signature'), /^[0-9a-f]{64}$/); assert.ok(!u.href.includes('topsecret'));
});
test('catalog: listing, search results and find', () => {
  const held = heldFiles([{ Path: 'v_abcdefghijk/src.mp4', Size: 10 }, { Path: 'v_abcdefghijk/head.mp4', Size: 2 }, { Path: 'other.txt', Size: 1 }]);
  assert.deepEqual(held, { abcdefghijk: { full: true, hd: false, head: true, bytes: 12 } });
  const x = fromSearch('fj-1', { subject: 'Lil Durk', readList: [{ videoId: 'abcdefghijk', title: 'Courthouse news', channel: 'FOX' }] }, { clips: [{ id: 'c1', videoId: 'abcdefghijk', start: 3, end: 9.26, what: 'leaves the court', final: 'KEEP' }] });
  assert.equal(x.abcdefghijk.moments[0].end, 9.3);
  assert.ok(matches(x.abcdefghijk, ['durk', 'court'])); assert.ok(!matches(x.abcdefghijk, ['durk', 'concert']));
});
test('both services carry the same storage reader', { skip: !fs.existsSync('../youtube-footage-service') }, () => {
  const same = (f) => fs.readFileSync(f, 'utf8').replace(/\r/g, ''); assert.equal(same('src/r2.mjs'), same('../youtube-footage-service/src/v3/r2.mjs'));
});
