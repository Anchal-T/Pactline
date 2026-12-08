// Event envelope schema per Phase 3 of AGENTS.md
import { z } from "zod";

export const EVENT_PAYLOAD_IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const identifier = z.string().regex(EVENT_PAYLOAD_IDENTIFIER, "Expected an identifier");
const dateOnly = z.string().date();
const isoTimestamp = z.string().datetime({ offset: true })
  .refine((value) => Number.isFinite(Date.parse(value)), "Expected a valid ISO timestamp");
const nonnegative = z.number().finite().nonnegative();
const positive = z.number().finite().positive();
const withExtensions = <Shape extends z.ZodRawShape>(shape: Shape) => z.object(shape).passthrough();

export const VendorCommitmentChangedPayloadSchema = withExtensions({
  revised_arrival_date: dateOnly,
  previous_arrival_date: dateOnly.optional(),
  po_line_id: identifier.optional(),
  offer_id: identifier.optional(),
  reason: z.string().optional(),
});

export const ApprovalGrantedPayloadSchema = withExtensions({
  approval_id: identifier,
  kind: z.string().optional(),
  actor_id: identifier.optional(),
  incident_id: identifier.optional(),
  product_config_id: identifier.optional(),
  offer_id: identifier.optional(),
  expires_at: isoTimestamp.optional(),
  pins: z.record(z.union([z.string().min(1), z.number().finite(), z.null()])).optional(),
});

export const ShipmentReceivedPayloadSchema = withExtensions({
  receipt_id: identifier.optional(),
  incident_id: identifier.optional(),
  po_line_id: identifier,
  product_config_id: identifier.optional(),
  quantity: positive,
  shipped_at: isoTimestamp.optional(),
  shipped_qty: nonnegative.optional(),
  received_qty: nonnegative.optional(),
  accepted_qty: nonnegative.optional(),
});

/** Payload contracts for the domain event catalogue. Preserve source extension fields. */
export const DomainEventPayloadSchemas = {
  VendorCommitmentChanged: VendorCommitmentChangedPayloadSchema,
  MilestoneMissed: withExtensions({
    milestone_id: identifier.optional(),
    missed_at: isoTimestamp.optional(),
  }),
  SupplierResponseReceived: withExtensions({
    rfq_id: identifier.optional(),
    supplier_id: identifier.optional(),
    message: z.string().optional(),
  }),
  RequirementSetRevised: withExtensions({
    requirement_set_id: identifier.optional(),
    requirement_rev: z.union([z.string().min(1), z.number().int().positive()]).optional(),
  }),
  SubmittalReceived: withExtensions({
    submittal_id: identifier.optional(),
    supplier_id: identifier.optional(),
  }),
  OfferReceived: withExtensions({
    offer_id: identifier.optional(),
    offer_rev: z.number().int().positive().optional(),
    supplier_id: identifier,
    product_config_id: identifier,
    for_po_line_id: identifier.optional(),
    quantity: positive.optional(),
    price: withExtensions({ total: nonnegative, currency: z.string().length(3) }).optional(),
    quoted_arrival_date: dateOnly.optional(),
    expires_at: isoTimestamp.optional(),
  }),
  OfferExpired: withExtensions({ offer_id: identifier.optional(), expires_at: isoTimestamp.optional() }),
  ApprovalGranted: ApprovalGrantedPayloadSchema,
  ApprovalRejected: withExtensions({ approval_id: identifier, reason: z.string().min(1) }),
  ShipmentReceived: ShipmentReceivedPayloadSchema,
  InspectionCompleted: withExtensions({
    inspection_id: identifier.optional(),
    receipt_id: identifier.optional(),
    po_line_id: identifier.optional(),
    product_config_id: identifier.optional(),
    actor_id: identifier.optional(),
    accepted_qty: nonnegative.optional(),
    required_qty: positive.optional(),
    readiness_complete_at: isoTimestamp.optional(),
  }),
  FollowUpDue: withExtensions({
    po_line_id: identifier.optional(),
    awaiting_supplier_reply: z.boolean().optional(),
    follow_up_attempts: z.number().int().nonnegative().optional(),
    max_follow_up_attempts: z.number().int().nonnegative().optional(),
    next_review_at: isoTimestamp.optional(),
  }),
  ScheduleRevised: withExtensions({ schedule_revision_id: identifier }),
} satisfies Record<DomainEventType, z.ZodTypeAny>;

export const EventEnvelopeSchema = z.object({
  event_id: z.string().uuid(),
  type: z.string(),
  project_id: z.string(),
  subject_type: z.string(),
  subject_id: z.string(),
  occurred_at: isoTimestamp,
  received_at: isoTimestamp,
  source: z.string(),
  source_event_id: z.string().optional(),
  evidence_ref: z.string().optional(),
  correlation_id: z.string().optional(),
  payload: z.record(z.unknown()),
}).superRefine((envelope, ctx) => {
  const error = validateEventTimestampOrder(envelope.occurred_at, envelope.received_at);
  if (error) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["occurred_at"], message: error });
});

/** Allow up to five minutes of source clock skew while rejecting materially future-dated events. */
export function validateEventTimestampOrder(occurredAt: string | Date, receivedAt: string | Date): string | null {
  const occurred = occurredAt instanceof Date ? occurredAt.getTime() : Date.parse(occurredAt);
  const received = receivedAt instanceof Date ? receivedAt.getTime() : Date.parse(receivedAt);
  if (!Number.isFinite(occurred) || !Number.isFinite(received)) return "Invalid event timestamps";
  return occurred > received + 5 * 60_000 ? "occurred_at must not be more than 5 minutes after received_at" : null;
}

export type EventEnvelope = z.infer<typeof EventEnvelopeSchema>;

export type DomainEventType =
  | "VendorCommitmentChanged"
  | "MilestoneMissed"
  | "SupplierResponseReceived"
  | "RequirementSetRevised"
  | "SubmittalReceived"
  | "OfferReceived"
  | "OfferExpired"
  | "ApprovalGranted"
  | "ApprovalRejected"
  | "ShipmentReceived"
  | "InspectionCompleted"
  | "FollowUpDue"
  | "ScheduleRevised";
