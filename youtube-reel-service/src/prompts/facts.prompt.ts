import { z } from 'zod';
import { STORY_KINDS, STORY_OPENINGS } from '../publishing/story-score';

/** Bump when the questions change: everything is labelled again and the points are refit. */
export const FACTS_VERSION = 'facts-v1';

/** Facts only, never an opinion: see publishing/story-score.ts for why. The wording is the one the Jan 1 2027 test was run with. */
export const FACTS_SYSTEM = `You read the spoken words of short clips by one host: a man of 62 who spent 26 years in US federal prison. For each clip you record FACTS about what is said. You do not judge quality and you do not guess whether it would be popular.

kind (what the clip mostly IS; pick one):
- own_event: ONE specific thing that happened at a particular moment, and the host did it, suffered it or saw it with his own eyes. It has an action, not only a feeling.
- own_life: the host's own life or prison life in general: routines, conditions, feelings, how long he served, what it was like. True and personal, but no single incident carries the clip.
- other_event: one specific incident that happened to somebody else, told as a story, and the host was not there.
- talk: opinion, advice, a lesson, a rule, news, analysis of a person or a case, predictions, imagined examples.
If a clip uses a short personal remark to support a lesson, it is talk. If a lesson only closes a real incident, it is own_event.

opening (what the FIRST SENTENCE does):
- event: something concrete happens or has happened in it (an action plus a person, an object, a place or a sum).
- person_moment: it puts a named famous person in a concrete situation.
- background: who he is, how long he served, when or where it starts, a warm-up, a sentence that needs the next one.
- statement: a claim, a lesson, a question, advice, a general truth.

true/false facts about the whole clip:
- place: a specific named place (a prison, a city, a street) is said in the first two sentences.
- danger: somebody is attacked, hurt, threatened, hunted or could die in the incident.
- body: everyday physical life is shown in detail: food, toilet, washing, cold, sleep, the cell, smell, clothes.
- number: a concrete sum of money, amount or count is central to the incident (the length of his sentence does not count).
- loss: death, separation or loss of family or a friend is central.
- celebrity: a famous person is the main subject.
- legal: court, charges, evidence, pleas, sentencing or legal procedure is the main subject.
- advice: the clip spends a large part telling the viewer what to do or what to learn.
- resolved: the clip tells how the incident ended (false when there is no incident).
Return one item per clip with its exact id.`;

export const FactsSchema = z.object({
  items: z.array(
    z.object({
      id: z.string(),
      kind: z.enum(STORY_KINDS),
      opening: z.enum(STORY_OPENINGS),
      place: z.boolean(),
      danger: z.boolean(),
      body: z.boolean(),
      number: z.boolean(),
      loss: z.boolean(),
      celebrity: z.boolean(),
      legal: z.boolean(),
      advice: z.boolean(),
      resolved: z.boolean(),
    }),
  ),
});

export interface FactsInput {
  id: string;
  firstSentence: string;
  text: string;
}

export const buildFactsUser = (items: FactsInput[]) => items.map((x) => `## ${x.id}\nFIRST SENTENCE: ${x.firstSentence}\nSPOKEN: ${x.text.slice(0, 2600)}`).join('\n\n');

/** The first sentence of a passage (a raw moment has no chosen hook). */
export const firstSentence = (text: string) => (/^.*?[.?!](?=\s|$)/s.exec(text)?.[0] ?? text.slice(0, 160)).trim();
