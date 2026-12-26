-- Indexes only, no data: the running build works before and after. Each one
-- dropped is the leading part of another, which already serves the same lookups.
DROP INDEX "idx_tasks_user_id";--> statement-breakpoint
DROP INDEX "idx_attendance_sessions_subject_id";--> statement-breakpoint
DROP INDEX "idx_group_members_group_id";--> statement-breakpoint
DROP INDEX "idx_group_join_requests_group_id";--> statement-breakpoint
CREATE INDEX "idx_tasks_user_updated" ON "tasks" USING btree ("user_id","updated_at");--> statement-breakpoint
CREATE INDEX "idx_notifications_user_created" ON "notifications" USING btree ("user_id","created_at" DESC NULLS LAST);