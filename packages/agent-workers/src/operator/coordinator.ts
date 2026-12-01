import { canonicalJson, type SourceRef, type SpecialistResult } from "@pactline/domain";
import type { ActionProposal, AuthorizationResult, ExecutionGateway } from "@pactline/execution-gateway";
import type {
  CitationVerifierOutput,
  ConflictCard,
  GenericJobPlan,
  OperatorSpecialist,
  RegisteredJobTool,
} from "./types.js";

export interface ParallelDispatchTask {
  readonly task_id: string;
  readonly specialist: OperatorSpecialist;
  readonly input: unknown;
  readonly pin: Record<string, unknown>;
}

export interface ParallelDispatchResult {
  readonly completed: readonly {
    readonly task_id: string;
    readonly specialist: OperatorSpecialist;
    readonly result: SpecialistResult;
  }[];
  readonly failed: readonly {
    readonly task_id: string;
    readonly specialist: OperatorSpecialist;
    readonly error: string;
  }[];
  readonly conflicts: readonly ConflictCard[];
}

export type SpecialistInvoker = (task: ParallelDispatchTask) => Promise<SpecialistResult>;

/**
 * Dispatch independent specialist tasks (e.g. S1 || S2 || S4) in parallel with bounded concurrency,
 * collect results, and automatically surface cross-specialist assertion conflicts.
 */
export async function dispatchParallelSpecialists(
  tasks: readonly ParallelDispatchTask[],
  invoke: SpecialistInvoker,
  options: { maxConcurrency?: number } = {},
): Promise<ParallelDispatchResult> {
  const maxConcurrency = Math.max(1, options.maxConcurrency ?? 4);
  const completed: { task_id: string; specialist: OperatorSpecialist; result: SpecialistResult }[] = [];
  const failed: { task_id: string; specialist: OperatorSpecialist; error: string }[] = [];

  for (let i = 0; i < tasks.length; i += maxConcurrency) {
    const batch = tasks.slice(i, i + maxConcurrency);
    const settled = await Promise.allSettled(
      batch.map(async (task) => {
        const result = await invoke(task);
        return { task, result };
      }),
    );

    for (let j = 0; j < settled.length; j++) {
      const outcome = settled[j]!;
      const task = batch[j]!;
      if (outcome.status === "fulfilled") {
        completed.push({
          task_id: task.task_id,
          specialist: task.specialist,
          result: outcome.value.result,
        });
      } else {
        failed.push({
          task_id: task.task_id,
          specialist: task.specialist,
          error: outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason),
        });
      }
    }
  }

  const conflicts = detectDisagreements(completed);
  return { completed, failed, conflicts };
}

/**
 * Join specialist `assertions[]` on `claim_key` and raise a `ConflictCard` with both citations
 * whenever two specialists assert different values for the same claim.
 */
export function detectDisagreements(
  results: readonly { readonly specialist: string; readonly result: SpecialistResult }[],
): ConflictCard[] {
  type Entry = {
    specialist: string;
    assertion: NonNullable<SpecialistResult["assertions"]>[number];
    ref: SourceRef | undefined;
  };
  const byClaim = new Map<string, Entry[]>();

  for (const item of results) {
    const refMap = new Map(item.result.evidence.map((e) => [e.ref_id, e]));
    for (const assertion of item.result.assertions ?? []) {
      const list = byClaim.get(assertion.claim_key) ?? [];
      list.push({
        specialist: item.specialist,
        assertion,
        ref: assertion.refs[0] ? refMap.get(assertion.refs[0]) : undefined,
      });
      byClaim.set(assertion.claim_key, list);
    }
  }

  const conflicts: ConflictCard[] = [];
  for (const [claimKey, entries] of byClaim.entries()) {
    if (entries.length < 2) continue;
    const first = entries[0]!;
    for (let i = 1; i < entries.length; i++) {
      const other = entries[i]!;
      if (canonicalJson(first.assertion.value) !== canonicalJson(other.assertion.value)) {
        if (!first.ref || !other.ref) continue;
        conflicts.push({
          conflict_id: `conflict-${claimKey}-${first.specialist}-${other.specialist}`,
          claim_key: claimKey,
          left_specialist: first.specialist,
          right_specialist: other.specialist,
          left_assertion: first.assertion,
          right_assertion: other.assertion,
          left_ref: first.ref,
          right_ref: other.ref,
          summary: `${first.specialist} (${JSON.stringify(first.assertion.value)}) vs ${other.specialist} (${JSON.stringify(other.assertion.value)}) on ${claimKey}`,
        });
      }
    }
  }

  return conflicts;
}

export type CitationVerifier = (card: ConflictCard) => Promise<CitationVerifierOutput>;

/**
 * Run a citation-only verifier on a ConflictCard.
 * Refuses any winning_ref_id that is not one of the two cited evidence refs on the card.
 */
export async function verifyDisagreementWithCitations(
  card: ConflictCard,
  verifier: CitationVerifier,
): Promise<CitationVerifierOutput> {
  const verdict = await verifier(card);
  const allowedRefs = new Set([card.left_ref.ref_id, card.right_ref.ref_id]);
  if (verdict.status === "RESOLVED") {
    if (!verdict.winning_ref_id || !allowedRefs.has(verdict.winning_ref_id)) {
      return {
        status: "UNRESOLVED",
        rationale: `Verifier cited invalid ref_id (${verdict.winning_ref_id ?? "none"}); escalating to human`,
        requires_human: true,
      };
    }
  }
  return verdict;
}

export interface JobStepExecution {
  readonly step_id: string;
  readonly tool_name: string;
  readonly action_class: RegisteredJobTool["action_class"];
  readonly status: "EXECUTED" | "ENQUEUED" | "REFUSED";
  readonly output?: unknown;
  readonly authorization?: AuthorizationResult;
  readonly error?: string;
}

/**
 * Generic job planner execution (`pactline_run_job`) over the tool registry.
 * Enforces `ActionClass` boundaries via `ExecutionGateway`:
 * - `READ` / `DRAFT` tools execute locally if handler provided (and are checked against gateway rules).
 * - `EXTERNAL_WRITE` / `BINDING` tools MUST pass `ExecutionGateway.enqueue` (RBAC, approval pins, taint).
 */
export async function executePlannedJob(params: {
  plan: GenericJobPlan;
  tools: ReadonlyMap<string, RegisteredJobTool>;
  gateway: Pick<ExecutionGateway, "authorize" | "enqueue">;
  actor: string;
  subjectId: string;
  incidentId?: string;
  approvalId?: string;
}): Promise<{
  goal: string;
  completed: boolean;
  steps: readonly JobStepExecution[];
}> {
  const results: JobStepExecution[] = [];

  for (const step of params.plan.steps) {
    const tool = params.tools.get(step.tool_name);
    if (!tool) {
      results.push({
        step_id: step.step_id,
        tool_name: step.tool_name,
        action_class: "READ",
        status: "REFUSED",
        error: `Unknown tool in registry: ${step.tool_name}`,
      });
      continue;
    }

    const proposal: ActionProposal = {
      action_id: `job-${step.step_id}`,
      action_type: tool.action_type,
      incident_id: params.incidentId ?? null,
      subject_id: params.subjectId,
      actor: params.actor,
      reason: step.reason,
      arguments: step.arguments,
      tainted_arguments: step.tainted_arguments,
      approval_id: params.approvalId,
      recipient: step.recipient,
      template_id: step.template_id,
    };

    if (tool.action_class === "READ" || tool.action_class === "DRAFT") {
      const auth = await params.gateway.authorize(proposal);
      if (!auth.authorized) {
        results.push({
          step_id: step.step_id,
          tool_name: step.tool_name,
          action_class: tool.action_class,
          status: "REFUSED",
          authorization: auth,
          error: auth.error ?? "Gateway refused READ/DRAFT step",
        });
        continue;
      }
      const output = tool.executeReadOrDraft ? await tool.executeReadOrDraft(step.arguments) : null;
      results.push({
        step_id: step.step_id,
        tool_name: step.tool_name,
        action_class: tool.action_class,
        status: "EXECUTED",
        authorization: auth,
        output,
      });
    } else {
      // EXTERNAL_WRITE and BINDING MUST go through ExecutionGateway.enqueue
      const auth = await params.gateway.enqueue(proposal);
      results.push({
        step_id: step.step_id,
        tool_name: step.tool_name,
        action_class: tool.action_class,
        status: auth.authorized ? "ENQUEUED" : "REFUSED",
        authorization: auth,
        error: auth.error ?? undefined,
      });
    }
  }

  return {
    goal: params.plan.goal,
    completed: results.every((r) => r.status !== "REFUSED"),
    steps: results,
  };
}
