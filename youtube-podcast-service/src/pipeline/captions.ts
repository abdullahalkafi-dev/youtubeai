/**
 * YouTube caption helpers (pure functions). The captions are the "YouTube transcript": good for timestamps and topics, not for punctuation or
 * fine detail (that is what the Whisper transcript in the reel service is for, and this service never touches it).
 */
import { formatClock } from './silence';

/** The same shape the main app keeps in videos.transcriptSegments. */
export interface TranscriptSegment {
  text: string;
  startSeconds: number;
  /** "m:ss" or "h:mm:ss" */
  timestamp: string;
}

/** yt-dlp "json3" caption file -> the main app's segment format (+ the whole text in one string). */
export function json3ToSegments(json: unknown): { segments: TranscriptSegment[]; fullText: string } {
  const segments: TranscriptSegment[] = [];
  const parts: string[] = [];
  const events = (json as { events?: Array<{ tStartMs?: number; segs?: Array<{ utf8?: string }> }> } | null)?.events ?? [];
  for (const ev of events) {
    if (!Array.isArray(ev.segs)) continue;
    const text = ev.segs.map((s) => s.utf8 ?? '').join('').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const startSeconds = Math.max(0, Math.floor((ev.tStartMs ?? 0) / 1000));
    segments.push({ text, startSeconds, timestamp: formatClock(startSeconds) });
    parts.push(text);
  }
  return { segments, fullText: parts.join(' ') };
}

/**
 * The transcript as one line per `windowSec` seconds ("[12:30] words ..."): small enough for one cheap model call
 * (a 2 hour video is about 250 lines) and every line starts at a real moment of the video.
 */
export function compactTranscript(segments: TranscriptSegment[], windowSec = 30, maxChars = 220_000): string {
  const lines: string[] = [];
  let bucket = -1;
  let cur: string[] = [];
  const flush = () => {
    if (cur.length) lines.push(`[${formatClock(bucket * windowSec)}] ${cur.join(' ')}`);
    cur = [];
  };
  for (const s of segments) {
    const b = Math.floor(s.startSeconds / windowSec);
    if (b !== bucket) {
      flush();
      bucket = b;
    }
    cur.push(s.text);
  }
  flush();
  let out = lines.join('\n');
  if (out.length > maxChars) out = out.slice(0, maxChars);
  return out;
}

export interface RawChapter {
  sec: number;
  title: string;
}

const clockToSec = (v: unknown): number | null => {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v !== 'string') return null;
  const m = /^\s*(?:(\d{1,2}):)?(\d{1,3}):(\d{2})\s*$/.exec(v);
  if (m) return (m[1] ? parseInt(m[1], 10) * 3600 : 0) + parseInt(m[2], 10) * 60 + parseInt(m[3], 10);
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/**
 * The model's JSON answer -> a clean chapter list: sorted, starting at 0:00, inside the video, at least `minGapSec` apart, plain titles.
 * Returns null when it is not usable (fewer than 3 chapters), so the caller publishes without rather than with a bad list.
 */
export function parseChapters(raw: string, durationSec: number, minGapSec = 45): RawChapter[] | null {
  let text = raw.trim();
  if (text.includes('```')) text = text.replace(/```(?:json)?\s*([\s\S]*?)\s*```/g, '$1').trim();
  const a = text.indexOf('{');
  const b = text.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  let data: any;
  try {
    data = JSON.parse(text.slice(a, b + 1));
  } catch {
    return null;
  }
  const list: any[] = Array.isArray(data?.chapters) ? data.chapters : [];
  const items: RawChapter[] = [];
  for (const c of list) {
    const sec = clockToSec(c?.start ?? c?.start_sec ?? c?.startSec ?? c?.time);
    const title = typeof c?.title === 'string' ? c.title.replace(/[*_`#]/g, '').replace(/\s+/g, ' ').trim().slice(0, 90) : '';
    if (sec === null || !title || sec < 0 || sec > durationSec - 30) continue;
    items.push({ sec: Math.round(sec), title });
  }
  items.sort((x, y) => x.sec - y.sec);
  const out: RawChapter[] = [];
  for (const it of items) {
    const last = out[out.length - 1];
    if (last && it.sec - last.sec < minGapSec) continue;
    out.push(it);
  }
  if (out.length < 3) return null;
  out[0] = { ...out[0], sec: 0 }; // YouTube and podcast apps need the first chapter at 0:00
  return out.slice(0, 20);
}
