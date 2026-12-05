import { Types } from 'mongoose';
import { MAX_ATTEMPTS, STALE_HOURS, ThumbnailAutoService } from './thumbnail-auto.service';
import { autoImageMetadata, imageSlots, slotRequest } from './thumbnail-concepts';
import { TrendsService } from '../trends/trends.service';

const REPLY = [
  'Research.',
  '<!-- THUMBNAILS_START -->',
  '### Concept 1: The public image',
  '**Text overlay:** SAUCE WALKA / ARRESTED / WHAT NOW?',
  '**Visual concept:**',
  '- People: Sauce Walka.',
  '**Color scheme:** Charcoal.',
  '',
  '### Concept 2 (Bold): The image cannot answer',
  '**Text overlay:** SAUCE WALKA / THE CHARGES',
  '**Visual concept:**',
  '- People: Sauce Walka, eyes wide.',
  '**Color scheme:** Amber.',
  '<!-- THUMBNAILS_END -->',
].join('\n');

/** Just enough of the thread model: the queries and dotted-path updates the worker uses. */
function fakeThreads(threads: any[]) {
  const copy = <T>(v: T): T => structuredClone(v);
  const plain = () =>
    threads.map((t) => ({ ...t, _id: String(t._id), messages: t.messages.map((m: any) => ({ ...m, _id: String(m._id) })) }));
  const query = (value: any) => ({ select: () => ({ lean: async () => copy(value) }) });
  return {
    threads,
    find: () => query(plain().filter((t) => t.messages.some((m: any) => m.metadata?.imagesPending === true))),
    findById: (id: any) => query(plain().find((t) => t._id === String(id))),
    updateOne: async (filter: any, update: any) => {
      const thread = threads.find((t) => String(t._id) === String(filter._id));
      const message = thread.messages.find((m: any) => String(m._id) === String(filter['messages._id']));
      for (const [op, fields] of Object.entries<any>(update)) {
        for (const [path, value] of Object.entries(fields)) {
          const parts = path.replace('messages.$.', '').split('.');
          const last = parts.pop() as string;
          const target = parts.reduce((o, p) => (o[p] ||= {}), message);
          if (op === '$unset') delete target[last];
          else target[last] = value;
        }
      }
    },
  };
}

function setup(generate: (dto: any) => any, opts: { ageHours?: number; metadata?: any } = {}) {
  const message = {
    _id: new Types.ObjectId(),
    role: 'assistant',
    content: REPLY,
    createdAt: new Date(Date.now() - (opts.ageHours || 0) * 3600 * 1000),
    metadata: opts.metadata || autoImageMetadata(true, REPLY),
  };
  const model = fakeThreads([{ _id: new Types.ObjectId(), title: 'Sauce Walka Livestream', messages: [message] }]);
  const calls: any[] = [];
  const chat = {
    onImageJobsQueued: jest.fn(),
    generateThumbnailImage: jest.fn(async (_threadId: string, dto: any) => {
      calls.push(dto);
      return generate(dto);
    }),
  };
  const worker = new ThumbnailAutoService(model as any, chat as any);
  (worker as any).logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
  const drain = async () => {
    await worker.kick();
    for (let i = 0; i < 200 && ((worker as any).running.size || (worker as any).pumping); i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
  };
  return { worker, chat, calls, message: message as any, drain };
}

describe('what a reply records about its thumbnails', () => {
  const was = process.env.THUMBNAIL_SERVER_AUTO;
  afterEach(() => {
    if (was === undefined) delete process.env.THUMBNAIL_SERVER_AUTO;
    else process.env.THUMBNAIL_SERVER_AUTO = was;
  });

  it('queues the two concepts and the two styles', () => {
    const meta: any = autoImageMetadata(true, REPLY);
    expect(meta).toMatchObject({ autoImages: true, serverImages: true, imagesPending: true });
    expect(Object.keys(meta.imageJobs)).toEqual(['concept_1', 'concept_2', 'style_urban', 'style_quote']);
  });

  it('queues nothing without a request or without concepts', () => {
    expect(autoImageMetadata(false, REPLY)).toEqual({});
    expect(autoImageMetadata(true, 'Just a script.')).toEqual({});
    expect(autoImageMetadata(true, '<!-- THUMBNAILS_START -->\nnothing readable\n<!-- THUMBNAILS_END -->')).toEqual({ autoImages: true });
  });

  it('leaves the page in charge when switched off', () => {
    process.env.THUMBNAIL_SERVER_AUTO = 'off';
    expect(autoImageMetadata(true, REPLY)).toEqual({ autoImages: true });
  });

  it('asks for each image the way the card does', () => {
    const [one, , urban] = imageSlots(REPLY);
    const thread = { title: 'Sauce Walka Livestream' };
    expect(slotRequest(thread, { _id: 'm', content: REPLY }, one)).toMatchObject({
      conceptTitle: 'Concept 1',
      text: 'SAUCE WALKA / ARRESTED / WHAT NOW?',
      videoTitle: 'Sauce Walka Livestream',
      selectedHostImage: 'default',
      logoPosition: 'top-right',
      excludeHost: false,
      auto: true,
      messageId: 'm',
    });
    expect(slotRequest(thread, { _id: 'm', content: REPLY }, urban)).toMatchObject({
      conceptTitle: 'Style Urban',
      style: 'urban',
      selectedHostImage: 'none',
      logoPosition: 'none',
      excludeHost: true,
      excludeLogo: true,
    });
  });
});

describe('the server making a reply’s thumbnails', () => {
  it('makes all four with nobody looking at the chat', async () => {
    const t = setup(() => ({ imageUrl: 'u' }));
    await t.drain();
    expect(t.calls.map((c) => c.conceptTitle).sort()).toEqual(['Concept 1', 'Concept 2', 'Style Quote', 'Style Urban']);
    expect(t.message.metadata.imageJobs).toEqual({});
    expect(t.message.metadata.imagesPending).toBeUndefined();
  });

  it('marks a failure and never retries it by itself', async () => {
    const t = setup((dto) => {
      if (dto.conceptTitle === 'Concept 2') throw new Error('no credits');
      return { imageUrl: 'u' };
    });
    await t.drain();
    await t.drain();
    expect(t.calls).toHaveLength(4);
    expect(t.message.metadata.imageJobs).toEqual({ concept_2: { title: 'Concept 2', status: 'failed', attempts: 1, note: 'no credits' } });
    expect(t.message.metadata.imagesPending).toBeUndefined();
  });

  it('leaves a missing photo to the card and keeps the note of a skipped style', async () => {
    const t = setup((dto) => {
      if (dto.conceptTitle === 'Concept 1') return { needsPhoto: [{ name: 'X' }] };
      if (dto.style) return { skipped: true, message: '16:9 only' };
      return { imageUrl: 'u' };
    });
    await t.drain();
    expect(Object.keys(t.message.metadata.imageJobs).sort()).toEqual(['style_quote', 'style_urban']);
    expect(t.message.metadata.imageJobs.style_quote).toMatchObject({ status: 'skipped', note: '16:9 only' });
  });

  it('waits and tries again when the same image is already being made elsewhere', async () => {
    const t = setup((dto) => (dto.conceptTitle === 'Concept 1' ? { inProgress: true } : { imageUrl: 'u' }));
    await t.drain();
    await t.drain();
    expect(t.calls).toHaveLength(4);
    expect(t.message.metadata.imageJobs.concept_1).toMatchObject({ status: 'queued', attempts: 0 });
    expect(t.message.metadata.imagesPending).toBe(true);
  });

  it('picks up an image a restart interrupted, but only once more', async () => {
    const running = (attempts: number) => ({
      autoImages: true,
      serverImages: true,
      imagesPending: true,
      imageJobs: { concept_1: { title: 'Concept 1', status: 'running', attempts } },
    });
    const first = setup(() => ({ imageUrl: 'u' }), { metadata: running(1) });
    await first.worker.recover();
    await first.drain();
    expect(first.calls).toHaveLength(1);
    expect(first.message.metadata.imagesPending).toBeUndefined();

    const again = setup(() => ({ imageUrl: 'u' }), { metadata: running(MAX_ATTEMPTS) });
    await again.worker.recover();
    await again.drain();
    expect(again.calls).toHaveLength(0);
    expect(again.message.metadata.imageJobs.concept_1.status).toBe('failed');
  });

  it('never pays for a forgotten request', async () => {
    const t = setup(() => ({ imageUrl: 'u' }), { ageHours: STALE_HOURS + 1 });
    await t.drain();
    expect(t.calls).toHaveLength(0);
    expect(Object.values<any>(t.message.metadata.imageJobs).every((j) => j.status === 'failed')).toBe(true);
    expect(t.message.metadata.imagesPending).toBeUndefined();
  });

  it('draws only as many at once as allowed, then the rest', async () => {
    process.env.THUMBNAIL_AUTO_CONCURRENCY = '2';
    let now = 0;
    let most = 0;
    const t = setup(async () => {
      most = Math.max(most, ++now);
      await new Promise((r) => setTimeout(r, 20));
      now--;
      return { imageUrl: 'u' };
    });
    await t.drain();
    delete process.env.THUMBNAIL_AUTO_CONCURRENCY;
    expect(t.calls).toHaveLength(4);
    expect(most).toBe(2);
  });
});

describe('clicking a trend more than once', () => {
  function trends(create: () => Promise<any>) {
    const service: any = Object.create(TrendsService.prototype);
    service.seeding = new Map();
    service.createSeededThread = jest.fn(create);
    return service;
  }

  it('makes one chat however many clicks arrive', async () => {
    const service = trends(async () => ({ id: 't1' }));
    const results = await Promise.all(Array.from({ length: 13 }, () => service.seedThread('c', 'topic')));
    await service.seedThread('c', 'topic');
    expect(service.createSeededThread).toHaveBeenCalledTimes(1);
    expect(new Set(results.map((r: any) => r.id))).toEqual(new Set(['t1']));
    await service.seedThread('c', 'other');
    expect(service.createSeededThread).toHaveBeenCalledTimes(2);
  });

  it('lets a failed one be tried again at once', async () => {
    let n = 0;
    const service = trends(async () => {
      if (++n === 1) throw new Error('boom');
      return { id: 't2' };
    });
    await expect(service.seedThread('c', 'topic')).rejects.toThrow('boom');
    await expect(service.seedThread('c', 'topic')).resolves.toEqual({ id: 't2' });
  });
});
