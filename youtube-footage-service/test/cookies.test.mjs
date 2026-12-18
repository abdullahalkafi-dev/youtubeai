import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { decryptText, secretKey, withSharedCookies } from '../src/v3/cookies.mjs';

// the reel service's encryptText (youtube-reel-service/src/common/crypto.ts): base64(iv | tag | ciphertext), key = sha256(secret)
function encryptLikeReels(text, secret) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', crypto.createHash('sha256').update(secret).digest(), iv);
  const body = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64');
}

test('reads what the reel service encrypted', () => {
  const text = '# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t0\tSID\tabc\n';
  assert.equal(decryptText(encryptLikeReels(text, 'k'), 'k'), text);
  assert.throws(() => decryptText(encryptLikeReels(text, 'k'), 'other'));
});

test('uses the same key rule as the reel and podcast services', () => {
  assert.equal(secretKey({ REEL_SECRET_KEY: 'r', JWT_SECRET: 'j' }), 'r');
  assert.equal(secretKey({ JWT_SECRET: 'j' }), 'j::reel-secrets');
  assert.equal(secretKey({}), null);
});

test('without a key yt-dlp runs with no cookie arguments, and nothing is left behind', async () => {
  const saved = { r: process.env.REEL_SECRET_KEY, j: process.env.JWT_SECRET };
  delete process.env.REEL_SECRET_KEY; delete process.env.JWT_SECRET;
  try {
    assert.deepEqual(await withSharedCookies(async (args) => args), []);
  } finally {
    if (saved.r !== undefined) process.env.REEL_SECRET_KEY = saved.r;
    if (saved.j !== undefined) process.env.JWT_SECRET = saved.j;
  }
});

test('no yt-dlp call reads a cookie file of its own any more', () => {
  for (const f of ['src/v3/cut.mjs', 'src/v3/lib.mjs']) {
    const src = fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
    assert.doesNotMatch(src, /CFG\.cookies/);
  }
});
