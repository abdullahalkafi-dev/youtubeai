/**
 * The two extra thumbnail styles ("urban": real photos, no words; "quote": split scene with a
 * two-colour hook). They are looser than the default two concepts on purpose: extreme emotion,
 * dramatic settings, news tags. What they never do is enforced here in code, not only in the prompt:
 * no invented violence or injuries around real people, no slurs, and quotation marks only around
 * words that really appear in the source material.
 */

export type ThumbnailStyleId = 'urban' | 'quote';

export const STYLE_TITLES: Record<ThumbnailStyleId, string> = {
  urban: 'Style Urban',
  quote: 'Style Quote',
};

export const isThumbnailStyle = (v: unknown): v is ThumbnailStyleId => v === 'urban' || v === 'quote';

export type NewsTag = 'BREAKING NEWS' | 'EXCLUSIVE';

export interface StylePlan {
  /** The person whose face fills the left side. */
  lead: string;
  /** Second subject of the urban layout (right side). */
  second?: string;
  /** Urban: small cut-out heads. */
  extras: string[];
  /** Quote: how the lead looks. */
  leadEmotion: string;
  /** Quote: what the right panel shows. */
  scene: string;
  /** Quote: who appears in the right panel. */
  scenePeople: string[];
  /** Quote: one or two short lines. */
  lines: string[];
  /** Quote: the lines are printed inside quotation marks. */
  quoted: boolean;
  tag?: NewsTag;
  /** Quote: person shown in the small red-framed box. */
  inset?: string;
}

export interface StylePlanInput {
  videoTitle: string;
  headline: string;
  /** The client's own recent words, so a look they asked for is followed. */
  clientAsk?: string;
  storyContext?: string;
  /** People we hold a real photo of. */
  people: Array<{ name: string; role?: string }>;
}

export function buildStylePlanPrompt(style: ThumbnailStyleId, input: StylePlanInput): { system: string; user: string } {
  const shared =
    'You plan one high click-through YouTube thumbnail for a street-culture and true-crime commentary channel. ' +
    'Be bold and loud: strong curiosity, extreme emotion, high stakes. Use ONLY names from the "people" list, spelled exactly. ' +
    'Follow any look the client asked for in "clientAsk". ' +
    'Never invent violence: nobody may be shown hurt, attacked, held at weapon point, dead or in a coffin, and no weapons or blood.';
  const system =
    style === 'urban'
      ? shared +
        '\nStyle: real photos only, no text. Left: the main reactor or speaker, huge face. Right: the person or target the story is about. ' +
        'Every other person in the list appears as a small cut-out head (up to 3).\n' +
        'Return JSON only: {"lead":string,"second":string|null,"extras":string[]}.'
      : shared +
        '\nStyle: a huge reaction face on one side, a dramatic photo-real scene on the other, and a hook in huge letters at the bottom. The app adds the split line, boxes and words itself.\n' +
        '"leadEmotion": an EXTREME, phone-readable expression, for example crying with tears running, mouth wide open in shock, furious mid-shout, devastated with wet eyes.\n' +
        '"scene": ONE single photograph that throws the people of the story into the most dramatic moment the story supports, as if a camera caught it: for example in an orange jumpsuit behind bars, ' +
        'walked in handcuffs by officers past flashing cameras, breaking down at a courtroom table, shouting into a prison phone, watching a mansion being cleared out, a heated face-to-face argument. ' +
        'Describe action, clothing and place only. Never mention split screens, panels, insets, frames, text or lines, and never ask to keep the expression or look of a photo.\n' +
        '"lines": write your OWN new hook, do not copy the supplied headline: two lines of 1 to 3 words each, plain street voice, like "IT\'S OVER / FOR HIM", "I TOLD / YOU..", "WORSE / THAN JAIL", "THEY SET / ME UP?". ' +
        'No slurs, no news-report wording, never reveal the ending, and no claim the story does not support.\n' +
        '"quoted" true only when those exact words were really said in the supplied material. ' +
        '"tag" is "BREAKING NEWS" or "EXCLUSIVE" only for a fresh news development, otherwise null. ' +
        '"inset" is a second person for a small face box, or null.\n' +
        'Return JSON only: {"lead":string,"leadEmotion":string,"scene":string,"scenePeople":string[],"lines":string[],"quoted":boolean,"tag":string|null,"inset":string|null}.';
  return { system, user: JSON.stringify(input) };
}

const SLUR = /\b(?:n[i1!*|]+[gq*]+(?:[ae@*]+h?s?|[e3*]r+s?|uh)?|f[a@*]gg?[o0*]?t?s?|r[e3*]t[a@*]rd(?:ed|s)?)(?![a-z])/gi;

/** Removes slurs, including the censored spellings. */
export function stripSlurs(text: string): string {
  return String(text || '')
    .replace(SLUR, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const FORBIDDEN_SCENE =
  /\b(?:guns?|handguns?|gunpoint|pistols?|rifles?|firearms?|weapons?|ak-?47s?|shooting|shoots|gunshots?|armed (?:men|man)|masked (?:men|gunmen)|gunmen|blood\w*|bleed\w*|wound\w*|injur\w*|bruis\w*|bandag\w*|black eye|beat(?:en|ing|s)(?: up)?|punch\w*|assault\w*|attack\w*|fight\w*|brawl\w*|stab\w*|knife|knives|kill\w*|dead|death|corpse|body bag|coffin|casket|graves?|gravestone|tombstone|funeral|strangl\w*|chok(?:ed|ing|es)|noose|hang(?:ed|ing) (?:himself|herself)|hostage|tied up|tortur\w*)\b/i;

export const FALLBACK_SCENE =
  'A tense, dramatic, realistic moment on courthouse steps at dusk, crowded press cameras, flashing lights, police officers keeping people back';

/** The app draws the layout itself, and the cautious wording of the default concepts must not tame these styles. */
const NOT_FOR_A_SCENE =
  /\b(?:split[- ]screen|split composition|panels?|insets?|collage|slanted|dividing line|divided by|headline|hook lines?|captions?|lettering|framed (?:secondary|portrait|box)|preserv\w+|verified|source photo\w*|without inventing|no invented|no added)\b/i;

/** Drops every sentence that stages violence, orders a layout or tames the picture; falls back when nothing is left. */
export function safeScene(scene: string): string {
  const kept = String(scene || '')
    .split(/(?<=[.;!?])\s+/)
    .filter((s) => s.trim() && !FORBIDDEN_SCENE.test(s) && !NOT_FOR_A_SCENE.test(s))
    .join(' ')
    .trim();
  return kept.length >= 20 ? stripSlurs(kept).slice(0, 600) : FALLBACK_SCENE;
}

const normalize = (s: string) =>
  String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

/** True only when the words appear, in order, in the material the client supplied. */
export function isRealQuote(lines: string[], sourceText: string): boolean {
  const quote = normalize(lines.join(' '));
  return quote.split(' ').length >= 2 && ` ${normalize(sourceText)} `.includes(` ${quote} `);
}

/** Any headline ("A / B / C", line breaks, or a sentence) as at most two balanced upper-case lines. */
export function twoLines(headline: string | string[]): string[] {
  const raw = Array.isArray(headline) ? headline : String(headline || '').split(/\n|\s+\/\s+/);
  const parts = raw.map((l) => stripSlurs(String(l).replace(/["“”]/g, ''))).filter(Boolean);
  if (parts.length === 2) return parts.map((p) => p.toUpperCase());
  const words = parts.join(' ').split(/\s+/).filter(Boolean);
  if (words.length < 3) return words.length ? [words.join(' ').toUpperCase()] : [];
  let best = 1;
  let bestDiff = Infinity;
  for (let k = 1; k < words.length; k++) {
    const diff = Math.abs(words.slice(0, k).join(' ').length - words.slice(k).join(' ').length);
    if (diff < bestDiff) {
      best = k;
      bestDiff = diff;
    }
  }
  return [words.slice(0, best).join(' ').toUpperCase(), words.slice(best).join(' ').toUpperCase()];
}

/** Hook lines from the model, kept short enough to stay huge on a phone. */
function hookLines(value: unknown, fallbackHeadline: string): string[] {
  const list = Array.isArray(value) ? value.filter((v) => typeof v === 'string') : [];
  const lines = twoLines(list.length ? (list as string[]) : fallbackHeadline);
  return lines.map((l) => l.split(/\s+/).slice(0, 5).join(' ')).filter(Boolean);
}

/** The model's answer, forced into the rules. Anything unusable falls back to a plain safe plan. */
export function parseStylePlan(raw: string, input: StylePlanInput, sourceText: string): StylePlan {
  let data: any = {};
  try {
    data = JSON.parse(String(raw).slice(String(raw).indexOf('{'), String(raw).lastIndexOf('}') + 1));
  } catch {
    data = {};
  }
  const names = input.people.map((p) => p.name);
  const pick = (v: unknown): string | undefined =>
    typeof v === 'string' ? names.find((n) => normalize(n) === normalize(v)) : undefined;
  const pickMany = (v: unknown): string[] =>
    Array.from(new Set((Array.isArray(v) ? v : []).map(pick).filter((n): n is string => !!n)));
  const lead = pick(data.lead) || names[0] || '';
  const second = pick(data.second) !== lead ? pick(data.second) : undefined;
  const fallbackSecond = second || names.find((n) => n !== lead);
  const lines = hookLines(data.lines, input.headline);
  const emotion = stripSlurs(typeof data.leadEmotion === 'string' ? data.leadEmotion : '').slice(0, 200);
  const tag = data.tag === 'BREAKING NEWS' || data.tag === 'EXCLUSIVE' ? (data.tag as NewsTag) : undefined;
  const scenePeople = pickMany(data.scenePeople).slice(0, 2);
  return {
    lead,
    second: fallbackSecond,
    extras: pickMany(data.extras)
      .filter((n) => n !== lead && n !== fallbackSecond)
      .slice(0, 3),
    leadEmotion: emotion && !NOT_FOR_A_SCENE.test(emotion) ? emotion : 'shocked, eyes wide, mouth wide open mid-sentence',
    scene: safeScene(typeof data.scene === 'string' ? data.scene : ''),
    scenePeople: scenePeople.length ? scenePeople : fallbackSecond ? [fallbackSecond] : lead ? [lead] : [],
    lines,
    quoted: data.quoted === true && isRealQuote(lines, sourceText),
    tag,
    inset: pick(data.inset) !== lead ? pick(data.inset) : undefined,
  };
}
