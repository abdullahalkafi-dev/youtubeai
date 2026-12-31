import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { healthOnly, range, verifyJwt, view } from '../src/server.mjs';

const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const token = (payload, secret = 's', alg = 'HS256') => { const h = `${enc({ alg })}.${enc(payload)}`; return `${h}.${crypto.createHmac('sha256', secret).update(h).digest('base64url')}`; };

test('login: only a correctly signed, unexpired token counts', () => {
  assert.equal(verifyJwt(token({ sub: 'a', exp: 20 }), 's', 10_000).sub, 'a');
  assert.equal(verifyJwt(token({ sub: 'a', exp: 5 }), 's', 10_000), null);
  assert.equal(verifyJwt(token({ sub: 'a' }, 'other'), 's'), null);
  assert.equal(verifyJwt(token({ sub: 'a' }, 's', 'none'), 's'), null);
  assert.equal(verifyJwt(token({ sub: 'a' }, ''), ''), null);
});
test('the page never sees why a job failed', () => {
  const v = view({ _id: 'x', status: 'failed', error: 'secret reason', title: 't' }, null, () => 'k');
  assert.equal(v.status, 'held'); assert.ok(!JSON.stringify(v).includes('secret'));
});
test('byte ranges for seeking in the video', () => {
  assert.deepEqual(range('bytes=0-9', 100), { start: 0, end: 9 });
  assert.deepEqual(range('bytes=-10', 100), { start: 90, end: 99 });
  assert.deepEqual(range('bytes=50-', 100), { start: 50, end: 99 });
  assert.equal(range('bytes=200-', 100), false);
  assert.equal(range(undefined, 100), null);
});

test('health only: just while the feature is off and has no login secret', () => {
  assert.equal(healthOnly({ enabled: false, jwtSecret: '' }), true);
  assert.equal(healthOnly({ enabled: false, jwtSecret: 'x' }), false);
  assert.equal(healthOnly({ enabled: true, jwtSecret: '' }), false); // switched on without the secret still refuses to start
});
