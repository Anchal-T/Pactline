// Event Normalization & Deduplication — Phase 2D
// Validates incoming events, deduplicates by (source, source_event_id),
// handles out-of-order events, and marks untrusted fields as tainted

import { z } from "zod";
import type { EventEnvelope } from "./events.js";
import { EventEnvelopeSchema } from "./events.js";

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

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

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

    const trusted = TRUSTED_PAYLOAD_FIELDS[envelope.type] ?? [];
    const tainted: string[] = [];
    const walk = (value: unknown, path: string) => {
      if (trusted.includes(path) && typeof value === "string" && IDENTIFIER.test(value)) return;
      tainted.push(path);
      if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) walk(v, `${path}.${k}`);
    };
    for (const [k, v] of Object.entries(envelope.payload)) walk(v, `payload.${k}`);
    return tainted;
  }

  /**
   * Create a deduplication key from source and source_event_id
   * Returns null if source_event_id is not present (not deduplicatable)
   */
  static getDeduplicationKey(event: NormalizedEvent): string | null {
    if (!event.source_event_id) {
      return null;
    }
    return `${event.source}:${event.source_event_id}`;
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

  /**
   * Validate that required payload fields are present for a given event type
   */
  static validatePayload(event: NormalizedEvent): string | null {
    const requiredFields: Record<string, string[]> = {
      VendorCommitmentChanged: ["revised_arrival_date"],
      ScheduleRevised: ["schedule_revision_id"],
      OfferReceived: ["supplier_id", "product_config_id"],
      ApprovalGranted: ["approval_id"],
      ApprovalRejected: ["approval_id", "reason"],
      ShipmentReceived: ["po_line_id", "quantity"],
    };

    const required = requiredFields[event.type];
    if (!required) {
      return null; // No specific requirements
    }

    for (const field of required) {
      if (!(field in event.payload)) {
        return `Missing required payload field: ${field}`;
      }
    }

    return null;
  }
}
