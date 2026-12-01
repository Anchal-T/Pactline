import { canonicalJson } from "@pactline/domain";
import type { ActionProposal, ActionReceipt, ApprovalRole, RevisionPins } from "@pactline/execution-gateway";
import type {
  ApprovalRequest,
  FollowUpEvaluation,
  FollowUpTimer,
  OperatorPlan,
  PlanDiff,
  PlanStep,
} from "./types.js";

/** Persistence port for `plans` + `plan_steps` (implemented in memory for tests, Postgres in prod). */
export interface OperatorPlanStore {
  getActivePlan(incidentId: string): Promise<OperatorPlan | null>;
  savePlan(plan: OperatorPlan): Promise<void>;
  listPlanHistory(incidentId: string): Promise<readonly OperatorPlan[]>;
}

/** In-memory `OperatorPlanStore` for deterministic tests and local runs. */
export class MemoryPlanStore implements OperatorPlanStore {
  private readonly plansByIncident = new Map<string, OperatorPlan[]>();

  async getActivePlan(incidentId: string): Promise<OperatorPlan | null> {
    const history = this.plansByIncident.get(incidentId) ?? [];
    return history.find((p) => p.status === "ACTIVE") ?? null;
  }

  async savePlan(plan: OperatorPlan): Promise<void> {
    const history = this.plansByIncident.get(plan.incident_id) ?? [];
    const updated = history.map((existing) =>
      existing.status === "ACTIVE" && existing.plan_id !== plan.plan_id
        ? { ...existing, status: "SUPERSEDED" as const, updated_at: plan.updated_at }
        : existing,
    );
    const idx = updated.findIndex((p) => p.plan_id === plan.plan_id && p.revision === plan.revision);
    if (idx >= 0) {
      updated[idx] = plan;
    } else {
      updated.push(plan);
    }
    this.plansByIncident.set(plan.incident_id, updated);
  }

  async listPlanHistory(incidentId: string): Promise<readonly OperatorPlan[]> {
    return [...(this.plansByIncident.get(incidentId) ?? [])];
  }
}

function stepsEqual(a: PlanStep, b: PlanStep): boolean {
  return canonicalJson(a) === canonicalJson(b);
}

/**
 * Compute a visible diff between an existing plan and a proposed set of steps,
 * and produce the next immutable plan revision.
 */
export function replanWithDiff(params: {
  currentPlan: OperatorPlan | null;
  incidentId: string;
  objective: string;
  pins: RevisionPins;
  newSteps: readonly PlanStep[];
  reason: string;
  now: Date;
}): { plan: OperatorPlan; diff: PlanDiff | null } {
  const nowIso = params.now.toISOString();
  const normalizedSteps = [...params.newSteps].sort((a, b) => a.seq - b.seq);

  if (!params.currentPlan) {
    const plan: OperatorPlan = {
      plan_id: `plan-${params.incidentId}-r1`,
      incident_id: params.incidentId,
      revision: 1,
      status: "ACTIVE",
      objective: params.objective,
      pins: { ...params.pins },
      steps: normalizedSteps,
      created_at: nowIso,
      updated_at: nowIso,
      replan_reason: params.reason,
    };
    return { plan, diff: null };
  }

  const prevById = new Map(params.currentPlan.steps.map((s) => [s.step_id, s]));
  const nextById = new Map(normalizedSteps.map((s) => [s.step_id, s]));

  const added: PlanStep[] = [];
  const removed: PlanStep[] = [];
  const modified: { step_id: string; before: PlanStep; after: PlanStep }[] = [];

  for (const nextStep of normalizedSteps) {
    const prevStep = prevById.get(nextStep.step_id);
    if (!prevStep) {
      added.push(nextStep);
    } else if (!stepsEqual(prevStep, nextStep)) {
      modified.push({ step_id: nextStep.step_id, before: prevStep, after: nextStep });
    }
  }

  for (const prevStep of params.currentPlan.steps) {
    if (!nextById.has(prevStep.step_id)) {
      removed.push(prevStep);
    }
  }

  const nextRevision = params.currentPlan.revision + 1;
  const plan: OperatorPlan = {
    plan_id: `plan-${params.incidentId}-r${nextRevision}`,
    incident_id: params.incidentId,
    revision: nextRevision,
    status: "ACTIVE",
    objective: params.objective,
    pins: { ...params.pins },
    steps: normalizedSteps,
    created_at: params.currentPlan.created_at,
    updated_at: nowIso,
    replan_reason: params.reason,
  };

  const parts: string[] = [];
  if (added.length > 0) parts.push(`+${added.length} added`);
  if (removed.length > 0) parts.push(`-${removed.length} removed`);
  if (modified.length > 0) parts.push(`~${modified.length} modified`);
  const summary =
    parts.length > 0
      ? `Plan r${params.currentPlan.revision} -> r${nextRevision} (${parts.join(", ")}): ${params.reason}`
      : `Plan r${params.currentPlan.revision} -> r${nextRevision} (re-pinned): ${params.reason}`;

  return {
    plan,
    diff: {
      incident_id: params.incidentId,
      from_revision: params.currentPlan.revision,
      to_revision: nextRevision,
      reason: params.reason,
      added,
      removed,
      modified,
      summary,
    },
  };
}

/** Generate an exact revision-pinned approval request for human sign-off. */
export function buildApprovalRequest(params: {
  incidentId: string;
  recoveryPlanId: string | null;
  subjectId: string;
  scope: string;
  requiredRole: ApprovalRole;
  pins: RevisionPins;
  rationale: string;
  evidenceRefs: readonly string[];
  now: Date;
  ttlMs: number;
}): ApprovalRequest {
  if (params.ttlMs <= 0) {
    throw new Error("Approval request ttlMs must be positive");
  }
  const expiresAt = new Date(params.now.getTime() + params.ttlMs).toISOString();
  return {
    approval_request_id: `apr-req-${params.incidentId}-${params.scope}-${params.pins.plan_rev ?? "r1"}`,
    incident_id: params.incidentId,
    recovery_plan_id: params.recoveryPlanId,
    subject_id: params.subjectId,
    scope: params.scope,
    required_role: params.requiredRole,
    pins: { ...params.pins },
    expires_at: expiresAt,
    rationale: params.rationale,
    evidence_refs: [...params.evidenceRefs],
  };
}

/**
 * Evaluate a follow-up timer (vendor response, approval expiry, or post-mitigation monitoring).
 * Enforces bounded retries before escalating to a human owner.
 */
export function evaluateFollowUpTimer(timer: FollowUpTimer, now: Date): FollowUpEvaluation {
  const dueMs = new Date(timer.due_at).getTime();
  if (now.getTime() < dueMs) {
    return {
      action: "WAIT",
      attempt: timer.attempts,
      next_review_at: timer.due_at,
      reason: `${timer.kind} timer not due until ${timer.due_at}`,
    };
  }

  if (timer.attempts >= timer.max_attempts) {
    return {
      action: "ESCALATE",
      attempt: timer.attempts,
      next_review_at: new Date(now.getTime() + timer.interval_ms).toISOString(),
      escalation_owner: timer.escalation_owner,
      reason: `${timer.kind} exceeded max attempts (${timer.attempts}/${timer.max_attempts}); escalating to ${timer.escalation_owner}`,
    };
  }

  const nextAttempt = timer.attempts + 1;
  return {
    action: "SEND_FOLLOW_UP",
    attempt: nextAttempt,
    next_review_at: new Date(now.getTime() + timer.interval_ms).toISOString(),
    reason: `${timer.kind} due at ${timer.due_at}; issuing bounded follow-up ${nextAttempt}/${timer.max_attempts}`,
  };
}

/**
 * Crash-recovery filter: removes any proposed actions that already have an outbox receipt
 * (`PENDING`, `DISPATCHING`, `CONFIRMED`, or `UNCERTAIN`) or whose plan step is already `COMPLETED`,
 * guaranteeing zero duplicate external writes across process restarts.
 */
export function resumeOperatorFromState(params: {
  plan: OperatorPlan | null;
  existingReceipts: readonly ActionReceipt[];
  proposedActions: readonly ActionProposal[];
}): {
  pendingSteps: readonly PlanStep[];
  actionsToEnqueue: readonly ActionProposal[];
  skippedActionIds: readonly string[];
} {
  const recordedActionIds = new Set(
    params.existingReceipts
      .filter((r) => r.status !== "FAILED")
      .map((r) => r.action_id),
  );

  const completedActionTypes = new Set(
    (params.plan?.steps ?? [])
      .filter((s) => s.status === "COMPLETED" && s.action_type)
      .map((s) => s.action_type!),
  );

  const actionsToEnqueue: ActionProposal[] = [];
  const skippedActionIds: string[] = [];

  for (const action of params.proposedActions) {
    if (recordedActionIds.has(action.action_id) || completedActionTypes.has(action.action_type)) {
      skippedActionIds.push(action.action_id);
    } else {
      actionsToEnqueue.push(action);
    }
  }

  const pendingSteps = (params.plan?.steps ?? []).filter(
    (s) => s.status === "PENDING" || s.status === "IN_PROGRESS",
  );

  return {
    pendingSteps,
    actionsToEnqueue,
    skippedActionIds,
  };
}
