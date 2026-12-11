import { createHash } from 'crypto';
import {
  SHORT_CONCEPTS_SWAPS,
  SHORT_CONTRACT_SWAPS,
  SHORT_PACKAGE_SWAPS,
  asksForLive,
  buildShortImagePrompt,
  chosenHostFile,
  headlineLines,
  isLiveBroadcast,
  reactionHostFor,
  readShortVisual,
  REACTION_HOSTS,
} from './thumbnail-look';

const sha = (s: unknown) => createHash('sha256').update(String(s)).digest('hex');

/** Every prompt string as it was before the switch existed (taken from commit 3c6be07, Dec 11 2026). */
const CLASSIC: Record<string, string> = {
  CREATIVE_CONTRACT: '00dec19f07b70a73fd55bc0b799ff634790d5bb3ff3966a74d72b37a8c3cd478',
  PLAN_PROMPT: '5091860713e899c9b428be0e88ebc8a7f0cbac94ac74a42154339b94f0d74b96',
  SCRIPT_PROMPT: '03b05e9979d6d0c9ddeee0b0273f06a4f891cb84821124118bf7894aa6d369b5',
  PACKAGE_PROMPT: 'de2099a95e3aaebe5d696ccd723167e5f3e3b19001e78a2278fce805998f00d8',
  REVIEW_PROMPT: '927495818ce0b1fc1c21410f27bc238ad2ddcb1a2bd6b37c2f29dff165892904',
  THUMBNAIL_IMAGES_ARE_AUTOMATIC: 'e2798da3eb54ff8286f81611e4e54c7ec0efde1b56546f0c1aadb96f607ac05a',
  THUMBNAIL_MARKDOWN: '9257cb64bc69e1612c0ca0768625a70a0005172ee9045055674b3b7d1e46451f',
  TITLE_CLARITY_RULE: '7e46d879ec02748205a8536e9a2a2e58e4d28cead9fea537326a1953cda2840e',
  THUMBNAIL_HEADLINE_RULE: '3c0170ad95927a6de7b891a985637f3e1d71468426fd20e7dcb5036970cbfd74',
  THUMBNAIL_PROMPT_VERSION: '3e8286044388886ee0875bb280f40fc655f55c2016794d6eee8a6012f9555f29',
  THUMBNAIL_SYSTEM_PROMPT: '7f3251a6f545013725e2c1e9b457b5228950a6cc74db1e8c5d76bd1c6d6ac9c3',
  CHAT_PROMPT_VERSION: '53729ef595549a940654895c730742398f2694261dfb690d403e4cb92d77565a',
  CHAT_SYSTEM_PROMPT: 'a59942e34311753535205b495cf0a00f1f06c3de49ed67d9e8ffb3598234ff82',
};

function loadPrompts(look: string | undefined): Record<string, string> {
  const saved = process.env.THUMBNAIL_LOOK;
  if (look === undefined) delete process.env.THUMBNAIL_LOOK;
  else process.env.THUMBNAIL_LOOK = look;
  let out: Record<string, string> = {};
  jest.isolateModules(() => {
    const all = {
      ...require('../../chat/studio/studio.prompts'),
      ...require('./title-rules'),
      ...require('./thumbnails'),
      ...require('./chat'),
    };
    out = Object.fromEntries(Object.entries(all).filter(([, v]) => typeof v === 'string')) as Record<string, string>;
  });
  if (saved === undefined) delete process.env.THUMBNAIL_LOOK;
  else process.env.THUMBNAIL_LOOK = saved;
  return out;
}

describe('THUMBNAIL_LOOK switch', () => {
  it('classic gives every prompt exactly as it was', () => {
    const prompts = loadPrompts('classic');
    for (const [name, hash] of Object.entries(CLASSIC)) expect([name, sha(prompts[name])]).toEqual([name, hash]);
  });

  it('short is the default and changes only the thumbnail prompts', () => {
    const prompts = loadPrompts(undefined);
    const changed = Object.keys(CLASSIC).filter((k) => sha(prompts[k]) !== CLASSIC[k]).sort();
    expect(changed).toEqual(
      [
        'CHAT_SYSTEM_PROMPT',
        'CREATIVE_CONTRACT',
        'PACKAGE_PROMPT',
        'PLAN_PROMPT',
        'SCRIPT_PROMPT',
        'THUMBNAIL_HEADLINE_RULE',
        'THUMBNAIL_MARKDOWN',
        'THUMBNAIL_PROMPT_VERSION',
        'THUMBNAIL_SYSTEM_PROMPT',
      ].sort(),
    );
    expect(prompts.THUMBNAIL_HEADLINE_RULE).toMatch(/^THUMBNAIL TEXT IS SHORT AND HUGE/);
    expect(prompts.THUMBNAIL_MARKDOWN).toContain('- Name tag:');
    expect(prompts.THUMBNAIL_MARKDOWN).toContain('- Host reaction:');
    expect(prompts.CHAT_SYSTEM_PROMPT).toContain('- Host reaction:');
    for (const p of [prompts.THUMBNAIL_MARKDOWN, prompts.CREATIVE_CONTRACT, prompts.PACKAGE_PROMPT, prompts.THUMBNAIL_SYSTEM_PROMPT]) {
      expect(p).not.toMatch(/three full lines|9-14 words|three-line/i);
    }
  });

  it('every short-look passage is found in the classic prompt it replaces', () => {
    const classic = loadPrompts('classic');
    for (const [from] of SHORT_CONTRACT_SWAPS) expect(classic.CREATIVE_CONTRACT).toContain(from);
    for (const [from] of SHORT_PACKAGE_SWAPS) expect(classic.PACKAGE_PROMPT).toContain(from);
    for (const [from] of SHORT_CONCEPTS_SWAPS) expect(classic.THUMBNAIL_SYSTEM_PROMPT).toContain(from);
  });
});

describe('short look helpers', () => {
  it('reads the name tag and host reaction out of the visual', () => {
    const v = readShortVisual(
      '- People: Lil Durk\n- Name tag: Lil Durk\n- Host reaction: pointing at Lil Durk, shocked\n- Emotion: serious\n- Action & setting: jail door with bars',
    );
    expect(v.nameTag).toBe('LIL DURK');
    expect(v.hostReaction).toBe('pointing at Lil Durk, shocked');
    expect(v.scene).toBe('- People: Lil Durk\n- Emotion: serious\n- Action & setting: jail door with bars');
    expect(readShortVisual('- **Name tag:** none\n- Emotion: calm').nameTag).toBeUndefined();
  });

  it('splits headlines', () => {
    expect(headlineLines('FEDS AT THE / MANSION?')).toEqual(['FEDS AT THE', 'MANSION?']);
    expect(headlineLines('STILL NOT HOME')).toEqual(['STILL NOT HOME']);
  });

  it('knows a live-video ask from everyday "live"', () => {
    for (const yes of [
      'I want to do a live video on Sauce Walka',
      'Sauce Walker got arrested. And I want to do a live video stream on Sauce Walker.',
      "I'm doing a live tonight",
      'rewrite this for live that I\'m getting ready to do now',
      'generate me a thumbnail for this live stream and make sure you put live stream on it',
      'write me a live script for this',
      "I'm doing the live on yellow buses appeal",
      'I want to write a afternoon live video stream for my YouTube',
      'going live at 9',
    ])
      expect([yes, asksForLive([yes])]).toEqual([yes, true]);
    for (const no of [
      'Thirty years is a long time to live with somebody missing.',
      'People live there. Families live there.',
      'to live a more pampered lifestyle behind bars',
      'you just live for the moment',
      'can I live with what happens next?',
      'learn how to live through uncertainty',
      'give me a thumbnail for this video about Lil Durk',
    ])
      expect([no, asksForLive([no])]).toEqual([no, false]);
    expect(isLiveBroadcast('live')).toBe(true);
    expect(isLiveBroadcast('upcoming')).toBe(true);
    expect(isLiveBroadcast('none')).toBe(false);
  });

  it('rotates the reaction host and honours a host the client picked', () => {
    expect(REACTION_HOSTS).toContain(reactionHostFor('abc'));
    expect(reactionHostFor('abc')).toBe(reactionHostFor('abc'));
    expect(new Set(['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7', 'm8'].map(reactionHostFor)).size).toBeGreaterThan(1);
    expect(chosenHostFile('host_3')).toBe('host_3.png');
    expect(chosenHostFile('host_3.png')).toBe('host_3.png');
    expect(chosenHostFile('default')).toBeUndefined();
    expect(chosenHostFile('none')).toBeUndefined();
  });

  it('builds the claim and reaction prompts like the approved samples', () => {
    const claim = buildShortImagePrompt({
      variant: 'claim',
      text: 'FEDS AT THE / MANSION?',
      visual: readShortVisual('- Name tag: SAUCE WALKA\n- Action & setting: mansion at night, police lights'),
      subjectCount: 1,
      withHost: false,
      live: true,
    });
    expect(claim).toContain('line 1 "FEDS AT THE" in white, line 2 "MANSION?" in bright yellow, bigger');
    expect(claim).toContain('Small red tag directly above the headline: "SAUCE WALKA"');
    expect(claim).toContain('Keep the top-right corner (a logo goes there) and the top-left corner (a badge goes there) empty.');
    expect(claim).not.toContain('channel host');

    const reaction = buildShortImagePrompt({
      variant: 'reaction',
      text: 'STILL NOT HOME',
      visual: readShortVisual('- Host reaction: pointing at Lil Durk, shocked\n- Action & setting: jail door'),
      subjectCount: 1,
      withHost: true,
    });
    expect(reaction).toContain('LAST reference photo');
    expect(reaction).toContain('pointing at Lil Durk, shocked');
    expect(reaction).toContain('"STILL NOT HOME", with "NOT HOME" in bright yellow');
    expect(reaction).not.toContain('badge goes there');
  });
});
