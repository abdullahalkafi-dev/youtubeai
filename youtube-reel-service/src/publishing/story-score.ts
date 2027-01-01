/**
 * The story score: what a reel is ABOUT, turned into points by this channel's own views.
 *
 * Jan 1 2027 audit (212 posted reels, three platforms): none of the scores the system gave had any relation to views. Critic overall -0.08,
 * hook -0.06, retention -0.09; the miner's standalone 0.01 and intensity 0.05 (rank correlation; 1 = perfect, 0 = nothing). Asking a
 * model "how good is this, 1-10" does not work here. Asking it for plain FACTS does ("did this happen to him?", "is there a place?",
 * "is it advice?"): points learned on older reels ranked newer reels they had not seen at +0.23 to +0.30 (chance: under 1 in 100).
 *
 * So: the facts come from the model (prompts/facts.prompt.ts), the points from real views (fitStoryModel, refit daily), and a model that
 * does not predict held-out reels is never used (MIN_RHO). The critic stays as a safety and "is it broken" check only.
 * Pure: no database, no model call.
 */
export const STORY_KINDS = ['own_event', 'own_life', 'other_event', 'talk'] as const;
export type StoryKind = (typeof STORY_KINDS)[number];
export const STORY_OPENINGS = ['event', 'person_moment', 'background', 'statement'] as const;
export type StoryOpening = (typeof STORY_OPENINGS)[number];

export interface StoryFacts {
  /** own_event: one thing that happened to him or that he saw; own_life: his life in general; other_event: somebody else's incident; talk: opinion, advice, news. */
  kind: StoryKind;
  /** What the first sentence does. */
  opening: StoryOpening;
  /** A named place in the first two sentences. */
  place: boolean;
  danger: boolean;
  /** Everyday physical life in detail: food, toilet, cold, sleep, the cell. */
  body: boolean;
  number: boolean;
  loss: boolean;
  celebrity: boolean;
  legal: boolean;
  advice: boolean;
  resolved: boolean;
}

export const STORY_FEATURES = ['own_event', 'own_life', 'other_event', 'statement', 'place', 'body', 'number', 'danger', 'loss', 'celebrity', 'legal', 'advice', 'resolved', 'recent'] as const;
export type StoryFeature = (typeof STORY_FEATURES)[number];

/** A source video counts as recent for this many days (since Nov 10: his stories from videos this young were hits 16% of the time, from older videos 3%). */
export const RECENT_SOURCE_DAYS = 15;

export interface StoryModel {
  weights: Record<StoryFeature, number>;
  /** Reels the weights were fitted on, and how well they ranked reels they had not seen. */
  n: number;
  rho: number | null;
  fittedAt?: string;
}

/** Fitted on the 212 reels of the Jan 1 2027 audit with fitStoryModel itself. */
export const DEFAULT_STORY_MODEL: StoryModel = {
  weights: { own_event: 0.099, own_life: 0.045, other_event: -0.005, statement: -0.135, place: 0.17, body: 0.098, number: 0.027, danger: -0.037, loss: -0.121, celebrity: 0.183, legal: -0.131, advice: -0.108, resolved: 0.076, recent: 0.063 },
  n: 212,
  rho: 0.23,
};

/** `recent` is unknown for a raw moment (null): it then counts as neither. `cut` false = a raw moment, whose first line is not the reel's first line. */
export function storyFeatures(f: StoryFacts, opts: { recent?: boolean | null; cut?: boolean } = {}): number[] {
  const on: Record<StoryFeature, boolean> = {
    own_event: f.kind === 'own_event',
    own_life: f.kind === 'own_life',
    other_event: f.kind === 'other_event',
    statement: opts.cut !== false && f.opening === 'statement',
    place: f.place,
    body: f.body,
    number: f.number,
    danger: f.danger,
    loss: f.loss,
    celebrity: f.celebrity,
    legal: f.legal,
    advice: f.advice,
    resolved: f.resolved,
    recent: !!opts.recent,
  };
  return STORY_FEATURES.map((k) => (on[k] ? 1 : 0));
}

/** 50 is a reel with nothing for or against it; each 0.1 of weight is about 7 points. */
export const SCORE_SCALE = 75;
export function storyScore(f: StoryFacts, model: StoryModel = DEFAULT_STORY_MODEL, opts: { recent?: boolean | null; cut?: boolean } = {}): number {
  const x = storyFeatures(f, opts);
  const raw = STORY_FEATURES.reduce((s, k, i) => s + (model.weights[k] ?? 0) * x[i], 0);
  return Math.max(0, Math.min(100, Math.round(50 + SCORE_SCALE * raw)));
}

/** His own true story, told without turning into a lecture: what the daily plan looks for. */
export const isOwnStory = (f: StoryFacts | null | undefined) => !!f && (f.kind === 'own_event' || f.kind === 'own_life') && !f.advice && !f.legal;
/** A raw moment good enough to build a campaign on. */
export const STORY_STRONG = 55;
export const isStrongMoment = (f: StoryFacts, model: StoryModel = DEFAULT_STORY_MODEL) => f.kind !== 'talk' && !f.legal && storyScore(f, model, { cut: false }) >= STORY_STRONG;

export interface StoryRow {
  facts: StoryFacts;
  recent: boolean;
  /** log2 of the reel's views against what was normal on that platform in that half-month, averaged over its platforms. */
  lift: number;
  /** At least 3x the platform's typical views somewhere. */
  hit: boolean;
  at: number;
}

const median = (a: number[]) => {
  const s = [...a].sort((x, y) => x - y);
  const h = s.length >> 1;
  return !s.length ? 0 : s.length % 2 ? s[h] : (s[h - 1] + s[h]) / 2;
};

/** One row per reel from its posts' views a few days after posting. Groups with under 5 posts are compared with the whole platform. */
export function storyRows(posts: Array<{ reelId: string; platform: string; views: number; at: Date; facts: StoryFacts; recent: boolean }>): StoryRow[] {
  const byPlatform = new Map<string, number[]>();
  const byGroup = new Map<string, number[]>();
  const group = (p: { platform: string; at: Date }) => `${p.platform}:${p.at.toISOString().slice(0, 7)}${p.at.getUTCDate() > 15 ? 'b' : 'a'}`;
  const push = (m: Map<string, number[]>, k: string, v: number) => m.set(k, [...(m.get(k) ?? []), v]);
  for (const p of posts) {
    push(byPlatform, p.platform, p.views);
    push(byGroup, group(p), p.views);
  }
  const reels = new Map<string, { facts: StoryFacts; recent: boolean; lifts: number[]; hit: boolean; at: number }>();
  for (const p of posts) {
    const all = Math.max(1, median(byPlatform.get(p.platform)!));
    const g = byGroup.get(group(p))!;
    const normal = g.length >= 5 ? Math.max(1, median(g)) : all;
    const r = reels.get(p.reelId) ?? { facts: p.facts, recent: p.recent, lifts: [], hit: false, at: p.at.getTime() };
    r.lifts.push(Math.log2(Math.max(0.02, p.views / normal)));
    r.hit ||= p.views >= 3 * all;
    r.at = Math.min(r.at, p.at.getTime());
    reels.set(p.reelId, r);
  }
  return [...reels.values()].map((r) => ({ facts: r.facts, recent: r.recent, lift: r.lifts.reduce((a, b) => a + b, 0) / r.lifts.length, hit: r.hit, at: r.at }));
}

/** Ridge strength: with about 200 reels and 14 facts, this much pull toward zero. */
const RIDGE = 30;
function ridge(X: number[][], y: number[], l = RIDGE): number[] {
  const n = X.length;
  const p = X[0].length;
  const mx = X[0].map((_, j) => X.reduce((s, r) => s + r[j], 0) / n);
  const my = y.reduce((a, b) => a + b, 0) / n;
  const M = Array.from({ length: p }, (_, i) =>
    Array.from({ length: p + 1 }, (_, j) => (j < p ? X.reduce((s, r) => s + (r[i] - mx[i]) * (r[j] - mx[j]), 0) + (i === j ? l : 0) : X.reduce((s, r, k) => s + (r[i] - mx[i]) * (y[k] - my), 0))),
  );
  for (let i = 0; i < p; i++) {
    const d = M[i][i];
    for (let j = i; j <= p; j++) M[i][j] /= d;
    for (let k = 0; k < p; k++) {
      if (k === i) continue;
      const f = M[k][i];
      for (let j = i; j <= p; j++) M[k][j] -= f * M[i][j];
    }
  }
  return M.map((r) => r[p]);
}

/** Rank correlation (ties share their rank); null under 12 pairs or when one side never changes. */
export function rankMatch(pairs: Array<[number, number]>): number | null {
  const P = pairs.filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b));
  if (P.length < 12) return null;
  const rank = (v: number[]) => {
    const s = v.map((x, i) => [x, i] as const).sort((a, b) => a[0] - b[0]);
    const out: number[] = [];
    for (let k = 0; k < s.length; ) {
      let e = k;
      while (e + 1 < s.length && s[e + 1][0] === s[k][0]) e++;
      for (let q = k; q <= e; q++) out[s[q][1]] = (k + e) / 2;
      k = e + 1;
    }
    return out;
  };
  const a = rank(P.map((x) => x[0]));
  const b = rank(P.map((x) => x[1]));
  const m = (P.length - 1) / 2;
  let n = 0;
  let da = 0;
  let db = 0;
  a.forEach((x, i) => {
    n += (x - m) * (b[i] - m);
    da += (x - m) ** 2;
    db += (b[i] - m) ** 2;
  });
  return da && db ? n / Math.sqrt(da * db) : null;
}

const target = (r: StoryRow) => 0.5 * Math.max(-2.5, Math.min(3, r.lift)) + (r.hit ? 1 : 0);
const weightsOf = (rows: StoryRow[]) => ridge(rows.map((r) => storyFeatures(r.facts, { recent: r.recent })), rows.map(target));
const dot = (w: number[], x: number[]) => w.reduce((s, v, i) => s + v * x[i], 0);

export const MIN_FIT_REELS = 120;
/** A refit must rank reels it has not seen at least this well, or the last good model stays. */
export const MIN_RHO = 0.1;

/** How well the recipe ranks reels it has not seen: fitted on the older 60%, tested on the newest 40%. */
export function heldOutRho(rows: StoryRow[]): number | null {
  const s = [...rows].sort((a, b) => a.at - b.at);
  const cut = Math.floor(s.length * 0.6);
  if (cut < 40 || s.length - cut < 30) return null;
  const w = weightsOf(s.slice(0, cut));
  return rankMatch(s.slice(cut).map((r) => [dot(w, storyFeatures(r.facts, { recent: r.recent })), r.lift]));
}

/** New points from the posted reels. `used` false = too few reels or the recipe did not predict: keep the model you have. */
export function fitStoryModel(rows: StoryRow[], now = new Date()): { model: StoryModel; used: boolean; rho: number | null } {
  if (rows.length < MIN_FIT_REELS) return { model: DEFAULT_STORY_MODEL, used: false, rho: null };
  const rho = heldOutRho(rows);
  if (rho === null || rho < MIN_RHO) return { model: DEFAULT_STORY_MODEL, used: false, rho };
  const w = weightsOf(rows);
  const weights = Object.fromEntries(STORY_FEATURES.map((k, i) => [k, Math.round(w[i] * 1000) / 1000])) as Record<StoryFeature, number>;
  return { model: { weights, n: rows.length, rho: Math.round(rho * 100) / 100, fittedAt: now.toISOString() }, used: true, rho };
}

/** Does a score still rank the newest reels? The self-check written to the developer report (never shown to the client). */
export function scoreHealth(rows: Array<{ score: number; lift: number; at: number }>, last = 80): { n: number; rho: number | null; ok: boolean } {
  const s = [...rows].sort((a, b) => b.at - a.at).slice(0, last);
  const rho = rankMatch(s.map((r) => [r.score, r.lift]));
  return { n: s.length, rho: rho === null ? null : Math.round(rho * 100) / 100, ok: rho === null || s.length < 40 || rho > 0 };
}
