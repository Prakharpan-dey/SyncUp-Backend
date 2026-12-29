import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { env } from '../config/env.js';
import { queryLimit } from './query-limit.js';
import { timeQueries } from '../timing/request-timing.js';
import * as schema from './schema/index.js';

const queryClient = timeQueries(postgres(env.DATABASE_URL, {
  max: env.DATABASE_POOL_MAX,
  // Seconds. Opening a connection takes several trips to the database, so one is
  // kept for the next request. Not past five minutes: Neon goes to sleep then,
  // and would close it from its side.
  idle_timeout: 240,
  connect_timeout: 10,
  connection: queryLimit(env.DATABASE_URL),
}));

export const db = drizzle(queryClient, { schema });
