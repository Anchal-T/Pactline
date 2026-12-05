import { and, desc, eq, sql } from "drizzle-orm";
import type { DB } from "../client.js";
import { approvals, incidentDecisionRecords, subjectRevisions } from "../schema/index.js";

export const OPERATOR_PLAN_APPROVAL_SCOPE = "operator_plan_approval:";
/** Roles a person can hold when deciding in the approval queue; the operator cannot approve its own plan. */
const APPROVER_ROLES: readonly unknown[] = ["PROCUREMENT_MANAGER", "ENGINEER_OF_RECORD", "PROJECT_MANAGER"];
/** A scope names what is being approved; the queue shows it, so keep it a short identifier. */
const SCOPE_IDENTIFIER = /^[a-z][a-z0-9_]{0,63}$/;
const PIN_COLUMNS = {
  requirement_rev: "requirementRev",
  config_rev: "configRev",
  offer_rev: "offerRev",
  plan_rev: "planRev",
  schedule_rev: "scheduleRev",
} as const;
type RevisionVector = Pick<typeof subjectRevisions.$inferSelect, (typeof PIN_COLUMNS)[keyof typeof PIN_COLUMNS]>;
const PIN_KEYS = Object.keys(PIN_COLUMNS) as Array<keyof typeof PIN_COLUMNS>;

export function operatorApprovalId(recordId: string): string {
  return `operator-request:${recordId}`;
}

export function operatorApprovalExpiry(
  body: Record<string, unknown>,
  incidentId: string,
  subjectId: string,
  revisions: RevisionVector,
  now: Date,
): Date | null {
  const expiry = typeof body.expires_at === "string" ? new Date(body.expires_at) : null;
  if (body.incident_id !== incidentId || body.subject_id !== subjectId ||
      typeof body.scope !== "string" || !SCOPE_IDENTIFIER.test(body.scope) || !APPROVER_ROLES.includes(body.required_role) ||
      !expiry || !Number.isFinite(expiry.getTime()) || expiry <= now ||
      !body.pins || typeof body.pins !== "object" || Array.isArray(body.pins)) return null;
  const pins = body.pins as Record<string, unknown>;
  return Object.keys(pins).every((key) => Object.hasOwn(PIN_COLUMNS, key) && (pins[key] === undefined || typeof pins[key] === "string")) &&
    PIN_KEYS.every((key) => (pins[key] ?? null) === revisions[PIN_COLUMNS[key]]) ? expiry : null;
}

/** Resolve only the latest request for this incident, with its exact current pins and human decision. */
export async function currentOperatorApproval(db: Pick<DB, "select">, incidentId: string, subjectId: string, now: Date) {
  const [row] = await db.select({ request: incidentDecisionRecords.body, approval: approvals, revisions: subjectRevisions })
    .from(incidentDecisionRecords)
    .innerJoin(subjectRevisions, eq(subjectRevisions.subjectId, subjectId))
    .leftJoin(approvals, eq(approvals.id, sql<string>`'operator-request:' || ${incidentDecisionRecords.recordId}`))
    .where(and(eq(incidentDecisionRecords.incidentId, incidentId), eq(incidentDecisionRecords.kind, "APPROVAL_REQUEST")))
    .orderBy(desc(incidentDecisionRecords.recordedAt), desc(incidentDecisionRecords.recordId))
    .limit(1);
  if (!row?.approval) return null;
  const { approval, request, revisions } = row;
  const expiry = operatorApprovalExpiry(request, incidentId, subjectId, revisions, now);
  if (!expiry || approval.expiresAt?.getTime() !== expiry.getTime() || approval.invalidatedAt ||
      approval.incidentId !== incidentId || approval.subjectId !== subjectId ||
      approval.scope !== `${OPERATOR_PLAN_APPROVAL_SCOPE}${request.scope}` || approval.requiredRole !== request.required_role ||
      approval.actionClass !== "DRAFT" || PIN_KEYS.some((key) => approval[PIN_COLUMNS[key]] !== revisions[PIN_COLUMNS[key]])) return null;
  if (approval.outcome === "GRANTED" && (approval.decision !== "APPROVED" || approval.grantedRole !== approval.requiredRole ||
      !approval.grantedAt || approval.grantedAt > now)) return null;
  return approval;
}
