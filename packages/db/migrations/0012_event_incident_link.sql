-- ANC-98: the incident each event belongs to, resolved once at ingest (resolveEventIncidentLink). Null when the
-- event's references are missing, contradictory or ambiguous: such an event stays visibly unlinked.
ALTER TABLE "domain_events" ADD COLUMN IF NOT EXISTS "incident_id" text;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "domain_events" ADD CONSTRAINT "domain_events_incident_id_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."incidents"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "domain_events_incident_id_idx" ON "domain_events" USING btree ("incident_id");
--> statement-breakpoint
-- Backfill events stored before this migration with the ingest rules, made stricter because the incident state at
-- the time of each event is unknown: a PO line resolves only when it has had exactly one incident, open or closed.
WITH refs AS (
  SELECT e."id", e."project_id",
    array_remove(ARRAY[
      CASE WHEN e."subject_type" = 'Incident' THEN e."subject_id" END,
      CASE WHEN jsonb_typeof(e."payload"->'incident_id') = 'string' THEN e."payload"->>'incident_id' END
    ], NULL) AS incident_refs,
    array_remove(ARRAY[
      CASE WHEN e."subject_type" = 'POLine' THEN e."subject_id" END,
      CASE WHEN jsonb_typeof(e."payload"->'po_line_id') = 'string' THEN e."payload"->>'po_line_id' END,
      CASE WHEN jsonb_typeof(e."payload"->'for_po_line_id') = 'string' THEN e."payload"->>'for_po_line_id' END
    ], NULL) AS line_refs,
    array_remove(ARRAY[
      CASE WHEN e."subject_type" = 'SupplierOffer' THEN e."subject_id" END,
      CASE WHEN jsonb_typeof(e."payload"->'offer_id') = 'string' THEN e."payload"->>'offer_id' END
    ], NULL) AS offer_refs
  FROM "domain_events" e
  WHERE e."incident_id" IS NULL
),
single AS (
  SELECT r."id", r."project_id",
    (SELECT min(x) FROM unnest(r.incident_refs) x) AS incident_ref,
    (SELECT min(x) FROM unnest(r.line_refs) x) AS line_ref,
    (SELECT min(x) FROM unnest(r.offer_refs) x) AS offer_ref
  FROM refs r
  WHERE (SELECT count(DISTINCT x) FROM unnest(r.incident_refs) x) <= 1
    AND (SELECT count(DISTINCT x) FROM unnest(r.line_refs) x) <= 1
    AND (SELECT count(DISTINCT x) FROM unnest(r.offer_refs) x) <= 1
),
lined AS (
  SELECT s."id", s."project_id", s.incident_ref,
    coalesce(s.line_ref, CASE WHEN s.offer_ref IS NOT NULL THEN (
      SELECT min(o."payload"->>'for_po_line_id') FROM "domain_events" o
      WHERE o."project_id" = s."project_id" AND o."type" = 'OfferReceived'
        AND ((o."subject_type" = 'SupplierOffer' AND o."subject_id" = s.offer_ref) OR o."payload"->>'offer_id' = s.offer_ref)
      HAVING count(DISTINCT coalesce(o."payload"->>'for_po_line_id', '')) = 1
        AND bool_and(jsonb_typeof(o."payload"->'for_po_line_id') = 'string')
    ) END) AS line
  FROM single s
),
resolved AS (
  SELECT l."id",
    CASE
      WHEN named."id" IS NOT NULL THEN
        CASE WHEN l.line IS NULL OR named."po_line_id" IS NULL OR named."po_line_id" = l.line THEN named."id" END
      WHEN l.line IS NOT NULL THEN (
        SELECT min(i."id") FROM "incidents" i
        WHERE i."project_id" = l."project_id" AND i."po_line_id" = l.line
        HAVING count(*) = 1
      )
    END AS incident_id
  FROM lined l
  LEFT JOIN "incidents" named ON named."id" = l.incident_ref AND named."project_id" = l."project_id"
)
UPDATE "domain_events" e
SET "incident_id" = r.incident_id
FROM resolved r
WHERE e."id" = r."id" AND r.incident_id IS NOT NULL;
