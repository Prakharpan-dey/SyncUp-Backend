-- Adds nullable columns only, so apply this BEFORE deploying the release that
-- uses them: the running build ignores them, and the new one cannot start
-- reading tasks without them.
ALTER TABLE "auth_tokens" ADD COLUMN "email" varchar(255);--> statement-breakpoint
ALTER TABLE "user_devices" ADD COLUMN "session_id" uuid;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "reminded_at" timestamp;--> statement-breakpoint
ALTER TABLE "subjects" ADD COLUMN "last_warned_at" timestamp;--> statement-breakpoint
-- Who has already been told was only recorded in the notifications list. Carry it
-- over, or everyone would be reminded a second time by the first sweep.
UPDATE "tasks" t SET "reminded_at" = n.sent
FROM (
  SELECT "metadata"->>'task_id' AS id, max("created_at") AS sent
  FROM "notifications" WHERE "type" = 'task_reminder' GROUP BY 1
) n WHERE t."id"::text = n.id;--> statement-breakpoint
UPDATE "subjects" s SET "last_warned_at" = n.sent
FROM (
  SELECT "metadata"->>'subject_id' AS id, max("created_at") AS sent
  FROM "notifications" WHERE "type" = 'attendance_warning' GROUP BY 1
) n WHERE s."id"::text = n.id;
