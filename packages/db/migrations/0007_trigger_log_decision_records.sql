ALTER TABLE "domain_events" ADD COLUMN IF NOT EXISTS "trigger_pending" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "domain_events_trigger_pending_idx" ON "domain_events" USING btree ("created_at","id") WHERE "domain_events"."trigger_pending";
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "incident_decision_records" (
	"record_id" text PRIMARY KEY NOT NULL,
	"incident_id" text NOT NULL,
	"kind" text NOT NULL,
	"body" jsonb NOT NULL,
	"recorded_at" timestamp with time zone NOT NULL,
	CONSTRAINT "incident_decision_records_kind_chk" CHECK ("incident_decision_records"."kind" IN ('PLAN', 'APPROVAL_REQUEST'))
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "incident_decision_records" ADD CONSTRAINT "incident_decision_records_incident_id_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."incidents"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "incident_decision_records_incident_kind_idx" ON "incident_decision_records" USING btree ("incident_id","kind","recorded_at");
