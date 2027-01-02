// The footage library: single shots out of longer clips, and the same shot recognised twice.
import test from 'node:test';
import assert from 'node:assert/strict';
import { shotsOf, distance, samePicture } from '../src/motion.mjs';

test('a clip is split at its cuts, short and unusable shots are left out', () => {
  const shots = shotsOf(10, [3, 4], [{ a: 0, b: 3, usable: true }, { a: 4, b: 10, usable: false }]);
  assert.deepEqual(shots.map((s) => [s.a, s.b]), [[0.08, 2.92]]);
  assert.equal(shotsOf(10, [1, 2], []).length, 1);
});

test('two pieces are the same shot only when both looked-at pictures match', () => {
  const a = '0000000000000000', near = '000000000000000f', far = 'ffffffffffffffff';
  assert.equal(distance(a, near), 4);
  assert.ok(samePicture([a, a], [near, a], false));
  assert.ok(!samePicture([a, a], [a, far], false));
  assert.ok(!samePicture([], [a, a], true));
});
