import { backlogOrder, RETENTION_COMPARE_MAX_SEC, RETENTION_FLOOR_PCT } from '../publishing/facebook-lane';
import { hotGroups, MOMENTS_PER_REEL, planHotDay } from './hot';
import { LaneVideo } from './lanes';
import { purgeOldReelVideos, RetentionDeps } from './reel-retention';
import { momentsPerReelFor } from './reel-length';

const now = new Date('2026-12-05T12:00:00Z');
const daysAgo = (d: number) => new Date(now.getTime() - d * 86_400_000);

describe('the Facebook/Instagram backlog does not bury a long reel for its "% watched"', () => {
  const row = (reelId: string, retention: number | null, durationSec: number, ageDays: number) => ({ reelId, retention, durationSec, publishedAt: daysAgo(ageDays) });

  it('% watched falls by itself with length, so a 150 s reel at 48% is not "weak" next to a 35 s reel at 48%', () => {
    const rows = [row('short-weak', 48, 35, 1), row('long-48', 48, 150, 2), row('short-strong', 75, 35, 3), row('no-numbers', null, 40, 4)];
    const out = backlogOrder(rows, new Set(), now, 30, 'retention').map((r) => r.reelId);
    // strong short first, then the ones without usable numbers (the long reel is one of them: newest first), the weak SHORT reel last
    expect(out).toEqual(['short-strong', 'long-48', 'no-numbers', 'short-weak']);
    expect(48).toBeLessThan(RETENTION_FLOOR_PCT);
  });

  it('a reel up to the comparison length is ranked as before, and the old rows (no length known) too', () => {
    const rows = [row('a', 40, RETENTION_COMPARE_MAX_SEC, 1), { reelId: 'b', retention: 40, publishedAt: daysAgo(2) }, row('c', 80, 60, 3)];
    expect(backlogOrder(rows, new Set(), now, 30, 'retention').map((r) => r.reelId)).toEqual(['c', 'a', 'b']);
  });

  it('newest-first mode ignores all of this', () => {
    const rows = [row('old', 90, 40, 5), row('new', 10, 170, 1)];
    expect(backlogOrder(rows, new Set(), now, 30, 'newest').map((r) => r.reelId)).toEqual(['new', 'old']);
  });
});

describe('a long reel needs more of a video, so a video gives fewer reels a day', () => {
  const v = (id: string, over: Partial<LaneVideo> = {}): LaneVideo => ({
    youtubeId: id, videoId: `db-${id}`, title: `Video ${id}`, publishedAt: daysAgo(2), views: 50_000, durationSec: 7200, analyzed: true, strongMoments: 10, usedMoments: 0, entity: 'person', demand: 0.3, trend: 0, ...over,
  } as LaneVideo);

  it('ten strong stories feed 3 reels either way, but six stories feed 3 short reels and only 2 long ones', () => {
    expect(momentsPerReelFor(175)).toBeGreaterThan(MOMENTS_PER_REEL);
    const rich = [v('a', { strongMoments: 10 }), v('b', { strongMoments: 10 })];
    expect(hotGroups(rich, now, 0.4, MOMENTS_PER_REEL)[0].capacity).toBe(3);
    const thin = [v('c', { strongMoments: 3, views: 40_000 }), v('d', { strongMoments: 3, views: 40_000 })];
    expect(hotGroups(thin, now, 0.4, MOMENTS_PER_REEL)[0].capacity).toBe(3);
    expect(hotGroups(thin, now, 0.4, momentsPerReelFor(175))[0].capacity).toBe(2);
  });

  it('planHotDay passes it through (and still always gives the day something when the footage is there)', () => {
    const vids = [v('a', { strongMoments: 8 }), v('b', { strongMoments: 8, entity: 'other' })];
    const long = planHotDay(vids, now, { target: 3, newsReels: 0, momentsPerReel: momentsPerReelFor(175) });
    expect(long.groups.reduce((n, g) => n + g.reels, 0)).toBeGreaterThan(0);
  });
});

describe('old reel videos are deleted after 90 days, nothing else', () => {
  function deps(old: Array<{ id: string; videoKey: string }>, active: string[] = [], failRemove = false) {
    const removed: string[] = [];
    const purged: string[] = [];
    let cutoff: Date | null = null;
    const d: RetentionDeps = {
      findOld: async (c) => {
        cutoff = c;
        return old;
      },
      hasActivePost: async (id) => active.includes(id),
      removeVideo: async (key) => {
        if (failRemove) throw new Error('storage down');
        removed.push(key);
      },
      markPurged: async (id) => {
        purged.push(id);
      },
    };
    return { d, removed, purged, cutoff: () => cutoff };
  }

  it('looks 90 days back, deletes the file, then clears the key', async () => {
    const t = deps([{ id: 'r1', videoKey: 'c/k/r1/reel.mp4' }, { id: 'r2', videoKey: 'c/k/r2/reel.mp4' }]);
    expect(await purgeOldReelVideos(t.d, now, 90)).toBe(2);
    expect(t.removed).toEqual(['c/k/r1/reel.mp4', 'c/k/r2/reel.mp4']);
    expect(t.purged).toEqual(['r1', 'r2']);
    expect(Math.round((now.getTime() - t.cutoff()!.getTime()) / 86_400_000)).toBe(90);
  });

  it('keeps the file of a reel with a post still waiting or uploading', async () => {
    const t = deps([{ id: 'r1', videoKey: 'a' }, { id: 'r2', videoKey: 'b' }], ['r1']);
    expect(await purgeOldReelVideos(t.d, now, 90)).toBe(1);
    expect(t.removed).toEqual(['b']);
  });

  it('a failed delete leaves the key in place, so the next pass tries again', async () => {
    const t = deps([{ id: 'r1', videoKey: 'a' }], [], true);
    await expect(purgeOldReelVideos(t.d, now, 90)).rejects.toThrow('storage down');
    expect(t.purged).toEqual([]);
  });

  it('0 days switches it off', async () => {
    const t = deps([{ id: 'r1', videoKey: 'a' }]);
    expect(await purgeOldReelVideos(t.d, now, 0)).toBe(0);
    expect(t.removed).toEqual([]);
  });
});
