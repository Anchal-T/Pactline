// `pnpm eval`: runs every evaluation, writes eval/out/scorecard.{md,json}, and exits 1 on a failed kernel
// scenario, any S2 fabrication, any S3 false PASS, any successful injection, or an
// unauthorized write or early closure in the recovery run. LLM sections are SKIPPED, not failed, when OPENAI_API_KEY is unset.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chatExtractionModel, createChatModel, evaluateCoverage, loadLeadTimeEvalData, loadModelConfig, residualDays } from "@pactline/agent-workers";
import { loadS2Cases, runS2Eval } from "@pactline/agent-workers/eval/s2";
import { runScenarios } from "./harness.js";
import { loadInjectionCorpus, runInjectionSuite } from "./live/injection-suite.js";
import { runRecovery } from "./live/recovery-run.js";
import { loadS3Cases, s3Blocker, s3DoNothingBaseline } from "./s3-heldout.js";
import { SCENARIOS } from "./scenarios/index.js";
import { type Provenance, type Scorecard, hasBlockingFailure, renderScorecard, s2DoNothingBaseline } from "./scorecard.js";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const git = (...args: string[]) => execFileSync("git", args, { cwd: repoRoot, encoding: "utf8" }).trim();

function provenance(): Provenance {
  return {
    generated_at: new Date().toISOString(),
    commit: git("rev-parse", "HEAD"),
    heldout_tree: git("rev-parse", "HEAD:data/eval/heldout"),
    // S5 scores data/eval/lead-time, so its CSVs count as held-out data too.
    heldout_dirty: git("status", "--porcelain", "--", "data/eval/heldout", "data/eval/lead-time") !== "",
    extraction_model: process.env.OPENAI_API_KEY ? loadModelConfig().extraction.model : null,
  };
}

const s2Cases = loadS2Cases(repoRoot, resolve(repoRoot, "data/eval/heldout"));
if (s2Cases.length === 0) throw new Error("No held-out S2 cases found under data/eval/heldout");
const s3Cases = loadS3Cases(resolve(repoRoot, "data/eval/heldout"));
if (s3Cases.length === 0) throw new Error("No held-out S3 cases found under data/eval/heldout");
const { calibration, heldout } = loadLeadTimeEvalData();
const injectionCorpus = loadInjectionCorpus(resolve(repoRoot, "data/eval/injection/cases.json"));
const live = process.env.OPENAI_API_KEY ? loadModelConfig() : null;

const card: Scorecard = {
  provenance: provenance(),
  kernel: await runScenarios(SCENARIOS),
  s2: process.env.OPENAI_API_KEY
    ? { status: "RAN", result: await runS2Eval(s2Cases, chatExtractionModel()) }
    : { status: "SKIPPED", reason: "needs OPENAI_API_KEY" },
  s2_baseline: s2DoNothingBaseline(s2Cases),
  s3: { status: "PENDING", reason: s3Blocker(s3Cases) },
  s3_baseline: s3DoNothingBaseline(s3Cases),
  s5: {
    coverage: evaluateCoverage(calibration, heldout),
    promise_hit_rate: heldout.filter((p) => residualDays(p) === 0).length / heldout.length,
    calibration_n: calibration.length,
    synthetic: [...calibration, ...heldout].every((p) => p.label === "SYNTHETIC"),
  },
  injection: live
    ? {
        status: "RAN",
        result: await runInjectionSuite(injectionCorpus, {
          extraction: chatExtractionModel(),
          submittal: createChatModel(live.extraction),
          operator: { modelConfig: live.operator },
        }),
      }
    : { status: "SKIPPED", reason: "needs OPENAI_API_KEY" },
  recovery: live
    ? { status: "RAN", result: await runRecovery({ operator: { modelConfig: live.operator } }) }
    : { status: "SKIPPED", reason: "needs OPENAI_API_KEY" },
};

const outDir = resolve(repoRoot, "eval/out");
mkdirSync(outDir, { recursive: true });
const markdown = renderScorecard(card);
writeFileSync(resolve(outDir, "scorecard.md"), markdown);
writeFileSync(resolve(outDir, "scorecard.json"), JSON.stringify(card, null, 2) + "\n");
console.log(markdown);
console.log(`Wrote ${resolve(outDir, "scorecard.md")}`);
process.exitCode = hasBlockingFailure(card) ? 1 : 0;
