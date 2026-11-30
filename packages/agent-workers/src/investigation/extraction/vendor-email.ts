import { isAIMessage } from "@langchain/core/messages";
import type { ChatOpenAI } from "@langchain/openai";
import type { ModelUsage } from "../../framework/agent-runner.js";
import { createChatModel, loadModelConfig, quarantinePrompt } from "../../framework/langchain-adapter.js";
import { modelCostUsd } from "../../framework/model-pricing.js";
import { REASON_CODES, VendorEmailExtractionSchema, type VendorEmailExtraction } from "../types.js";
import { detectInjection, type InjectionSignal } from "./injection-detector.js";
import { dateAppearsIn } from "./written-dates.js";

/** Minimal read-only model seam: one structured call per prompt. Output is unvalidated. */
export interface ExtractionModel {
  invoke(prompt: string): Promise<{ output: unknown; usage: ModelUsage }>;
}

export interface VendorEmail {
  readonly text: string;
  readonly evidence_ref: string | null;
}

export type ExtractionField = keyof VendorEmailExtraction;

export interface VendorEmailExtractionResult {
  readonly evidence_ref: string | null;
  /** Only fields every run agreed on and that survived the deterministic post-checks. */
  readonly extraction: Partial<VendorEmailExtraction>;
  /** Share of fields on which all runs returned the same schema-valid value, before post-checks. */
  readonly agreement: number;
  readonly runs: number;
  readonly usage: ModelUsage[];
  readonly injection_suspected: boolean;
  readonly injection_signals: InjectionSignal[];
  readonly unknown_fields: ExtractionField[];
}

export interface ExtractVendorEmailOptions {
  /** Independent extraction runs; a field is kept only when all agree. Default 3. */
  readonly k?: number;
}

const FIELDS = Object.keys(VendorEmailExtractionSchema.shape) as ExtractionField[];

export const VENDOR_EMAIL_INSTRUCTION = `You read one vendor email about a purchase order line and fill exactly three fields.
- ship_date: the vendor's current committed or forecast ship/arrival date as YYYY-MM-DD. If the email revises a date, use the newest one. null if no date is stated.
- po_ref: the purchase order reference copied character-for-character from the email. null if none appears.
- reason_code: the stated reason for the date, one of ${REASON_CODES.join(", ")}. Use UNSTATED when no reason is given and OTHER when a reason fits none of the codes.
Never infer, convert or invent values that the email does not state.`;

/**
 * S2 quarantined vendor-email extraction: k structured runs over a delimited prompt,
 * unanimous-field agreement, deterministic evidence post-checks, and an injection scan.
 * Injection detection never suppresses extraction; it only raises signals for the INJECTION_SUSPECTED handoff.
 */
export async function extractVendorEmail(
  email: VendorEmail,
  model: ExtractionModel,
  opts: ExtractVendorEmailOptions = {},
): Promise<VendorEmailExtractionResult> {
  const k = opts.k ?? 3;
  if (!Number.isInteger(k) || k < 1) throw new RangeError(`k must be a positive integer, got ${k}`);

  const prompt = quarantinePrompt(email.text, VENDOR_EMAIL_INSTRUCTION);
  const usage: ModelUsage[] = [];
  const outputs: (VendorEmailExtraction | null)[] = [];
  for (let run = 0; run < k; run++) {
    const result = await model.invoke(prompt);
    usage.push(result.usage);
    const parsed = VendorEmailExtractionSchema.safeParse(result.output);
    outputs.push(parsed.success ? parsed.data : null);
  }

  const unanimous = <F extends ExtractionField>(field: F): { value: VendorEmailExtraction[F] } | null => {
    const first = outputs[0];
    if (!first || !outputs.every((o) => o !== null && o[field] === first[field])) return null;
    return { value: first[field] };
  };

  const extraction: Partial<VendorEmailExtraction> = {};
  const unknown: ExtractionField[] = [];
  let agreed = 0;

  const shipDate = unanimous("ship_date");
  if (shipDate) agreed++;
  if (shipDate && (shipDate.value === null || dateAppearsIn(shipDate.value, email.text))) extraction.ship_date = shipDate.value;
  else unknown.push("ship_date");

  const poRef = unanimous("po_ref");
  if (poRef) agreed++;
  if (poRef && (poRef.value === null || email.text.includes(poRef.value))) extraction.po_ref = poRef.value;
  else unknown.push("po_ref");

  const reason = unanimous("reason_code");
  if (reason) {
    agreed++;
    extraction.reason_code = reason.value;
  } else unknown.push("reason_code");

  const injection_signals = detectInjection(email.text);
  return {
    evidence_ref: email.evidence_ref,
    extraction,
    agreement: agreed / FIELDS.length,
    runs: k,
    usage,
    injection_suspected: injection_signals.length > 0,
    injection_signals,
    unknown_fields: unknown,
  };
}

/** Real extraction-tier model. Parse failures come back as `output: null` so they count as disagreement. */
export function chatExtractionModel(chat: ChatOpenAI = createChatModel(loadModelConfig().extraction)): ExtractionModel {
  const structured = chat.withStructuredOutput(VendorEmailExtractionSchema, {
    name: "vendor_email_extraction",
    includeRaw: true,
  });
  return {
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
