/**
 * Episode text from the YouTube video's own metadata (pure functions). The video already carries the finished SEO text the main app wrote
 * (summary, bullets, a "CHAPTERS" block, series links, hashtags) and its tags; the episode reuses them. Only the chapter timestamps change,
 * because trimming silence moves every later moment earlier.
 */
import { formatClock } from './silence';

export interface YtVideo {
  youtubeId: string;
  title: string;
  description?: string | null;
  tags?: string[] | null;
}

export interface Chapter {
  /** Seconds in the trimmed audio. */
  startSec: number;
  title: string;
}

export interface EpisodeMeta {
  title: string;
  descriptionHtml: string;
  tags: string;
  chapters: Chapter[];
}

const CHAPTER_LINE = /^(\s*)(?:(\d{1,2}):)?(\d{1,2}):(\d{2})(\s*(?:[-–—:|]\s*)?)(.+?)\s*$/;

interface ParsedLine {
  index: number;
  sec: number;
  prefix: string;
  sep: string;
  title: string;
}

/** The first block of at least 3 consecutive "m:ss Title" lines that starts at 0:00 (how YouTube chapters are written). */
export function findChapterBlock(lines: string[]): ParsedLine[] {
  let block: ParsedLine[] = [];
  const flush = (): ParsedLine[] | null => (block.length >= 3 && block[0].sec === 0 ? block : null);
  for (let i = 0; i < lines.length; i++) {
    const m = CHAPTER_LINE.exec(lines[i]);
    if (m) {
      const sec = (m[2] ? parseInt(m[2], 10) * 3600 : 0) + parseInt(m[3], 10) * 60 + parseInt(m[4], 10);
      const prev = block[block.length - 1];
      if (prev && sec <= prev.sec) {
        const done = flush();
        if (done) return done;
        block = [];
      }
      block.push({ index: i, sec, prefix: m[1], sep: m[5] || ' ', title: m[6] });
    } else if (lines[i].trim() === '' && block.length === 0) {
      continue;
    } else {
      const done = flush();
      if (done) return done;
      block = [];
    }
  }
  return flush() ?? [];
}

const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** One line of text -> HTML: markdown links, **bold**, *italic* and bare links become real tags (the main app writes markdown into its YouTube descriptions). */
function inline(line: string): string {
  const keep: string[] = [];
  const hold = (html: string) => `\u0001${keep.push(html) - 1}\u0001`;
  let s = escapeHtml(line);
  // [label](https://url), also when the author wrapped the url in <...>  (already escaped here, so &lt; ... &gt;)
  s = s.replace(/\[([^\]\n]+)\]\(\s*(?:&lt;)?(https?:\/\/[^\s)]+?)(?:&gt;)?\s*\)/g, (_m, label: string, url: string) => hold(`<a href="${url}">${label}</a>`));
  s = s.replace(/(https?:\/\/[^\s<\u0001]+)/g, (url) => {
    const trail = /[).,;!?]+$/.exec(url)?.[0] ?? '';
    const clean = trail ? url.slice(0, -trail.length) : url;
    return hold(`<a href="${clean}">${clean}</a>`) + trail;
  });
  s = s.replace(/\*\*(?=\S)([^*\n]+?)(?<=\S)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/(?<![*\w])\*(?=\S)([^*\n]+?)(?<=\S)\*(?![*\w])/g, '<em>$1</em>');
  return s.replace(/\u0001(\d+)\u0001/g, (_m, i: string) => keep[Number(i)]);
}

const BULLET = /^\s*[-*]\s+(.+)$/; // "• item" is already readable as plain text, so it is left alone
const HEADING = /^\s*#{1,6}\s+(.+?)\s*#*\s*$/;

/**
 * Plain text or light markdown -> the HTML Buzzsprout renders: paragraphs with one <br> per line break, real <ul><li> lists
 * for "- item" lines, **bold**, *italic*, [label](url) and bare links turned into tags. Never raw markdown characters.
 */
export function textToHtml(text: string): string {
  const out: string[] = [];
  let para: string[] = [];
  let list: string[] = [];
  const flushPara = () => {
    while (para.length && para[para.length - 1] === '') para.pop(); // blank lines next to a list are the list's own spacing
    while (para.length && para[0] === '') para.shift();
    if (para.length) out.push(`<p>${para.join('<br>')}</p>`);
    para = [];
  };
  const flushList = () => {
    if (list.length) out.push(`<ul>${list.map((li) => `<li>${li}</li>`).join('')}</ul>`);
    list = [];
  };
  for (const raw of text.trim().split(/\r?\n/)) {
    const bullet = BULLET.exec(raw);
    if (bullet) {
      flushPara();
      list.push(inline(bullet[1].trim()));
      continue;
    }
    flushList();
    const heading = HEADING.exec(raw);
    para.push(heading ? `<strong>${inline(heading[1])}</strong>` : inline(raw));
  }
  flushList();
  flushPara();
  return out.join('') || '<p></p>';
}

export function buildTags(tags: string[] | null | undefined, max: number): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags ?? []) {
    const t = raw.replace(/[,\r\n]+/g, ' ').trim();
    if (!t || t.length > 60 || seen.has(t.toLowerCase())) continue;
    seen.add(t.toLowerCase());
    out.push(t);
    if (out.length >= max) break;
  }
  return out.join(', ');
}

export interface BuildOptions {
  /** Moment in the original video -> moment in the trimmed audio. */
  mapTime: (sec: number) => number;
  /** Length of the trimmed audio; chapters at or after it are dropped. */
  durationSec: number;
  maxTags: number;
  youtubeLink: boolean;
  /** Chapters (original video timeline) used ONLY when the description has no chapter block of its own; they are also written into the text. */
  fallbackChapters?: Array<{ sec: number; title: string }>;
}

/** Put a "⏱️ CHAPTERS:" block into a description: before a closing hashtag-only paragraph if there is one, otherwise at the end. */
function withChapterBlock(text: string, chapters: Chapter[]): string {
  const block = `⏱️ CHAPTERS:\n${chapters.map((c) => `${formatClock(c.startSec)} - ${c.title}`).join('\n')}`;
  const paras = text.trim().split(/\n{2,}/);
  const last = paras[paras.length - 1] ?? '';
  if (paras.length > 1 && last.split(/\s+/).every((w) => w.startsWith('#'))) return [...paras.slice(0, -1), block, last].join('\n\n');
  return `${text.trim()}\n\n${block}`;
}

export function buildEpisodeMeta(video: YtVideo, opts: BuildOptions): EpisodeMeta {
  const lines = (video.description ?? '').replace(/\r\n?/g, '\n').split('\n');
  const block = findChapterBlock(lines);

  const chapters: Chapter[] = [];
  for (const c of block) {
    const startSec = Math.round(opts.mapTime(c.sec));
    const last = chapters[chapters.length - 1];
    if (startSec >= opts.durationSec - 1) continue;
    if (last && startSec <= last.startSec) continue;
    chapters.push({ startSec, title: c.title });
  }
  // Rewrite the timestamps in the text so the description matches the trimmed audio.
  const rewritten = [...lines];
  for (const c of block) rewritten[c.index] = `${c.prefix}${formatClock(opts.mapTime(c.sec))}${c.sep}${c.title}`;

  let text = rewritten.join('\n').trim();
  if (!block.length && opts.fallbackChapters?.length) {
    for (const c of opts.fallbackChapters) {
      const startSec = Math.round(opts.mapTime(c.sec));
      const last = chapters[chapters.length - 1];
      if (startSec >= opts.durationSec - 1 || (last && startSec <= last.startSec)) continue;
      chapters.push({ startSec, title: c.title });
    }
    if (chapters.length >= 3) text = withChapterBlock(text, chapters);
    else chapters.length = 0;
  }
  if (opts.youtubeLink) text = `▶️ Watch the video version on YouTube: https://youtu.be/${video.youtubeId}\n\n${text}`;
  const title = (video.title ?? '').replace(/\s+/g, ' ').trim().slice(0, 250);
  return { title, descriptionHtml: textToHtml(text), tags: buildTags(video.tags, opts.maxTags), chapters };
}
