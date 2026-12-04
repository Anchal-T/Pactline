-- ANC-82 + ANC-85: Approval fixes
-- Add missing fields for proper approval decision tracking and argument binding

-- Add decision tracking and timestamp fields to approvals table (ANC-82)
ALTER TABLE "approvals" ADD COLUMN IF NOT EXISTS "decision" text NOT NULL DEFAULT 'PENDING';
ALTER TABLE "approvals" ADD COLUMN IF NOT EXISTS "decided_at" timestamp with time zone;
ALTER TABLE "approvals" ADD COLUMN IF NOT EXISTS "decided_by" text;
ALTER TABLE "approvals" ADD COLUMN IF NOT EXISTS "required_role" text;
ALTER TABLE "approvals" ADD COLUMN IF NOT EXISTS "action_class" text;
ALTER TABLE "approvals" ADD COLUMN IF NOT EXISTS "arguments_hash" text;
ALTER TABLE "approvals" ADD COLUMN IF NOT EXISTS "created_at" timestamp with time zone NOT NULL DEFAULT now();
ALTER TABLE "approvals" ADD COLUMN IF NOT EXISTS "updated_at" timestamp with time zone NOT NULL DEFAULT now();

-- Relax grant fields so pending approval requests can exist before being granted
ALTER TABLE "approvals" ALTER COLUMN "granted_by" DROP NOT NULL;
ALTER TABLE "approvals" ALTER COLUMN "granted_role" DROP NOT NULL;
ALTER TABLE "approvals" ALTER COLUMN "granted_at" DROP NOT NULL;
ALTER TABLE "approvals" ALTER COLUMN "expires_at" DROP NOT NULL;
ALTER TABLE "approvals" ALTER COLUMN "outcome" SET DEFAULT 'PENDING';

-- ANC-85: Add arguments hash to action_receipts for binding approvals to specific arguments
ALTER TABLE "action_receipts" ADD COLUMN IF NOT EXISTS "arguments_hash" text;

-- Update constraints idempotently
ALTER TABLE "approvals" DROP CONSTRAINT IF EXISTS "approvals_decision_chk";
ALTER TABLE "approvals" ADD CONSTRAINT "approvals_decision_chk" CHECK ("decision" IN ('PENDING', 'APPROVED', 'REJECTED', 'REQUEST_INFO'));

ALTER TABLE "approvals" DROP CONSTRAINT IF EXISTS "approvals_action_class_chk";
ALTER TABLE "approvals" ADD CONSTRAINT "approvals_action_class_chk" CHECK ("action_class" IN ('READ', 'DRAFT', 'EXTERNAL_WRITE', 'BINDING'));

ALTER TABLE "approvals" DROP CONSTRAINT IF EXISTS "approvals_outcome_chk";
ALTER TABLE "approvals" ADD CONSTRAINT "approvals_outcome_chk" CHECK ("outcome" IN ('PENDING', 'GRANTED', 'REJECTED'));

ALTER TABLE "approvals" DROP CONSTRAINT IF EXISTS "approvals_expiry_chk";
ALTER TABLE "approvals" ADD CONSTRAINT "approvals_expiry_chk" CHECK ("expires_at" IS NULL OR "expires_at" > "granted_at");

-- Create index for looking up pending approvals
CREATE INDEX IF NOT EXISTS "approvals_pending_idx" ON "approvals" USING btree ("decision", "created_at") WHERE "decision" = 'PENDING';

-- Create index for checking approval usage with arguments hash (ANC-85)
CREATE INDEX IF NOT EXISTS "approvals_arguments_hash_idx" ON "approvals" USING btree ("arguments_hash") WHERE "arguments_hash" IS NOT NULL;

-- Create index for checking receipt arguments hash
CREATE INDEX IF NOT EXISTS "action_receipts_arguments_hash_idx" ON "action_receipts" USING btree ("arguments_hash") WHERE "arguments_hash" IS NOT NULL;

-- Backfill domain_events.dedupe_key to canonical JSON array format ["source","source_event_id"]
-- so existing rows continue to deduplicate against EventNormalizer.getDeduplicationKey
UPDATE "domain_events"
SET "dedupe_key" = '[' || to_json("source")::text || ',' || to_json("source_event_id")::text || ']'
WHERE "source_event_id" IS NOT NULL
  AND "dedupe_key" IS NOT NULL
  AND "dedupe_key" <> '[' || to_json("source")::text || ',' || to_json("source_event_id")::text || ']';
