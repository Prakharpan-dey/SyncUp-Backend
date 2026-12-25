import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import { env } from '../config/env.js';

const JWT_ALGORITHM = 'HS256' as const;

/**
 * [sessionId] says which sign-in the token belongs to, so what a device does with
 * it — registering for notifications, above all — can end with that session.
 */
export function signAccessToken(userId: string, sessionId?: string): string {
  const claims = { sub: userId, ...(sessionId ? { sid: sessionId } : {}) };
  return jwt.sign(claims, env.JWT_ACCESS_SECRET, {
    expiresIn: env.JWT_ACCESS_EXPIRY as any,
    algorithm: JWT_ALGORITHM,
  });
}

/** `sid` is missing from tokens issued before sessions were recorded in them. */
export function verifyAccessToken(token: string): { sub: string; sid?: string } {
  // Pin the algorithm explicitly — never let the token's own header choose it.
  return jwt.verify(token, env.JWT_ACCESS_SECRET, {
    algorithms: [JWT_ALGORITHM],
  }) as { sub: string; sid?: string };
}

/**
 * The account a token was issued to, even if it has since expired.
 *
 * For counting requests only, never for letting one in: the signature is still
 * checked, so the id cannot be made up, but an expired token proves nothing
 * about who is holding it now.
 */
export function tokenSubject(token: string): string {
  const { sub } = jwt.verify(token, env.JWT_ACCESS_SECRET, {
    algorithms: [JWT_ALGORITHM],
    ignoreExpiration: true,
  }) as { sub: string };
  return sub;
}

export function generateRefreshToken(): string {
  return crypto.randomBytes(40).toString('hex');
}

export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}
