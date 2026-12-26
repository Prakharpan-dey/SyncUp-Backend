import { env } from '../core/config/env.js';

import { createEmailWorker } from './email.worker.js';
import { createFeedWorker } from './feed.worker.js';
import { createNotificationWorker } from './notification.worker.js';
import { resendApiKey } from './mailer.js';
import { startCleanupSchedule, stopCleanupSchedule } from './cleanup.worker.js';
import { startReminderSchedule, stopReminderSchedule } from './reminder.worker.js';

export interface RunningWorkers {
  /** No new sweeps. First, so none starts while the rest is closing. */
  stopTimers(): void;
  /** Takes no more jobs, and waits for those already started. */
  close(): Promise<void>;
}

/**
 * Starts the queue workers and the timers, in whichever process calls it: the
 * worker's own (`index.ts`), or the API's when RUN_WORKERS is on.
 */
export function startWorkers(): RunningWorkers {
  const workers = [createEmailWorker(), createFeedWorker(), createNotificationWorker()];

  // Plain timers, not queues — see cleanup.worker.ts for why.
  startCleanupSchedule();
  startReminderSchedule();

  console.log(
    `[Workers] Started: ${workers.map((w) => w.name).join(', ')}, ` +
      `cleanup + reminders (timers) [${env.NODE_ENV}]`,
  );

  if (!resendApiKey()) {
    console.warn(
      '[Workers] RESEND_API_KEY is not set — email jobs will be consumed and skipped. ' +
        'Verification and password-reset emails will not be delivered.',
    );
  }

  if (!process.env.FIREBASE_SERVICE_ACCOUNT && !process.env.GOOGLE_APPLICATION_CREDENTIALS) {
    console.warn(
      '[Workers] No Firebase credentials — notifications will be stored but not pushed. ' +
        'Set FIREBASE_SERVICE_ACCOUNT to the service account JSON to enable delivery.',
    );
  }

  return {
    stopTimers() {
      stopCleanupSchedule();
      stopReminderSchedule();
    },
    async close() {
      // Let in-flight jobs finish so a deploy doesn't drop a half-sent email.
      // Each worker owns its connection, so close() releases it.
      await Promise.allSettled(workers.map((worker) => worker.close()));
    },
  };
}
