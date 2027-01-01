/**
 * What makes a reel get views on THIS channel, learned from its own results (Nov 13 2026 audit, 76 posted reels):
 * - the opening line: "I / my ..." openers had a median of 2,263 views, a famous name 1,606, a general statement 1,294;
 * - the topic: prison-life details (cell, guard, toilet, ADX...) 1,896; court procedure (prosecutors, defense, trial, bond...) 396;
 * - the critic's quality score had NO relation to views (Spearman -0.07), so it is only a gate, not a ranking input.
 * Each level gets a "lift" in ranking points: 20 x log2(level median / overall median), shrunk toward 0 for small samples and refit
 * from the posted reels' 48-hour views (fitAppealModel). Pure: no database.
 */

export type OpenerKind = 'first-person' | 'named' | 'you' | 'general';
export type TopicKind = 'prison-life' | 'legal' | 'other';

/** How old the reel's youngest source video was when the reel was posted: under 3 days, 3 to 15 days, older. */
export type AgeTier = 'new' | 'recent' | 'older';

export interface AppealModel {
  opener: Record<OpenerKind, number>;
  topic: Record<TopicKind, number>;
  /** Lift for the age of the source video (Nov 17 audit: under 3 days 2,289 views at 48 h against about 1,200 for older footage). */
  age: Record<AgeTier, number>;
  /** Posts the lifts were fitted on (0 = the audit defaults). */
  n: number;
  fittedAt?: string;
}

/** The Nov 13 audit's numbers (overall median 1,306): first-person +16, named +6, you -2, general 0; prison-life +11, legal -34. Age (Nov 17): new +12, recent +6. */
export const DEFAULT_APPEAL_MODEL: AppealModel = {
  opener: { 'first-person': 16, named: 6, you: -2, general: 0 },
  topic: { 'prison-life': 11, legal: -34, other: 0 },
  age: { new: 12, recent: 6, older: 0 },
  n: 0,
};

export const NEW_TIER_DAYS = 3;
export const RECENT_TIER_DAYS = 15;
/** The tier of a source video of this age in days (unknown age = older: no lift). */
export function ageTier(ageDays: number | null | undefined): AgeTier {
  if (ageDays === null || ageDays === undefined || !Number.isFinite(ageDays) || ageDays < 0) return 'older';
  return ageDays < NEW_TIER_DAYS ? 'new' : ageDays <= RECENT_TIER_DAYS ? 'recent' : 'older';
}

/** A stored model from before the age tiers keeps its lifts and gets the default age lifts. */
export function withAge(m: Partial<AppealModel> & Pick<AppealModel, 'opener' | 'topic'>): AppealModel {
  return { n: 0, ...m, age: { ...DEFAULT_APPEAL_MODEL.age, ...(m.age ?? {}) } } as AppealModel;
}

const FAMOUS = /\b(diddy|combs|chapo|el mayo|keefe|durk|tory lanez|mutulu|50 cent|fifty|yella beezy|tupac|foolio|gotti|pooh shiesty|big ?30|rick ross|big meech|irv gotti|suge|boosie|kai cenat|young thug|ybn|nba youngboy|tekashi|6ix9ine|r\. kelly|meek mill)\b/i;
const FIRST_PERSON_START = /^\s*(?:["“]?\s*)?(?:and |but |so |now |man,? )?(i|i'm|i've|i'd|i was|my|me|we|we had|our)\b/i;
const YOU = /\b(you|your|you're)\b/i;

/** What the first spoken line does: the host's own experience, a famous name, talking to "you", or a general statement. */
export function openerKind(hook: string | null | undefined): OpenerKind {
  const h = String(hook ?? '').trim();
  if (!h) return 'general';
  if (FIRST_PERSON_START.test(h)) return 'first-person';
  if (FAMOUS.test(h)) return 'named';
  if (/\b(i|my|me|i'm|i've)\b/i.test(h) && h.split(/\s+/).length <= 18) return 'first-person';
  if (YOU.test(h)) return 'you';
  return 'general';
}

const LEGAL = /\b(prosecut\w*|defen[cs]e|defense attorney|trial|bond|bail|convict\w*|plea|witness\w*|testif\w*|transcript|cooperat\w*|indict\w*|jury|juror|verdict|court|judge|motion|appeal|evidence|charge[sd]?|case file|discovery)\b/i;
const PRISON_LIFE = /\b(cell|guard|officer|c\.?o\.?|toilet|flush|hole|shu|solitary|adx|supermax|yard|intake|first night|lockdown|laundry|commissary|chow|cellmate|bunk|shakedown|strip[- ]search|count time|handcuff\w*|shackle\w*|visiting room|visit|mail call|recreation|23[- ]hour|federal prison|penitentiary|years? inside|26 years|life plus)\b/i;

/** What the reel is about: a detail of prison life, the legal procedure of a case, or something else. */
export function topicKind(text: string | null | undefined): TopicKind {
  const t = String(text ?? '');
  const life = PRISON_LIFE.test(t);
  const legal = LEGAL.test(t);
  if (life && !legal) return 'prison-life';
  if (legal && !life) return 'legal';
  if (life && legal) {
    // both: whichever has more hits
    const n = (re: RegExp) => (t.match(new RegExp(re.source, 'gi')) ?? []).length;
    return n(PRISON_LIFE) >= n(LEGAL) ? 'prison-life' : 'legal';
  }
  return 'other';
}

/** Explainer language in a title: a lesson, a claim or a hedge instead of something that happened (Dec 19 audit: these titles earned 0.76x of normal views). */
const EXPLAINER = /\b(trap|risk|reputation|consequences?|pride|justif\w*|reported(?:ly)?|unverified|may|might|could|claims?|alleged(?:ly)?|legacy|lesson|mindset|accountability|perception|identity)\b/i;

/**
 * A "commentary" reel (news, legal, a famous person discussed from outside): it does not open in the host's own voice AND it is a legal-procedure topic,
 * a famous name, or an explainer title. Dec 19 2026 audit of 165 reels: 19% of reels, median 0.74x of normal views against 1.08x for the rest.
 * The daily plan keeps at most REEL_COMMENTARY_PER_DAY of them (owner's choice, 1 a day) unless a slot would otherwise stay empty.
 */
export function isCommentary(input: { hook?: string | null; title?: string | null; text?: string | null }): boolean {
  const opener = openerKind(input.hook);
  if (opener === 'first-person') return false;
  return topicKind(input.text) === 'legal' || opener === 'named' || EXPLAINER.test(String(input.title ?? ''));
}

export const median = (a: number[]) => {
  const s = a.filter((x) => Number.isFinite(x)).sort((x, y) => x - y);
  return s.length ? s[Math.floor(s.length / 2)] : 0;
};

/** Points for one level: 20 x log2(level median / overall median), shrunk by n/(n+SHRINK), clamped. */
export const SHRINK = 8;
const lift = (levelViews: number[], overall: number, prior: number) => {
  const n = levelViews.length;
  if (!n || overall <= 0) return prior;
  const raw = 20 * Math.log2(Math.max(1, median(levelViews)) / overall);
  const w = n / (n + SHRINK);
  return Math.round(Math.max(-40, Math.min(30, w * raw + (1 - w) * prior)));
};

/**
 * Refits the lifts from posted reels (views about 48 hours after posting). Levels with few posts stay near the audit defaults.
 * Under MIN_FIT_POSTS posts the defaults are kept.
 */
export const MIN_FIT_POSTS = 20;
/**
 * The age lifts are fitted only on posts of the last AGE_FIT_DAYS days (the weeks before Nov 13 were weak for every reel, which would
 * make "recent" look bad) and only when there are AGE_FIT_MIN of them; otherwise the defaults stay.
 */
export const AGE_FIT_DAYS = 21;
export const AGE_FIT_MIN = 15;
export function fitAppealModel(rows: Array<{ hook: string; text: string; views: number; ageDays?: number | null; postedDaysAgo?: number }>, now = new Date()): AppealModel {
  if (rows.length < MIN_FIT_POSTS) return DEFAULT_APPEAL_MODEL;
  const overall = Math.max(1, median(rows.map((r) => r.views)));
  const opener = { ...DEFAULT_APPEAL_MODEL.opener };
  for (const k of Object.keys(opener) as OpenerKind[]) opener[k] = lift(rows.filter((r) => openerKind(r.hook) === k).map((r) => r.views), overall, DEFAULT_APPEAL_MODEL.opener[k]);
  const topic = { ...DEFAULT_APPEAL_MODEL.topic };
  for (const k of Object.keys(topic) as TopicKind[]) topic[k] = lift(rows.filter((r) => topicKind(r.text) === k).map((r) => r.views), overall, DEFAULT_APPEAL_MODEL.topic[k]);
  const age = { ...DEFAULT_APPEAL_MODEL.age };
  const recent = rows.filter((r) => r.ageDays !== undefined && r.ageDays !== null && (r.postedDaysAgo ?? 0) <= AGE_FIT_DAYS);
  if (recent.length >= AGE_FIT_MIN) {
    const o = Math.max(1, median(recent.map((r) => r.views)));
    for (const k of Object.keys(age) as AgeTier[]) age[k] = lift(recent.filter((r) => ageTier(r.ageDays) === k).map((r) => r.views), o, DEFAULT_APPEAL_MODEL.age[k]);
  }
  return { opener, topic, age, n: rows.length, fittedAt: now.toISOString() };
}

/** Cosine similarity of two embeddings (0 when either is missing). */
export function cosine(a?: number[] | null, b?: number[] | null): number {
  if (!a?.length || !b?.length || a.length !== b.length) return 0;
  let s = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    s += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na && nb ? s / Math.sqrt(na * nb) : 0;
}

/**
 * Two reels at or above this similarity tell the same story (calibrated on the posted reels: the re-posted toilet story was 0.706 and
 * earned 260 views after 13,148 the first time; unrelated reels sit around 0.38, the 99th percentile of all pairs is 0.62).
 */
export const SAME_STORY = 0.68;
/** A story is not posted again within this many days. */
export const SAME_STORY_DAYS = 30;
/** Posts per source video within SOURCE_WINDOW_DAYS before it is rested (Keefe D's "His Own Words": 5 reels, 4 under 450 views). */
export const MAX_POSTS_PER_SOURCE = 2;
export const SOURCE_WINDOW_DAYS = 14;
/**
 * The host's own true stories do not wear a video out (Jan 1 2027, 86 reels): with 2 or more earlier posts from the same video they did as well
 * as the first one (log lift +0.06, +0.54, +0.06 against +0.09); only talk got worse (-0.18 to -0.60). So they get more places while the video is new.
 */
export const OWN_STORY_POSTS_PER_SOURCE = 5;
export const OWN_STORY_FRESH_DAYS = 15;
/**
 * Posts a source video may give within SOURCE_WINDOW_DAYS: a big video that is still new has far more to say (the Nov 11-15 live streams
 * held 25-50 moments each), so it gets more; any other video keeps the old limit.
 */
export function sourcePostCap(views: number | undefined, ageDays: number | undefined, ownStory = false): number {
  if (ownStory && ageDays !== undefined && ageDays <= OWN_STORY_FRESH_DAYS) return OWN_STORY_POSTS_PER_SOURCE;
  if (ageDays === undefined || ageDays > RECENT_TIER_DAYS) return MAX_POSTS_PER_SOURCE;
  const v = views ?? 0;
  return v >= 30_000 ? 4 : v >= 10_000 ? 3 : MAX_POSTS_PER_SOURCE;
}

/**
 * The weekly self-check of the new-video system (Nov 17 2026), recomputed with every refit from the reels posted in the last
 * HOT_CHECK_DAYS days. Two questions, both answered by the channel's own views:
 * 1. Do the relaxed-opening reels (made from videos under 7 days old) do at least as well as the strict ones? If they have enough
 *    posts and their median falls under RELAXED_FLOOR of the strict median, relaxation switches itself off until the evidence ages out.
 * 2. Do reels from recent videos whose long video had few views do worse than those from high-view videos? If so, the long video's views
 *    count for more when ranking hot videos (interestWeight 0.7 instead of 0.4); if not, the topic's recency and trend lead.
 */
export const HOT_CHECK_DAYS = 30;
export const RELAXED_MIN_POSTS = 12;
export const STRICT_MIN_POSTS = 8;
export const RELAXED_FLOOR = 0.7;
export const LOW_VIEW_LONG = 8_000;
export const VIEWS_MIN_POSTS = 8;
export const LOW_VIEW_FLOOR = 0.6;
export const INTEREST_WEIGHT_DEFAULT = 0.4;
export const INTEREST_WEIGHT_VIEWS = 0.7;

export interface HotCheck {
  relaxedEnabled: boolean;
  interestWeight: number;
  relaxed: { n: number; median: number };
  strict: { n: number; median: number };
  lowViewLong: { n: number; median: number };
  highViewLong: { n: number; median: number };
  at?: string;
}

export const DEFAULT_HOT_CHECK: HotCheck = {
  relaxedEnabled: true,
  interestWeight: INTEREST_WEIGHT_DEFAULT,
  relaxed: { n: 0, median: 0 },
  strict: { n: 0, median: 0 },
  lowViewLong: { n: 0, median: 0 },
  highViewLong: { n: 0, median: 0 },
};

export function hotCheck(rows: Array<{ views: number; relaxed?: boolean; srcViews?: number; ageDays?: number | null; postedDaysAgo?: number }>): HotCheck {
  const recent = rows.filter((r) => (r.postedDaysAgo ?? 0) <= HOT_CHECK_DAYS && Number.isFinite(r.views));
  const stat = (x: typeof recent) => ({ n: x.length, median: median(x.map((r) => r.views)) });
  const relaxed = stat(recent.filter((r) => r.relaxed));
  // the strict reels it is compared with: those from recent videos when there are enough of them, otherwise all strict reels
  const strictAll = recent.filter((r) => !r.relaxed);
  const strictRecent = strictAll.filter((r) => r.ageDays !== undefined && r.ageDays !== null && r.ageDays <= 15);
  const strict = stat(strictRecent.length >= STRICT_MIN_POSTS ? strictRecent : strictAll);
  const relaxedEnabled = !(relaxed.n >= RELAXED_MIN_POSTS && strict.n >= STRICT_MIN_POSTS && relaxed.median < RELAXED_FLOOR * strict.median);
  const young = recent.filter((r) => r.ageDays !== undefined && r.ageDays !== null && r.ageDays <= 15 && r.srcViews !== undefined);
  const lowViewLong = stat(young.filter((r) => (r.srcViews ?? 0) < LOW_VIEW_LONG));
  const highViewLong = stat(young.filter((r) => (r.srcViews ?? 0) >= LOW_VIEW_LONG));
  const viewsMatter = lowViewLong.n >= VIEWS_MIN_POSTS && highViewLong.n >= VIEWS_MIN_POSTS && lowViewLong.median < LOW_VIEW_FLOOR * highViewLong.median;
  return { relaxedEnabled, interestWeight: viewsMatter ? INTEREST_WEIGHT_VIEWS : INTEREST_WEIGHT_DEFAULT, relaxed, strict, lowViewLong, highViewLong };
}
