// Free search (Dec 12): result shape, upload windows, live streams. Run inside the container: cd /lab && node --test test/
import test from 'node:test';
import assert from 'node:assert/strict';
import { _search, YT_WINDOWS, ageDays, secs, views } from '../src/v3/lib.mjs';

const { fmtLen, ytEntry } = _search;

test('length text round-trips through secs()', () => {
  for (const s of [45, 97, 600, 3599, 3600, 6586, 32934]) assert.equal(secs(fmtLen(s)), s);
  assert.equal(fmtLen(null), '');
});

test('a result has the TranscriptAPI shape the engine reads', () => {
  const r = ytEntry({ id: 'abc12345678', title: 'T', channel: 'KHOU 11', channel_id: 'UC1', channel_is_verified: true, duration: 495, view_count: 45263, live_status: 'not_live' }, null);
  assert.deepEqual([r.videoId, r.channelTitle, r.channelId, r.channelVerified, r.lengthText, r.viewCountText, r.live], ['abc12345678', 'KHOU 11', 'UC1', true, '8:15', '45263', false]);
  assert.equal(views(r.viewCountText), 45263);
  assert.equal(r.ageBound, null);
});

test('an upload window stands in for the date', () => {
  const w = ytEntry({ id: 'x', title: 'T', duration: 100 }, 'week');
  assert.equal(w.ageBound, 7);
  assert.equal(w.publishedTimeText, 'this week');
  assert.ok(YT_WINDOWS.week[1] < YT_WINDOWS.month[1]);
  assert.equal(ageDays('3 days ago'), 3);
});

test('live streams that are still running are flagged so they can be dropped', () => {
  assert.equal(ytEntry({ id: 'x', title: 'T', live_status: 'is_live' }, null).live, true);
  assert.equal(ytEntry({ id: 'x', title: 'T', live_status: 'is_upcoming' }, null).live, true);
  assert.equal(ytEntry({ id: 'x', title: 'T', live_status: 'was_live', duration: 6586 }, null).live, false);
});
