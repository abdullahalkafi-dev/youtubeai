/**
 * Which look the two default thumbnails (Concept 1 and Concept 2) use. One switch, read when the app starts.
 *
 *  short   (default since Dec 11 2026): 2-5 huge words, the name as a small red tag, the story's reported place
 *          or object in the picture, Concept 2 = the host drawn large and reacting, a LIVE badge on live videos.
 *  classic the three-line look used until Dec 11 2026, exactly as it was (the prompts are byte for byte the
 *          same; a test checks this).
 *
 * To go back: set THUMBNAIL_LOOK=classic in the backend env and recreate the backend container.
 * The extra styles (Urban, Quote) are not touched by this switch.
 */
export type ThumbnailLook = 'short' | 'classic';

export function thumbnailLook(): ThumbnailLook {
  return String(process.env.THUMBNAIL_LOOK || 'short').trim().toLowerCase() === 'classic' ? 'classic' : 'short';
}

export const shortLookOn = (): boolean => thumbnailLook() === 'short';

/** Replace exact passages of a classic prompt. A passage that is not found is left alone (a test checks all are found). */
export function swapPassages(text: string, swaps: ReadonlyArray<readonly [string, string]>): string {
  return swaps.reduce((out, [from, to]) => (out.includes(from) ? out.replace(from, to) : out), text);
}

// ---------------------------------------------------------------- what the chat writes (short look)

export const SHORT_HEADLINE_RULE = `THUMBNAIL TEXT IS SHORT AND HUGE: 2 to 5 words in all, at most two lines, written with " / " between the lines (for example "FEDS AT THE / MANSION?", "HIS MOM'S / HOUSE?", "ARRESTED / AGAIN?", "STILL NOT HOME", "WHAT DID THEY FIND?"). It must read in one glance on a phone. THE NAME IS NOT IN THE TEXT: the name people search goes on the "Name tag" line of the Visual concept and the image shows it as a small red label. CURIOSITY RULE: the words point at ONE concrete thing from the reported story (a place, an object, a number, a person, a claim) and leave the answer to the video. They never state the outcome, the verdict or the reason, and never retell the story; the picture carries the rest. Concept 1 = the claim or the stake (what is at risk, what was found, where it happened), often as a short question. Concept 2 = the host's gut reaction or the stakes in 1 to 4 words, different words from Concept 1. BANNED: stock questions that fit any story ("WHAT HAPPENS NEXT?", "WHAT COMES NEXT?", "WHAT NOW?", "YOU WON'T BELIEVE", "THE TRUTH"), classroom wording ("Explained", "The Truth About", "Lessons From"), and vague text that names nothing ("HE NEVER MADE IT HOME", "THAT CALL CHANGES EVERYTHING"). Use reported facts and never state guilt: a question mark is how a reported claim is raised. If the client gave exact text, keep it word for word, even when it is longer.`;

/** Passages of CREATIVE_CONTRACT that change in the short look. */
export const SHORT_CONTRACT_SWAPS: ReadonlyArray<readonly [string, string]> = [
  [
    `Titles and thumbnails communicate one clear promise. Never truncate wording or impose a four-word limit. Preserve exact requested text. Curiosity comes from holding back ONE thing (the outcome, the reason, what happens next), never from vague wording: name who and what the situation is, and leave the answer to the video. AFTER THE SENTENCE is vague; HOW DO I TELL MY FAMILY / I'M NEVER COMING HOME? expresses a complete dilemma.`,
    `Titles and thumbnails communicate one clear promise. Never truncate a title. Thumbnail text is SHORT: 2-5 huge words (see the thumbnail text rule); the name goes on a small tag and the picture carries the rest of the story. Preserve exact requested text. Curiosity comes from holding back ONE thing (the outcome, the reason, what happens next), never from vague wording: point at one concrete thing from the story and leave the answer to the video. AFTER THE SENTENCE is vague; HIS MOM'S / HOUSE? over Lil Durk with a family home tagged COLLATERAL behind him is concrete.`,
  ],
  [
    `No compulsory courtroom props, red-text ban or fixed emotional tier; concept 1 keeps a clean background, concept 2 may be busier when the story needs it.`,
    `No red-text ban or fixed emotional tier. Concept 1 is THE CLAIM: the subject large on one side with the expression the news calls for, and the story's key REPORTED place or object behind him (a mansion with police lights, a folder stamped SEALED, courthouse steps, a jail door, a family house), so the picture shows what the words hold back. Concept 2 is THE REACTION: the host Unique large on one side reacting, the subject on the other side.`,
  ],
  [
    `Never ask an image to depict the host Unique: his real photo is composited automatically, so a drawn Unique is always a stranger.`,
    `Never describe the host Unique's face, clothes or position in People, Emotion or Action & setting: in concept 1 he is not in the picture, and in concept 2 the app draws him from his real photos. For concept 2 you only write his reaction on the "Host reaction" line (for example "pointing at Lil Durk, shocked, mouth open", "hand on chin, eyebrows raised, a knowing look", "both hands up in disbelief").`,
  ],
  [
    `Expression changes apply to the story subject and any drawn people only: the host photo is fixed and cannot change expression.`,
    `The host's reaction goes on the Host reaction line; the subject's expression goes in Emotion.`,
  ],
  [
    `- Text (always): three full lines, about 9-14 words in all, written with " / " between lines: WHO / THE SETUP / THE OPEN QUESTION (the shock or the stakes as a question only the video answers, never the outcome), street language, the last line in red or yellow, with the emotion in the wording. Examples of the energy: RETIRED NYPD COP / SHOOTS WORKER ON GW BRIDGE / HE'S NEVER COMING HOME? ; DIDDY / MOVED AT 3AM / THE FEDS NEVER DO THAT FOR NOTHING.`,
    `- Text (always): 1-4 punch words, at most two lines, the gut reaction or the stakes (never the outcome), street language, the key word in yellow or red. Examples of the energy: STILL NOT HOME ; WHAT DID THEY FIND? ; HE JUST GOT HOME… ; MOVED AT 3AM?`,
  ],
];

/** The PACKAGE_PROMPT passage that names the three-line text. */
export const SHORT_PACKAGE_SWAPS: ReadonlyArray<readonly [string, string]> = [
  [`three-line WHO / WHAT HAPPENED / HOOK text per the thumbnail text rule below`, `short 1-4 word text per the thumbnail text rule below`],
];

/** The dashboard concept prompt (prompts/thumbnails.ts). */
export const SHORT_CONCEPTS_SWAPS: ReadonlyArray<readonly [string, string]> = [
  [`variant 1 is the safe clean version with the complete meaningful headline;`, `variant 1 is the claim: 2-5 huge words that point at one concrete thing from the story (never the name, never the outcome);`],
  [
    `three-line curiosity text WHO / THE SETUP / THE OPEN QUESTION (never the outcome) with " / " between lines, about 9-14 words (never classroom or label wording)`,
    `1-4 punch words of curiosity text (the gut reaction or the stakes, never the outcome, never classroom or label wording)`,
  ],
];

// ---------------------------------------------------------------- what the image gets (short look)

export interface ShortVisual {
  /** The scene without the name-tag and host-reaction lines. */
  scene: string;
  nameTag?: string;
  hostReaction?: string;
}

const LINE = (label: string) => new RegExp(`^[ \\t]*[-*•]?[ \\t]*\\**${label}:?\\**:?[ \\t]*(.*)$`, 'im');

/** Reads the "Name tag" and "Host reaction" lines the chat writes into a concept's visual. */
export function readShortVisual(visual: string): ShortVisual {
  let scene = String(visual || '');
  const take = (label: string): string | undefined => {
    const re = LINE(label);
    const m = re.exec(scene);
    if (!m) return undefined;
    scene = scene.replace(re, '');
    const value = m[1].replace(/\*\*/g, '').replace(/^["“'\[]+|["”'\].]+$/g, '').trim();
    return value && !/^(?:none|n\/a|no|-)$/i.test(value) ? value : undefined;
  };
  const nameTag = take('Name tag');
  const hostReaction = take('Host reaction');
  return {
    scene: scene.replace(/\n{2,}/g, '\n').trim(),
    nameTag: nameTag ? nameTag.toUpperCase().slice(0, 28) : undefined,
    hostReaction: hostReaction ? hostReaction.slice(0, 200) : undefined,
  };
}

/** The headline as lines ("A / B" or one line per row). */
export function headlineLines(text: string): string[] {
  return String(text || '')
    .split(/\n|\s+\/\s+/)
    .map((l) => l.replace(/["“”]/g, '').trim())
    .filter(Boolean);
}

/**
 * Host photos the reaction concept rotates through (one per outfit): the image model redraws him from it, so
 * a different outfit keeps the thumbnails from all looking the same.
 */
export const REACTION_HOSTS = ['host_2.png', 'host_4.png', 'host_5.png', 'host_6.png', 'host_7.png'] as const;

/** The same message always gets the same host photo; different messages rotate. */
export function reactionHostFor(seed: string): string {
  let h = 0;
  for (const ch of String(seed || '')) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return REACTION_HOSTS[h % REACTION_HOSTS.length];
}

/** A host choice from the card: "host_4", "host_4.png", or 'default' / 'none' / empty. */
export function chosenHostFile(selected?: string): string | undefined {
  const m = /^host_(\d+)(?:\.png)?$/i.exec(String(selected || '').trim());
  return m ? `host_${m[1]}.png` : undefined;
}

/**
 * The client is making a live video. His live asks (Sep-Dec 2026): "I want to do a live video", "a live video
 * stream", "doing a live tonight", "rewrite this for live", "a thumbnail for this live stream", "write me a live
 * script", "LIVE TITLE". Everyday "live" ("live with", "to live", "live there") is not a live video.
 */
export const LIVE_ASK =
  /\blive[\s-]*(?:stream(?:ing)?|video|show|script|session|broadcast|tonight|today|now|later|title|thumbnail|rundown|package|seo|episode)\b|\blivestream|\b(?:do|doing|did|done|going|go|went|run|running|for|the|a|another|this|that|tonight'?s|today'?s|afternoon|morning|evening)\s+(?:a\s+)?live\b(?!\s+(?:with|in|on\s+(?:the\s+)?(?:streets?|block)|there|here|through|like|a\b|my\b|his\b|her\b|their\b|our\b|your\b))/i;

export function asksForLive(texts: Array<string | undefined | null>): boolean {
  return texts.some((t) => LIVE_ASK.test(String(t || '')));
}

/** YouTube marks a video that is live now or scheduled to go live. */
export const isLiveBroadcast = (liveBroadcastContent?: string | null): boolean =>
  /^(?:live|upcoming)$/i.test(String(liveBroadcastContent || ''));

export interface ShortImagePromptInput {
  variant: 'claim' | 'reaction';
  text: string;
  visual: ShortVisual;
  /** Number of subject photos sent first (reference photo 1..n). */
  subjectCount: number;
  /** A host photo is sent last (reaction concept with a host). */
  withHost: boolean;
  aspectRatio?: '16:9' | '9:16';
  logoPosition?: 'top-left' | 'top-right' | 'none';
  live?: boolean;
  colors?: string;
  extra?: string;
}

/** The image prompt of the short look (the one the Dec 11 samples were made with). */
export function buildShortImagePrompt(p: ShortImagePromptInput): string {
  const vertical = p.aspectRatio === '9:16';
  const lines = headlineLines(p.text);
  const quote = (s: string) => `"${s.replace(/"/g, "'")}"`;
  const subjects =
    p.subjectCount > 0
      ? `${p.subjectCount === 1 ? 'Reference photo 1 is' : `Reference photos 1-${p.subjectCount} are`} the real ${p.subjectCount === 1 ? 'person' : 'people'} named in the scene: keep ${p.subjectCount === 1 ? 'his or her' : 'their'} real face (face shape, eyes, nose, skin tone, hair, facial hair, tattoos).`
      : 'Draw only the people the scene names.';
  const side = (left: boolean) => (vertical ? (left ? 'in the LOWER half' : 'in the UPPER half') : left ? 'on the LEFT' : 'on the RIGHT');

  const cast =
    p.variant === 'reaction' && p.withHost
      ? `The channel host (the LAST reference photo, the older man in the bucket hat and sunglasses) is drawn LARGE ${side(true)}, from the chest up, ${p.visual.hostReaction || 'reacting to the story with a shocked, wide-eyed expression'}. Keep his face, hat, sunglasses and chain recognisable; do not copy the photo's pose. ${p.subjectCount ? `The story subject is ${side(false)}, slightly smaller.` : ''}`
      : p.variant === 'reaction'
        ? `The story subject is LARGE ${side(false)} with a strong, readable reaction that fits the story.`
        : `The story subject is LARGE ${side(false)}.`;

  const where = p.variant === 'claim' && !vertical ? `on the LEFT` : vertical ? `in the middle, across the image` : `across the bottom`;
  let headline: string;
  if (!lines.length) headline = 'No words anywhere in the image.';
  else if (lines.length === 1) {
    const words = lines[0].split(/\s+/);
    const hot = words.length > 2 ? words.slice(-2).join(' ') : words[words.length - 1];
    headline = `Headline ${where} in one or two lines: ${quote(lines[0])}, with ${quote(hot)} in bright yellow and the rest white.`;
  } else {
    headline =
      `Headline ${where} in ${lines.length} lines: ` +
      lines.map((l, i) => `line ${i + 1} ${quote(l)} in ${i === lines.length - 1 ? 'bright yellow, bigger' : 'white'}`).join(', ') +
      '.';
  }
  const tag = p.visual.nameTag && lines.length ? ` Small red tag directly above the headline: ${quote(p.visual.nameTag)} in white letters.` : '';

  const corners: string[] = [];
  const logo = p.logoPosition === 'none' ? undefined : p.logoPosition || 'top-right';
  if (logo) corners.push(`the ${logo} corner (a logo goes there)`);
  if (p.live) corners.push(`the ${logo === 'top-left' ? 'top-right' : 'top-left'} corner (a badge goes there)`);
  const keepEmpty = corners.length ? ` Keep ${corners.join(' and ')} empty.` : '';

  return `${p.variant === 'claim' ? 'Concept "the claim"' : 'Concept "the reaction"'}. ${subjects}
${cast}
Scene: ${p.visual.scene || 'a setting that fits the story'}
${headline}${tag}
${p.colors ? `Colors: ${p.colors}.\n` : ''}${p.extra ? `${p.extra}\n` : ''}
${vertical ? '9:16 vertical' : '16:9'} YouTube thumbnail, photographic, bright punchy HDR lighting, sharp faces, rich colour, no murky darkness.
TEXT RULES (most important): the ONLY words in the image are the ones given above, spelled exactly, in a heavy condensed sans-serif (Anton / Bebas style), ALL CAPS, thick black outline and drop shadow.
The headline is HUGE: each line at least 15% of the image height, readable on a phone at 160 pixels wide. No other words, no captions, no signs with extra text except the labels named above. No logo, watermark or badge.${keepEmpty}
SAFETY: real people only from the reference photos, no injuries, no blood, no weapons, no handcuffs on anyone, no invented crime scene, nothing implying guilt beyond "reported".`;
}
