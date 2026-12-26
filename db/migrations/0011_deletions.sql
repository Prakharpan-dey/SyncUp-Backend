-- A new table and the triggers that fill it. The running build neither knows nor
-- minds, and its deletes are recorded from the moment this is applied.
CREATE TABLE "deletions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"entity_type" varchar(30) NOT NULL,
	"entity_id" uuid NOT NULL,
	"deleted_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "uq_deletions_entity" UNIQUE("user_id","entity_type","entity_id")
);
--> statement-breakpoint
ALTER TABLE "deletions" ADD CONSTRAINT "deletions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_deletions_user_deleted" ON "deletions" USING btree ("user_id","deleted_at");--> statement-breakpoint
CREATE FUNCTION record_deletion() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  owner uuid;
BEGIN
  IF TG_TABLE_NAME = 'attendance_sessions' THEN
    -- Null when the subject itself is being deleted and this is following it.
    -- The subject's own record covers its classes.
    SELECT user_id INTO owner FROM subjects WHERE id = OLD.subject_id;
  ELSE
    owner := OLD.user_id;
  END IF;

  -- The check matters when an account is deleted: its rows follow it, and there
  -- is no longer anyone to record them for.
  INSERT INTO deletions (user_id, entity_type, entity_id)
  SELECT owner, TG_ARGV[0], OLD.id
  WHERE EXISTS (SELECT 1 FROM users WHERE id = owner)
  ON CONFLICT (user_id, entity_type, entity_id) DO UPDATE SET deleted_at = now();
  RETURN NULL;
END $$;--> statement-breakpoint
CREATE TRIGGER trg_tasks_deleted AFTER DELETE ON tasks
  FOR EACH ROW EXECUTE FUNCTION record_deletion('task');--> statement-breakpoint
CREATE TRIGGER trg_task_series_deleted AFTER DELETE ON task_series
  FOR EACH ROW EXECUTE FUNCTION record_deletion('task_series');--> statement-breakpoint
CREATE TRIGGER trg_subjects_deleted AFTER DELETE ON subjects
  FOR EACH ROW EXECUTE FUNCTION record_deletion('subject');--> statement-breakpoint
CREATE TRIGGER trg_attendance_sessions_deleted AFTER DELETE ON attendance_sessions
  FOR EACH ROW EXECUTE FUNCTION record_deletion('attendance_session');--> statement-breakpoint
-- Marking the same class again from another phone keeps the row and changes its
-- id, so for every other device the old one is gone.
CREATE TRIGGER trg_attendance_sessions_replaced AFTER UPDATE OF id ON attendance_sessions
  FOR EACH ROW WHEN (OLD.id IS DISTINCT FROM NEW.id)
  EXECUTE FUNCTION record_deletion('attendance_session');
