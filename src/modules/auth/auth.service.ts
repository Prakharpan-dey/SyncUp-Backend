import { db } from '../../core/db/drizzle.js';
import { users, refreshTokens, groups, groupMembers, userDevices } from '../../core/db/schema/index.js';
import crypto from 'crypto';
import { eq, and, or, ne, desc, isNull, sql } from 'drizzle-orm';
import { hashPassword, comparePassword } from '../../core/utils/password.js';
import { signAccessToken, generateRefreshToken, hashToken } from '../../core/utils/token.js';
import { invalidateAccountCache } from '../../core/middleware/auth.middleware.js';
import { redis } from '../../core/redis/redis.js';
import { enqueueEmail } from '../../core/queues/email.queue.js';
import { AppError } from '../../core/errors/app-errors.js';
import { env } from '../../core/config/env.js';
import { AuthTokenService, invalidLink } from './auth-token.service.js';
import { verificationEmail, passwordResetEmail, emailChangedNotice } from './emails/templates.js';
import {
  assertNotLockedOut, clearLoginFailures, mailAllowed, recordLoginFailure,
} from './login-guard.js';
import { describeError } from '../../core/errors/describe-error.js';

/** The transaction handle Drizzle hands to `db.transaction`. */
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * How long a just-rotated refresh token still works.
 *
 * Two parallel refreshes from the same client, or a request retried after the
 * device came back online, will present a token revoked seconds ago. Without a
 * window that trips reuse detection and signs the user out.
 *
 * 15s was too tight for a phone on a weak connection: a queued retry that took
 * longer than that to reach the server read as an attack and ended the session.
 */
const REFRESH_REUSE_GRACE_MS = 60_000;

/**
 * A throwaway hash to compare against when no account matches, so a failed
 * login costs the same wall-clock time whether or not the email exists.
 *
 * Computed once on first miss and reused — hashing per request would be a
 * self-inflicted CPU cost on exactly the endpoint attackers hammer.
 */
let dummyHashPromise: Promise<string> | null = null;
function dummyPasswordHash(): Promise<string> {
  dummyHashPromise ??= hashPassword('not-a-real-password-placeholder');
  return dummyHashPromise;
}

/**
 * A signed-in user got their own password wrong while confirming something.
 *
 * 403, not 401. The app takes a 401 to mean its session needs refreshing, so it
 * refreshed and sent the same wrong password again: one typo spent two of the
 * attempts allowed before the account locks.
 */
const incorrectPassword = () => new AppError(403, 'Incorrect password', 'INCORRECT_PASSWORD');

/** Postgres unique-constraint violation. */
function isUniqueViolation(error: unknown): boolean {
  // Drizzle wraps the driver's error, so the code is on `cause`. Looking only at
  // the outer one never matched, and the loser of a race got a 500.
  const e = error as { code?: string; cause?: { code?: string } } | null | undefined;
  return (e?.code ?? e?.cause?.code) === '23505';
}

/**
 * Builds a link for an email.
 *
 * These point at the API's own browser-facing routes rather than a `syncup://`
 * deep link. An email link is opened from wherever the user reads their mail —
 * desktop webmail, an in-app browser, a phone without the app — and a custom
 * scheme renders as a blank page in all of those.
 */
function buildEmailLink(path: string, token: string): string {
  const base = env.PUBLIC_APP_URL.replace(/\/+$/, '');
  return `${base}/auth/${path}?token=${encodeURIComponent(token)}`;
}

export class AuthService {
  private readonly authTokens = new AuthTokenService();

  private get refreshExpiryMs() {
    return env.JWT_REFRESH_EXPIRY_DAYS * 24 * 60 * 60 * 1000;
  }

  async signUp(data: {
    email: string;
    password: string;
    username: string;
    display_name: string;
    device_label?: string;
  }) {
    // Check email uniqueness
    const existingEmail = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, data.email))
      .limit(1);
    if (existingEmail.length > 0) {
      throw new AppError(409, 'Email already registered', 'CONFLICT', 'email');
    }

    // Check username uniqueness — case-insensitively, matching the
    // uq_users_username_lower index.
    const existingUsername = await db
      .select({ id: users.id })
      .from(users)
      .where(sql`lower(${users.username}) = lower(${data.username})`)
      .limit(1);
    if (existingUsername.length > 0) {
      throw new AppError(409, 'Username already taken', 'CONFLICT', 'username');
    }

    // Create user
    const passwordHash = await hashPassword(data.password);

    let user: typeof users.$inferSelect;
    try {
      [user] = await db
        .insert(users)
        .values({
          email: data.email,
          passwordHash,
          username: data.username,
          displayName: data.display_name,
        })
        .returning();
    } catch (error) {
      // The checks above are not transactional, so two concurrent signups can
      // both pass them and race to the INSERT. Without this the loser surfaces
      // as a 500 rather than the 409 they actually deserve.
      if (isUniqueViolation(error)) {
        throw new AppError(409, 'Email or username already taken', 'CONFLICT');
      }
      throw error;
    }

    // Generate tokens
    const { accessToken, refreshToken } = await this.generateTokenPair(user.id, {
      deviceLabel: data.device_label ?? null,
    });

    // Fire-and-forget: a mail failure must not fail the signup. The user is
    // already able to use tasks and attendance; verification only gates the
    // social surface, and they can request a new link at any time.
    void this.sendVerificationEmail(user).catch((err) => {
      console.error('[Auth] Failed to enqueue verification email:', describeError(err));
    });

    return {
      user: this.sanitizeUser(user),
      access_token: accessToken,
      refresh_token: refreshToken,
    };
  }

  async login(email: string, password: string, deviceLabel?: string, ip?: string) {
    await assertNotLockedOut(email, ip);

    const [user] = await db
      .select()
      .from(users)
      .where(eq(users.email, email))
      .limit(1);

    // Always spend a bcrypt comparison, even when there is no account. Bailing
    // out early made an unknown email (~1ms) trivially distinguishable from a
    // wrong password (~250ms), which turns this endpoint into a way to discover
    // who has registered.
    const hashToCompare = user?.passwordHash ?? (await dummyPasswordHash());
    const valid = await comparePassword(password, hashToCompare);

    if (!user || !user.passwordHash || !valid) {
      await recordLoginFailure(email, ip);
      throw new AppError(401, 'Invalid credentials', 'UNAUTHORIZED');
    }

    // A correct password clears the slate, so a user who mistypes a few times
    // and then succeeds is not carrying a countdown into their next session.
    await clearLoginFailures(email, ip);

    // Checking a password takes long enough for a reset to happen meanwhile. So
    // take a turn on the user's row, as a reset does, and make sure the password
    // just checked is still the one: a reset under way finishes first and this
    // is refused, or this finishes first and the reset ends it.
    const { accessToken, refreshToken } = await db.transaction(async (tx) => {
      const [now] = await tx.select({ passwordHash: users.passwordHash }).from(users)
        .where(eq(users.id, user.id)).for('no key update').limit(1);
      if (now && now.passwordHash !== user.passwordHash) {
        throw new AppError(401, 'Invalid credentials', 'UNAUTHORIZED');
      }
      return this.generateTokenPair(user.id, { deviceLabel: deviceLabel ?? null }, tx);
    });

    return {
      user: this.sanitizeUser(user),
      access_token: accessToken,
      refresh_token: refreshToken,
    };
  }

  /**
   * Refresh token rotation with reuse detection.
   *
   * Replaying a token that was already rotated away normally means it was
   * stolen, so every session for that user is killed. The exception is the
   * grace window below: a client that fired two refreshes at once, or retried
   * a request queued while offline, will legitimately present a token that was
   * revoked moments ago. Treating that as theft would sign honest users out of
   * every device at random.
   */
  async refresh(token: string) {
    const tokenHash = hashToken(token);

    // Everything is decided while holding the user's row, which a password reset
    // also takes. Refreshes arriving together used to each read the token as
    // live and each issue a new one, and one racing a reset could be issued
    // after the reset had finished ending sessions, and so outlive it.
    const outcome = await db.transaction(async (tx) => {
      const [owner] = await tx
        .select({ userId: refreshTokens.userId })
        .from(refreshTokens)
        .where(eq(refreshTokens.tokenHash, tokenHash))
        .limit(1);
      if (!owner) return { refused: ['Invalid refresh token', 'UNAUTHORIZED'] as const };

      await this.lockUser(tx, owner.userId);

      return this.rotate(tx, tokenHash);
    });

    // Thrown out here, not inside: an exception would roll back the revocation
    // that detecting a stolen token has just made.
    if ('refused' in outcome) throw new AppError(401, outcome.refused[0], outcome.refused[1]);
    return { access_token: outcome.accessToken, refresh_token: outcome.refreshToken };
  }

  /** The rotation itself. The caller holds the user's row. */
  private async rotate(
    tx: Transaction, tokenHash: string,
  ): Promise<
    { accessToken: string; refreshToken: string } | { refused: readonly [string, string] }
  > {
    const [stored] = await tx
      .select()
      .from(refreshTokens)
      .where(eq(refreshTokens.tokenHash, tokenHash))
      .limit(1);
    if (!stored) return { refused: ['Invalid refresh token', 'UNAUTHORIZED'] };

    const session = { sessionId: stored.sessionId, deviceLabel: stored.deviceLabel };

    if (stored.isRevoked) {
      const revokedMsAgo = stored.revokedAt
        ? Date.now() - stored.revokedAt.getTime()
        : Number.POSITIVE_INFINITY;

      if (revokedMsAgo > REFRESH_REUSE_GRACE_MS) {
        // Scoped to the offending session, not the whole account. A stolen or
        // stale token compromises one device; revoking every session punished
        // the user's other devices for it, and a single client-side race was
        // enough to sign them out everywhere at once.
        await tx
          .update(refreshTokens)
          .set({ isRevoked: true, revokedAt: new Date() })
          .where(eq(refreshTokens.sessionId, stored.sessionId));
        await this.dropDevices(tx, stored.userId, stored.sessionId);
        return {
          refused: ['Refresh token reuse detected. This session has been revoked.', 'TOKEN_REUSE'],
        };
      }

      // Inside the window: hand back the live token for this session rather
      // than minting another, so concurrent refreshes converge instead of
      // racing each other into a reuse trip.
      const [current] = await tx
        .select()
        .from(refreshTokens)
        .where(and(
          eq(refreshTokens.sessionId, stored.sessionId),
          eq(refreshTokens.isRevoked, false),
        ))
        .limit(1);

      if (!current || current.expiresAt < new Date()) {
        return { refused: ['Refresh token expired', 'UNAUTHORIZED'] };
      }

      // The raw token is unrecoverable from its hash, so the session is
      // re-issued instead — same sessionId, so this stays one device.
      await tx.update(refreshTokens)
        .set({ isRevoked: true, revokedAt: new Date() })
        .where(eq(refreshTokens.id, current.id));
      return this.generateTokenPair(stored.userId, session, tx);
    }

    // Token expired
    if (stored.expiresAt < new Date()) {
      return { refused: ['Refresh token expired', 'UNAUTHORIZED'] };
    }

    // Rotate: revoke old, issue new — carrying the session forward so this
    // stays the same device.
    await tx
      .update(refreshTokens)
      .set({ isRevoked: true, revokedAt: new Date() })
      .where(eq(refreshTokens.id, stored.id));
    return this.generateTokenPair(stored.userId, session, tx);
  }

  /**
   * Signs out one device.
   *
   * Previously this revoked every token the user had, so logging out on a phone
   * silently killed the tablet and laptop too. Now only the presented token's
   * session ends; `logoutAll` remains for the deliberate case.
   *
   * The push token for that device is dropped as well — otherwise a signed-out
   * phone keeps receiving the previous user's notifications, which on a shared
   * device leaks them to whoever signs in next.
   */
  async logout(userId: string, refreshToken?: string, fcmToken?: string) {
    if (fcmToken) {
      await db.delete(userDevices).where(and(
        eq(userDevices.token, fcmToken),
        eq(userDevices.userId, userId),
      ));
    }

    if (!refreshToken) {
      // No token supplied — an older client, or the token was already lost.
      // Ending every session is the safe reading of "log me out".
      return this.logoutAll(userId);
    }

    const [stored] = await db
      .select({ sessionId: refreshTokens.sessionId })
      .from(refreshTokens)
      .where(and(
        eq(refreshTokens.tokenHash, hashToken(refreshToken)),
        eq(refreshTokens.userId, userId),
      ))
      .limit(1);

    // An unrecognised token is already useless; nothing to do.
    if (!stored) return;

    await db
      .update(refreshTokens)
      .set({ isRevoked: true, revokedAt: new Date() })
      .where(eq(refreshTokens.sessionId, stored.sessionId));
    // The app may not have had a push token to send with the request.
    await db.delete(userDevices).where(and(
      eq(userDevices.userId, userId),
      eq(userDevices.sessionId, stored.sessionId),
    ));
  }

  /** Ends every session for the user, on every device. */
  async logoutAll(userId: string) {
    await db
      .update(refreshTokens)
      .set({ isRevoked: true, revokedAt: new Date() })
      .where(eq(refreshTokens.userId, userId));

    await db.delete(userDevices).where(eq(userDevices.userId, userId));
  }

  /**
   * Sessions for a "signed in devices" screen.
   *
   * Grouped by session rather than by token, since rotation creates a new row
   * every 15 minutes and listing those would be meaningless.
   */
  async listSessions(userId: string, currentRefreshToken?: string) {
    const rows = await db
      .select({
        sessionId: refreshTokens.sessionId,
        deviceLabel: refreshTokens.deviceLabel,
        createdAt: refreshTokens.createdAt,
        expiresAt: refreshTokens.expiresAt,
      })
      .from(refreshTokens)
      .where(and(
        eq(refreshTokens.userId, userId),
        eq(refreshTokens.isRevoked, false),
      ))
      .orderBy(desc(refreshTokens.createdAt));

    let currentSessionId: string | null = null;
    if (currentRefreshToken) {
      const [current] = await db
        .select({ sessionId: refreshTokens.sessionId })
        .from(refreshTokens)
        .where(eq(refreshTokens.tokenHash, hashToken(currentRefreshToken)))
        .limit(1);
      currentSessionId = current?.sessionId ?? null;
    }

    const seen = new Set<string>();
    return rows
      .filter((r) => r.expiresAt > new Date())
      .filter((r) => (seen.has(r.sessionId) ? false : seen.add(r.sessionId)))
      .map((r) => ({
        session_id: r.sessionId,
        device_label: r.deviceLabel,
        signed_in_at: r.createdAt.toISOString(),
        is_current: r.sessionId === currentSessionId,
      }));
  }

  /** Revokes one session by id — the "sign out this device" action. */
  async revokeSession(userId: string, sessionId: string) {
    const revoked = await db.transaction(async (tx) => {
      await this.lockUser(tx, userId);
      const rows = await tx
        .update(refreshTokens)
        .set({ isRevoked: true, revokedAt: new Date() })
        .where(and(
          eq(refreshTokens.userId, userId),
          eq(refreshTokens.sessionId, sessionId),
        ))
        .returning({ id: refreshTokens.id });
      if (rows.length > 0) await this.dropDevices(tx, userId, sessionId);
      return rows;
    });

    if (revoked.length === 0) {
      throw new AppError(404, 'Session not found', 'NOT_FOUND');
    }
  }

  /**
   * Stops notifications to the device behind a session that has ended.
   *
   * Registrations from before sessions were recorded cannot be told apart, so
   * they go too. Each device registers again the next time the app starts, and
   * one that has been signed out no longer can.
   */
  private async dropDevices(tx: Transaction, userId: string, sessionId: string) {
    await tx.delete(userDevices).where(and(
      eq(userDevices.userId, userId),
      or(eq(userDevices.sessionId, sessionId), isNull(userDevices.sessionId)),
    ));
  }

  /** Makes everything that starts or ends this user's sessions take turns. */
  private async lockUser(tx: Transaction, userId: string) {
    await tx.select({ id: users.id }).from(users)
      .where(eq(users.id, userId)).for('no key update').limit(1);
  }

  /**
   * Registers a device for push, taking ownership of the token.
   *
   * The token is unique across the table, so claiming one already registered
   * to another account moves it. Without that, anyone could submit a victim's
   * token and have notifications delivered to their phone.
   *
   * Refused once [sessionId] has ended. An access token outlives its session by
   * up to 15 minutes, long enough for someone just locked out by a password
   * reset to sign their own phone up for the owner's notifications.
   */
  async registerDevice(
    userId: string, token: string, platform: 'android' | 'ios' | 'web', sessionId?: string,
  ) {
    await db.transaction(async (tx) => {
      if (sessionId) {
        await this.lockUser(tx, userId);
        const [live] = await tx.select({ id: refreshTokens.id }).from(refreshTokens)
          .where(and(
            eq(refreshTokens.sessionId, sessionId),
            eq(refreshTokens.userId, userId),
            eq(refreshTokens.isRevoked, false),
          )).limit(1);
        if (!live) throw new AppError(401, 'This session has ended', 'UNAUTHORIZED');
      }

      const row = {
        userId, platform, sessionId: sessionId ?? null, lastSeenAt: new Date(),
      };
      await tx.insert(userDevices)
        .values({ token, ...row })
        .onConflictDoUpdate({ target: userDevices.token, set: row });
    });
  }

  /**
   * Permanently removes the account and everything it owns.
   *
   * A real DELETE, so the ON DELETE CASCADE foreign keys finally fire and take
   * tasks, subjects, attendance sessions, friendships, group memberships, feed
   * items, notifications and refresh tokens with them. It also frees the email
   * and username immediately, which soft-deleting did not — the old behaviour
   * left the address permanently unusable, including by its real owner.
   *
   * Two things must be handled before the cascade runs, and both are inside the
   * same transaction so a failure leaves the account intact.
   */
  async deleteAccount(userId: string, password: string, ip?: string) {
    const [user] = await db
      .select()
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);

    if (!user) throw new AppError(404, 'User not found', 'NOT_FOUND');

    // Re-authenticate: a stolen 15-minute access token should not be enough to
    // irreversibly destroy someone's account.
    //
    // An OAuth-created user has no password hash and therefore nothing to
    // confirm against; identity there rests on the token alone.
    if (user.passwordHash) {
      // Shares the sign-in counters, so this is no side door for guessing.
      await assertNotLockedOut(user.email, ip);
      const valid = await comparePassword(password, user.passwordHash);
      if (!valid) {
        await recordLoginFailure(user.email, ip);
        throw incorrectPassword();
      }
    }

    await this.performDeletion(userId);
  }

  /**
   * Deletion entry point for the public web form.
   *
   * Google Play requires an account-deletion route reachable without installing
   * the app, so this authenticates by email and password rather than a session.
   * Errors are deliberately identical for an unknown address and a wrong
   * password — an unauthenticated endpoint that distinguishes them tells an
   * attacker which emails are registered.
   */
  async deleteAccountByCredentials(email: string, password: string, ip?: string) {
    await assertNotLockedOut(email, ip);

    const [user] = await db
      .select()
      .from(users)
      .where(eq(users.email, email))
      .limit(1);

    // Always spend a comparison so a missing account and a wrong password take
    // the same time, matching the reasoning in `login`.
    const hashToCompare = user?.passwordHash ?? (await dummyPasswordHash());
    const valid = await comparePassword(password, hashToCompare);

    if (!user || !user.passwordHash || !valid) {
      await recordLoginFailure(email, ip);
      throw new AppError(401, 'Invalid email or password', 'UNAUTHORIZED');
    }

    await this.performDeletion(user.id);
  }

  /** The deletion itself, shared by the in-app and web entry points. */
  private async performDeletion(userId: string) {
    await db.transaction(async (tx) => {
      await this.reassignOwnedGroups(tx, userId);
      await this.scrubUserFromFeedInteractions(tx, userId);

      // Cascades handle everything owned by this row.
      await tx.delete(users).where(eq(users.id, userId));
    });

    await invalidateAccountCache(userId);
  }

  /**
   * Hands each group the user owns to its longest-tenured other member, or
   * deletes it when they were the only one left.
   *
   * `groups.owner_id` cascades, so without this the group and every message of
   * its history would disappear the moment its creator left.
   */
  private async reassignOwnedGroups(tx: Transaction, userId: string) {
    const owned = await tx
      .select({ id: groups.id })
      .from(groups)
      .where(eq(groups.ownerId, userId));

    for (const group of owned) {
      const [successor] = await tx
        .select({ userId: groupMembers.userId })
        .from(groupMembers)
        .where(and(
          eq(groupMembers.groupId, group.id),
          ne(groupMembers.userId, userId),
        ))
        .orderBy(groupMembers.joinedAt)
        .limit(1);

      if (successor) {
        await tx.update(groups)
          .set({ ownerId: successor.userId, updatedAt: new Date() })
          .where(eq(groups.id, group.id));
        await tx.update(groupMembers)
          .set({ role: 'owner' })
          .where(and(
            eq(groupMembers.groupId, group.id),
            eq(groupMembers.userId, successor.userId),
          ));
      } else {
        await tx.delete(groups).where(eq(groups.id, group.id));
      }
    }
  }

  /**
   * Keeps the reaction counts on *other* people's posts honest before the
   * user's reaction rows go with the cascade.
   *
   * One indexed statement (`idx_feed_reactions_user_id`). While reactions were
   * a JSONB array on each post, this scanned every post in the table twice.
   */
  private async scrubUserFromFeedInteractions(tx: Transaction, userId: string) {
    await tx.execute(sql`
      UPDATE feed_items f
      SET reaction_count = GREATEST(f.reaction_count - 1, 0)
      FROM feed_reactions r
      WHERE r.user_id = ${userId} AND r.feed_item_id = f.id
    `);
  }

  // ── Email verification ──

  private async sendVerificationEmail(user: typeof users.$inferSelect) {
    // Before issuing: a new link cancels the last one, so dropping the email
    // afterwards would leave the user with no working link at all.
    if (!(await mailAllowed('verify', user.email))) return;

    const raw = await this.authTokens.issue(user.id, 'email_verify', user.email);
    const url = buildEmailLink('verify-email', raw);
    const { subject, html } = verificationEmail({
      displayName: user.displayName,
      url,
    });
    await enqueueEmail({ to: user.email, subject, html });
  }

  /** Re-sends the verification link. No-ops if already verified. */
  async requestEmailVerification(userId: string) {
    const [user] = await db.select().from(users)
      .where(eq(users.id, userId)).limit(1);
    if (!user) throw new AppError(404, 'User not found', 'NOT_FOUND');

    if (user.emailVerifiedAt) {
      return { already_verified: true };
    }

    await this.sendVerificationEmail(user);
    return { already_verified: false };
  }

  async confirmEmailVerification(token: string) {
    const { userId, email } = await this.authTokens.consume(token, 'email_verify');

    // Only the address the link went to has been proven. If the account moved
    // to another one meanwhile, confirming that would vouch for an address
    // nobody has shown they own.
    const confirmed = await db.update(users)
      .set({ emailVerifiedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(users.id, userId), email ? eq(users.email, email) : undefined))
      .returning({ id: users.id });
    if (confirmed.length === 0) throw invalidLink();

    // The guard caches verification state, so drop it or the social surface
    // stays closed for up to a TTL after the user has just confirmed.
    await invalidateAccountCache(userId);

    return { verified: true };
  }

  // ── Password reset ──

  /**
   * Starts a reset. Always resolves the same way, whether or not the address
   * belongs to an account — otherwise this endpoint reports which emails are
   * registered.
   */
  async forgotPassword(email: string) {
    const [user] = await db.select().from(users)
      .where(eq(users.email, email)).limit(1);

    // An OAuth-only account has no password to reset. Treated as a silent
    // no-op for the same reason: responding differently would leak how the
    // account was created.
    //
    // Past the hourly cap it is dropped just as silently, and before a new link
    // is issued, so the one already in the inbox keeps working.
    if (user?.passwordHash && (await mailAllowed('reset', user.email))) {
      const raw = await this.authTokens.issue(user.id, 'password_reset', user.email);
      const url = buildEmailLink('reset-password', raw);
      const { subject, html } = passwordResetEmail({
        displayName: user.displayName,
        url,
      });
      await enqueueEmail({ to: user.email, subject, html });
    }
  }

  async resetPassword(token: string, newPassword: string) {
    const { userId, email } = await this.authTokens.check(token, 'password_reset');

    const [user] = await db.select().from(users)
      .where(eq(users.id, userId)).limit(1);
    if (!user) throw new AppError(404, 'User not found', 'NOT_FOUND');
    if (email && email !== user.email) throw invalidLink();

    if (user.passwordHash) {
      const unchanged = await comparePassword(newPassword, user.passwordHash);
      if (unchanged) {
        throw new AppError(400, 'Choose a password you have not used before', 'BAD_REQUEST');
      }
    }

    // Spent only now that the new password is acceptable.
    await this.authTokens.consume(token, 'password_reset');

    // Whoever prompted the reset may already hold a session; end all of them.
    await this.setPassword(userId, newPassword);
  }

  /** Ends every session but [sessionId], the one that just proved who it is. */
  async changePassword(
    userId: string, currentPassword: string, newPassword: string, ip?: string, sessionId?: string,
  ) {
    const [user] = await db.select().from(users)
      .where(eq(users.id, userId)).limit(1);
    if (!user) throw new AppError(404, 'User not found', 'NOT_FOUND');

    if (!user.passwordHash) {
      throw new AppError(400, 'This account signs in with Google', 'BAD_REQUEST');
    }

    await assertNotLockedOut(user.email, ip);
    const valid = await comparePassword(currentPassword, user.passwordHash);
    if (!valid) {
      await recordLoginFailure(user.email, ip);
      throw incorrectPassword();
    }

    if (await comparePassword(newPassword, user.passwordHash)) {
      throw new AppError(400, 'New password must differ from the current one', 'BAD_REQUEST');
    }

    await this.setPassword(userId, newPassword, sessionId);
    // Any reset link already in the user's inbox should stop working now that
    // they have demonstrably regained control of the account.
    await this.authTokens.invalidateOutstanding(userId, 'password_reset');
  }

  /**
   * Moves the account to a new address.
   *
   * The password is re-checked, through the same lockout as sign-in: a stolen
   * access token alone must not be enough to take over the address that
   * password resets go to. The new address starts unverified and gets a
   * confirmation link; the old one is told, and any reset link already sent
   * there stops working.
   */
  async changeEmail(userId: string, newEmail: string, password: string, ip?: string) {
    const [user] = await db.select().from(users)
      .where(eq(users.id, userId)).limit(1);
    if (!user) throw new AppError(404, 'User not found', 'NOT_FOUND');

    if (!user.passwordHash) {
      throw new AppError(400, 'This account signs in with Google', 'BAD_REQUEST');
    }

    await assertNotLockedOut(user.email, ip);
    const valid = await comparePassword(password, user.passwordHash);
    if (!valid) {
      await recordLoginFailure(user.email, ip);
      throw incorrectPassword();
    }

    if (newEmail === user.email) {
      throw new AppError(400, 'That is already your email', 'BAD_REQUEST', 'new_email');
    }

    const [taken] = await db.select({ id: users.id }).from(users)
      .where(eq(users.email, newEmail)).limit(1);
    if (taken) {
      throw new AppError(409, 'Email already registered', 'CONFLICT', 'new_email');
    }

    let updated: typeof users.$inferSelect;
    try {
      [updated] = await db.update(users)
        .set({ email: newEmail, emailVerifiedAt: null, updatedAt: new Date() })
        .where(eq(users.id, userId))
        .returning();
    } catch (error) {
      // Two accounts racing for the same address: the unique index decides.
      if (isUniqueViolation(error)) {
        throw new AppError(409, 'Email already registered', 'CONFLICT', 'new_email');
      }
      throw error;
    }

    // The guard caches "verified"; drop it so the change applies immediately.
    await invalidateAccountCache(userId);
    // Both kinds, and not left to the new link to replace: that email can be held
    // back by the hourly cap, and an old link would go on working.
    await this.authTokens.invalidateOutstanding(userId, 'password_reset');
    await this.authTokens.invalidateOutstanding(userId, 'email_verify');
    await this.sendVerificationEmail(updated);

    const notice = emailChangedNotice({ displayName: user.displayName, newEmail });
    await enqueueEmail({ to: user.email, subject: notice.subject, html: notice.html })
      .catch(() => {});

    return this.sanitizeUser(updated);
  }

  /**
   * Changes the password, ends every session and stops their notifications, as
   * one step. [keepSessionId] is spared.
   *
   * Updating the user's row makes any refresh wait until the sessions are
   * gone, and it then finds its token revoked — see `refresh`.
   */
  private async setPassword(userId: string, newPassword: string, keepSessionId?: string) {
    // Hashed first: it takes a quarter of a second, and the row is locked after.
    const passwordHash = await hashPassword(newPassword);
    await db.transaction(async (tx) => {
      await tx.update(users)
        .set({ passwordHash, updatedAt: new Date() })
        .where(eq(users.id, userId));
      await tx.update(refreshTokens)
        .set({ isRevoked: true, revokedAt: new Date() })
        .where(and(
          eq(refreshTokens.userId, userId),
          eq(refreshTokens.isRevoked, false),
          keepSessionId ? ne(refreshTokens.sessionId, keepSessionId) : undefined,
        ));
      await tx.delete(userDevices).where(and(
        eq(userDevices.userId, userId),
        // `<>` is never true of null, so those rows are named as well.
        keepSessionId
          ? or(ne(userDevices.sessionId, keepSessionId), isNull(userDevices.sessionId))
          : undefined,
      ));
    });
  }

  async getMe(userId: string) {
    const [user] = await db
      .select()
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);

    if (!user) {
      throw new AppError(404, 'User not found', 'NOT_FOUND');
    }

    return this.sanitizeUser(user);
  }

  // ── Private helpers ──

  /**
   * @param session carried forward on rotation so a device keeps one identity
   *   across refreshes; omitted at sign-in, where a new session begins.
   */
  private async generateTokenPair(
    userId: string,
    session?: { sessionId?: string; deviceLabel?: string | null },
    tx: Transaction | typeof db = db,
  ) {
    const sessionId = session?.sessionId ?? crypto.randomUUID();
    const accessToken = signAccessToken(userId, sessionId);
    const refreshToken = generateRefreshToken();

    await tx.insert(refreshTokens).values({
      userId,
      tokenHash: hashToken(refreshToken),
      expiresAt: new Date(Date.now() + this.refreshExpiryMs),
      sessionId,
      deviceLabel: session?.deviceLabel ?? null,
    });

    return { accessToken, refreshToken };
  }

  private sanitizeUser(user: typeof users.$inferSelect) {
    const { passwordHash, ...safe } = user;
    return {
      id: safe.id,
      username: safe.username,
      display_name: safe.displayName,
      email: safe.email,
      email_verified_at: safe.emailVerifiedAt?.toISOString() ?? null,
      photo_url: safe.photoUrl,
      college: safe.college,
      department: safe.department,
      semester: safe.semester,
      graduation_year: safe.graduationYear,
      privacy_searchable: safe.privacySearchable,
      privacy_sharing_default: safe.privacySharingDefault,
      notification_settings: safe.notificationSettings,
      created_at: safe.createdAt.toISOString(),
      updated_at: safe.updatedAt.toISOString(),
    };
  }
}
