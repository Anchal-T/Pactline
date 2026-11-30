import { describe, expect, it } from "vitest";
import type { IncidentId } from "@pactline/domain";
import { MemoryPlanStore, OperatorDecider, type OperatorWorldSnapshot } from "@pactline/agent-workers";
import { ExecutionGateway, MemoryGatewayStore, SandboxExternalAdapter } from "@pactline/execution-gateway";
import {
  IncidentRuntime,
  MemoryAuditLog,
  MemoryEventStore,
  MemoryIncidentQueue,
  MemoryReceiptReader,
  MemoryTaskQueue,
  VirtualClock,
  type Decider,
  type IncidentRecord,
} from "@pactline/incident-runtime";

const INC = "INC-OP-001" as IncidentId;

describe("3D OperatorDecider + IncidentRuntime E2E", () => {
  it("drives an incident from DETECTED -> INVESTIGATING -> PLANNING -> AWAITING_APPROVAL with plan-as-data and pinned approval", async () => {
    const clock = new VirtualClock("2026-12-14T09:00:00Z");
    const planStore = new MemoryPlanStore();
    const operator = new OperatorDecider({ clock, planStore });
    const incidents = new MemoryIncidentQueue();
    const gatewayStore = new MemoryGatewayStore(() => clock.now());
    const gateway = new ExecutionGateway({
      store: gatewayStore,
      adapter: new SandboxExternalAdapter(),
      clock: () => clock.now(),
    });

    const initial: IncidentRecord = {
      id: INC,
      status: "DETECTED",
      owner: "operator-decider",
      next_action: "Triage vendor delay",
      blocker: null,
      next_review_at: clock.now(),
      accepted_qty: 0,
      required_qty: 2,
      has_valid_waiver: false,
      has_schedule_disposition: false,
      has_valid_approval: false,
      approval_expired: false,
      follow_ups: 0,
      failures: 0,
    };
    incidents.put(initial);

    let hasSpecialistResults = false;
    let lastApprovalPinOfferRev: string | undefined;

    const decider: Decider = async (incident, now) => {
      const snapshot: OperatorWorldSnapshot = {
        incident: {
          ...incident,
          version: 1,
          severity: "CRITICAL",
          project_id: "proj-chwp",
          package_id: "pkg-chwp",
          po_line_id: "pol-pump-001",
        },
        subject_id: "pol-pump-001",
        pins: {
          requirement_rev: "reqset-pump-r2",
          config_rev: "cfg-bg-e1510-r1",
          offer_rev: "offer-bg-e1510-r1",
          plan_rev: "plan-inc-op-001-r1",
          schedule_rev: "sched-rev-001",
        },
        active_plan: await planStore.getActivePlan(incident.id),
        specialist_results: hasSpecialistResults
          ? [
              {
                specialist: "S1_DELIVERY_RISK",
                task_id: "t-1",
                pin_matches: true,
                result: {
                  specialist: "s1_delivery_risk",
                  version: "1.0.0",
                  run_id: "run_01J00000000000000000000001",
                  case_id: incident.id,
                  idempotency_key: "sha256:" + "a".repeat(64),
                  status: "OK",
                  result: { p_on_time: 0.18 },
                  findings: [],
                  confidence: {
                    score: 0.95,
                    method: "deterministic",
                    tier: "CERTAIN",
                    evidence_coverage: 1,
                    reason: "CPM + Monte Carlo",
                  },
                  evidence: [],
                  handoff: null,
                  next_suggested: [],
                  assumptions: [],
                  input_versions: {},
                  generated_at: now.toISOString(),
                  model_usage: [],
                  assertions: [],
                },
              },
            ]
          : [],
        recent_events: [],
        unresolved_receipts: [],
        refused_actions: [],
        now: now.toISOString(),
      };

      const { turn } = await operator.decide(snapshot);
      if (turn.approval_request) {
        lastApprovalPinOfferRev = turn.approval_request.pins.offer_rev;
      }
      if (turn.transition) {
        return { kind: "TRANSITION", request: turn.transition };
      }
      return {
        kind: "HOLD",
        next_review_at: new Date(now.getTime() + turn.decision.next_review_hours * 3_600_000),
        next_action: turn.decision.next_action,
      };
    };

    const runtime = new IncidentRuntime(clock, new MemoryEventStore(), {
      workerId: "op-worker-1",
      incidents,
      tasks: new MemoryTaskQueue(),
      outbox: gateway,
      receipts: new MemoryReceiptReader(gatewayStore),
      audit: new MemoryAuditLog(),
      decide: decider,
      runTask: async () => {
        throw new Error("unused");
      },
    });

    // Tick 1: DETECTED -> INVESTIGATING + creates plan r1
    await runtime.tickIncidents();
    expect(incidents.get(INC)?.status).toBe("INVESTIGATING");
    expect((await planStore.getActivePlan(INC))?.steps).toHaveLength(3);

    // Advance clock + simulate specialist results arriving
    hasSpecialistResults = true;
    clock.advance(2 * 3_600_000);
    await runtime.tickIncidents();
    expect(incidents.get(INC)?.status).toBe("PLANNING");

    // Advance clock -> PLANNING -> AWAITING_APPROVAL with pinned approval request
    clock.advance(2 * 3_600_000);
    await runtime.tickIncidents();
    expect(incidents.get(INC)?.status).toBe("AWAITING_APPROVAL");
    expect(lastApprovalPinOfferRev).toBe("offer-bg-e1510-r1");
  });
});
