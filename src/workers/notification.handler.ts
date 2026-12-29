import type { BatchResponse, Messaging, MulticastMessage } from 'firebase-admin/messaging';
import { inArray, eq } from 'drizzle-orm';

import { db } from '../core/db/drizzle.js';
import { notifications, notificationTypeEnum, userDevices, users } from '../core/db/schema/index.js';
import { describeError } from '../core/errors/describe-error.js';
import { getMessaging } from './messaging.js';

/** One of the values the `notification_type` column accepts. */
export type NotificationType = (typeof notificationTypeEnum.enumValues)[number];

/** The shape `enqueueNotification` puts on the queue. */
export interface NotificationJobData {
  /** The row it is saved as. Missing from jobs queued before it was added. */
  id?: string;
  userId: string;
  type: NotificationType;
  title: string;
  body: string;
  metadata?: Record<string, unknown>;
  deepLink?: string;
}

/**
 * Types that carry no preference and are therefore never muted here.
 *
 * `daily_digest` is retired: it was an enum value and a switch in the app with
 * no producer and no scheduler behind it, so it promised a daily summary the
 * app never sent. The enum value itself stays in Postgres — dropping one is a
 * destructive migration — but nothing creates or mutes it any more.
 */
type UnmanagedType = 'daily_digest';

/**
 * notification_type → the key used in `users.notification_settings`.
 *
 * The enum is singular and the preference keys are plural, so the mapping is
 * explicit rather than derived — a silent mismatch would quietly mute or
 * unmute a whole category. Typed exhaustively over every managed type, so
 * adding a notification type without a preference key fails the build.
 */
const PREFERENCE_KEY: Record<Exclude<NotificationType, UnmanagedType>, string> = {
  task_reminder: 'task_reminders',
  attendance_warning: 'attendance_warnings',
  friend_request: 'friend_requests',
  reaction: 'reactions',
  comment: 'comments',
  // Its own key rather than reusing friend_requests, so it can be muted
  // separately later. Nothing sets it yet, and an absent key counts as enabled.
  group_request: 'group_requests',
  group_invite: 'group_requests',
};

/** The preference key for a type, or undefined when the type carries none. */
function preferenceKeyFor(type: NotificationType): string | undefined {
  return (PREFERENCE_KEY as Record<string, string | undefined>)[type];
}

/**
 * Whether this category may be pushed to [userId].
 *
 * Enforced here rather than at each `enqueueNotification` call site so every
 * producer — current and future — is covered by one check.
 *
 * A category the user has not touched counts as enabled: someone who has never
 * opened the preferences screen should still be notified. An unrecognised type
 * is also allowed through, since silently dropping a notification is worse than
 * sending one the user did not ask to mute.
 */
export async function pushAllowed(
  userId: string,
  type: NotificationType,
): Promise<boolean> {
  const key = preferenceKeyFor(type);
  if (key === undefined) return true;

  const [recipient] = await db
    .select({ settings: users.notificationSettings })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);

  const settings = (recipient?.settings ?? {}) as Record<string, unknown>;
  return settings[key] !== false;
}

/** Failures that pass, and that mean Google never took the message. */
const TEMPORARY = new Set([
  'app/network-error',
  // Signing in to Google failed, which without a network it always does.
  'app/invalid-credential',
  'messaging/server-unavailable',
  'messaging/internal-error',
]);

/**
 * Why one phone was not reached. A lost connection is reported as
 * `messaging/unknown-error`, with what really happened to this phone first in
 * the list of errors inside it.
 */
function failureCode({ error }: BatchResponse['responses'][number]): string | undefined {
  const inner = error?.cause instanceof AggregateError ? error.cause.errors[0] : undefined;
  return inner?.code ?? error?.code;
}

/**
 * Why a push should be tried again, or null when it should not.
 *
 * Only if no phone can have it: a retry goes to all of them, and buzzing twice
 * is worse than one of them missing out. A request that ran out of time may
 * well have been delivered, so it counts as sent.
 */
function worthRetrying({ responses }: BatchResponse): string | null {
  const codes = responses.map(failureCode);
  if (responses.some((r) => r.success) || codes.includes('app/network-timeout')) return null;
  return codes.find((code) => code !== undefined && TEMPORARY.has(code)) ?? null;
}

/** Longer than the library's own five tries of 15 seconds each. */
export const SEND_LIMIT_MS = 100_000;

/**
 * Sends, or gives up with null. When Google drops the connection in the middle
 * of a request the library never answers at all, and since notifications go
 * out one at a time, every later one would wait behind it.
 */
async function send(messaging: Messaging, message: MulticastMessage): Promise<BatchResponse | null> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), SEND_LIMIT_MS);
  });
  try {
    return await Promise.race([messaging.sendEachForMulticast(message), limit]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Delivers one queued notification. Safe to run again after it has thrown.
 *
 * Separated from the BullMQ wiring so it can be driven directly: importing the
 * worker module constructs a `Worker`, which opens a Redis connection and makes
 * the delivery rules untestable.
 */
export async function handleNotificationJob(data: NotificationJobData) {
  const { id, userId, type, title, body, metadata, deepLink } = data;

  // The in-app notification centre reads from this table, so it is written
  // whether or not a push can be delivered.
  await db.insert(notifications).values({
    ...(id && { id }),
    userId, type, title, body,
    metadata: metadata ?? {},
    deepLink,
  }).onConflictDoNothing();

  // The preference governs interruptions, not whether the event happened — the
  // row above is still written, so a muted notification remains discoverable in
  // the in-app notification centre. Only the push is suppressed.
  if (!(await pushAllowed(userId, type))) {
    console.log(
      `[NotificationWorker] Stored for ${userId}: ${type} ` +
        `(push muted by preference: ${preferenceKeyFor(type)})`,
    );
    return;
  }

  const messaging = await getMessaging();
  if (!messaging) {
    console.log(`[NotificationWorker] Stored for ${userId}: ${type} (push not configured)`);
    return;
  }

  // Fan out to every registered device. Previously this was a single column on
  // `users`, so only the most recently signed-in device could be reached.
  const devices = await db
    .select({ token: userDevices.token })
    .from(userDevices)
    .where(eq(userDevices.userId, userId));

  if (devices.length === 0) {
    console.log(`[NotificationWorker] Stored for ${userId}: ${type} (no devices)`);
    return;
  }

  const response = await send(messaging, {
    tokens: devices.map((d) => d.token),
    notification: { title, body },
    data: { deep_link: deepLink ?? '' },
  });

  // It may have arrived, so it is not sent again.
  if (!response) {
    console.error(`[NotificationWorker] No answer from Google for ${userId}: ${type}`);
    return;
  }

  // Uninstalls and reinstalls leave dead tokens behind; FCM tells us which, and
  // keeping them would mean retrying failures forever.
  const stale = response.responses.flatMap((r, i) => {
    const code = failureCode(r);
    const gone = code === 'messaging/registration-token-not-registered'
      || code === 'messaging/invalid-registration-token';
    return gone ? [devices[i].token] : [];
  });

  if (stale.length > 0) {
    // Tidying up. Failing here must not send the notification again.
    try {
      await db.delete(userDevices).where(inArray(userDevices.token, stale));
    } catch (err) {
      console.error('[NotificationWorker] Could not remove old devices:', describeError(err));
    }
  }

  const reason = worthRetrying(response);
  if (reason) throw new Error(`Push not sent: ${reason}`);

  console.log(
    `[NotificationWorker] Pushed to ${userId}: ${type} ` +
      `(${response.successCount}/${devices.length} delivered, ${stale.length} stale removed)`,
  );
}
