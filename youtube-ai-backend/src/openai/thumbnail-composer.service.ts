import { Injectable, Logger } from '@nestjs/common';
const sharp = require('sharp');
import * as fs from 'fs';
import * as path from 'path';

export interface OverlayOptions {
  input: Buffer | string;
  top?: number;
  left?: number;
}

export interface ComposeThumbnailOptions {
  backgroundInput: Buffer | string; // Buffer or image URL/path
  selectedHostImage?: string | 'none'; // Filename from unique_images e.g. "host_1.png", or 'none'
  hostPosition?: 'left' | 'right';
  hostImageBuffer?: Buffer;
  customHostBuffer?: Buffer;
  excludeHost?: boolean;
  logoPosition?: 'top-left' | 'top-right' | 'none';
  customLogoBuffer?: Buffer;
  excludeLogo?: boolean;
  aspectRatio?: '16:9' | '9:16';
  width?: number;
  height?: number;
  /** Short look only: a red LIVE badge in the top corner the logo does not use. The classic look never sets it. */
  liveBadge?: boolean;
}

@Injectable()
export class ThumbnailComposerService {
  private readonly logger = new Logger(ThumbnailComposerService.name);
  private readonly defaultWidth = 1536;
  private readonly defaultHeight = 864;

  /**
   * Main composition entry point using Sharp.
   */
  async composeThumbnail(options: ComposeThumbnailOptions): Promise<Buffer> {
    // 1. Prepare Base Background Canvas
    let baseBuffer: Buffer | undefined;
    if (Buffer.isBuffer(options.backgroundInput)) {
      baseBuffer = options.backgroundInput;
    } else if (typeof options.backgroundInput === 'string' && options.backgroundInput.startsWith('data:image/')) {
      const base64Data = options.backgroundInput.replace(/^data:image\/\w+;base64,/, '');
      baseBuffer = Buffer.from(base64Data, 'base64');
    } else if (typeof options.backgroundInput === 'string' && options.backgroundInput.startsWith('/api/assets/')) {
      // Local runtime asset resolution (/api/assets/generated/..., /api/assets/unique-images/..., etc.)
      const rawRelPath = options.backgroundInput.replace(/^\/api\/assets\//, '');
      // Normalize folder names to match disk paths (unique-images -> unique_images, logos -> logo)
      const normalizedRelPath = rawRelPath
        .replace(/^unique-images\//, 'unique_images/')
        .replace(/^logos\//, 'logo/');

      const candidatePaths = [
        path.join(process.cwd(), 'src', 'assets', normalizedRelPath),
        path.join(process.cwd(), 'youtube-ai-backend', 'src', 'assets', normalizedRelPath),
        path.join(__dirname, '..', 'assets', normalizedRelPath),
        path.join(process.cwd(), 'src', 'assets', rawRelPath),
        path.join(process.cwd(), 'youtube-ai-backend', 'src', 'assets', rawRelPath),
        path.join(__dirname, '..', 'assets', rawRelPath),
      ];
      for (const cp of candidatePaths) {
        if (fs.existsSync(cp)) {
          baseBuffer = fs.readFileSync(cp);
          break;
        }
      }
      if (!baseBuffer) {
        try {
          const port = process.env.PORT || 3001;
          baseBuffer = await this.fetchBufferFromUrl(`http://localhost:${port}${options.backgroundInput}`);
        } catch (e: any) {
          this.logger.warn(`Failed to resolve local asset path ${options.backgroundInput}: ${e.message}`);
        }
      }
    } else if (typeof options.backgroundInput === 'string' && options.backgroundInput.startsWith('http')) {
      baseBuffer = await this.fetchBufferFromUrl(options.backgroundInput);
    } else if (typeof options.backgroundInput === 'string' && fs.existsSync(options.backgroundInput)) {
      baseBuffer = fs.readFileSync(options.backgroundInput);
    } else if (typeof options.backgroundInput === 'string' && options.backgroundInput.trim().length > 100) {
      const cleanB64 = options.backgroundInput.trim().replace(/^data:image\/\w+;base64,/, '');
      baseBuffer = Buffer.from(cleanB64, 'base64');
    }

    if (!baseBuffer) {
      // Fallback dark gradient canvas
      const fallbackW = options.width || (options.aspectRatio === '9:16' ? 864 : 1536);
      const fallbackH = options.height || (options.aspectRatio === '9:16' ? 1536 : 864);
      baseBuffer = await sharp({
        create: {
          width: fallbackW,
          height: fallbackH,
          channels: 4,
          background: { r: 15, g: 17, b: 23, alpha: 1 },
        },
      })
        .png()
        .toBuffer();
    }

    // Inspect native input metadata to match dimensions dynamically without unnecessary downscaling
    let bgWidth = options.width;
    let bgHeight = options.height;
    try {
      const metadata = await sharp(baseBuffer).metadata();
      if (!bgWidth && metadata.width) bgWidth = metadata.width;
      if (!bgHeight && metadata.height) bgHeight = metadata.height;
    } catch { /* use fallbacks */ }

    const isVertical = Boolean(options.aspectRatio === '9:16' || (bgHeight && bgWidth && bgHeight > bgWidth));
    const width = bgWidth || (isVertical ? 864 : this.defaultWidth);
    const height = bgHeight || (isVertical ? 1536 : this.defaultHeight);

    // Resize background to target resolution preserving aspect ratio
    let canvas = sharp(baseBuffer).resize(width, height, { fit: 'cover', position: 'north' });

    const compositeLayers: OverlayOptions[] = [];

    // 2. Process Host Photo (Preserve face 100% exact, no AI touch)
    const hostBuffer = await this.resolveHostBuffer(options);
    if (hostBuffer) {
      try {
        const hostLayers = await this.createHostOverlay(
          hostBuffer,
          width,
          height,
          isVertical,
          options.hostPosition || 'right',
        );
        compositeLayers.push(...hostLayers);
      } catch (err: any) {
        this.logger.warn(`Failed to composite host photo overlay: ${err.message}`);
      }
    }

    // 3. Process Logo (Preserve logo 100% exact, Top-Right / Top-Left)
    const logoPos = options.logoPosition || 'top-right';
    if (logoPos !== 'none' && !options.excludeLogo) {
      try {
        const logoBuffer = await this.resolveLogoBuffer(options);
        if (logoBuffer) {
          const logoOverlays = await this.createLogoOverlay(logoBuffer, logoPos, width, height, isVertical);
          if (logoOverlays && logoOverlays.length > 0) {
            compositeLayers.push(...logoOverlays);
          }
        }
      } catch (err: any) {
        this.logger.warn(`Failed to composite logo overlay: ${err.message}`);
      }
    }

    // 4. LIVE badge (short look, live videos only), in the top corner the logo does not use
    if (options.liveBadge) {
      try {
        const badge = await this.createLiveBadge(height, isVertical);
        const margin = Math.round(Math.min(width, height) * 0.035);
        const logoLeft = logoPos === 'top-left' && !options.excludeLogo;
        compositeLayers.push({ input: badge.input, top: margin, left: logoLeft ? width - badge.width - margin : margin });
      } catch (err: any) {
        this.logger.warn(`Failed to draw the LIVE badge: ${err.message}`);
      }
    }

    // 5. Final Composite & Render Output Buffer
    return canvas.composite(compositeLayers).png().toBuffer();
  }

  /** A red rounded "● LIVE" badge drawn with the bundled font (the container has no system fonts). */
  async createLiveBadge(canvasHeight: number, isVertical = false): Promise<{ input: Buffer; width: number; height: number }> {
    const fontfile = path.join(__dirname, '..', 'assets', 'fonts', 'Anton-Regular.ttf');
    const sourceFont = path.join(process.cwd(), 'src', 'assets', 'fonts', 'Anton-Regular.ttf');
    const font = fs.existsSync(fontfile) ? fontfile : sourceFont;
    const size = Math.round(canvasHeight * (isVertical ? 0.03 : 0.056));
    const glyphs = await sharp({
      text: { text: '<span foreground="#FFFFFF">LIVE</span>', font: 'Anton ' + size, fontfile: font, rgba: true },
    })
      .png()
      .toBuffer();
    const meta = await sharp(glyphs).metadata();
    const gw = meta.width || size * 2;
    const gh = meta.height || size;
    const padX = Math.round(gh * 0.55);
    const padY = Math.round(gh * 0.32);
    const dot = Math.round(gh * 0.42);
    const gap = Math.round(gh * 0.3);
    const w = padX * 2 + dot + gap + gw;
    const h = padY * 2 + gh;
    const r = Math.round(h * 0.18);
    const plate = Buffer.from(
      `<svg width="${w}" height="${h}" xmlns="http://www.w3.org/2000/svg">` +
        `<rect x="1" y="1" width="${w - 2}" height="${h - 2}" rx="${r}" ry="${r}" fill="#E50914" stroke="#FFFFFF" stroke-width="${Math.max(2, Math.round(h * 0.05))}"/>` +
        `<circle cx="${padX + dot / 2}" cy="${h / 2}" r="${dot / 2}" fill="#FFFFFF"/></svg>`,
    );
    const input = await sharp(plate).composite([{ input: glyphs, left: padX + dot + gap, top: padY }]).png().toBuffer();
    return { input, width: w, height: h };
  }

  /** Render exact text locally; the scene model never owns the headline. */
  async composeStudioThumbnail(options: {
    backgroundInput: string | Buffer; text: string; textSide: 'left' | 'right'; aspectRatio: '16:9' | '9:16';
    excludeHost?: boolean; excludeLogo?: boolean; compact?: boolean; colors?: string;
    /** Optional pass-throughs so the safety fallback keeps the host photo and logo choices of the normal path. */
    selectedHostImage?: string; customHostBuffer?: Buffer; logoPosition?: 'top-left' | 'top-right' | 'none';
    tag?: string; label?: string;
    /** False when the image model already drew the headline: only overlays are added. */
    renderHeadline?: boolean;
  }): Promise<{ buffer: Buffer; issues: string[] }> {
    const vertical = options.aspectRatio === '9:16';
    const width = vertical ? 864 : 1536, height = vertical ? 1536 : 864;
    const margin = Math.round(width * .035);
    const boxWidth = Math.round(width * (vertical ? .9 : options.compact ? .55 : .48));
    let boxHeight = Math.round(height * (vertical ? .34 : .62));
    const fontfile = path.join(__dirname, '..', 'assets', 'fonts', 'Anton-Regular.ttf');
    const sourceFont = path.join(process.cwd(), 'src', 'assets', 'fonts', 'Anton-Regular.ttf');
    const font = fs.existsSync(fontfile) ? fontfile : sourceFont;
    if (!fs.existsSync(font)) throw new Error('Bundled thumbnail font is missing');
    const escape = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const text = options.text.trim();
    if (!text) throw new Error('Headline is required');
    // Small chips: a red tag above the headline and a dark disclosure label in the corner.
    const chip = async (value: string, background: string, size: number) => {
      const glyphs = await sharp({ text: { text: '<span foreground="#FFFFFF">' + escape(value.toUpperCase().slice(0, 28)) + '</span>', font: 'Anton ' + size, fontfile: font, rgba: true } }).png().toBuffer();
      const meta = await sharp(glyphs).metadata();
      const padX = Math.round(size * .6), padY = Math.round(size * .3);
      const w = (meta.width || 1) + padX * 2, h = (meta.height || 1) + padY * 2;
      const plate = await sharp({ create: { width: w, height: h, channels: 4, background } }).png().toBuffer();
      return { input: await sharp(plate).composite([{ input: glyphs, left: padX, top: padY }]).png().toBuffer(), width: w, height: h };
    };
    if (options.renderHeadline === false) {
      // The AI drew the headline (and any tag); add logo, host and the disclosure label only.
      const base = await this.composeThumbnail({ backgroundInput: options.backgroundInput, width, height, aspectRatio: options.aspectRatio, excludeHost: options.excludeHost, excludeLogo: options.excludeLogo, logoPosition: options.excludeLogo ? 'none' : (options.logoPosition || 'top-right'), selectedHostImage: options.selectedHostImage, customHostBuffer: options.customHostBuffer });
      const label = options.label?.trim() ? await chip(options.label.trim(), 'rgba(0,0,0,0.72)', vertical ? 30 : 24) : null;
      return {
        buffer: label ? await sharp(base).composite([{ input: label.input, left: margin, top: height - margin - label.height }]).png().toBuffer() : base,
        issues: [],
      };
    }
    const tagChip = options.tag?.trim() ? await chip(options.tag.trim(), '#D01010', vertical ? 40 : 34) : null;
    const labelChip = options.label?.trim() ? await chip(options.label.trim(), 'rgba(0,0,0,0.72)', vertical ? 30 : 24) : null;
    const tagSpace = tagChip ? tagChip.height + 14 : 0;
    boxHeight -= tagSpace;
    const lines = text.split(/\n|\s+\/\s+/);
    const accent = /\bred\b|#ff0000|#e[0-9a-f]{5}/i.test(options.colors || '') ? '#FF2020' : '#FFE600';
    // Each line is sized to fit the box, with a true black outline and a soft shadow so it stays readable on any picture.
    const stack = await this.renderHeadlineStack(lines, accent, boxWidth - 24, boxHeight - 24, font);
    const issues: string[] = [];
    if (stack.overflow || text.length / Math.max(1, text.split(/\s+/).length) > 25) issues.push('Headline layout needs attention');
    const base = await this.composeThumbnail({ backgroundInput: options.backgroundInput, width, height, aspectRatio: options.aspectRatio, excludeHost: options.excludeHost, excludeLogo: options.excludeLogo, logoPosition: options.excludeLogo ? 'none' : (options.logoPosition || 'top-right'), selectedHostImage: options.selectedHostImage, customHostBuffer: options.customHostBuffer });
    const x = options.textSide === 'right' && !vertical ? width - boxWidth - margin : margin;
    const boxTop = (vertical ? Math.round(height * .58) : margin) + tagSpace;
    // Centre the lettering in its box (16:9 only), unless a tag chip sits directly above it. On 9:16 the
    // box sits above the host photo, so the lettering stays at the top of it.
    const y = boxTop + (tagChip || vertical ? 0 : Math.max(0, Math.round((boxHeight - stack.glyphHeight) / 2)));
    const layers: any[] = [{ input: stack.input, left: x - stack.pad, top: y - stack.pad }];
    if (tagChip) layers.push({ input: tagChip.input, left: x, top: y - tagSpace });
    if (labelChip) layers.push({ input: labelChip.input, left: margin, top: height - margin - labelChip.height });
    return { buffer: await sharp(base).composite(layers).png().toBuffer(), issues };
  }

  /**
   * Draws the headline lines as one transparent image: every line sized to fit the box width (a very
   * long line is split in two), white letters with a true black rounded outline and a soft drop shadow.
   * `pad` is the transparent margin around the letters, `glyphHeight` the height of the letters alone.
   */
  private async renderHeadlineStack(
    lines: string[],
    accent: string,
    maxW: number,
    maxH: number,
    font: string,
  ): Promise<{ input: Buffer; pad: number; glyphHeight: number; overflow: boolean }> {
    const escape = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const glyph = async (value: string, color: string) => {
      const raw = await sharp({ text: { text: '<span foreground="' + color + '">' + escape(value) + '</span>', font: 'Anton 260', fontfile: font, rgba: true } }).png().toBuffer();
      const trimmed = await sharp(raw).trim().png().toBuffer();
      const meta = await sharp(trimmed).metadata();
      return { trimmed, w: meta.width || 1, h: meta.height || 1 };
    };
    // sharp always runs blur before threshold whatever the call order, so every step below is its own pipeline.
    const black = async (mask: Buffer, w: number, h: number, opacity = 1) => {
      let alpha: Buffer = await sharp(mask).extractChannel(0).png().toBuffer();
      if (opacity !== 1) alpha = await sharp(alpha).linear(opacity, 0).png().toBuffer();
      return sharp({ create: { width: w, height: h, channels: 3, background: '#000000' } }).joinChannel(alpha).png().toBuffer();
    };

    const entries = lines.map((value, i) => ({ value: value.trim(), color: i === lines.length - 1 ? accent : '#FFFFFF' })).filter((e) => e.value);
    const gap = Math.round(maxH * 0.05);
    const capFor = (count: number) => Math.max(40, Math.min(Math.round(maxH * 0.3), Math.floor((maxH - gap * (count - 1)) / count)));

    // A line that would have to shrink to a sliver is split into two balanced lines.
    let prepared: Array<{ value: string; color: string; g: Awaited<ReturnType<typeof glyph>> }> = [];
    for (const e of entries) {
      const g = await glyph(e.value, e.color);
      const natural = (g.h * maxW) / g.w;
      const words = e.value.split(/\s+/);
      if (natural < 0.45 * capFor(entries.length) && words.length >= 3) {
        let best = 1, bestDiff = Infinity;
        for (let k = 1; k < words.length; k++) {
          const diff = Math.abs(words.slice(0, k).join(' ').length - words.slice(k).join(' ').length);
          if (diff < bestDiff) { best = k; bestDiff = diff; }
        }
        for (const part of [words.slice(0, best).join(' '), words.slice(best).join(' ')]) {
          prepared.push({ value: part, color: e.color, g: await glyph(part, e.color) });
        }
      } else prepared.push({ ...e, g });
    }

    const cap = capFor(prepared.length);
    let sized = prepared.map((p) => {
      let w = maxW, h = Math.round((p.g.h * w) / p.g.w);
      if (h > cap) { h = cap; w = Math.round((p.g.w * h) / p.g.h); }
      return { ...p, w, h };
    });
    const totalHeight = (items: Array<{ h: number }>) => items.reduce((sum, item) => sum + item.h, 0) + gap * (items.length - 1);
    let overflow = false;
    if (totalHeight(sized) > maxH) {
      const scale = maxH / totalHeight(sized);
      overflow = scale < 0.5;
      sized = sized.map((s) => ({ ...s, w: Math.max(1, Math.round(s.w * scale)), h: Math.max(1, Math.round(s.h * scale)) }));
    }

    const radii = sized.map((s) => Math.max(5, Math.round(s.h * 0.075)));
    const pad = Math.max(...radii) + 14;
    const stackWidth = Math.max(...sized.map((s) => s.w)) + pad * 2 + 14;
    const stackHeight = totalHeight(sized) + pad * 2 + 14;
    const composites: any[] = [];
    let cursor = 0;
    for (let i = 0; i < sized.length; i++) {
      const s = sized[i], r = radii[i];
      const glyphs = await sharp(s.g.trimmed).resize(s.w, s.h).png().toBuffer();
      const cw = s.w + pad * 2, ch = s.h + pad * 2;
      const padded = await sharp(glyphs).extend({ top: pad, bottom: pad, left: pad, right: pad, background: { r: 0, g: 0, b: 0, alpha: 0 } }).png().toBuffer();
      const alpha = await sharp(padded).ensureAlpha().extractChannel(3).png().toBuffer();
      // Grow the letter shape by about r pixels (blur, then cut at a low level), then soften the edge a little.
      const grown = await sharp(alpha).blur(r / 2.2).png().toBuffer();
      const hard = await sharp(grown).threshold(14).png().toBuffer();
      const dilated = await sharp(hard).blur(0.9).png().toBuffer();
      const outline = await black(dilated, cw, ch);
      const shadowMask = await sharp(dilated).blur(6).png().toBuffer();
      const shadow = await black(shadowMask, cw, ch, 0.65);
      const top = cursor;
      composites.push({ input: shadow, left: 12, top: top + 14 }, { input: outline, left: 0, top }, { input: padded, left: 0, top });
      cursor += s.h + gap;
    }
    const input = await sharp({ create: { width: stackWidth, height: stackHeight, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
      .composite(composites)
      .png()
      .toBuffer();
    return { input, pad, glyphHeight: totalHeight(sized), overflow };
  }

  public async fetchBufferFromUrl(url: string): Promise<Buffer> {
    if (!url || typeof url !== 'string') {
      throw new Error('Invalid URL provided to fetchBufferFromUrl');
    }

    // 1. Data Base64 URL
    if (url.startsWith('data:image/')) {
      const base64Data = url.replace(/^data:image\/\w+;base64,/, '');
      return Buffer.from(base64Data, 'base64');
    }

    // 2. Direct local filesystem path
    if (fs.existsSync(url)) {
      return fs.readFileSync(url);
    }

    // 3. Local asset path (/api/assets/...) or relative path
    if (url.startsWith('/api/assets/') || url.startsWith('/')) {
      const rawRelPath = url.replace(/^\/api\/assets\//, '').replace(/^\//, '');
      const normalizedRelPath = rawRelPath
        .replace(/^unique-images\//, 'unique_images/')
        .replace(/^logos\//, 'logo/');

      const candidatePaths = [
        path.join(process.cwd(), 'src', 'assets', normalizedRelPath),
        path.join(process.cwd(), 'youtube-ai-backend', 'src', 'assets', normalizedRelPath),
        path.join(__dirname, '..', 'assets', normalizedRelPath),
        path.join(process.cwd(), 'src', 'assets', rawRelPath),
        path.join(process.cwd(), 'youtube-ai-backend', 'src', 'assets', rawRelPath),
        path.join(__dirname, '..', 'assets', rawRelPath),
      ];

      for (const cp of candidatePaths) {
        if (fs.existsSync(cp)) {
          return fs.readFileSync(cp);
        }
      }

      // If not immediately found on disk, attempt localhost port fetch
      const port = process.env.PORT || 3001;
      const localUrl = `http://localhost:${port}${url.startsWith('/') ? '' : '/'}${url}`;
      try {
        const res = await fetch(localUrl);
        if (res.ok) {
          const arrayBuffer = await res.arrayBuffer();
          return Buffer.from(arrayBuffer);
        }
      } catch (err: any) {
        this.logger.warn(`Failed to resolve local asset path ${url} via localhost:${port}: ${err.message}`);
      }
    }

    // 4. Remote HTTP/HTTPS URL
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP error fetching image from ${url}: ${res.statusText}`);
    const arrayBuffer = await res.arrayBuffer();
    return Buffer.from(arrayBuffer);
  }

  private resolveAssetDir(subdir: string): string {
    const candidatePaths = [
      path.join(process.cwd(), 'src', 'assets', subdir),
      path.join(process.cwd(), 'youtube-ai-backend', 'src', 'assets', subdir),
      path.join(__dirname, '..', 'assets', subdir),
    ];

    for (const cp of candidatePaths) {
      if (fs.existsSync(cp)) {
        return cp;
      }
    }
    return candidatePaths[0];
  }

  private async resolveHostBuffer(options: ComposeThumbnailOptions): Promise<Buffer | null> {
    // 1. Strict guard: If host is explicitly excluded or marked 'none', return null immediately (ZERO fallback)
    if (options.excludeHost === true || options.selectedHostImage === 'none') {
      return null;
    }

    if (options.customHostBuffer) {
      return await this.ensureTransparentCutout(options.customHostBuffer);
    }
    if (options.hostImageBuffer) {
      return await this.ensureTransparentCutout(options.hostImageBuffer);
    }

    const uniqueDir = this.resolveAssetDir('unique_images');

    // 2. Specific selected image filename
    if (options.selectedHostImage && options.selectedHostImage !== 'default') {
      let filename = options.selectedHostImage;
      if (!filename.includes('.')) filename += '.png';
      const localPath = path.join(uniqueDir, filename);
      if (fs.existsSync(localPath)) {
        return fs.readFileSync(localPath);
      }
    }

    // 3. Fallback to default/first available host cutout if host is not excluded
    if (fs.existsSync(uniqueDir)) {
      const files = fs.readdirSync(uniqueDir).filter((f) => /\.(png|webp)$/i.test(f));
      if (files.length > 0) {
        return fs.readFileSync(path.join(uniqueDir, files[0]));
      }
    }

    return null;
  }

  private async resolveLogoBuffer(options: ComposeThumbnailOptions): Promise<Buffer | null> {
    // Strict guard: If logo is explicitly excluded or position is 'none', return null immediately
    if (options.excludeLogo === true || options.logoPosition === 'none') {
      return null;
    }

    if (options.customLogoBuffer) return options.customLogoBuffer;

    const logoDir = this.resolveAssetDir('logo');
    if (fs.existsSync(logoDir)) {
      const files = fs.readdirSync(logoDir).filter((f) => /\.(png|jpg|jpeg|svg|webp)$/i.test(f));
      if (files.length > 0) {
        return fs.readFileSync(path.join(logoDir, files[0]));
      }
    }
    return null;
  }

  private async createHostOverlay(
    hostBuffer: Buffer,
    canvasWidth: number,
    canvasHeight: number,
    isVertical = false,
    hostPosition: 'left' | 'right' = 'right',
  ): Promise<OverlayOptions[]> {
    // Scale host cutout proportionally as a percentage of thumbnail height
    // Landscape: ~38% height; Vertical Reels: ~20% height for clean corner anchor
    const targetHeight = isVertical ? Math.round(canvasHeight * 0.20) : Math.round(canvasHeight * 0.38);
    const maxHostWidth = Math.round(canvasWidth * 0.45);

    const resizedHost = await sharp(hostBuffer)
      .resize({ height: targetHeight, width: maxHostWidth, fit: 'inside' })
      .toBuffer();

    const metadata = await sharp(resizedHost).metadata();
    const hostWidth = Math.min(metadata.width || Math.round(targetHeight * 0.8), canvasWidth);

    // Percentage-based margins
    const marginX = isVertical ? Math.round(canvasWidth * 0.03) : Math.round(canvasWidth * 0.02);
    // Anchor host cutout flush to the bottom baseline (torso cut off at screen border)
    const bottomClearance = 0;

    const left = hostPosition === 'left' ? marginX : Math.max(0, canvasWidth - hostWidth - marginX);
    const top = Math.max(0, canvasHeight - targetHeight - bottomClearance);

    // Soft ambient occlusion shadow backdrop scaled to canvas resolution
    const padX = Math.round(canvasWidth * 0.025);
    const padY = Math.round(canvasHeight * 0.025);

    const shadowLeft = Math.max(0, left - padX);
    const shadowTop = Math.max(0, top - padY);
    const shadowWidth = Math.max(1, Math.min(hostWidth + padX * 2, canvasWidth - shadowLeft));
    const shadowHeight = Math.max(1, Math.min(targetHeight + padY * 2, canvasHeight - shadowTop));

    const shadowSvg = Buffer.from(`
      <svg width="${shadowWidth}" height="${shadowHeight}" xmlns="http://www.w3.org/2000/svg">
        <defs>
          <radialGradient id="halo" cx="50%" cy="85%" r="60%">
            <stop offset="0%" stop-color="#000000" stop-opacity="0.35"/>
            <stop offset="70%" stop-color="#000000" stop-opacity="0.15"/>
            <stop offset="100%" stop-color="#000000" stop-opacity="0"/>
          </radialGradient>
        </defs>
        <rect width="${shadowWidth}" height="${shadowHeight}" fill="url(#halo)"/>
      </svg>
    `);

    const shadowBuffer = await sharp(shadowSvg).png().toBuffer();

    return [
      { input: shadowBuffer, top: shadowTop, left: shadowLeft },
      { input: resizedHost, top, left },
    ];
  }

  private async createLogoOverlay(
    logoBuffer: Buffer,
    position: 'top-left' | 'top-right',
    canvasWidth: number,
    canvasHeight: number,
    isVertical = false,
  ): Promise<OverlayOptions[]> {
    // Dynamic percentage height: ~20% of landscape height (~205px on 1024), ~9% of vertical height (~138px on 1536)
    const logoHeight = isVertical ? Math.round(canvasHeight * 0.09) : Math.round(canvasHeight * 0.20);
    const maxLogoWidth = Math.round(canvasWidth * 0.30);

    const resizedLogo = await sharp(logoBuffer)
      .resize({ height: logoHeight, width: maxLogoWidth, fit: 'inside' })
      .toBuffer();

    const metadata = await sharp(resizedLogo).metadata();
    const logoWidth = Math.min(metadata.width || Math.round(logoHeight * 1.3), canvasWidth);

    const marginX = isVertical ? Math.round(canvasWidth * 0.04) : Math.round(canvasWidth * 0.02);
    const top = Math.round(canvasHeight * 0.025);
    const left = position === 'top-left' ? marginX : Math.max(0, canvasWidth - logoWidth - marginX);

    // Soft dark radial halo behind logo watermark with strict bounds clamping
    const pad = Math.round(canvasWidth * 0.03);
    const shadowLeft = Math.max(0, left - pad);
    const shadowTop = Math.max(0, top - pad);
    const shadowWidth = Math.max(1, Math.min(logoWidth + pad * 2, canvasWidth - shadowLeft));
    const shadowHeight = Math.max(1, Math.min(logoHeight + pad * 2, canvasHeight - shadowTop));

    const logoShadowSvg = Buffer.from(`
      <svg width="${shadowWidth}" height="${shadowHeight}" xmlns="http://www.w3.org/2000/svg">
        <defs>
          <radialGradient id="logohalo" cx="50%" cy="50%" r="50%">
            <stop offset="0%" stop-color="#000000" stop-opacity="0.40"/>
            <stop offset="100%" stop-color="#000000" stop-opacity="0"/>
          </radialGradient>
        </defs>
        <rect width="${shadowWidth}" height="${shadowHeight}" fill="url(#logohalo)"/>
      </svg>
    `);

    const logoShadowBuffer = await sharp(logoShadowSvg).png().toBuffer();

    return [
      { input: logoShadowBuffer, top: shadowTop, left: shadowLeft },
      { input: resizedLogo, top, left },
    ];
  }

  /**
   * High-fidelity green-screen chroma keyer with active edge de-spill & feathering.
   */
  public async chromaKeyWithDeSpill(
    inputBuffer: Buffer,
    tolerance = 0.25,
    smoothness = 0.1,
  ): Promise<Buffer> {
    const { data, info } = await sharp(inputBuffer)
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });

    const { width, height, channels } = info;
    if (channels !== 4) return inputBuffer;

    const outData = Buffer.from(data);
    // Normalize tolerance if passed as percentage (e.g. 70 -> 0.70)
    const normTol = tolerance > 1 ? Math.min(1.0, tolerance / 100) : Math.max(0.05, tolerance);
    // Green dominance delta threshold scaled by tolerance
    const greenDomMin = 20 + Math.round(normTol * 70); // ~37
    const greenRatio = 1.12 + normTol * 0.25;

    for (let i = 0; i < outData.length; i += 4) {
      const r = outData[i];
      const g = outData[i + 1];
      const b = outData[i + 2];

      const maxOther = Math.max(r, b);
      const greenDelta = g - maxOther;

      if (g > 75 && greenDelta > greenDomMin && g > maxOther * greenRatio) {
        // Completely green background
        outData[i + 3] = 0;
      } else if (g > 65 && greenDelta > greenDomMin * 0.45 && g > maxOther * 1.05) {
        // Edge transition feathering
        const edgeRatio = (greenDelta - greenDomMin * 0.45) / (greenDomMin * 0.55);
        const alpha = Math.max(0, Math.min(255, Math.round((1 - edgeRatio) * 255)));
        outData[i + 3] = alpha;

        // De-spill: Neutralize green bounce light on edges
        const avgOther = Math.round((r + b) / 2);
        if (outData[i + 1] > avgOther) {
          outData[i + 1] = avgOther;
        }
      } else {
        // Subject foreground pixel: subtle de-spill if green bounce light is present
        const avgOther = Math.round((r + b) / 2);
        if (g > maxOther && greenDelta > 15) {
          outData[i + 1] = Math.max(avgOther, Math.round(g * 0.88));
        }
      }
    }

    return await sharp(outData, {
      raw: { width, height, channels: 4 },
    })
      .png()
      .toBuffer();
  }

  /**
   * Intelligently ensure a host image is a transparent cutout.
   * If the input is already transparent, passes through untouched.
   * If the input has a solid background (black, dark gray, white, green screen):
   * automatically keys out the solid background with smooth edge anti-aliasing.
   * If it has a complex un-keyed background, formats it as a modern rounded presenter badge.
   */
  public async ensureTransparentCutout(inputBuffer: Buffer): Promise<Buffer> {
    try {
      const { data, info } = await sharp(inputBuffer)
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });

      const { width, height, channels } = info;
      if (channels !== 4 || width < 10 || height < 10) return inputBuffer;

      // Sample border pixels to check if already transparent or green screen
      let transparentBorderPixels = 0;
      let greenBorderPixels = 0;
      const sampleCoords: Array<[number, number]> = [];
      const stepX = Math.max(1, Math.floor(width / 10));
      const stepY = Math.max(1, Math.floor(height / 10));

      for (let x = 0; x < width; x += stepX) {
        sampleCoords.push([x, 0], [x, height - 1]);
      }
      for (let y = 0; y < height; y += stepY) {
        sampleCoords.push([0, y], [width - 1, y]);
      }

      for (const [x, y] of sampleCoords) {
        const idx = (y * width + x) * 4;
        if (data[idx + 3] < 50) {
          transparentBorderPixels++;
        }
        const r = data[idx];
        const g = data[idx + 1];
        const b = data[idx + 2];
        if (g > 70 && g > r * 1.15 && g > b * 1.15) {
          greenBorderPixels++;
        }
      }

      // If > 20% of border pixels are already transparent, it's already a clean cutout
      if (transparentBorderPixels > sampleCoords.length * 0.20) {
        return inputBuffer;
      }

      // Check corners for solid background color
      const cornerIndices = [
        0, // top-left
        (width - 1) * 4, // top-right
        ((height - 1) * width) * 4, // bottom-left
        ((height - 1) * width + (width - 1)) * 4, // bottom-right
      ];

      const cornerColors = cornerIndices.map((idx) => ({
        r: data[idx],
        g: data[idx + 1],
        b: data[idx + 2],
      }));

      // Check if top corners are green screen (studio lighting typically has green at top corners)
      const isTopCornerGreen =
        (cornerColors[0].g > 80 && cornerColors[0].g > cornerColors[0].r * 1.15 && cornerColors[0].g > cornerColors[0].b * 1.15) ||
        (cornerColors[1].g > 80 && cornerColors[1].g > cornerColors[1].r * 1.15 && cornerColors[1].g > cornerColors[1].b * 1.15);

      // Check if corners or border are green screen
      const isGreenBg =
        isTopCornerGreen ||
        greenBorderPixels > sampleCoords.length * 0.15 ||
        cornerColors.every((c) => c.g > 90 && c.g > c.r * 1.15 && c.g > c.b * 1.15);

      if (isGreenBg) {
        this.logger.log(`[Auto-Cutout] Detected green screen background. Running high-fidelity chroma key with de-spill...`);
        return await this.chromaKeyWithDeSpill(inputBuffer);
      }

      // Check if corners are black / dark background (r < 45, g < 45, b < 45)
      const isDarkBg = cornerColors.every((c) => c.r < 45 && c.g < 45 && c.b < 45);
      // Check if corners are white background (r > 225, g > 225, b > 225)
      const isWhiteBg = cornerColors.every((c) => c.r > 225 && c.g > 225 && c.b > 225);

      if (isDarkBg) {
        this.logger.log(`[Auto-Cutout] Detected solid dark/black background. Keying out into transparent cutout...`);
        const outData = Buffer.from(data);
        const lowCut = 30;
        const highCut = 55;

        for (let i = 0; i < outData.length; i += 4) {
          const r = outData[i];
          const g = outData[i + 1];
          const b = outData[i + 2];
          const maxBrightness = Math.max(r, g, b);

          if (maxBrightness <= lowCut) {
            outData[i + 3] = 0; // completely transparent
          } else if (maxBrightness < highCut) {
            const alphaRatio = (maxBrightness - lowCut) / (highCut - lowCut);
            outData[i + 3] = Math.round(alphaRatio * 255);
          }
        }

        return await sharp(outData, {
          raw: { width, height, channels: 4 },
        })
          .png()
          .toBuffer();
      }

      if (isWhiteBg) {
        this.logger.log(`[Auto-Cutout] Detected solid white background. Keying out into transparent cutout...`);
        const outData = Buffer.from(data);
        const lowCut = 220;
        const highCut = 245;

        for (let i = 0; i < outData.length; i += 4) {
          const r = outData[i];
          const g = outData[i + 1];
          const b = outData[i + 2];
          const minBrightness = Math.min(r, g, b);

          if (minBrightness >= highCut) {
            outData[i + 3] = 0;
          } else if (minBrightness > lowCut) {
            const alphaRatio = 1 - (minBrightness - lowCut) / (highCut - lowCut);
            outData[i + 3] = Math.round(alphaRatio * 255);
          }
        }

        return await sharp(outData, {
          raw: { width, height, channels: 4 },
        })
          .png()
          .toBuffer();
      }

      // Complex photo background: format as a sleek circular presenter badge
      this.logger.log(`[Auto-Cutout] Complex background detected. Formatting as rounded presenter badge...`);
      const size = Math.min(width, height);
      const radius = Math.round(size / 2);
      const circleSvg = Buffer.from(`
        <svg width="${size}" height="${size}">
          <circle cx="${radius}" cy="${radius}" r="${radius}" fill="#fff"/>
        </svg>
      `);

      return await sharp(inputBuffer)
        .resize(size, size, { fit: 'cover' })
        .composite([{ input: circleSvg, blend: 'dest-in' }])
        .png()
        .toBuffer();
    } catch (err: any) {
      this.logger.warn(`Auto-cutout processing failed: ${err.message}. Using raw buffer.`);
      return inputBuffer;
    }
  }
}
