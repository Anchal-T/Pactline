// GET /api/recovery/:incidentId/options — the recovery planner's (S6) comparison for one incident.
// With DATABASE_URL: the latest recorded S6 result for the incident (read-only; the API never re-runs or edits it).
// Without: the real planner over the sandbox fixture in ../recovery-fixture.ts.
import { Hono } from "hono";
import { and, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { getDb, specialistTasks } from "@pactline/db";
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
  task: { task_id: string; status: "COMPLETED" | "STALE"; completed_at: string | null } | null;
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
    taskId: specialistTasks.taskId, status: specialistTasks.status,
    completedAt: specialistTasks.completedAt, resultEnvelope: specialistTasks.resultEnvelope,
  }).from(specialistTasks).where(and(
    eq(specialistTasks.incidentId, incidentId),
    eq(specialistTasks.role, "S6_RECOVERY_PLANNER"),
    inArray(specialistTasks.status, ["COMPLETED", "STALE"]),
    isNotNull(specialistTasks.resultEnvelope),
  )).orderBy(sql`${specialistTasks.completedAt} DESC NULLS LAST`, desc(specialistTasks.createdAt)).limit(1);
  if (!row) return c.json({ error: "No recovery plan has been recorded for this incident" }, 404);

  const parsed = envelopeSchema.safeParse(row.resultEnvelope);
  if (!parsed.success) return c.json({ error: "The recorded recovery plan does not match the current schema" }, 502);
  return c.json(view(parsed.data, "RECORDED", {
    task_id: row.taskId, status: row.status as "COMPLETED" | "STALE", completed_at: row.completedAt?.toISOString() ?? null,
  }));
});
