// POST /api/events/ingest — webhook for external events (vendor, schedule, submittal)
// Deduplicates by source_event_id, normalizes envelope, triggers IncidentRuntime.ingestEvent
import { timingSafeEqual } from "node:crypto";
import { Hono, type Context } from "hono";
import { and, eq, ne } from "drizzle-orm";
import {
  EventNormalizer,
  type ActivityId,
  type IncidentId,
  type MaterialNeedId,
  type NormalizedEvent,
  type POLineId,
  type PackageId,
  type ProjectId,
  type PurchaseOrderId,
  type ScheduleRevisionId,
} from "@pactline/domain";
import {
  PostgresEventStore,
  WorldStore,
  getDb,
  incidents,
  poLines,
  subjectRevisions,
  type DB,
} from "@pactline/db";
import {
  IncidentRuntime,
  RealClock,
  type IncidentEventLifecycle,
  type EventPropagationDeps,
  type IncidentWriter,
  type WorldStateReader,
  type WorldStateWriter,
} from "@pactline/incident-runtime";

export const eventsRoute = new Hono();

// List of trusted sources — only permitted when the caller authenticates as an internal connector
const TRUSTED_SOURCES = ["system", "schedule-engine", "compliance-checker"];

// Public event types that external sources can send
const PUBLIC_EVENT_TYPES = [
  "VendorCommitmentChanged",
  "SupplierResponseReceived",
  "SubmittalReceived",
  "OfferReceived",
  "ShipmentReceived",
  "InspectionCompleted",
];

class ProjectScopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProjectScopeError";
  }
}

class IngestRollbackError extends Error {
  constructor(
    public readonly result: {
      success: boolean;
      event_id: string;
      duplicate?: boolean;
      out_of_order?: boolean;
      error?: string;
    },
  ) {
    super(result.error ?? "Event processing failed");
    this.name = "IngestRollbackError";
  }
}

function isAuthenticatedInternalConnector(c: Context): boolean {
  const expected = process.env.PACTLINE_INTERNAL_TOKEN;
  if (!expected) return false;

  const authHeader = c.req.header("authorization");
  const bearer = authHeader?.startsWith("Bearer ") ? authHeader.slice(7).trim() : null;
  const token = c.req.header("x-pactline-internal-token")?.trim() || bearer;
  if (!token) return false;

  const a = Buffer.from(token, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

async function assertPoLineBelongsToProject(
  world: WorldStore,
  poLineId: string,
  projectId: ProjectId,
): Promise<NonNullable<Awaited<ReturnType<WorldStore["procurement"]["getPoLineWithAllocations"]>>>> {
  const data = await world.procurement.getPoLineWithAllocations(poLineId as POLineId);
  if (!data) {
    throw new ProjectScopeError(`PO line ${poLineId} not found`);
  }
  const po = await world.procurement.getPurchaseOrder(data.line.poId as PurchaseOrderId);
  if (!po || po.projectId !== projectId) {
    throw new ProjectScopeError(
      `PO line ${poLineId} does not belong to project ${projectId}`,
    );
  }
  return data;
}

function buildPropagationDeps(
  db: DB,
  clock: RealClock,
  projectId: ProjectId,
  event: NormalizedEvent,
): EventPropagationDeps {
  const world = new WorldStore(db, () => clock.now());

  const worldState: WorldStateReader = {
    async getPOLineForecast(poLineId) {
      const data = await world.procurement.getPoLineWithAllocations(poLineId as POLineId);
      if (!data) return null;
      const po = await world.procurement.getPurchaseOrder(data.line.poId as PurchaseOrderId);
      if (!po || po.projectId !== projectId) {
        throw new ProjectScopeError(
          `PO line ${poLineId} does not belong to project ${projectId}`,
        );
      }
      const activeAlloc = data.allocations.find((a) => a.status === "ACTIVE");
      if (!activeAlloc) return null;
      const need = await world.procurement.getMaterialNeed(
        activeAlloc.materialNeedId as MaterialNeedId,
      );
      if (!need || need.projectId !== projectId) return null;
      return {
        po_line_id: data.line.id,
        package_id: data.line.packageId,
        material_need_id: need.id,
        contractual_arrival: data.line.contractualArrivalDate,
        current_forecast_arrival:
          data.line.currentForecastArrivalDate ?? data.line.contractualArrivalDate,
        required_usable_date: need.requiredUsableDate,
        readiness_buffer_days: need.readinessBufferDays,
      };
    },
    async getActiveNeedIdsForPOLine(poLineId) {
      const data = await assertPoLineBelongsToProject(world, poLineId, projectId);
      return data.allocations
        .filter((a) => a.status === "ACTIVE")
        .map((a) => a.materialNeedId);
    },
    async getMaterialNeedContext(materialNeedId) {
      const need = await world.procurement.getMaterialNeed(materialNeedId as MaterialNeedId);
      if (!need || need.projectId !== projectId) return null;
      return {
        material_need_id: need.id,
        package_id: need.packageId,
        activity_id: need.activityId as ActivityId,
        required_qty: Number(need.requiredQuantity),
        required_usable_date: need.requiredUsableDate,
        readiness_buffer_days: need.readinessBufferDays,
      };
    },
    async getSchedule(schedProjectId) {
      const rev = await world.schedule.getScheduleRevision(
        schedProjectId as ProjectId,
        "CURRENT",
      );
      if (!rev) return null;
      const [current] = await db.select().from(subjectRevisions)
        .where(eq(subjectRevisions.subjectId, event.subject_id)).for("update");
      if (current?.scheduleRev !== rev.id) {
        await world.incidents.bumpRevisionAndInvalidateApprovals({
          subjectId: event.subject_id as POLineId,
          subjectType: "POLine",
          pins: {
            requirement_rev: current?.requirementRev ?? undefined,
            config_rev: current?.configRev ?? undefined,
            offer_rev: current?.offerRev ?? undefined,
            plan_rev: current?.planRev ?? undefined,
            schedule_rev: rev.id,
          },
          reason: "Vendor forecast assessed against a new schedule revision",
        });
      }
      const [acts, deps] = await Promise.all([
        world.schedule.listActivities(rev.id as ScheduleRevisionId),
        world.schedule.listDependencies(rev.id as ScheduleRevisionId),
      ]);
      return {
        startDate: rev.startDate,
        calendar: rev.calendar as any,
        activities: acts.map((a) => ({
          id: a.activityId as ActivityId,
          durationWorkdays: a.durationWorkdays,
        })),
        dependencies: deps.map((d) => ({
          predecessorId: d.predecessorId as ActivityId,
          successorId: d.successorId as ActivityId,
          lagWorkdays: d.lagWorkdays,
        })),
        constraints: (rev.constraints ?? []) as any,
      };
    },
    async getActiveIncidentForNeed(materialNeedId) {
      const [row] = await db
        .select({ id: incidents.id, status: incidents.status, version: incidents.version })
        .from(incidents)
        .where(
          and(
            eq(incidents.materialNeedId, materialNeedId),
            eq(incidents.projectId, projectId),
            ne(incidents.status, "CLOSED"),
          ),
        )
        .limit(1);
      return row ? { id: row.id as IncidentId, status: row.status, version: row.version } : null;
    },
  };

  const worldStateWriter: WorldStateWriter = {
    async updatePOLineForecast(poLineId, newForecastArrival, timestamp) {
      await assertPoLineBelongsToProject(world, poLineId, projectId);
      await db
        .update(poLines)
        .set({
          currentForecastArrivalDate: newForecastArrival,
          updatedAt: timestamp,
        })
        .where(eq(poLines.id, poLineId));
    },
    async recordVendorCommitment(poLineId, commitmentDate) {
      await assertPoLineBelongsToProject(world, poLineId, projectId);
      await world.procurement.recordVendorCommitment({
        poLineId: poLineId as POLineId,
        commitmentKind: "FORECAST",
        promisedArrivalDate: commitmentDate,
        observedAt: event.occurred_at,
        source: event.source,
        sourceEventId: event.source_event_id,
        sourceVersion: event.source_version,
        evidenceRef: event.evidence_ref,
        taintStatus: event.tainted_fields.length > 0 ? "untrusted" : "verified",
      });
    },
  };

  const incidentWriter: IncidentWriter = {
    async createIncident(trigger) {
      await world.incidents.createIncident({
        id: trigger.incident_id,
        projectId,
        packageId: trigger.package_id as PackageId,
        materialNeedId: trigger.material_need_id as MaterialNeedId,
        poLineId: trigger.po_line_id as POLineId | null,
        triggerEventId: trigger.trigger_event_id,
        severity: trigger.severity,
        status: "DETECTED",
        owner: trigger.owner,
        nextAction: trigger.next_action,
        nextReviewAt: trigger.severity === "CRITICAL" ? clock.now() : trigger.next_review_at,
        requiredQty: trigger.required_qty,
        causeHypotheses: [trigger.cause_hypothesis],
        actor: "system:event-propagation",
      });
    },
    async updateIncidentSeverity(incidentId, severity, _impact, version) {
      const updated = await db
        .update(incidents)
        .set({
          severity,
          version: version + 1,
          updatedAt: clock.now(),
        })
        .where(
          and(
            eq(incidents.id, incidentId),
            eq(incidents.projectId, projectId),
            eq(incidents.version, version),
          ),
        )
        .returning({ id: incidents.id });
      return updated.length > 0;
    },
    async reopenIncident(incidentId, reason, severity, now) {
      const current = await world.incidents.getIncident(incidentId);
      if (!current?.owner || current.projectId !== projectId) throw new ProjectScopeError("Incident cannot be reopened");
      const result = await world.incidents.transitionIncident(
        incidentId,
        {
          to: "INVESTIGATING",
          actor: "system:event-propagation",
          owner: current.owner,
          reason,
          next_action: `Re-assess ${severity} delay after vendor commitment revision`,
          next_review_at: now,
        },
        now,
      );
      if (!result.success) throw new Error(result.error ?? "Incident reopening failed");
      // Reopening starts a new assessment generation. Specialist results are evidence only for the
      // subject revisions they were dispatched against, so advance plan_rev after the successful
      // CAS transition. Include all existing pins: omitted revisions here would erase them.
      if (current.poLineId) {
        const [pins] = await db
          .select()
          .from(subjectRevisions)
          .where(eq(subjectRevisions.subjectId, current.poLineId))
          .for("update");
        await world.incidents.bumpRevisionAndInvalidateApprovals({
          subjectId: current.poLineId as POLineId,
          subjectType: "POLine",
          pins: {
            requirement_rev: pins?.requirementRev ?? undefined,
            config_rev: pins?.configRev ?? undefined,
            offer_rev: pins?.offerRev ?? undefined,
            plan_rev: `reopen:${incidentId}:v${result.new_version}`,
            schedule_rev: pins?.scheduleRev ?? undefined,
          },
          reason: `Incident reopened: ${reason}`,
          now,
        });
      }
      await db.update(incidents).set({ severity }).where(eq(incidents.id, incidentId));
    },
  };

  const lifecycle: IncidentEventLifecycle = {
    async applyApprovalGrant(input) {
      return world.incidents.applyApprovalGrantEvent({
        approvalId: input.approval_id,
        incidentId: input.incident_id,
        projectId: input.project_id,
        eventId: input.event_id,
        now: input.now,
        owner: input.owner,
        nextAction: input.next_action,
        nextReviewAt: input.next_review_at,
      });
    },
    async recordShipmentReceived(input) {
      const line = await assertPoLineBelongsToProject(world, input.po_line_id, projectId);
      const incident = await world.incidents.getIncident(input.incident_id);
      if (!incident) throw new Error(`Incident ${input.incident_id} not found`);
      if (incident.projectId !== projectId || incident.poLineId !== input.po_line_id) {
        throw new Error(`Incident ${input.incident_id} does not match project ${projectId} and PO line ${input.po_line_id}`);
      }
      if (!line.allocations.some((allocation) => allocation.status === "ACTIVE" && allocation.materialNeedId === incident.materialNeedId)) {
        throw new Error(`PO line ${input.po_line_id} is not actively allocated to incident ${input.incident_id}`);
      }
      if (input.received_qty > input.shipped_qty) {
        throw new Error(`Received quantity ${input.received_qty} exceeds shipped quantity ${input.shipped_qty}`);
      }

      await world.procurement.recordReceipt({
        id: input.receipt_id,
        poLineId: input.po_line_id,
        shippedQty: input.shipped_qty,
        receivedQty: input.received_qty,
        receivedAt: input.received_at,
        evidenceRef: input.evidence_ref,
      });

      if (incident.status !== "VERIFYING") {
        const transitioned = await world.incidents.transitionIncident(
          input.incident_id,
          {
            to: "VERIFYING",
            actor: "system:event-propagation",
            reason: `Receipt ${input.receipt_id} recorded`,
            owner: incident.owner ?? input.owner,
            next_action: input.next_action,
            next_review_at: input.next_review_at,
            metadata: {
              receipt_id: input.receipt_id,
              po_line_id: input.po_line_id,
              shipped_qty: input.shipped_qty,
              received_qty: input.received_qty,
              accepted_qty: Number(incident.acceptedQty),
              event_id: input.event_id,
            },
          },
          input.received_at,
        );
        if (!transitioned.success) {
          // Another receipt may have moved this incident into VERIFYING after the read above.
          const current = await world.incidents.getIncident(input.incident_id);
          if (current?.status !== "VERIFYING") {
            throw new Error(transitioned.error ?? `Could not move incident ${input.incident_id} to VERIFYING`);
          }
        }
      }
    },
  };

  return {
    clock,
    worldState,
    worldStateWriter,
    incidents: incidentWriter,
    lifecycle,
  };
}

eventsRoute.post("/ingest", async (c) => {
  try {
    const body = await c.req.json();
    const isInternal = isAuthenticatedInternalConnector(c);

    // Never trust a client-supplied source unless the caller authenticated as an internal connector
    const normResult = EventNormalizer.normalize(body, {
      trustedSources: isInternal ? TRUSTED_SOURCES : [],
    });

    if (!normResult.success) {
      return c.json(
        {
          error: "Invalid event envelope",
          details: normResult.error,
        },
        400,
      );
    }

    const event = normResult.event!;

    if (!isInternal && TRUSTED_SOURCES.includes(event.source)) {
      return c.json(
        {
          error: "Unauthorized event source",
          details: `Source "${event.source}" requires an authenticated internal connector`,
        },
        403,
      );
    }

    // Validate required payload fields including type checking
    const payloadError = EventNormalizer.validatePayload(event);
    if (payloadError) {
      return c.json(
        {
          error: "Invalid event payload",
          details: payloadError,
        },
        400,
      );
    }

    // Check if event type is in public allow-list for external callers
    if (!isInternal && !PUBLIC_EVENT_TYPES.includes(event.type)) {
      return c.json(
        {
          error: "Unauthorized event type",
          details: `Event type "${event.type}" is not allowed from external source "${event.source}"`,
        },
        403,
      );
    }

    // Commit event storage and all propagation side effects in one atomic transaction
    const db = getDb();
    const clock = new RealClock();

    const result = await db.transaction(async (tx) => {
      const txDb = tx as unknown as DB;
      const eventStore = new PostgresEventStore(txDb, () => clock.now());
      const propagation = buildPropagationDeps(
        txDb,
        clock,
        event.project_id as ProjectId,
        event,
      );

      const runtime = new IncidentRuntime(clock, eventStore, null, propagation);
      const res = await runtime.ingestEvent(event);
      if (!res.success && !res.duplicate && !res.out_of_order) {
        throw new IngestRollbackError(res);
      }
      return res;
    });

    if (!result.success) {
      return c.json(
        {
          error: "Event processing failed",
          details: result.error,
          duplicate: result.duplicate,
          out_of_order: result.out_of_order,
        },
        result.duplicate || result.out_of_order ? 200 : 500,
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
      202,
    );
  } catch (err) {
    if (err instanceof ProjectScopeError) {
      return c.json(
        {
          error: "Forbidden",
          details: err.message,
        },
        403,
      );
    }
    if (err instanceof IngestRollbackError) {
      return c.json(
        {
          error: "Event processing failed",
          details: err.result.error,
        },
        500,
      );
    }
    console.error("Event ingestion error:", err);
    return c.json(
      {
        error: "Internal server error",
        details: err instanceof Error ? err.message : String(err),
      },
      500,
    );
  }
});
