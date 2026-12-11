import { Injectable, Logger } from '@nestjs/common';

/**
 * Asks the footage service (youtube-footage-service, own container) to find, cut and check real clips for a chat ask.
 * The job runs there for minutes; the reply only carries its id (metadata.footageJob) and the chat page shows the clips
 * when they are ready. Any problem here is logged for the developer and the reply simply goes out without the card.
 *
 * env: FOOTAGE_SERVICE_URL (http://footage:5005), FOOTAGE_INTERNAL_KEY (shared with the service), FOOTAGE_JOBS=on to start
 * jobs from the chat. Off by default since Dec 11: the client asks on the Find Clips page first; the chat comes later.
 */
@Injectable()
export class FootageJobsService {
  private readonly logger = new Logger('FootageJobs');

  enabled(): boolean {
    return (
      (process.env.FOOTAGE_JOBS || 'off').toLowerCase() === 'on' &&
      !!process.env.FOOTAGE_SERVICE_URL &&
      !!process.env.FOOTAGE_INTERNAL_KEY
    );
  }

  async start(params: {
    ask: string;
    context?: string;
    channelId: string;
    threadId: string;
    userId?: string;
  }): Promise<{ id: string } | null> {
    if (!this.enabled()) return null;
    const ask = (params.ask || '').trim();
    if (!ask) return null;
    try {
      const res = await fetch(`${process.env.FOOTAGE_SERVICE_URL}/api/footage/internal/jobs`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-footage-key': String(process.env.FOOTAGE_INTERNAL_KEY),
        },
        body: JSON.stringify({
          ask,
          context: params.context ? params.context.slice(-6000) : undefined,
          channelId: params.channelId,
          threadId: params.threadId,
          userId: params.userId,
        }),
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) {
        this.logger.warn(`thread ${params.threadId}: footage service answered ${res.status}, reply goes out without clips`);
        return null;
      }
      const data: any = await res.json();
      if (!data?.jobId) return null;
      this.logger.log(`thread ${params.threadId}: footage job ${data.jobId}${data.existing ? ' (same ask, existing job)' : ''}`);
      return { id: String(data.jobId) };
    } catch (err: any) {
      this.logger.warn(`thread ${params.threadId}: footage service unreachable (${err?.message || err}), reply goes out without clips`);
      return null;
    }
  }
}
