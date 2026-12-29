import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createDbMock } from '../helpers/db-mock.js';

const dbMock = createDbMock();
vi.mock('../../src/core/db/drizzle.js', () => ({ db: dbMock.db }));

const send = vi.fn();
vi.mock('../../src/workers/messaging.js', () => ({
  getMessaging: async () => ({ sendEachForMulticast: send }),
}));

const add = vi.fn();
let options: Record<string, unknown> | undefined;
vi.mock('../../src/core/redis/redis.js', () => ({ redis: {} }));
vi.mock('bullmq', () => ({
  Queue: class {
    constructor(_name: string, settings: { defaultJobOptions: Record<string, unknown> }) {
      options = settings.defaultJobOptions;
    }
    add = add;
  },
}));

const { handleNotificationJob, SEND_LIMIT_MS } = await import('../../src/workers/notification.handler.js');
const { enqueueNotification } = await import('../../src/core/queues/notification.queue.js');

const ID = '11111111-1111-4111-8111-111111111111';
const job = (over = {}) => ({
  id: ID, userId: 'u1', type: 'friend_request' as const, title: 'Rhea', body: 'Hi', ...over,
});

const ok = { success: true };
const failed = (code: string) => ({ success: false, error: { code } });
/** How the push library reports a lost connection: the phone's own error first, then the connection's. */
const lost = (code: string) => ({
  success: false,
  error: {
    code: 'messaging/unknown-error',
    cause: new AggregateError([{ code }, { code: 'app/network-error' }]),
  },
});
/** What the push library answers: one entry per phone. */
const replies = (...responses: { success: boolean }[]) => ({
  responses, successCount: responses.filter((r) => r.success).length,
});

function arrange(phones: number) {
  dbMock.queueMany(
    [], [{ settings: {} }],
    Array.from({ length: phones }, (_, i) => ({ token: `tok-${i + 1}` })),
  );
}

beforeEach(() => {
  dbMock.reset();
  send.mockReset();
  add.mockReset();
});

/**
 * One attempt was all a notification got, so a moment without a network lost
 * it for good. The push library reports most failures in its answer rather
 * than by throwing, so a retry needs both.
 */
describe('a push that did not go out is tried again', () => {
  it('the queue gives it three attempts, spaced out', () => {
    expect(options).toMatchObject({ attempts: 3, backoff: { type: 'exponential' } });
  });

  it.each(['app/network-error', 'messaging/server-unavailable', 'messaging/internal-error'])(
    'when every phone failed with %s', async (code) => {
      arrange(2);
      send.mockResolvedValue(replies(failed(code), failed(code)));
      await expect(handleNotificationJob(job())).rejects.toThrow(code);
    });

  it('when the library could not start at all', async () => {
    arrange(1);
    send.mockRejectedValue(new Error('no route to Google'));
    await expect(handleNotificationJob(job())).rejects.toThrow('no route to Google');
  });

  it.each([failed, lost])('when signing in to Google failed', async (how) => {
    arrange(1);
    send.mockResolvedValue(replies(how('app/invalid-credential')));
    await expect(handleNotificationJob(job())).rejects.toThrow('app/invalid-credential');
  });

  it('when the connection broke before anything got through', async () => {
    arrange(2);
    send.mockResolvedValue(replies(lost('app/network-error'), lost('app/network-error')));
    await expect(handleNotificationJob(job())).rejects.toThrow('app/network-error');
  });
});

describe('but never one that may have arrived', () => {
  it('one phone of two got it', async () => {
    arrange(2);
    send.mockResolvedValue(replies(ok, failed('app/network-error')));
    await handleNotificationJob(job());
  });

  it('no answer in time: it may have been delivered', async () => {
    arrange(2);
    send.mockResolvedValue(replies(failed('app/network-timeout'), failed('app/network-error')));
    await handleNotificationJob(job());
  });

  it('the connection broke after one got through', async () => {
    arrange(2);
    send.mockResolvedValue(replies(ok, lost('app/network-error')));
    await handleNotificationJob(job());
  });

  it('the connection broke after one ran out of time', async () => {
    arrange(2);
    send.mockResolvedValue(replies(lost('app/network-timeout'), lost('app/network-error')));
    await handleNotificationJob(job());
  });

  // The library does this when the connection is cut in the middle of a
  // request. One notification goes out at a time, so it must not wait forever.
  it('Google never answers: given up after a while', async () => {
    vi.useFakeTimers();
    try {
      arrange(1);
      send.mockReturnValue(new Promise(() => {}));
      let done = false;
      const handling = handleNotificationJob(job()).then(() => { done = true; });
      await vi.advanceTimersByTimeAsync(SEND_LIMIT_MS - 1);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await handling;
    } finally {
      vi.useRealTimers();
    }
  });

  it('tidying up old phones failed afterwards', async () => {
    arrange(2);
    send.mockResolvedValue(replies(ok, failed('messaging/registration-token-not-registered')));
    vi.spyOn(dbMock.db, 'delete').mockImplementationOnce(() => { throw new Error('db gone'); });
    await handleNotificationJob(job());
  });
});

describe('nor one that never will', () => {
  it.each(['messaging/registration-token-not-registered', 'messaging/invalid-argument'])(
    '%s', async (code) => {
      arrange(1);
      send.mockResolvedValue(replies(failed(code)));
      await handleNotificationJob(job());
    });
});

describe('a second attempt does not list it twice', () => {
  it('the queue names each notification', async () => {
    const { id: _, ...unnamed } = job();
    await enqueueNotification(unnamed);
    await enqueueNotification(unnamed);
    const [first, second] = add.mock.calls.map((call) => call[1].id);
    expect(first).toMatch(/^[0-9a-f-]{36}$/);
    expect(second).not.toBe(first);
  });

  it('and it is saved under that name, once', async () => {
    arrange(1);
    send.mockResolvedValue(replies(ok));
    await handleNotificationJob(job());
    const values = dbMock.trace.find((c) => c.method === 'values');
    expect(values?.args[0]).toMatchObject({ id: ID });
    expect(dbMock.called('onConflictDoNothing')).toBe(true);
  });

  // Queued by the version before this one, and still waiting at the deploy.
  it('one without a name is still delivered', async () => {
    arrange(1);
    send.mockResolvedValue(replies(ok));
    await handleNotificationJob(job({ id: undefined }));
    const values = dbMock.trace.find((c) => c.method === 'values');
    expect(values?.args[0]).not.toHaveProperty('id');
    expect(send).toHaveBeenCalledTimes(1);
  });
});
