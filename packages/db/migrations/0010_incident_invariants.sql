-- ANC-87: enforce these checks on inserts and updates while preserving historical rows for review.
ALTER TABLE "incidents"
  DROP CONSTRAINT "incidents_required_qty_chk",
  DROP CONSTRAINT "incidents_accepted_qty_chk",
  DROP CONSTRAINT "incidents_open_invariant_chk",
  ADD CONSTRAINT "incidents_required_qty_chk"
    CHECK ("required_qty" > 0 AND "required_qty" < 'Infinity'::numeric) NOT VALID,
  ADD CONSTRAINT "incidents_accepted_qty_chk"
    CHECK ("accepted_qty" >= 0 AND "accepted_qty" < 'Infinity'::numeric) NOT VALID,
  ADD CONSTRAINT "incidents_open_invariant_chk"
    CHECK ("status" = 'CLOSED' OR (
      "owner" IS NOT NULL AND "owner" ~ '[^[:space:]]'
      AND "next_review_at" IS NOT NULL AND isfinite("next_review_at")
      AND ("next_action" IS NOT NULL OR "blocker" IS NOT NULL)
      AND ("next_action" IS NULL OR "next_action" ~ '[^[:space:]]')
      AND ("blocker" IS NULL OR "blocker" ~ '[^[:space:]]')
    )) NOT VALID;
