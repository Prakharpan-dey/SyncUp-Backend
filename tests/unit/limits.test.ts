import { describe, it, expect, beforeEach, vi } from 'vitest';

import { createDbMock } from '../helpers/db-mock.js';

const dbMock = createDbMock();
vi.mock('../../src/core/db/drizzle.js', () => ({ db: dbMock.db }));

const { assertRoomForTask, assertRoomForGroup } = await import('../../src/core/validation/limits.js');
const { createTaskSchema } = await import('../../src/modules/tasks/tasks.schema.js');
const { createSeriesSchema } = await import('../../src/modules/task-series/task-series.schema.js');
const { updateProfileSchema } = await import('../../src/modules/users/users.schema.js');
const { refreshSchema } = await import('../../src/modules/auth/auth.schema.js');

const ME = '11111111-0000-4000-8000-000000000001';
const ok = (r: { success: boolean }) => r.success;

beforeEach(() => dbMock.reset());

/** Nothing capped these, so one account could fill the database. */
describe('text and list limits', () => {
  const task = (over: object) => createTaskSchema.safeParse({ title: 'T', ...over });

  it('accepts the largest allowed task and refuses anything past it', () => {
    expect(ok(task({ description: 'd'.repeat(5000), tags: Array(20).fill('t'.repeat(50)) }))).toBe(true);
    expect(ok(task({ description: 'd'.repeat(5001) }))).toBe(false);
    expect(ok(task({ tags: Array(21).fill('t') }))).toBe(false);
    expect(ok(task({ tags: ['t'.repeat(51)] }))).toBe(false);
  });

  it('applies to repeating tasks too', () => {
    const series = (over: object) => createSeriesSchema.safeParse({ title: 'S', weekdays: '1', starts_on: '2026-12-25', ...over });
    expect(ok(series({}))).toBe(true);
    expect(ok(series({ description: 'd'.repeat(5001) }))).toBe(false);
  });

  /** Reporting half a million separate problems took hundreds of megabytes. */
  it('stops at the first problem in an oversized list', () => {
    const result = task({ tags: Array(500_000).fill(1) });
    expect(result.error?.issues).toHaveLength(1);
  });

  it('caps notification settings and refresh tokens', () => {
    const many = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`k${i}`, true]));
    expect(ok(updateProfileSchema.safeParse({ notification_settings: many }))).toBe(false);
    expect(ok(updateProfileSchema.safeParse({ notification_settings: { reactions: false } }))).toBe(true);
    expect(ok(refreshSchema.safeParse({ refresh_token: 'x'.repeat(256) }))).toBe(false);
  });
});

describe('row limits', () => {
  it('refuses with a code the app can recognise once full', async () => {
    dbMock.queueRows([{ is_full: true }]);
    await expect(assertRoomForTask(ME)).rejects.toMatchObject({ statusCode: 403, code: 'LIMIT_REACHED' });
    dbMock.queueRows([{ is_full: true }]);
    await expect(assertRoomForGroup(ME)).rejects.toMatchObject({ code: 'LIMIT_REACHED' });
  });

  it('says nothing while there is room', async () => {
    dbMock.queueRows([{ is_full: false }]);
    await expect(assertRoomForTask(ME)).resolves.toBeUndefined();
  });
});
