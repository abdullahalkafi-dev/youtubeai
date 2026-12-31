import { Inject, Injectable, Logger } from '@nestjs/common';
import * as Minio from 'minio';
import * as fs from 'fs';
import { Readable } from 'stream';
import { AppConfig, CONFIG } from '../config/config';
import { errMsg } from '../common/errors';

/**
 * The storage every service shares (Cloudflare R2, S3 API): one YouTube video is downloaded once and then comes from here.
 * hd.mp4 = up to 1080p (this service), src.mp4 = up to 720p (Find Clips). Reels only take hd.mp4 so they never lose quality.
 * Without the R2_* settings everything answers "not there" and the service works as before.
 */
export const archiveKey = (youtubeId: string) => `sources/youtube/v_${youtubeId}/hd.mp4`;

@Injectable()
export class ArchiveService {
  private readonly logger = new Logger(ArchiveService.name);
  private readonly client: Minio.Client | null = null;
  private readonly bucket: string;

  constructor(@Inject(CONFIG) cfg: AppConfig) {
    this.bucket = cfg.R2_BUCKET_MEDIA;
    if (cfg.R2_ENDPOINT && cfg.R2_ACCESS_KEY_ID && cfg.R2_SECRET_ACCESS_KEY && cfg.R2_BUCKET_MEDIA) {
      this.client = new Minio.Client({ endPoint: new URL(cfg.R2_ENDPOINT).hostname, useSSL: true, region: 'auto', pathStyle: true, accessKey: cfg.R2_ACCESS_KEY_ID, secretKey: cfg.R2_SECRET_ACCESS_KEY });
    }
  }

  get enabled() {
    return !!this.client;
  }

  /** Size of the stored video in bytes; 0 when it is not there (or storage does not answer). */
  async size(youtubeId: string): Promise<number> {
    if (!this.client) return 0;
    try {
      return (await this.client.statObject(this.bucket, archiveKey(youtubeId))).size;
    } catch {
      return 0;
    }
  }

  /** Copy the stored video to `file`. False when it is not there or did not arrive completely; never throws. */
  async fetch(youtubeId: string, file: string): Promise<boolean> {
    const size = await this.size(youtubeId);
    if (!this.client || !size) return false;
    try {
      await this.client.fGetObject(this.bucket, archiveKey(youtubeId), file);
      if (fs.statSync(file).size === size) return true;
      this.logger.warn(`${youtubeId}: the stored copy did not arrive completely`);
    } catch (err) {
      this.logger.warn(`${youtubeId}: reading from storage failed (${errMsg(err).slice(0, 200)})`);
    }
    fs.rmSync(file, { force: true });
    return false;
  }

  /** Store a video. True only when the stored copy has the full size. */
  async store(youtubeId: string, open: () => Promise<Readable>, size: number): Promise<boolean> {
    if (!this.client || !size) return false;
    if ((await this.size(youtubeId)) === size) return true;
    await this.client.putObject(this.bucket, archiveKey(youtubeId), await open(), size, { 'Content-Type': 'video/mp4' });
    return (await this.size(youtubeId)) === size;
  }
}
