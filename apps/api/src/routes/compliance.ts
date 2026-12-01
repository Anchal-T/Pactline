// GET /api/compliance/:packageId — Compliance matrix for equipment package
import { Hono } from "hono";

export const complianceRoute = new Hono();

// Mock compliance matrix data
const mockComplianceData = {
  "pkg-pump-chw-001": {
    package_id: "pkg-pump-chw-001",
    package_name: "Chilled Water Pumps - Primary Loop",
    requirement_set_id: "reqset-pump-r2",
    requirement_set_version: 2,
    candidates: [
      {
        candidate_id: "cand-trane-001",
        manufacturer: "Trane",
        model: "CCAP0120",
        status: "EVALUATING",
      },
      {
        candidate_id: "cand-bg-001",
        manufacturer: "Bell & Gossett",
        model: "1510-3x4-10",
        status: "RECOMMENDED",
      },
      {
        candidate_id: "cand-taco-001",
        manufacturer: "Taco",
        model: "FI-1200",
        status: "REJECTED",
      },
    ],
    requirements: [
      {
        requirement_id: "req-flow-rate",
        category: "Performance",
        description: "Flow rate at duty point",
        mandatory: true,
        target: "450 GPM ± 5%",
        results: {
          "cand-trane-001": {
            verdict: "PASS",
            confidence: "HIGH",
            value: "448 GPM",
            source_ref: "submittal-trane-001.pdf#page=3",
            notes: "Within tolerance",
          },
          "cand-bg-001": {
            verdict: "PASS",
            confidence: "HIGH",
            value: "452 GPM",
            source_ref: "submittal-bg-001.pdf#page=2",
            notes: "Within tolerance",
          },
          "cand-taco-001": {
            verdict: "FAIL",
            confidence: "HIGH",
            value: "380 GPM",
            source_ref: "submittal-taco-001.pdf#page=4",
            notes: "Below minimum requirement",
          },
        },
      },
      {
        requirement_id: "req-head",
        category: "Performance",
        description: "Total head at duty point",
        mandatory: true,
        target: "120 ft ± 10%",
        results: {
          "cand-trane-001": {
            verdict: "FAIL",
            confidence: "HIGH",
            value: "98 ft",
            source_ref: "submittal-trane-001.pdf#page=3",
            notes: "Head insufficient for duty point",
          },
          "cand-bg-001": {
            verdict: "PASS",
            confidence: "HIGH",
            value: "118 ft",
            source_ref: "submittal-bg-001.pdf#page=2&curve=e-1510",
            notes: "Within tolerance per ISO 9906 Grade B",
          },
          "cand-taco-001": {
            verdict: "UNKNOWN",
            confidence: "MEDIUM",
            value: null,
            source_ref: null,
            notes: "Curve digitization error too large",
          },
        },
      },
      {
        requirement_id: "req-efficiency",
        category: "Performance",
        description: "Pump efficiency at duty point",
        mandatory: false,
        target: "≥ 75%",
        results: {
          "cand-trane-001": {
            verdict: "PASS",
            confidence: "MEDIUM",
            value: "76%",
            source_ref: "submittal-trane-001.pdf#page=3",
            notes: "Meets minimum efficiency",
          },
          "cand-bg-001": {
            verdict: "PASS",
            confidence: "HIGH",
            value: "81%",
            source_ref: "submittal-bg-001.pdf#page=2",
            notes: "Exceeds minimum",
          },
          "cand-taco-001": {
            verdict: "NOT_APPLICABLE",
            confidence: "HIGH",
            value: null,
            source_ref: null,
            notes: "Head check failed, efficiency not evaluated",
          },
        },
      },
      {
        requirement_id: "req-motor-voltage",
        category: "Electrical",
        description: "Motor voltage",
        mandatory: true,
        target: "460V / 3ph / 60Hz",
        results: {
          "cand-trane-001": {
            verdict: "UNKNOWN",
            confidence: "MEDIUM",
            value: null,
            source_ref: null,
            notes: "Motor nameplate not provided in submittal",
          },
          "cand-bg-001": {
            verdict: "PASS",
            confidence: "HIGH",
            value: "460V / 3ph / 60Hz",
            source_ref: "submittal-bg-001.pdf#page=5",
            notes: "Exact match",
          },
          "cand-taco-001": {
            verdict: "PASS",
            confidence: "HIGH",
            value: "460V / 3ph / 60Hz",
            source_ref: "submittal-taco-001.pdf#page=6",
            notes: "Exact match",
          },
        },
      },
      {
        requirement_id: "req-npsh",
        category: "Performance",
        description: "NPSHr at duty point",
        mandatory: true,
        target: "≤ 15 ft (site NPSHa = 18 ft)",
        results: {
          "cand-trane-001": {
            verdict: "PASS",
            confidence: "HIGH",
            value: "12 ft",
            source_ref: "submittal-trane-001.pdf#page=3",
            notes: "6 ft margin available",
          },
          "cand-bg-001": {
            verdict: "PASS",
            confidence: "HIGH",
            value: "11 ft",
            source_ref: "submittal-bg-001.pdf#page=2",
            notes: "7 ft margin available",
          },
          "cand-taco-001": {
            verdict: "PASS",
            confidence: "MEDIUM",
            value: "14 ft",
            source_ref: "submittal-taco-001.pdf#page=4",
            notes: "4 ft margin available",
          },
        },
      },
    ],
    summary: {
      total_requirements: 5,
      mandatory_requirements: 4,
      optional_requirements: 1,
      candidate_scores: {
        "cand-trane-001": { pass: 2, fail: 1, unknown: 1, not_applicable: 0, total_mandatory_pass: 2 },
        "cand-bg-001": { pass: 5, fail: 0, unknown: 0, not_applicable: 0, total_mandatory_pass: 4 },
        "cand-taco-001": { pass: 2, fail: 1, unknown: 1, not_applicable: 1, total_mandatory_pass: 2 },
      },
    },
  },
};

complianceRoute.get("/:packageId", (c) => {
  const packageId = c.req.param("packageId");
  const compliance = mockComplianceData[packageId as keyof typeof mockComplianceData];

  if (!compliance) {
    return c.json({ error: "Compliance data not found" }, 404);
  }

  return c.json(compliance);
});
