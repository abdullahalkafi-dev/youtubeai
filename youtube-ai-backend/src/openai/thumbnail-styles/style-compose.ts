/**
 * Local (no AI) drawing for the two extra thumbnail styles. Canvas is always 1536x864.
 * The layout picture is kept without words, so rewording or removing words is a free local redraw.
 */
const sharp = require('sharp');
import * as fs from 'fs';
import * as path from 'path';
import type { NewsTag } from './style-plan';

export const STYLE_W = 1536;
export const STYLE_H = 864;
const URBAN_SEAM = 800;
const SPLIT_TOP = 690;
const SPLIT_BOTTOM = 790;
const RED = '#E3121A';

/** Face position as fractions of the photo (0..1). */
export interface FaceBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

const svg = (w: number, h: number, body: string) =>
  Buffer.from(`<svg width="${w}" height="${h}" xmlns="http://www.w3.org/2000/svg">${body}</svg>`);

export function fontPath(file: string): string {
  const built = path.join(__dirname, '..', '..', 'assets', 'fonts', file);
  if (fs.existsSync(built)) return built;
  const source = path.join(process.cwd(), 'src', 'assets', 'fonts', file);
  if (!fs.existsSync(source)) throw new Error(`Bundled thumbnail font is missing: ${file}`);
  return source;
}

/** The part of a w x h photo to keep for a panel of the given shape, centred on the face. */
export function faceCrop(
  w: number,
  h: number,
  panelW: number,
  panelH: number,
  face: FaceBox | undefined,
  faceShare = 0.55,
  faceCentreY = 0.42,
): { left: number; top: number; width: number; height: number } {
  const ratio = panelW / panelH;
  let height = h;
  if (face && face.h > 0.02) height = Math.max((face.h * h) / faceShare, Math.min(h, 240));
  let width = height * ratio;
  if (width > w) {
    width = w;
    height = width / ratio;
  }
  if (height > h) {
    height = h;
    width = height * ratio;
  }
  const cx = face ? (face.x + face.w / 2) * w : w / 2;
  const cy = face ? (face.y + face.h / 2) * h : h * 0.38;
  const clamp = (v: number, max: number) => Math.max(0, Math.min(max, v));
  const outW = Math.max(1, Math.min(w, Math.round(width)));
  const outH = Math.max(1, Math.min(h, Math.round(height)));
  return {
    left: Math.round(clamp(cx - outW / 2, w - outW)),
    top: Math.round(clamp(cy - outH * faceCentreY, h - outH)),
    width: outW,
    height: outH,
  };
}

export async function panel(
  photo: Buffer,
  width: number,
  height: number,
  face?: FaceBox,
  faceShare?: number,
): Promise<Buffer> {
  const flat: Buffer = await sharp(photo).rotate().flatten({ background: '#101014' }).png().toBuffer();
  const meta = await sharp(flat).metadata();
  if (!face)
    return sharp(flat).resize(width, height, { fit: 'cover', position: sharp.strategy.attention }).png().toBuffer();
  const crop = faceCrop(meta.width, meta.height, width, height, face, faceShare);
  return sharp(flat).extract(crop).resize(width, height, { kernel: 'lanczos3' }).sharpen({ sigma: 0.6 }).png().toBuffer();
}

const blank = (background: string) =>
  sharp({ create: { width: STYLE_W, height: STYLE_H, channels: 4, background } });

/** Left face, right subject, straight cut, small cut-out heads over the seam at the bottom. */
export async function urbanLayout(o: {
  left: Buffer;
  leftFace?: FaceBox;
  right: Buffer;
  rightFace?: FaceBox;
  /** Transparent PNG heads. */
  cutouts?: Buffer[];
}): Promise<Buffer> {
  const layers: any[] = [
    { input: await panel(o.left, URBAN_SEAM, STYLE_H, o.leftFace, 0.6), left: 0, top: 0 },
    { input: await panel(o.right, STYLE_W - URBAN_SEAM, STYLE_H, o.rightFace, 0.42), left: URBAN_SEAM, top: 0 },
  ];
  const cutouts = (o.cutouts || []).slice(0, 3);
  const offsets = [[0], [-135, 135], [-250, 0, 250]][cutouts.length - 1] || [];
  for (let i = 0; i < cutouts.length; i++) {
    const resized: Buffer = await sharp(cutouts[i])
      .trim()
      .resize({ height: cutouts.length === 1 ? 400 : 330, width: 340, fit: 'inside' })
      .png()
      .toBuffer();
    const meta = await sharp(resized).metadata();
    const left = Math.max(0, Math.min(STYLE_W - meta.width, Math.round(URBAN_SEAM + offsets[i] - meta.width / 2)));
    layers.push({ input: resized, left, top: STYLE_H - meta.height });
  }
  return blank('#000000').composite(layers).png().toBuffer();
}

/** Two panels split by a slanted white line, with an optional red-framed face box. */
export async function quoteLayout(o: {
  left: Buffer;
  leftFace?: FaceBox;
  right: Buffer;
  rightFace?: FaceBox;
  inset?: Buffer;
  insetFace?: FaceBox;
}): Promise<Buffer> {
  const right = await panel(o.right, STYLE_W - SPLIT_TOP, STYLE_H, o.rightFace, 0.35);
  const left = await panel(o.left, SPLIT_BOTTOM, STYLE_H, o.leftFace, 0.62);
  const mask = svg(
    SPLIT_BOTTOM,
    STYLE_H,
    `<polygon points="0,0 ${SPLIT_TOP},0 ${SPLIT_BOTTOM},${STYLE_H} 0,${STYLE_H}" fill="#fff"/>`,
  );
  const leftCut: Buffer = await sharp(left)
    .ensureAlpha()
    .composite([{ input: mask, blend: 'dest-in' }])
    .png()
    .toBuffer();
  const line = svg(
    STYLE_W,
    STYLE_H,
    `<line x1="${SPLIT_TOP}" y1="-10" x2="${SPLIT_BOTTOM + 2}" y2="${STYLE_H + 10}" stroke="#000" stroke-opacity="0.45" stroke-width="22"/>` +
      `<line x1="${SPLIT_TOP}" y1="-10" x2="${SPLIT_BOTTOM + 2}" y2="${STYLE_H + 10}" stroke="#fff" stroke-width="12"/>`,
  );
  const layers: any[] = [
    { input: right, left: SPLIT_TOP, top: 0 },
    { input: leftCut, left: 0, top: 0 },
    { input: line, left: 0, top: 0 },
  ];
  if (o.inset) {
    const w = 270;
    const h = 320;
    const border = 9;
    const face = await panel(o.inset, w, h, o.insetFace, 0.62);
    const framed: Buffer = await sharp(face)
      .extend({ top: border, bottom: border, left: border, right: border, background: RED })
      .png()
      .toBuffer();
    layers.push({ input: framed, left: SPLIT_TOP - 110, top: 60 });
  }
  return blank('#000000').composite(layers).png().toBuffer();
}

const escapeMarkup = (v: string) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

async function glyphs(text: string, color: string, font: string, file: string) {
  const input: Buffer = await sharp({
    text: {
      text: `<span foreground="${color}">${escapeMarkup(text)}</span>`,
      font,
      fontfile: fontPath(file),
      rgba: true,
      dpi: 300,
    },
  })
    .png()
    .toBuffer();
  const meta = await sharp(input).metadata();
  return { input, w: meta.width as number, h: meta.height as number };
}

/** Soft black shadow behind lettering so it reads on any picture. */
async function shadowOf(letters: Buffer, w: number, h: number): Promise<{ input: Buffer; pad: number }> {
  const pad = 30;
  // two pipelines on purpose: in one, sharp pads after taking the channel and the padding comes out opaque (a black box)
  const padded: Buffer = await sharp(letters)
    .ensureAlpha()
    .extend({ top: pad, bottom: pad, left: pad, right: pad, background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .png()
    .toBuffer();
  const alpha: Buffer = await sharp(padded).extractChannel(3).png().toBuffer();
  const grown: Buffer = await sharp(alpha).blur(7).linear(2.6, 0).png().toBuffer();
  const input: Buffer = await sharp({
    create: { width: w + pad * 2, height: h + pad * 2, channels: 3, background: '#000000' },
  })
    .joinChannel(await sharp(grown).extractChannel(0).png().toBuffer())
    .png()
    .toBuffer();
  return { input, pad };
}

/** White first line, red second line, huge, bottom-left, over a dark fade. */
async function quoteTextLayers(lines: string[], quoted: boolean, maxW: number) {
  const printed = lines.map((l) => l.toUpperCase());
  if (quoted && printed.length) {
    printed[0] = '“' + printed[0];
    printed[printed.length - 1] += '”';
  }
  const rendered = await Promise.all(
    printed.map((l, i) =>
      glyphs(l, i === printed.length - 1 && printed.length > 1 ? RED : '#FFFFFF', 'Montserrat ExtraBold 40', 'Montserrat-ExtraBold.ttf'),
    ),
  );
  const maxLine = printed.length > 1 ? 118 : 140;
  const sized: Array<{ input: Buffer; w: number; h: number }> = [];
  for (const g of rendered) {
    // each line fills the width where it can, without ever growing taller than the cap
    const scale = Math.min(maxW / g.w, maxLine / g.h);
    const w = Math.max(1, Math.round(g.w * scale));
    const h = Math.max(1, Math.round(g.h * scale));
    sized.push({ input: await sharp(g.input).resize(w, h).png().toBuffer(), w, h });
  }
  const gap = 4;
  let y = STYLE_H - 26 - sized.reduce((s, g) => s + g.h, 0) - gap * (sized.length - 1);
  const fadeTop = Math.max(0, y - 130);
  const layers: any[] = [
    {
      input: svg(
        STYLE_W,
        STYLE_H - fadeTop,
        `<defs><linearGradient id="f" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#000" stop-opacity="0"/><stop offset="0.55" stop-color="#000" stop-opacity="0.6"/><stop offset="1" stop-color="#000" stop-opacity="0.88"/></linearGradient></defs><rect width="100%" height="100%" fill="url(#f)"/>`,
      ),
      left: 0,
      top: fadeTop,
    },
  ];
  for (const g of sized) {
    const shadow = await shadowOf(g.input, g.w, g.h);
    layers.push({ input: shadow.input, left: Math.max(0, 34 - shadow.pad), top: Math.max(0, y - shadow.pad + 5) });
    layers.push({ input: g.input, left: 34, top: y });
    y += g.h + gap;
  }
  return layers;
}

/** Red tag over a white bar with black condensed lettering (the "breaking news" look). */
async function newsTextLayers(lines: string[], quoted: boolean, tag: NewsTag, maxW: number) {
  let main = lines.join(' ').toUpperCase();
  if (quoted) main = `“${main}”`;
  const body = await glyphs(main, '#0B0B0B', 'Anton 40', 'Anton-Regular.ttf');
  const scale = Math.min((maxW - 70) / body.w, 120 / body.h);
  const bw = Math.round(body.w * scale);
  const bh = Math.round(body.h * scale);
  const bodyImg: Buffer = await sharp(body.input).resize(bw, bh).png().toBuffer();
  const label = await glyphs(tag, '#FFFFFF', 'Montserrat ExtraBold 11', 'Montserrat-ExtraBold.ttf');
  const barW = bw + 66;
  const barH = bh + 40;
  const barTop = STYLE_H - barH - 26;
  const tagW = label.w + 36;
  const tagH = label.h + 24;
  return [
    { input: svg(barW, barH, `<rect width="100%" height="100%" fill="#fff"/><rect width="14" height="100%" fill="${RED}"/>`), left: 26, top: barTop },
    { input: svg(tagW, tagH, `<rect width="100%" height="100%" fill="${RED}"/>`), left: 26, top: barTop - tagH },
    { input: label.input, left: 44, top: barTop - tagH + 12 },
    { input: bodyImg, left: 26 + 40, top: barTop + 20 },
  ];
}

export async function drawStyleText(
  base: Buffer,
  o: { lines: string[]; quoted?: boolean; tag?: NewsTag; leaveHostRoom?: boolean },
): Promise<Buffer> {
  const lines = o.lines.map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return base;
  const canvas: Buffer = await sharp(base).resize(STYLE_W, STYLE_H, { fit: 'cover' }).png().toBuffer();
  const maxW = Math.round(STYLE_W * (o.leaveHostRoom ? 0.66 : 0.95));
  const layers = o.tag
    ? await newsTextLayers(lines, !!o.quoted, o.tag, maxW)
    : await quoteTextLayers(lines, !!o.quoted, maxW);
  return sharp(canvas).composite(layers).png().toBuffer();
}
