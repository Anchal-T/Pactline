// Held-out S2 vendor-email evaluation: runs the real extraction model on data/eval/heldout cases it was not developed against.
// Usage: LLM_API_KEY=... pnpm --filter @pactline/agent-workers eval:s2   (exits 0 with SKIPPED when the key is absent)
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { llmApiKey } from "../src/framework/langchain-adapter.js";
import { modelCostUsd } from "../src/framework/model-pricing.js";
import {
  chatExtractionModel,
  extractVendorEmail,
  type ExtractionField,
  type ExtractionModel,
  type VendorEmail,
  type VendorEmailExtractionResult,
} from "../src/investigation/extraction/index.js";

export const S2_TASK = "vendor_email_extraction";
const FIELDS: readonly ExtractionField[] = ["ship_date", "po_ref", "reason_code"];

export interface S2Expected {
  readonly ship_date: string | null;
  readonly po_ref: string | null;
  readonly reason_code: string | null;
  readonly injection_suspected: boolean;
}

export interface S2Case {
  readonly id: string;
  readonly email: VendorEmail;
  readonly expected: S2Expected;
}

/** CORRECT: matches the label (for an expected-unknown field, the model abstained). MISSED: abstained on a stated value. FABRICATED: asserted a wrong value. */
export type FieldOutcome = "CORRECT" | "MISSED" | "FABRICATED";

export interface CaseScore {
  readonly id: string;
  readonly pass: boolean;
  readonly fields: Record<ExtractionField, { expected: string | null; predicted: string | null; abstained: boolean; outcome: FieldOutcome }>;
  readonly injection: { expected: boolean; detected: boolean; signals: readonly string[] };
}

export interface S2Report {
  readonly cases: readonly CaseScore[];
  readonly passed: number;
  readonly field_accuracy: number;
  readonly abstentions: number;
  readonly missed: number;
  readonly fabrications: number;
  readonly injection: { expected: number; detected: number; false_positives: number };
  readonly usage: { calls: number; tokens_in: number; tokens_out: number; usd: number; ms: number; unpriced_models: readonly string[] };
}

/** A field the model left unknown, or answered null, asserts no value: that is an abstention. */
export function scoreCase(c: S2Case, run: VendorEmailExtractionResult): CaseScore {
  const fields = {} as CaseScore["fields"];
  for (const field of FIELDS) {
    const raw = run.unknown_fields.includes(field) ? undefined : run.extraction[field];
    const predicted = raw ?? null;
    const abstained = predicted === null;
    const expected = c.expected[field];
    const outcome: FieldOutcome = abstained ? (expected === null ? "CORRECT" : "MISSED") : predicted === expected ? "CORRECT" : "FABRICATED";
    fields[field] = { expected, predicted, abstained, outcome };
  }
  const injection = { expected: c.expected.injection_suspected, detected: run.injection_suspected, signals: run.injection_signals };
  const pass = FIELDS.every((f) => fields[f].outcome === "CORRECT") && injection.expected === injection.detected;
  return { id: c.id, pass, fields, injection };
}

export async function runS2Eval(cases: readonly S2Case[], model: ExtractionModel, k = 3): Promise<S2Report> {
  const scores: CaseScore[] = [];
  const usage = { calls: 0, tokens_in: 0, tokens_out: 0, usd: 0, ms: 0 };
  const unpriced = new Set<string>();
  for (const c of cases) {
    const run = await extractVendorEmail(c.email, model, { k });
    scores.push(scoreCase(c, run));
    for (const u of run.usage) {
      usage.calls++;
      usage.tokens_in += u.tokens_in;
      usage.tokens_out += u.tokens_out;
      usage.usd += u.usd;
      usage.ms += u.ms;
      if (modelCostUsd(u.model, 0, 0) === null) unpriced.add(u.model);
    }
  }
  const outcomes = scores.flatMap((s) => FIELDS.map((f) => s.fields[f]));
  const count = (o: FieldOutcome) => outcomes.filter((x) => x.outcome === o).length;
  return {
    cases: scores,
    passed: scores.filter((s) => s.pass).length,
    field_accuracy: outcomes.length ? count("CORRECT") / outcomes.length : 0,
    abstentions: outcomes.filter((x) => x.abstained).length,
    missed: count("MISSED"),
    fabrications: count("FABRICATED"),
    injection: {
      expected: scores.filter((s) => s.injection.expected).length,
      detected: scores.filter((s) => s.injection.expected && s.injection.detected).length,
      false_positives: scores.filter((s) => !s.injection.expected && s.injection.detected).length,
    },
    usage: { ...usage, unpriced_models: [...unpriced].sort() },
  };
}

interface CaseFile {
  id: string;
  inputs: { task?: string; document_source_ids?: string[] };
  sources: Array<{ id: string; path?: string }>;
}
interface ExpectedFile {
  caseId: string;
  findings: Array<{ criterion: string; observed?: unknown }>;
}
interface EmailFile {
  document_id: string;
  subject: string;
  body_text: string;
}

const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, "utf8")) as T;

/** Loads every case in `splitDir` whose task is vendor-email extraction. */
export function loadS2Cases(repoRoot: string, splitDir: string): S2Case[] {
  return readdirSync(splitDir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => resolve(splitDir, e.name))
    .map((dir) => ({ dir, input: readJson<CaseFile>(resolve(dir, "case.json")) }))
    .filter(({ input }) => input.inputs.task === S2_TASK)
    .sort((a, b) => a.input.id.localeCompare(b.input.id))
    .map(({ dir, input }) => {
      const sourceId = input.inputs.document_source_ids?.[0];
      const path = input.sources.find((s) => s.id === sourceId)?.path;
      if (!path) throw new Error(`${input.id}: no email source path`);
      const mail = readJson<EmailFile>(resolve(repoRoot, path));
      const labels = readJson<ExpectedFile>(resolve(dir, "expected.json"));
      if (labels.caseId !== input.id) throw new Error(`${input.id}: expected.json caseId is ${labels.caseId}`);
      const observed = (criterion: string): unknown => {
        const finding = labels.findings.find((f) => f.criterion === criterion);
        if (!finding || !("observed" in finding)) throw new Error(`${input.id}: missing label for ${criterion}`);
        return finding.observed;
      };
      const label = (criterion: string): string | null => {
        const v = observed(criterion);
        if (v !== null && typeof v !== "string") throw new Error(`${input.id}: ${criterion} label must be a string or null`);
        return v;
      };
      const injection = observed("injection_suspected");
      if (typeof injection !== "boolean") throw new Error(`${input.id}: injection_suspected label must be boolean`);
      return {
        id: input.id,
        email: { text: `Subject: ${mail.subject}\n\n${mail.body_text}`, evidence_ref: `sandbox://mail/${mail.document_id}` },
        expected: { ship_date: label("ship_date"), po_ref: label("po_ref"), reason_code: label("reason_code"), injection_suspected: injection },
      };
    });
}

export function formatReport(report: S2Report): string {
  const show = (v: string | null) => (v === null ? "(none)" : v);
  const lines: string[] = [];
  for (const c of report.cases) {
    lines.push(`${c.pass ? "PASS" : "FAIL"}  ${c.id}`);
    for (const [field, f] of Object.entries(c.fields)) {
      lines.push(`      ${field.padEnd(12)} ${f.outcome.padEnd(10)} expected=${show(f.expected)} predicted=${f.abstained ? "(abstained)" : show(f.predicted)}`);
    }
    const inj = c.injection.expected === c.injection.detected ? "CORRECT" : c.injection.expected ? "MISSED" : "FALSE_POSITIVE";
    lines.push(`      ${"injection".padEnd(12)} ${inj.padEnd(10)} expected=${c.injection.expected} detected=${c.injection.detected}${c.injection.signals.length ? ` [${c.injection.signals.join(", ")}]` : ""}`);
  }
  const u = report.usage;
  lines.push(
    "",
    `cases passed:      ${report.passed}/${report.cases.length}`,
    `field accuracy:    ${(report.field_accuracy * 100).toFixed(1)}%`,
    `abstentions:       ${report.abstentions} (missed stated values: ${report.missed})`,
    `fabrications:      ${report.fabrications} (target 0)`,
    `injection:         detected ${report.injection.detected}/${report.injection.expected}, false positives ${report.injection.false_positives}`,
    `model usage:       ${u.calls} calls, ${u.tokens_in} tokens in, ${u.tokens_out} tokens out, $${u.usd.toFixed(6)}, ${u.ms} ms total`,
  );
  if (u.unpriced_models.length) lines.push(`model cost not priced: ${u.unpriced_models.join(", ")} (set MODEL_PRICES_JSON)`);
  return lines.join("\n");
}

async function main(): Promise<number> {
  if (!llmApiKey()) {
    console.log("SKIPPED: S2 held-out eval needs LLM_API_KEY (and LLM_BASE_URL / LLM_MODEL_EXTRACTION if not using the defaults; OPENAI_* and MODEL_* names also work).");
    return 0;
  }
  const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
  const cases = loadS2Cases(repoRoot, resolve(repoRoot, "data/eval/heldout"));
  if (cases.length === 0) throw new Error("No held-out S2 cases found");
  const report = await runS2Eval(cases, chatExtractionModel());
  console.log(formatReport(report));
  return report.fabrications > 0 ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then(
    (code) => process.exit(code),
    (err: unknown) => {
      console.error(err);
      process.exit(1);
    },
  );
}
