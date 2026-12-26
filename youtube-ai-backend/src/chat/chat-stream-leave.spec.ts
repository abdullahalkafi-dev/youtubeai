import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import * as http from 'http';
import { ChatController } from './chat.controller';
import { ChatService } from './chat.service';
import { DictationService } from './dictation.service';
import { ArticleBriefService } from './article-brief.service';
import { StudioService } from './studio/studio.service';
import { StudioRouter } from './studio/studio-router';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { ChannelOwnershipGuard } from '../common/guards/channel-ownership.guard';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('leaving a chat while the reply is being written', () => {
  let app: INestApplication;
  const seen = { produced: 0, finished: false, stopped: false };

  beforeAll(async () => {
    const chatService = {
      async *streamMessage(_id: string, _dto: unknown, control?: { stopped?: boolean }) {
        Object.assign(seen, { produced: 0, finished: false });
        try {
          for (let i = 0; i < 10; i++) {
            await sleep(30);
            seen.produced++;
            yield { type: 'chunk', content: String(i) };
          }
        } finally {
          seen.finished = true;
          seen.stopped = !!control?.stopped;
        }
      },
    };
    const module = await Test.createTestingModule({
      controllers: [ChatController],
      providers: [
        { provide: ChatService, useValue: chatService },
        { provide: StudioService, useValue: {} },
        { provide: StudioRouter, useValue: { useStudio: async () => false } },
        { provide: DictationService, useValue: {} },
        { provide: ArticleBriefService, useValue: {} },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(ChannelOwnershipGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = module.createNestApplication();
    await app.listen(0);
  });

  afterAll(async () => {
    await app.close();
  });

  const port = () => (app.getHttpServer().address() as any).port;

  /** Starts a reply, reads the first words, optionally presses Stop, then closes the connection. */
  const startAndLeave = (pressStop: boolean) =>
    new Promise<void>((resolve) => {
      const req = http.request(
        { port: port(), method: 'POST', path: '/threads/t/messages/stream', headers: { 'content-type': 'application/json' } },
        (res) => {
          res.once('data', () => {
            setTimeout(async () => {
              if (pressStop) await post('/threads/t/messages/stop');
              req.destroy();
              resolve();
            }, 70);
          });
        },
      );
      req.on('error', () => undefined);
      req.end(JSON.stringify({ content: 'thumbnail please' }));
    });

  const post = (path: string) =>
    new Promise<string>((resolve) => {
      const req = http.request({ port: port(), method: 'POST', path }, (res) => {
        let body = '';
        res.on('data', (d) => (body += d));
        res.on('end', () => resolve(body));
      });
      req.end();
    });

  it('still writes the whole reply after the browser disconnects', async () => {
    await startAndLeave(false);
    await sleep(700);
    expect(seen).toMatchObject({ finished: true, produced: 10, stopped: false });
  });

  it('ends the reply early when the client presses Stop', async () => {
    await startAndLeave(true);
    await sleep(700);
    expect(seen).toMatchObject({ finished: true, stopped: true });
    expect(seen.produced).toBeLessThan(10);
  });

  it('has nothing to stop once the reply is over', async () => {
    expect(await post('/threads/t/messages/stop')).toContain('false');
  });
});
