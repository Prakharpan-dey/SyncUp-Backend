import { describe, it, expect, beforeEach, vi } from 'vitest';

import { redis } from '../../src/core/redis/redis.js';
import { MAIL_LIMIT, mailAllowed } from '../../src/modules/auth/login-guard.js';

const answer = (count: number) =>
  vi.mocked(redis.pipeline().exec).mockResolvedValueOnce([[null, count], [null, 1]]);

beforeEach(() => vi.clearAllMocks());

/** Anyone could bury someone's inbox in reset emails from many networks. */
describe('mailAllowed', () => {
  it('allows three an hour to one address, then stops', async () => {
    answer(MAIL_LIMIT);
    await expect(mailAllowed('reset', 'rhea@example.com')).resolves.toBe(true);
    answer(MAIL_LIMIT + 1);
    await expect(mailAllowed('reset', 'rhea@example.com')).resolves.toBe(false);
  });

  it('does not lock people out of a reset when Redis is down', async () => {
    vi.mocked(redis.pipeline().exec).mockRejectedValueOnce(new Error('redis unreachable'));
    await expect(mailAllowed('reset', 'rhea@example.com')).resolves.toBe(true);
  });
});
