import { and, asc, eq, isNull, lte, ne, or, sql } from "drizzle-orm";
import { eventIncidentRefs, resolveEventIncidentLink, type IncidentLinkLookup, type NormalizedEvent } from "@pactline/domain";
import type { DB } from "../client.js";
import { incidents } from "../schema/incidents.js";
import { domainEvents, eventSeriesVersions } from "../schema/runtime.js";

export type StoreOutcome = "stored" | "duplicate" | "out_of_order";

export interface EventKeys {
  dedupeKey: string | null;
  seriesKey: string | null;
}

/**
 * PostgreSQL-backed EventStore for IncidentRuntime.
 * Structurally satisfies EventStore from @pactline/incident-runtime without importing it.
 */
export class PostgresEventStore {
  constructor(
    private readonly db: DB,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  async storeIfNew(
    event: NormalizedEvent,
    { dedupeKey, seriesKey }: EventKeys,
  ): Promise<StoreOutcome> {
    return this.db.transaction(async (tx) => {
      if (seriesKey !== null && event.source_version !== null) {
        // Ensure a row exists for this series so concurrent overlapping deliveries serialize.
        await tx
          .insert(eventSeriesVersions)
          .values({
            seriesKey,
            latestVersion: event.source_version,
            updatedAt: this.clock(),
          })
          .onConflictDoNothing({ target: eventSeriesVersions.seriesKey });

        const [series] = await tx
          .select({ latestVersion: eventSeriesVersions.latestVersion })
          .from(eventSeriesVersions)
          .where(eq(eventSeriesVersions.seriesKey, seriesKey))
          .for("update");

        if (series) {
          if (dedupeKey !== null) {
            const [dup] = await tx
              .select({ id: domainEvents.id })
              .from(domainEvents)
              .where(eq(domainEvents.dedupeKey, dedupeKey))
              .limit(1);
            if (dup) {
              return "duplicate";
            }
          }

          if (event.source_version < series.latestVersion) {
            return "out_of_order";
          }

          if (event.source_version === series.latestVersion) {
            // If this is the first insert that created eventSeriesVersions in this tx,
            // domainEvents won't have any row for this series yet; otherwise it's out_of_order/duplicate.
            const [existingForSeries] = await tx
              .select({ id: domainEvents.id })
              .from(domainEvents)
              .where(eq(domainEvents.seriesKey, seriesKey))
              .limit(1);
            if (existingForSeries) {
              return "out_of_order";
            }
          } else {
            await tx
              .update(eventSeriesVersions)
              .set({
                latestVersion: event.source_version,
                updatedAt: this.clock(),
              })
              .where(eq(eventSeriesVersions.seriesKey, seriesKey));
          }
        }
      }

      const inserted = await tx
        .insert(domainEvents)
        .values({
          eventId: event.event_id,
          type: event.type,
          projectId: event.project_id,
          subjectType: event.subject_type,
          subjectId: event.subject_id,
          occurredAt: event.occurred_at,
          receivedAt: event.received_at,
          source: event.source,
          sourceEventId: event.source_event_id,
          dedupeKey,
          seriesKey,
          sourceVersion: event.source_version,
          evidenceRef: event.evidence_ref,
          correlationId: event.correlation_id,
          payload: event.payload,
          taintedFields: event.tainted_fields,
          triggerPending: true,
          triggerDueAt: this.clock(),
          createdAt: this.clock(),
        })
        .onConflictDoNothing({
          target: domainEvents.dedupeKey,
          where: sql`${domainEvents.dedupeKey} IS NOT NULL`,
        })
        .returning({ id: domainEvents.id });

      return inserted.length === 0 ? "duplicate" : "stored";
    });
  }

  /**
   * Resolve the incident a stored event belongs to and record it on the event (ANC-98). Runs after propagation, so
   * a delay that just opened an incident links to it. Only an unlinked row is written, and a row the resolver cannot
   * place stays unlinked. Returns the recorded incident id, or null.
   */
  async linkIncident(event: NormalizedEvent): Promise<string | null> {
    const incidentId = await resolveEventIncidentLink(eventIncidentRefs(event), this.linkLookup(event.project_id));
    if (incidentId === null) return null;
    await this.db
      .update(domainEvents)
      .set({ incidentId })
      .where(and(eq(domainEvents.eventId, event.event_id), isNull(domainEvents.incidentId)));
    return incidentId;
  }

  private linkLookup(projectId: string): IncidentLinkLookup {
    const db = this.db;
    return {
      async incident(id) {
        const [row] = await db
          .select({ id: incidents.id, poLineId: incidents.poLineId })
          .from(incidents)
          .where(and(eq(incidents.id, id), eq(incidents.projectId, projectId)));
        return row ?? null;
      },
      async offerPoLines(offerId) {
        const line = sql<string | null>`case when jsonb_typeof(${domainEvents.payload}->'for_po_line_id') = 'string' then ${domainEvents.payload}->>'for_po_line_id' end`;
        const rows = await db
          .selectDistinct({ line })
          .from(domainEvents)
          .where(and(
            eq(domainEvents.projectId, projectId),
            eq(domainEvents.type, "OfferReceived"),
            or(
              and(eq(domainEvents.subjectType, "SupplierOffer"), eq(domainEvents.subjectId, offerId)),
              sql`${domainEvents.payload}->>'offer_id' = ${offerId}`,
            ),
          ));
        return rows.map((r) => r.line);
      },
      async openIncidentsOnLine(poLineId) {
        const rows = await db
          .select({ id: incidents.id })
          .from(incidents)
          .where(and(eq(incidents.projectId, projectId), eq(incidents.poLineId, poLineId), ne(incidents.status, "CLOSED")))
          .limit(2);
        return rows.map((r) => r.id);
      },
    };
  }

  /** Pending incident triggers due at `now`, earliest due first (TriggerLog). */
  async pendingTriggers(now: Date, limit: number): Promise<PendingTrigger[]> {
    const rows = await this.db
      .select()
      .from(domainEvents)
      .where(and(eq(domainEvents.triggerPending, true), lte(domainEvents.triggerDueAt, now)))
      .orderBy(asc(domainEvents.triggerDueAt), asc(domainEvents.id))
      .limit(limit);
    return rows.map(toPending);
  }

  /** The event's trigger if it is still pending, due or not (TriggerLog). */
  async pendingTrigger(eventId: string): Promise<PendingTrigger | null> {
    const [row] = await this.db
      .select()
      .from(domainEvents)
      .where(and(eq(domainEvents.eventId, eventId), eq(domainEvents.triggerPending, true)));
    return row ? toPending(row) : null;
  }

  async markTriggered(eventId: string): Promise<void> {
    await this.db.update(domainEvents).set({ triggerPending: false }).where(eq(domainEvents.eventId, eventId));
  }

  /** Record a failed trigger attempt and when it is next due (TriggerLog). */
  async deferTrigger(eventId: string, attempts: number, dueAt: Date): Promise<void> {
    await this.db
      .update(domainEvents)
      .set({ triggerAttempts: attempts, triggerDueAt: dueAt })
      .where(and(eq(domainEvents.eventId, eventId), eq(domainEvents.triggerPending, true)));
  }
}

export interface PendingTrigger {
  readonly event: NormalizedEvent;
  readonly attempts: number;
}

function toPending(r: typeof domainEvents.$inferSelect): PendingTrigger {
  return {
    attempts: r.triggerAttempts,
    event: {
      event_id: r.eventId,
      type: r.type,
      project_id: r.projectId,
      subject_type: r.subjectType,
      subject_id: r.subjectId,
      occurred_at: r.occurredAt,
      received_at: r.receivedAt,
      source: r.source,
      source_event_id: r.sourceEventId,
      source_version: r.sourceVersion,
      evidence_ref: r.evidenceRef,
      correlation_id: r.correlationId,
      payload: r.payload,
      tainted_fields: r.taintedFields,
    },
  };
}
