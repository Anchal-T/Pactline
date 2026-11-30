import { afterEach, describe, expect, it } from "vitest";
import { modelCostUsd, parseModelPrices } from "./model-pricing.js";

const original = process.env.MODEL_PRICES_JSON;
afterEach(() => {
  if (original === undefined) delete process.env.MODEL_PRICES_JSON;
  else process.env.MODEL_PRICES_JSON = original;
});

describe("modelCostUsd", () => {
  it("prices a configured model per million input and output tokens", () => {
    process.env.MODEL_PRICES_JSON = JSON.stringify({ "test-model": { input_per_mtok: 2, output_per_mtok: 8 } });
    expect(modelCostUsd("test-model", 1_000_000, 500_000)).toBeCloseTo(6);
    expect(modelCostUsd("test-model", 1200, 300)).toBeCloseTo(0.0048);
  });

  it("returns null for a model without a configured price, and when nothing is configured", () => {
    process.env.MODEL_PRICES_JSON = JSON.stringify({ "test-model": { input_per_mtok: 2, output_per_mtok: 8 } });
    expect(modelCostUsd("other-model", 100, 100)).toBeNull();
    delete process.env.MODEL_PRICES_JSON;
    expect(modelCostUsd("test-model", 100, 100)).toBeNull();
  });

  it("throws a clear error for malformed or mis-shaped config", () => {
    process.env.MODEL_PRICES_JSON = "{ not json";
    expect(() => modelCostUsd("test-model", 1, 1)).toThrow(/MODEL_PRICES_JSON is not valid JSON/);
    expect(() => parseModelPrices('{"test-model":{"input_per_mtok":-1,"output_per_mtok":8}}')).toThrow(/test-model\.input_per_mtok/);
    expect(() => parseModelPrices('{"test-model":{"input":2}}')).toThrow(/MODEL_PRICES_JSON must map/);
  });
});
