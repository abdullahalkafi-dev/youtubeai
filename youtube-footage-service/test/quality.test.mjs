// Quality rules from the Dec 12 audit (doc 20). Run inside the container: cd /lab && node --test test/
import test from 'node:test';
import assert from 'node:assert/strict';
import { verdict, harmonize } from '../src/v3/judge.mjs';
import { isSensitive } from '../src/v3/sensitive.mjs';

const j = (o = {}) => ({ fits_request: 8, who_is_talking: 'nobody', person_on_screen: 'yes', identity_basis: 'title', standalone: 7, picture: 6, problems: [], reason: '', ...o });
const clip = (o = {}) => ({ id: 's01', videoId: 'v1', title: 'Diddy arrives', face: { diddy: 0 }, frozen: 0, ...o });

test('broll: a face match is a Best match', () => {
  const r = verdict(clip({ face: { diddy: 0.6 } }), j(), 'broll');
  assert.equal(r.final, 'KEEP'); assert.equal(r.identity, 'face');
});
test('broll: a name on screen is a Best match', () => {
  const r = verdict(clip(), j({ identity_basis: 'caption' }), 'broll');
  assert.equal(r.final, 'KEEP'); assert.equal(r.identity, 'caption');
});
test('broll: only the video title says it is him -> MAYBE, never a Best match', () => {
  const r = verdict(clip(), j(), 'broll');
  assert.equal(r.final, 'MAYBE'); assert.equal(r.identity, 'title');
  assert.ok(r.reasons.some((x) => /title/.test(x)));
});
test('broll: person not on screen is still rejected', () => {
  assert.equal(verdict(clip(), j({ person_on_screen: 'no' }), 'broll').final, 'REJECT');
});
test('news and visuals are not affected by the identity rule', () => {
  assert.equal(verdict(clip({ face: null }), j({ who_is_talking: 'reporter', standalone: 7 }), 'news').final, 'KEEP');
  assert.equal(verdict(clip({ face: null }), j({ person_on_screen: 'no' }), 'visuals').final, 'KEEP');
  assert.equal(verdict(clip({ face: null }), j({ who_is_talking: 'reporter' }), 'news').identity, null);
});
test('safe-only rejects violence_or_abuse; otherwise it is only a tag', () => {
  const v = j({ problems: ['violence_or_abuse'] });
  assert.equal(verdict(clip(), v, 'broll', true).final, 'REJECT');
  assert.notEqual(verdict(clip(), v, 'broll', false).final, 'REJECT');
});
test('harmonize: "person unsure" next to a clip that shows him becomes a MAYBE', () => {
  const unsure = clip({ id: 's02', face: { diddy: 0 } });
  const a = { ...clip({ id: 's01' }), judge: j(), ...verdict(clip({ id: 's01' }), j(), 'broll') };
  const b = { ...unsure, judge: j({ person_on_screen: 'unsure' }), ...verdict(unsure, j({ person_on_screen: 'unsure' }), 'broll') };
  assert.equal(b.final, 'REJECT');
  assert.equal(harmonize([a, b], 'broll'), 1);
  assert.equal(b.final, 'MAYBE'); assert.equal(b.identity, 'title');
});
test('harmonize: "no" stays rejected, other videos are untouched, other types are skipped', () => {
  const a = { ...clip({ id: 's01' }), judge: j(), ...verdict(clip({ id: 's01' }), j(), 'broll') };
  const no = clip({ id: 's02' });
  const b = { ...no, judge: j({ person_on_screen: 'no' }), ...verdict(no, j({ person_on_screen: 'no' }), 'broll') };
  const other = clip({ id: 's03', videoId: 'v2' });
  const c = { ...other, judge: j({ person_on_screen: 'unsure' }), ...verdict(other, j({ person_on_screen: 'unsure' }), 'broll') };
  assert.equal(harmonize([a, b, c], 'broll'), 0);
  assert.equal(harmonize([a, b, c], 'news'), 0);
});
test('sensitive: judge tag or a violent title', () => {
  assert.equal(isSensitive({ judge: { problems: ['violence_or_abuse'] }, title: 'x' }), true);
  assert.equal(isSensitive({ judge: { problems: [] }, title: 'Man shot dead outside club' }), true);
  assert.equal(isSensitive({ judge: { problems: ['big_logo'] }, title: 'Diddy greets fans' }), false);
});
