import { describe, expect, it } from "vitest";
import { complianceFindingRecords, findingsUnchanged } from "./compliance-results.js";

const check = (over: Record<string, unknown> = {}) => ({
  requirement_id: "head-at-duty",
  mandatory: true,
  verdict: "PASS",
  measured: 25.1,
  required: 24.4,
  margin: 0.7,
  unit: "m",
  spec_ref: "nps-schedule-m1",
  submittal_ref: "bg-e1510-curve",
  submittal_refs: ["bg-e1510-curve", "nps-schedule-m1"],
  explanation: "Head at duty meets the schedule",
  ...over,
});

const envelope = (over: Record<string, unknown> = {}, checks: unknown[] = [check()]) => ({
  specialist: "spec_submittal_compliance",
  version: "1.0.0",
  status: "OK",
  input_versions: { "S3_COMPLIANCE.requirement_rev": "1", "S3_COMPLIANCE.config_rev": "3", requirement_rev: "subject-req-rev-id" },
  result: { requirement_set_id: "req-pump-chw-001", product_config_id: "cfg-bg", checks },
  ...over,
});

describe("complianceFindingRecords (ANC-97)", () => {
  it("maps each S3 check to a finding pinned to the set and configuration revisions S3 read", () => {
    expect(complianceFindingRecords(envelope())).toEqual([{
      requirementSetId: "req-pump-chw-001",
      requirementSetRevision: 1,
      requirementId: "head-at-duty",
      productConfigId: "cfg-bg",
      productConfigRevision: 3,
      evaluatorVersion: "spec_submittal_compliance@1.0.0",
      result: "PASS",
      mandatory: true,
      observed: { measured: 25.1, required: 24.4, margin: 0.7, unit: "m" },
      explanation: "Head at duty meets the schedule",
      evidenceRefs: ["nps-schedule-m1", "bg-e1510-curve"],
    }]);
  });

  it("reads S3's own revision keys when the result did not pass through the runner", () => {
    const [row] = complianceFindingRecords(envelope({ input_versions: { requirement_rev: "2", config_rev: "5" } }));
    expect(row).toMatchObject({ requirementSetRevision: 2, productConfigRevision: 5 });
  });

  it("keeps UNKNOWN for missing evidence and never turns an uncited PASS into PASS", () => {
    const rows = complianceFindingRecords(envelope({}, [
      check({ requirement_id: "motor-voltage", verdict: "UNKNOWN", measured: undefined, required: undefined, margin: undefined, unit: undefined, spec_ref: null, submittal_ref: null, submittal_refs: [], explanation: "No motor evidence" }),
      check({ requirement_id: "pump-type", verdict: "PASS", spec_ref: null, submittal_refs: [] }),
      check({ requirement_id: "odd", verdict: "MAYBE" }),
    ]));
    expect(rows.map((r) => [r.requirementId, r.result, r.observed, r.evidenceRefs])).toEqual([
      ["motor-voltage", "UNKNOWN", null, []],
      ["pump-type", "UNKNOWN", { measured: 25.1, required: 24.4, margin: 0.7, unit: "m" }, []],
      ["odd", "UNKNOWN", { measured: 25.1, required: 24.4, margin: 0.7, unit: "m" }, ["nps-schedule-m1", "bg-e1510-curve"]],
    ]);
    expect(rows[1]!.explanation).toMatch(/no cited evidence/);
  });

  it("records FAIL and NOT_APPLICABLE verdicts as they are", () => {
    const rows = complianceFindingRecords(envelope({}, [check({ verdict: "FAIL" }), check({ requirement_id: "npsh", verdict: "NOT_APPLICABLE", mandatory: false })]));
    expect(rows.map((r) => [r.result, r.mandatory])).toEqual([["FAIL", true], ["NOT_APPLICABLE", false]]);
  });

  it("records nothing it cannot pin or attribute to S3", () => {
    expect(complianceFindingRecords(null)).toEqual([]);
    expect(complianceFindingRecords(envelope({ specialist: "delivery_risk" }))).toEqual([]);
    expect(complianceFindingRecords(envelope({ status: "ERROR" }))).toEqual([]);
    expect(complianceFindingRecords(envelope({ input_versions: {} }))).toEqual([]);
    expect(complianceFindingRecords(envelope({ input_versions: { requirement_rev: "1", config_rev: "abc" } }))).toEqual([]);
    expect(complianceFindingRecords(envelope({ input_versions: { requirement_rev: "0", config_rev: "1" } }))).toEqual([]);
    expect(complianceFindingRecords(envelope({}, []))).toEqual([]);
    expect(complianceFindingRecords(envelope({ result: { requirement_set_id: "", product_config_id: "cfg", checks: [check()] } }))).toEqual([]);
    expect(complianceFindingRecords(envelope({}, [check({ requirement_id: "" }), check({ mandatory: "yes" })]))).toEqual([]);
  });
});

describe("findingsUnchanged (ANC-101)", () => {
  const [row] = complianceFindingRecords(envelope());
  const stored = (over: Record<string, unknown> = {}) => ({ ...row!, ...over });

  it("is true only when the latest stored finding per requirement says the same thing", () => {
    expect(findingsUnchanged([stored({ observed: { unit: "m", margin: 0.7, required: 24.4, measured: 25.1 } })], [row!])).toBe(true);
    // Newest first: an older matching row does not hide a newer, different one.
    expect(findingsUnchanged([stored({ result: "UNKNOWN" }), stored()], [row!])).toBe(false);
    expect(findingsUnchanged([stored(), stored({ result: "UNKNOWN" })], [row!])).toBe(true);
  });

  it("is false when a citation, verdict, explanation or measurement changed, or nothing is stored", () => {
    expect(findingsUnchanged([], [row!])).toBe(false);
    expect(findingsUnchanged([stored({ evidenceRefs: [] })], [row!])).toBe(false);
    expect(findingsUnchanged([stored({ explanation: "No motor evidence" })], [row!])).toBe(false);
    expect(findingsUnchanged([stored({ observed: null })], [row!])).toBe(false);
    expect(findingsUnchanged([stored({ requirementId: "motor-voltage" })], [row!])).toBe(false);
  });
});
