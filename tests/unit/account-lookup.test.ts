import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import jwt from 'jsonwebtoken';

import { createDbMock } from '../helpers/db-mock.js';

const dbMock = createDbMock();
vi.mock('../../src/core/db/drizzle.js', () => ({ db: dbMock.db }));

const { redis } = await import('../../src/core/redis/redis.js');
const { authGuard, startAccountLookup } = await import('../../src/core/middleware/auth.middleware.js');
const { signAccessToken } = await import('../../src/core/utils/token.js');
const { env } = await import('../../src/core/config/env.js');

const get = redis.get as unknown as Mock;
const USER = '11111111-0000-0000-0000-000000000001';
const VERIFIED = JSON.stringify({ exists: true, verified: true });
const UNVERIFIED = JSON.stringify({ exists: true, verified: false });

/** What happened, in order. */
let events: string[];
let limiter: () => Promise<void>;
/** Stands in for the time a body takes to arrive. */
let upload: () => void;
let app: FastifyInstance;

beforeEach(async () => {
  vi.clearAllMocks();
  dbMock.reset();
  events = [];
  limiter = async () => {};
  upload = () => {};
  get.mockImplementation(async () => { events.push('read'); return VERIFIED; });

  app = Fastify({ logger: false });
  app.addHook('onRequest', startAccountLookup);
  app.addHook('onRequest', async () => {
    events.push('limiter');
    await limiter();
    events.push('limiter answered');
  });
  app.addHook('preValidation', async () => upload());
  app.get('/guarded', { preHandler: authGuard }, async (request) => ({
    userId: request.userId, verified: request.userEmailVerified,
  }));
  await app.ready();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await app.close();
});

const ask = (token?: string, url = '/guarded') => app.inject({
  method: 'GET', url, headers: token ? { authorization: `Bearer ${token}` } : {},
});

describe('reading the account alongside the rate limiter', () => {
  it('sends the read before the limiter has answered, and only once', async () => {
    const res = await ask(signAccessToken(USER));

    expect(res.json()).toEqual({ userId: USER, verified: true });
    expect(events).toEqual(['read', 'limiter', 'limiter answered']);
  });

  it('stays away from the database when the limiter refuses', async () => {
    get.mockResolvedValue(null);
    limiter = async () => { throw Object.assign(new Error('slow down'), { statusCode: 429 }); };

    expect((await ask(signAccessToken(USER))).statusCode).toBe(429);
    expect(dbMock.called('select')).toBe(false);
  });

  it('reads nothing for a missing, forged or expired token', async () => {
    const expired = jwt.sign({ sub: USER }, env.JWT_ACCESS_SECRET, { expiresIn: -5 });
    const forged = jwt.sign({ sub: USER }, 'someone-elses-secret-of-enough-length');

    for (const token of [undefined, forged, expired]) {
      expect((await ask(token)).statusCode).toBe(401);
    }
    expect(get).not.toHaveBeenCalled();
  });

  /** Unknown routes are not rate limited, so each would be a free trip. */
  it('reads nothing for a route that does not exist', async () => {
    expect((await ask(signAccessToken(USER), '/nope')).statusCode).toBe(404);
    expect(get).not.toHaveBeenCalled();
  });

  it('asks again when the body took long enough for the answer to go stale', async () => {
    get.mockResolvedValueOnce(VERIFIED).mockResolvedValueOnce(UNVERIFIED);
    const now = performance.now.bind(performance);
    upload = () => { vi.spyOn(performance, 'now').mockImplementation(() => now() + 1500); };

    expect((await ask(signAccessToken(USER))).json()).toEqual({ userId: USER, verified: false });
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('falls back to the database when Redis fails', async () => {
    get.mockRejectedValue(new Error('redis is down'));
    dbMock.queueRows([{ id: USER, emailVerifiedAt: new Date() }]);

    expect((await ask(signAccessToken(USER))).json()).toEqual({ userId: USER, verified: true });
  });

  it('refuses an account the cache says is gone', async () => {
    get.mockResolvedValue(JSON.stringify({ exists: false, verified: false }));
    expect((await ask(signAccessToken(USER))).json()).toMatchObject({ code: 'ACCOUNT_GONE' });
  });
});
