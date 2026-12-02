// ANC-52: end-to-end pipeline wiring. Connects the OperatorDecider and the specialists to the four ticks:
//   ingestEvent  -> delayIncidentTrigger opens (or wakes) the incident                       Observe -> Interpret
//   tickIncidents -> operatorDecider: world view + task results -> OperatorDecider -> Decision    Plan
//                    (tasks and actions are committed with the incident, in one transaction)
//   tickTasks    -> specialistRunner: one registry entry per specialist, read-only             Interpret
//   tickOutbox   -> ExecutionGateway: RBAC, approval pins, idempotent receipts                  Act / Coordinate
// The decider and every specialist only read. Their output becomes durable state solely through the runtime's
// compare-and-set commits, and external effects solely through the gateway.
import type { IncidentId, IncidentSeverity, NormalizedEvent, SpecialistResult, StatePin } from "@pactline/domain";
import {
  OperatorSpecialistSchema,
  type ApprovalRequest,
  type ModelUsage,
  type OperatorDecider,
  type OperatorSpecialist,
  type OperatorTurnResult,
  type OperatorWorldSnapshot,
} from "@pactline/agent-workers";
import type { RevisionPins } from "@pactline/execution-gateway";
import {
  pinConflict,
  type Decider,
  type Decision,
  type IncidentQueue,
  type IncidentRecord,
  type IncidentTrigger,
  type ProposedAction,
  type ReceiptReader,
  type SpecialistRunner,
  type TaskQueue,
  type TaskRecord,
  type TaskRequest,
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
  readonly recent_events: OperatorWorldSnapshot["recent_events"];
  readonly follow_up_timer?: OperatorWorldSnapshot["follow_up_timer"];
  /** World-store ids some specialists need. A specialist whose ids are missing is not dispatched. */
  readonly refs?: IncidentRefs;
}

export interface IncidentRefs {
  readonly requirement_set_id?: string;
  readonly product_config_id?: string;
  readonly product_class?: "hvac_centrifugal_pump";
  readonly vendor?: { readonly id: string; readonly jurisdiction: "IN" | "US"; readonly scope: "supply" | "install" };
}

/** One specialist, as the pipeline sees it. Adding a specialist (S9, ...) is one registry entry. */
export interface SpecialistEntry {
  /** Task input from the incident view, or null when there is nothing to work on yet (the task is not dispatched). */
  prepare(view: IncidentView, incident: IncidentRecord): unknown;
  /** Answer a claimed task. Read-only: no world writes and no external credentials. */
  run(task: TaskRecord): Promise<SpecialistResult>;
}

export type SpecialistRegistry = Readonly<Partial<Record<OperatorSpecialist, SpecialistEntry>>>;

/** tickTasks' runner over the registry. A task for an unregistered specialist fails through the runtime's retry budget. */
export function specialistRunner(registry: SpecialistRegistry): SpecialistRunner {
  return async (task) => {
    const entry = registry[task.specialist as OperatorSpecialist];
    if (!entry) throw new Error(`No specialist registered for ${task.specialist}`);
    return entry.run(structuredClone(task));
  };
}

/** The world store's side of the decider. */
export interface PipelineWorld {
  view(incident: IncidentRecord, now: Date): Promise<IncidentView>;
  /**
   * Put the operator's revision-pinned approval request in the human approval queue. Idempotent on
   * approval_request_id. A request grants nothing: only a human approval row does, and the gateway re-checks it.
   */
  requestApproval(request: ApprovalRequest): Promise<void>;
}

export interface OperatorPipelineDeps {
  readonly operator: OperatorDecider;
  readonly world: PipelineWorld;
  readonly registry: SpecialistRegistry;
  readonly tasks: Pick<TaskQueue, "forIncident">;
  readonly receipts: ReceiptReader;
  readonly incidents: Pick<IncidentQueue, "refusedActions">;
  /** Actor recorded on every proposed action. */
  readonly actor?: string;
  /** Sees every turn, e.g. to account model usage. */
  readonly onTurn?: (turn: OperatorTurnResult, usage: ModelUsage | null) => void;
}

/**
 * tickIncidents' decider: builds the OperatorWorldSnapshot from the world view and the incident's tasks (a STALE
 * result is shown with pin_matches false and never counts as evidence), asks the OperatorDecider, and turns its
 * turn into a Decision whose parallel_specialists become pinned tasks.
 */
export function operatorDecider(deps: OperatorPipelineDeps): Decider {
  const actor = deps.actor ?? "operator-decider";
  return async (incident, now) => {
    const view = await deps.world.view(incident, now);
    const snapshot: OperatorWorldSnapshot = {
      incident: { ...incident, version: 1, severity: view.severity, project_id: view.project_id, package_id: view.package_id, po_line_id: view.po_line_id },
      subject_id: view.subject_id,
      pins: { ...view.pins },
      ...(view.approval_id ? { approval_id: view.approval_id } : {}),
      active_plan: await deps.operator.getPlanStore().getActivePlan(incident.id),
      specialist_results: taskResults(await deps.tasks.forIncident(incident.id), view.pins),
      recent_events: view.recent_events,
      unresolved_receipts: await deps.receipts.unresolved(incident.id),
      refused_actions: await deps.incidents.refusedActions(incident.id),
      ...(view.follow_up_timer ? { follow_up_timer: view.follow_up_timer } : {}),
      now: now.toISOString(),
    };
    const { turn, model_usage } = await deps.operator.decide(snapshot);
    deps.onTurn?.(turn, model_usage);
    if (turn.approval_request) await deps.world.requestApproval(turn.approval_request);
    return turnToDecision(turn, { now, actor, subject_id: view.subject_id, tasks: dispatch(deps.registry, turn.decision.parallel_specialists, view, incident) });
  };
}

/**
 * Results the operator may read; running, queued and failed tasks have none. A result counts (pin_matches) only
 * while it was COMPLETED against revisions that are still current: a STALE result, or one whose subject has been
 * revised since, is shown for context and is never evidence.
 */
function taskResults(tasks: readonly TaskRecord[], current: RevisionPins): OperatorWorldSnapshot["specialist_results"] {
  return tasks.flatMap((t) => {
    const specialist = OperatorSpecialistSchema.safeParse(t.specialist);
    if (!specialist.success || !t.result || (t.status !== "COMPLETED" && t.status !== "STALE")) return [];
    const pin_matches = t.status === "COMPLETED" && pinConflict(current as StatePin, t.pin) === null;
    return [{ specialist: specialist.data, task_id: t.id, pin_matches, result: t.result }];
  });
}

/** Registered specialists with something to work on, each pinned to the subject's current revisions. */
function dispatch(registry: SpecialistRegistry, wanted: readonly OperatorSpecialist[], view: IncidentView, incident: IncidentRecord): TaskRequest[] {
  const pin = Object.fromEntries(Object.entries(view.pins).filter(([, v]) => v !== undefined)) as StatePin;
  return [...new Set(wanted)].flatMap((specialist) => {
    const input = registry[specialist]?.prepare(view, incident);
    return input === undefined || input === null ? [] : [{ specialist, input, pin, subject_id: view.subject_id }];
  });
}

/**
 * An operator turn as a runtime Decision. Binding proposals carry the incident's subject, which the gateway checks
 * against the approval. A follow-up carries exactly one action and no tasks, so a turn proposing more without a
 * transition is rejected rather than silently trimmed; the runtime counts it as a failed review.
 */
export function turnToDecision(
  turn: Pick<OperatorTurnResult, "decision" | "transition">,
  ctx: { now: Date; actor: string; subject_id: string; tasks?: TaskRequest[] },
): Decision {
  const actions: ProposedAction[] = turn.decision.proposed_actions.map(({ action_id: _ignored, ...a }) => ({ ...a, actor: ctx.actor, subject_id: ctx.subject_id }));
  const tasks = ctx.tasks ?? [];
  const next_review_at = new Date(ctx.now.getTime() + turn.decision.next_review_hours * 3_600_000);
  if (turn.transition) return { kind: "TRANSITION", request: turn.transition, actions, tasks };
  if (actions.length > 1) {
    throw new Error(`Turn proposes ${actions.length} actions (${actions.map((a) => a.action_type).join(", ")}) without a transition; a follow-up carries one`);
  }
  if (actions.length === 1 && tasks.length > 0) {
    throw new Error(`Turn proposes ${actions[0]!.action_type} and ${tasks.length} specialist task(s) without a transition; a follow-up carries one action and no tasks`);
  }
  if (actions.length === 1) return { kind: "FOLLOW_UP", action: actions[0]!, next_review_at };
  return { kind: "HOLD", next_review_at, tasks, ...(turn.decision.next_action ? { next_action: turn.decision.next_action } : {}) };
}

/** The impact of a delay event on its need date (S1 / ScheduleEngine), or null when the event is not one to track. */
export interface DelayImpact {
  readonly severity: IncidentSeverity;
  readonly required_qty: number;
}

export interface DelayTriggerDeps {
  readonly incidents: { openOrWake(incident: IncidentRecord, now: Date): Promise<"OPENED" | "WOKEN" | "CLOSED"> };
  readonly assess: (event: NormalizedEvent) => Promise<DelayImpact | null>;
  /** Incident id for the event. Default: the event's correlation id, else one incident per PO line. */
  readonly incidentId?: (event: NormalizedEvent) => string;
  readonly owner?: string;
}

/**
 * Incident rule for vendor commitment changes on a PO line: a WARNING or CRITICAL impact opens a DETECTED incident
 * due now, or makes the open one due now so the operator sees the news (a MITIGATED incident reopens through that
 * review). NONE and FLOAT_ABSORBED open nothing (scenario 1).
 */
export function delayIncidentTrigger(deps: DelayTriggerDeps): IncidentTrigger {
  const incidentId = deps.incidentId ?? ((e: NormalizedEvent) => e.correlation_id ?? `inc:${e.subject_id}`);
  return async (event, now) => {
    if (event.type !== "VendorCommitmentChanged" || event.subject_type !== "POLine") return;
    const impact = await deps.assess(event);
    if (!impact || impact.severity === "NONE" || impact.severity === "FLOAT_ABSORBED") return;
    await deps.incidents.openOrWake(
      {
        id: incidentId(event) as IncidentId,
        status: "DETECTED",
        owner: deps.owner ?? "operator-decider",
        next_action: `Triage ${impact.severity} delay on ${event.subject_id}`,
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
    );
  };
}

export { liveSpecialists, type LiveSpecialistDeps } from "./live-specialists.js";
