import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';

import { db } from '../db/drizzle.js';
import { AppError } from '../errors/app-errors.js';

/**
 * Request bodies. Every endpoint but one takes a single small object; without
 * this Fastify allows 1 MB each, and one account could write gigabytes an hour.
 */
export const BODY_LIMIT = 64 * 1024;
/** A shared plan: 200 titles of 255 characters, in scripts that take 3 bytes each. */
export const PLAN_BODY_LIMIT = 256 * 1024;

/**
 * Text a user can write at length.
 *
 * The app parks a write the server refuses, so these sit far above anything
 * real: the longest description in production was 110 characters.
 */
export const descriptionField = z.string().max(5000);
export const tagsField = z.array(z.string().max(50)).max(20);

/** The most rows of each kind one account may own. */
export const MAX_TASKS = 50_000;
export const MAX_SERIES = 1_000;
export const MAX_SUBJECTS = 500;
export const MAX_OWNED_GROUPS = 50;

/**
 * Throws 403 when the account already owns [max] rows.
 *
 * Replaying a create that already landed is let through: the row exists, so
 * the insert changes nothing, and refusing it would strand the app's retry.
 */
async function assertRoom(
  table: SQL, owner: SQL, userId: string, max: number, what: string, id?: string,
): Promise<void> {
  const [row] = (await db.execute(sql`
    SELECT (SELECT count(*) FROM (
             SELECT 1 FROM ${table} WHERE ${owner} = ${userId} LIMIT ${max}
           ) owned) >= ${max}
       AND NOT EXISTS (
             SELECT 1 FROM ${table} WHERE id = ${id ?? null}::uuid AND ${owner} = ${userId}
           ) AS is_full
  `)) as unknown as { is_full: boolean }[];
  if (row?.is_full) {
    throw new AppError(403, `You have reached the limit of ${max} ${what}`, 'LIMIT_REACHED');
  }
}

export const assertRoomForTask = (userId: string, id?: string) =>
  assertRoom(sql`tasks`, sql`user_id`, userId, MAX_TASKS, 'tasks', id);
export const assertRoomForSeries = (userId: string, id?: string) =>
  assertRoom(sql`task_series`, sql`user_id`, userId, MAX_SERIES, 'repeating tasks', id);
export const assertRoomForSubject = (userId: string, id?: string) =>
  assertRoom(sql`subjects`, sql`user_id`, userId, MAX_SUBJECTS, 'subjects', id);
export const assertRoomForGroup = (userId: string) =>
  assertRoom(sql`groups`, sql`owner_id`, userId, MAX_OWNED_GROUPS, 'groups');
