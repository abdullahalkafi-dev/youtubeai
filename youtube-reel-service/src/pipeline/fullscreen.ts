import type { ReelWord } from '../db/schemas/reel.schema';
import { assColor, buildAss, layoutHeadline } from './captions';
import { coverCrop, ShotLayout } from './layout';
import type { ReelTemplate } from './template';

/**
 * The full-screen reel look (client-approved 2026-10-31): headline on top, the story picture cropped from the studio frame,
 * the host cropped big at the bottom over a blurred fill, captions over the host, a gold line between the blocks, and the
 * "full video" line plus the phone line at the very bottom. The crop boxes come from the studio layout of each shot (layout.ts).
 *
 * Geometry (1080x1920):  headline 52..390 | picture 390..1070 | gold line | host 1070..1920 | text strip 1818..1902
 * (2026-12-19: moving the strip up to 1480 was tried and put it over the host's mouth in the studio shots, so it stays at the bottom)
 */
export const FS = {
  W: 1080,
  H: 1920,
  headTop: 52,
  picY: 390,
  picH: 680,
  line: 6,
  tagY: 1846,
  phoneY: 1880,
  stripY: 1818,
  stripH: 84,
  gold: '0xFFD400',
  // Was "FULL VIDEO LINK IN FIRST COMMENT": links in Shorts comments and descriptions are not clickable, and long videos got 28 views
  // from Shorts in 4 weeks (Nov 13 audit). The channel name on a Short IS tappable, so the line points there.
  tag: 'FULL STORY ON MY CHANNEL',
  phone: 'BOOK A CALL  1-917-680-9091',
} as const;

export const HOST_Y = FS.picY + FS.picH;
export const HOST_H = FS.H - HOST_Y;

/** Captions and headline settings for this look (the same schema the classic template uses, so the caption code is shared). */
export const FULLSCREEN_TEMPLATE: ReelTemplate = {
  name: 'fullscreen',
  width: FS.W,
  height: FS.H,
  canvas: '',
  window: { x: 0, y: 0, w: FS.W, h: FS.H },
  focusX: 0.5,
  focusY: 0.5,
  headline: { enabled: false, font: 'Anton', size: 140, minSize: 100, charWidth: 0.27, color: '#FFFFFF', accentColor: '#FFD400', outlineColor: '#000000', outline: 5, centerX: 540, top: FS.headTop, maxWidth: 1000, maxLines: 2, uppercase: true },
  captions: { enabled: true, font: 'Montserrat ExtraBold', size: 84, color: '#FFFFFF', highlightColor: '#FFD400', outlineColor: '#000000', outline: 7, shadow: 2, centerX: 540, centerY: 1250, maxWordsPerChunk: 3, maxCharsPerChunk: 16, uppercase: true },
};

function assTime(sec: number): string {
  const s = Math.max(0, sec);
  const m = Math.floor(s / 60);
  const cs = Math.round((s - m * 60) * 100);
  return `0:${String(m).padStart(2, '0')}:${String(Math.floor(cs / 100)).padStart(2, '0')}.${String(cs % 100).padStart(2, '0')}`;
}

/** Captions (shared code) + the two-line headline (second line yellow) + the bottom text, as one ASS file. `duration` includes any ending-sound tail. */
export function buildFullscreenAss(input: { words: ReelWord[]; headline: string | null; duration: number; wide?: boolean }): string {
  // a wide reel has its frame higher up, so its captions sit lower, under the frame
  const template = input.wide ? { ...FULLSCREEN_TEMPLATE, captions: { ...FULLSCREEN_TEMPLATE.captions, centerY: WIDE.captionY } } : FULLSCREEN_TEMPLATE;
  let ass = buildAss({ words: input.words, headline: null, template, duration: input.duration });
  const white = assColor('#FFFFFF');
  const none = assColor('#000000');
  const shade = assColor('#000000', 0x80);
  const gold = assColor('#FFD400');
  const styles =
    `Style: Head,Anton,140,${white},${white},${none},${shade},0,0,0,0,100,100,1,0,1,5,0,8,40,40,0,1\n` +
    `Style: Tag,Montserrat ExtraBold,36,${gold},${gold},${none},${shade},0,0,0,0,100,100,1,0,1,0,0,5,40,40,0,1\n` +
    `Style: Phone,Montserrat ExtraBold,28,${white},${white},${none},${shade},0,0,0,0,100,100,1,0,1,0,0,5,40,40,0,1\n`;
  ass = ass.replace('\n[Events]', styles + '\n[Events]');
  const end = assTime(input.duration + 0.5);
  const text = (input.headline ?? '').trim();
  if (text) {
    const { lines, size } = layoutHeadline(text, { ...FULLSCREEN_TEMPLATE.headline, enabled: true });
    const body = lines.map((l, i) => (i === 1 ? `{\\c${gold}}${l}{\\c${white}}` : l)).join('\\N');
    ass += `Dialogue: 3,${assTime(0)},${end},Head,,0,0,0,,{\\an8\\pos(540,${FS.headTop})\\fs${size}}${body}\n`;
  }
  ass +=
    `Dialogue: 3,${assTime(0)},${end},Tag,,0,0,0,,{\\an5\\pos(540,${FS.tagY})}${FS.tag}\n` +
    `Dialogue: 3,${assTime(0)},${end},Phone,,0,0,0,,{\\an5\\pos(540,${FS.phoneY})}${FS.phone}\n`;
  return ass;
}

const n = (x: number) => x.toFixed(3);

/**
 * Video chain for one segment of the reel in this look → label `[v<i>]` (1080x1920). `i` is the ffmpeg input index.
 * Blurred fills are made from a quarter-size copy (they are blurred anyway), which is several times cheaper than blurring full size.
 */
export function fullscreenSegmentChain(i: number, duration: number, layout: ShotLayout): string {
  if (layout.kind === 'wide') return wideSegmentChain(i, duration, layout);
  const { W, H, picY, picH, line } = FS;
  const pic = coverCrop(layout.picture, W / picH);
  const host = layout.host;
  const hostW = Math.round((host.w * HOST_H) / host.h / 2) * 2;
  const fitW = Math.min(W, hostW);
  const hostX = Math.round((W - fitW) / 2);
  // when the host box is wider than the block, its sides are trimmed instead of scaled down
  const hostCrop = hostW > W ? { x: host.x + Math.round(((host.w - (host.h * W) / HOST_H) / 2)), y: host.y, w: Math.round((host.h * W) / HOST_H / 2) * 2, h: host.h } : host;
  const p = `v${i}`;
  return [
    `[${i}:v]setpts=PTS-STARTPTS,fps=30,trim=duration=${n(duration)},setpts=PTS-STARTPTS,split=4[${p}a][${p}b][${p}c][${p}d]`,
    `[${p}a]crop=${pic.w}:${pic.h}:${pic.x}:${pic.y},scale=${W / 4}:${H / 4},gblur=sigma=9,scale=${W}:${H}:flags=bilinear,eq=brightness=-0.3:saturation=0.9[${p}bg]`,
    `[${p}b]crop=${pic.w}:${pic.h}:${pic.x}:${pic.y},scale=${W}:${picH}:flags=lanczos,setsar=1[${p}pic]`,
    `[${p}c]crop=${hostCrop.w}:${hostCrop.h}:${hostCrop.x}:${hostCrop.y},scale=${fitW}:${HOST_H}:flags=lanczos,setsar=1[${p}host]`,
    `[${p}d]crop=${hostCrop.w}:${hostCrop.h}:${hostCrop.x}:${hostCrop.y},scale=${W / 4}:${Math.round(HOST_H / 8) * 2},gblur=sigma=7,scale=${W}:${HOST_H}:flags=bilinear,eq=brightness=-0.25[${p}hbg]`,
    `[${p}bg][${p}pic]overlay=0:${picY}[${p}t1]`,
    `[${p}t1][${p}hbg]overlay=0:${HOST_Y}[${p}t2]`,
    `[${p}t2][${p}host]overlay=${hostX}:${HOST_Y}[${p}t3]`,
    `[${p}t3]drawbox=x=0:y=${picY - line}:w=${W}:h=${line}:color=${FS.gold}:t=fill,drawbox=x=0:y=${HOST_Y}:w=${W}:h=${line}:color=${FS.gold}:t=fill,` +
      `drawbox=x=120:y=${FS.stripY}:w=840:h=${FS.stripH}:color=black@0.62:t=fill,setsar=1,format=yuv420p[${p}]`,
  ].join(';');
}

/**
 * The "wide" layout (2026-12-19): for a shot that is not the studio set-up (host alone, a full-screen clip, a card). The studio frame's channel header and
 * phone ticker are cut away, the rest is cropped around the main subject to a tall-ish frame (1080 x about 830) in the middle of the phone's safe area, over a
 * blurred copy of the shot. Without a known subject the crop is the plain centre, a little wider.
 */
export const WIDE = { top: 400, band: [0.1, 0.82] as const, focusAspect: 1.3, plainAspect: 1.6, captionY: 1330 } as const;

const even2 = (v: number) => Math.max(2, Math.round(v / 2) * 2);

/** The crop (source pixels) and the placed frame (output pixels) of a wide shot. `focus` = main subject's horizontal centre, 0..1 across the source. */
export function wideFrame(src: { w: number; h: number }, focus?: number | null): { crop: { x: number; y: number; w: number; h: number }; w: number; h: number; x: number; y: number } {
  const aspect = typeof focus === 'number' ? WIDE.focusAspect : WIDE.plainAspect;
  const bandY = Math.round(src.h * WIDE.band[0]);
  const bandH = Math.round(src.h * (WIDE.band[1] - WIDE.band[0]));
  let cw = even2(bandH * aspect);
  let ch = bandH;
  if (cw > src.w) {
    // a narrow source: use its whole width and take the height the aspect needs
    cw = even2(src.w);
    ch = Math.min(src.h, even2(cw / aspect));
  }
  const cy = Math.max(0, Math.min(src.h - ch, bandY + Math.round((bandH - ch) / 2)));
  const cx = Math.max(0, Math.min(src.w - cw, Math.round((focus ?? 0.5) * src.w - cw / 2)));
  return { crop: { x: cx, y: cy, w: cw, h: ch }, w: FS.W, h: even2((FS.W * ch) / cw), x: 0, y: WIDE.top };
}

/** Video chain for one wide segment → label `[v<i>]` (1080x1920): blurred cover fill, the cropped frame on top with gold lines, and the same text strip as the studio look. */
export function wideSegmentChain(i: number, duration: number, layout: ShotLayout): string {
  const { W, H, line } = FS;
  const src = layout.picture;
  const bg = coverCrop(src, W / H);
  const f = wideFrame(src, layout.focus);
  const p = `v${i}`;
  return [
    `[${i}:v]setpts=PTS-STARTPTS,fps=30,trim=duration=${n(duration)},setpts=PTS-STARTPTS,split=2[${p}a][${p}b]`,
    `[${p}a]crop=${bg.w}:${bg.h}:${bg.x}:${bg.y},scale=${W / 4}:${H / 4},gblur=sigma=9,scale=${W}:${H}:flags=bilinear,eq=brightness=-0.2:saturation=0.9[${p}bg]`,
    `[${p}b]crop=${f.crop.w}:${f.crop.h}:${f.crop.x}:${f.crop.y},scale=${f.w}:${f.h}:flags=lanczos,setsar=1[${p}fg]`,
    `[${p}bg][${p}fg]overlay=${f.x}:${f.y}[${p}t1]`,
    `[${p}t1]drawbox=x=0:y=${f.y - line}:w=${W}:h=${line}:color=${FS.gold}:t=fill,drawbox=x=0:y=${f.y + f.h}:w=${W}:h=${line}:color=${FS.gold}:t=fill,` +
      `drawbox=x=120:y=${FS.stripY}:w=840:h=${FS.stripH}:color=black@0.62:t=fill,setsar=1,format=yuv420p[${p}]`,
  ].join(';');
}
