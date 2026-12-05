import { describe, expect, it } from "vitest";
import { sandboxComplianceInput, SANDBOX_PACKAGE_ID } from "../compliance-fixture.js";
import {
  buildComplianceMatrix,
  type ComplianceMatrixInput,
  type MatrixCandidate,
  type MatrixFinding,
  type MatrixRequirement,
} from "./compliance.js";

const RECORDED_AT = new Date("2026-12-01T00:00:00Z");

const requirement = (id: string, overrides: Partial<MatrixRequirement> = {}): MatrixRequirement => ({
  id, code: id, kind: "NUMERIC", mandatory: true, target: "≥ 1", evidenceNeeded: null, ...overrides,
});

const candidate = (id: string, manufacturer: string, model = "M-1"): MatrixCandidate => ({
  id, manufacturer, model, family: null,
});

const finding = (requirementId: string, productConfigId: string, overrides: Partial<MatrixFinding> = {}): MatrixFinding => ({
  requirementId, productConfigId, requirementSetRevision: 1, result: "PASS", observed: 12,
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
