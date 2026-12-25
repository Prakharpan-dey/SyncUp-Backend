import crypto from 'crypto';

import type { FastifyInstance, FastifyRequest } from 'fastify';

import { AppError } from '../errors/app-errors.js';
import { hashToken, tokenSubject } from '../utils/token.js';

type KeyedRequest = {
  ip: string;
  headers: { authorization?: string | string[] };
};

/**
 * Rate-limit bucket: the signed-in account, else the client address.
 *
 * Keying everything on the address would put a whole campus network — hundreds
 * of students behind one address — into a single bucket. A signed-in request
 * gets its own.
 *
 * The token is verified, not just decoded. The limiter runs before the auth
 * guard, and a decoded-but-unchecked `sub` would let anyone mint a fresh bucket
 * per request with a made-up token and walk straight past the limit. A forged
 * or malformed one falls back to the address; the auth guard rejects it anyway.
 *
 * An expired token still counts against its own account. Every phone presents
 * one each time its 15 minutes run out, so on the shared address a busy campus
 * network got 429s where the app needed the 401 that tells it to refresh.
 */
export function accountOrIpKey(request: KeyedRequest): string {
  const header = request.headers.authorization;
  if (typeof header === 'string' && header.startsWith('Bearer ')) {
    try {
      return `user:${tokenSubject(header.slice('Bearer '.length))}`;
    } catch {
      // Fall through to the address.
    }
  }
  return `ip:${request.ip}`;
}

/**
 * A short, fixed-length stand-in for an email in a Redis key.
 *
 * Limiters run before the body is validated, so whatever was sent as "email"
 * went into the key as it was: a megabyte of text became a megabyte key that
 * lived for the whole window, one per request, without signing in. Anything
 * that is not text counts as no email at all, and validation rejects it next.
 */
export function emailKey(email: unknown): string {
  if (typeof email !== 'string') return '';
  return crypto.createHash('sha256').update(email.trim().toLowerCase()).digest('hex').slice(0, 32);
}

/**
 * Bucket for refreshing a session: the token itself, not the address.
 *
 * Refreshing carries no sign-in, so this used to fall back to the address at
 * 20 per 15 minutes. Behind one campus or hostel connection the 21st phone was
 * refused, and the app took that as the end of the session.
 */
export function refreshKey(request: { body?: unknown }): string {
  const token = (request.body as { refresh_token?: unknown } | undefined)?.refresh_token;
  return `refresh:${typeof token === 'string' ? hashToken(token).slice(0, 32) : ''}`;
}

/**
 * A second, much higher limit on everything one address sends to a group of
 * endpoints, whatever emails or tokens it varies.
 *
 * Runs as a preHandler because the plugin applies only one configured limit per
 * request, and the first one is taken by the per-email or per-token bucket.
 */
export function addressCeiling(app: FastifyInstance, name: string, max: number) {
  // Absent only where a test builds the routes without the plugin.
  const check = app.hasDecorator('createRateLimit')
    ? app.createRateLimit({
      max,
      timeWindow: '15 minutes',
      keyGenerator: (request: FastifyRequest) => `ceiling:${name}:${request.ip}`,
    })
    : null;

  return async (request: FastifyRequest) => {
    const result = await check?.(request);
    if (result && !result.isAllowed && result.isExceeded) {
      throw new AppError(429, 'Too many requests, please try again later', 'RATE_LIMIT_EXCEEDED');
    }
  };
}
