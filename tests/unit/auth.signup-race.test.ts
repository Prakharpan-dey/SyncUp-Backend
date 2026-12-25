import { DrizzleQueryError } from 'drizzle-orm';
import { describe, it, expect, vi } from 'vitest';

const { db } = vi.hoisted(() => ({ db: {} as Record<string, unknown> }));
vi.mock('../../src/core/db/drizzle.js', () => ({ db }));

const { AuthService } = await import('../../src/modules/auth/auth.service.js');

/** Nobody has the email yet, and then the insert loses to someone else's. */
const nobody = { from: () => ({ where: () => ({ limit: async () => [] }) }) };

describe('two people signing up with one email at once', () => {
  it('tells the second it is taken, instead of a server error', async () => {
    const pg = Object.assign(new Error('duplicate key'), { code: '23505' });
    db.select = () => nobody;
    db.insert = () => ({
      values: () => ({
        returning: async () => { throw new DrizzleQueryError('insert …', [], pg); },
      }),
    });

    await expect(new AuthService().signUp({
      email: 'rhea@example.com', password: 'long-enough-1', username: 'rhea', display_name: 'Rhea',
    })).rejects.toMatchObject({ statusCode: 409, code: 'CONFLICT' });
  });
});
