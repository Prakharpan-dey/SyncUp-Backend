import { Worker, Job } from 'bullmq';
import { createWorkerConnection, workerPollingOptions } from '../core/redis/redis.js';
import { env } from '../core/config/env.js';
import { describeError } from '../core/errors/describe-error.js';
import { resendApiKey, sendMail } from './mailer.js';

/** Starts working through the queue. Close what it returns to stop. */
export function createEmailWorker(): Worker {
  const worker = new Worker('email', async (job: Job) => {
    const { to, subject, html } = job.data;
    const apiKey = resendApiKey();

    if (!apiKey) {
      console.warn(
        `[EmailWorker] SKIPPED job ${job.id}. RESEND_API_KEY is not set. ` +
          'It must be on the service running the worker, not just the API.',
      );
      return;
    }

    const from = env.SMTP_FROM ?? 'SyncUp <noreply@zeusdotdev.app>';

    try {
      const id = await sendMail({ from, to, subject, html }, apiKey);
      console.log(`[EmailWorker] Sent job ${job.id} via resend-api (id: ${id})`);
    } catch (err) {
      // Surface `from` — an unverified sender domain is the usual cause and is
      // invisible from the job payload alone.
      console.error(`[EmailWorker] FAILED job ${job.id} | from=${from}`, describeError(err));
      throw err; // let BullMQ record the failure and retry
    }
  }, { connection: createWorkerConnection(), ...workerPollingOptions });

  worker.on('failed', (job, err) => {
    console.error(`[EmailWorker] Job ${job?.id} failed:`, describeError(err));
  });

  return worker;
}
