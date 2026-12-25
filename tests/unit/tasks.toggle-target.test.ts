import { describe, it, expect, beforeEach, vi } from 'vitest';

import { createDbMock } from '../helpers/db-mock.js';

const dbMock = createDbMock();
vi.mock('../../src/core/db/drizzle.js', () => ({ db: dbMock.db }));

const enqueueFeedItem = vi.fn(async () => undefined);
vi.mock('../../src/core/queues/feed.queue.js', () => ({ enqueueFeedItem }));

const { TasksService } = await import('../../src/modules/tasks/tasks.service.js');
const { toggleTaskSchema } = await import('../../src/modules/tasks/tasks.schema.js');

const row = (status: string, completedAt: Date | null = null) => ({
  id: 't1', userId: 'u1', title: 'Revise DBMS', status, completedAt,
  createdAt: new Date(), updatedAt: new Date(),
});
const settle = () => new Promise((r) => setTimeout(r, 0));
const written = () =>
  dbMock.trace.find((c) => c.method === 'set')?.args[0] as { status: string; completedAt: Date | null };

beforeEach(() => {
  dbMock.reset();
  enqueueFeedItem.mockClear();
});

/** A tick whose reply was lost was sent again, and the second one undid it. */
describe('ticking to a wanted state', () => {
  const first = new Date('2026-12-24T18:00:00Z');

  it('changes and posts nothing when already there', async () => {
    dbMock.queueRows([row('completed', first)]);
    const task = await new TasksService().toggleTask('t1', 'u1', { completed: true });
    await settle();

    expect(task).toMatchObject({ status: 'completed', completed_at: first.toISOString() });
    expect(dbMock.called('update')).toBe(false);
    expect(enqueueFeedItem).not.toHaveBeenCalled();
  });

  it('keeps the time it was ticked on the phone, but never a future one', async () => {
    dbMock.queueMany([row('pending')], [row('completed', first)]);
    await new TasksService().toggleTask('t1', 'u1', { completed: true, completedAt: first.toISOString() });
    expect(written().completedAt).toEqual(first);

    dbMock.reset();
    dbMock.queueMany([row('pending')], [row('completed', first)]);
    await new TasksService().toggleTask('t1', 'u1', { completed: true, completedAt: '2999-01-01T00:00:00Z' });
    expect(written().completedAt!.getTime()).toBeLessThanOrEqual(Date.now());
  });

  it('locks the row while deciding', async () => {
    dbMock.queueMany([row('pending')], [row('completed', first)]);
    await new TasksService().toggleTask('t1', 'u1', { completed: true });
    expect(dbMock.trace.find((c) => c.method === 'for')?.args[0]).toBe('update');
  });

  it('still flips for apps that send an empty body', async () => {
    expect(toggleTaskSchema.parse({})).toEqual({});
    dbMock.queueMany([row('completed', first)], [row('pending')]);
    await new TasksService().toggleTask('t1', 'u1');
    expect(written()).toMatchObject({ status: 'pending', completedAt: null });
  });
});
