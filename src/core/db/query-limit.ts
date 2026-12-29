/** Milliseconds. Far longer than anything here takes; past it, something is stuck. */
export const QUERY_LIMIT_MS = 30_000;

/**
 * Connection settings that make Postgres stop a query which runs, or waits for
 * a lock, longer than [QUERY_LIMIT_MS]. Without one, a handful of stuck queries
 * hold every connection, and all requests after them wait until those let go.
 *
 * It has to be sent this way: as an ordinary connection setting, Neon ignores
 * it without a word. And only to a direct address, because Neon's pooler
 * refuses the connection altogether, and no limit is better than no database.
 */
export function queryLimit(databaseUrl: string): { options?: string } {
  if (new URL(databaseUrl).hostname.split('.')[0].endsWith('-pooler')) return {};
  return { options: `-c statement_timeout=${QUERY_LIMIT_MS}` };
}
