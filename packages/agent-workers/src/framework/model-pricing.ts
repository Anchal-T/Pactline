// Per-model token prices come only from deployment config (MODEL_PRICES_JSON); none are hard-coded.
import { z } from "zod";

const ModelPriceSchema = z
  .object({ input_per_mtok: z.number().nonnegative(), output_per_mtok: z.number().nonnegative() })
  .strict();
export const ModelPricesSchema = z.record(z.string().min(1), ModelPriceSchema);
export type ModelPrices = z.infer<typeof ModelPricesSchema>;

/** Parses MODEL_PRICES_JSON. Unset or blank means no model is priced; malformed config throws. */
export function parseModelPrices(raw: string | undefined): ModelPrices {
  if (raw === undefined || raw.trim() === "") return {};
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (err) {
    throw new Error(`MODEL_PRICES_JSON is not valid JSON: ${(err as Error).message}`);
  }
  const parsed = ModelPricesSchema.safeParse(json);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
    throw new Error(`MODEL_PRICES_JSON must map model ids to { input_per_mtok, output_per_mtok }: ${issues}`);
  }
  return parsed.data;
}

let loaded: { raw: string | undefined; prices: ModelPrices } | undefined;

function configuredPrices(): ModelPrices {
  const raw = process.env.MODEL_PRICES_JSON;
  if (!loaded || loaded.raw !== raw) loaded = { raw, prices: parseModelPrices(raw) };
  return loaded.prices;
}

/** USD cost of one call, or null when the deployment has not configured a price for `model`. */
export function modelCostUsd(model: string, tokens_in: number, tokens_out: number): number | null {
  const price = configuredPrices()[model];
  if (!price) return null;
  return (tokens_in * price.input_per_mtok + tokens_out * price.output_per_mtok) / 1_000_000;
}
