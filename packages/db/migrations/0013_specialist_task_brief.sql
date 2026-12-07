-- ANC-90: store the operator's brief with each specialist task and hand it to the specialist unchanged.
-- objective becomes nullable so a task dispatched without one records the gap instead of a generated label;
-- evidence_refs holds the world-store evidence ids the operator named (NULL: none were stored).
ALTER TABLE "specialist_tasks"
  ALTER COLUMN "objective" DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS "evidence_refs" jsonb;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "specialist_tasks"
    ADD CONSTRAINT "specialist_tasks_evidence_refs_chk"
      CHECK ("evidence_refs" IS NULL OR jsonb_typeof("evidence_refs") = 'array');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;
