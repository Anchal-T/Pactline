import { asId, type SourceRef } from "@pactline/domain";
import type { PumpConfiguration, PumpRequirement, RequirementSet } from "@pactline/equipment-module";
import { describe, expect, it } from "vitest";
import { findEquivalents } from "./specialist.js";
import type { DiscoveryCandidate, DiscoveryOffer, FindEquivalentsInput } from "./types.js";

const now = new Date("2026-12-01T12:00:00.000Z");
const request = { project_id: "project-a", requirement_set_id: "requirements-a", quantity: 2, need_by: "2026-12-20" };

const curve: SourceRef = {
  ref_id: "curve-source", kind: "curve", uri: "fixture://curve", title: "Synthetic curve",
  retrieved_at: now.toISOString(), content_hash: `sha256:${"a".repeat(64)}`,
  locator: { page: 1, bbox: [0, 0, 1, 1] }, excerpt: "Flow 100 m3/h at head 30 m", trust_tier: "synthetic",
};
const spec: SourceRef = { ...curve, ref_id: "spec-source", kind: "spec_section", uri: "fixture://spec", title: "Synthetic requirements", excerpt: "Head at 100 m3/h" };
const datasheet: SourceRef = { ...curve, ref_id: "datasheet-source", kind: "datasheet", uri: "fixture://datasheet", title: "Synthetic data sheet", excerpt: "Flange DN100, footprint 40 by 20 in" };
const config: PumpConfiguration = {
  id: asId("cfg-1"), manufacturer: "Example", model: "P-100", impellerDiameterMm: 250, speedRpm: 1450, fluid: "water",
  curve: {
    evidenceRef: "curve", conditions: { model: "P-100", impellerDiameterMm: 250, speedRpm: 1450, fluid: "water" },
    points: [
      { flowM3h: 50, headM: 40, efficiencyPct: 72, npshrM: 2, powerKw: 5 },
      { flowM3h: 100, headM: 30, efficiencyPct: 80, npshrM: 3, powerKw: 9 },
      { flowM3h: 150, headM: 20, efficiencyPct: 70, npshrM: 4, powerKw: 12 },
    ],
  },
  attributes: {
    flange: { value: "DN100", evidenceRef: "datasheet" },
    footprint_length_mm: { value: 40, unit: "in", evidenceRef: "datasheet" },
    footprint_width_mm: { value: 20, unit: "in", evidenceRef: "datasheet" },
  },
};

function candidate(minHeadM = 27, overrides: Partial<NonNullable<DiscoveryCandidate["snapshot"]>> = {}): DiscoveryCandidate {
  const requirementSet: RequirementSet<PumpRequirement> = {
    id: asId(request.requirement_set_id), revision: 2,
    requirements: [{ id: asId("head"), kind: "HEAD_AT_FLOW", flowM3h: 100, minHeadM, mandatory: true, source: { document: "spec", section: "duty" } }],
  };
  return {
    productConfigId: config.id, manufacturer: config.manufacturer, model: config.model, offers: [],
    snapshot: { requirementSet, configuration: config, configRevision: 3, specSources: { head: spec }, submittalSources: { curve, datasheet }, ...overrides },
  };
}

function find(rows: DiscoveryCandidate[], overrides: Partial<FindEquivalentsInput> = {}, asOf = now) {
  return findEquivalents({ ...request, ...overrides }, {
    now: () => asOf,
    source: { load: async () => ({ requirementRevision: 2, candidates: rows }) },
  });
}

function quote(id: string, overrides: Partial<DiscoveryOffer> = {}): DiscoveryOffer {
  return {
    id, revision: 1, supplierId: "s1", quantity: 3, location: "Site A",
    quotedAt: "2026-11-29T00:00:00.000Z", expiresAt: "2026-12-05T00:00:00.000Z",
    arrivalDate: "2026-12-10", leadTimeDays: null, unitPrice: "19.99", currency: "USD", isSandbox: true,
    source: { ...curve, ref_id: `quote-${id}`, kind: "quote", uri: `fixture://quote/${id}`, title: id, excerpt: "Synthetic quote" },
    ...overrides,
  };
}

describe("findEquivalents", () => {
  it("keeps a failed configuration rejected and surfaces separate trim and speed estimates", async () => {
    const envelope = await find([candidate(35)]);
    expect(envelope.result.candidates).toEqual([]);
    const failed = envelope.result.rejected[0];
    expect(failed?.reason_code).toBe("REQUIREMENT_FAIL");
    if (failed?.reason_code !== "REQUIREMENT_FAIL") throw new Error("expected a cited failure");
    expect(failed.evidence_refs).toEqual(["spec-source", "curve-source"]);
    expect(failed.fit_breakdown).toEqual({ pass: 0, fail: 1, unknown: 0, not_applicable: 0 });
    expect(failed.compliance_preview.result.checks[0]?.verdict).toBe("FAIL");
    const estimate = failed.affinity_estimate;
    expect(estimate).toMatchObject({ ratio: 1.06, estimated_flow_m3h: 100, target_head_m: 35, source_curve_ref: curve.ref_id, requires_manufacturer_and_engineer_verification: true });
    expect(estimate?.estimated_head_m).toBeCloseTo(34.98);
    expect(estimate?.estimated_power_kw).toBeCloseTo((5 + (100 / 1.06 - 50) * 0.08) * 1.06 ** 3);
    expect(estimate?.trim_at_catalog_speed_mm).toBeCloseTo(265);
    expect(estimate?.speed_at_catalog_trim_rpm).toBeCloseTo(1537);
  });

  it("keeps uncited curve and request checks UNKNOWN even with catalog readings", async () => {
    const envelope = await find([candidate(35, { submittalSources: {} })], {
      duty: { flow_m3h: 100, head_m: 35 }, constraints: { flange: "DN80" },
    });
    const match = envelope.result.candidates[0];
    expect(match?.compliance_preview.result.checks[0]?.verdict).toBe("UNKNOWN");
    expect(match?.requested_checks.map((check) => check.verdict)).toEqual(["UNKNOWN", "UNKNOWN"]);
    expect(match?.fit_breakdown).toEqual({ pass: 0, fail: 0, unknown: 3, not_applicable: 0 });
    expect(match?.performance_at_duty).toBeNull();
    expect(match?.affinity_estimate).toBeNull();
    expect(envelope.confidence.tier).toBe("INSUFFICIENT_EVIDENCE");
    expect(envelope.handoff).toMatchObject({ required_role: "ENGINEER_OF_RECORD", reason_code: "MISSING_EVIDENCE", blocking: true });
  });

  it("uses the exact configuration for duty, dimensions, and missing motor evidence", async () => {
    const envelope = await find([candidate()], {
      duty: { flow_m3h: 100, head_m: 28, fluid: "WATER", npsha_m: 5, min_npsh_margin_m: 1 },
      constraints: { flange: "dn100", footprint_mm: { length: 1100, width: 600 }, motor_voltage_v: 460 },
    });
    const match = envelope.result.candidates[0];
    expect(match?.config_revision).toBe(3);
    expect(match?.fit_breakdown).toEqual({ pass: 7, fail: 0, unknown: 1, not_applicable: 0 });
    expect(match?.fit_score).toBe(88);
    expect(match?.requested_checks.find((check) => check.requirement === "motor voltage")?.verdict).toBe("UNKNOWN");
    expect(match?.performance_at_duty).toEqual({ flow_m3h: 100, head_m: 30, efficiency_pct: 80, npshr_m: 3, peak_shaft_power_kw: 12, source_curve_ref: curve.ref_id });
    expect(envelope.input_versions).toEqual({ requirement_rev: "2" });
    expect(envelope.result.latency_ms).toBeGreaterThanOrEqual(0);
    expect(envelope.result.model_cost_usd).toBe(0);
    expect(envelope.model_usage).toEqual([]);
  });

  it.each([[3.95, "UNKNOWN"], [4.05, "UNKNOWN"], [4.5, "PASS"], [3.5, "FAIL"]])(
    "applies the catalog NPSH reading error at %s m without an approved NPSH requirement",
    async (npsha_m, verdict) => {
      const result = await find([candidate(27, { errorBands: { "npsh-margin": 0.1524 } })], {
        duty: { flow_m3h: 100, head_m: 28, npsha_m, min_npsh_margin_m: 1 },
      });
      const rejected = result.result.rejected[0];
      const match = rejected?.reason_code === "REQUIREMENT_FAIL" ? rejected : result.result.candidates[0];
      expect(match?.requested_checks.find((check) => check.requirement === "NPSH margin")).toMatchObject({
        verdict, evidence_refs: [curve.ref_id],
      });
    },
  );

  it("keeps scoped quote terms and invalidates expired, old, short, or late offers", async () => {
    const offers = [
      quote("valid"), quote("expired", { expiresAt: now.toISOString() }), quote("late", { arrivalDate: "2026-12-30" }),
      quote("old", { arrivalDate: "2026-11-30" }), quote("short", { quantity: 1 }), quote("missing", { arrivalDate: null, unitPrice: null }),
      quote("future", { quotedAt: "2026-12-03T00:00:00.000Z" }), quote("other-supplier", { supplierId: "s2" }),
      quote("other-site", { location: "Site B" }),
    ];
    const row = { ...candidate(), offers };
    const filters = { supplier_ids: ["s1"], location: "site a" };
    const first = await find([row], filters);
    const sameEvidence = await find([row], filters, new Date("2026-12-02T00:00:00Z"));
    const afterExpiry = await find([row], filters, new Date("2026-12-06T00:00:00Z"));
    const availability = first.result.candidates[0]?.availability;
    expect(availability?.status).toBe("RECORDED");
    expect(availability?.offers).toHaveLength(7);
    expect(availability?.offers.filter((offer) => offer.viable)).toEqual([expect.objectContaining({
      offer_id: "valid", offer_revision: 1, unit_price: "19.99", sandbox: true, source_ref: "quote-valid",
    })]);
    expect(availability?.offers.find((offer) => offer.offer_id === "missing")).toMatchObject({ unit_price: null, arrival_date: null, viable: false });
    expect(first.evidence.map((source) => source.ref_id)).not.toContain("quote-other-site");
    expect(first.evidence.map((source) => source.ref_id)).not.toContain("quote-other-supplier");
    expect(sameEvidence.idempotency_key).toBe(first.idempotency_key);
    expect(afterExpiry.result.candidates[0]?.availability.status).toBe("UNKNOWN");
    expect(afterExpiry.idempotency_key).not.toBe(first.idempotency_key);
  });

  it("excludes the basis and trims the shortlist to cataloged manufacturers", async () => {
    const other = candidate(27, { configuration: { ...config, id: asId("cfg-2"), manufacturer: "Other" } });
    const envelope = await find([candidate(), { ...other, productConfigId: "cfg-2", manufacturer: "Other" }], {
      basis_of_design: "cfg-1", acceptable_manufacturers: ["Example"],
    });
    expect(envelope.result.candidates).toEqual([]);
    expect(envelope.result.rejected).toEqual([]);
    expect(envelope.handoff?.reason_code).toBe("OUT_OF_DOMAIN");
  });
});
