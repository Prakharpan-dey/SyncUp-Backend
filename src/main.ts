import { buildApp } from './app.js';
import { env } from './core/config/env.js';
import { redis } from './core/redis/redis.js';
import { onShutdown } from './core/shutdown.js';
import { startWorkers } from './workers/run.js';

async function start() {
    const app = await buildApp();

    try {
        await app.listen({ port: env.PORT, host: '0.0.0.0' });
        app.log.info(`Server running on port ${env.PORT} [${env.NODE_ENV}]`);
    } catch (err) {
        app.log.error(err);
        process.exit(1);
    }

    const workers = env.RUN_WORKERS ? startWorkers() : null;

    /** Finishes the requests under way, and takes no more. */
    const closeHttp = async () => {
        // A connection is kept open after its answer in case there is another
        // question. Closing drops the ones idle at that moment, but not those
        // that become idle later, and then waits over a minute for them.
        const sweep = setInterval(() => app.server.closeIdleConnections(), 200);
        try {
            await app.close();
        } finally {
            clearInterval(sweep);
        }
    };

    onShutdown([
        ['timers', () => workers?.stopTimers()],
        // Together. After the requests, a slow one would leave the workers taking
        // jobs until the process was killed in the middle of one. What a last
        // request queues waits in Redis for the next process.
        ['http and workers', () => Promise.all([closeHttp(), workers?.close()])],
        ['redis', () => redis.quit()],
    ]);
}

start();
