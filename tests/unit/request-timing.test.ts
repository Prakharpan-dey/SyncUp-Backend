import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  RequestTiming, reportTimings, timeCommands, timeQueries,
} from '../../src/core/timing/request-timing.js';

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const read = (header: unknown) => Object.fromEntries(
  String(header).split(', ').map((part) => {
    const [name, dur] = part.split(';dur=');
    return [name, Number(dur)];
  }),
) as { total: number; db: number; redis: number };

describe('what counts as waiting', () => {
  beforeEach(() => void vi.useFakeTimers({ toFake: ['performance'] }));
  afterEach(() => void vi.useRealTimers());

  it('counts overlapping waits once and separate ones each', () => {
    const timing = new RequestTiming();
    const first = timing.begin('db');
    vi.advanceTimersByTime(10);
    const second = timing.begin('db');
    vi.advanceTimersByTime(10);
    first();
    vi.advanceTimersByTime(10);
    second();
    second(); // Settling twice must not count as two.
    vi.advanceTimersByTime(50);
    const third = timing.begin('db');
    vi.advanceTimersByTime(5);
    third();

    expect(read(timing.header())).toEqual({ total: 85, db: 35, redis: 0 });
  });
});

describe('a request', () => {
  /** Behaves like postgres.js: nothing is sent until something waits on it. */
  const client = () => timeQueries({
    unsafe: (text: string) => {
      const query = {
        values() { return query; },
        then(ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) {
          return wait(30).then(() => {
            if (text === 'fail') throw new Error('no');
            return [text];
          }).then(ok, bad);
        },
      };
      return query;
    },
    begin: async (work: () => Promise<unknown>) => { await wait(20); return work(); },
  });
  const connection = () => timeCommands({
    sendCommand: (command: { promise: Promise<unknown> }) => command.promise,
  });

  const app = (signedIn: boolean) => {
    const sql = client();
    const redis = connection();
    const server = Fastify();
    reportTimings(server);
    server.addHook('preHandler', async (request) => {
      await redis.sendCommand({ promise: wait(20) });
      if (signedIn) request.userId = 'me';
    });
    server.post('/work', async () => {
      const [a, b] = await Promise.all([sql.unsafe('a').values(), sql.unsafe('b')]);
      await sql.begin(async () => 'done');
      return { a, b };
    });
    server.get('/fail', async () => { await sql.unsafe('fail'); });
    server.get('/health', async () => ({ status: 'ok' }));
    return server;
  };

  it('says where the time went, after a body has been read too', async () => {
    const response = await app(true).inject({ method: 'POST', url: '/work', payload: { x: 1 } });

    expect(response.json()).toEqual({ a: ['a'], b: ['b'] });
    const { total, db, redis } = read(response.headers['server-timing']);
    // Two queries together (30) and a transaction (20): not 80.
    expect(db).toBeGreaterThan(40);
    expect(redis).toBeGreaterThan(14);
    expect(total).toBeGreaterThanOrEqual(db + redis - 1);
  });

  it('passes a failed query on, and still reports', async () => {
    const response = await app(true).inject('/fail');
    expect(response.statusCode).toBe(500);
    expect(read(response.headers['server-timing']).db).toBeGreaterThan(20);
  });

  it('says nothing to someone who is not signed in', async () => {
    const response = await app(false).inject({ method: 'POST', url: '/work', payload: {} });
    expect(response.statusCode).toBe(200);
    expect(response.headers['server-timing']).toBeUndefined();
  });

  it('reports on the health check', async () => {
    const response = await app(false).inject('/health');
    expect(response.headers['server-timing']).toMatch(/^total;dur=/);
  });

  it('leaves work outside a request alone', async () => {
    expect(await client().unsafe('a')).toEqual(['a']);
    expect(await connection().sendCommand({ promise: Promise.resolve(1) })).toBe(1);
  });
});
