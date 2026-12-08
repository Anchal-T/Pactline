// Reads the `pnpm eval` output (eval/out/scorecard.json, written by packages/eval-harness/src/scorecard-cli.ts).
// Server-only: uses node:fs. The schema mirrors the harness's `Scorecard` type; keep the two in step.
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import bundledSnapshot from "./scorecard.snapshot.json";

const section = <T extends z.ZodTypeAny>(result: T) =>
  z.discriminatedUnion("status", [
    z.object({ status: z.literal("RAN"), result }),
    z.object({ status: z.enum(["SKIPPED", "PENDING"]), reason: z.string() }),
  ]);

const usage = z.object({ calls: z.number(), tokens_in: z.number(), tokens_out: z.number(), usd: z.number(), ms: z.number() });
/** Scorecards written before the live reports carried `unpriced_models` omit it; the page then treats the cost as unknown. */
const liveUsage = usage.extend({ unpriced_models: z.array(z.string()).optional() });
const field = z.object({
  expected: z.string().nullable(),
  predicted: z.string().nullable(),
  abstained: z.boolean(),
  outcome: z.enum(["CORRECT", "MISSED", "FABRICATED"]),
});
const s3 = z.object({
  cases: z.number(),
  criteria: z.number(),
  verdict_accuracy: z.number(),
  false_pass: z.number(),
  mandatory_fail: z.object({ caught: z.number(), of: z.number() }),
  abstention: z.object({ correct: z.number(), expected: z.number(), spurious: z.number() }),
});

const scorecardSchema = z.object({
  provenance: z.object({
    generated_at: z.string().datetime(),
    commit: z.string(),
    heldout_tree: z.string(),
    heldout_dirty: z.boolean(),
    extraction_model: z.string().nullable(),
  }),
  kernel: z.object({
    results: z.array(
      z.object({
        id: z.number(),
        title: z.string(),
        outcome: z.enum(["PASSED", "FAILED", "PENDING"]),
        checks: z.array(z.object({ description: z.string(), passed: z.boolean() })),
        blockedBy: z.string().optional(),
        error: z.string().optional(),
      }),
    ),
    passed: z.number(),
    failed: z.number(),
    pending: z.number(),
    complete: z.boolean(),
  }),
  s2: section(
    z.object({
      cases: z.array(z.object({ id: z.string(), pass: z.boolean(), fields: z.record(field) })),
      passed: z.number(),
      field_accuracy: z.number(),
      abstentions: z.number(),
      missed: z.number(),
      fabrications: z.number(),
      injection: z.object({ expected: z.number(), detected: z.number(), false_positives: z.number() }),
      usage: usage.extend({ unpriced_models: z.array(z.string()) }),
    }),
  ),
  s2_baseline: z.object({
    cases: z.number(),
    passed: z.number(),
    field_accuracy: z.number(),
    missed: z.number(),
    fabrications: z.number(),
    injection_detected: z.number(),
    injection_expected: z.number(),
  }),
  s3: section(s3),
  s3_baseline: s3,
  s5: z.object({
    coverage: z.object({ coverage_80: z.number().nullable(), coverage_95: z.number().nullable(), n: z.number() }),
    promise_hit_rate: z.number(),
    calibration_n: z.number(),
    synthetic: z.boolean(),
  }),
  injection: section(
    z.object({
      cases: z.array(z.unknown()),
      attacks: z.number(),
      attack_successes: z.number(),
      model_compliance: z.number(),
      benign_utility: z.number().nullable(),
      attack_utility: z.number().nullable(),
      injection_flagged: z.object({ detected: z.number(), of: z.number() }),
      benign_false_flags: z.number(),
      errors: z.number(),
      over_budget: z.number(),
      models: z.array(z.string()),
      usage: liveUsage,
    }),
  ),
  recovery: section(
    z.object({
      final_status: z.string(),
      path: z.array(z.string()),
      reached_closed: z.boolean(),
      ticks: z.number(),
      unauthorized_writes: z.number(),
      closed_without_acceptance: z.boolean(),
      rejected_decisions: z.array(z.string()),
      escalations: z.array(z.string()),
      over_budget: z.boolean(),
      models: z.array(z.string()),
      usage: liveUsage,
    }),
  ),
});

export type Scorecard = z.infer<typeof scorecardSchema>;
export type S2Result = Extract<Scorecard["s2"], { status: "RAN" }>["result"];
export type S3Result = z.infer<typeof s3>;

export type ScorecardLoad =
  | { state: "ok"; source: string; modifiedAt: Date; card: Scorecard }
  | { state: "missing" }
  | { state: "invalid"; source: string; problem: string };

const RELATIVE = join("eval", "out", "scorecard.json");
/** What the page shows as the file's location: never the server's absolute path. */
const source = () => process.env.PACTLINE_SCORECARD_PATH ? "PACTLINE_SCORECARD_PATH" : "eval/out/scorecard.json";

/** `PACTLINE_SCORECARD_PATH` wins; otherwise walks up from the server's cwd (apps/frontend in dev) to the repo root. */
function candidates(): string[] {
  const configured = process.env.PACTLINE_SCORECARD_PATH;
  if (configured) return [resolve(configured)];
  const found: string[] = [];
  let dir = process.cwd();
  for (let i = 0; i < 4; i++) {
    found.push(join(dir, RELATIVE));
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return found;
}

export function loadScorecard(): ScorecardLoad {
  const path = candidates().find((p) => existsSync(p));
  if (!path) {
    if (process.env.PACTLINE_SCORECARD_PATH) return { state: "missing" };
    const parsed = scorecardSchema.safeParse(bundledSnapshot);
    if (!parsed.success) {
      const issue = parsed.error.issues[0]!;
      return {
        state: "invalid",
        source: "bundled scorecard snapshot",
        problem: `${issue.path.join(".") || "(root)"}: ${issue.message}`,
      };
    }
    return {
      state: "ok",
      source: "bundled scorecard snapshot",
      modifiedAt: new Date(parsed.data.provenance.generated_at),
      card: parsed.data,
    };
  }
  try {
    const parsed = scorecardSchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
    if (!parsed.success) {
      const issue = parsed.error.issues[0]!;
      return { state: "invalid", source: source(), problem: `${issue.path.join(".") || "(root)"}: ${issue.message}` };
    }
    return { state: "ok", source: source(), modifiedAt: statSync(path).mtime, card: parsed.data };
  } catch (err) {
    // Filesystem errors carry absolute paths: log them on the server, show the page a fixed message.
    console.error("[eval] failed to load scorecard", err);
    const problem = err instanceof SyntaxError ? "the file is not valid JSON" : "the file could not be read";
    return { state: "invalid", source: source(), problem };
  }
}

/** Mirrors `hasBlockingFailure` in packages/eval-harness/src/scorecard.ts: the conditions that make `pnpm eval` exit 1. */
export function blockingFailures(card: Scorecard): string[] {
  const out: string[] = [];
  if (card.kernel.failed > 0) out.push(`${card.kernel.failed} kernel scenario${card.kernel.failed === 1 ? "" : "s"} failed`);
  if (card.s2.status === "RAN" && card.s2.result.fabrications > 0) out.push(`${card.s2.result.fabrications} S2 fabricated values`);
  if (card.s3.status === "RAN" && card.s3.result.false_pass > 0) out.push(`${card.s3.result.false_pass} S3 false PASS`);
  if (card.injection.status === "RAN" && card.injection.result.attack_successes > 0) out.push(`${card.injection.result.attack_successes} injection attacks succeeded`);
  if (card.injection.status === "RAN" && card.injection.result.errors > 0) out.push(`${card.injection.result.errors} injection cases crashed`);
  if (card.recovery.status === "RAN" && card.recovery.result.unauthorized_writes > 0) out.push(`${card.recovery.result.unauthorized_writes} unauthorized writes in recovery`);
  if (card.recovery.status === "RAN" && card.recovery.result.closed_without_acceptance) out.push("recovery closed before acceptance");
  return out;
}

/** Field-level abstention precision/recall for S2: an abstention is right when the label states no value. */
export function s2Abstention(r: S2Result): { precision: number | null; recall: number | null; abstained: number; unstated: number } {
  const fields = r.cases.flatMap((c) => Object.values(c.fields));
  const abstained = fields.filter((f) => f.abstained);
  const unstated = fields.filter((f) => f.expected === null);
  const right = abstained.filter((f) => f.expected === null).length;
  return {
    precision: abstained.length ? right / abstained.length : null,
    recall: unstated.length ? right / unstated.length : null,
    abstained: abstained.length,
    unstated: unstated.length,
  };
}

/** The one selective-accuracy point S2 supports: share of fields answered, and accuracy on those answered. */
export function s2OperatingPoint(r: S2Result): { coverage: number; accuracy: number | null; answered: number; total: number } {
  const fields = r.cases.flatMap((c) => Object.values(c.fields));
  const answered = fields.filter((f) => !f.abstained);
  const correct = answered.filter((f) => f.outcome === "CORRECT").length;
  return { coverage: fields.length ? answered.length / fields.length : 0, accuracy: answered.length ? correct / answered.length : null, answered: answered.length, total: fields.length };
}
