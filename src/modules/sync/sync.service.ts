import { and, eq, gte, sql } from 'drizzle-orm';

import { db } from '../../core/db/drizzle.js';
import {
  attendanceSessions, deletions, subjects, tasks, taskSeries, type DeletedEntity,
} from '../../core/db/schema/index.js';
import { serializeSession, serializeSubject } from '../attendance/attendance.service.js';
import { serializeSeries } from '../task-series/task-series.service.js';
import { serializeTask } from '../tasks/tasks.service.js';

/**
 * How far back a cursor may reach. Past it the answer is everything, because
 * deletions are only remembered for DELETION_RETENTION_DAYS, and a missed one
 * would leave something on the phone for good. Kept well below that.
 */
export const SYNC_MAX_AGE_DAYS = 85;

/**
 * How much before the cursor to look. A change can carry a time from just before
 * the last answer and be saved just after it, and the API and the database do
 * not share a clock. What is sent twice for it changes nothing on the phone.
 */
export const SYNC_OVERLAP_MS = 5 * 60 * 1000;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * When to look from for [cursor], or null for everything: there is none, it is
 * not one of ours, it is from the future, or it is too old.
 */
export function syncFrom(cursor: string | undefined, now: number): Date | null {
  if (!cursor) return null;
  const at = Date.parse(cursor);
  if (Number.isNaN(at) || at > now + SYNC_OVERLAP_MS) return null;
  if (at < now - SYNC_MAX_AGE_DAYS * DAY_MS) return null;
  return new Date(at - SYNC_OVERLAP_MS);
}

export class SyncService {
  /**
   * Everything the app keeps of [userId]'s, or only what has changed since
   * [cursor]. Replaces a request for tasks, one for series, one for subjects and
   * another for each subject's classes.
   *
   * `full` tells the two apart, and matters: with a full answer, whatever is not
   * in it is gone. With a partial one it is merely unchanged.
   */
  async changes(userId: string, cursor?: string) {
    // One view of the database throughout. Between separate reads a class could
    // turn up whose subject was not there yet.
    return db.transaction(async (tx) => {
      const [clock] = (await tx.execute(
        sql`SELECT floor(extract(epoch FROM now()) * 1000)::text AS ms`,
      )) as unknown as [{ ms: string }];
      const now = Number(clock.ms);
      const since = syncFrom(cursor, now);

      const taskRows = await tx.select().from(tasks)
        .where(and(eq(tasks.userId, userId), since ? gte(tasks.updatedAt, since) : undefined));
      const seriesRows = await tx.select().from(taskSeries)
        .where(and(eq(taskSeries.userId, userId), since ? gte(taskSeries.updatedAt, since) : undefined));
      const subjectRows = await tx.select().from(subjects)
        .where(and(eq(subjects.userId, userId), since ? gte(subjects.updatedAt, since) : undefined));
      const sessionRows = await tx.select({ session: attendanceSessions })
        .from(attendanceSessions)
        .innerJoin(subjects, eq(subjects.id, attendanceSessions.subjectId))
        .where(and(
          eq(subjects.userId, userId),
          since ? gte(attendanceSessions.updatedAt, since) : undefined,
        ));

      const deleted: Record<DeletedEntity, string[]> = {
        task: [], task_series: [], subject: [], attendance_session: [],
      };
      if (since) {
        // Not what has been put back since under the same id, as retrying an
        // upload does: that is in the lists above.
        const gone = await tx.select({ type: deletions.entityType, id: deletions.entityId })
          .from(deletions)
          .where(and(
            eq(deletions.userId, userId),
            gte(deletions.deletedAt, since),
            sql`NOT EXISTS (SELECT 1 FROM ${tasks} WHERE ${tasks.id} = ${deletions.entityId})`,
            sql`NOT EXISTS (SELECT 1 FROM ${taskSeries} WHERE ${taskSeries.id} = ${deletions.entityId})`,
            sql`NOT EXISTS (SELECT 1 FROM ${subjects} WHERE ${subjects.id} = ${deletions.entityId})`,
            sql`NOT EXISTS (SELECT 1 FROM ${attendanceSessions} WHERE ${attendanceSessions.id} = ${deletions.entityId})`,
          ));
        for (const { type, id } of gone) deleted[type].push(id);
      }

      return {
        cursor: new Date(now).toISOString(),
        full: since === null,
        tasks: taskRows.map(serializeTask),
        task_series: seriesRows.map(serializeSeries),
        subjects: subjectRows.map(serializeSubject),
        attendance_sessions: sessionRows.map((r) => serializeSession(r.session)),
        deleted,
      };
    }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
  }
}
