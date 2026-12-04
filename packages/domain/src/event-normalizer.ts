// Event Normalization & Deduplication — Phase 2D
// Validates incoming events, deduplicates by (source, source_event_id),
// handles out-of-order events, and marks untrusted fields as tainted

import { DomainEventPayloadSchemas, EVENT_PAYLOAD_IDENTIFIER, EventEnvelopeSchema, type DomainEventType, type EventEnvelope } from "./events.js";

/**
 * Taint marking for untrusted fields from external sources
 */
export type TaintStatus = "untrusted" | "verified" | "derived";

/**
 * Normalized event ready for processing
 */
export interface NormalizedEvent {
  event_id: string;
  type: string;
  project_id: string;
  subject_type: string;
  subject_id: string;
  occurred_at: Date;
  received_at: Date;
  source: string;
  source_event_id: string | null;
  source_version: number | null;
  evidence_ref: string | null;
  correlation_id: string | null;
  payload: Record<string, unknown>;
  tainted_fields: string[];
}

/**
 * Result of event normalization
 */
export interface NormalizationResult {
  success: boolean;
  event?: NormalizedEvent;
  error?: string;
  duplicate?: boolean;
  out_of_order?: boolean;
}

/**
 * Structural payload fields an untrusted source may set without taint, per event type: identifiers the kernel
 * resolves against its own records. Every other payload field from an untrusted source is tainted, and so is a
 * listed field whose value is not identifier-shaped. Unknown event types have no trusted fields.
 */
const TRUSTED_PAYLOAD_FIELDS: Readonly<Record<string, readonly string[]>> = {
  VendorCommitmentChanged: ["payload.po_line_id"],
  SupplierResponseReceived: ["payload.rfq_id", "payload.supplier_id"],
  OfferReceived: ["payload.supplier_id", "payload.product_config_id"],
  SubmittalReceived: ["payload.submittal_id"],
  ShipmentReceived: ["payload.po_line_id"],
};

/** Deepest payload nesting accepted; deeper payloads are rejected before the recursive taint walk runs. */
export const MAX_PAYLOAD_DEPTH = 32;

/** True when `value` nests objects/arrays deeper than `max` levels. Iterative, so hostile depth cannot overflow the stack. */
function exceedsDepth(value: unknown, max: number): boolean {
  const stack: Array<[unknown, number]> = [[value, 0]];
  while (stack.length > 0) {
    const [node, depth] = stack.pop()!;
    if (!node || typeof node !== "object") continue;
    if (depth >= max) return true;
    for (const child of Object.values(node)) stack.push([child, depth + 1]);
  }
  return false;
}

export interface NormalizeOptions {
  /**
   * Sources the deployment itself vouches for, supplied by the caller from its own configuration (for example the
   * authenticated connector that received the event). The event's own `source` string is untrusted input and
   * is never enough: anything not listed here is treated as external and its fields are tainted.
   */
  trustedSources?: readonly string[];
}

/**
 * Event Normalizer
 *
 * Responsibilities:
 * - Validate event envelope schema
 * - Parse ISO datetime strings to Date objects
 * - Extract source_version from source_event_id if present (e.g., "evt-001-v2")
 * - Mark untrusted fields based on source and event type
 * - Prepare for deduplication check (caller must check DB)
 */
export class EventNormalizer {
  /**
   * Normalize an incoming event envelope
   */
  static normalize(raw: unknown, opts: NormalizeOptions = {}): NormalizationResult {
    // Validate schema
    const parseResult = EventEnvelopeSchema.safeParse(raw);
    if (!parseResult.success) {
      return {
        success: false,
        error: `Invalid event schema: ${parseResult.error.message}`,
      };
    }

    const envelope = parseResult.data;

    if (exceedsDepth(envelope.payload, MAX_PAYLOAD_DEPTH)) {
      return { success: false, error: `Payload nesting exceeds ${MAX_PAYLOAD_DEPTH} levels` };
    }

    // Parse datetime strings
    let occurredAt: Date;
    let receivedAt: Date;

    try {
      occurredAt = new Date(envelope.occurred_at);
      receivedAt = new Date(envelope.received_at);

      if (isNaN(occurredAt.getTime()) || isNaN(receivedAt.getTime())) {
        return {
          success: false,
          error: "Invalid datetime format in occurred_at or received_at",
        };
      }
    } catch (err) {
      return {
        success: false,
        error: `Failed to parse datetime: ${err}`,
      };
    }

    // Extract source_version from source_event_id if present
    // Format: "evt-001-v2" → version 2
    let sourceVersion: number | null = null;
    if (envelope.source_event_id) {
      const versionMatch = envelope.source_event_id.match(/-v(\d+)$/);
      if (versionMatch && versionMatch[1]) {
        sourceVersion = parseInt(versionMatch[1], 10);
      }
    }

    // Identify tainted fields based on source and event type
    const taintedFields = this.identifyTaintedFields(envelope, opts.trustedSources ?? []);

    const normalized: NormalizedEvent = {
      event_id: envelope.event_id,
      type: envelope.type,
      project_id: envelope.project_id,
      subject_type: envelope.subject_type,
      subject_id: envelope.subject_id,
      occurred_at: occurredAt,
      received_at: receivedAt,
      source: envelope.source,
      source_event_id: envelope.source_event_id ?? null,
      source_version: sourceVersion,
      evidence_ref: envelope.evidence_ref ?? null,
      correlation_id: envelope.correlation_id ?? null,
      payload: envelope.payload,
      tainted_fields: taintedFields,
    };

    return {
      success: true,
      event: normalized,
    };
  }

  /**
   * Identify fields that should be marked as tainted (untrusted)
   * based on the event source and type
   */
  private static identifyTaintedFields(envelope: EventEnvelope, trustedSources: readonly string[]): string[] {
    // Default to untrusted: only a source the caller explicitly vouches for is exempt.
    if (trustedSources.includes(envelope.source)) return [];

    const trusted = Object.hasOwn(TRUSTED_PAYLOAD_FIELDS, envelope.type) ? TRUSTED_PAYLOAD_FIELDS[envelope.type]! : [];
    const tainted: string[] = [];
    const walk = (value: unknown, path: string) => {
      if (trusted.includes(path) && typeof value === "string" && EVENT_PAYLOAD_IDENTIFIER.test(value)) return;
      tainted.push(path);
      if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) walk(v, `${path}.${k}`);
    };
    for (const [k, v] of Object.entries(envelope.payload)) walk(v, `payload.${k}`);
    return tainted;
  }

  /**
   * Create a deduplication key from source and source_event_id
   * Returns null if source_event_id is not present (not deduplicatable)
   * Uses a separator that cannot appear in either source or source_event_id
   */
  static getDeduplicationKey(event: NormalizedEvent): string | null {
    if (!event.source_event_id) {
      return null;
    }
    // Use a separator sequence that cannot appear in either component
    return `||${event.source}|||${event.source_event_id}||`;
  }

  /**
   * Identity shared by every revision of one source event: "evt-001-v1" and "evt-001-v2" are the same series.
   * Use it to compare versions; use getDeduplicationKey (full id) to detect exact redeliveries.
   */
  static getSeriesKey(event: NormalizedEvent): string | null {
    if (!event.source_event_id) {
      return null;
    }
    return `${event.source}:${event.source_event_id.replace(/-v\d+$/, "")}`;
  }

  /**
   * Determine if an incoming event is out-of-order based on versions
   * Returns true if incoming_version <= existing_version
   */
  static isOutOfOrder(
    incomingVersion: number | null,
    existingVersion: number | null
  ): boolean {
    // If either has no version, can't determine order
    if (incomingVersion === null || existingVersion === null) {
      return false;
    }

    return incomingVersion <= existingVersion;
  }

  /** Validate the payload of a known domain event. */
  static validatePayload(event: NormalizedEvent): string | null {
    if (!Object.hasOwn(DomainEventPayloadSchemas, event.type)) return null;
    const result = DomainEventPayloadSchemas[event.type as DomainEventType].safeParse(event.payload);
    if (result.success) {
      // Additional type checking for specific value types
      return this.validatePayloadValues(event.type as DomainEventType, result.data);
    }
    return result.error.issues.map((issue) => {
      const path = issue.path.length ? issue.path.join(".") : "payload";
      return `${path}: ${issue.message}`;
    }).join("; ");
  }

  /** Additional validation for specific value types (dates, numbers, etc.) */
  private static validatePayloadValues(type: DomainEventType, payload: any): string | null {
    switch (type) {
      case "VendorCommitmentChanged":
        return this.validateDateValues(payload, ["revised_arrival_date", "previous_arrival_date"]);
      case "OfferReceived":
        return this.validateDateValues(payload, ["quoted_arrival_date", "expires_at"]);
      case "OfferExpired":
        return this.validateDateValues(payload, ["expires_at"]);
      case "ShipmentReceived":
        return this.validateDateValues(payload, ["shipped_at"]);
      case "InspectionCompleted":
        return this.validateDateValues(payload, ["readiness_complete_at"]);
      case "FollowUpDue":
        return this.validateDateValues(payload, ["next_review_at"]);
      case "ApprovalGranted":
        return this.validateDateValues(payload, ["expires_at"]);
      default:
        return null;
    }
  }

  /** Validate that date fields are actually valid dates */
  private static validateDateValues(payload: any, dateFields: string[]): string | null {
    for (const field of dateFields) {
      if (payload[field]) {
        const date = new Date(payload[field]);
        if (isNaN(date.getTime())) {
          return `Invalid date value for ${field}: "${payload[field]}"`;
        }
      }
    }
    return null;
  }
}
