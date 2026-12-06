import { Inject, Injectable, Logger } from '@nestjs/common';
import { AppConfig, CONFIG } from '../config';
import { compactTranscript, parseChapters, RawChapter, TranscriptSegment } from './captions';

const SYSTEM = `You write chapter lists for a long spoken video (a podcast-style show by a former federal inmate, Unique, about prison, law and street life, hosted as "Unique Mecca Audio NYC").
You get the video title and its auto-generated caption transcript, one line per 30 seconds, each line starting with its real time in square brackets.
The captions have no punctuation and can contain mishearings: names and places are often misspelled ("Yellow Beezy" for "Yella Beezy", "Dirk" for "Durk").
You also get REFERENCE text written by the channel (title, tags, description): always use the spelling of names found there, and correct a caption spelling that is clearly the same name.

Return ONLY a JSON object: {"chapters":[{"start":"m:ss","title":"..."}]}
Rules:
- 8 to 14 chapters for a video over an hour, 5 to 9 for a shorter one.
- The first chapter starts at 0:00. Every other "start" must be a time that appears at the start of a transcript line.
- Chapters at least a minute apart, in time order, covering the whole video.
- Titles: 3 to 8 words, specific to what is discussed in that part, plain words, no hype, no emojis, no quotation marks, no trailing punctuation.
- Never present an accusation or rumor as fact in a title; keep it neutral ("Claims about ...", "What the court records show").
- Do not invent topics that are not in the transcript.`;

/** Turns a YouTube caption transcript into a chapter list with the cheap fast model (the same Luna the main app uses for small jobs). */
@Injectable()
export class AiChaptersService {
  private readonly logger = new Logger(AiChaptersService.name);

  constructor(@Inject(CONFIG) private readonly cfg: AppConfig) {}

  get enabled() {
    return this.cfg.PODCAST_AI_CHAPTERS === 'on' && !!this.cfg.OPENAI_API_KEY;
  }

  /** Chapters in the ORIGINAL video's timeline (the caller maps them through the silence cuts), or null when nothing usable came back. */
  async chapters(title: string, segments: TranscriptSegment[], durationSec: number, reference = ''): Promise<RawChapter[] | null> {
    if (!this.enabled || segments.length < 20) return null;
    const user = `VIDEO TITLE: ${title}\nVIDEO LENGTH: ${Math.round(durationSec / 60)} minutes\n\nREFERENCE (correct spellings):\n${reference.slice(0, 2500) || '(none)'}\n\nTRANSCRIPT:\n${compactTranscript(segments)}`;
    const body = {
      model: this.cfg.OPENAI_FAST_MODEL,
      messages: [
        { role: 'system', content: SYSTEM },
        { role: 'user', content: user },
      ],
      response_format: { type: 'json_object' },
      // The fast model spends hidden reasoning tokens first: a small limit comes back empty.
      max_completion_tokens: 8000,
    };
    let lastErr = '';
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await fetch(`${this.cfg.OPENAI_BASE_URL.replace(/\/$/, '')}/chat/completions`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${this.cfg.OPENAI_API_KEY}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(240_000),
        });
        const text = await res.text();
        if (!res.ok) {
          lastErr = `HTTP ${res.status}: ${text.slice(0, 200)}`;
          if (res.status >= 400 && res.status < 500 && res.status !== 429) break;
        } else {
          const content = JSON.parse(text)?.choices?.[0]?.message?.content ?? '';
          const parsed = parseChapters(content, durationSec);
          if (parsed) return parsed;
          lastErr = `unusable answer: ${String(content).slice(0, 160)}`;
        }
      } catch (err) {
        lastErr = (err as Error).message;
      }
      await new Promise((r) => setTimeout(r, 3000 * (attempt + 1)));
    }
    this.logger.warn(`AI chapters failed for "${title.slice(0, 60)}": ${lastErr}`);
    return null;
  }
}
