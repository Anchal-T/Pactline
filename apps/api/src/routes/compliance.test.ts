import { describe, expect, it } from "vitest";
import { sandboxComplianceInput, SANDBOX_PACKAGE_ID } from "../compliance-fixture.js";
import {
  buildComplianceMatrix,
  describeTarget,
  loadMatrixEvidence,
  safeHttpUri,
  type ComplianceMatrixInput,
  type EvidenceLookupRow,
  type MatrixCandidate,
  type MatrixFinding,
  type MatrixRequirement,
} from "./compliance.js";

const RECORDED_AT = new Date("2026-12-01T00:00:00Z");

const requirement = (id: string, overrides: Partial<MatrixRequirement> = {}): MatrixRequirement => ({
  id, code: id, kind: "NUMERIC", mandatory: true, target: "≥ 1", evidenceNeeded: null, ...overrides,
});

const candidate = (id: string, manufacturer: string, model = "M-1", revision = 1): MatrixCandidate => ({
  id, manufacturer, model, family: null, revision,
});

const finding = (requirementId: string, productConfigId: string, overrides: Partial<MatrixFinding> = {}): MatrixFinding => ({
  id: `f-${requirementId}-${productConfigId}-${overrides.createdAt?.toISOString() ?? "base"}`,
  requirementId, productConfigId, productConfigRevision: 1, requirementSetRevision: 1, result: "PASS", observed: 12,
  explanation: "checked", evidenceRefs: ["ev-1"], reviewStatus: "UNREVIEWED", createdAt: RECORDED_AT, ...overrides,
});

const input = (overrides: Partial<ComplianceMatrixInput> = {}): ComplianceMatrixInput => ({
  packageId: "pkg-1",
  source: "RECORDED",
  requirementSet: { id: "rs-1", revision: 1, status: "APPROVED" },
  requirements: [requirement("req-head"), requirement("req-motor", { mandatory: false })],
  candidates: [candidate("cfg-b", "Beta"), candidate("cfg-a", "Alpha")],
  findings: [],
  evidence: [{ id: "ev-1", title: "Curve", uri: "https://example.test/curve.pdf", locator: { page: 2, bbox: [1, 2, 3, 4] }, trustTier: "primary" }],
  ...overrides,
});

describe("buildComplianceMatrix", () => {
  it("treats a requirement with no recorded finding as UNKNOWN, never PASS", () => {
    const view = buildComplianceMatrix(input({
      findings: [finding("req-head", "cfg-a")],
    }));
    const motor = view.rows.find((row) => row.requirement_id === "req-motor")!;
    expect(motor.cells["cfg-a"]).toMatchObject({ result: "UNKNOWN", explanation: "No finding recorded", evidence: [] });
    expect(motor.cells["cfg-b"]!.result).toBe("UNKNOWN");
    expect(view.rows.find((row) => row.requirement_id === "req-head")!.cells["cfg-b"]!.result).toBe("UNKNOWN");
  });

  it("does not accept a PASS that has no evidence reference", () => {
    const view = buildComplianceMatrix(input({
      findings: [finding("req-head", "cfg-a", { evidenceRefs: [] })],
    }));
    expect(view.rows[0]!.cells["cfg-a"]!.result).toBe("UNKNOWN");
  });

  it("flags a mandatory FAIL and marks the column NON_COMPLIANT", () => {
    const view = buildComplianceMatrix(input({
      findings: [finding("req-head", "cfg-a", { result: "FAIL", observed: 11.2 })],
    }));
    const alpha = view.columns.find((column) => column.product_config_id === "cfg-a")!;
    expect(alpha.status).toBe("NON_COMPLIANT");
    expect(alpha.counts.FAIL).toBe(1);
    expect(view.rows[0]!.cells["cfg-a"]).toMatchObject({ result: "FAIL", observed: 11.2 });
  });

  it("does not let an optional FAIL block compliance", () => {
    const view = buildComplianceMatrix(input({
      findings: [
        finding("req-head", "cfg-a"),
        finding("req-motor", "cfg-a", { result: "FAIL" }),
      ],
    }));
    const alpha = view.columns.find((column) => column.product_config_id === "cfg-a")!;
    expect(alpha.status).toBe("COMPLIANT");
  });

  it("marks a column INCOMPLETE when a mandatory requirement is unknown", () => {
    const view = buildComplianceMatrix(input({ findings: [finding("req-motor", "cfg-a")] }));
    expect(view.columns.find((column) => column.product_config_id === "cfg-a")!.status).toBe("INCOMPLETE");
  });

  it("orders candidates and rows deterministically regardless of input order", () => {
    const forward = buildComplianceMatrix(input());
    const reversed = buildComplianceMatrix(input({
      candidates: [candidate("cfg-a", "Alpha"), candidate("cfg-b", "Beta")].reverse(),
      requirements: [requirement("req-motor", { mandatory: false }), requirement("req-head")],
    }));
    expect(forward.columns.map((column) => column.product_config_id)).toEqual(["cfg-a", "cfg-b"]);
    expect(forward.rows.map((row) => row.requirement_id)).toEqual(["req-head", "req-motor"]);
    expect(reversed).toEqual(forward);
  });

  it("uses the latest finding per cell and ignores findings from another requirement-set revision", () => {
    const view = buildComplianceMatrix(input({
      findings: [
        finding("req-head", "cfg-a", { result: "FAIL", createdAt: new Date("2026-11-01T00:00:00Z") }),
        finding("req-head", "cfg-a", { result: "PASS", createdAt: new Date("2026-12-02T00:00:00Z") }),
        finding("req-motor", "cfg-a", { result: "FAIL", requirementSetRevision: 0 }),
      ],
    }));
    expect(view.rows.find((row) => row.requirement_id === "req-head")!.cells["cfg-a"]!.result).toBe("PASS");
    expect(view.rows.find((row) => row.requirement_id === "req-motor")!.cells["cfg-a"]!.result).toBe("UNKNOWN");
  });

  it("links evidence with page and bbox, and keeps refs with no stored source unlinked", () => {
    const view = buildComplianceMatrix(input({
      findings: [finding("req-head", "cfg-a", { evidenceRefs: ["ev-1", "ev-missing"] })],
    }));
    const [linked, orphan] = view.rows[0]!.cells["cfg-a"]!.evidence;
    expect(linked).toMatchObject({ ref_id: "ev-1", uri: "https://example.test/curve.pdf", page: 2, bbox: [1, 2, 3, 4], trust_tier: "primary" });
    expect(orphan).toMatchObject({ ref_id: "ev-missing", uri: null, title: null });
  });

  it("maps an unknown stored verdict to UNKNOWN", () => {
    const view = buildComplianceMatrix(input({ findings: [finding("req-head", "cfg-a", { result: "MAYBE" })] }));
    expect(view.rows[0]!.cells["cfg-a"]!.result).toBe("UNKNOWN");
  });
});

describe("revision, tie-break and link handling", () => {
  const cellOf = (view: ReturnType<typeof buildComplianceMatrix>, configId: string) =>
    view.rows.find((row) => row.requirement_id === "req-head")!.cells[configId]!;

  it("ignores a finding recorded against an older configuration revision (P1)", () => {
    const view = buildComplianceMatrix(input({
      candidates: [candidate("cfg-a", "Alpha", "M-1", 2)],
      findings: [finding("req-head", "cfg-a", { productConfigRevision: 1, result: "PASS" })],
    }));
    expect(cellOf(view, "cfg-a")).toMatchObject({ result: "UNKNOWN", explanation: "No finding recorded for the current configuration revision" });
    expect(view.columns[0]!.status).toBe("INCOMPLETE");
  });

  it("uses the current-revision finding when both revisions are recorded", () => {
    const view = buildComplianceMatrix(input({
      candidates: [candidate("cfg-a", "Alpha", "M-1", 2)],
      findings: [
        finding("req-head", "cfg-a", { productConfigRevision: 1, result: "PASS", createdAt: new Date("2026-12-09T00:00:00Z") }),
        finding("req-head", "cfg-a", { productConfigRevision: 2, result: "FAIL", createdAt: new Date("2026-12-02T00:00:00Z") }),
      ],
    }));
    expect(cellOf(view, "cfg-a").result).toBe("FAIL");
  });

  it("gives the same cell for tied findings in either input order (P2)", () => {
    const at = new Date("2026-12-03T10:00:00Z");
    const pass = finding("req-head", "cfg-a", { id: "f-0002", result: "PASS", createdAt: at });
    const fail = finding("req-head", "cfg-a", { id: "f-0001", result: "FAIL", createdAt: at });
    const forward = buildComplianceMatrix(input({ findings: [pass, fail] }));
    const reversed = buildComplianceMatrix(input({ findings: [fail, pass] }));
    expect(cellOf(forward, "cfg-a").result).toBe("PASS"); // larger id wins the tie
    expect(reversed).toEqual(forward);
  });

  it("only treats http(s) URIs as links", () => {
    expect(safeHttpUri("https://example.test/curve.pdf")).toBe("https://example.test/curve.pdf");
    expect(safeHttpUri("http://example.test/curve.pdf")).toBe("http://example.test/curve.pdf");
    expect(safeHttpUri("javascript:alert(1)")).toBeNull();
    expect(safeHttpUri("data:text/html,<script>x</script>")).toBeNull();
    expect(safeHttpUri("/relative/path.pdf")).toBeNull();
    expect(safeHttpUri(null)).toBeNull();
  });

  it("drops an unsafe stored URI from the cell evidence but keeps the reference", () => {
    const view = buildComplianceMatrix(input({
      evidence: [{ id: "ev-1", title: "Curve", uri: "javascript:alert(1)", locator: {}, trustTier: "primary" }],
      findings: [finding("req-head", "cfg-a")],
    }));
    expect(cellOf(view, "cfg-a").evidence[0]).toMatchObject({ ref_id: "ev-1", title: "Curve", uri: null });
  });

  it("resolves a ref through its doc- id and keeps the recorded ref as the id (P2)", async () => {
    const rows = new Map<string, EvidenceLookupRow>([
      ["doc-bg-e1510-curve", { title: "Curve", documentName: null, uri: "https://example.test/c.pdf", locator: { page: 10 }, trustTier: "primary" }],
    ]);
    const lookups: string[] = [];
    const evidence = await loadMatrixEvidence(["bg-e1510-curve", "missing"], async (id) => {
      lookups.push(id);
      return rows.get(id);
    });
    expect(evidence).toEqual([
      { id: "bg-e1510-curve", title: "Curve", uri: "https://example.test/c.pdf", locator: { page: 10 }, trustTier: "primary" },
    ]);
    expect([...lookups].sort()).toEqual(["bg-e1510-curve", "doc-bg-e1510-curve", "doc-missing", "missing"]);
  });

  it("formats typed rules with their limits (P2)", () => {
    expect(describeTarget("NUMERIC", { property: "x", unit: "ft", comparison: { op: "GTE", value: 80 } })).toBe("≥ 80 ft");
    expect(describeTarget("NUMERIC", { property: "x", unit: "", comparison: { op: "RANGE", min: 1, max: 2 } })).toBe("1–2");
    expect(describeTarget("STRING_MATCH", { property: "x", oneOf: ["ALUMINUM", "STAINLESS"] })).toBe("one of ALUMINUM, STAINLESS");
    expect(describeTarget("BOOLEAN", { property: "x", expected: true })).toBe("= true");
    expect(describeTarget("HEAD_AT_FLOW", { flowM3h: 13.6, minHeadM: 24.4 })).toBe("≥ 24.4 m at 13.6 m³/h");
    expect(describeTarget("HEAD_AT_FLOW", { flowM3h: 13.6, minHeadM: 24.4, tolerancePct: 2 })).toBe("≥ 24.4 m at 13.6 m³/h (2% tolerance)");
    expect(describeTarget("EFFICIENCY_AT_DUTY", { flowM3h: 13.6, minEfficiencyPct: 52, basis: "PUMP" })).toBe("≥ 52% pump at 13.6 m³/h");
    expect(describeTarget("NPSH_MARGIN", { flowM3h: 13.6, minMarginM: 1 })).toBe("margin ≥ 1 m at 13.6 m³/h");
    expect(describeTarget("MOTOR_SUPPLY", { phases: 3, voltageV: 208, frequencyHz: 60, minEfficiencyClass: "IE3" })).toBe("3-phase 208 V 60 Hz, IE3 or better");
  });

  it("keeps the legacy predicate shape and returns null for an incomplete typed rule", () => {
    expect(describeTarget("NUMERIC", { field: "head_at_duty", operator: "GTE", value: 80, unit: "ft" })).toBe("≥ 80 ft");
    expect(describeTarget("HEAD_AT_FLOW", { flowM3h: 13.6 })).toBeNull();
    expect(describeTarget("NUMERIC", {})).toBeNull();
  });
});

describe("sandbox compliance fixture (no-DB path)", () => {
  const view = buildComplianceMatrix(sandboxComplianceInput(SANDBOX_PACKAGE_ID)!);
  const cell = (requirementId: string, configId: string) =>
    view.rows.find((row) => row.requirement_id === requirementId)!.cells[configId]!;

  it("returns no matrix for packages outside the sandbox", () => {
    expect(sandboxComplianceInput("pkg-unknown")).toBeNull();
  });

  it("produces the head PASS for Bell & Gossett and the head FAIL for Taco (scenario 3)", () => {
    expect(cell("head-at-duty", "cfg-bg-e1510-125bc-950-1750").result).toBe("PASS");
    expect(cell("head-at-duty", "cfg-taco-fi1206d-625-1760")).toMatchObject({ result: "FAIL" });
    expect(cell("head-at-duty", "cfg-taco-fi1206d-625-1760").explanation).toContain("required ≥");
  });

  it("keeps motor voltage UNKNOWN when no motor evidence exists (scenario 4)", () => {
    expect(cell("motor-voltage", "cfg-bg-e1510-125bc-950-1750").result).toBe("UNKNOWN");
    expect(cell("motor-voltage", "cfg-bg-e1510-125bc-950-1750").explanation).toContain("No evidenced value");
  });

  it("cites curve evidence with a link for the head check", () => {
    const [evidence] = cell("head-at-duty", "cfg-bg-e1510-125bc-950-1750").evidence;
    expect(evidence).toMatchObject({ ref_id: "bg-e1510-curve", trust_tier: "primary" });
    expect(evidence!.uri).toContain("xylem.com");
  });

  it("marks the sandbox columns with their mandatory status", () => {
    expect(view.source).toBe("SANDBOX_FIXTURE");
    expect(view.columns.map((column) => column.status)).toEqual(["INCOMPLETE", "NON_COMPLIANT"]);
  });
});
