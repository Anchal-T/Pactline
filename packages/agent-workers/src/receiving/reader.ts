import { HumanMessage, isAIMessage } from "@langchain/core/messages";
import type { ChatOpenAI } from "@langchain/openai";
import type { ModelUsage } from "../framework/agent-runner.js";
import { createChatModel, loadModelConfig, quarantinePrompt } from "../framework/langchain-adapter.js";
import { modelCostUsd } from "../framework/model-pricing.js";
import { NameplateExtractionSchema } from "./types.js";

export const NAMEPLATE_SCHEMA = "nameplate_extraction";

/** Read-only vision seam: one structured reading of one photo. Output is unvalidated. */
export interface NameplateReader {
  readonly schema?: string;
  invoke(request: { prompt: string; image_url?: string }): Promise<{ output: unknown; usage: ModelUsage }>;
}

export const NAMEPLATE_INSTRUCTION = `You read one equipment nameplate or crate label photographed at a construction site.
Fill each field only with text printed on the plate. For every field you fill, copy the printed text it came from into "excerpt" character-for-character.
- manufacturer, model, serial: as printed. config_reference: a printed configuration or catalogue reference code.
- impeller_diameter, speed, motor_power, voltage, phases, frequency, rated_flow, rated_head: the printed number and its printed unit (for example 5 and "hp", 208 and "V", 3 and "ph", 60 and "Hz", 1750 and "rpm").
- efficiency_class: the printed motor efficiency class such as IE3.
Use null for any field the plate does not show or that you cannot read with certainty. Never infer, convert or guess values.
Set legible to false when the plate cannot be read.`;

/** The quarantined prompt for one photo. OCR text, when supplied, is fenced as untrusted data. */
export function nameplatePrompt(transcript: string | undefined): string {
  const body = transcript?.trim() ? transcript : "[No transcript supplied. Read only the attached photo.]";
  return quarantinePrompt(body, NAMEPLATE_INSTRUCTION);
}

/** Real vision-tier reader. Parse failures come back as `output: null` so they count as disagreement. */
export function chatNameplateReader(chat: ChatOpenAI = createChatModel(loadModelConfig().vision)): NameplateReader {
  const structured = chat.withStructuredOutput(NameplateExtractionSchema, { name: NAMEPLATE_SCHEMA, includeRaw: true });
  return {
    schema: NAMEPLATE_SCHEMA,
    async invoke({ prompt, image_url }) {
      const start = Date.now();
      const content = image_url
        ? [{ type: "text" as const, text: prompt }, { type: "image_url" as const, image_url: { url: image_url } }]
        : prompt;
      const { raw, parsed } = await structured.invoke([new HumanMessage({ content })]);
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
