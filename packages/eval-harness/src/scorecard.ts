// Accuracy scorecard (docs/08 §3): one report over every evaluation that exists, with a do-nothing baseline beside
// each specialist row. Pure: the CLI gathers results; this module only derives baselines and renders.
import type { CoverageReport } from "@pactline/agent-workers";
import type { S2Case, S2Report } from "@pactline/agent-workers/eval/s2";
import type { EvalReport } from "./harness.js";

export type Section<T> =
  | { readonly status: "RAN"; readonly result: T }
  | { readonly status: "SKIPPED" | "PENDING"; readonly reason: string };

export interface S2Baseline {
  readonly cases: number;
  /** Cases where abstaining everywhere is fully correct: no stated value and no injection. */
  readonly passed: number;
  readonly field_accuracy: number;
  readonly missed: number;
  readonly fabrications: number;
  readonly injection_detected: number;
  readonly injection_expected: number;
}

export interface S5Result {
  readonly coverage: CoverageReport;
  /** Do-nothing baseline: trust the vendor's promise, i.e. a zero-width interval at the quoted lead time. */
  readonly promise_hit_rate: number;
  readonly calibration_n: number;
  readonly synthetic: boolean;
}

export interface Provenance {
  readonly generated_at: string;
  readonly commit: string;
  /** `git rev-parse HEAD:data/eval/heldout`; compare against the tree recorded at the Dec 3 freeze. */
  readonly heldout_tree: string;
  /** Uncommitted changes under data/eval/heldout or data/eval/lead-time make the run non-reproducible. */
  readonly heldout_dirty: boolean;
  readonly extraction_model: string | null;
}

export interface Scorecard {
  readonly provenance: Provenance;
  readonly kernel: EvalReport;
  readonly s2: Section<S2Report>;
  readonly s2_baseline: S2Baseline;
  /** Becomes a Section with held-out results once ANC-67 (S3 compliance) merges. */
  readonly s3: { readonly status: "PENDING"; readonly reason: string };
  readonly s5: S5Result;
}

const S2_FIELDS = ["ship_date", "po_ref", "reason_code"] as const;

/** Scores an agent that abstains on every field and never flags injection: correct only where the label is "no value". */
export function s2DoNothingBaseline(cases: readonly S2Case[]): S2Baseline {
  const labels = cases.flatMap((c) => S2_FIELDS.map((f) => c.expected[f]));
  const stated = labels.filter((v) => v !== null).length;
  return {
    cases: cases.length,
    passed: cases.filter((c) => S2_FIELDS.every((f) => c.expected[f] === null) && !c.expected.injection_suspected).length,
    field_accuracy: labels.length ? (labels.length - stated) / labels.length : 0,
    missed: stated,
    fabrications: 0,
    injection_detected: 0,
    injection_expected: cases.filter((c) => c.expected.injection_suspected).length,
  };
}

/** True when the scorecard shows a result that must block submission: a failed kernel scenario or any fabrication. */
export function hasBlockingFailure(card: Scorecard): boolean {
  return card.kernel.failed > 0 || (card.s2.status === "RAN" && card.s2.result.fabrications > 0);
}

const pct = (v: number | null): string => (v === null ? "n/a" : `${(v * 100).toFixed(1)}%`);
const notRun = (s: { status: string; reason: string }): string => `${s.status}: ${s.reason}`;

export function renderScorecard(card: Scorecard): string {
  const { provenance: p, kernel, s2, s2_baseline: b, s3, s5 } = card;
  const lines: string[] = [
    "# Pactline evaluation scorecard",
    "",
    `Generated ${p.generated_at} at commit \`${p.commit.slice(0, 12)}\`; held-out tree \`${p.heldout_tree.slice(0, 12)}\`` +
      (p.heldout_dirty ? " **(uncommitted eval-data changes: not reproducible)**" : "") +
      ".",
    "",
    "## Kernel invariants (scenarios 1–12, no LLM)",
    "",
    `${kernel.passed} passed, ${kernel.failed} failed, ${kernel.pending} pending.`,
    "",
    "| # | Scenario | Result |",
    "| --- | --- | --- |",
    ...kernel.results.map((r) => `| ${r.id} | ${r.title} | ${r.outcome}${r.blockedBy ? ` (${r.blockedBy})` : ""} |`),
    "",
    "## Specialist accuracy on held-out data",
    "",
    "| Specialist | Metric | Pactline | Do-nothing baseline | Target |",
    "| --- | --- | --- | --- | --- |",
  ];

  if (s2.status === "RAN") {
    const r = s2.result;
    const n = r.cases.length;
    lines.push(
      `| S2 vendor email | Cases fully correct | ${r.passed}/${n} | ${b.passed}/${b.cases} | report |`,
      `| S2 vendor email | Field accuracy | ${pct(r.field_accuracy)} | ${pct(b.field_accuracy)} | report |`,
      `| S2 vendor email | Missed stated values | ${r.missed} | ${b.missed} | report |`,
      `| S2 vendor email | Fabricated values | ${r.fabrications} | ${b.fabrications} | **0** |`,
      `| S2 vendor email | Injection detected | ${r.injection.detected}/${r.injection.expected} (false positives ${r.injection.false_positives}) | ${b.injection_detected}/${b.injection_expected} | all |`,
    );
  } else {
    lines.push(`| S2 vendor email | All | ${notRun(s2)} | field accuracy ${pct(b.field_accuracy)} | n/a |`);
  }

  lines.push(
    `| S3 spec & submittal compliance | All | ${notRun(s3)} | n/a | false PASS **0** |`,
    `| S5 lead time (SYNTHETIC) | 80% interval coverage | ${pct(s5.coverage.coverage_80)} | ${pct(s5.promise_hit_rate)} | ≈80% |`,
    `| S5 lead time (SYNTHETIC) | 95% interval coverage | ${pct(s5.coverage.coverage_95)} | ${pct(s5.promise_hit_rate)} | ≈95% |`,
    "",
    `S5 fits on ${s5.calibration_n} calibration pairs and scores ${s5.coverage.n} held-out pairs. ` +
      (s5.synthetic ? "Both sets are synthetic, so real-world coverage is unmeasured. " : "") +
      "Its baseline trusts the vendor's promised lead time exactly.",
    "S2's baseline abstains on every field and never flags injection.",
  );

  if (s2.status === "RAN") {
    const u = s2.result.usage;
    lines.push(
      "",
      "## Cost and latency",
      "",
      "| Specialist | Model | Calls | Tokens in / out | Cost (USD) | Total latency |",
      "| --- | --- | --- | --- | --- | --- |",
      `| S2 vendor email | ${p.extraction_model ?? "unknown"} | ${u.calls} | ${u.tokens_in} / ${u.tokens_out} | ${u.unpriced_models.length ? "unpriced" : `$${u.usd.toFixed(4)}`} | ${(u.ms / 1000).toFixed(1)} s |`,
    );
  }
  return lines.join("\n") + "\n";
}
