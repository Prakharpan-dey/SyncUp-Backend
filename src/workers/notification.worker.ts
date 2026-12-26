import { Worker, Job } from 'bullmq';

import { createWorkerConnection, workerPollingOptions } from '../core/redis/redis.js';
import { handleNotificationJob, type NotificationJobData } from './notification.handler.js';
import { describeError } from '../core/errors/describe-error.js';

/** Starts working through the queue. Close what it returns to stop. */
export function createNotificationWorker(): Worker {
  const worker = new Worker(
    'notifications',
    async (job: Job) => handleNotificationJob(job.data as NotificationJobData),
    { connection: createWorkerConnection(), ...workerPollingOptions },
  );

  worker.on('failed', (job, err) => {
    console.error(`[NotificationWorker] Job ${job?.id} failed:`, describeError(err));
  });

  return worker;
}
