import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { env } from '../config/env.js';
import { timeQueries } from '../timing/request-timing.js';
import * as schema from './schema/index.js';

const queryClient = timeQueries(postgres(env.DATABASE_URL, {
  max: env.DATABASE_POOL_MAX,
  idle_timeout: 20,
  connect_timeout: 10,
}));

export const db = drizzle(queryClient, { schema });
