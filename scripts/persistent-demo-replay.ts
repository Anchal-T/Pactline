import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  actionReceipts, connect, domainEvents, migrate, PostgresEventStore, PostgresGatewayStore,
  seed, toNetwork, WorldStore,
} from "../packages/db/src/index.js";
import {
  asId, type AcceptanceId, type ActivityId, type IncidentId, type IncidentSeverity, type InspectionId,
  type MaterialNeedId, type NormalizedEvent, type PackageId, type POLineId, type ProjectId, type ReceiptId,
  type TransitionRequest,
} from "../packages/domain/src/index.js";
import { ExecutionGateway, SandboxExternalAdapter } from "../packages/execution-gateway/src/index.js";
import { analyzeDelay, type ScheduleNetwork, WEEKDAYS, WorkCalendar } from "../packages/schedule-engine/src/index.js";

type RecoverySeed = {
  project_id: string;
  incident_id: string;
  po_line_id: string;
  required_qty: number;
  authorization_ref: string;
  confirmed_execution_ref: string;
};

const OPERATOR = "sandbox-demo-operator";
const MANAGER = "sandbox-procurement-manager";
const RECIPIENT = "demo-pump-supplier@example.invalid";
const DAY = 86_400_000;

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function field(event: NormalizedEvent, key: string): string {
  const value = event.payload[key];
  check(typeof value === "string" && value.length > 0, `${event.type} requires ${key}`);
  return value;
}

function quantity(event: NormalizedEvent, key: string): number {
  const value = event.payload[key];
  check(typeof value === "number" && Number.isSafeInteger(value) && value >= 0, `${event.type} requires a valid ${key}`);
  return value;
}

export async function openPersistentDemo(url: string, root: string, clock: () => Date) {
  const schema = `pl_demo_${randomUUID().replaceAll("-", "")}`;
  const admin = await connect({ url, max: 1 });
  let replay: Awaited<ReturnType<typeof connect>> | undefined;
  async function close() {
    try {
      await replay?.close();
    } finally {
      try {
        await admin.pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      } finally {
        await admin.close();
      }
    }
  }

  try {
    await migrate(admin.pool, schema);
    replay = await connect({ url, searchPath: schema, max: 2 });
    const summary = await seed(replay.db, root);
    const schedule = toNetwork(JSON.parse(readFileSync(join(root, "data/fixtures/project-schedule.json"), "utf8")));
    const network: ScheduleNetwork = {
      ...schedule,
      calendar: {
        ...schedule.calendar,
        workingWeekdays: schedule.calendar.workingWeekdays.map((day) => {
          const weekday = WEEKDAYS.find((entry) => entry === day);
          check(weekday, `Invalid demo calendar weekday ${day}`);
          return weekday;
        }),
      },
      activities: schedule.activities.map((activity) => ({ ...activity, id: asId<ActivityId>(activity.id) })),
      dependencies: schedule.dependencies.map((dependency) => ({
        ...dependency, predecessorId: asId<ActivityId>(dependency.predecessorId),
        successorId: asId<ActivityId>(dependency.successorId),
      })),
      constraints: schedule.constraints.map((constraint) => {
        check(constraint.type === "START_NO_EARLIER_THAN", "Invalid demo schedule constraint");
        return { ...constraint, type: constraint.type, activityId: asId<ActivityId>(constraint.activityId) };
      }),
    };
    return new PersistentDemoReplay(replay.db, summary.project, network, clock, close);
  } catch (error) {
    await close();
    throw error;
  }
}

class PersistentDemoReplay {
  readonly events: PostgresEventStore;
  private readonly world: WorldStore;
  private readonly adapter = new SandboxExternalAdapter();
  private readonly gateway: ExecutionGateway;
  private incidentId?: IncidentId;
  private impact?: IncidentSeverity;

  constructor(
    private readonly db: WorldStore["db"],
    private readonly projectId: string,
    private readonly network: ScheduleNetwork,
    private readonly clock: () => Date,
    readonly close: () => Promise<void>,
  ) {
    this.events = new PostgresEventStore(db, clock);
    this.world = new WorldStore(db, clock);
    this.gateway = new ExecutionGateway({
      store: new PostgresGatewayStore(db), adapter: this.adapter, clock,
      policy: { allowedRecipients: [RECIPIENT] },
    });
  }

  validate(event: NormalizedEvent) {
    check(event.project_id === this.projectId && event.source.startsWith("sandbox-") &&
      event.evidence_ref?.startsWith("sandbox://"), "Persistent replay accepts only evidence-backed sandbox fixtures in the seeded project");
  }

  async startRecovery(seed: RecoverySeed) {
    check(seed.project_id === this.projectId, "Recovery seed is for a different project");
    const { line, need } = await this.context(asId<POLineId>(seed.po_line_id));
    check(Number(need.requiredQuantity) === seed.required_qty, "Recovery seed quantity differs from the material need");
    this.incidentId = asId<IncidentId>(seed.incident_id);
    await this.world.incidents.createIncident({
      id: this.incidentId, projectId: asId<ProjectId>(this.projectId), packageId: asId<PackageId>(need.packageId),
      materialNeedId: asId<MaterialNeedId>(need.id), poLineId: asId<POLineId>(line.id), severity: "CRITICAL", status: "MITIGATED",
      owner: OPERATOR, nextAction: "Monitor the preverified sandbox recovery",
      nextReviewAt: this.clock(), requiredQty: seed.required_qty,
      actor: "sandbox-verified-recovery-seed",
    });
    console.log(`  Sandbox starting assumptions: ${seed.authorization_ref}, ${seed.confirmed_execution_ref}`);
  }

  async apply(event: NormalizedEvent) {
    switch (event.type) {
      case "VendorCommitmentChanged":
        await this.forecast(event);
        break;
      case "FollowUpDue":
        await this.followUp(event);
        break;
      case "ShipmentReceived":
        await this.receive(event);
        break;
      case "InspectionCompleted":
        await this.inspect(event);
        break;
    }
  }

  async verify(path: string, expectedIds: string[]) {
    const events = await this.db.select({ eventId: domainEvents.eventId }).from(domainEvents);
    check(events.map(({ eventId }) => eventId).sort().join(",") === [...expectedIds].sort().join(","),
      "Persisted events differ from the successfully ingested fixture events");
    const incidents = await this.world.incidents.listIncidentSummaries(asId<ProjectId>(this.projectId));
    const [incident] = incidents;
    const actions = await this.db.select().from(actionReceipts);
    const expectedStatus: Record<string, string> = {
      recovery: "BLOCKED", acceptance: "CLOSED", reopen: "INVESTIGATING", "out-of-order": "INVESTIGATING",
    };
    check(incident?.status === expectedStatus[path] && incidents.length === (expectedStatus[path] ? 1 : 0),
      `${path}: unexpected persisted incident status ${incident?.status ?? "none"}`);
    const expectedQty = path === "acceptance" ? Number(incident?.requiredQty) : 0;
    check(Number(incident?.acceptedQty ?? 0) === expectedQty, `${path}: unexpected accepted quantity`);
    const expectedWrites = path === "recovery" ? 1 : 0;
    check(actions.length === expectedWrites && actions.every((row) => row.status === "CONFIRMED" &&
      row.actionType === "send_vendor_email") && this.adapter.getOperationCount() === expectedWrites,
      `${path}: unexpected persistent or external action`);
    if (path === "float-absorbed") check(this.impact === "FLOAT_ABSORBED", "Anchor delay must stay within float");
    if (path === "out-of-order") {
      const history = await this.world.procurement.listVendorCommitments(asId<POLineId>("pol-pump-001"));
      const forecasts = history.filter((row) => row.commitmentKind === "FORECAST");
      check(forecasts.length === 1 && forecasts[0]?.sourceVersion === 2, "Stale forecast changed commitment history");
    }
    console.log(`  Persisted: ${events.length} event(s), incident=${incident?.status ?? "none"}, accepted=${expectedQty}, sandbox writes=${actions.length}`);
  }

  private async context(lineId: POLineId) {
    const context = await this.world.procurement.getPoLineWithAllocations(lineId);
    const active = context?.allocations.filter((row) => row.status === "ACTIVE") ?? [];
    check(context && active.length === 1 && active[0], "Demo PO line must have one active allocation");
    const need = await this.world.procurement.getMaterialNeed(asId<MaterialNeedId>(active[0].materialNeedId));
    check(need?.projectId === this.projectId && need.packageId === context.line.packageId, "Invalid demo material need");
    return { line: context.line, need };
  }

  private async forecast(event: NormalizedEvent) {
    const { line, need } = await this.context(asId<POLineId>(event.subject_id));
    const arrival = field(event, "revised_arrival_date");
    const activityId = asId<ActivityId>(need.activityId);
    const activity = this.network.activities.find((entry) => entry.id === activityId);
    check(activity, "Demo material need has no schedule activity");
    const calendar = new WorkCalendar(this.network.calendar, this.network.startDate);
    const usableIndex = calendar.indexOnOrAfter(arrival) + need.readinessBufferDays;
    const impact = analyzeDelay(this.network, {
      activityId, forecastFinishDate: calendar.dateOf(usableIndex + Math.max(activity.durationWorkdays - 1, 0)),
    });
    this.impact = impact.impact;
    await this.world.procurement.recordVendorCommitment({
      poLineId: asId<POLineId>(line.id), commitmentKind: "FORECAST", promisedArrivalDate: arrival,
      observedAt: event.occurred_at, source: event.source, sourceEventId: event.source_event_id,
      sourceVersion: event.source_version, evidenceRef: event.evidence_ref, taintStatus: "untrusted",
    });
    console.log(`  Claimed arrival ${arrival} → usable ${calendar.dateOf(usableIndex)} → ${impact.impact}`);
    if (impact.impact !== "CRITICAL" && impact.impact !== "WARNING") return;
    const reason = "Verify supplier forecast and re-evaluate schedule impact";
    if (!this.incidentId) {
      check(event.correlation_id, "Critical forecast requires an incident correlation ID");
      this.incidentId = asId<IncidentId>(event.correlation_id);
      await this.world.incidents.createIncident({
        id: this.incidentId, projectId: asId<ProjectId>(this.projectId), materialNeedId: asId<MaterialNeedId>(need.id),
        poLineId: asId<POLineId>(line.id), packageId: asId<PackageId>(need.packageId), triggerEventId: event.event_id,
        severity: impact.impact, owner: OPERATOR, nextAction: reason,
        nextReviewAt: new Date(this.clock().getTime() + 2 * DAY), requiredQty: Number(need.requiredQuantity),
      });
    }
    await this.transition(event, "INVESTIGATING", reason);
  }

  private async followUp(event: NormalizedEvent) {
    const incidentId = this.incidentId;
    check(incidentId && event.source === "sandbox-review-timer" && event.subject_id === incidentId, "Unexpected sandbox review timer");
    const incident = await this.world.incidents.getIncident(incidentId);
    check(incident?.status === "INVESTIGATING" && incident.nextReviewAt && incident.nextReviewAt <= this.clock() &&
      incident.poLineId === event.payload.po_line_id, "Sandbox review is not due for this incident and PO line");
    const count = quantity(event, "follow_up_attempts");
    check(quantity(event, "max_follow_up_attempts") === 1 && event.payload.awaiting_supplier_reply === true &&
      count === this.adapter.getOperationCount(), "Unexpected follow-up state");
    if (count === 1) {
      await this.transition(event, "BLOCKED", "Supplier silence escalated. Selected motor and site evidence are pending.", MANAGER);
      return;
    }
    const reviewAt = new Date(field(event, "next_review_at"));
    check(reviewAt > this.clock(), "Sandbox follow-up requires a future review time");
    const result = await this.gateway.enqueue({
      action_id: event.event_id, action_type: "send_vendor_email", incident_id: incidentId,
      actor: OPERATOR, reason: "One sandbox supplier follow-up", recipient: RECIPIENT,
      template_id: "sandbox-confirm-forecast", arguments: {},
    });
    check(result.authorized, result.error ?? "Sandbox follow-up was refused");
    await this.gateway.tickOutbox();
    check(this.adapter.getOperationCount() === 1, "Sandbox follow-up did not reach the sandbox adapter");
    await this.world.incidents.scheduleReview(incidentId, reviewAt, OPERATOR, "Check for a reply after the sandbox follow-up");
  }

  private async receive(event: NormalizedEvent) {
    check(event.source === "sandbox-goods-receipt" && event.correlation_id === this.incidentId, "Unexpected sandbox receipt");
    const shippedQty = quantity(event, "shipped_qty");
    const receivedQty = quantity(event, "received_qty");
    check(receivedQty > 0 && receivedQty <= shippedQty && quantity(event, "accepted_qty") === 0, "Invalid sandbox receipt quantities");
    await this.world.procurement.recordReceipt({
      id: asId<ReceiptId>(field(event, "receipt_id")), poLineId: asId<POLineId>(event.subject_id),
      shippedQty, receivedQty, receivedAt: event.occurred_at, evidenceRef: event.evidence_ref,
    });
    await this.transition(event, "VERIFYING", "Receipt logged. Await verified inspection and acceptance.");
    const closed = await this.world.incidents.transitionIncident(this.incidentId!, {
      to: "CLOSED", actor: OPERATOR, reason: "Check that receipt alone cannot close the incident",
    });
    check(!closed.success && closed.error?.includes("accepted_qty"), "Receipt alone must be rejected as a basis for closure");
  }

  private async inspect(event: NormalizedEvent) {
    check(event.source === "sandbox-human-inspection" && event.payload.actor_role === "RECEIVING_INSPECTOR" &&
      event.correlation_id === this.incidentId, "Unexpected sandbox inspection authority");
    const receiptId = asId<ReceiptId>(field(event, "receipt_id"));
    const inspectionId = asId<InspectionId>(field(event, "inspection_id"));
    const poLineId = asId<POLineId>(event.subject_id);
    const actor = field(event, "actor_id");
    const acceptedQty = quantity(event, "accepted_qty");
    const receipt = await this.world.procurement.getReceipt(receiptId);
    const incident = await this.world.incidents.getIncident(this.incidentId!);
    check(receipt?.poLineId === poLineId && acceptedQty <= Number(receipt.receivedQty) &&
      incident?.status === "VERIFYING" && incident.poLineId === poLineId && event.evidence_ref,
      "Inspection must verify the current incident and its matching receipt");
    await this.world.procurement.recordInspection({
      id: inspectionId, receiptId, poLineId, inspector: actor, inspectedAt: event.occurred_at,
      result: acceptedQty === Number(receipt.receivedQty) ? "PASS" : "HOLD", evidenceRef: event.evidence_ref,
    });
    if (acceptedQty === 0) return;
    await this.world.incidents.recordAcceptanceForIncident(this.incidentId!, {
      acceptanceId: asId<AcceptanceId>(event.event_id), inspectionId, poLineId,
      materialNeedId: asId<MaterialNeedId>(incident.materialNeedId), acceptedQty, disposition: "ACCEPTED",
      authorizedBy: actor, acceptedAt: event.occurred_at, evidenceRef: event.evidence_ref,
    });
    if (Number(incident.acceptedQty) + acceptedQty >= Number(incident.requiredQty)) {
      await this.transition(event, "CLOSED", "Verified sandbox acceptance covers the material need", actor);
    }
  }

  private async transition(event: NormalizedEvent, to: TransitionRequest["to"], reason: string, actor = OPERATOR) {
    check(this.incidentId, "Lifecycle change requires a sandbox incident");
    const result = await this.world.incidents.transitionIncident(this.incidentId, {
      to, actor, reason, owner: to === "CLOSED" ? undefined : actor,
      next_action: to === "CLOSED" ? undefined : reason, blocker: to === "BLOCKED" ? reason : undefined,
      next_review_at: to === "CLOSED" ? undefined : new Date(this.clock().getTime() + 2 * DAY),
      metadata: { source_event_id: event.event_id, evidence_ref: event.evidence_ref },
    });
    check(result.success, result.error ?? `Cannot transition the sandbox incident to ${to}`);
  }
}
