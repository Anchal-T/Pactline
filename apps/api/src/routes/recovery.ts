// GET /api/recovery/:incidentId/options — the recovery planner's (S6) comparison for one incident.
// With DATABASE_URL: the latest recorded S6 result for the incident (read-only; the API never re-runs or edits it).
// Without: the real planner over the sandbox fixture in ../recovery-fixture.ts.
import { Hono } from "hono";
import { and, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { getDb, specialistTasks, subjectRevisions } from "@pactline/db";
import { RecoveryPlanSchema, type RecoveryPlan } from "@pactline/agent-workers";
import { specialistResultSchema, type SpecialistResult } from "@pactline/domain";
import { SANDBOX_INCIDENT_ID, sandboxRecoveryPlan } from "../recovery-fixture.js";

export const recoveryRoute = new Hono();

const envelopeSchema = specialistResultSchema(RecoveryPlanSchema);

export interface RecoveryOptionsView {
  incident_id: string;
  /** RECORDED: a specialist task result from the database. SANDBOX_FIXTURE: synthetic inputs, real planner. */
  source: "RECORDED" | "SANDBOX_FIXTURE";
  /** STALE means the incident's inputs changed after the run: show it for audit, never act on it without a re-run. */
  task: { task_id: string; status: "COMPLETED" | "STALE"; completed_at: string | null; stale_reason: string | null } | null;
  generated_at: string;
  review_status: SpecialistResult["status"];
  handoff_question: string | null;
  assumptions: string[];
  input_versions: SpecialistResult["input_versions"];
  evidence: Array<{ ref_id: string; title: string; trust_tier: string }>;
  plan: RecoveryPlan;
}

function view(envelope: SpecialistResult<RecoveryPlan>, source: RecoveryOptionsView["source"], task: RecoveryOptionsView["task"]): RecoveryOptionsView {
  return {
    incident_id: envelope.result.incident_id, source, task,
    generated_at: envelope.generated_at, review_status: envelope.status,
    handoff_question: envelope.handoff?.question ?? null, assumptions: envelope.assumptions, input_versions: envelope.input_versions,
    evidence: envelope.evidence.map(({ ref_id, title, trust_tier }) => ({ ref_id, title, trust_tier })),
    plan: envelope.result,
  };
}

recoveryRoute.get("/:incidentId/options", async (c) => {
  const incidentId = c.req.param("incidentId");

  if (!process.env.DATABASE_URL) {
    if (incidentId !== SANDBOX_INCIDENT_ID) return c.json({ error: "No recovery plan has been recorded for this incident" }, 404);
    return c.json(view(await sandboxRecoveryPlan(), "SANDBOX_FIXTURE", null));
  }

  const [row] = await getDb().select({
    taskId: specialistTasks.taskId, status: specialistTasks.status, completedAt: specialistTasks.completedAt,
    resultEnvelope: specialistTasks.resultEnvelope, statePin: specialistTasks.statePin, pinSubjectId: specialistTasks.pinSubjectId, error: specialistTasks.error,
  }).from(specialistTasks).where(and(
    eq(specialistTasks.incidentId, incidentId),
    eq(specialistTasks.role, "S6_RECOVERY_PLANNER"),
    inArray(specialistTasks.status, ["COMPLETED", "STALE"]),
    isNotNull(specialistTasks.resultEnvelope),
  )).orderBy(sql`${specialistTasks.completedAt} DESC NULLS LAST`, desc(specialistTasks.createdAt)).limit(1);
  if (!row) return c.json({ error: "No recovery plan has been recorded for this incident" }, 404);

  const parsed = envelopeSchema.safeParse(row.resultEnvelope);
  if (!parsed.success) return c.json({ error: "The recorded recovery plan does not match the current schema" }, 502);

  // A task stays COMPLETED after later revisions (the store checks its pin only when it finishes), so re-check now:
  // a plan built on a superseded offer, requirement, plan or schedule is audit-only until the planner re-runs.
  const drift = row.status === "COMPLETED"
    ? await pinDrift(row.statePin, row.pinSubjectId)
    : (row.error ?? "The incident's revisions changed before this run finished");
  return c.json(view(parsed.data, "RECORDED", {
    task_id: row.taskId, status: drift ? "STALE" : "COMPLETED", completed_at: row.completedAt?.toISOString() ?? null, stale_reason: drift,
  }));
});

const PIN_COLUMNS = { requirement_rev: "requirementRev", config_rev: "configRev", offer_rev: "offerRev", plan_rev: "planRev", schedule_rev: "scheduleRev" } as const;

/** The task store's rule (PostgresTaskQueue.pinDrift): null while every pinned revision is current; unverifiable counts as drifted. */
async function pinDrift(pin: Record<string, unknown>, subjectId: string | null): Promise<string | null> {
  if (!subjectId) return "The run's pin names no subject to verify against";
  const [current] = await getDb().select().from(subjectRevisions).where(eq(subjectRevisions.subjectId, subjectId)).limit(1);
  if (!current) return `No current revisions for ${subjectId}`;
  for (const [key, value] of Object.entries(pin)) {
    if (value === undefined) continue;
    if (!(key in PIN_COLUMNS)) return `Pinned ${key} is not a tracked revision`;
    const held = current[PIN_COLUMNS[key as keyof typeof PIN_COLUMNS]];
    if (held !== String(value)) return `Planned against ${key} ${String(value)}; current is ${held ?? "none"}`;
  }
  return null;
}
