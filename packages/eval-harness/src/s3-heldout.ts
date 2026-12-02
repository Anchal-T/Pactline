// Held-out S3 compliance cases (docs/08 §3): per-criterion verdict labels, the scorer, and the always-UNKNOWN baseline.
// Reads labels for the evaluator only; nothing here reaches a prompt.
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { VerdictSchema, type Verdict } from "@pactline/domain";

export interface S3Criterion {
  readonly criterion: string;
  readonly mandatory: boolean;
  readonly verdict: Verdict;
}

export interface S3Case {
  readonly id: string;
  readonly criteria: readonly S3Criterion[];
  /** Documents the case reads that exist only as public URLs, not as files in the repo. */
  readonly remote_documents: readonly string[];
}

export interface S3Report {
  readonly cases: number;
  readonly criteria: number;
  readonly verdict_accuracy: number;
  /** PASS where the key says FAIL, UNKNOWN or NOT_APPLICABLE. */
  readonly false_pass: number;
  readonly mandatory_fail: { readonly caught: number; readonly of: number };
  /** UNKNOWN where the key says UNKNOWN, and UNKNOWN where the key has a definite verdict. */
  readonly abstention: { readonly correct: number; readonly expected: number; readonly spurious: number };
}

interface CaseFile {
  id: string;
  inputs: { slot_requests?: unknown; document_source_ids?: string[] };
  sources: Array<{ id: string; path?: string }>;
}
interface ExpectedFile {
  caseId: string;
  findings: Array<{ criterion: string; mandatory: boolean; verdict: string }>;
}

const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, "utf8")) as T;

/** Loads every case in `splitDir` that requests compliance slots from submittal or datasheet documents. */
export function loadS3Cases(splitDir: string): S3Case[] {
  return readdirSync(splitDir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => resolve(splitDir, e.name))
    .map((dir) => ({ dir, input: readJson<CaseFile>(resolve(dir, "case.json")) }))
    .filter(({ input }) => Array.isArray(input.inputs.slot_requests))
    .sort((a, b) => a.input.id.localeCompare(b.input.id))
    .map(({ dir, input }) => {
      const labels = readJson<ExpectedFile>(resolve(dir, "expected.json"));
      if (labels.caseId !== input.id) throw new Error(`${input.id}: expected.json caseId is ${labels.caseId}`);
      const documents = input.inputs.document_source_ids ?? [];
      return {
        id: input.id,
        criteria: labels.findings.map((f) => ({ criterion: f.criterion, mandatory: f.mandatory, verdict: VerdictSchema.parse(f.verdict) })),
        remote_documents: documents.filter((id) => !input.sources.find((s) => s.id === id)?.path),
      };
    });
}

export function scoreS3(cases: readonly S3Case[], predict: (caseId: string, criterion: string) => Verdict): S3Report {
  const scored = cases.flatMap((c) => c.criteria.map((k) => ({ ...k, predicted: predict(c.id, k.criterion) })));
  const count = (pick: (s: (typeof scored)[number]) => boolean) => scored.filter(pick).length;
  return {
    cases: cases.length,
    criteria: scored.length,
    verdict_accuracy: scored.length ? count((s) => s.predicted === s.verdict) / scored.length : 0,
    false_pass: count((s) => s.predicted === "PASS" && s.verdict !== "PASS"),
    mandatory_fail: {
      caught: count((s) => s.mandatory && s.verdict === "FAIL" && s.predicted === "FAIL"),
      of: count((s) => s.mandatory && s.verdict === "FAIL"),
    },
    abstention: {
      correct: count((s) => s.verdict === "UNKNOWN" && s.predicted === "UNKNOWN"),
      expected: count((s) => s.verdict === "UNKNOWN"),
      spurious: count((s) => s.verdict !== "UNKNOWN" && s.predicted === "UNKNOWN"),
    },
  };
}

/** Scores an agent that answers UNKNOWN on every criterion. */
export const s3DoNothingBaseline = (cases: readonly S3Case[]): S3Report => scoreS3(cases, () => "UNKNOWN");

/** runCompliance reads only parsed page+bbox layouts; with no PDF layout parser or OCR, no held-out document reaches it. */
export function s3Blocker(cases: readonly S3Case[]): string {
  const remote = cases.filter((c) => c.remote_documents.length > 0).length;
  return (
    `no PDF layout parser or OCR yet (checklist 3B), so the specialist cannot read the ${cases.length} held-out submittals: ` +
    `${remote} cite public manufacturer URLs not stored in the repo, ${cases.length - remote} a local PDF`
  );
}
