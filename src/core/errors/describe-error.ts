/** Anything shaped like an email address. */
const EMAIL = /[^\s@"'<>(),;:]+@[^\s@"'<>(),;:]+\.[^\s@"'<>(),;:]+/g;

/**
 * What a log line may say about an error: enough to find the cause, none of the
 * values involved.
 *
 * A failed query's message lists its parameters — emails, task titles, password
 * hashes — and Postgres repeats the offending value in its own. The code and
 * the query text, whose values are `$1` placeholders, are what identify it.
 */
export function describeError(err: unknown): Record<string, unknown> {
  if (!(err instanceof Error)) return { message: String(err).replace(EMAIL, '<email>') };

  const e = err as Error & { code?: unknown; query?: unknown; params?: unknown; severity?: unknown };
  const cause = e.cause as { code?: unknown; constraint_name?: unknown } | undefined;
  const frames = e.stack?.split('\n').filter((line) => /^\s+at /.test(line)).slice(0, 6).join('\n');
  const code = e.code ?? cause?.code;

  if ('params' in e || e.severity !== undefined) {
    const constraint = cause?.constraint_name
      ?? (e as { constraint_name?: unknown }).constraint_name;
    return {
      name: e.name,
      code,
      ...(constraint ? { constraint } : {}),
      ...(typeof e.query === 'string' ? { query: e.query.slice(0, 300) } : {}),
      stack: frames,
    };
  }

  return {
    name: e.name,
    message: e.message.replace(EMAIL, '<email>'),
    ...(code ? { code } : {}),
    stack: frames,
  };
}
