// ANC-52: end-to-end pipeline wiring. Connects the OperatorDecider and the specialists to the four ticks:
//   ingestEvent  -> delayIncidentTrigger opens (or wakes) the incident                       Observe -> Interpret
//   tickIncidents -> operatorDecider: world view + task results -> OperatorDecider -> Decision    Plan
//                    (tasks, actions, plan revisions and approval requests commit with the incident, in one transaction)
//   tickTasks    -> specialistRunner: one registry entry per specialist, read-only             Interpret
//   tickOutbox   -> ExecutionGateway: RBAC, approval pins, idempotent receipts                  Act / Coordinate
// The decider and every specialist only read. Their output becomes durable state solely through the runtime's
// compare-and-set commits, and external effects solely through the gateway.
import { createHash } from "node:crypto";
import { TaskBriefSchema, taskBriefGaps, type IncidentId, type IncidentSeverity, type NormalizedEvent, type SpecialistResult, type StatePin, type TaskBrief } from "@pactline/domain";
import {
  OperatorDecider,
  OperatorSpecialistSchema,
  type ApprovalRequest,
  type ForecastLeadTimeInput,
  type ModelUsage,
  type OperatorDeciderOptions,
  type OperatorPlan,
  type OperatorPlanStore,
  type OperatorSpecialist,
  type OperatorTurnResult,
  type OperatorWorldSnapshot,
  type PlanRecoveryInput,
  type PlanStep,
  type levelQuotes,
} from "@pactline/agent-workers";
import type { RevisionPins } from "@pactline/execution-gateway";
import type {
  Decider,
  Decision,
  DecisionRecord,
  IncidentOpener,
  IncidentQueue,
  IncidentRecord,
  IncidentTrigger,
  ProposedAction,
  ReceiptReader,
  SpecialistRunner,
  TaskQueue,
  TaskRecord,
  TaskRequest,
} from "./ports.js";

/** What the world store knows about one incident: everything the operator reads besides task results, receipts and refusals. */
export interface IncidentView {
  readonly severity: IncidentSeverity;
  readonly project_id: string;
  readonly package_id: string;
  readonly po_line_id: string | null;
  /** What the incident's actions, approvals and task pins bind to (the PO line). */
  readonly subject_id: string;
  /** The subject's current revisions. Every dispatched task is pinned to them. */
  readonly pins: RevisionPins;
  /** A granted approval for the current pins, if any. */
  readonly approval_id?: string;
  readonly approval_decision?: "REJECTED";
  readonly recent_events: OperatorWorldSnapshot["recent_events"];
  readonly follow_up_timer?: OperatorWorldSnapshot["follow_up_timer"];
  /** Recorded world-store facts some specialists need. A specialist whose facts are missing is not dispatched. */
  readonly refs?: IncidentRefs;
}

export interface IncidentRefs {
  readonly requirement_set_id?: string;
  readonly product_config_id?: string;
  /** S5: product class and configuration, plus the confirmed quote and order/need dates when recorded. */
  readonly lead_time?: Omit<ForecastLeadTimeInput, "po_line_id" | "case_id" | "quote_text">;
  /** S6: recorded candidate options (lots, offers, cited estimates) and the incident's recovery constraints. */
  readonly recovery?: Omit<PlanRecoveryInput, "incident_id">;
  readonly vendor?: { readonly id: string; readonly jurisdiction: "IN" | "US"; readonly scope: "supply" | "install" };
  /** S8: recorded quote documents and the scope they are levelled against. */
  readonly quotes?: Omit<Parameters<typeof levelQuotes>[0], "case_id">;
}

/** One specialist, as the pipeline sees it. Adding a specialist (S9, ...) is one registry entry. */
export interface SpecialistEntry {
  /** Task input from the incident view, or null when there is nothing to work on yet (the task is not dispatched). */
  prepare(view: IncidentView, incident: IncidentRecord): unknown;
  /**
   * Answer a claimed task. Read-only: no world writes and no external credentials. The task carries the operator's
   * stored objective and evidence_refs unchanged (null when none were stored).
   */
  run(task: TaskRecord): Promise<SpecialistResult>;
  /**
   * Revision keys this specialist reports in its own vocabulary rather than as the subject's revision ids (S3
   * reports requirement_rev as the set's revision number, S6 as `<set>@<n>`, S8 as the scope ref). The runner
   * files them under `<specialist>.<key>`, kept for audit, so they are never compared with the subject pin. The
   * subject revisions themselves are still checked: at completion against the store, and whenever the result is read.
   */
  readonly ownVersions?: readonly string[];
}

export type SpecialistRegistry = Readonly<Partial<Record<OperatorSpecialist, SpecialistEntry>>>;

/**
 * tickTasks' runner over the registry. A task for an unregistered specialist fails through the runtime's retry
 * budget. The task's stored objective and evidence_refs are validated and handed to the specialist as stored; a task
 * with neither still runs, and the result names the gap in its assumptions instead of a filled-in default. Reported
 * versions in the specialist's own vocabulary are namespaced (see SpecialistEntry.ownVersions); the rest are compared
 * with the task pin by the runtime.
 */
export function specialistRunner(registry: SpecialistRegistry): SpecialistRunner {
  return async (task) => {
    const entry = registry[task.specialist as OperatorSpecialist];
    if (!entry) throw new Error(`No specialist registered for ${task.specialist}`);
    const brief = TaskBriefSchema.safeParse({ objective: task.objective ?? null, evidence_refs: task.evidence_refs ?? null });
    if (!brief.success) throw new Error(`Task ${task.id} has a malformed stored brief: ${brief.error.message}`);
    const result = await entry.run({ ...structuredClone(task), ...brief.data });
    const assumptions = result.assumptions ?? [];
    const gaps = taskBriefGaps(brief.data).filter((gap) => !assumptions.includes(gap));
    const own = new Set(entry.ownVersions ?? []);
    if (gaps.length === 0 && own.size === 0) return result;
    const input_versions = own.size === 0 ? result.input_versions : Object.fromEntries(
      Object.entries(result.input_versions).map(([key, value]) => [own.has(key) ? `${task.specialist}.${key}` : key, value]),
    ) as StatePin;
    return { ...result, input_versions, assumptions: [...assumptions, ...gaps] };
  };
}

/** The world store's side of the decider: a read-only view of the incident. */
export interface PipelineWorld {
  view(incident: IncidentRecord, now: Date): Promise<IncidentView>;
}

export interface OperatorPipelineDeps {
  /** How the operator decides: an LLM model config, a scripted invoker, or neither for the deterministic policy. */
  readonly operator: Pick<OperatorDeciderOptions, "invoker" | "modelConfig">;
  readonly clock: { now(): Date };
  readonly world: PipelineWorld;
  readonly registry: SpecialistRegistry;
  readonly tasks: Pick<TaskQueue, "forIncident">;
  readonly receipts: ReceiptReader;
  readonly incidents: Pick<IncidentQueue, "refusedActions" | "decisionRecords">;
  /** Actor recorded on every proposed action. */
  readonly actor?: string;
  /** Sees every turn, e.g. to account model usage. */
  readonly onTurn?: (turn: OperatorTurnResult, usage: ModelUsage | null) => void;
}

/**
 * The OperatorDecider's own plan store is bypassed: the active plan is read from committed PLAN records and a new
 * revision leaves only as a decision record, so a review whose commit is refused leaves no plan behind.
 */
const UNCOMMITTED: OperatorPlanStore = {
  getActivePlan: async () => null,
  savePlan: async () => undefined,
  listPlanHistory: async () => [],
};

/**
 * tickIncidents' decider: builds the OperatorWorldSnapshot from the world view, the incident's committed plan and
 * its tasks (a result counts as evidence only while every revision it was pinned to is still current), asks the
 * OperatorDecider, and turns its turn into a Decision. parallel_specialists become pinned tasks; the plan revision
 * and the approval request become decision records. All of it commits with the incident or not at all.
 */
export function operatorDecider(deps: OperatorPipelineDeps): Decider {
  const actor = deps.actor ?? "operator-decider";
  const operator = new OperatorDecider({ ...deps.operator, clock: deps.clock, planStore: UNCOMMITTED, actorId: actor });
  return async (incident, now) => {
    const view = await deps.world.view(incident, now);
    const incidentTasks = await deps.tasks.forIncident(incident.id);
    // A reopen generation must be reassessed from current inputs before the operator can consume
    // any earlier specialist result or advance the incident. Queue S1/S2 through the same durable
    // incident commit as every other dispatch. Presence of a generation-pinned task (including a
    // failed/completed one) makes this idempotent across retries and later reviews.
    const generation = typeof view.pins.plan_rev === "string" && view.pins.plan_rev.startsWith("reopen:")
      ? view.pins.plan_rev
      : null;
    if (incident.status === "INVESTIGATING" && generation) {
      const alreadyQueued = new Set(incidentTasks
        .filter((task) => task.pin.plan_rev === generation)
        .map((task) => task.specialist));
      const wanted = (["S1_DELIVERY_RISK", "S2_INVESTIGATION"] as const)
        .filter((specialist) => !alreadyQueued.has(specialist));
      const tasks = dispatch(deps.registry, wanted, view, incident, (specialist) => REOPEN_BRIEFS[specialist as keyof typeof REOPEN_BRIEFS]);
      if (tasks.length > 0) {
        return {
          kind: "HOLD",
          next_review_at: new Date(now.getTime() + 60 * 60_000),
          next_action: "Reassess reopened delivery risk and investigate the new delay",
          tasks,
        };
      }
    }
    const plans = await deps.incidents.decisionRecords(incident.id, "PLAN");
    const requests = await deps.incidents.decisionRecords(incident.id, "APPROVAL_REQUEST");
    const snapshot: OperatorWorldSnapshot = {
      incident: { ...incident, version: 1, severity: view.severity, project_id: view.project_id, package_id: view.package_id, po_line_id: view.po_line_id },
      subject_id: view.subject_id,
      pins: { ...view.pins },
      ...(view.approval_id ? { approval_id: view.approval_id } : {}),
      ...(view.approval_decision ? { approval_decision: view.approval_decision } : {}),
      active_plan: (plans.at(-1)?.body as OperatorPlan | undefined) ?? null,
      specialist_results: taskResults(incidentTasks, view.pins),
      recent_events: view.recent_events,
      unresolved_receipts: await deps.receipts.unresolved(incident.id),
      refused_actions: await deps.incidents.refusedActions(incident.id),
      ...(view.follow_up_timer ? { follow_up_timer: view.follow_up_timer } : {}),
      now: now.toISOString(),
    };
    const { turn, model_usage } = await operator.decide(snapshot);
    deps.onTurn?.(turn, model_usage);
    // A turn that (re)plans commits its plan as the subject's plan_rev, so the tasks it dispatches are pinned to that
    // plan; pinned to the old one, they would fail the completion check and come back STALE.
    const committed = turn.plan ? { ...view, pins: { ...view.pins, plan_rev: turn.plan.plan_id } } : view;
    const plan = turn.plan ?? snapshot.active_plan;
    const tasks = dispatch(deps.registry, turn.decision.parallel_specialists, committed, incident, (specialist) => planBrief(plan, specialist));
    return turnToDecision(turn, { now, actor, subject_id: view.subject_id, requests, tasks });
  };
}

/** True when every revision the task was pinned to is still present and equal in `current`. */
export function pinStillCurrent(pin: StatePin, current: RevisionPins): boolean {
  // A reopen generation invalidates even legacy tasks that did not pin plan_rev. Ordinary plan
  // revisions retain the existing partial-pin behavior for unrelated specialist workflows.
  if (current.plan_rev?.startsWith("reopen:") && pin.plan_rev !== current.plan_rev) return false;
  const now = current as Record<string, string | undefined>;
  return Object.entries(pin).every(([key, value]) => value === undefined || (now[key] !== undefined && String(now[key]) === String(value)));
}

/**
 * Results the operator may read; running, queued and failed tasks have none. A result counts (pin_matches) only
 * while it was COMPLETED and every revision it was pinned to is still current: a STALE result, or one whose subject
 * has since been revised or lost a pinned revision, is shown for context and is never evidence.
 */
function taskResults(tasks: readonly TaskRecord[], current: RevisionPins): OperatorWorldSnapshot["specialist_results"] {
  return tasks.flatMap((t) => {
    const specialist = OperatorSpecialistSchema.safeParse(t.specialist);
    if (!specialist.success || !t.result || (t.status !== "COMPLETED" && t.status !== "STALE")) return [];
    const pin_matches = t.status === "COMPLETED" && pinStillCurrent(t.pin, current);
    return [{ specialist: specialist.data, task_id: t.id, pin_matches, result: t.result }];
  });
}

/** Runtime-dispatched reassessment after a reopen: no plan step exists yet, so the runtime states the objective. */
const REOPEN_BRIEFS = {
  S1_DELIVERY_RISK: { objective: "Reassess delivery risk for the reopened delay", evidence_refs: [] },
  S2_INVESTIGATION: { objective: "Reinvestigate the vendor commitment behind the reopened delay", evidence_refs: [] },
} as const satisfies Partial<Record<OperatorSpecialist, TaskBrief>>;

/**
 * The objective and evidence the plan gives a specialist: its open SPECIALIST_CALL step (the latest one when every
 * step for it is done). Null fields when the plan has no step for the specialist, so the gap reaches the result.
 */
export function planBrief(plan: Pick<OperatorPlan, "steps"> | null, specialist: OperatorSpecialist): TaskBrief {
  const steps = (plan?.steps ?? []).filter((step: PlanStep) => step.kind === "SPECIALIST_CALL" && step.specialist === specialist);
  const step = steps.find((s) => s.status === "PENDING" || s.status === "IN_PROGRESS") ?? steps.at(-1);
  return step
    ? { objective: `${step.title}: ${step.rationale}`, evidence_refs: [...new Set(step.evidence_refs)] }
    : { objective: null, evidence_refs: null };
}

/** Registered specialists with something to work on, each pinned to the subject's current revisions and carrying its brief. */
function dispatch(
  registry: SpecialistRegistry,
  wanted: readonly OperatorSpecialist[],
  view: IncidentView,
  incident: IncidentRecord,
  briefFor: (specialist: OperatorSpecialist) => TaskBrief | undefined,
): TaskRequest[] {
  const pin = Object.fromEntries(Object.entries(view.pins).filter(([, v]) => v !== undefined)) as StatePin;
  return [...new Set(wanted)].flatMap((specialist) => {
    const input = registry[specialist]?.prepare(view, incident);
    if (input === undefined || input === null) return [];
    const brief = briefFor(specialist) ?? { objective: null, evidence_refs: null };
    return [{ specialist, input, pin, subject_id: view.subject_id, objective: brief.objective, evidence_refs: brief.evidence_refs }];
  });
}

/**
 * Record id of an approval request: what a human would approve (subject, scope, role, recovery plan and every
 * pinned revision), so a request with changed pins is a new record while re-asking for the same thing is not. A
 * request whose committed copy has expired by `now` gets the next generation (`:2`, `:3`, ...), so the queue
 * always holds a live copy with the current expiry.
 */
export function approvalRequestRecordId(request: ApprovalRequest, committed: readonly DecisionRecord[], now: Date): string {
  const pins = Object.entries(request.pins).filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b));
  const what = JSON.stringify([request.subject_id, request.scope, request.required_role, request.recovery_plan_id, pins]);
  const base = `${request.approval_request_id}:${createHash("sha256").update(what).digest("hex").slice(0, 16)}`;
  const expired = (id: string) => {
    const copy = committed.find((r) => r.id === id);
    return copy !== undefined && new Date(String(copy.body.expires_at)).getTime() <= now.getTime();
  };
  let id = base;
  for (let generation = 2; expired(id); generation++) id = `${base}:${generation}`;
  return id;
}

/**
 * The turn's plan and approval request, as records that commit with the incident. The plan is recorded every turn:
 * a replan is a new revision (a new id), an unchanged plan is the committed revision and its insert is a no-op.
 * Committing a plan also makes it the subject's current plan_rev (DecisionRecord.advances_plan_rev).
 * The approval request is keyed by what it asks for (approvalRequestRecordId), so a retried commit stays a no-op.
 */
function turnRecords(turn: Pick<OperatorTurnResult, "plan" | "approval_request">, subjectId: string, requests: readonly DecisionRecord[], now: Date): DecisionRecord[] {
  const records: DecisionRecord[] = [];
  if (turn.plan) {
    records.push({
      id: `plan:${turn.plan.plan_id}:r${turn.plan.revision}`,
      kind: "PLAN",
      body: structuredClone(turn.plan) as unknown as Record<string, unknown>,
      // Approval requests pin plan_rev to this plan's id, so the subject's plan_rev must become it on commit.
      advances_plan_rev: { subject_id: subjectId, plan_rev: turn.plan.plan_id },
    });
  }
  if (turn.approval_request) {
    const id = approvalRequestRecordId(turn.approval_request, requests, now);
    records.push({ id, kind: "APPROVAL_REQUEST", body: structuredClone(turn.approval_request) as unknown as Record<string, unknown> });
  }
  return records;
}

/**
 * An operator turn as a runtime Decision. Binding proposals carry the incident's subject, which the gateway checks
 * against the approval. A follow-up carries exactly one action and no tasks, so a turn proposing more without a
 * transition is rejected rather than silently trimmed; the runtime counts it as a failed review.
 */
export function turnToDecision(
  turn: Pick<OperatorTurnResult, "decision" | "transition"> & Partial<Pick<OperatorTurnResult, "plan" | "approval_request">>,
  ctx: { now: Date; actor: string; subject_id: string; tasks?: TaskRequest[]; requests?: readonly DecisionRecord[] },
): Decision {
  const actions: ProposedAction[] = turn.decision.proposed_actions.map(({ action_id: _ignored, ...a }) => ({ ...a, actor: ctx.actor, subject_id: ctx.subject_id }));
  const tasks = ctx.tasks ?? [];
  const records = turnRecords({ plan: turn.plan ?? null, approval_request: turn.approval_request ?? null }, ctx.subject_id, ctx.requests ?? [], ctx.now);
  const next_review_at = new Date(ctx.now.getTime() + turn.decision.next_review_hours * 3_600_000);
  if (turn.transition) return { kind: "TRANSITION", request: turn.transition, actions, tasks, records };
  if (actions.length > 1) {
    throw new Error(`Turn proposes ${actions.length} actions (${actions.map((a) => a.action_type).join(", ")}) without a transition; a follow-up carries one`);
  }
  if (actions.length === 1 && tasks.length > 0) {
    throw new Error(`Turn proposes ${actions[0]!.action_type} and ${tasks.length} specialist task(s) without a transition; a follow-up carries one action and no tasks`);
  }
  if (actions.length === 1) return { kind: "FOLLOW_UP", action: actions[0]!, next_review_at, records };
  return { kind: "HOLD", next_review_at, tasks, records, ...(turn.decision.next_action ? { next_action: turn.decision.next_action } : {}) };
}

/**
 * The impact of a delay event, resolved against the world store (S1 / ScheduleEngine): the internal PO line the
 * event's subject maps to, how severe the delay is, and how many units the line requires. Null when the event does
 * not resolve to a tracked PO line.
 */
export interface DelayImpact {
  readonly po_line_id: string;
  readonly severity: IncidentSeverity;
  readonly required_qty: number;
}

export interface DelayTriggerDeps {
  readonly incidents: IncidentOpener;
  readonly assess: (event: NormalizedEvent) => Promise<DelayImpact | null>;
  /**
   * Incident id for the delay. Default: derived from the resolved internal PO line, never from event fields a
   * vendor controls (correlation_id), so a vendor message cannot name, or wake, another line's incident.
   */
  readonly incidentId?: (impact: DelayImpact, event: NormalizedEvent) => string;
  readonly owner?: string;
}

/** Incidents one PO line may have had (closed ones included) before the trigger refuses to open another. */
const MAX_GENERATIONS = 1_000;

/**
 * Incident rule for vendor commitment changes on a PO line: a WARNING or CRITICAL impact opens a DETECTED incident
 * due now, or makes the open one due now so the operator sees the news (a MITIGATED incident reopens through that
 * review). NONE and FLOAT_ABSORBED open nothing (scenario 1). Once a line's incident is CLOSED, a later delay opens
 * the next generation (`inc:<po line>`, `inc:<po line>:2`, ...). Every open or wake records the event that caused
 * it, so replaying an event that was already handled (a retry after its pending mark failed to clear, or a second
 * worker) is a no-op rather than a new generation.
 */
export function delayIncidentTrigger(deps: DelayTriggerDeps): IncidentTrigger {
  const incidentId = deps.incidentId ?? ((impact: DelayImpact) => `inc:${impact.po_line_id}`);
  return async (event, now) => {
    if (event.type !== "VendorCommitmentChanged" || event.subject_type !== "POLine") return;
    const impact = await deps.assess(event);
    if (!impact || impact.severity === "NONE" || impact.severity === "FLOAT_ABSORBED") return;
    const base = incidentId(impact, event);
    for (let generation = 1; generation <= MAX_GENERATIONS; generation++) {
      const outcome = await deps.incidents.openOrWake(
        {
          id: (generation === 1 ? base : `${base}:${generation}`) as IncidentId,
          status: "DETECTED",
          owner: deps.owner ?? "operator-decider",
          next_action: `Triage ${impact.severity} delay on ${impact.po_line_id}`,
          blocker: null,
          next_review_at: now,
          accepted_qty: 0,
          required_qty: impact.required_qty,
          has_valid_waiver: false,
          has_schedule_disposition: false,
          has_valid_approval: false,
          approval_expired: false,
          follow_ups: 0,
          failures: 0,
        },
        now,
        event.event_id,
      );
      if (outcome !== "CLOSED") return;
    }
    throw new Error(`PO line ${impact.po_line_id} already had ${MAX_GENERATIONS} incidents`);
  };
}

export { liveSpecialists, type LiveSpecialistDeps } from "./live-specialists.js";
