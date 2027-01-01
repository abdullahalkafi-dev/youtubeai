import { z } from 'zod';
import { renderChannelProfile } from './channel-profile';
import { aimRange } from '../pipeline/reel-length';

export const CRITIC_VERSION = 'critic-v2';

export const CRITIC_SYSTEM = `You are a ruthless short-form retention analyst. You review reel cuts BEFORE they are rendered.
For each reel you read exactly what the viewer will hear, in order, with ‖CUT‖ where two clips are spliced and the reel timeline
in seconds. Judge it as a cold scroller who has never heard of the channel.

${renderChannelProfile()}

SCORE EACH 1-10 (be strict; 7 = good, 9+ = exceptional):
- hook: do seconds 0-3 stop the scroll? Is the first sentence complete, specific and intriguing on its own? On this channel the
  first line that wins is the host's own experience with a concrete fact ("I spent 26 years on the inside.", "We had to wash our
  drawers in our toilets.") or a famous name in a concrete moment. A first line that is a general statement, a lesson, advice or a
  disclaimer ("Recreation is not just exercise.", "A name cannot stop a fist.", "We do not convict anybody on YouTube.") scores
  hook 5 at most, however well said: those were this channel's worst reels (236-295 views vs a 1,300 median). A reel about legal
  procedure (what prosecutors can prove, bond, transcripts, a witness deal) scores retention 5 at most: median 396 views.
- clarity: fully understandable with zero context? Penalize dangling "he/they/that/it", "like I said", unexplained names or slang that loses a cold viewer.
- flow: do the cuts sound natural? Grammar continues across ‖CUT‖? No repeated words or broken thoughts at a seam? Does it feel like one take?
- payoff: does it deliver a reveal, verdict or lesson that rewards watching?
- ending: does it end on a line that lands — not mid-thought, not trailing into a new topic?
- retention: would people watch to the end / rewatch / share?
- safety: 10 = fully YouTube-safe and fair. Lower it for unproven accusations stated as fact about real people, glorified violence,
  how-to crime, or meaning changed by the splice.

VERDICT
- keep: strong as is.
- revise: a concrete clip change would make it strong. Give the exact fix in line terms, e.g.
  "start clip 2 at V1:L0412 to drop 'so anyway'", "end at V2:L0455 — L0456 starts a new topic", "use V1:L0398 as cold-open hook".
- drop: weak material, or a splice that misrepresents him. Do not try to rescue weak reels.
issues: the specific problems, short.`;

/**
 * Added to the critic's system prompt for campaigns built on a video under 7 days old (see RELAXED_DIRECTOR). Only the opening and
 * setup judgement is relaxed; accuracy and safety are not.
 */
export const RELAXED_CRITIC = `

NEW-VIDEO MODE (the reel comes from the host's newest video; the story is current and the title names the person):
- The hook cap of 5 for a general first line does not apply. Judge the hook on whether the first sentence is complete, concrete and
  makes the viewer want the next one.
- Up to 15 seconds of setup are not a fault when they carry the story. A name or term is a clarity fault only if the reel never
  explains it.
- A first line that opens in the middle of the host's story is fine when the meaning is still clear.
- Unchanged and strict: unproven accusations stated as fact (safety), splices that change the meaning, a missing payoff, an ending
  that trails off.`;

export const CriticSchema = z.object({
  reviews: z.array(
    z.object({
      ref: z.string().describe('Reel id, e.g. "R2".'),
      hook: z.number(),
      clarity: z.number(),
      flow: z.number(),
      payoff: z.number(),
      ending: z.number(),
      retention: z.number(),
      safety: z.number(),
      verdict: z.enum(['keep', 'revise', 'drop']),
      issues: z.array(z.string()),
      revision: z.string().nullable().describe('Concrete fix for verdict=revise, else null.'),
    }),
  ),
});
export type CriticReview = z.infer<typeof CriticSchema>['reviews'][number];

/** Weighted 0-100 score computed in code (not by the model) so ranking is stable and explainable. */
export function overallScore(r: Pick<CriticReview, 'hook' | 'clarity' | 'flow' | 'payoff' | 'ending' | 'retention' | 'safety'>): number {
  const c = (n: number) => Math.max(1, Math.min(10, n));
  let score =
    c(r.hook) * 2.5 + c(r.clarity) * 1.5 + c(r.flow) * 1.5 + c(r.payoff) * 2.0 + c(r.ending) * 1.0 + c(r.retention) * 1.5;
  // 10 * (2.5+1.5+1.5+2+1+1.5) = 100
  if (c(r.safety) <= 6) score -= (7 - c(r.safety)) * 8;
  return Math.max(0, Math.round(score));
}

/** A reel ships only if it is strong overall AND has no weak link. */
export function passesBar(r: CriticReview, minOverall = 70): boolean {
  const weakest = Math.min(r.hook, r.clarity, r.flow, r.payoff, r.ending, r.retention);
  return overallScore(r) >= minOverall && weakest >= 6 && r.safety >= 7;
}

/**
 * The bar for the host's own true stories: is the cut understandable, whole and safe? The critic's taste scores (hook, payoff, retention,
 * overall) are not asked: over 209 posted reels none of them had any relation to views, and in December they threw away 141 of 218 ideas.
 */
export function passesStoryGate(r: Pick<CriticReview, 'clarity' | 'flow' | 'ending' | 'safety'>): boolean {
  return r.safety >= 7 && Math.min(r.clarity, r.flow, r.ending) >= 5;
}

/** Added to the critic's system prompt in story mode: judge whether the cut works, not whether the topic is exciting. */
export const STORY_CRITIC = `

STORY MODE (this section wins over anything above that disagrees with it):
- Your hook, payoff and retention scores are only notes: measured on 209 of this channel's reels they had no relation to views. What counts is clarity,
  flow, ending and safety. Spend your attention there and make every fix concrete.
- A quiet or ordinary first line from the host's own life ("It was four o'clock in the morning and they told me to pack my stuff") is fine. It is a fault only
  when a stranger cannot understand it. An opening that is a claim, a lesson or advice IS a fault: suggest a line of the story to open on.
- verdict "drop" is only for: unsafe, misleading splice, impossible to follow, no story at all, or a lecture. A true story with a fixable problem is "revise".
- If a story spends its last part on a lesson to the viewer, suggest cutting the lesson and ending on what happened.`;

/**
 * An idea the critic marked "drop" although its score is above the bar and it is safe: the critic judges as a cold scroller and
 * often says "generic" about a passage that has a clear lesson (measured: 7 of 19 dropped ideas scored 66-72). Such an idea gets ONE
 * revision pass (a sharper hook or a different cut) before it is thrown away. Unsafe or low-scoring ideas are never given one.
 */
export function worthSecondLook(r: CriticReview, minOverall = 70): boolean {
  return r.verdict === 'drop' && overallScore(r) >= minOverall && r.safety >= 7 && Math.min(r.hook, r.clarity, r.flow, r.payoff, r.ending, r.retention) >= 4;
}

export function buildCriticUser(brief: string, reels: string[]): string {
  return [`CAMPAIGN BRIEF: "${brief}"`, '', ...reels].join('\n');
}


/**
 * Added to the critic's system prompt for campaigns made in the long format (see longDirector). Built from the campaign's own finished range.
 * The script it reads is the footage; the finished reel is a little shorter.
 */
export function longCritic(finalMinSec: number, finalMaxSec: number): string {
  const beat = finalMaxSec > 120 ? 20 : 15;
  const aim = aimRange(finalMinSec, finalMaxSec);
  return `

LONG FORMAT (this reel finishes at ${finalMinSec}-${finalMaxSec} seconds, so the story must be COMPLETE and must hold a cold viewer the whole way):
- Judge payoff and ending strictly: a long reel that stops before the story lands, or ends on a setup for something not shown, scores payoff 5 at most.
- retention: look for dead stretches (repeated points, a tangent, a recap, chat with the audience, a second unrelated story). Every ${beat} seconds must move the story forward; a slow middle scores retention 6 at most. A first line that is a warm-up scores hook 5 at most.
- A clean cut that removes a tangent is good; a cut that makes the story jump is a flow fault. Suggest the exact line change under "revise".
- Do not penalise length itself: ${finalMinSec}-${finalMaxSec} seconds is the requested size and ${aim.min}-${aim.max} seconds is the target. A complete story near the short end of that range is NOT a fault; a stretched, repeated or stitched-together story near the long end is.`;
}
