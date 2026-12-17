import * as fs from 'fs';
import * as path from 'path';
import { Types } from 'mongoose';
import { ComposerService } from './composer.service';
import { longCritic } from '../prompts/critic.prompt';
import { buildDirectorUser, longDirector } from '../prompts/director.prompt';
import { miningSystem } from '../prompts/mining.prompt';
import { aimRange } from './reel-length';

/** A ComposerService with only what restedMoments uses: the config and the campaigns collection. */
function composerWith(days: number, rows: Array<{ shownMomentIds?: string[] }>) {
  const find = jest.fn().mockReturnValue({ select: () => ({ lean: async () => rows }) });
  const svc = Object.create(ComposerService.prototype) as ComposerService;
  Object.assign(svc, { cfg: { REEL_FAIL_REST_DAYS: days }, campaigns: { find } });
  return { svc, find };
}
const channelId = new Types.ObjectId();

describe('footage that gave no reel rests for a few days (Dec 2026: the same videos failed 4 days in a row)', () => {
  it('a daily campaign skips every moment shown in a recent failed daily campaign', async () => {
    const { svc, find } = composerWith(3, [{ shownMomentIds: ['a', 'b'] }, { shownMomentIds: ['b', 'c'] }, {}]);
    const campaignId = new Types.ObjectId();
    const rested = await svc.restedMoments({ _id: campaignId, origin: 'daily', channelId });
    expect([...rested].sort()).toEqual(['a', 'b', 'c']);
    const q = find.mock.calls[0][0];
    expect(q).toMatchObject({ channelId, origin: 'daily', status: 'failed', _id: { $ne: campaignId } });
    const ageMs = Date.now() - q.createdAt.$gte.getTime();
    const window = 3 * 86_400_000 - 4 * 3_600_000; // ends a few hours early, so the next morning's run is free again
    expect(ageMs).toBeGreaterThan(window - 5000);
    expect(ageMs).toBeLessThan(window + 5000);
  });

  it('a manual campaign (the client chose the footage) is never limited, and nothing is read', async () => {
    const { svc, find } = composerWith(3, [{ shownMomentIds: ['a'] }]);
    expect((await svc.restedMoments({ origin: 'manual', channelId })).size).toBe(0);
    expect((await svc.restedMoments({ origin: 'video', channelId })).size).toBe(0);
    expect(find).not.toHaveBeenCalled();
  });

  it('REEL_FAIL_REST_DAYS=0 switches it off', async () => {
    const { svc, find } = composerWith(0, [{ shownMomentIds: ['a'] }]);
    expect((await svc.restedMoments({ origin: 'daily', channelId })).size).toBe(0);
    expect(find).not.toHaveBeenCalled();
  });

  it('campaigns that failed before this existed carry no list, so their footage is tried again under the new length rule', async () => {
    const { svc } = composerWith(3, [{}, { shownMomentIds: [] }]);
    expect((await svc.restedMoments({ origin: 'daily', channelId })).size).toBe(0);
  });

  it('the failed campaign records what it showed, and the failure line carries each idea\'s scores', () => {
    const src = fs.readFileSync(path.resolve(__dirname, 'composer.service.ts'), 'utf8');
    expect(src).toMatch(/\$set: \{ shownMomentIds: \[\.\.\.shown\] \}/);
    expect(src).toMatch(/c\.review \? this\.weakness\(c\) : 'not reviewed'/);
    expect(src).toMatch(/Critic dropped it \(\$\{this\.weakness\(c\)\}\)/);
  });
});

describe('the story decides the length (client, 2026-12-06)', () => {
  it('the default finished range is 35-59 s (decision 2026-12-17) and stays inside what Instagram takes', () => {
    const cfg = fs.readFileSync(path.resolve(__dirname, '..', 'config', 'config.ts'), 'utf8');
    expect(cfg).toMatch(/REEL_FINAL_MIN_SEC: int\(35\)/);
    expect(cfg).toMatch(/REEL_FINAL_MAX_SEC: int\(59\)/);
    expect(aimRange(35, 59)).toEqual({ min: 40, max: 45 });
  });

  it('the director is told not to stitch or stretch, and to aim for 45-60 s inside 40-90 s', () => {
    expect(aimRange(40, 90)).toEqual({ min: 45, max: 60 });
    const d = longDirector(40, 90);
    expect(d).toMatch(/40-90 seconds/);
    expect(d).toMatch(/AIM for 45-60 seconds/);
    expect(d).toMatch(/NEVER join separate passages/);
    expect(longDirector(60, 175)).toMatch(/STORY DECIDES/);
    const u = buildDirectorUser({ brief: 'b', targetReels: 1, minSec: 44, maxSec: 102, finalMinSec: 40, finalMaxSec: 90, allowCrossVideo: true, research: '', doNotRepeat: [], material: '', requestCount: 2 });
    expect(u).toMatch(/AIM for a finished reel of 45-60 s/);
    expect(u).toMatch(/90 s is a hard limit/);
    expect(u).not.toMatch(/sweet spot/);
    expect(longCritic(40, 90)).toMatch(/45-60 seconds is the target/);
    expect(miningSystem({ min: 40, max: 90 })).toMatch(/40-90 seconds, most around 45-60/);
  });

  it('the critic does not mark a complete shorter story down for its length', () => {
    expect(longCritic(60, 175)).toMatch(/near the short end of that range is NOT a fault/);
  });

  it('an old campaign (no finished range) keeps its sweet spot', () => {
    const u = buildDirectorUser({ brief: 'b', targetReels: 1, minSec: 30, maxSec: 60, allowCrossVideo: false, research: '', doNotRepeat: [], material: '', requestCount: 2 });
    expect(u).toMatch(/sweet spot/);
  });
});
