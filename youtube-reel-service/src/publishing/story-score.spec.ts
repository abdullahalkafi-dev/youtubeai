import { CriticReview, passesStoryGate } from '../prompts/critic.prompt';
import { firstSentence } from '../prompts/facts.prompt';
import { appeal, chooseReels, gateReason, PlanReel } from './auto-plan';
import { opsIssues } from '../pipeline/ops-report';
import { appealInputs } from './auto-publish.service';
import { DEFAULT_STORY_MODEL, fitStoryModel, heldOutRho, isOwnStory, isStrongMoment, MIN_FIT_REELS, rankMatch, scoreHealth, StoryFacts, StoryRow, storyRows, storyScore } from './story-score';

const facts = (over: Partial<StoryFacts> = {}): StoryFacts => ({ kind: 'talk', opening: 'background', place: false, danger: false, body: false, number: false, loss: false, celebrity: false, legal: false, advice: false, resolved: false, ...over });
const toilet = facts({ kind: 'own_event', opening: 'event', place: true, body: true, resolved: true });
const lecture = facts({ opening: 'statement', advice: true });
const review = (over: Partial<CriticReview> = {}): CriticReview => ({ ref: 'R1', hook: 4, clarity: 6, flow: 6, payoff: 4, ending: 6, retention: 4, safety: 9, verdict: 'drop', issues: [], revision: null, ...over });

describe('story score', () => {
  it('a true prison story beats a lecture by a wide margin', () => {
    expect(storyScore(toilet)).toBeGreaterThan(75);
    expect(storyScore(lecture)).toBeLessThan(40);
    expect(storyScore(facts())).toBe(50);
  });

  it('the first line of a raw moment is not judged: the reel will choose its own', () => {
    expect(storyScore(facts({ opening: 'statement' }), DEFAULT_STORY_MODEL, { cut: false })).toBe(50);
  });

  it('a story that turns into advice or court talk is not an own story', () => {
    expect(isOwnStory(toilet)).toBe(true);
    expect(isOwnStory({ ...toilet, advice: true })).toBe(false);
    expect(isOwnStory(undefined)).toBe(false);
    expect(isStrongMoment(toilet)).toBe(true);
    expect(isStrongMoment(facts({ celebrity: true, place: true }))).toBe(false); // talk about a famous name
  });
});

describe('the story gate replaces the critic taste score for his own stories', () => {
  it('a whole, safe story passes with a low hook score', () => expect(passesStoryGate(review())).toBe(true));
  it('broken or unsafe never passes', () => {
    for (const bad of [{ clarity: 4 }, { flow: 3 }, { ending: 2 }, { safety: 6 }]) expect(passesStoryGate(review(bad))).toBe(false);
  });
  it('posting: a story kept on the gate is not held back by its score or verdict, other reels are, and a real problem still stops it', () => {
    const g = { score: 45, verdict: 'drop', preflightErrors: [], hasActivePost: false, minScore: 60 };
    expect(gateReason({ ...g, story: true })).toBeNull();
    expect(gateReason(g)).toContain('drop');
    expect(gateReason({ ...g, story: true, preflightErrors: ['file missing'] })).toBe('file missing');
  });
});

describe('the posting plan follows the story score', () => {
  const reel = (id: string, over: Partial<PlanReel> = {}): PlanReel => ({ id, score: 90, entities: [], ...over });
  it('a strong story with a low critic score is posted before a lecture with a high one', () => {
    const picks = chooseReels({ need: 1, fresh: [reel('lecture', { story: 32, lift: 30, concrete: 1 }), reel('story', { score: 45, story: 78 })], stock: [], useStock: false, plannedEntities: [] });
    expect(picks.map((p) => p.id)).toEqual(['story']);
  });
  it('without a story score the old ranking is unchanged', () => expect(appeal(reel('x', { lift: 10, concrete: 1 }))).toBeCloseTo(9 + 10 + 8));
  it('only talk shares the one commentary place a day; the score is added only in story mode', () => {
    const r = { hookText: 'I was there.', facts: lecture, clips: [] };
    expect(appealInputs(r, undefined, new Map(), 0, new Map(), undefined, new Map(), true, DEFAULT_STORY_MODEL)).toMatchObject({ commentary: true, story: storyScore(lecture) });
    expect(appealInputs(r, undefined, new Map(), 0).story).toBeUndefined();
  });
});

describe('the points are learned, and a score that does not predict is never used', () => {
  // repeatable pseudo-random numbers
  const rnd = (() => { let a = 7; return () => ((a = (a * 16807) % 2147483647) / 2147483647); })();
  const rows = (n: number, effect: number): StoryRow[] =>
    Array.from({ length: n }, (_, i) => {
      const own = rnd() < 0.5;
      const lift = (own ? effect : 0) + (rnd() - 0.5) * 2;
      return { facts: facts({ kind: own ? 'own_event' : 'talk', body: rnd() < 0.3 }), recent: rnd() < 0.5, lift, hit: lift > 1.5, at: i };
    });

  it('finds a real pattern and tests it on newer reels', () => {
    const f = fitStoryModel(rows(200, 1.5));
    expect(f.used).toBe(true);
    expect(f.model.weights.own_event).toBeGreaterThan(0.2);
    expect(f.rho!).toBeGreaterThan(0.3);
  });
  it('a pattern that turned around is refused', () => {
    const flipped = [...rows(120, 1.5), ...rows(80, -1.5)].map((r, i) => ({ ...r, at: i }));
    expect(heldOutRho(flipped)!).toBeLessThan(0);
    expect(fitStoryModel(flipped).used).toBe(false);
  });
  it('too few reels: the audit points stay', () => expect(fitStoryModel(rows(MIN_FIT_REELS - 1, 1.5))).toMatchObject({ used: false, model: DEFAULT_STORY_MODEL }));
  it('the self-check reports a score that ranks backwards', () => {
    const back = Array.from({ length: 60 }, (_, i) => ({ score: i, lift: -i, at: i }));
    expect(scoreHealth(back)).toMatchObject({ rho: -1, ok: false });
    expect(scoreHealth(back.map((r) => ({ ...r, lift: r.score })))).toMatchObject({ rho: 1, ok: true });
  });
  it('views are compared within a platform, one row per reel', () => {
    const at = new Date('2026-12-05');
    const p = (reelId: string, platform: string, views: number) => ({ reelId, platform, views, at, facts: toilet, recent: true });
    const r = storyRows([p('a', 'youtube', 4000), p('a', 'facebook', 40000), p('b', 'youtube', 1000), p('b', 'facebook', 10000), p('c', 'youtube', 500), p('c', 'facebook', 5000)]);
    expect(r).toHaveLength(3);
    expect(r[0]).toMatchObject({ hit: true, lift: 2 });
    expect(r[1].lift).toBe(0);
  });
  it('rank match: ties, and nothing to say', () => {
    expect(rankMatch([[1, 1]])).toBeNull();
    expect(rankMatch(Array.from({ length: 20 }, (_, i) => [1, i] as [number, number]))).toBeNull();
  });
});

it('the first sentence of a passage', () => expect(firstSentence('They froze me. Then it got worse.')).toBe('They froze me.'));

it('the developer report says when the score stops matching views, and is silent while it works', () => {
  const day: any = { target: 1, made: 1, run: { fallbacks: [], backup: 'none' }, topics: [], campaigns: [], stuckSources: [], failedSources: [], downloads: { count: 0, lowRes: 0 }, session: {}, renders: { failed: 0, fullscreenFallbacks: [] }, stock: { todo: 9, queuedPosts: 0, daysLeft: 3 }, posting: { failed: [] }, wasted: { promptTokens: 0, sttMinutes: 0 } };
  const story = (rho: number) => ({ reels: 90, story: { n: 80, rho, ok: rho > 0 }, critic: { n: 80, rho: -0.1 }, heldOut: 0.2, refit: true });
  expect(opsIssues({ ...day, story: story(0.2) })).toEqual([]);
  expect(opsIssues({ ...day, story: story(-0.1) })[0]).toContain('no longer matches views');
});
