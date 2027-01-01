import { archiveKey } from '../storage/archive.service';
import { CachedSource, KEEP_NEWEST, videosToEvict } from './source-cache';

const video = (n: number, archived = true, gb = 1): CachedSource => ({ youtubeId: `v${n}`, sizeBytes: gb * 1e9, archivedAt: archived ? new Date() : null });
const list = (n: number, archived = true) => Array.from({ length: n }, (_, i) => video(i, archived)); // oldest first

describe('source videos leaving the server', () => {
  const base = { capBytes: 10e9, busy: new Set<string>(), storageOn: true };

  it('keeps everything under the cap', () => expect(videosToEvict(list(10), base)).toEqual([]));

  it('over the cap: the longest unused leave, down to 85%', () => expect(videosToEvict(list(12), base)).toEqual(['v0', 'v1', 'v2', 'v3']));

  it('never removes a video a waiting reel needs', () => expect(videosToEvict(list(12), { ...base, busy: new Set(['v0', 'v2']) })).toEqual(['v1', 'v3', 'v4', 'v5']));

  it('a video without a stored copy stays', () => {
    const l = list(12);
    l[0].archivedAt = null;
    expect(videosToEvict(l, base)).toEqual(['v1', 'v2', 'v3', 'v4']);
    expect(videosToEvict(list(12, false), base)).toEqual([]);
  });

  it('50% over the cap is not an emergency: nothing leaves without a copy (Dec 31 2026: 19 videos did)', () => expect(videosToEvict(list(16, false), base)).toEqual([]));

  it('storage down and the cache at twice the cap: the disk comes first', () => expect(videosToEvict(list(21, false), base).length).toBeGreaterThan(0));

  it('without shared storage it works as before', () => expect(videosToEvict(list(12, false), { ...base, storageOn: false })).toEqual(['v0', 'v1', 'v2', 'v3']));

  it('the newest always stay, even when a few big videos fill the cap', () => expect(videosToEvict(Array.from({ length: KEEP_NEWEST }, (_, i) => video(i, true, 4)), base)).toEqual([]));

  it('one shared name per video', () => expect(archiveKey('abcdefghijk')).toBe('sources/youtube/v_abcdefghijk/hd.mp4'));
});
