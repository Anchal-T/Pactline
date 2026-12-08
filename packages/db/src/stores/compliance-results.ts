import { and, desc, eq, inArray } from "drizzle-orm";
import type { DB } from "../client.js";
import { complianceFindings, productConfigurations, requirementSets, requirements } from "../schema/engineering.js";

/*
 * ANC-97: S3 (spec_submittal_compliance) verdicts as compliance_findings rows. The specialist only reads; its
 * result envelope becomes durable here, in deterministic runtime code, inside the caller's transaction.
 */

export const COMPLIANCE_SPECIALIST = "spec_submittal_compliance";
/** The runtime's role name for S3, as stored on specialist_tasks. */
export const COMPLIANCE_ROLE = "S3_COMPLIANCE";

type Verdict = "PASS" | "FAIL" | "UNKNOWN" | "NOT_APPLICABLE";
const VERDICTS: readonly string[] = ["PASS", "FAIL", "UNKNOWN", "NOT_APPLICABLE"];

export interface ComplianceFindingRecord {
  requirementSetId: string;
  requirementSetRevision: number;
  requirementId: string;
  productConfigId: string;
  productConfigRevision: number;
  evaluatorVersion: string;
  result: Verdict;
  mandatory: boolean;
  observed: Record<string, unknown> | null;
  explanation: string;
  evidenceRefs: string[];
}

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
const nonEmpty = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";

/** S3 reports the set and configuration revision numbers; the runner files them under `S3_COMPLIANCE.<key>`. */
function revision(versions: Record<string, unknown>, key: string): number | null {
  const raw = versions[`${COMPLIANCE_ROLE}.${key}`] ?? versions[key];
  const value = typeof raw === "number" ? raw : nonEmpty(raw) && /^\d+$/.test(raw) ? Number(raw) : NaN;
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

/**
 * The findings one S3 result envelope records: one per check, pinned to the requirement set and configuration
 * revisions S3 read, citing the spec clause and submittal sources it used. Empty for anything that is not a usable
 * S3 result (another specialist, ERROR, no checks, or revisions it did not report), so nothing is recorded unpinned.
 * A PASS without a citation is recorded as UNKNOWN.
 */
export function complianceFindingRecords(envelope: unknown): ComplianceFindingRecord[] {
  const env = record(envelope);
  if (!env || env.specialist !== COMPLIANCE_SPECIALIST || env.status === "ERROR") return [];
  const result = record(env.result);
  const versions = record(env.input_versions) ?? {};
  const setRevision = revision(versions, "requirement_rev");
  const configRevision = revision(versions, "config_rev");
  if (!result || !nonEmpty(result.requirement_set_id) || !nonEmpty(result.product_config_id)) return [];
  if (setRevision === null || configRevision === null || !Array.isArray(result.checks)) return [];
  const evaluatorVersion = `${COMPLIANCE_SPECIALIST}@${nonEmpty(env.version) ? env.version : "unknown"}`;

  return result.checks.flatMap((raw): ComplianceFindingRecord[] => {
    const check = record(raw);
    if (!check || !nonEmpty(check.requirement_id) || typeof check.mandatory !== "boolean") return [];
    const refs = [check.spec_ref, ...(Array.isArray(check.submittal_refs) ? check.submittal_refs : [])].filter(nonEmpty);
    const evidenceRefs = [...new Set(refs)];
    const verdict = nonEmpty(check.verdict) && VERDICTS.includes(check.verdict) ? (check.verdict as Verdict) : "UNKNOWN";
    const uncited = verdict === "PASS" && evidenceRefs.length === 0;
    const observed = Object.fromEntries(
      (["measured", "required", "margin", "unit"] as const).flatMap((key) => (check[key] === undefined ? [] : [[key, check[key]]])),
    );
    return [{
      requirementSetId: result.requirement_set_id as string,
      requirementSetRevision: setRevision,
      requirementId: check.requirement_id,
      productConfigId: result.product_config_id as string,
      productConfigRevision: configRevision,
      evaluatorVersion,
      result: uncited ? "UNKNOWN" : verdict,
      mandatory: check.mandatory,
      observed: Object.keys(observed).length ? observed : null,
      explanation: uncited
        ? "The PASS has no cited evidence, so it is recorded as UNKNOWN"
        : nonEmpty(check.explanation) ? check.explanation : "No explanation recorded",
      evidenceRefs,
    }];
  });
}

type Tx = Parameters<Parameters<DB["transaction"]>[0]>[0];
type StoredFinding = Pick<ComplianceFindingRecord, "requirementId" | "result" | "explanation" | "evidenceRefs" | "observed">;

const sameJson = (left: unknown, right: unknown): boolean => {
  const sorted = (value: unknown): unknown => Array.isArray(value) ? value.map(sorted)
    : record(value) ? Object.fromEntries(Object.keys(value as object).sort().map((key) => [key, sorted((value as Record<string, unknown>)[key])]))
      : value;
  return JSON.stringify(sorted(left ?? null)) === JSON.stringify(sorted(right ?? null));
};

/**
 * True when the latest stored finding for every record's requirement already says the same thing: verdict,
 * explanation, citations and measurement. `stored` is newest first. ANC-101: a re-run over changed evidence (a
 * newly located citation, say) differs here even though no revision moved, so it is recorded.
 */
export function findingsUnchanged(stored: readonly StoredFinding[], records: readonly ComplianceFindingRecord[]): boolean {
  const latest = new Map<string, StoredFinding>();
  for (const row of stored) if (!latest.has(row.requirementId)) latest.set(row.requirementId, row);
  return records.every((r) => {
    const held = latest.get(r.requirementId);
    return held !== undefined && held.result === r.result && held.explanation === r.explanation
      && sameJson(held.evidenceRefs, r.evidenceRefs) && sameJson(held.observed, r.observed);
  });
}

/**
 * Inserts the records whose requirement set and configuration revisions are still current, and whose requirement
 * belongs to that set. A record for a revision that has since moved on is dropped, never filed as current.
 * With `skipUnchanged`, nothing is inserted when the latest findings for the same (set revision, configuration
 * revision, evaluator version) already match the records (see findingsUnchanged).
 * Returns the number of rows inserted.
 */
export async function insertComplianceFindings(
  tx: Tx | DB,
  records: readonly ComplianceFindingRecord[],
  opts: { skipUnchanged?: boolean } = {},
): Promise<number> {
  const first = records[0];
  if (!first) return 0;
  // One envelope names one set and one configuration; anything else is not a single S3 result.
  if (records.some((r) => r.requirementSetId !== first.requirementSetId || r.productConfigId !== first.productConfigId
    || r.requirementSetRevision !== first.requirementSetRevision || r.productConfigRevision !== first.productConfigRevision
    || r.evaluatorVersion !== first.evaluatorVersion)) {
    throw new Error("Compliance findings must come from one requirement set and configuration revision");
  }
  const [set] = await tx.select({ revision: requirementSets.revision }).from(requirementSets)
    .where(eq(requirementSets.id, first.requirementSetId)).for("share");
  const [config] = await tx.select({ revision: productConfigurations.revision }).from(productConfigurations)
    .where(eq(productConfigurations.id, first.productConfigId)).for("share");
  if (set?.revision !== first.requirementSetRevision || config?.revision !== first.productConfigRevision) return 0;
  if (opts.skipUnchanged) {
    const stored = await tx.select({
      requirementId: complianceFindings.requirementId,
      result: complianceFindings.result,
      explanation: complianceFindings.explanation,
      evidenceRefs: complianceFindings.evidenceRefs,
      observed: complianceFindings.observed,
    }).from(complianceFindings).where(and(
      eq(complianceFindings.requirementSetId, first.requirementSetId),
      eq(complianceFindings.requirementSetRevision, first.requirementSetRevision),
      eq(complianceFindings.productConfigId, first.productConfigId),
      eq(complianceFindings.productConfigRevision, first.productConfigRevision),
      eq(complianceFindings.evaluatorVersion, first.evaluatorVersion),
    )).orderBy(desc(complianceFindings.createdAt), desc(complianceFindings.id));
    if (findingsUnchanged(stored as StoredFinding[], records)) return 0;
  }
  const known = new Set((await tx.select({ id: requirements.id }).from(requirements).where(and(
    eq(requirements.requirementSetId, first.requirementSetId),
    inArray(requirements.id, records.map((r) => r.requirementId)),
  ))).map((row) => row.id));
  const rows = records.filter((r) => known.has(r.requirementId));
  if (rows.length === 0) return 0;
  await tx.insert(complianceFindings).values(rows.map((r) => ({ ...r, reviewStatus: "UNREVIEWED" })));
  return rows.length;
}
