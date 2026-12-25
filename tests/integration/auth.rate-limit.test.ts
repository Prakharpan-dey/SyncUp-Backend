import { describe, it, expect, beforeEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import rateLimit from '@fastify/rate-limit';

import { errorHandler } from '../../src/core/middleware/error-handler.js';
import { AppError } from '../../src/core/errors/app-errors.js';

const { login, refresh } = vi.hoisted(() => ({ login: vi.fn(), refresh: vi.fn() }));

vi.mock('../../src/modules/auth/auth.service.js', () => ({
  AuthService: class {
    login = login;
    refresh = refresh;
  },
}));
vi.mock('../../src/core/middleware/auth.middleware.js', () => ({
  authGuard: async () => {},
  requireVerifiedEmail: async () => {},
  invalidateAccountCache: vi.fn(),
}));

const { authRoutes } = await import('../../src/modules/auth/auth.routes.js');

let app: FastifyInstance;

beforeEach(async () => {
  vi.clearAllMocks();
  login.mockRejectedValue(new AppError(401, 'Invalid credentials', 'UNAUTHORIZED'));

  // Not buildTestApp(): this test is about the limiter, so it registers one
  // (in-memory) before the routes, which is when per-route limits are wired.
  app = Fastify({ logger: false });
  app.setErrorHandler(errorHandler);
  await app.register(rateLimit, { max: 1000, timeWindow: '1 minute' });
  await app.register(authRoutes, { prefix: '/auth' });
  await app.ready();
});

const attempt = (email: string) =>
  app.inject({
    method: 'POST',
    url: '/auth/login',
    payload: { email, password: 'WrongPass123x' },
  });

describe('the sign-in rate limit', () => {
  /** The limiter sees the body before validation, so this used to be a 500. */
  it('answers a malformed email with 422, not a server error', async () => {
    const res = await app.inject({
      method: 'POST', url: '/auth/login', payload: { email: { a: 1 }, password: 'x' },
    });
    expect(res.statusCode).toBe(422);
  });

  it('stops the sixth attempt at one email from one address', async () => {
    for (let i = 0; i < 5; i++) {
      expect((await attempt('rhea@example.com')).statusCode).toBe(401);
    }
    expect((await attempt('rhea@example.com')).statusCode).toBe(429);
  });

  /**
   * The bug: the limiter ran before the body was parsed, so the email half of
   * its key was always empty and every email from one address shared five
   * attempts — a whole campus network, or before the proxy fix, the whole app.
   */
  it('gives a different email from the same address its own budget', async () => {
    for (let i = 0; i < 5; i++) await attempt('rhea@example.com');
    expect((await attempt('rhea@example.com')).statusCode).toBe(429);

    expect((await attempt('arjun@example.com')).statusCode).toBe(401);
    expect(login).toHaveBeenLastCalledWith(
      'arjun@example.com',
      'WrongPass123x',
      undefined,
      expect.any(String),
    );
  });
});

/**
 * Refreshing used to share 20 attempts per address. Behind one campus
 * connection the 21st phone got a 429, and the app signed it out.
 */
describe('the refresh rate limit', () => {
  const send = (token: string) =>
    app.inject({ method: 'POST', url: '/auth/refresh', payload: { refresh_token: token } });

  beforeEach(() => refresh.mockResolvedValue({ access_token: 'a', refresh_token: 'r' }));

  it('lets every phone on one network refresh', async () => {
    for (let i = 0; i < 40; i++) expect((await send(`phone-${i}`)).statusCode).toBe(200);
  });

  it('stops one token being sent over and over', async () => {
    for (let i = 0; i < 10; i++) expect((await send('same')).statusCode).toBe(200);
    expect((await send('same')).statusCode).toBe(429);
    expect((await send('another phone')).statusCode).toBe(200);
  });
});
