import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { llmApiKey, loadModelConfig } from "./langchain-adapter.js";

const NAMES = [
  "LLM_API_KEY", "OPENAI_API_KEY", "LLM_BASE_URL", "OPENAI_BASE_URL",
  "LLM_MODEL_EXTRACTION", "MODEL_EXTRACTION", "LLM_MODEL_VISION", "MODEL_VISION", "LLM_MODEL_OPERATOR", "MODEL_OPERATOR",
] as const;
const saved = Object.fromEntries(NAMES.map((name) => [name, process.env[name]]));

beforeEach(() => {
  for (const name of NAMES) delete process.env[name];
});
afterEach(() => {
  for (const name of NAMES) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
});

describe("LLM gateway environment", () => {
  it("reads the standard LLM_* names first", () => {
    Object.assign(process.env, {
      LLM_API_KEY: "llm-key", OPENAI_API_KEY: "openai-key",
      LLM_BASE_URL: "https://gateway.example/v1", OPENAI_BASE_URL: "https://api.openai.com/v1",
      LLM_MODEL_EXTRACTION: "llm-extract", MODEL_EXTRACTION: "old-extract",
      LLM_MODEL_VISION: "llm-vision", LLM_MODEL_OPERATOR: "llm-operator", MODEL_OPERATOR: "old-operator",
    });
    const config = loadModelConfig();
    expect(llmApiKey()).toBe("llm-key");
    expect(config.extraction).toMatchObject({ apiKey: "llm-key", baseURL: "https://gateway.example/v1", model: "llm-extract" });
    expect(config.vision.model).toBe("llm-vision");
    expect(config.operator.model).toBe("llm-operator");
  });

  it("falls back to OPENAI_* and MODEL_* when the standard names are unset or blank", () => {
    Object.assign(process.env, {
      LLM_API_KEY: "  ", OPENAI_API_KEY: "openai-key", OPENAI_BASE_URL: "https://api.openai.com/v1", MODEL_OPERATOR: "old-operator",
    });
    const config = loadModelConfig();
    expect(llmApiKey()).toBe("openai-key");
    expect(config.operator).toMatchObject({ apiKey: "openai-key", baseURL: "https://api.openai.com/v1", model: "old-operator" });
    expect(config.extraction.model).toBe("gpt-4o-mini");
  });

  it("reports no key and refuses to build a model config without one", () => {
    expect(llmApiKey()).toBeUndefined();
    expect(() => loadModelConfig()).toThrow(/LLM_API_KEY/);
  });
});
