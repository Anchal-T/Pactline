ALTER TABLE "domain_events" ADD COLUMN IF NOT EXISTS "trigger_attempts" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "domain_events" ADD COLUMN IF NOT EXISTS "trigger_due_at" timestamp with time zone;
--> statement-breakpoint
UPDATE "domain_events" SET "trigger_due_at" = "created_at" WHERE "trigger_pending" AND "trigger_due_at" IS NULL;
--> statement-breakpoint
DROP INDEX IF EXISTS "domain_events_trigger_pending_idx";
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "domain_events_trigger_due_idx" ON "domain_events" USING btree ("trigger_due_at","id") WHERE "domain_events"."trigger_pending";
