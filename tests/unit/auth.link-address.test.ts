import { describe, it, expect, beforeEach, vi } from 'vitest';

import { createDbMock } from '../helpers/db-mock.js';

const dbMock = createDbMock();
vi.mock('../../src/core/db/drizzle.js', () => ({ db: dbMock.db }));

const { AuthService } = await import('../../src/modules/auth/auth.service.js');

const link = (type: string, email: string | null) => ({
  id: 't1', userId: 'u1', type, email, usedAt: null, expiresAt: new Date(Date.now() + 60_000),
});

beforeEach(() => dbMock.reset());

/** A link sent to one address could confirm another the account had moved to. */
describe('an emailed link proves only the address it went to', () => {
  it('is refused when no account row still has that address', async () => {
    dbMock.queueMany([link('email_verify', 'old@example.com')], [{ id: 't1' }], []);
    await expect(new AuthService().confirmEmailVerification('raw'))
      .rejects.toMatchObject({ statusCode: 400, code: 'INVALID_TOKEN' });
  });

  it('cannot reset the password after a move either, and is not spent', async () => {
    dbMock.queueMany([link('password_reset', 'old@example.com')], [{ id: 'u1', email: 'new@example.com' }]);
    await expect(new AuthService().resetPassword('raw', 'new-password-1'))
      .rejects.toMatchObject({ code: 'INVALID_TOKEN' });
    expect(dbMock.called('update')).toBe(false);
  });
});
