// GET /api/compliance/:packageId — compliance matrix for one equipment package (checklist 4E).
// Rows = requirements of the package's approved requirement set; columns = product configurations with findings
// against that set. A missing finding is UNKNOWN, never PASS. A PASS without an evidence reference is UNKNOWN.
// With DATABASE_URL: the recorded findings (RECORDED). Without: the real CentrifugalPumpModule run over the sandbox
// reference in ../compliance-fixture.ts (SANDBOX_FIXTURE).
import { Hono } from "hono";
import { eq } from "drizzle-orm";
import { complianceFindings, EngineeringRepo, getDb } from "@pactline/db";
import { asId, type EvidenceSourceId, type PackageId, type ProductConfigId, type RequirementSetId } from "@pactline/domain";
import { sandboxComplianceInput } from "../compliance-fixture.js";

export const complianceRoute = new Hono();

export type MatrixSource = "RECORDED" | "SANDBOX_FIXTURE";
export type MatrixResult = "PASS" | "FAIL" | "UNKNOWN" | "NOT_APPLICABLE";
export type ColumnStatus = "COMPLIANT" | "INCOMPLETE" | "NON_COMPLIANT";

const RESULTS: readonly MatrixResult[] = ["PASS", "FAIL", "UNKNOWN", "NOT_APPLICABLE"];

export interface MatrixRequirement {
  id: string;
  code: string;
  kind: string;
  mandatory: boolean;
  target: string | null;
  evidenceNeeded: string | null;
}

export interface MatrixCandidate {
  id: string;
  manufacturer: string;
  model: string;
  family: string | null;
}

export interface MatrixFinding {
  requirementId: string;
  productConfigId: string;
  requirementSetRevision: number;
  result: string;
  observed: unknown;
  explanation: string;
  evidenceRefs: readonly unknown[];
  reviewStatus: string | null;
  createdAt: Date;
}

/** A stored evidence source. `locator` is the stored JSON: page, bbox and section are read when present. */
export interface MatrixEvidence {
  id: string;
  title: string | null;
  uri: string | null;
  locator: unknown;
  trustTier: string | null;
}

export interface ComplianceMatrixInput {
  packageId: string;
  source: MatrixSource;
  requirementSet: { id: string; revision: number; status: string | null };
  requirements: MatrixRequirement[];
  candidates: MatrixCandidate[];
  findings: MatrixFinding[];
  evidence: MatrixEvidence[];
}

export interface MatrixEvidenceRef {
  ref_id: string;
  title: string | null;
  /** Null when no source document is linked; the viewer must say so instead of offering a link. */
  uri: string | null;
  page: number | null;
  bbox: [number, number, number, number] | null;
  section: string | null;
  trust_tier: string | null;
}

export interface MatrixCell {
  result: MatrixResult;
  observed: unknown;
  explanation: string;
  review_status: string | null;
  evidence: MatrixEvidenceRef[];
}

export interface ComplianceMatrixView {
  package_id: string;
  source: MatrixSource;
  requirement_set: { id: string; revision: number; status: string | null };
  columns: Array<{
    product_config_id: string;
    manufacturer: string;
    model: string;
    family: string | null;
    status: ColumnStatus;
    counts: Record<MatrixResult, number>;
  }>;
  rows: Array<{
    requirement_id: string;
    code: string;
    kind: string;
    mandatory: boolean;
    target: string | null;
    evidence_needed: string | null;
    /** Keyed by product_config_id; every column has a cell. */
    cells: Record<string, MatrixCell>;
  }>;
}

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function locatorFields(locator: unknown): Pick<MatrixEvidenceRef, "page" | "bbox" | "section"> {
  const o = typeof locator === "object" && locator !== null ? (locator as Record<string, unknown>) : {};
  const page = typeof o.page === "number" && Number.isInteger(o.page) && o.page > 0 ? o.page : null;
  const bbox =
    Array.isArray(o.bbox) && o.bbox.length === 4 && o.bbox.every((n) => typeof n === "number" && Number.isFinite(n))
      ? (o.bbox as [number, number, number, number])
      : null;
  const section = typeof o.section === "string" && o.section.trim() !== "" ? o.section : null;
  return { page, bbox, section };
}

function evidenceRefFor(refId: string, byId: Map<string, MatrixEvidence>): MatrixEvidenceRef {
  const source = byId.get(refId);
  if (!source) return { ref_id: refId, title: null, uri: null, page: null, bbox: null, section: null, trust_tier: null };
  return {
    ref_id: refId,
    title: source.title,
    uri: source.uri,
    ...locatorFields(source.locator),
    trust_tier: source.trustTier,
  };
}

function cellFor(finding: MatrixFinding | undefined, byId: Map<string, MatrixEvidence>): MatrixCell {
  if (!finding) {
    return { result: "UNKNOWN", observed: null, explanation: "No finding recorded", review_status: null, evidence: [] };
  }
  const refIds = finding.evidenceRefs.filter((ref): ref is string => typeof ref === "string" && ref.trim() !== "");
  const evidence = refIds.map((id) => evidenceRefFor(id, byId));
  const base = { observed: finding.observed ?? null, explanation: finding.explanation, review_status: finding.reviewStatus, evidence };
  if (!(RESULTS as readonly string[]).includes(finding.result)) {
    return { ...base, result: "UNKNOWN", explanation: `Recorded result "${finding.result}" is not a known verdict` };
  }
  if (finding.result === "PASS" && refIds.length === 0) {
    return { ...base, result: "UNKNOWN", explanation: "Recorded PASS has no evidence reference, so it is not accepted as PASS" };
  }
  return { ...base, result: finding.result as MatrixResult };
}

/** Pure: builds the matrix from already-loaded rows. Deterministic ordering: rows by code, columns by manufacturer, model, id. */
export function buildComplianceMatrix(input: ComplianceMatrixInput): ComplianceMatrixView {
  const { requirementSet } = input;
  const byId = new Map(input.evidence.map((source) => [source.id, source]));

  // The latest finding wins per (requirement, configuration), and only findings against the current set revision count.
  const latest = new Map<string, MatrixFinding>();
  for (const finding of input.findings) {
    if (finding.requirementSetRevision !== requirementSet.revision) continue;
    const key = `${finding.requirementId}\u0000${finding.productConfigId}`;
    const held = latest.get(key);
    if (!held || held.createdAt.getTime() < finding.createdAt.getTime()) latest.set(key, finding);
  }

  const candidates = [...input.candidates].sort((a, b) =>
    byText(a.manufacturer, b.manufacturer) || byText(a.model, b.model) || byText(a.id, b.id),
  );
  const requirements = [...input.requirements].sort((a, b) => byText(a.code, b.code) || byText(a.id, b.id));

  const rows = requirements.map((requirement) => {
    const cells: Record<string, MatrixCell> = {};
    for (const candidate of candidates) {
      cells[candidate.id] = cellFor(latest.get(`${requirement.id}\u0000${candidate.id}`), byId);
    }
    return {
      requirement_id: requirement.id,
      code: requirement.code,
      kind: requirement.kind,
      mandatory: requirement.mandatory,
      target: requirement.target,
      evidence_needed: requirement.evidenceNeeded,
      cells,
    };
  });

  const columns = candidates.map((candidate) => {
    const counts: Record<MatrixResult, number> = { PASS: 0, FAIL: 0, UNKNOWN: 0, NOT_APPLICABLE: 0 };
    let mandatoryFail = false;
    let mandatoryUnknown = false;
    for (const row of rows) {
      const cell = row.cells[candidate.id]!;
      counts[cell.result] += 1;
      if (row.mandatory && cell.result === "FAIL") mandatoryFail = true;
      if (row.mandatory && cell.result === "UNKNOWN") mandatoryUnknown = true;
    }
    // Same rule as the equipment module's overallStatus: a mandatory FAIL beats an unknown.
    const status: ColumnStatus = mandatoryFail ? "NON_COMPLIANT" : mandatoryUnknown ? "INCOMPLETE" : "COMPLIANT";
    return {
      product_config_id: candidate.id,
      manufacturer: candidate.manufacturer,
      model: candidate.model,
      family: candidate.family,
      status,
      counts,
    };
  });

  return {
    package_id: input.packageId,
    source: input.source,
    requirement_set: { id: requirementSet.id, revision: requirementSet.revision, status: requirementSet.status },
    columns,
    rows,
  };
}

complianceRoute.get("/:packageId", async (c) => {
  const packageId = c.req.param("packageId");

  if (!process.env.DATABASE_URL) {
    const input = sandboxComplianceInput(packageId);
    if (!input) return c.json({ error: "No compliance matrix has been recorded for this package" }, 404);
    return c.json(buildComplianceMatrix(input));
  }

  const repo = new EngineeringRepo(getDb());
  const set = await repo.getActiveRequirementSet(packageId as PackageId);
  if (!set) return c.json({ error: "No compliance matrix has been recorded for this package" }, 404);

  const setId = set.id as RequirementSetId;
  const [requirementRows, findingRows] = await Promise.all([
    repo.listRequirements(setId),
    getDb().select().from(complianceFindings).where(eq(complianceFindings.requirementSetId, setId)),
  ]);

  const configIds = [...new Set(findingRows.map((row) => row.productConfigId))];
  const configs = await Promise.all(configIds.map((id) => repo.getProductConfiguration(asId<ProductConfigId>(id))));
  const candidates: MatrixCandidate[] = configs.flatMap((config) =>
    config ? [{ id: config.id, manufacturer: config.manufacturer, model: config.model, family: config.family ?? null }] : [],
  );

  const refIds = [...new Set(findingRows.flatMap((row) => row.evidenceRefs.filter((ref): ref is string => typeof ref === "string")))];
  const sources = await Promise.all(refIds.map((id) => repo.getEvidenceSource(asId<EvidenceSourceId>(id))));
  const evidence: MatrixEvidence[] = sources.flatMap((source) =>
    source
      ? [{ id: source.id, title: source.title ?? source.documentName ?? null, uri: source.uri ?? null, locator: source.locator, trustTier: source.trustTier }]
      : [],
  );

  return c.json(
    buildComplianceMatrix({
      packageId,
      source: "RECORDED",
      requirementSet: { id: set.id, revision: set.revision, status: set.status },
      requirements: requirementRows.map((row) => ({
        id: row.id,
        code: row.code,
        kind: row.kind,
        mandatory: row.mandatory,
        target: describeTarget(row.predicate),
        evidenceNeeded: row.evidenceNeeded ?? null,
      })),
      candidates,
      findings: findingRows.map((row) => ({
        requirementId: row.requirementId,
        productConfigId: row.productConfigId,
        requirementSetRevision: row.requirementSetRevision,
        result: row.result,
        observed: row.observed,
        explanation: row.explanation,
        evidenceRefs: row.evidenceRefs,
        reviewStatus: row.reviewStatus,
        createdAt: row.createdAt,
      })),
      evidence,
    }),
  );
});

/** The stored predicate's target as text, e.g. "≥ 80 ft". Only the legacy {field, operator, value, unit} shape is read. */
function describeTarget(predicate: Record<string, unknown>): string | null {
  const { operator, value, unit } = predicate;
  const symbol = operator === "EQ" ? "=" : operator === "GTE" ? "≥" : operator === "LTE" ? "≤" : null;
  if (!symbol || (typeof value !== "number" && typeof value !== "string")) return null;
  return `${symbol} ${value}${typeof unit === "string" && unit ? ` ${unit}` : ""}`;
}
