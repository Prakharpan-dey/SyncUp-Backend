import { describe, expect, it } from 'vitest';

import { queryLimit } from '../../src/core/db/query-limit.js';

describe('the time limit on a query', () => {
  it('is set on a direct connection', () => {
    expect(queryLimit('postgresql://u:p@ep-a-b-123.c-3.ap-southeast-1.aws.neon.tech/db?sslmode=require'))
      .toEqual({ options: '-c statement_timeout=30000' });
    expect(queryLimit('postgresql://u:p@localhost:5432/db'))
      .toEqual({ options: '-c statement_timeout=30000' });
  });

  // Neon's pooler refuses to connect when it is asked for this.
  it('is left out for the pooler', () => {
    expect(queryLimit('postgresql://u:p@ep-a-b-123-pooler.c-3.ap-southeast-1.aws.neon.tech/db'))
      .toEqual({});
  });
});
