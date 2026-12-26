import { describeError } from './errors/describe-error.js';

/**
 * Railway kills the process 30 seconds after asking it to stop. Leaving a little
 * before that means the log says what was still going on.
 */
const GIVE_UP_AFTER_MS = 25_000;

/**
 * Runs [steps] in order when the process is asked to stop, then exits.
 *
 * One handler for the whole process, and only once however often it is asked. A
 * step that fails is logged and the next still runs.
 */
export function onShutdown(steps: [name: string, step: () => unknown][]): void {
  let stopping = false;

  const stop = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    console.log(`[Shutdown] Received ${signal}`);

    setTimeout(() => {
      console.error('[Shutdown] Took too long, exiting anyway');
      process.exit(1);
    }, GIVE_UP_AFTER_MS).unref();

    for (const [name, step] of steps) {
      const startedAt = Date.now();
      try {
        await step();
        console.log(`[Shutdown] ${name}: done in ${Date.now() - startedAt} ms`);
      } catch (err) {
        console.error(`[Shutdown] ${name}:`, describeError(err));
      }
    }
    process.exit(0);
  };

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => void stop(signal));
  }
}
