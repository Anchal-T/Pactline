CREATE TABLE IF NOT EXISTS "incident_issue_acks" (
	"incident_id" text NOT NULL,
	"issue_key" text NOT NULL,
	"acknowledged_by" text NOT NULL,
	"acknowledged_at" timestamp with time zone NOT NULL,
	CONSTRAINT "incident_issue_acks_incident_id_issue_key_pk" PRIMARY KEY("incident_id","issue_key")
);

--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "incident_issue_acks" ADD CONSTRAINT "incident_issue_acks_incident_id_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."incidents"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
