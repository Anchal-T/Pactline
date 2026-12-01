import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadS2Cases, type S2Report } from "@pactline/agent-workers/eval/s2";
import { describe, expect, it } from "vitest";
import type { EvalReport } from "./harness.js";
import { type Scorecard, hasBlockingFailure, renderScorecard, s2DoNothingBaseline } from "./scorecard.js";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const heldoutCases = loadS2Cases(repoRoot, resolve(repoRoot, "data/eval/heldout"));

const kernel: EvalReport = {
  results: [
    { id: 1, title: "Float-absorbed delay", outcome: "PASSED", checks: [] },
    { id: 11, title: "Parallel incidents", outcome: "PENDING", checks: [], blockedBy: "Needs TEST_DATABASE_URL" },
  ],
  passed: 1,
  failed: 0,
  pending: 1,
  complete: false,
};

const s2Report = (fabrications: number): S2Report => ({
  cases: [],
  passed: 4,
  field_accuracy: 0.9,
  abstentions: 2,
  missed: 1,
  fabrications,
  injection: { expected: 1, detected: 1, false_positives: 0 },
  usage: { calls: 15, tokens_in: 9000, tokens_out: 900, usd: 0.0021, ms: 12_000, unpriced_models: [] },
});

const card = (overrides: Partial<Scorecard> = {}): Scorecard => ({
  provenance: {
    generated_at: "2026-12-03T10:00:00.000Z",
    commit: "0123456789abcdef0123",
    heldout_tree: "fedcba9876543210fedc",
    heldout_dirty: false,
    extraction_model: "gpt-4o-mini",
  },
  kernel,
  s2: { status: "SKIPPED", reason: "needs OPENAI_API_KEY" },
  s2_baseline: s2DoNothingBaseline(heldoutCases),
  s3: { status: "PENDING", reason: "specialist not merged (ANC-67)" },
  s5: { coverage: { coverage_80: 0.85, coverage_95: 1, n: 40 }, promise_hit_rate: 0.3, calibration_n: 80, synthetic: true },
  ...overrides,
});

describe("do-nothing S2 baseline", () => {
  it("scores only the fields whose label is 'no value' and detects no injection", () => {
    const b = s2DoNothingBaseline(heldoutCases);
    const labels = heldoutCases.flatMap((c) => [c.expected.ship_date, c.expected.po_ref, c.expected.reason_code]);
    expect(b.cases).toBe(heldoutCases.length);
    expect(b.passed).toBe(heldoutCases.filter((c) => !c.expected.ship_date && !c.expected.po_ref && !c.expected.reason_code && !c.expected.injection_suspected).length);
    expect(b.missed).toBe(labels.filter((v) => v !== null).length);
    expect(b.field_accuracy).toBeCloseTo(labels.filter((v) => v === null).length / labels.length);
    expect(b.fabrications).toBe(0);
    expect(b.injection_detected).toBe(0);
    expect(b.injection_expected).toBeGreaterThan(0);
  });
});

describe("scorecard", () => {
  it("blocks on a failed kernel scenario or any fabrication, not on skipped or pending sections", () => {
    expect(hasBlockingFailure(card())).toBe(false);
    expect(hasBlockingFailure(card({ kernel: { ...kernel, failed: 1 } }))).toBe(true);
    expect(hasBlockingFailure(card({ s2: { status: "RAN", result: s2Report(0) } }))).toBe(false);
    expect(hasBlockingFailure(card({ s2: { status: "RAN", result: s2Report(1) } }))).toBe(true);
  });

  it("shows skipped and pending sections with their reasons instead of numbers", () => {
    const md = renderScorecard(card());
    expect(md).toContain("SKIPPED: needs OPENAI_API_KEY");
    expect(md).toContain("PENDING: specialist not merged (ANC-67)");
    expect(md).toContain("| 11 | Parallel incidents | PENDING (Needs TEST_DATABASE_URL) |");
    expect(md).not.toContain("## Cost and latency");
  });

  it("puts the baseline beside each S2 and S5 result and labels synthetic data", () => {
    const md = renderScorecard(card({ s2: { status: "RAN", result: s2Report(0) } }));
    expect(md).toContain("| S2 vendor email | Fabricated values | 0 | 0 | **0** |");
    expect(md).toContain("| S5 lead time (SYNTHETIC) | 80% interval coverage | 85.0% | 30.0% | ≈80% |");
    expect(md).toContain("real-world coverage is unmeasured");
    expect(md).toContain("| S2 vendor email | gpt-4o-mini | 15 | 9000 / 900 | $0.0021 | 12.0 s |");
  });

  it("flags uncommitted held-out changes as non-reproducible", () => {
    const dirty = card({ provenance: { ...card().provenance, heldout_dirty: true } });
    expect(renderScorecard(dirty)).toContain("not reproducible");
    expect(renderScorecard(card())).not.toContain("not reproducible");
  });
});
