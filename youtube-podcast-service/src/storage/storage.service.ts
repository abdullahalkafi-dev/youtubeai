import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import * as Minio from 'minio';
import { AppConfig, CONFIG } from '../config';

/** The reel service's cache (READ ONLY here) and this service's own bucket. */
export const REEL_SOURCES_BUCKET = 'reel-sources';
export const PODCAST_BUCKET = 'podcast-audio';

@Injectable()
export class StorageService implements OnModuleInit {
  private readonly logger = new Logger(StorageService.name);
  readonly client: Minio.Client;
  private readonly shared: { client: Minio.Client; bucket: string } | null = null;

  constructor(@Inject(CONFIG) cfg: AppConfig) {
    this.client = new Minio.Client({
      endPoint: cfg.MINIO_ENDPOINT,
      port: cfg.MINIO_PORT,
      useSSL: cfg.MINIO_USE_SSL,
      accessKey: cfg.MINIO_ACCESS_KEY,
      secretKey: cfg.MINIO_SECRET_KEY,
    });
    if (cfg.R2_ENDPOINT && cfg.R2_ACCESS_KEY_ID && cfg.R2_SECRET_ACCESS_KEY && cfg.R2_BUCKET_MEDIA) {
      const client = new Minio.Client({ endPoint: new URL(cfg.R2_ENDPOINT).hostname, useSSL: true, region: 'auto', pathStyle: true, accessKey: cfg.R2_ACCESS_KEY_ID, secretKey: cfg.R2_SECRET_ACCESS_KEY });
      this.shared = { client, bucket: cfg.R2_BUCKET_MEDIA };
    }
  }

  async onModuleInit() {
    try {
      if (!(await this.client.bucketExists(PODCAST_BUCKET))) {
        await this.client.makeBucket(PODCAST_BUCKET);
        this.logger.log(`Created private bucket ${PODCAST_BUCKET}`);
      }
    } catch (err: any) {
      this.logger.error(`Bucket check failed for ${PODCAST_BUCKET}: ${err.message}`);
    }
  }

  async stat(bucket: string, key: string): Promise<Minio.BucketItemStat | null> {
    try {
      return await this.client.statObject(bucket, key);
    } catch {
      return null;
    }
  }

  /** A link to the full video in the storage every service shares (the best copy we hold), or null. */
  async sharedVideo(youtubeId: string): Promise<string | null> {
    if (!this.shared) return null;
    for (const file of ['hd.mp4', 'src.mp4']) {
      const key = `sources/youtube/v_${youtubeId}/${file}`;
      try {
        await this.shared.client.statObject(this.shared.bucket, key);
        return await this.shared.client.presignedGetObject(this.shared.bucket, key, 6 * 3600);
      } catch {
        /* not there */
      }
    }
    return null;
  }

  /** URL ffmpeg can read straight from MinIO (inside the docker network). */
  presignedGet(bucket: string, key: string, expirySec = 6 * 3600): Promise<string> {
    return this.client.presignedGetObject(bucket, key, expirySec);
  }

  putFile(key: string, filePath: string, contentType: string) {
    return this.client.fPutObject(PODCAST_BUCKET, key, filePath, { 'Content-Type': contentType });
  }

  getFile(key: string, filePath: string) {
    return this.client.fGetObject(PODCAST_BUCKET, key, filePath);
  }
}
