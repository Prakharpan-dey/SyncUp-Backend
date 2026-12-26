import { pgTable, uuid, varchar, timestamp, index, unique } from 'drizzle-orm/pg-core';
import { users } from './users.js';

/** What `entityType` can be. The same names the app uses for its own queue. */
export type DeletedEntity = 'task' | 'task_series' | 'subject' | 'attendance_session';

/**
 * What has been deleted from each account lately, so an app that asks for only
 * what changed can be told what to remove.
 *
 * Nothing here writes to it. Triggers on the four tables do (see migration
 * 0011), in the same transaction as the delete, because not every delete is one
 * this code can see: a series takes its days with it, and marking a class again
 * from another phone replaces its id.
 *
 * Classes that go with their subject are not listed, only the subject is.
 */
export const deletions = pgTable('deletions', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }).notNull(),
  entityType: varchar('entity_type', { length: 30 }).$type<DeletedEntity>().notNull(),
  entityId: uuid('entity_id').notNull(),
  deletedAt: timestamp('deleted_at').defaultNow().notNull(),
}, (table) => [
  unique('uq_deletions_entity').on(table.userId, table.entityType, table.entityId),
  index('idx_deletions_user_deleted').on(table.userId, table.deletedAt),
]);
