import { SkillRegistry } from '../skills/skill-registry';
import {
  CREATIVE_CONTRACT,
  PACKAGE_PROMPT,
  SCRIPT_PROMPT,
  THUMBNAIL_MARKDOWN,
} from './studio.prompts';
import { CHAT_SYSTEM_PROMPT } from '../../openai/prompts/chat';
import { TITLE_CLARITY_RULE, THUMBNAIL_HEADLINE_RULE } from '../../openai/prompts/title-rules';

/**
 * Every place that writes a title must carry the same rule, and the chat thumbnail block must
 * ask for text that names the incident. The script prompt must keep its own parts untouched.
 */
describe('title and thumbnail wording is shared everywhere it matters', () => {
  const registry = new (SkillRegistry as any)(
    ...Array.from({ length: 11 }, () => ({})),
  ) as SkillRegistry;
  const prompt = (category: string) =>
    (registry as any).get(category).buildSystemPrompt({ name: 'Channel' }, {}) +
    '\n' +
    ((registry as any).get(category).getFormatInstructions?.() || '');

  it('package, SEO and general chat skills carry the title rule', () => {
    expect(prompt('package')).toContain(TITLE_CLARITY_RULE);
    expect(prompt('seo')).toContain(TITLE_CLARITY_RULE);
    expect(prompt('general')).toContain(TITLE_CLARITY_RULE);
  });

  it('the chat system prompt no longer teaches vague, lesson-style titles', () => {
    expect(CHAT_SYSTEM_PROMPT).toContain(TITLE_CLARITY_RULE);
    expect(CHAT_SYSTEM_PROMPT).not.toMatch(/Brutal, Dark, Shocking/);
    expect(CHAT_SYSTEM_PROMPT).not.toMatch(/End with a question or consequence/);
  });

  it('the chat thumbnail block and the studio package carry the thumbnail text rule', () => {
    expect(THUMBNAIL_MARKDOWN).toContain(THUMBNAIL_HEADLINE_RULE);
    expect(PACKAGE_PROMPT).toContain(TITLE_CLARITY_RULE);
    expect(PACKAGE_PROMPT).toContain(THUMBNAIL_HEADLINE_RULE);
  });

  /** The prompts of a THUMBNAIL_LOOK, loaded fresh. */
  const withLook = (look: 'classic' | 'short') => {
    const saved = process.env.THUMBNAIL_LOOK;
    process.env.THUMBNAIL_LOOK = look;
    let out: any;
    jest.isolateModules(() => {
      out = { ...require('./studio.prompts'), ...require('../../openai/prompts/title-rules') };
    });
    if (saved === undefined) delete process.env.THUMBNAIL_LOOK;
    else process.env.THUMBNAIL_LOOK = saved;
    return out;
  };

  it('classic look: three lines that name the incident, as before Dec 11 2026', () => {
    const p = withLook('classic');
    expect(p.THUMBNAIL_MARKDOWN).toMatch(/Names the incident/);
    expect(p.CREATIVE_CONTRACT).not.toMatch(/no topic labels/);
    expect(p.CREATIVE_CONTRACT).not.toMatch(/adding something the title does not say/);
    expect(p.CREATIVE_CONTRACT).toMatch(/three full lines, about 9-14 words in all/);
    expect(p.CREATIVE_CONTRACT).toMatch(/holding back ONE thing/);
    expect(p.THUMBNAIL_HEADLINE_RULE).toMatch(/CURIOSITY RULE/);
    expect(p.THUMBNAIL_HEADLINE_RULE).toMatch(/never states the outcome/);
    expect(p.THUMBNAIL_HEADLINE_RULE).toContain('keep all three lines');
    expect(p.THUMBNAIL_HEADLINE_RULE).toContain("LIL DURK / OFFERS PUBLISHING FOR BAIL / MOM'S HOME AT STAKE");
    expect(p.CREATIVE_CONTRACT).toMatch(/host photo is fixed/);
  });

  it('short look: 2-5 words, the name on a tag, curiosity kept, stock questions banned', () => {
    const p = withLook('short');
    expect(p.CREATIVE_CONTRACT).not.toMatch(/three full lines|9-14 words/);
    expect(p.CREATIVE_CONTRACT).toMatch(/holding back ONE thing/);
    expect(p.THUMBNAIL_HEADLINE_RULE).toMatch(/2 to 5 words/);
    expect(p.THUMBNAIL_HEADLINE_RULE).toMatch(/CURIOSITY RULE/);
    expect(p.THUMBNAIL_HEADLINE_RULE).toMatch(/never state the outcome/);
    expect(p.THUMBNAIL_HEADLINE_RULE).toContain('WHAT HAPPENS NEXT?');
    expect(p.THUMBNAIL_MARKDOWN).toContain('- Name tag:');
    expect(p.THUMBNAIL_MARKDOWN).toContain(p.THUMBNAIL_HEADLINE_RULE);
  });

  it('the script prompt keeps its own instructions', () => {
    const tail = SCRIPT_PROMPT.slice(CREATIVE_CONTRACT.length);
    expect(tail).toMatchSnapshot();
    expect(SCRIPT_PROMPT).toMatch(/Spoken delivery: natural clauses/);
    expect(SCRIPT_PROMPT).not.toContain(TITLE_CLARITY_RULE);
  });
});
