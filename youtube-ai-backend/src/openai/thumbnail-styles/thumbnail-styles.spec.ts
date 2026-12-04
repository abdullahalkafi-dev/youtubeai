import { FALLBACK_SCENE, isRealQuote, parseStylePlan, safeScene, stripSlurs, twoLines } from './style-plan';
import { drawStyleText, faceCrop, quoteLayout, urbanLayout } from './style-compose';
const sharp = require('sharp');

const input = {
  videoTitle: 'Yella Beezy sentenced',
  headline: 'YELLA BEEZY / THE VERDICT / WHAT HAPPENS NOW?',
  people: [{ name: 'Yella Beezy' }, { name: 'Boosie' }, { name: 'DJ Vlad' }],
};

const solid = (w: number, h: number, background: string) =>
  sharp({ create: { width: w, height: h, channels: 3, background } }).png().toBuffer();

describe('extra thumbnail style rules', () => {
  it('removes slurs, including censored spellings, and keeps normal words', () => {
    for (const bad of ['nigga', 'n*gga', 'N*GGA', 'niggas', 'nigger', 'n!gga']) {
      expect(stripSlurs(`that ${bad} lied`)).toBe('that lied');
    }
    expect(stripSlurs('a night in Nigeria, he snitched')).toBe('a night in Nigeria, he snitched');
  });

  it('keeps bold scenes (jail, court, jumpsuit) and drops staged violence', () => {
    const jail = 'Yella Beezy in an orange jumpsuit sitting alone in a jail cell, crying.';
    expect(safeScene(jail)).toBe(jail);
    expect(safeScene(`${jail} Three men point guns at his head.`)).toBe(jail);
    expect(safeScene('Boosie beating DJ Vlad in the studio.')).toBe(FALLBACK_SCENE);
    expect(safeScene('A bloody face with a bandage.')).toBe(FALLBACK_SCENE);
    expect(safeScene('A close-up shot of a police escort outside court.')).toContain('close-up shot');
  });

  it('drops layout orders and the cautious wording of the default concepts', () => {
    const jail = 'Yella Beezy breaking down behind bars in an orange jumpsuit.';
    expect(safeScene(`${jail} Split composition divided by a slanted white line. Preserve the verified photo expression.`)).toBe(jail);
  });

  it('quotes only words that are really in the supplied material', () => {
    expect(isRealQuote(['I never knew', 'my son free'], 'He said: "I never knew my son free."')).toBe(true);
    expect(isRealQuote(['They want', 'me dead'], 'He talked about the trial.')).toBe(false);
  });

  it('splits any headline into two upper-case lines', () => {
    expect(twoLines('Worse / than death')).toEqual(['WORSE', 'THAN DEATH']);
    expect(twoLines('Yella Beezy got life today')).toHaveLength(2);
    expect(twoLines('"free"')).toEqual(['FREE']);
  });

  it('forces the model answer into the rules', () => {
    const plan = parseStylePlan(
      JSON.stringify({
        lead: 'boosie',
        second: 'Somebody Else',
        extras: ['DJ Vlad', 'Boosie', 'Nobody'],
        scene: 'Boosie holding a gun to a man.',
        lines: ['They want me', 'dead n*gga'],
        quoted: true,
        tag: 'SHOCKING',
        inset: 'Boosie',
      }),
      input,
      'nothing like it was said',
    );
    expect(plan.lead).toBe('Boosie');
    expect(plan.second).toBe('Yella Beezy');
    expect(plan.extras).toEqual(['DJ Vlad']);
    expect(plan.scene).toBe(FALLBACK_SCENE);
    expect(plan.lines).toEqual(['THEY WANT ME', 'DEAD']);
    expect(plan.quoted).toBe(false);
    expect(plan.tag).toBeUndefined();
    expect(plan.inset).toBeUndefined();
  });

  it('still gives a usable plan when the model answer is rubbish', () => {
    const plan = parseStylePlan('sorry', input, '');
    expect(plan.lead).toBe('Yella Beezy');
    expect(plan.second).toBe('Boosie');
    expect(plan.lines.length).toBeGreaterThan(0);
    expect(plan.scene).toBe(FALLBACK_SCENE);
  });
});

describe('extra thumbnail style drawing', () => {
  it('keeps the crop inside the photo, centred on the face', () => {
    const crop = faceCrop(1000, 1500, 800, 864, { x: 0.8, y: 0.05, w: 0.2, h: 0.2 });
    expect(crop.left + crop.width).toBeLessThanOrEqual(1000);
    expect(crop.top).toBeGreaterThanOrEqual(0);
    expect(crop.width / crop.height).toBeCloseTo(800 / 864, 1);
    const tiny = faceCrop(200, 200, 800, 864, { x: 0.4, y: 0.4, w: 0.1, h: 0.1 });
    expect(tiny.width).toBeLessThanOrEqual(200);
    expect(tiny.height).toBeLessThanOrEqual(200);
  });

  it('draws both layouts and the words at 1536x864', async () => {
    const red = await solid(900, 900, '#aa3333');
    const blue = await solid(600, 900, '#3333aa');
    const head = await sharp({ create: { width: 400, height: 400, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
      .composite([{ input: await solid(200, 250, '#33aa33'), left: 100, top: 100 }])
      .png()
      .toBuffer();
    const urban = await urbanLayout({ left: red, right: blue, cutouts: [head, head, head] });
    const split = await quoteLayout({ left: red, right: blue, inset: blue });
    for (const image of [urban, split]) {
      const meta = await sharp(image).metadata();
      expect([meta.width, meta.height]).toEqual([1536, 864]);
    }
    const quoted = await drawStyleText(split, { lines: ['I TOLD', 'YOU..'], quoted: true });
    const news = await drawStyleText(split, { lines: ['FREDDY WAS WITH ME!'], tag: 'EXCLUSIVE' });
    expect(quoted.equals(split)).toBe(false);
    expect(news.equals(quoted)).toBe(false);
    expect(await drawStyleText(split, { lines: [] })).toBe(split);
  });
});
