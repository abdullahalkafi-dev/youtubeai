import { FootageJobsService } from './footage-jobs.service';

describe('FootageJobsService', () => {
  const env = { ...process.env };
  let fetchMock: jest.Mock;

  beforeEach(() => {
    process.env.FOOTAGE_SERVICE_URL = 'http://footage:5005';
    process.env.FOOTAGE_INTERNAL_KEY = 'k';
    process.env.FOOTAGE_JOBS = 'on';
    fetchMock = jest.fn();
    (global as any).fetch = fetchMock;
  });
  afterAll(() => {
    process.env = env;
  });

  const params = { ask: 'find me footage of the Durk news', context: 'earlier chat', channelId: 'c1', threadId: 't1' };

  it('queues a job and returns its id', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ jobId: 'fj-20261211-abcdefabcdef' }) });
    const job = await new FootageJobsService().start(params);
    expect(job).toEqual({ id: 'fj-20261211-abcdefabcdef' });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://footage:5005/api/footage/internal/jobs');
    expect(init.headers['x-footage-key']).toBe('k');
    expect(JSON.parse(init.body)).toMatchObject({ ask: params.ask, context: 'earlier chat', channelId: 'c1', threadId: 't1' });
  });

  it('is off by default, with FOOTAGE_JOBS=off, or without the service settings, and never calls the service', async () => {
    delete process.env.FOOTAGE_JOBS;
    expect(await new FootageJobsService().start(params)).toBeNull();
    process.env.FOOTAGE_JOBS = 'off';
    expect(await new FootageJobsService().start(params)).toBeNull();
    process.env.FOOTAGE_JOBS = 'on';
    delete process.env.FOOTAGE_INTERNAL_KEY;
    expect(await new FootageJobsService().start(params)).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('a refused or unreachable service only means no clips card (no throw)', async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 429, json: async () => ({}) });
    expect(await new FootageJobsService().start(params)).toBeNull();
    fetchMock.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    expect(await new FootageJobsService().start(params)).toBeNull();
  });

  it('sends only the end of a long chat as context', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ jobId: 'x' }) });
    await new FootageJobsService().start({ ...params, context: 'a'.repeat(9000) + 'END' });
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.context.length).toBe(6000);
    expect(body.context.endsWith('END')).toBe(true);
  });
});
