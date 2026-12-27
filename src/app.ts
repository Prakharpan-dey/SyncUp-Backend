import Fastify, { FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import formbody from '@fastify/formbody';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import { env } from './core/config/env.js';
import { redis } from './core/redis/redis.js';
import { accountOrIpKey } from './core/security/rate-limit-key.js';
import { reportTimings } from './core/timing/request-timing.js';
import { BODY_LIMIT } from './core/validation/limits.js';
import { startAccountLookup } from './core/middleware/auth.middleware.js';
import { errorHandler } from './core/middleware/error-handler.js';
import { authRoutes } from './modules/auth/auth.routes.js';
import { accountRoutes } from './modules/account/account.routes.js';
import { legalRoutes } from './modules/legal/legal.routes.js';
import { reportRoutes } from './modules/reports/reports.routes.js';
import { syncRoutes } from './modules/sync/sync.routes.js';
import { userRoutes } from './modules/users/users.routes.js';
import { taskRoutes } from './modules/tasks/tasks.routes.js';
import { taskSeriesRoutes } from './modules/task-series/task-series.routes.js';
import { attendanceRoutes } from './modules/attendance/attendance.routes.js';
import { socialRoutes } from './modules/social/social.routes.js';
import { groupRoutes } from './modules/social/group.routes.js';
import { feedRoutes } from './modules/feed/feed.routes.js';
import { notificationRoutes } from './modules/notifications/notifications.routes.js';

export async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({
    // Railway terminates every connection at its proxy, so without this
    // `request.ip` is the proxy's address and every IP-keyed rate limit is one
    // bucket shared by all users. The container is only reachable through
    // that proxy, so its X-Forwarded-For can be trusted.
    trustProxy: true,
    bodyLimit: BODY_LIMIT,
    logger: {
      level: env.LOG_LEVEL,
      // Keep credentials out of logs even if LOG_LEVEL is turned up in production.
      redact: {
        paths: [
          'req.headers.authorization',
          'req.headers.cookie',
          'req.body.password',
          'req.body.refresh_token',
          'res.headers["set-cookie"]',
        ],
        censor: '[REDACTED]',
      },
      serializers: {
        // The path only. Emailed links carry their token in the query, and apps
        // up to 1.0.1 list sessions with a refresh token there; Fastify logs the
        // whole URL, so both were being written to the log in plain text.
        req: (request) => ({
          method: request.method,
          url: request.url?.split('?')[0],
          remoteAddress: request.ip,
        }),
      },
      transport: env.NODE_ENV === 'development'
        ? { target: 'pino-pretty', options: { colorize: true } }
        : undefined,
    },
  });

  // First, so the rate limiter's own trip to Redis is counted.
  reportTimings(app);

  // Security plugins
  await app.register(cors, { origin: false });
  await app.register(helmet);
  // Parses urlencoded bodies, which the browser-facing password-reset form
  // submits. Every other endpoint is JSON.
  await app.register(formbody);
  // Sent alongside the rate limiter's own trip to Redis, not after it.
  app.addHook('onRequest', startAccountLookup);
  // Redis-backed so counters survive restarts and are shared across replicas.
  await app.register(rateLimit, {
    max: 100,
    timeWindow: '1 minute',
    redis,
    // Per account when signed in, else per address — see rate-limit-key.ts.
    keyGenerator: accountOrIpKey,
    // Without this, a Redis outage takes the whole API down — every request,
    // including /health, fails on the store lookup before reaching a handler.
    // Degrading to unlimited is far better than being unavailable; the outage
    // is logged loudly so it does not pass unnoticed.
    skipOnError: true,
  });

  // Global error handler
  app.setErrorHandler(errorHandler);
  // Fastify's own version logs and echoes the full URL, query included.
  app.setNotFoundHandler((request, reply) => reply.status(404).send({
    message: `Route ${request.method}:${request.url.split('?')[0]} not found`,
    error: 'Not Found',
    statusCode: 404,
  }));

  // Health check
  app.get('/health', async () => ({ status: 'ok', timestamp: new Date().toISOString() }));

  // Route modules
  await app.register(authRoutes, { prefix: '/auth' });
  // Public, no session required — Play Store needs a deletion URL that works
  // without installing the app.
  await app.register(accountRoutes, { prefix: '/account' });
  await app.register(legalRoutes, { prefix: '/legal' });
  await app.register(userRoutes, { prefix: '/users' });
  await app.register(taskRoutes, { prefix: '/tasks' });
  await app.register(taskSeriesRoutes, { prefix: '/task-series' });
  await app.register(attendanceRoutes, { prefix: '/subjects' });
  await app.register(syncRoutes, { prefix: '/sync' });
  await app.register(socialRoutes, { prefix: '/friends' });
  await app.register(groupRoutes, { prefix: '/groups' });
  await app.register(feedRoutes, { prefix: '/feed' });
  await app.register(notificationRoutes, { prefix: '/notifications' });
  await app.register(reportRoutes, { prefix: '/reports' });

  return app;
}
