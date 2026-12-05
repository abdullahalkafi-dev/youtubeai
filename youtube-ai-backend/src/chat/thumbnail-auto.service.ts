import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { Thread, ThreadDocument } from '../mongo/schemas/thread.schema';
import { ChatService } from './chat.service';
import { ImageJob, imageSlots, slotRequest } from './thumbnail-concepts';

/** Images drawn at the same time, across all chats. */
const DEFAULT_CONCURRENCY = 6;
/** A job older than this is not started any more: nobody should be billed for a forgotten request. */
export const STALE_HOURS = 3;
/** One more try for an image that a restart interrupted; a real failure is never retried by itself. */
export const MAX_ATTEMPTS = 2;
const BUSY_RETRY_MS = 60_000;

interface Picked {
  thread: any;
  message: any;
  key: string;
  job: ImageJob;
}

/**
 * Makes a reply's thumbnails on the server, whether or not anybody is looking at the chat. The saved
 * messages are the queue (metadata.imageJobs, flagged by metadata.imagesPending), so nothing is lost
 * on a restart. Runs in the single backend instance.
 */
@Injectable()
export class ThumbnailAutoService implements OnApplicationBootstrap {
  private readonly logger = new Logger('ThumbnailAuto');
  private readonly running = new Set<string>();
  private pumping: Promise<void> | null = null;
  private again = false;
  private ready = false;

  constructor(
    @InjectModel(Thread.name) private readonly threadModel: Model<ThreadDocument>,
    private readonly chatService: ChatService,
  ) {}

  async onApplicationBootstrap() {
    this.chatService.onImageJobsQueued(() => void this.kick());
    try {
      await this.recover();
    } catch (err: any) {
      this.logger.warn(`recovery failed: ${err?.message || err}`);
    }
    this.ready = true;
    void this.kick();
  }

  @Cron('*/30 * * * * *')
  async tick() {
    if (this.ready) await this.kick();
  }

  /** Images that were being drawn when the server stopped go back in line. */
  async recover() {
    for (const { thread, message } of await this.pendingMessages()) {
      for (const [key, job] of Object.entries<ImageJob>(message.metadata.imageJobs || {})) {
        if (job.status !== 'running') continue;
        if (job.attempts >= MAX_ATTEMPTS) await this.setJob(thread._id, message._id, key, { ...job, status: 'failed', note: 'The server restarted while this was being made.' });
        else await this.setJob(thread._id, message._id, key, { ...job, status: 'queued' });
        this.logger.log(`resumed after a restart: ${key} in thread ${thread._id}`);
      }
      await this.settle(thread._id, message._id);
    }
  }

  /** Starts as many waiting images as there is room for. */
  async kick(): Promise<void> {
    if (this.pumping) {
      this.again = true;
      return this.pumping;
    }
    this.pumping = (async () => {
      try {
        do {
          this.again = false;
          await this.pump();
        } while (this.again);
      } catch (err: any) {
        this.logger.warn(`queue check failed: ${err?.message || err}`);
      } finally {
        this.pumping = null;
      }
    })();
    return this.pumping;
  }

  private limit() {
    const n = Number(process.env.THUMBNAIL_AUTO_CONCURRENCY);
    return Number.isFinite(n) && n >= 1 ? Math.floor(n) : DEFAULT_CONCURRENCY;
  }

  private async pendingMessages(): Promise<Array<{ thread: any; message: any }>> {
    const threads: any[] = await this.threadModel
      .find({ 'messages.metadata.imagesPending': true })
      .select('title videoTitle messages._id messages.content messages.createdAt messages.metadata')
      .lean();
    return threads
      .flatMap((thread) =>
        (thread.messages || [])
          .filter((m: any) => m?.metadata?.imagesPending === true)
          .map((message: any) => ({ thread, message })),
      )
      .sort((a, b) => new Date(a.message.createdAt).getTime() - new Date(b.message.createdAt).getTime());
  }

  private async pump() {
    const now = Date.now();
    for (const { thread, message } of await this.pendingMessages()) {
      const stale = now - new Date(message.createdAt).getTime() > STALE_HOURS * 3600 * 1000;
      let changed = false;
      for (const [key, job] of Object.entries<ImageJob>(message.metadata.imageJobs || {})) {
        const id = `${message._id}:${key}`;
        if (this.running.has(id)) continue;
        // 'running' with nobody running it: the write that should have closed it never landed
        if (job.status !== 'queued' && job.status !== 'running') continue;
        if (stale || (job.status === 'running' && job.attempts >= MAX_ATTEMPTS)) {
          await this.setJob(thread._id, message._id, key, { ...job, status: 'failed', note: 'This one was not made in time.' });
          changed = true;
          continue;
        }
        if (job.notBefore && new Date(job.notBefore).getTime() > now) continue;
        if (this.running.size >= this.limit()) continue;
        this.running.add(id);
        void this.run({ thread, message, key, job })
          .catch((err: any) => this.logger.error(`${key} in thread ${thread._id}: ${err?.message || err}`))
          .finally(() => {
            this.running.delete(id);
            void this.kick();
          });
      }
      if (changed || !Object.keys(message.metadata.imageJobs || {}).length) await this.settle(thread._id, message._id);
    }
  }

  private async run({ thread, message, key, job }: Picked) {
    const slot = imageSlots(String(message.content || '')).find((s) => s.key === key);
    if (!slot) {
      await this.removeJob(thread._id, message._id, key);
      return this.settle(thread._id, message._id);
    }
    const attempts = (job.attempts || 0) + 1;
    await this.setJob(thread._id, message._id, key, { title: slot.title, status: 'running', attempts });
    const started = Date.now();
    try {
      const result: any = await this.chatService.generateThumbnailImage(String(thread._id), slotRequest(thread, message, slot));
      if (result?.inProgress) {
        await this.setJob(thread._id, message._id, key, {
          title: slot.title,
          status: 'queued',
          attempts: attempts - 1,
          notBefore: new Date(Date.now() + BUSY_RETRY_MS),
        });
      } else if (result?.skipped) {
        await this.setJob(thread._id, message._id, key, { title: slot.title, status: 'skipped', attempts, note: result.message });
      } else if (result?.needsPhoto?.length || result?.imageUrl) {
        // made, or saved on the message as waiting for the client's photo
        await this.removeJob(thread._id, message._id, key);
        this.logger.log(
          `${slot.title} in thread ${thread._id}: ${result.imageUrl ? 'made' : 'waiting for a photo'} (${Math.round((Date.now() - started) / 1000)}s)`,
        );
      } else {
        await this.setJob(thread._id, message._id, key, { title: slot.title, status: 'failed', attempts, note: 'No image came back.' });
      }
    } catch (err: any) {
      this.logger.error(`${slot.title} failed in thread ${thread._id}: ${err?.message || err}`);
      await this.setJob(thread._id, message._id, key, {
        title: slot.title,
        status: 'failed',
        attempts,
        note: String(err?.message || err).slice(0, 200),
      });
    }
    await this.settle(thread._id, message._id);
  }

  private setJob(threadId: any, messageId: any, key: string, job: ImageJob) {
    return this.threadModel.updateOne(
      { _id: threadId, 'messages._id': new Types.ObjectId(String(messageId)) },
      { $set: { [`messages.$.metadata.imageJobs.${key}`]: job } },
    );
  }

  private removeJob(threadId: any, messageId: any, key: string) {
    return this.threadModel.updateOne(
      { _id: threadId, 'messages._id': new Types.ObjectId(String(messageId)) },
      { $unset: { [`messages.$.metadata.imageJobs.${key}`]: 1 } },
    );
  }

  /** Takes the message out of the queue once nothing on it is waiting or being drawn. */
  private async settle(threadId: any, messageId: any) {
    const thread: any = await this.threadModel.findById(threadId).select('messages._id messages.metadata').lean();
    const message = (thread?.messages || []).find((m: any) => String(m._id) === String(messageId));
    if (!message?.metadata?.imagesPending) return;
    const open = Object.values<ImageJob>(message.metadata.imageJobs || {}).some(
      (j) => j.status === 'queued' || j.status === 'running',
    );
    if (open) return;
    await this.threadModel.updateOne(
      { _id: threadId, 'messages._id': new Types.ObjectId(String(messageId)) },
      { $unset: { 'messages.$.metadata.imagesPending': 1 } },
    );
  }
}
