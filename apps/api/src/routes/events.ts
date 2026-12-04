// POST /api/events/ingest — webhook for external events (vendor, schedule, submittal)
// Deduplicates by source_event_id, normalizes envelope, triggers IncidentRuntime.ingestEvent
import { Hono } from "hono";
import { EventNormalizer, type NormalizedEvent } from "@pactline/domain";
import { PostgresEventStore } from "@pactline/db";
import { IncidentRuntime, RealClock } from "@pactline/incident-runtime";
import { getDb } from "@pactline/db/client";

export const eventsRoute = new Hono();

// List of trusted sources - sources that come from internal systems
const TRUSTED_SOURCES = ["system", "schedule-engine", "compliance-checker"];

eventsRoute.post("/ingest", async (c) => {
  try {
    const body = await c.req.json();

    // Normalize and validate the event envelope
    const normResult = EventNormalizer.normalize(body, { trustedSources: TRUSTED_SOURCES });

    if (!normResult.success) {
      return c.json(
        {
          error: "Invalid event envelope",
          details: normResult.error,
        },
        400
      );
    }

    const event = normResult.event!;

    // Validate required payload fields including type checking
    const payloadError = EventNormalizer.validatePayload(event);
    if (payloadError) {
      return c.json(
        {
          error: "Invalid event payload",
          details: payloadError,
        },
        400
      );
    }

    // Check if event type is in public allow-list
    const isPublicEvent = isPublicEventType(event.type);
    if (!isPublicEvent && !TRUSTED_SOURCES.includes(event.source)) {
      return c.json(
        {
          error: "Unauthorized event type",
          details: `Event type "${event.type}" is not allowed from external source "${event.source}"`,
        },
        403
      );
    }

    // Initialize runtime and store event
    const db = getDb();
    const clock = new RealClock();
    const eventStore = new PostgresEventStore(db, () => clock.now());
    
    // Create a minimal incident runtime for ingestion
    const runtime = new IncidentRuntime(clock, eventStore, null, null);

    // Store and process the event
    const result = await runtime.ingestEvent(event);

    if (!result.success) {
      return c.json(
        {
          error: "Event processing failed",
          details: result.error,
          duplicate: result.duplicate,
          out_of_order: result.out_of_order,
        },
        result.duplicate || result.out_of_order ? 200 : 500
      );
    }

    return c.json(
      {
        received: true,
        event_id: event.event_id,
        type: event.type,
        normalized_at: new Date().toISOString(),
        tainted_fields: event.tainted_fields,
        stored: true,
        duplicate: result.duplicate,
        out_of_order: result.out_of_order,
      },
      202
    );
  } catch (err) {
    console.error("Event ingestion error:", err);
    return c.json(
      {
        error: "Internal server error",
        details: err instanceof Error ? err.message : String(err),
      },
      500
    );
  }
});

// Public event types that external sources can send
const PUBLIC_EVENT_TYPES = [
  "VendorCommitmentChanged",
  "SupplierResponseReceived", 
  "SubmittalReceived",
  "OfferReceived",
  "ShipmentReceived",
  "InspectionCompleted"
];

function isPublicEventType(eventType: string): boolean {
  return PUBLIC_EVENT_TYPES.includes(eventType);
}
