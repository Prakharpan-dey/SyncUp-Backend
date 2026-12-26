import { and, eq, getTableColumns, gte, sql, type SQL } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';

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

/** Every row of [table] that matches, as one JSON list. */
const listOf = (table: PgTable, where: SQL | undefined) =>
  sql`(SELECT coalesce(json_agg(${table}), '[]'::json) FROM ${table} WHERE ${where})`;

/**
 * A row that came back as JSON, as a select would have given it: under the
 * schema's names, with dates as dates.
 */
export function fromJson<T extends PgTable>(table: T, row: Record<string, unknown>) {
  return Object.fromEntries(
    Object.entries(getTableColumns(table)).map(([key, column]) => {
      const value = row[column.name] ?? null;
      return [key, value === null ? null : column.mapFromDriverValue(value)];
    }),
  ) as T['$inferSelect'];
}

type Rows = Record<string, unknown>[];

export class SyncService {
  /**
   * Everything the app keeps of [userId]'s, or only what has changed since
   * [cursor]. Replaces a request for tasks, one for series, one for subjects and
   * another for each subject's classes.
   *
   * `full` tells the two apart, and matters: with a full answer, whatever is not
   * in it is gone. With a partial one it is merely unchanged.
   *
   * All of it is one statement, for two reasons. It sees one state of the
   * database: between separate reads a class could turn up whose subject was not
   * there yet. And it is one wait, where the same reads in a transaction were
   * fourteen trips, 2.5 seconds with the database in another region.
   */
  async changes(userId: string, cursor?: string) {
    const since = syncFrom(cursor, Date.now());

    const mySubjects = sql`(SELECT ${subjects.id} FROM ${subjects} WHERE ${subjects.userId} = ${userId})`;
    // Not what has been put back since under the same id, as retrying an upload
    // does: that is in the other lists.
    const gone = since ? listOf(deletions, and(
      eq(deletions.userId, userId),
      gte(deletions.deletedAt, since),
      sql`NOT EXISTS (SELECT 1 FROM ${tasks} WHERE ${tasks.id} = ${deletions.entityId})`,
      sql`NOT EXISTS (SELECT 1 FROM ${taskSeries} WHERE ${taskSeries.id} = ${deletions.entityId})`,
      sql`NOT EXISTS (SELECT 1 FROM ${subjects} WHERE ${subjects.id} = ${deletions.entityId})`,
      sql`NOT EXISTS (SELECT 1 FROM ${attendanceSessions} WHERE ${attendanceSessions.id} = ${deletions.entityId})`,
    )) : sql`'[]'::json`;

    // The next cursor is the database's time, not ours: it is what sets most of
    // the times it will be compared with.
    const [row] = (await db.execute(sql`SELECT
      floor(extract(epoch FROM now()) * 1000)::text AS now,
      ${listOf(tasks, and(eq(tasks.userId, userId), since ? gte(tasks.updatedAt, since) : undefined))} AS tasks,
      ${listOf(taskSeries, and(eq(taskSeries.userId, userId), since ? gte(taskSeries.updatedAt, since) : undefined))} AS series,
      ${listOf(subjects, and(eq(subjects.userId, userId), since ? gte(subjects.updatedAt, since) : undefined))} AS subjects,
      ${listOf(attendanceSessions, and(
        sql`${attendanceSessions.subjectId} IN ${mySubjects}`,
        since ? gte(attendanceSessions.updatedAt, since) : undefined,
      ))} AS sessions,
      ${gone} AS gone`,
    )) as unknown as [{ now: string; tasks: Rows; series: Rows; subjects: Rows; sessions: Rows; gone: Rows }];

    const deleted: Record<DeletedEntity, string[]> = {
      task: [], task_series: [], subject: [], attendance_session: [],
    };
    for (const each of row.gone) {
      const { entityType, entityId } = fromJson(deletions, each);
      deleted[entityType].push(entityId);
    }

    return {
      cursor: new Date(Number(row.now)).toISOString(),
      full: since === null,
      tasks: row.tasks.map((r) => serializeTask(fromJson(tasks, r))),
      task_series: row.series.map((r) => serializeSeries(fromJson(taskSeries, r))),
      subjects: row.subjects.map((r) => serializeSubject(fromJson(subjects, r))),
      attendance_sessions: row.sessions.map((r) => serializeSession(fromJson(attendanceSessions, r))),
      deleted,
    };
  }
}
