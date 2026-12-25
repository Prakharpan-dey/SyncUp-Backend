import { describe, it, expect } from 'vitest';

import jwt from 'jsonwebtoken';

import { accountOrIpKey, emailKey } from '../../src/core/security/rate-limit-key.js';
import { loginSchema } from '../../src/modules/auth/auth.schema.js';
import { loginGuardKeys } from '../../src/modules/auth/login-guard.js';

/**
 * Whatever was sent as "email" used to go into Redis keys as it was, before
 * validation. A megabyte of text became a megabyte key, one per request, with
 * no account needed.
 */
describe('emailKey', () => {
  const huge = `${'a'.repeat(900_000)}@example.com`;

  it('is short however long the input is', () => {
    expect(emailKey(huge)).toHaveLength(32);
    expect(loginGuardKeys.emailAndIp(huge, '203.0.113.7').length).toBeLessThan(80);
    expect(loginGuardKeys.email(huge).length).toBeLessThan(80);
  });

  it('counts capitals and stray spaces as the same address', () => {
    expect(emailKey(' Rhea@Example.com ')).toBe(emailKey('rhea@example.com'));
    expect(emailKey('rhea@example.com')).not.toBe(emailKey('rheb@example.com'));
  });

  it('does not throw on something that is not text', () => {
    for (const bad of [undefined, null, 5, {}, ['a@b.co']]) expect(emailKey(bad)).toBe('');
  });

  it('is backed by a length limit on the address itself', () => {
    expect(loginSchema.safeParse({ email: huge, password: 'x' }).success).toBe(false);
  });
});

/** An expired login fell into the bucket everyone on the network shares. */
describe('accountOrIpKey', () => {
  const secret = process.env.JWT_ACCESS_SECRET!;
  const key = (token: string) =>
    accountOrIpKey({ ip: '203.0.113.7', headers: { authorization: `Bearer ${token}` } });

  it('counts an expired token against its own account', () => {
    expect(key(jwt.sign({ sub: 'u1' }, secret, { expiresIn: -60 }))).toBe('user:u1');
  });

  it('counts a forged token against the address', () => {
    expect(key(jwt.sign({ sub: 'u1' }, 'someone-elses-secret-32-characters!'))).toBe('ip:203.0.113.7');
  });
});
