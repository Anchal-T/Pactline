-- ANC-82 + ANC-85: Approval fixes
-- Add missing fields for proper approval decision tracking and argument binding

-- Add decision tracking fields to approvals table (ANC-82)
ALTER TABLE "approvals" ADD COLUMN IF NOT EXISTS "decision" text DEFAULT 'PENDING';
ALTER TABLE "approvals" ADD COLUMN IF NOT EXISTS "decided_at" timestamp with time zone;
ALTER TABLE "approvals" ADD COLUMN IF NOT EXISTS "decided_by" text;
ALTER TABLE "approvals" ADD COLUMN IF NOT EXISTS "required_role" text;
ALTER TABLE "approvals" ADD COLUMN IF NOT EXISTS "action_class" text;
ALTER TABLE "approvals" ADD COLUMN IF NOT EXISTS "arguments_hash" text;

-- ANC-85: Add arguments hash to action_receipts for binding approvals to specific arguments
ALTER TABLE "action_receipts" ADD COLUMN IF NOT EXISTS "arguments_hash" text;

-- Update constraints
ALTER TABLE "approvals" ADD CONSTRAINT "approvals_decision_chk" CHECK ("decision" IN ('PENDING', 'APPROVED', 'REJECTED', 'REQUEST_INFO'));
ALTER TABLE "approvals" ADD CONSTRAINT "approvals_action_class_chk" CHECK ("action_class" IN ('READ', 'DRAFT', 'EXTERNAL_WRITE', 'BINDING'));

-- Create index for looking up pending approvals
CREATE INDEX IF NOT EXISTS "approvals_pending_idx" ON "approvals" USING btree ("decision", "created_at") WHERE "decision" = 'PENDING';

-- Create index for checking approval usage with arguments hash (ANC-85)
CREATE INDEX IF NOT EXISTS "approvals_arguments_hash_idx" ON "approvals" USING btree ("arguments_hash") WHERE "arguments_hash" IS NOT NULL;

-- Create index for checking receipt arguments hash
CREATE INDEX IF NOT EXISTS "action_receipts_arguments_hash_idx" ON "action_receipts" USING btree ("arguments_hash") WHERE "arguments_hash" IS NOT NULL;