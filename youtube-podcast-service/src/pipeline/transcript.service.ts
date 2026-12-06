import { Inject, Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AppConfig, CONFIG } from '../config';
import { ExecError, run } from '../common/exec';
import { SourceVideo, SourceVideoDocument } from '../db/schemas';
import { AudioService } from './audio.service';
import { json3ToSegments, TranscriptSegment } from './captions';

/**
 * The YouTube-caption transcript of a video, in the main app's own field (videos.transcriptText / transcriptSegments).
 * - Read it if it is there (no call at all).
 * - Otherwise fetch YouTube's free captions with yt-dlp and save them there, so every other service can use them without a new call.
 * - NEVER touches the Whisper transcript (reel_transcripts) and never overwrites a transcript that already exists.
 */
@Injectable()
export class TranscriptService {
  private readonly logger = new Logger(TranscriptService.name);

  constructor(
    @Inject(CONFIG) private readonly cfg: AppConfig,
    @InjectModel(SourceVideo.name) private readonly videos: Model<SourceVideoDocument>,
    private readonly audio: AudioService,
  ) {}

  /** `store: false` = read/fetch only (previews and dry runs write nothing). */
  async youtubeTranscript(youtubeId: string, opts: { store: boolean }): Promise<TranscriptSegment[] | null> {
    const have = await this.videos.collection.findOne({ youtubeId }, { projection: { transcriptSegments: 1 } });
    const existing = (have?.transcriptSegments ?? []) as TranscriptSegment[];
    if (existing.length >= 20) return existing;

    const fetched = await this.fetchCaptions(youtubeId).catch((err) => {
      this.logger.warn(`${youtubeId}: YouTube captions not fetched (${(err as Error).message.slice(0, 160)})`);
      return null;
    });
    if (!fetched || fetched.segments.length < 20) return null;
    if (opts.store) {
      // Only into an empty YouTube-transcript field of the main app's video; a transcript saved meanwhile is never replaced.
      const r = await this.videos.collection.updateOne(
        { youtubeId, $or: [{ transcriptSegments: { $exists: false } }, { transcriptSegments: { $size: 0 } }] },
        // 'innertube_web' is the closest value the main app accepts: YouTube's own web captions.
        { $set: { transcriptText: fetched.fullText, transcriptSegments: fetched.segments, transcriptSource: 'innertube_web', transcriptFetchedAt: new Date() } },
      );
      if (r.modifiedCount) this.logger.log(`${youtubeId}: saved ${fetched.segments.length} YouTube caption segments for the other services`);
    }
    return fetched.segments;
  }

  private async fetchCaptions(youtubeId: string) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'caps-'));
    try {
      const cookieText = await this.audio.cookies();
      const cookieFile = path.join(dir, 'cookies.txt');
      if (cookieText) fs.writeFileSync(cookieFile, cookieText, { mode: 0o600 });
      const env = { ...process.env, XDG_CACHE_HOME: path.join(this.cfg.PODCAST_WORK_DIR, '.cache') };
      try {
        await run(
          this.cfg.YTDLP_BIN,
          ['--skip-download', '--write-auto-subs', '--write-subs', '--sub-langs', 'en.*,en', '--sub-format', 'json3', '--no-warnings', '--socket-timeout', '30', ...(cookieText ? ['--cookies', cookieFile] : []), '-o', path.join(dir, 'cap.%(ext)s'), '--', youtubeId],
          { timeoutMs: 5 * 60_000, env, lowPriority: true },
        );
      } catch (err) {
        throw new Error(err instanceof ExecError ? err.result.stderr.split('\n').filter(Boolean).slice(-1)[0] ?? 'yt-dlp failed' : String(err));
      }
      const file = fs.readdirSync(dir).find((f) => f.endsWith('.json3'));
      if (!file) return null;
      return json3ToSegments(JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}
