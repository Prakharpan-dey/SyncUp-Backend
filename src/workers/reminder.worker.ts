import { eq, inArray, sql } from 'drizzle-orm';

import { db } from '../core/db/drizzle.js';
import { enqueueNotification } from '../core/queues/notification.queue.js';
import { subjects, tasks } from '../core/db/schema/index.js';
import { describeError } from '../core/errors/describe-error.js';

/**
 * Produces the two scheduled notification types.
 *
 * Both `task_reminder` and `attendance_warning` existed as enum values and as
 * switches in the app's preferences screen, but nothing ever created one — the
 * toggles muted a category that never sent anything. This is the producer.
 *
 * A plain timer rather than a BullMQ queue, for the same reason as
 * `cleanup.worker.ts`: a Worker blocking on Redis around the clock to deliver a
 * handful of jobs a day costs more than the work. Each sweep claims rows as it
 * finds them, in one statement, so two replicas running at once split the work
 * instead of doubling it.
 *
 * "Already told" is recorded on the task or subject. It used to be read back
 * from the notifications list, so clearing the list, or swiping one away, made
 * the next sweep send it again.
 */

const RUN_EVERY_MS = 6 * 60 * 60 * 1000;
/** Let the process finish booting before the first sweep. */
const FIRST_RUN_DELAY_MS = 90_000;

/**
 * How long before a repeat warning about the same subject.
 *
 * Attendance moves slowly: without a cooldown, a subject sitting below its
 * threshold would produce a warning on every sweep until the user attended
 * enough classes to climb back, which is nagging rather than useful.
 */
const ATTENDANCE_COOLDOWN_DAYS = 7;

/** Rows claimed per statement, so one sweep never holds them all in memory. */
const BATCH = 200;

/** `YYYY-MM-DD`, matching how Postgres renders a `date` column. */
function isoDay(offsetDays = 0): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + offsetDays);
  return d.toISOString().slice(0, 10);
}

/**
 * Whether the *server* should remind about this task.
 *
 * The device schedules an exact local notification for anything carrying a due
 * time, in the user's own timezone. The server has no timezone at all, so its
 * UTC-day sweep would fire up to a day off and could not know the device had
 * already notified. It therefore covers only what the device does not: one-off,
 * date-only tasks.
 *
 * Expressed as a plain function as well as SQL because Drizzle `where`
 * predicates are circular objects that cannot be asserted in tests — this is
 * what makes the policy checkable.
 */
export function serverShouldRemind(
  task: { seriesId: string | null; dueTime: string | null },
): boolean {
  return task.seriesId === null && task.dueTime === null;
}

/**
 * Reminds about pending tasks due today or tomorrow.
 *
 * Overdue tasks are deliberately excluded: the reminder is "this is coming up",
 * and a task left pending for weeks would otherwise generate a notification on
 * every sweep forever.
 *
 * Each task is reminded about once. Moving its due date clears that (see
 * `TasksService.updateTask`), because the old reminder was about another day.
 *
 * Days are UTC. Users have no stored timezone, so a reminder can land up to a
 * day early or late at the extremes; worth revisiting when the schema carries
 * one.
 */
export async function sendTaskReminders(): Promise<number> {
  let queued = 0;

  for (;;) {
    const claimed = (await db.execute(sql`
      UPDATE tasks SET reminded_at = now()
      WHERE id IN (
        SELECT id FROM tasks
        WHERE status = 'pending'
          AND due_date IN (${isoDay(0)}::date, ${isoDay(1)}::date)
          AND reminded_at IS NULL
          -- In step with serverShouldRemind, which is what the tests check.
          AND series_id IS NULL AND due_time IS NULL
        LIMIT ${BATCH}
        FOR UPDATE SKIP LOCKED
      )
      RETURNING id, user_id, title, due_date::text AS due_date, series_id, due_time
    `)) as unknown as ClaimedTask[];

    for (const [i, task] of claimed.entries()) {
      if (!serverShouldRemind({ seriesId: task.series_id, dueTime: task.due_time })) continue;
      const ok = await queueOrRelease(
        {
          userId: task.user_id,
          type: 'task_reminder',
          title: task.due_date === isoDay(0) ? 'Due today' : 'Due tomorrow',
          body: task.title,
          deepLink: '/tasks',
          metadata: { task_id: task.id },
        },
        // This one and the rest of the batch: they are marked but not sent.
        () => db.update(tasks).set({ remindedAt: null })
          .where(inArray(tasks.id, claimed.slice(i).map((t) => t.id))),
      );
      // The queue is down. Stop, or this would claim the same rows for ever.
      if (!ok) return queued;
      queued++;
    }

    if (claimed.length < BATCH) break;
  }

  if (queued > 0) console.log(`[Reminders] Task reminders queued: ${queued}`);
  return queued;
}

interface ClaimedTask {
  id: string;
  user_id: string;
  title: string;
  due_date: string;
  series_id: string | null;
  due_time: string | null;
}

/**
 * Queues a notification for a row already marked as told, or takes the mark back
 * so the next sweep tries again. Returns whether it was queued.
 */
async function queueOrRelease(
  job: Parameters<typeof enqueueNotification>[0],
  release: () => PromiseLike<unknown>,
): Promise<boolean> {
  try {
    await enqueueNotification(job);
    return true;
  } catch (err) {
    console.error('[Reminders] Could not queue, will retry:', describeError(err));
    await release();
    return false;
  }
}

/** One subject sitting below its attendance threshold. */
interface LowSubject {
  id: string;
  user_id: string;
  name: string;
  threshold_pct: number;
  attended_pct: number;
}

/**
 * Warns about subjects that have fallen below their attendance threshold.
 *
 * The percentage is computed in Postgres rather than by loading every session
 * row: a user with a full semester of subjects would otherwise pull thousands
 * of rows per sweep to derive a handful of numbers.
 *
 * Subjects with no sessions logged are skipped — 0 of 0 is not a shortfall.
 */
export async function sendAttendanceWarnings(): Promise<number> {
  const claimed = (await db.execute(sql`
    WITH low AS (
      SELECT s.id,
             ROUND(
               100.0 * COUNT(a.id) FILTER (WHERE a.status = 'present') / COUNT(a.id)
             )::int AS attended_pct
        FROM subjects s
        JOIN attendance_sessions a ON a.subject_id = s.id
       GROUP BY s.id
      HAVING 100.0 * COUNT(a.id) FILTER (WHERE a.status = 'present') / COUNT(a.id)
             < s.threshold_pct
    )
    UPDATE subjects s SET last_warned_at = now()
    FROM low
    WHERE s.id = low.id
      AND (s.last_warned_at IS NULL
           OR s.last_warned_at < now() - make_interval(days => ${ATTENDANCE_COOLDOWN_DAYS}))
    RETURNING s.id, s.user_id, s.name, s.threshold_pct, low.attended_pct
  `)) as unknown as LowSubject[];

  let queued = 0;
  for (const subject of claimed) {
    const ok = await queueOrRelease(
      {
        userId: subject.user_id,
        type: 'attendance_warning',
        title: `${subject.name} attendance is low`,
        body: `You are at ${subject.attended_pct}%, below your ${subject.threshold_pct}% target.`,
        deepLink: '/attendance',
        metadata: { subject_id: subject.id },
      },
      () => db.update(subjects).set({ lastWarnedAt: null }).where(eq(subjects.id, subject.id)),
    );
    if (ok) queued++;
  }

  if (queued > 0) console.log(`[Reminders] Attendance warnings queued: ${queued}`);
  return queued;
}

/** Runs both sweeps. One failing must not stop the other. */
export async function runReminderSweep(): Promise<void> {
  const results = await Promise.allSettled([sendTaskReminders(), sendAttendanceWarnings()]);
  for (const r of results) {
    if (r.status === 'rejected') {
      console.error('[Reminders] Sweep failed:', describeError(r.reason));
    }
  }
}

let timer: NodeJS.Timeout | null = null;

export function startReminderSchedule(): void {
  const run = () => void runReminderSweep();

  setTimeout(run, FIRST_RUN_DELAY_MS).unref();
  timer = setInterval(run, RUN_EVERY_MS);
  // Do not hold the process open on this timer alone.
  timer.unref();
}

export function stopReminderSchedule(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
