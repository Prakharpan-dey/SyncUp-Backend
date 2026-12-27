import { FastifyRequest, FastifyReply } from 'fastify';
import { eq } from 'drizzle-orm';

import { verifyAccessToken } from '../utils/token.js';
import { db } from '../db/drizzle.js';
import { users } from '../db/schema/index.js';
import { redis } from '../redis/redis.js';

// Augment FastifyRequest to include userId
declare module 'fastify' {
  interface FastifyRequest {
    userId: string;
    /** The sign-in this request came from, when its token says. */
    sessionId?: string;
    /** True once the user has confirmed their email address. */
    userEmailVerified: boolean;
    /** Set by `startAccountLookup`, for `authGuard` to collect. */
    accountLookup?: AccountLookup;
  }
}

/** Cached account state, keyed by user id. */
type AccountState = { exists: boolean; verified: boolean };

const CACHE_PREFIX = 'auth:user:';
/**
 * The TTL is a backstop, not how a change takes effect: `invalidateAccountCache`
 * is called directly on deletion, verification and change-email, and writes
 * through shared Redis so every instance sees it at once.
 *
 * At 30s it was short enough that opening a second screen already missed, so
 * most requests paid for both the Redis lookup and the query it was meant to
 * save.
 */
const CACHE_TTL_SECONDS = 300;

/** A cache read already on its way when the guard comes to need it. */
interface AccountLookup {
  userId: string;
  state: Promise<{ value: AccountState | null; answeredAt: number }>;
}

/**
 * How old an early answer may be. The guard runs once the body has arrived, and
 * a client decides how long that takes: without this, holding an upload open
 * would hold on to an account since deleted, or an email since unconfirmed.
 */
const LOOKUP_MAX_AGE_MS = 1000;

async function readCachedState(userId: string): Promise<AccountState | null> {
  try {
    const cached = await redis.get(`${CACHE_PREFIX}${userId}`);
    return cached ? JSON.parse(cached) as AccountState : null;
  } catch {
    // Redis being unavailable must not lock everyone out — fall through to the
    // database and treat the cache as a pure optimization.
    return null;
  }
}

/**
 * Sends the guard's cache read as the request arrives, so that it travels with
 * the rate limiter's trip to Redis instead of after it.
 *
 * It decides nothing: the guard still checks the token itself. Nor does it go to
 * the database when the cache is empty, which has to wait for the limiter.
 */
export function startAccountLookup(
  request: FastifyRequest,
  _reply: FastifyReply,
  done: () => void,
): void {
  const header = request.headers.authorization;
  // Unknown routes are not rate limited, so they must not cost a trip.
  if (!request.is404 && header?.startsWith('Bearer ')) {
    try {
      const { sub: userId } = verifyAccessToken(header.split(' ')[1]);
      request.accountLookup = {
        userId,
        state: readCachedState(userId).then((value) => ({ value, answeredAt: performance.now() })),
      };
    } catch {
      // Not a valid token. The guard answers that, where there is one.
    }
  }
  done();
}

async function loadAccountState(userId: string, lookup?: AccountLookup): Promise<AccountState> {
  const cacheKey = `${CACHE_PREFIX}${userId}`;

  const early = lookup?.userId === userId ? await lookup.state : undefined;
  const cached = early && performance.now() - early.answeredAt <= LOOKUP_MAX_AGE_MS
    ? early.value
    : await readCachedState(userId);
  if (cached) return cached;

  const [row] = await db
    .select({ id: users.id, emailVerifiedAt: users.emailVerifiedAt })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);

  const state: AccountState = {
    exists: Boolean(row),
    verified: Boolean(row?.emailVerifiedAt),
  };

  try {
    await redis.set(cacheKey, JSON.stringify(state), 'EX', CACHE_TTL_SECONDS);
  } catch {
    // Same as above — a failed cache write is not a request failure.
  }

  return state;
}

/**
 * Drops the cached state for a user.
 *
 * Call after anything that should take effect before the TTL lapses: deleting
 * an account, confirming an email address.
 */
export async function invalidateAccountCache(userId: string): Promise<void> {
  try {
    await redis.del(`${CACHE_PREFIX}${userId}`);
  } catch {
    // Worst case the change is visible one TTL later.
  }
}

/**
 * Verifies the bearer token AND that the account behind it still exists.
 *
 * Signature verification alone is not enough: access tokens live for 15 minutes
 * and carry no revocation state, so a deleted or logged-out user would keep
 * full API access until their token expired.
 */
export async function authGuard(request: FastifyRequest, reply: FastifyReply) {
  const authHeader = request.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) {
    return reply.status(401).send({ message: 'Missing authentication token', code: 'UNAUTHORIZED' });
  }

  let userId: string;
  let sessionId: string | undefined;
  try {
    const token = authHeader.split(' ')[1];
    ({ sub: userId, sid: sessionId } = verifyAccessToken(token));
  } catch {
    return reply.status(401).send({ message: 'Invalid or expired token', code: 'UNAUTHORIZED' });
  }

  const account = await loadAccountState(userId, request.accountLookup);
  if (!account.exists) {
    return reply.status(401).send({ message: 'Account no longer exists', code: 'ACCOUNT_GONE' });
  }

  request.userId = userId;
  request.sessionId = sessionId;
  request.userEmailVerified = account.verified;
}

/**
 * Gates the social surface (feed, friends, groups) on a confirmed email
 * address, so an unverified account cannot impersonate someone by signing up
 * with their address and being found in friend search.
 *
 * Must run after `authGuard`, which populates `userEmailVerified`.
 */
export async function requireVerifiedEmail(request: FastifyRequest, reply: FastifyReply) {
  if (!request.userEmailVerified) {
    return reply.status(403).send({
      message: 'Verify your email address to use social features',
      // Distinct code so the app can route to the verification screen rather
      // than showing a generic permission error.
      code: 'EMAIL_NOT_VERIFIED',
    });
  }
}
