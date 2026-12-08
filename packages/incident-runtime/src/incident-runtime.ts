// IncidentRuntime — ingestEvent (Phase 2D) and the durable scheduler ticks (ANC-59)
// Four stateless ticks driven by injected Clock per AGENTS.md §4

import { EventNormalizer, IncidentStateMachine, validateEventTimestampOrder, type IncidentId, type IncidentStatus, type NormalizedEvent, type TaskId } from "@pactline/domain";
import type { ActionProposal } from "@pactline/execution-gateway";
import type { Clock } from "./clock.js";
import { propagateEvent, type EventPropagationDeps } from "./event-propagation.js";
import { pinConflict, type AuditKind, type AuditSink, type Decider, type Decision, type DecisionRecord, type IncidentQueue, type IncidentRecord, type IncidentTrigger, type Lease, type Outbox, type ProposedAction, type ReceiptReader, type SpecialistRunner, type TaskOutcome, type TaskQueue, type TaskRecord, type TaskRequest } from "./ports.js";

export { type Clock, RealClock, VirtualClock } from "./clock.js";
export { propagateEvent, type EventPropagationDeps, type WorldStateReader, type IncidentWriter, type IncidentEventLifecycle } from "./event-propagation.js";

export type StoreOutcome = "stored" | "duplicate" | "out_of_order";

export interface EventKeys {
  /** Full source id, for exact redeliveries: "vendor-email:evt-001-v2". Null when the source gave no id. */
  dedupeKey: string | null;
  /** Shared by every revision of one source event: "vendor-email:evt-001". Null when the source gave no id. */
  seriesKey: string | null;
}

/**
 * Event storage interface. Actual implementation in @pactline/db.
 *
 * The duplicate check, the version comparison and the write are one operation: two overlapping deliveries must
 * not both be accepted, and an older revision must not land after a newer one. A database implementation does
 * this in one transaction (a unique index on dedupeKey plus a lock on the series), not as separate calls.
 */
export interface EventStore {
  storeIfNew(event: NormalizedEvent, keys: EventKeys): Promise<StoreOutcome>;
  /**
   * Record the incident a newly stored event belongs to (ANC-98), resolved from the incident, PO line or offer it
   * names, never from correlation_id. Leaves the event unlinked when that is missing, contradictory or ambiguous.
   * Optional: a store without it keeps no links.
   */
  linkIncident?(event: NormalizedEvent): Promise<string | null>;
}

/** A stored event whose incident trigger has not yet succeeded, and how many times it has failed. */
export interface PendingTrigger {
  readonly event: NormalizedEvent;
  readonly attempts: number;
}

/**
 * An event store that also records, in the same write as each stored event, that the event's incident trigger
 * has not run yet (due now). The mark is cleared only after the trigger succeeds. A failed trigger is deferred
 * with backoff, so it is retried by the redelivery of that event and by later ticks without ever holding back the
 * triggers of other events. Required when the runtime has an onEvent trigger.
 */
export interface TriggerLog {
  /** Pending triggers due at `now`, earliest due first. */
  pendingTriggers(now: Date, limit: number): Promise<PendingTrigger[]>;
  /** The event's trigger if it is still pending, due or not. */
  pendingTrigger(eventId: string): Promise<PendingTrigger | null>;
  markTriggered(eventId: string, now: Date): Promise<void>;
  /** Record a failed attempt and when the trigger is next due. */
  deferTrigger(eventId: string, attempts: number, dueAt: Date): Promise<void>;
}

const TRIGGER_LOG_METHODS = ["pendingTriggers", "pendingTrigger", "markTriggered", "deferTrigger"] as const;
const isTriggerLog = (store: EventStore): store is EventStore & TriggerLog =>
  TRIGGER_LOG_METHODS.every((m) => typeof (store as Partial<TriggerLog>)[m] === "function");

/** Longest wait between retries of a failing trigger. */
const MAX_TRIGGER_BACKOFF_MS = 6 * 3_600_000;

/** In-process store. Atomic because nothing awaits between the check and the write. For tests and local runs. */
export class MemoryEventStore implements EventStore, TriggerLog {
  readonly events: NormalizedEvent[] = [];
  private readonly seen = new Set<string>();
  private readonly latestVersion = new Map<string, number>();
  private readonly untriggered = new Map<string, { attempts: number; due: Date; seq: number }>();
  private seq = 0;

  constructor(private readonly clock: () => Date = () => new Date(0)) {}

  async pendingTriggers(now: Date, limit: number): Promise<PendingTrigger[]> {
    return this.events
      .flatMap((event) => {
        const mark = this.untriggered.get(event.event_id);
        return mark && mark.due <= now ? [{ event, mark }] : [];
      })
      .sort((a, b) => a.mark.due.getTime() - b.mark.due.getTime() || a.mark.seq - b.mark.seq)
      .slice(0, limit)
      .map(({ event, mark }) => ({ event, attempts: mark.attempts }));
  }

  async pendingTrigger(eventId: string): Promise<PendingTrigger | null> {
    const mark = this.untriggered.get(eventId);
    const event = mark && this.events.find((e) => e.event_id === eventId);
    return mark && event ? { event, attempts: mark.attempts } : null;
  }

  async markTriggered(eventId: string): Promise<void> {
    this.untriggered.delete(eventId);
  }

  async deferTrigger(eventId: string, attempts: number, dueAt: Date): Promise<void> {
    const mark = this.untriggered.get(eventId);
    if (mark) this.untriggered.set(eventId, { ...mark, attempts, due: dueAt });
  }

  async storeIfNew(event: NormalizedEvent, { dedupeKey, seriesKey }: EventKeys): Promise<StoreOutcome> {
    if (dedupeKey && this.seen.has(dedupeKey)) return "duplicate";
    if (seriesKey && event.source_version !== null) {
      const latest = this.latestVersion.get(seriesKey);
      if (latest !== undefined && event.source_version <= latest) return "out_of_order";
      this.latestVersion.set(seriesKey, event.source_version);
    }
    if (dedupeKey) this.seen.add(dedupeKey);
    this.events.push(event);
    this.untriggered.set(event.event_id, { attempts: 0, due: this.clock(), seq: this.seq++ });
    return "stored";
  }
}

/**
 * Result of event ingestion
 */
export interface IngestionResult {
  success: boolean;
  event_id: string;
  action?: string;
  warning?: string;
  duplicate?: boolean;
  out_of_order?: boolean;
  error?: string;
}

export interface SchedulerPolicy {
  leaseMs: number;
  batchSize: number;
  /** Follow-ups sent in one status before the incident escalates. */
  maxFollowUps: number;
  /** Consecutive reviews without a valid decision before the incident escalates. */
  maxReviewFailures: number;
  maxTaskAttempts: number;
  retryDelayMs: number;
  escalationOwner: string;
  escalationReviewMs: number;
}

export const DEFAULT_SCHEDULER_POLICY: SchedulerPolicy = {
  leaseMs: 600_000,
  batchSize: 10,
  maxFollowUps: 3,
  maxReviewFailures: 3,
  maxTaskAttempts: 3,
  retryDelayMs: 5 * 60_000,
  escalationOwner: "PROCUREMENT_MANAGER",
  escalationReviewMs: 4 * 3_600_000,
};

export interface SchedulerDeps {
  /** Lease owner recorded on every claim. Unique per process. */
  workerId: string;
  incidents: IncidentQueue;
  tasks: TaskQueue;
  outbox: Outbox;
  receipts: ReceiptReader;
  audit: AuditSink;
  decide: Decider;
  runTask: SpecialistRunner;
  /** Incident rules run on each newly stored event. Without it ingestEvent only stores. */
  onEvent?: IncidentTrigger;
  policy?: Partial<SchedulerPolicy>;
}

/**
 * Incident Runtime
 *
 * Manages the incident lifecycle through four stateless ticks:
 * - ingestEvent: normalize + write event, trigger incident rules
 * - tickIncidents: advance open incidents (dispatch operator decisions)
 * - tickTasks: collect completed specialist task results
 * - tickOutbox: flush pending action_receipts via ExecutionGateway
 */
export class IncidentRuntime {
  private readonly policy: SchedulerPolicy;

  constructor(
    private readonly clock: Clock,
    private readonly eventStore: EventStore,
    private readonly scheduler: SchedulerDeps | null = null,
    private readonly propagation: EventPropagationDeps | null = null,
  ) {
    this.policy = { ...DEFAULT_SCHEDULER_POLICY, ...scheduler?.policy };
    if (scheduler?.onEvent && !isTriggerLog(eventStore)) throw new Error("An onEvent trigger needs an event store that keeps a TriggerLog");
    // One owner for incident creation: with an onEvent trigger, propagation only records world facts (forecast,
    // vendor commitment) and the trigger opens or wakes the PO line's incident.
    this.propagationDeps = propagation && scheduler?.onEvent ? { ...propagation, incidents: undefined } : propagation;
  }

  private readonly propagationDeps: EventPropagationDeps | null;

  /**
   * Ingest a normalized event
   *
   * Phase 2D responsibilities:
   * - Deduplicate by (source, source_event_id)
   * - Handle out-of-order events by source_version
   * - Store event in append-only log
   * - Link the stored event to the incident it belongs to, when the event store keeps links
   * - Run pending incident triggers (open an incident, or make an open one due), this event's included
   * - If configured, propagate a newly stored event (EventPropagationDeps) first, so a failed trigger cannot skip it.
   *   With an onEvent trigger, propagation records world facts only; the trigger alone opens or wakes incidents.
   *
   * The event is stored with its trigger marked pending in one write. This event's trigger runs first; a failure
   * leaves the mark with a backoff, is reported as an ingestion failure, and is retried by the event's redelivery
   * (a duplicate included) and by later ticks until it succeeds. Other due triggers run after it.
   */
  async ingestEvent(event: NormalizedEvent): Promise<IngestionResult> {
    try {
      const validationError = validateEventTimestampOrder(event.occurred_at, event.received_at) ?? EventNormalizer.validatePayload(event);
      if (validationError) return { success: false, event_id: event.event_id, error: validationError };

      const outcome = await this.eventStore.storeIfNew(event, {
        dedupeKey: EventNormalizer.getDeduplicationKey(event),
        seriesKey: EventNormalizer.getSeriesKey(event),
      });
      if (outcome === "out_of_order") return { success: true, event_id: event.event_id, out_of_order: true };

      // Propagation (forecast and vendor commitment writes) runs for a newly stored event before the incident
      // triggers, so a failed trigger can never skip it, and the trigger assesses against the updated forecast.
      let propagationAction: string | undefined;
      let propagationWarning: string | undefined;
      if (outcome === "stored" && this.propagationDeps) {
        const propagationResult = await propagateEvent(event, this.propagationDeps);
        if (!propagationResult.success) {
          console.error(`[IncidentRuntime] Event propagation failed for ${event.event_id}:`, propagationResult.error);
          return {
            success: false,
            event_id: event.event_id,
            error: propagationResult.error ?? "Event propagation failed",
          };
        }
        propagationAction = propagationResult.action;
        if (propagationResult.action === "approval_refused") propagationWarning = propagationResult.error;
      }

      // After propagation, so a delay links to the incident it just opened. An incident a later trigger opens is
      // still found through its trigger_event_id.
      if (outcome === "stored") await this.eventStore.linkIncident?.(event);

      const failed = await this.runPendingTriggers(event.event_id);
      if (failed) return { success: false, event_id: event.event_id, ...(outcome === "duplicate" ? { duplicate: true } : {}), error: `Incident trigger failed: ${failed.error}` };
      if (outcome === "duplicate") return { success: true, event_id: event.event_id, duplicate: true };

      return {
        success: true,
        event_id: event.event_id,
        ...(propagationAction ? { action: propagationAction } : {}),
        ...(propagationWarning ? { warning: propagationWarning } : {}),
      };
    } catch (err) {
      return {
        success: false,
        event_id: event.event_id,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * Review every due incident (next_review_at <= now) this worker can lease. The decider runs outside any
   * transaction; its decision is checked against the state machine and invariant 8, then committed only if the
   * lease is still held and the row unchanged. The commit records the decided actions with the incident update;
   * they reach the gateway through the drain, which first picks up any a crashed worker committed but never queued.
   */
  async tickIncidents(): Promise<number> {
    const s = this.requireScheduler();
    await this.runPendingTriggers();
    await this.drainActions(s);
    const reviewed = await this.oneAtATime(() => s.incidents.claimDue(s.workerId, this.clock.now(), this.policy.leaseMs, 1), (lease) => this.review(s, lease));
    await this.drainActions(s);
    return reviewed;
  }

  /**
   * Run claimed specialist tasks. A result answered against drifted revisions, or committed after the lease was
   * lost, is kept for audit only.
   */
  async tickTasks(): Promise<number> {
    const s = this.requireScheduler();
    return this.oneAtATime(() => s.tasks.claim(s.workerId, this.clock.now(), this.policy.leaseMs, 1), (lease) => this.runTask(s, lease));
  }

  /** Dispatch queued actions. The gateway leases each receipt and reconciles a stranded one before any retry. */
  async tickOutbox(): Promise<void> {
    await this.requireScheduler().outbox.tickOutbox(this.policy.batchSize);
  }

  /**
   * A human's explicit acknowledgement of refused handoffs (keyed by action_id) and UNCERTAIN or FAILED receipts
   * (keyed by receipt_id:status, so a receipt that worsens is a new issue), so later reviews stop escalating on them. Throws, recording nothing, unless every key
   * is a current issue of the incident.
   */
  async acknowledgeIssues(incidentId: IncidentId, issueKeys: readonly string[], actor: string): Promise<void> {
    const s = this.requireScheduler();
    const keys = [...new Set(issueKeys)];
    if (keys.length === 0) throw new Error("No issues to acknowledge");
    if (!actor.trim()) throw new Error("Acknowledgement requires an actor");
    const known = new Set((await this.issues(s, incidentId)).map((i) => i.key));
    const unknown = keys.filter((k) => !known.has(k));
    if (unknown.length > 0) throw new Error(`Not issues of ${incidentId}: ${unknown.join(", ")}`);
    await s.incidents.acknowledgeIssues(incidentId, keys, actor, this.clock.now());
    await this.audit(s, "ISSUE_ACKNOWLEDGED", incidentId, `${actor} acknowledged ${keys.join(", ")}`);
  }

  /**
   * Claim and run up to batchSize items, each leased only when its turn comes so no lease runs out in a queue.
   * A lost lease means this worker has fallen behind; it stops claiming and leaves the rest to other workers.
   */
  private async oneAtATime<T>(claim: () => Promise<Lease<T>[]>, run: (lease: Lease<T>) => Promise<boolean>): Promise<number> {
    let claimed = 0;
    while (claimed < this.policy.batchSize) {
      const [lease] = await claim();
      if (!lease) break;
      claimed++;
      if (!(await run(lease))) break;
    }
    return claimed;
  }

  /**
   * Run `first`'s trigger if it is still pending, then up to a batch of other due triggers, earliest due first.
   * A mark is cleared only on success; a failure is deferred with exponential backoff (retryDelayMs doubling, at
   * most 6 h), so failing events never hold back the others. Triggers are idempotent per event, so two workers
   * retrying the same event is harmless. Returns `first`'s failure, if any.
   */
  private async runPendingTriggers(first?: string): Promise<{ error: string } | null> {
    const trigger = this.scheduler?.onEvent;
    const log = this.eventStore;
    if (!trigger || !isTriggerLog(log)) return null;
    const attempt = async ({ event, attempts }: PendingTrigger): Promise<string | null> => {
      const now = this.clock.now();
      try {
        await trigger(event, now);
        await log.markTriggered(event.event_id, now);
        return null;
      } catch (err) {
        const backoff = Math.min(this.policy.retryDelayMs * 2 ** Math.min(attempts, 20), MAX_TRIGGER_BACKOFF_MS);
        await log.deferTrigger(event.event_id, attempts + 1, new Date(now.getTime() + backoff));
        await this.audit(this.scheduler!, "TRIGGER_FAILED", event.event_id, `Attempt ${attempts + 1}: ${errorMessage(err)}`);
        return errorMessage(err);
      }
    };
    const own = first ? await log.pendingTrigger(first) : null;
    const ownError = own ? await attempt(own) : null;
    for (const pending of await log.pendingTriggers(this.clock.now(), this.policy.batchSize)) {
      if (pending.event.event_id !== first) await attempt(pending);
    }
    return ownError === null ? null : { error: ownError };
  }

  private requireScheduler(): SchedulerDeps {
    if (!this.scheduler) throw new Error("IncidentRuntime was built without scheduler dependencies");
    return this.scheduler;
  }

  /** False when the lease was lost before the commit. */
  private async review(s: SchedulerDeps, lease: Lease<IncidentRecord>): Promise<boolean> {
    const incident = lease.row;
    const now = this.clock.now();
    let plan: Plan;
    const acknowledged = new Set(await s.incidents.acknowledgedIssues(incident.id));
    const unresolved = (await this.issues(s, incident.id)).filter((i) => !acknowledged.has(i.key)).map((i) => i.detail);
    if (unresolved.length > 0 && !HELD.includes(incident.status)) {
      plan = this.escalate(incident, now, unresolved[0]!);
    } else {
      try {
        plan = this.plan(incident, lease.version, await s.decide(structuredClone(incident), now), now);
      } catch (err) {
        plan = this.failure(incident, now, `Decider failed: ${errorMessage(err)}`);
      }
      plan = await this.preauthorize(s, incident, plan, now);
    }

    let outcome = await s.incidents.commit(lease, this.clock.now(), plan.next, plan.actions, plan.tasks, plan.records);
    if (outcome === "APPROVAL_INVALID" || outcome === "REQUEST_INVALID") {
      const reason = outcome === "APPROVAL_INVALID"
        ? `Approval behind ${incident.status} -> ${plan.next.status} no longer valid at commit`
        : `Approval request for ${incident.status} -> ${plan.next.status} could not be made decidable`;
      plan = this.failure(incident, this.clock.now(), reason);
      outcome = await s.incidents.commit(lease, this.clock.now(), plan.next, plan.actions, plan.tasks, plan.records);
    }
    if (outcome !== "COMMITTED") {
      await this.audit(s, "STALE_COMMIT", incident.id, `Lease ${lease.token} lost before commit; decision discarded`);
      return false;
    }
    for (const [kind, detail] of plan.notes) await this.audit(s, kind, incident.id, detail);
    return true;
  }

  /** Everything about the incident's actions that needs a human, acknowledged or not. */
  private async issues(s: SchedulerDeps, incidentId: IncidentId): Promise<Array<{ key: string; detail: string }>> {
    return [
      ...(await s.receipts.unresolved(incidentId)).map((r) => ({ key: `${r.receipt_id}:${r.status}`, detail: `Action ${r.action_type} is ${r.status}: ${r.error ?? "no detail"}` })),
      ...(await s.incidents.refusedActions(incidentId)).map((r) => ({ key: r.action_id, detail: `Action ${r.action_type} refused at handoff: ${r.error}` })),
    ];
  }

  /**
   * Hand committed actions to the gateway until none are pending. Safe to repeat and to run from several workers:
   * action_ids are deterministic, so a second enqueue of the same action returns the existing receipt.
   */
  private async drainActions(s: SchedulerDeps): Promise<void> {
    for (;;) {
      const pending = await s.incidents.pendingActions(this.policy.batchSize);
      for (const action of pending) {
        const queued = await s.outbox.enqueue(action);
        const handoff = { receipt_id: queued.receipt_id ?? null, error: queued.authorized ? null : (queued.error ?? "Rejected") };
        const first = await s.incidents.markHandedOff(action.action_id, this.clock.now(), handoff);
        if (first && handoff.error) await this.audit(s, "ACTION_REJECTED", action.incident_id ?? action.action_id, `${action.action_id}: ${handoff.error}`);
      }
      if (pending.length < this.policy.batchSize) return;
    }
  }

  private plan(incident: IncidentRecord, version: number, decision: Decision, now: Date): Plan {
    const next = ((): Plan | string => {
      switch (decision.kind) {
        case "HOLD":
          return {
            ...keep({ ...incident, failures: 0, next_review_at: decision.next_review_at, next_action: decision.next_action ?? incident.next_action }),
            tasks: this.toTasks(incident, version, decision.tasks, now),
            records: decision.records ?? [],
          };
        case "FOLLOW_UP": {
          if (incident.follow_ups >= this.policy.maxFollowUps) {
            return this.escalate(incident, now, `Supplier silent after ${incident.follow_ups} follow-ups`);
          }
          const n = incident.follow_ups + 1;
          return {
            next: { ...incident, failures: 0, follow_ups: n, next_review_at: decision.next_review_at, next_action: incident.next_action ?? "Await supplier response" },
            actions: [this.toProposal(incident, `v${version + 1}:follow-up:${n}`, decision.action)],
            tasks: [],
            records: decision.records ?? [],
            notes: [],
          };
        }
        case "TRANSITION": {
          const { request } = decision;
          const result = IncidentStateMachine.transition({ ...incident, version }, request, now);
          if (!result.success) return result.error ?? "Transition rejected";
          return {
            next: {
              ...incident,
              status: request.to,
              owner: request.owner ?? incident.owner,
              next_action: request.next_action ?? null,
              blocker: request.blocker ?? null,
              next_review_at: request.next_review_at ?? null,
              follow_ups: 0,
              failures: 0,
            },
            actions: (decision.actions ?? []).map((a, i) => this.toProposal(incident, `v${version + 1}:${i}`, a)),
            tasks: this.toTasks(incident, version, decision.tasks, now),
            records: decision.records ?? [],
            notes: [],
          };
        }
      }
    })();
    if (typeof next === "string") return this.failure(incident, now, `Rejected decision: ${next}`);
    const reviewAt = next.next.next_review_at;
    if (next.next.status !== "CLOSED" && reviewAt && reviewAt.getTime() <= now.getTime()) {
      return this.failure(incident, now, "Rejected decision: next review must be after the current review");
    }
    const violation = IncidentStateMachine.validateInvariant8(next.next);
    return violation ? this.failure(incident, now, `Rejected decision: ${violation}`) : next;
  }

  /** Advisory gateway check before commit, so a denied action escalates now instead of being dropped later. */
  private async preauthorize(s: SchedulerDeps, incident: IncidentRecord, plan: Plan, now: Date): Promise<Plan> {
    for (const action of plan.actions) {
      const auth = await s.outbox.authorize(action);
      if (!auth.authorized) return this.escalate(incident, now, `Action ${action.action_type} denied: ${auth.escalation_reason ?? auth.error}`);
    }
    return plan;
  }

  /** A review that produced nothing usable. Retried after a delay, escalated once the budget is spent. */
  private failure(incident: IncidentRecord, now: Date, reason: string): Plan {
    const failures = incident.failures + 1;
    if (failures >= this.policy.maxReviewFailures) return this.escalate(incident, now, `${failures} failed reviews; last: ${reason}`);
    return { ...keep({ ...incident, failures, next_review_at: this.after(now, this.policy.retryDelayMs) }), notes: [["DECISION_REJECTED", reason]] };
  }

  /** Hand the incident to a human: ESCALATED where the state machine allows it, else BLOCKED, else annotate in place. */
  private escalate(incident: IncidentRecord, now: Date, blocker: string): Plan {
    const status: IncidentStatus = (["ESCALATED", "BLOCKED"] as const).find((to) => IncidentStateMachine.isValidTransition(incident.status, to)) ?? incident.status;
    return {
      next: { ...incident, status, owner: this.policy.escalationOwner, blocker, next_review_at: this.after(now, this.policy.escalationReviewMs), follow_ups: 0, failures: 0 },
      actions: [],
      tasks: [],
      records: [],
      notes: [["ESCALATED", blocker]],
    };
  }

  private toProposal(incident: IncidentRecord, suffix: string, action: ProposedAction): ActionProposal {
    return { ...action, action_id: `${incident.id}:${suffix}`, incident_id: incident.id };
  }

  /** Ids derive from the version the commit creates, so a review retried after a lost lease dispatches nothing twice. */
  private toTasks(incident: IncidentRecord, version: number, requests: readonly TaskRequest[] | undefined, now: Date): TaskRecord[] {
    return (requests ?? []).map((r, i) => ({
      id: `${incident.id}:v${version + 1}:task:${i}:${r.specialist}` as TaskId,
      incident_id: incident.id,
      specialist: r.specialist,
      input: structuredClone(r.input),
      pin: { ...r.pin },
      subject_id: r.subject_id ?? null,
      objective: r.objective ?? null,
      evidence_refs: r.evidence_refs ? [...r.evidence_refs] : null,
      status: "QUEUED",
      attempts: 0,
      available_at: now,
      result: null,
      error: null,
    }));
  }

  /** False when the lease was lost before the completion. */
  private async runTask(s: SchedulerDeps, lease: Lease<TaskRecord>): Promise<boolean> {
    const task = lease.row;
    const retryOrFail = (error: string): TaskOutcome =>
      task.attempts >= this.policy.maxTaskAttempts
        ? { kind: "FAILED", error: `${task.attempts} attempts; last: ${error}` }
        : { kind: "RETRY", error, retry_at: this.after(this.clock.now(), this.policy.retryDelayMs) };

    let outcome: TaskOutcome;
    if (task.attempts > this.policy.maxTaskAttempts) {
      outcome = { kind: "FAILED", error: `Retry budget spent after ${task.attempts - 1} attempts` };
    } else {
      try {
        const result = await s.runTask(structuredClone(task));
        const conflict = result.status === "ERROR" ? null : pinConflict(result.input_versions, task.pin);
        if (result.status === "ERROR") outcome = retryOrFail("Specialist returned ERROR");
        else if (conflict) outcome = { kind: "STALE", result, reason: `Specialist read other revisions than the task pin: ${conflict}` };
        else outcome = { kind: "RESULT", result };
      } catch (err) {
        outcome = retryOrFail(errorMessage(err));
      }
    }

    const status = await s.tasks.complete(lease, this.clock.now(), outcome);
    if (status === "LEASE_LOST") await this.audit(s, "STALE_COMMIT", task.id, `Lease ${lease.token} lost; ${outcome.kind} discarded`);
    else if (status === "STALE") await this.audit(s, "STALE_TASK_RESULT", task.id, "Result kept for audit; input revisions drifted");
    return status !== "LEASE_LOST";
  }

  private audit(s: SchedulerDeps, kind: AuditKind, subjectId: string, detail: string): Promise<void> {
    return s.audit.record({ at: this.clock.now(), worker: s.workerId, kind, subject_id: subjectId, detail });
  }

  private after(now: Date, ms: number): Date {
    return new Date(now.getTime() + ms);
  }
}

/** Statuses already waiting on a human; an unresolved receipt does not re-escalate them. */
const HELD: readonly IncidentStatus[] = ["ESCALATED", "BLOCKED"];

interface Plan {
  next: IncidentRecord;
  actions: ActionProposal[];
  tasks: TaskRecord[];
  records: DecisionRecord[];
  notes: Array<[AuditKind, string]>;
}

const keep = (next: IncidentRecord): Plan => ({ next, actions: [], tasks: [], records: [], notes: [] });

const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));
