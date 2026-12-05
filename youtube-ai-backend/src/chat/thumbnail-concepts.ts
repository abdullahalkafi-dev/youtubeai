/**
 * The server's reading of a reply's thumbnail concepts, so it can make the images itself instead of
 * waiting for an open browser page. The parsing and the request defaults mirror the chat card
 * (youtube-ai-frontend: content-detector.ts, message-renderer.tsx, thumbnail-card.tsx): the card
 * matches finished images to its slots by these titles, so keep the two sides the same.
 */
import type { ThumbnailStyleId } from '../openai/thumbnail-styles/style-plan';

export interface Concept {
  text: string;
  visual: string;
  colors: string;
}

export interface ImageSlot extends Concept {
  title: string;
  key: string;
  style?: ThumbnailStyleId;
}

export type ImageJobStatus = 'queued' | 'running' | 'failed' | 'skipped';

export interface ImageJob {
  title: string;
  status: ImageJobStatus;
  attempts: number;
  note?: string;
  /** Not picked up before this time (another request is already making the same image). */
  notBefore?: Date;
}

const BLOCK = /(?:<!--\s*THUMBNAILS_START\s*-->|<<<THUMBNAILS_START>>>)([\s\S]*?)(?:<!--\s*THUMBNAILS_END\s*-->|<<<THUMBNAILS_END>>>|$)/i;
const DELIMITERS = /<!--\s*THUMBNAILS_(?:START|END)\s*-->|<<<\/?THUMBNAILS_(?:START|END)>>>/gi;

function parseSection(content: string): Concept[] {
  const clean = content.replace(DELIMITERS, '').trim();
  const concepts: Concept[] = [];

  const conceptRegex = /(?:^|\n)(?:#{1,3}\s*)?(?:\*{0,2}(?:Concept\s*#?\d+|Thumbnail\s*Concept(?:\s*#?\d+)?|\d+\.\s*Concept(?:\s*#?\d+)?)\*{0,2}[^\n]*)\n([\s\S]*?)(?=(?:\n|^)(?:#{1,3}\s*)?(?:\*{0,2}(?:Concept\s*#?\d+|Thumbnail\s*Concept|\d+\.\s*Concept)\*{0,2})|---|\n\n(?:\*{0,2}(?:Best Pick|My Recommendation|Recommendation|Why this|Note):?)|$)/gi;
  let match: RegExpExecArray | null;
  while ((match = conceptRegex.exec(clean)) !== null) {
    const section = match[1] || match[0];

    let text = '';
    const header = section.match(/(?:\*\*Text overlay:\*\*|\*\*Headline Text:\*\*|Thumbnail Text:|Headline Text:|Headline:|Text overlay:|Title Text:|Text:)/i);
    if (header && header.index !== undefined) {
      const after = section.slice(header.index + header[0].length);
      const firstLine = after.split('\n')[0].trim();
      if (firstLine.length > 0) {
        text = firstLine;
      } else {
        const collected: string[] = [];
        for (const line of after.trimStart().split('\n')) {
          const trimmed = line.trim();
          if (!trimmed) break;
          if (/^(?:\*{0,2}Visual|Visual concept|Visual hook|Color|Why it clicks|AI)/i.test(trimmed)) break;
          collected.push(trimmed.replace(/^[-*•\s]+/, ''));
        }
        text = collected.join(' / ');
      }
    }
    text = text.replace(/[\*\"\“\”\']+/g, '').trim();

    const visualMatch =
      section.match(/(?:\*\*Visual concept:\*\*|Visual Concept:|Visual Hook:|Visual:|Visual concept:|Visual Layout\s*(?:—|-)\s*16:9:?)\s*([\s\S]*?)(?=\n\s*(?:Composition:|Color Strategy:|Color scheme:|Why [iI]t [cC]licks:|AI \/ Designer Prompt:|Image Prompt:|\*\*Color scheme:\*\*|$))/i) ||
      section.match(/(?:AI \/ Designer Prompt:|AI Prompt:|Image Prompt:)\s*(.+)/i);
    const visual = visualMatch?.[1]?.replace(/\*\*/g, '').trim() || '';

    const colorMatch = section.match(/(?:\*\*Color scheme:\*\*|Color Strategy:|Colors:|Color scheme:)\s*([\s\S]*?)(?=\n\s*(?:Why [iI]t [cC]licks:|AI \/ Designer Prompt:|Image Prompt:|$))/i);
    const colors = colorMatch?.[1]?.replace(/\*\*/g, '').trim() || '';

    if (text || visual) concepts.push({ text, visual, colors });
  }

  if (concepts.length === 0) {
    const texts = Array.from(clean.matchAll(/(?:Thumbnail Text:|Text overlay:|Thumbnail Concept:\s*["“]?([^"\n\r”]+)["”]?)\s*(.+)?/gi));
    const visuals = Array.from(clean.matchAll(/(?:Visual Hook:|Visual concept:|Visual Layout\s*(?:—|-)\s*16:9:?|AI \/ Designer Prompt:|Image Prompt:)\s*(.+)/gi));
    for (let i = 0; i < Math.max(texts.length, visuals.length); i++) {
      const text = texts[i]?.[1] || texts[i]?.[2]?.replace(/\*\*/g, '').trim() || '';
      const visual = visuals[i]?.[1]?.replace(/\*\*/g, '').trim() || '';
      if (text || visual) concepts.push({ text, visual, colors: '' });
    }
  }

  if (concepts.length === 0 && /\bTHUMBNAIL\b/i.test(clean) && /(?:Visual concept:|Visual:|Visual Hook:)/i.test(clean)) {
    const text = clean.match(/(?:THUMBNAIL\s*(?:TEXT|CONCEPT)?\b[^\n]*\n+)?\*\*([^\*\n]+)\*\*/i);
    const visual = clean.match(/(?:Visual concept:|Visual Hook:|Visual:)\s*([\s\S]*?)(?=\n\s*(?:Color scheme:|Colors:|Why [iI]t [cC]licks:|##|$))/i);
    const colors = clean.match(/(?:Color scheme:|Colors:)\s*([\s\S]*?)(?=\n\s*(?:Why [iI]t [cC]licks:|##|$))/i);
    if (text || visual) {
      concepts.push({
        text: text?.[1]?.trim() || '',
        visual: visual?.[1]?.replace(/\*\*/g, '').trim() || '',
        colors: colors?.[1]?.replace(/\*\*/g, '').trim() || '',
      });
    }
  }

  return concepts;
}

/** The concepts inside a reply's THUMBNAILS block; empty when there is none. */
export function parseThumbnailConcepts(content: string): Concept[] {
  const block = BLOCK.exec(String(content || ''));
  return block ? parseSection(block[1] || '') : [];
}

export const conceptKeyOf = (title: string) =>
  String(title || 'concept').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'concept';

/** The cards a reply shows: its written concepts, plus the two extra styles when there are exactly two. */
export function imageSlots(content: string): ImageSlot[] {
  const concepts = parseThumbnailConcepts(content);
  const slot = (c: Concept, title: string, style?: ThumbnailStyleId): ImageSlot => ({
    ...c,
    title,
    key: conceptKeyOf(title),
    ...(style ? { style } : {}),
  });
  const slots = concepts.map((c, i) => slot(c, `Concept ${i + 1}`));
  if (concepts.length === 2) {
    const visual = concepts.map((c) => c.visual).filter(Boolean).join('\n');
    const extra = { text: concepts[0].text, visual, colors: '' };
    slots.push(slot(extra, 'Style Urban', 'urban'), slot(extra, 'Style Quote', 'quote'));
  }
  return slots.slice(0, 4);
}

/** The video title the card sends with a generate request. */
export function topicHeadline(content: string, videoTitle?: string, threadTitle?: string): string {
  const lookup =
    content.match(/(?:VIDEO PERFORMANCE LOOKUP|VIDEO AUTOPSY)[^\n]*\n(?:[^\n]*\n){0,4}?Title:\s*"([^"]+)"/i) ||
    content.match(/##\s*VIDEO AUTOPSY\s*[—-]\s*"([^"]+)"/i);
  if (lookup?.[1]?.trim() && !/^youtube video /i.test(lookup[1].trim())) return lookup[1].trim();
  if (videoTitle && !/^(?:today'?s\s+video\s+topic\s+ideas|new\s+thread|video\s+topic\s+ideas|analyze video performance.*|new thread)$/i.test(videoTitle.trim())) {
    return videoTitle.trim();
  }
  const script = content.match(/^(?:#+\s*)SCRIPT TITLE:\s*([^\n\r]+)/im);
  if (script?.[1]?.trim()) return script[1].trim();
  const topic = content.match(/(?:(?:make\s+this\s+video\s+today|video\s+topic|topic|case|story|episode):\s*([^\n\r\*#]+))/im);
  if (topic?.[1]?.trim()) return topic[1].trim();
  if (threadTitle && !/^(?:today'?s\s+video\s+topic\s+ideas|new\s+thread)$/i.test(threadTitle.trim())) {
    return threadTitle.replace(/^Script:\s*/i, '').trim();
  }
  return videoTitle || threadTitle || '';
}

/** The same request the card sends when it generates a slot by itself. */
export function slotRequest(
  thread: { title?: string; videoTitle?: string },
  message: { _id?: any; content?: string },
  slot: ImageSlot,
) {
  const threadTitle = thread.title && thread.title !== 'New Thread' ? thread.title : undefined;
  const videoTitle = topicHeadline(String(message.content || ''), thread.videoTitle || thread.title, thread.title) || threadTitle;
  return {
    text: slot.text,
    visual: slot.visual,
    colors: slot.colors,
    conceptTitle: slot.title,
    videoTitle,
    messageId: String(message._id),
    auto: true,
    // the extra styles carry no host photo or logo unless the client picks one
    selectedHostImage: slot.style ? 'none' : 'default',
    logoPosition: (slot.style ? 'none' : 'top-right') as 'none' | 'top-right',
    excludeHost: !!slot.style,
    ...(slot.style ? { style: slot.style, exactText: false, excludeLogo: true } : {}),
  };
}

export const serverImagesOn = () => String(process.env.THUMBNAIL_SERVER_AUTO || 'on').toLowerCase() !== 'off';

/**
 * What a saved reply records about its automatic images. The jobs are saved in the same write as the
 * reply, so a restart right after it loses nothing.
 */
export function autoImageMetadata(autoImages: boolean, content: string) {
  if (!autoImages || !content.includes('THUMBNAILS_START')) return {};
  const slots = serverImagesOn() ? imageSlots(content) : [];
  // switched off, or nothing readable: the open page makes them, as before
  if (!slots.length) return { autoImages: true as const };
  const imageJobs: Record<string, ImageJob> = {};
  for (const s of slots) imageJobs[s.key] = { title: s.title, status: 'queued', attempts: 0 };
  return { autoImages: true as const, serverImages: true as const, imagesPending: true, imageJobs };
}
