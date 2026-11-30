import { describe, expect, it } from "vitest";
import type { SpecialistResult } from "@pactline/domain";
import { ExecutionGateway, MemoryGatewayStore, SandboxExternalAdapter } from "@pactline/execution-gateway";
import {
  buildApprovalRequest,
  detectDisagreements,
  dispatchParallelSpecialists,
  evaluateFollowUpTimer,
  executePlannedJob,
  MemoryPlanStore,
  OperatorDecider,
  replanWithDiff,
  resumeOperatorFromState,
  verifyDisagreementWithCitations,
  type OperatorWorldSnapshot,
  type PlanStep,
  type RegisteredJobTool,
} from "./index.js";

const NOW = new Date("2026-12-01T10:00:00Z");
const clock = { now: () => NOW };

function makeSnapshot(overrides: Partial<OperatorWorldSnapshot> = {}): OperatorWorldSnapshot {
  return {
    incident: {
      id: "inc-001",
      status: "DETECTED",
      version: 1,
      owner: "operator-decider",
      next_action: "Investigate vendor delay",
      blocker: null,
      next_review_at: NOW,
      accepted_qty: 0,
      required_qty: 2,
      has_valid_waiver: false,
      has_schedule_disposition: false,
      has_valid_approval: false,
      approval_expired: false,
      severity: "CRITICAL",
      project_id: "proj-001",
      package_id: "pkg-pump-001",
      po_line_id: "pol-pump-001",
      follow_ups: 0,
      failures: 0,
    },
    subject_id: "pol-pump-001",
    pins: {
      requirement_rev: "reqset-pump-r2",
      config_rev: "cfg-bg-e1510-r1",
      offer_rev: "offer-bg-e1510-r1",
      plan_rev: "plan-inc-001-r1",
      schedule_rev: "sched-rev-001",
    },
    active_plan: null,
    specialist_results: [],
    recent_events: [
      {
        event_id: "evt-001",
        type: "VendorCommitmentChanged",
        occurred_at: NOW.toISOString(),
        summary: "Delivery slipped to 2027-01-07",
        tainted_fields: ["payload.revised_arrival_date"],
      },
    ],
    unresolved_receipts: [],
    refused_actions: [],
    now: NOW.toISOString(),
    ...overrides,
  };
}

function makeSpecialistResult(
  specialist: string,
  refId: string,
  claimKey: string,
  value: unknown,
): SpecialistResult {
  return {
    specialist: specialist.toLowerCase(),
    version: "1.0.0",
    run_id: "run_01J00000000000000000000001",
    case_id: "inc-001",
    idempotency_key: "sha256:" + "b".repeat(64),
    status: "OK",
    result: { claimKey, value },
    evidence: [
      {
        ref_id: refId,
        kind: "datasheet",
        uri: `pactline://doc/${refId}`,
        title: `${specialist} source`,
        retrieved_at: NOW.toISOString(),
        content_hash: "sha256:" + "a".repeat(64),
        locator: { page: 1 },
        excerpt: `Observed ${claimKey}=${String(value)}`,
        trust_tier: "primary",
      },
    ],
    confidence: {
      score: 0.92,
      method: "deterministic",
      tier: "CERTAIN",
      evidence_coverage: 1,
      reason: "Primary datasheet",
    },
    findings: [],
    handoff: null,
    next_suggested: [],
    assumptions: [],
    input_versions: {},
    generated_at: NOW.toISOString(),
    assertions: [
      {
        claim_key: claimKey,
        value,
        refs: [refId],
        confidence: {
          score: 0.92,
          method: "deterministic",
          tier: "CERTAIN",
          evidence_coverage: 1,
          reason: "Primary datasheet",
        },
      },
    ],
    model_usage: [],
  };
}

describe("3D Procurement Operator", () => {
  it("decides next step from world snapshot, persists plan-as-data, and transitions DETECTED -> INVESTIGATING", async () => {
    const planStore = new MemoryPlanStore();
    const decider = new OperatorDecider({ clock, planStore });
    const { turn } = await decider.decide(makeSnapshot());

    expect(turn.decision.action_kind).toBe("TRANSITION");
    expect(turn.transition?.to).toBe("INVESTIGATING");
    expect(turn.decision.parallel_specialists).toEqual([
      "S1_DELIVERY_RISK",
      "S2_INVESTIGATION",
      "S4_PRODUCT_DISCOVERY",
    ]);
    expect(turn.plan?.revision).toBe(1);
    expect(turn.plan?.steps).toHaveLength(3);
    expect(await planStore.getActivePlan("inc-001")).toEqual(turn.plan);
  });

  it("replans on new evidence with a visible PlanDiff (added, removed, modified)", async () => {
    const store = new MemoryPlanStore();
    const initialSteps: PlanStep[] = [
      {
        step_id: "s1",
        seq: 1,
        kind: "SPECIALIST_CALL",
        title: "Run S1",
        specialist: "S1_DELIVERY_RISK",
        depends_on: [],
        status: "COMPLETED",
        rationale: "Check float",
        evidence_refs: [],
      },
      {
        step_id: "s4",
        seq: 2,
        kind: "SPECIALIST_CALL",
        title: "Run S4",
        specialist: "S4_PRODUCT_DISCOVERY",
        depends_on: [],
        status: "PENDING",
        rationale: "Find equivalents",
        evidence_refs: [],
      },
    ];
    const r1 = replanWithDiff({
      currentPlan: null,
      incidentId: "inc-001",
      objective: "Recover pump delivery",
      pins: { schedule_rev: "sched-rev-001" },
      newSteps: initialSteps,
      reason: "Initial plan",
      now: NOW,
    });
    await store.savePlan(r1.plan);
    expect(r1.diff).toBeNull();

    const r2 = replanWithDiff({
      currentPlan: r1.plan,
      incidentId: "inc-001",
      objective: "Recover pump delivery",
      pins: { schedule_rev: "sched-rev-002" },
      newSteps: [
        initialSteps[0]!,
        {
          step_id: "s6",
          seq: 2,
          kind: "SPECIALIST_CALL",
          title: "Run S6 recovery planner",
          specialist: "S6_RECOVERY_PLANNER",
          depends_on: ["s1"],
          status: "IN_PROGRESS",
          rationale: "Evaluate expedite vs substitution",
          evidence_refs: [],
        },
      ],
      reason: "Taco curve failed head check; switch to recovery frontier",
      now: new Date(NOW.getTime() + 60_000),
    });
    await store.savePlan(r2.plan);

    expect(r2.plan.revision).toBe(2);
    expect(r2.diff?.added.map((s) => s.step_id)).toEqual(["s6"]);
    expect(r2.diff?.removed.map((s) => s.step_id)).toEqual(["s4"]);
    expect(r2.diff?.summary).toContain("+1 added");
    expect(r2.diff?.summary).toContain("-1 removed");
    const history = await store.listPlanHistory("inc-001");
    expect(history[0]?.status).toBe("SUPERSEDED");
    expect(history[1]?.status).toBe("ACTIVE");
  });

  it("dispatches specialists S1 || S2 || S4 in parallel and collects results + failures", async () => {
    const result = await dispatchParallelSpecialists(
      [
        { task_id: "t-1", specialist: "S1_DELIVERY_RISK", input: {}, pin: {} },
        { task_id: "t-2", specialist: "S2_INVESTIGATION", input: {}, pin: {} },
        { task_id: "t-4", specialist: "S4_PRODUCT_DISCOVERY", input: {}, pin: {} },
      ],
      async (task) => {
        if (task.specialist === "S2_INVESTIGATION") {
          throw new Error("Upstream timeout");
        }
        return makeSpecialistResult(task.specialist, `ref-${task.task_id}`, "eta", "2027-01-02");
      },
    );

    expect(result.completed.map((c) => c.specialist)).toEqual([
      "S1_DELIVERY_RISK",
      "S4_PRODUCT_DISCOVERY",
    ]);
    expect(result.failed).toEqual([
      { task_id: "t-2", specialist: "S2_INVESTIGATION", error: "Upstream timeout" },
    ]);
  });

  it("generates exact revision-pinned approval requests in PLANNING", async () => {
    const decider = new OperatorDecider({ clock });
    const snapshot = makeSnapshot({
      incident: {
        ...makeSnapshot().incident,
        status: "PLANNING",
      },
    });
    const { turn } = await decider.decide(snapshot);

    expect(turn.transition?.to).toBe("AWAITING_APPROVAL");
    expect(turn.approval_request).not.toBeNull();
    expect(turn.approval_request?.pins).toEqual(snapshot.pins);
    expect(turn.approval_request?.required_role).toBe("ENGINEER_OF_RECORD");

    const manualReq = buildApprovalRequest({
      incidentId: "inc-001",
      recoveryPlanId: "plan-inc-001-r2",
      subjectId: "pol-pump-001",
      scope: "update_po",
      requiredRole: "PROCUREMENT_MANAGER",
      pins: snapshot.pins,
      rationale: "Expedite shipment",
      evidenceRefs: ["ref-1"],
      now: NOW,
      ttlMs: 3_600_000,
    });
    expect(manualReq.expires_at).toBe("2026-12-01T11:00:00.000Z");
  });

  it("evaluates bounded follow-up timers and escalates once max_attempts is reached", () => {
    const dueTimer = {
      kind: "VENDOR_RESPONSE" as const,
      incident_id: "inc-001",
      due_at: "2026-12-01T09:00:00.000Z",
      attempts: 1,
      max_attempts: 2,
      interval_ms: 4 * 3_600_000,
      escalation_owner: "PROCUREMENT_MANAGER",
      target_ref: "vendor@sandbox.example",
    };

    const followUp = evaluateFollowUpTimer(dueTimer, NOW);
    expect(followUp.action).toBe("SEND_FOLLOW_UP");
    expect(followUp.attempt).toBe(2);

    const exhausted = evaluateFollowUpTimer({ ...dueTimer, attempts: 2 }, NOW);
    expect(exhausted.action).toBe("ESCALATE");
    expect(exhausted.escalation_owner).toBe("PROCUREMENT_MANAGER");
  });

  it("resumes from DB state after crash with zero duplicate actions", () => {
    const recovery = resumeOperatorFromState({
      plan: {
        plan_id: "plan-inc-001-r1",
        incident_id: "inc-001",
        revision: 1,
        status: "ACTIVE",
        objective: "Recover",
        pins: {},
        created_at: NOW.toISOString(),
        updated_at: NOW.toISOString(),
        steps: [
          {
            step_id: "step-1",
            seq: 1,
            kind: "FOLLOW_UP",
            title: "Email vendor",
            action_type: "send_vendor_email",
            depends_on: [],
            status: "COMPLETED",
            rationale: "Follow up",
            evidence_refs: [],
          },
          {
            step_id: "step-2",
            seq: 2,
            kind: "EXTERNAL_ACTION",
            title: "Send RFQ",
            action_type: "send_rfq",
            depends_on: [],
            status: "PENDING",
            rationale: "Request alternate quote",
            evidence_refs: [],
          },
        ],
      },
      existingReceipts: [
        {
          receipt_id: "rcpt-1",
          action_id: "act-email-1",
          idempotency_key: "idem-1",
          status: "CONFIRMED",
          action_type: "send_vendor_email",
          action_class: "EXTERNAL_WRITE",
          incident_id: "inc-001",
          subject_id: "pol-pump-001",
          actor: "operator",
          reason: "Follow up",
          arguments: {},
          tainted_arguments: [],
          approval_id: null,
          recipient: "vendor@sandbox.example",
          template_id: "supplier-follow-up-v1",
          dispatched_at: NOW,
          confirmed_at: NOW,
          external_id: "ext-1",
          error: null,
          lease_expires_at: null,
          retry_count: 0,
          created_at: NOW,
        },
      ],
      proposedActions: [
        {
          action_id: "act-email-1",
          action_type: "send_vendor_email",
          incident_id: "inc-001",
          subject_id: "pol-pump-001",
          actor: "operator",
          reason: "Follow up",
          arguments: { po_line: "pol-pump-001" },
          tainted_arguments: [],
          recipient: "vendor@sandbox.example",
          template_id: "supplier-follow-up-v1",
        },
        {
          action_id: "act-rfq-2",
          action_type: "send_rfq",
          incident_id: "inc-001",
          subject_id: "pol-pump-001",
          actor: "operator",
          reason: "Send RFQ",
          arguments: { po_line: "pol-pump-001", qty: 2, need_by: "2026-12-30" },
          tainted_arguments: [],
          recipient: "alt@sandbox.example",
          template_id: "supplier-rfq-v1",
        },
      ],
    });

    expect(recovery.skippedActionIds).toEqual(["act-email-1"]);
    expect(recovery.actionsToEnqueue.map((a) => a.action_id)).toEqual(["act-rfq-2"]);
    expect(recovery.pendingSteps.map((s) => s.step_id)).toEqual(["step-2"]);
  });

  it("detects cross-specialist disagreements and rejects ungrounded verifier citations", async () => {
    const conflicts = detectDisagreements([
      {
        specialist: "S2_INVESTIGATION",
        result: makeSpecialistResult("S2", "ref-email", "promised_arrival", "2027-01-07"),
      },
      {
        specialist: "S5_LEAD_TIME_FORECAST",
        result: makeSpecialistResult("S5", "ref-portal", "promised_arrival", "2027-01-14"),
      },
    ]);

    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]?.claim_key).toBe("promised_arrival");

    const invalidCitation = await verifyDisagreementWithCitations(conflicts[0]!, async () => ({
      status: "RESOLVED",
      winning_ref_id: "ref-hallucinated",
      rationale: "Picked ungrounded ref",
      requires_human: false,
    }));
    expect(invalidCitation.status).toBe("UNRESOLVED");
    expect(invalidCitation.requires_human).toBe(true);

    const validCitation = await verifyDisagreementWithCitations(conflicts[0]!, async (card) => ({
      status: "RESOLVED",
      winning_ref_id: card.left_ref.ref_id,
      rationale: "Primary signed email supersedes portal estimate",
      requires_human: false,
    }));
    expect(validCitation.status).toBe("RESOLVED");
    expect(validCitation.winning_ref_id).toBe("ref-email");
  });

  it("enforces ExecutionGateway action classes inside pactline_run_job", async () => {
    const gwClock = () => NOW;
    const store = new MemoryGatewayStore(gwClock);
    const adapter = new SandboxExternalAdapter();
    const gateway = new ExecutionGateway({ store, adapter, clock: gwClock });

    const tools = new Map<string, RegisteredJobTool>([
      [
        "read_po",
        {
          name: "read_po",
          description: "Read PO line",
          action_type: "read_po",
          action_class: "READ",
          executeReadOrDraft: async (args) => ({ po_line: args.po_line, qty: 2 }),
        },
      ],
      [
        "substitute_product",
        {
          name: "substitute_product",
          description: "Binding product substitution",
          action_type: "substitute_product",
          action_class: "BINDING",
        },
      ],
    ]);

    const res = await executePlannedJob({
      plan: {
        goal: "Read PO and attempt unapproved binding substitution",
        steps: [
          {
            step_id: "1",
            tool_name: "read_po",
            arguments: { po_line: "pol-pump-001" },
            tainted_arguments: [],
            reason: "Inspect PO",
          },
          {
            step_id: "2",
            tool_name: "substitute_product",
            arguments: { model: "e-1510" },
            tainted_arguments: [],
            reason: "Swap pump without approval",
          },
        ],
      },
      tools,
      gateway,
      actor: "operator-decider",
      subjectId: "pol-pump-001",
      incidentId: "inc-001",
    });

    expect(res.completed).toBe(false);
    expect(res.steps[0]?.status).toBe("EXECUTED");
    expect(res.steps[1]?.status).toBe("REFUSED");
    expect(adapter.getOperationCount()).toBe(0);
  });
});
