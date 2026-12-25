import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, it, expect, beforeEach, vi } from 'vitest';

import { createDbMock } from '../helpers/db-mock.js';

const dbMock = createDbMock();
vi.mock('../../src/core/db/drizzle.js', () => ({ db: dbMock.db }));

const enqueueNotification = vi.fn(async () => undefined);
vi.mock('../../src/core/queues/notification.queue.js', () => ({ enqueueNotification }));

const { sendTaskReminders, sendAttendanceWarnings, serverShouldRemind } = await import(
  '../../src/workers/reminder.worker.js'
);

const day = (offset: number) => {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().slice(0, 10);
};

const enqueued = () =>
  enqueueNotification.mock.calls.map((c) => c[0] as unknown as Record<string, unknown>);

beforeEach(() => {
  dbMock.reset();
  enqueueNotification.mockClear();
});

describe('task reminders', () => {
  /** A row the sweep has just claimed, as the database returns it. */
  const claimed = (id: string, over: object = {}) => ({
    id, user_id: 'u1', title: 'Finish DBMS assignment', due_date: day(0), series_id: null, due_time: null, ...over,
  });

  it('reminds about a task due today', async () => {
    dbMock.queueRows([claimed('t1')]);

    expect(await sendTaskReminders()).toBe(1);
    expect(enqueued()[0]).toMatchObject({
      userId: 'u1',
      type: 'task_reminder',
      title: 'Due today',
      body: 'Finish DBMS assignment',
      metadata: { task_id: 't1' },
    });
  });

  it('distinguishes tomorrow from today in the title', async () => {
    dbMock.queueRows([claimed('t2', { due_date: day(1) })]);
    await sendTaskReminders();
    expect(enqueued()[0]).toMatchObject({ title: 'Due tomorrow' });
  });

  /**
   * Whether someone was told used to be read back from the notifications list,
   * so clearing it made every reminder come back. It is now claimed on the task,
   * in the same statement that finds it.
   */
  it('claims in one statement, without reading the notifications list', async () => {
    dbMock.queueRows([]);
    expect(await sendTaskReminders()).toBe(0);

    expect(dbMock.trace.map((c) => c.method)).toEqual(['execute']);
    const query = new PgDialect().sqlToQuery(dbMock.trace[0].args[0] as SQL).sql;
    expect(query).toContain('SET reminded_at = now()');
    expect(query).toContain('reminded_at IS NULL');
    expect(query).toContain('SKIP LOCKED');
    expect(query).not.toContain('notifications');
  });

  it('gives back everything it could not queue', async () => {
    dbMock.queueRows([claimed('t1'), claimed('t2'), claimed('t3')]);
    enqueueNotification.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('redis unreachable'));
    vi.spyOn(console, 'error').mockImplementationOnce(() => {});

    expect(await sendTaskReminders()).toBe(1);
    expect(enqueueNotification).toHaveBeenCalledTimes(2);
    expect(dbMock.trace.find((c) => c.method === 'set')?.args[0]).toEqual({ remindedAt: null });
    const where = dbMock.trace.find((c) => c.method === 'where')!.args[0] as SQL;
    expect(new PgDialect().sqlToQuery(where).params).toEqual(['t2', 't3']);
  });
});

describe('attendance warnings', () => {
  const low = {
    id: 's1', user_id: 'u1', name: 'Thermodynamics',
    threshold_pct: 75, attended_pct: 62,
  };

  it('warns about a subject below its threshold', async () => {
    dbMock.queueMany([low], []);

    expect(await sendAttendanceWarnings()).toBe(1);
    expect(enqueued()[0]).toMatchObject({
      userId: 'u1',
      type: 'attendance_warning',
      title: 'Thermodynamics attendance is low',
      metadata: { subject_id: 's1' },
    });
  });

  it('names both the current and target percentage', async () => {
    dbMock.queueMany([low], []);
    await sendAttendanceWarnings();

    expect(enqueued()[0].body).toBe('You are at 62%, below your 75% target.');
  });

  // Attendance climbs slowly; warning every sweep would be nagging.
  it('leaves the week between warnings to the claim itself', async () => {
    dbMock.queueRows([low]);
    await sendAttendanceWarnings();

    const query = new PgDialect().sqlToQuery(dbMock.trace[0].args[0] as SQL).sql;
    expect(query).toContain('SET last_warned_at = now()');
    expect(query).toContain('last_warned_at IS NULL');
    expect(query).not.toContain('notifications');
  });

  it('does nothing when every subject is above its threshold', async () => {
    dbMock.queueRows([]);

    expect(await sendAttendanceWarnings()).toBe(0);
    expect(enqueueNotification).not.toHaveBeenCalled();
  });
});

describe('who reminds about what', () => {
  /**
   * The device schedules an exact local notification for anything with a due
   * time. The server has no timezone, so it covers only what the device does
   * not — otherwise a timed task gets both, at different moments.
   */
  it('reminds about a plain one-off task', () => {
    expect(serverShouldRemind({ seriesId: null, dueTime: null })).toBe(true);
  });

  it('stays out of the way of a task with a due time', () => {
    expect(serverShouldRemind({ seriesId: null, dueTime: '09:00' })).toBe(false);
  });

  it('stays out of the way of a recurring occurrence', () => {
    expect(serverShouldRemind({ seriesId: 's1', dueTime: null })).toBe(false);
  });

  // Every occurrence is its own row with its own id, so the `task_id` dedupe
  // suppresses nothing across days — without this filter a daily habit would
  // earn two server pushes a day on top of its exact local one.
  it('stays out of the way of a timed recurring occurrence', () => {
    expect(serverShouldRemind({ seriesId: 's1', dueTime: '09:00' })).toBe(false);
  });

  it('drops occurrences even if the query returned them', async () => {
    const row = { user_id: 'u1', due_date: day(0) };
    dbMock.queueRows([
      { ...row, id: 't1', title: 'Take medicine', series_id: 's1', due_time: '09:00' },
      { ...row, id: 't2', title: 'Pay rent', series_id: null, due_time: null },
    ]);

    expect(await sendTaskReminders()).toBe(1);
    expect(enqueued()[0]).toMatchObject({ body: 'Pay rent' });
  });
});
