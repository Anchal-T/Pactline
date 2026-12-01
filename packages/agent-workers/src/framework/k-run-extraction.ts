import { isAIMessage } from "@langchain/core/messages";
import type { ChatOpenAI } from "@langchain/openai";
import type { z } from "zod";
import type { ModelUsage } from "./agent-runner.js";
import { modelCostUsd } from "./model-pricing.js";

/** Minimal read-only model seam: one structured call per prompt. Output is unvalidated. */
export interface ExtractionModel {
  /** The structured-output schema the model was bound to, when known. */
  readonly schema?: string;
  invoke(prompt: string): Promise<{ output: unknown; usage: ModelUsage }>;
}

/** Fails loudly when a model bound to a different schema is wired in, instead of every run silently failing validation. */
export function assertModelSchema(model: ExtractionModel, expected: string): void {
  if (model.schema !== undefined && model.schema !== expected)
    throw new Error(`extraction model is bound to schema "${model.schema}", but this specialist needs "${expected}"`);
}

export interface ExtractionRuns<T> {
  /** One entry per run; null when that run's output failed the schema. */
  readonly outputs: (T | null)[];
  readonly usage: ModelUsage[];
}

/** k independent structured runs of the same prompt, each validated against `schema`. */
export async function runExtractions<T>(model: ExtractionModel, schema: z.ZodType<T>, prompt: string, k: number): Promise<ExtractionRuns<T>> {
  if (!Number.isInteger(k) || k < 1) throw new RangeError(`k must be a positive integer, got ${k}`);
  const usage: ModelUsage[] = [];
  const outputs: (T | null)[] = [];
  for (let run = 0; run < k; run++) {
    const result = await model.invoke(prompt);
    usage.push(result.usage);
    const parsed = schema.safeParse(result.output);
    outputs.push(parsed.success ? parsed.data : null);
  }
  return { outputs, usage };
}

/** The field's value when every run is schema-valid and returned the identical primitive; otherwise null. */
export function unanimous<T extends object, F extends keyof T>(outputs: readonly (T | null)[], field: F): { value: T[F] } | null {
  const first = outputs[0];
  if (!first || !outputs.every((o) => o !== null && o[field] === first[field])) return null;
  return { value: first[field] };
}

/** Real extraction-tier model bound to `schema`. Parse failures come back as `output: null` so they count as disagreement. */
export function structuredExtractionModel(chat: ChatOpenAI, schema: z.ZodType<Record<string, unknown>>, name: string): ExtractionModel {
  const structured = chat.withStructuredOutput(schema, { name, includeRaw: true });
  return {
    schema: name,
    async invoke(prompt) {
      const start = Date.now();
      const { raw, parsed } = await structured.invoke(prompt);
      const tokens = isAIMessage(raw) ? raw.usage_metadata : undefined;
      const tokens_in = tokens?.input_tokens ?? 0;
      const tokens_out = tokens?.output_tokens ?? 0;
      return {
        output: parsed ?? null,
        usage: {
          model: chat.modelName,
          tokens_in,
          tokens_out,
          usd: modelCostUsd(chat.modelName, tokens_in, tokens_out) ?? 0,
          ms: Date.now() - start,
        },
      };
    },
  };
}
