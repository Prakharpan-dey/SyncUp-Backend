/**
 * Worker entrypoint.
 *
 * The three workers were written but never started by any process — `main.ts`
 * boots only the HTTP server — so every queued job sat in Redis forever. That
 * meant no emails, no notifications, and no feed items in production.
 *
 * Run alongside the API with `npm run worker`, or as its own service so it can
 * scale independently of request traffic. RUN_WORKERS on the API does the same
 * from inside it.
 */
import { describeError } from '../core/errors/describe-error.js';
import { redis } from '../core/redis/redis.js';
import { onShutdown } from '../core/shutdown.js';
import { startWorkers } from './run.js';

const workers = startWorkers();

onShutdown([
  ['timers', () => workers.stopTimers()],
  ['workers', () => workers.close()],
  ['redis', () => redis.quit()],
]);

// A worker that throws outside a job handler would otherwise die silently.
process.on('unhandledRejection', (reason) => {
  console.error('[Workers] Unhandled rejection:', describeError(reason));
});
