import { AsyncLocalStorage } from 'node:async_hooks';
import type { FastifyInstance } from 'fastify';

/**
 * Where one request's time went: in total, waiting on Postgres, and waiting on
 * Redis. Reported in a `Server-Timing` header, so slow can be told apart from
 * far away before anything is changed to make it faster.
 */
export class RequestTiming {
  private readonly startedAt = performance.now();
  private readonly waits = {
    db: { active: 0, since: 0, total: 0 },
    redis: { active: 0, since: 0, total: 0 },
  };

  /**
   * Notes that a wait has begun. Returns what to call when it ends.
   *
   * Waits that overlap count once. Added up, five queries run together would
   * come to more than the request itself took.
   */
  begin(kind: 'db' | 'redis'): () => void {
    const wait = this.waits[kind];
    if (wait.active++ === 0) wait.since = performance.now();

    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      if (--wait.active === 0) wait.total += performance.now() - wait.since;
    };
  }

  header(): string {
    const { db, redis } = this.waits;
    const total = performance.now() - this.startedAt;
    return [
      `total;dur=${total.toFixed(1)}`,
      `db;dur=${db.total.toFixed(1)}`,
      `redis;dur=${redis.total.toFixed(1)}`,
    ].join(', ');
  }
}

const current = new AsyncLocalStorage<RequestTiming>();

interface QueryClient {
  unsafe: (...args: never[]) => PromiseLike<unknown>;
  begin: (...args: never[]) => Promise<unknown>;
}

/** Times what Drizzle sends through a postgres.js [client]. */
export function timeQueries<T>(client: T): T {
  const c = client as unknown as QueryClient;

  const unsafe = c.unsafe;
  c.unsafe = (...args) => {
    const query = unsafe(...args);
    const timing = current.getStore();
    if (!timing) return query;

    // A query is only sent once something waits on it, and may be configured
    // until then, so the same object goes back with its `then` watched.
    const then = query.then as (...handlers: unknown[]) => PromiseLike<unknown>;
    let started = false;
    query.then = ((...handlers: unknown[]) => {
      if (!started) {
        started = true;
        const end = timing.begin('db');
        then.call(query, end, end);
      }
      return then.apply(query, handlers);
    }) as typeof query.then;
    return query;
  };

  // Whole, with the BEGIN and COMMIT, which are trips of their own.
  const begin = c.begin;
  c.begin = (...args) => {
    const end = current.getStore()?.begin('db');
    const result = begin(...args);
    if (end) result.then(end, end);
    return result;
  };
  return client;
}

/** Times the commands sent on an ioredis [connection]. */
export function timeCommands<T extends object>(connection: T): T {
  type Send = (command: { promise: Promise<unknown> }, stream?: unknown) => unknown;
  const c = connection as unknown as { sendCommand: Send };

  const send = c.sendCommand.bind(connection);
  c.sendCommand = (command, stream) => {
    const end = current.getStore()?.begin('redis');
    if (end) command.promise.then(end, end);
    return send(command, stream);
  };
  return connection;
}

declare module 'fastify' {
  interface FastifyRequest {
    timing?: RequestTiming;
  }
}

/** Register before anything that uses Redis or Postgres, so that is counted. */
export function reportTimings(app: FastifyInstance): void {
  app.addHook('onRequest', (request, _reply, done) => {
    request.timing = new RequestTiming();
    current.run(request.timing, done);
  });

  // Reading a body leaves the context the first hook set up.
  app.addHook('preValidation', (request, _reply, done) => {
    if (request.timing) current.run(request.timing, done);
    else done();
  });

  app.addHook('onSend', (request, reply, _payload, done) => {
    // Only for someone signed in, and the health check. On the public routes it
    // would answer questions they are careful not to: "forgot password" says
    // the same whether or not an account exists, but does not take as long.
    if (request.timing && (request.userId || request.url === '/health')) {
      reply.header('Server-Timing', request.timing.header());
    }
    done();
  });
}
