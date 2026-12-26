import { describe, expect, it, vi } from 'vitest';

import { createDbMock } from '../helpers/db-mock.js';

vi.mock('../../src/core/db/drizzle.js', () => ({ db: createDbMock().db }));

const { fromJson, syncFrom, SYNC_MAX_AGE_DAYS, SYNC_OVERLAP_MS } = await import('../../src/modules/sync/sync.service.js');
const { subjects, tasks } = await import('../../src/core/db/schema/index.js');
const { DELETION_RETENTION_DAYS } = await import('../../src/workers/cleanup.worker.js');

const now = Date.parse('2026-12-26T12:00:00Z');
const days = (n: number) => new Date(now - n * 86_400_000).toISOString();

describe('where a sync starts from', () => {
  it('is a little before the cursor', () => {
    expect(syncFrom(days(1), now)).toEqual(new Date(now - 86_400_000 - SYNC_OVERLAP_MS));
    expect(syncFrom(new Date(now).toISOString(), now)).not.toBeNull();
  });

  it('is the beginning when the cursor cannot be relied on', () => {
    for (const cursor of [undefined, '', 'nonsense', days(SYNC_MAX_AGE_DAYS + 1), days(-1), '0']) {
      expect(syncFrom(cursor, now), String(cursor)).toBeNull();
    }
  });

  /** Or a deletion could be forgotten while someone might still ask for it. */
  it('never reaches past what is remembered', () => {
    const reach = SYNC_MAX_AGE_DAYS + SYNC_OVERLAP_MS / 86_400_000;
    expect(reach).toBeLessThan(DELETION_RETENTION_DAYS - 1);
  });
});

/** Rows arrive as JSON, which has no dates. Read wrongly, they shift by the server's time zone. */
describe('a row that came back as JSON', () => {
  it('has the names and dates a select gives', () => {
    const row = fromJson(tasks, {
      id: 'a', user_id: 'u', title: 'Read', due_date: '2026-03-01', tags: ['x', ''],
      completed_at: null, created_at: '2026-05-05T05:05:05.123456', updated_at: '2026-05-05T05:05:05',
    });

    expect(row).toMatchObject({ userId: 'u', dueDate: '2026-03-01', tags: ['x', ''], completedAt: null });
    expect(row.createdAt).toEqual(new Date('2026-05-05T05:05:05.123Z'));
    expect(row.updatedAt).toEqual(new Date('2026-05-05T05:05:05Z'));
  });

  it('keeps a zero, and gives null for what is missing', () => {
    const row = fromJson(subjects, { threshold_pct: 0 });
    expect(row.thresholdPct).toBe(0);
    expect(row.code).toBeNull();
  });
});
