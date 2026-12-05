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
  /** The configuration's current revision; only findings recorded against it count. */
  revision: number;
}

export interface MatrixFinding {
  /** Stable identity; the tie-break when two findings for one cell share a timestamp. */
  id: string;
  requirementId: string;
  productConfigId: string;
  productConfigRevision: number;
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
const cellKey = (requirementId: string, productConfigId: string) => `${requirementId}\u0000${productConfigId}`;

/** True when `a` is the later finding: createdAt first, then the larger id. Total order, so ties are stable. */
function isLater(a: MatrixFinding, b: MatrixFinding): boolean {
  const time = a.createdAt.getTime() - b.createdAt.getTime();
  return time !== 0 ? time > 0 : byText(a.id, b.id) > 0;
}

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

/** The stored source fields the matrix reads. */
export interface EvidenceLookupRow {
  title: string | null;
  documentName: string | null;
  uri: string | null;
  locator: unknown;
  trustTier: string | null;
}

/**
 * Resolves each evidence ref to its stored source. A ref that is not found under its own id is retried as `doc-<ref>`,
 * the compliance loader's fallback for seeded documents. The result keeps the ref the finding stored as its id.
 */
export async function loadMatrixEvidence(
  refIds: readonly string[],
  lookup: (id: string) => Promise<EvidenceLookupRow | null | undefined>,
): Promise<MatrixEvidence[]> {
  const found = await Promise.all(refIds.map(async (id): Promise<MatrixEvidence | null> => {
    const source = (await lookup(id)) ?? (id.startsWith("doc-") ? null : await lookup(`doc-${id}`));
    return source
      ? { id, title: source.title ?? source.documentName ?? null, uri: source.uri ?? null, locator: source.locator, trustTier: source.trustTier }
      : null;
  }));
  return found.filter((source): source is MatrixEvidence => source !== null);
}

/** Only web links are offered. A stored URI with another scheme (javascript:, data:, file:) is dropped, not rendered. */
export function safeHttpUri(uri: string | null | undefined): string | null {
  if (!uri) return null;
  try {
    const { protocol } = new URL(uri);
    return protocol === "https:" || protocol === "http:" ? uri : null;
  } catch {
    return null;
  }
}

function evidenceRefFor(refId: string, byId: Map<string, MatrixEvidence>): MatrixEvidenceRef {
  const source = byId.get(refId);
  if (!source) return { ref_id: refId, title: null, uri: null, page: null, bbox: null, section: null, trust_tier: null };
  return {
    ref_id: refId,
    title: source.title,
    uri: safeHttpUri(source.uri),
    ...locatorFields(source.locator),
    trust_tier: source.trustTier,
  };
}

function cellFor(finding: MatrixFinding | undefined, staleOnly: boolean, byId: Map<string, MatrixEvidence>): MatrixCell {
  if (!finding) {
    const explanation = staleOnly
      ? "No finding recorded for the current configuration revision"
      : "No finding recorded";
    return { result: "UNKNOWN", observed: null, explanation, review_status: null, evidence: [] };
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

  const candidates = [...input.candidates].sort((a, b) =>
    byText(a.manufacturer, b.manufacturer) || byText(a.model, b.model) || byText(a.id, b.id),
  );
  const requirements = [...input.requirements].sort((a, b) => byText(a.code, b.code) || byText(a.id, b.id));
  const currentRevision = new Map(candidates.map((candidate) => [candidate.id, candidate.revision]));

  // Per (requirement, configuration): only findings against the current set and configuration revisions count,
  // and the latest one wins. Ties on createdAt go to the larger finding id, so input order never changes the result.
  const latest = new Map<string, MatrixFinding>();
  const staleCells = new Set<string>();
  for (const finding of input.findings) {
    if (finding.requirementSetRevision !== requirementSet.revision) continue;
    const key = cellKey(finding.requirementId, finding.productConfigId);
    if (finding.productConfigRevision !== currentRevision.get(finding.productConfigId)) {
      staleCells.add(key);
      continue;
    }
    const held = latest.get(key);
    if (!held || isLater(finding, held)) latest.set(key, finding);
  }

  const rows = requirements.map((requirement) => {
    const cells: Record<string, MatrixCell> = {};
    for (const candidate of candidates) {
      const key = cellKey(requirement.id, candidate.id);
      cells[candidate.id] = cellFor(latest.get(key), staleCells.has(key) && !latest.has(key), byId);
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
    config
      ? [{ id: config.id, manufacturer: config.manufacturer, model: config.model, family: config.family ?? null, revision: config.revision }]
      : [],
  );

  // Evidence refs may name a document under its `doc-` id (the compliance loader's fallback). The ref the finding
  // stores is kept as the id, so the response matches what was recorded.
  const refIds = [...new Set(findingRows.flatMap((row) => row.evidenceRefs.filter((ref): ref is string => typeof ref === "string")))];
  const evidence = await loadMatrixEvidence(refIds, (id) => repo.getEvidenceSource(asId<EvidenceSourceId>(id)));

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
        target: describeTarget(row.kind, row.predicate),
        evidenceNeeded: row.evidenceNeeded ?? null,
      })),
      candidates,
      findings: findingRows.map((row) => ({
        id: row.id,
        requirementId: row.requirementId,
        productConfigId: row.productConfigId,
        productConfigRevision: row.productConfigRevision,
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

const SYMBOL: Record<string, string> = { EQ: "=", GTE: "≥", LTE: "≤" };

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const text = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";

/**
 * The rule's limit as text, e.g. "≥ 80 ft" or "≥ 24.4 m at 13.6 m³/h". Handles the legacy {field, operator, value, unit}
 * shape and the typed shapes the compliance loader accepts (NUMERIC, STRING_MATCH, BOOLEAN, HEAD_AT_FLOW,
 * EFFICIENCY_AT_DUTY, NPSH_MARGIN, MOTOR_SUPPLY), selected by the row's kind. Null when a required limit is missing.
 */
export function describeTarget(kind: string, predicate: Record<string, unknown>): string | null {
  if (text(predicate.field)) return describeLegacy(predicate);
  switch (kind) {
    case "NUMERIC": {
      const unit = text(predicate.unit) ? ` ${predicate.unit}` : "";
      const comparison = predicate.comparison as Record<string, unknown> | undefined;
      if (!comparison) return null;
      if (comparison.op === "RANGE" && finite(comparison.min) && finite(comparison.max)) {
        return `${comparison.min}–${comparison.max}${unit}`;
      }
      const symbol = typeof comparison.op === "string" ? SYMBOL[comparison.op] : undefined;
      return symbol && finite(comparison.value) ? `${symbol} ${comparison.value}${unit}` : null;
    }
    case "STRING_MATCH":
      return Array.isArray(predicate.oneOf) && predicate.oneOf.length > 0 && predicate.oneOf.every(text)
        ? `one of ${predicate.oneOf.join(", ")}`
        : null;
    case "BOOLEAN":
      return typeof predicate.expected === "boolean" ? `= ${predicate.expected}` : null;
    case "HEAD_AT_FLOW": {
      if (!finite(predicate.minHeadM) || !finite(predicate.flowM3h)) return null;
      const tolerance = finite(predicate.tolerancePct) && predicate.tolerancePct > 0 ? ` (${predicate.tolerancePct}% tolerance)` : "";
      return `≥ ${predicate.minHeadM} m at ${predicate.flowM3h} m³/h${tolerance}`;
    }
    case "EFFICIENCY_AT_DUTY": {
      if (!finite(predicate.minEfficiencyPct) || !finite(predicate.flowM3h)) return null;
      const basis = predicate.basis === "WIRE_TO_WATER" ? "wire-to-water" : "pump";
      return `≥ ${predicate.minEfficiencyPct}% ${basis} at ${predicate.flowM3h} m³/h`;
    }
    case "NPSH_MARGIN":
      return finite(predicate.minMarginM) && finite(predicate.flowM3h)
        ? `margin ≥ ${predicate.minMarginM} m at ${predicate.flowM3h} m³/h`
        : null;
    case "MOTOR_SUPPLY":
      return finite(predicate.phases) && finite(predicate.voltageV) && finite(predicate.frequencyHz) && text(predicate.minEfficiencyClass)
        ? `${predicate.phases}-phase ${predicate.voltageV} V ${predicate.frequencyHz} Hz, ${predicate.minEfficiencyClass} or better`
        : null;
    default:
      return null;
  }
}

function describeLegacy(predicate: Record<string, unknown>): string | null {
  const { operator, value, unit } = predicate;
  const symbol = typeof operator === "string" ? SYMBOL[operator] : undefined;
  if (!symbol || (!finite(value) && !text(value))) return null;
  return `${symbol} ${value}${text(unit) ? ` ${unit}` : ""}`;
}
