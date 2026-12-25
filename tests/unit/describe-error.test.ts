import { DrizzleQueryError } from 'drizzle-orm';
import { describe, it, expect } from 'vitest';

import { describeError } from '../../src/core/errors/describe-error.js';

/** A failed query's message lists its values, and those went into the logs. */
describe('describeError', () => {
  it('names a failed query by code and text, never by its values', () => {
    const pg = Object.assign(new Error('Key (email)=(rhea@example.com) already exists'), {
      code: '23505', severity: 'ERROR', constraint_name: 'users_email_unique',
    });
    const said = JSON.stringify(describeError(
      new DrizzleQueryError('insert into "users" values ($1, $2)', ['rhea@example.com', '$2b$12$hash'], pg),
    ));

    expect(said).toContain('23505');
    expect(said).toContain('users_email_unique');
    expect(said).toContain('insert into');
    expect(said).not.toContain('rhea@example.com');
    expect(said).not.toContain('$2b$12$hash');
    expect(JSON.stringify(describeError(pg))).not.toContain('rhea@example.com');
  });

  it('keeps an ordinary message, minus any address in it', () => {
    expect(describeError(new Error('Resend API 403: cannot send to rhea@example.com')))
      .toMatchObject({ message: 'Resend API 403: cannot send to <email>' });
    expect(describeError('just text')).toEqual({ message: 'just text' });
  });
});
