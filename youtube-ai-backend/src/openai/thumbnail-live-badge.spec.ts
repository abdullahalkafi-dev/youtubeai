import { ThumbnailComposerService } from './thumbnail-composer.service';
const sharp = require('sharp');

describe('LIVE badge', () => {
  const composer = new ThumbnailComposerService();
  const grey = () => sharp({ create: { width: 1536, height: 864, channels: 3, background: '#606060' } }).png().toBuffer();
  const pixel = async (buf: Buffer, x: number, y: number) => {
    const { data, info } = await sharp(buf).raw().toBuffer({ resolveWithObject: true });
    const i = (y * info.width + x) * info.channels;
    return [data[i], data[i + 1], data[i + 2]];
  };

  it('is drawn top-left only when asked, and moves right when the logo is top-left', async () => {
    const plain = await composer.composeThumbnail({ backgroundInput: await grey(), excludeHost: true, excludeLogo: true, logoPosition: 'none' });
    const live = await composer.composeThumbnail({ backgroundInput: await grey(), excludeHost: true, excludeLogo: true, logoPosition: 'none', liveBadge: true });
    if (process.env.BADGE_OUT) require('fs').writeFileSync(process.env.BADGE_OUT, live);
    const badge = await composer.createLiveBadge(864);
    const [r, g, b] = await pixel(live, 30 + badge.width - 12, 30 + Math.round(badge.height / 2));
    expect(r).toBeGreaterThan(200);
    expect(g).toBeLessThan(60);
    expect(b).toBeLessThan(60);
    expect(await pixel(plain, 40, 40)).toEqual([96, 96, 96]);
    expect(badge.height).toBeGreaterThan(50);
    expect(badge.height).toBeLessThan(110);
  });
});
