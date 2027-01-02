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

// ---- Dec 18: the joined video of a words / news ask ----
import { mergeList, partFilter } from '../src/v3/merge.mjs';
test('merge: page order, no sensitive clips, no repeats, caps', () => {
  const c = (id, seconds, o = {}) => ({ id, file: `clips/${id}.mp4`, seconds, ...o });
  const result = { sections: [{ clips: [c('a', 30), c('b', 20, { sensitive: true }), c('c', 40)] }, { clips: [c('a', 30), c('d', 50)] }] };
  const r = mergeList(result, { maxClips: 10, maxSeconds: 1000 }, new Set(['b']));
  assert.deepEqual(r.clips.map((x) => x.id), ['a', 'c', 'd']);
  assert.equal(r.seconds, 120);
  // a clip tagged sensitive only by its title is kept when its pictures are fine
  assert.deepEqual(mergeList(result, { maxClips: 10, maxSeconds: 1000 }).clips.map((x) => x.id), ['a', 'b', 'c', 'd']);
  assert.deepEqual(mergeList(result, { maxClips: 2, maxSeconds: 1000 }, new Set(['b'])).clips.map((x) => x.id), ['a', 'c']);
  assert.deepEqual(mergeList(result, { maxClips: 10, maxSeconds: 80 }, new Set(['b'])).clips.map((x) => x.id), ['a', 'c']);
  assert.deepEqual(mergeList(null).clips, []);
});
test('merge: every part is 1280x720 30 fps, source line only when there is a channel', () => {
  assert.match(partFilter(null), /^scale=1280:720.*fps=30$/);
  assert.match(partFilter('/x/p1.txt'), /drawtext=.*textfile=\/x\/p1\.txt/);
});

test('a talking clip in a reaction box or with a poor picture is kept as "check this", not thrown out', () => {
  const clip = { lane: 'first_hand' };
  const own = { fits_request: 8, who_is_talking: 'main', person_on_screen: 'yes', standalone: 8, picture: 3, problems: ['reaction_overlay', 'black_or_still', 'low_resolution'] };
  assert.equal(verdict(clip, own, 'words').final, 'MAYBE');
  assert.equal(verdict(clip, { ...own, picture: 1 }, 'words').final, 'REJECT');
  assert.equal(verdict(clip, { ...own, who_is_talking: 'commentator' }, 'words').final, 'REJECT');
  assert.equal(verdict(clip, own, 'broll').final, 'REJECT');
});

test('only the face of a main person proves who is in a background shot', () => {
  const j = { fits_request: 8, who_is_talking: 'nobody', person_on_screen: 'yes', identity_basis: 'title', standalone: 6, picture: 7, problems: [] };
  assert.equal(verdict({ face: { lil_durk: 0.8 } }, j, 'broll', false, 'any', ['OTF Jam']).identity, 'title');
  assert.equal(verdict({ face: { otf_jam: 0.8 } }, j, 'broll', false, 'any', ['OTF Jam']).identity, 'face');
});
