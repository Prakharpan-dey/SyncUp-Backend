import { sql, type SQL } from 'drizzle-orm';

/**
 * True when neither person has blocked the other.
 *
 * [other] is the second person's id as SQL, written out with its table name:
 * an interpolated Drizzle column loses it, and a bare "id" in this subquery
 * would mean the friendship's own.
 */
export const notBlocked = (viewerId: string, other: SQL): SQL => sql`NOT EXISTS (
  SELECT 1 FROM friendships b
  WHERE b.status = 'blocked' AND (
    (b.requester_id = ${viewerId} AND b.addressee_id = ${other}) OR
    (b.addressee_id = ${viewerId} AND b.requester_id = ${other})
  )
)`;
