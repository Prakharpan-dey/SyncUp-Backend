import { describe, expect, it, vi } from 'vitest';

import { createDbMock } from '../helpers/db-mock.js';

vi.mock('../../src/core/db/drizzle.js', () => ({ db: createDbMock().db }));

const { syncFrom, SYNC_MAX_AGE_DAYS, SYNC_OVERLAP_MS } = await import('../../src/modules/sync/sync.service.js');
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
