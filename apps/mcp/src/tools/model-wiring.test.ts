import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SubmittalExtractor } from "@pactline/agent-workers";
import { optionalSubmittalExtractor } from "./check-submittal.js";
import { optionalQuoteModel } from "./forecast-lead-time.js";
import { optionalExtractionModel } from "./investigate.js";

const saved = process.env.OPENAI_API_KEY;
const savedLlm = process.env.LLM_API_KEY;
beforeEach(() => {
  // OPENAI_API_KEY is the fallback name; clear the standard one so each case controls the key.
  delete process.env.LLM_API_KEY;
});
afterEach(() => {
  if (saved === undefined) delete process.env.OPENAI_API_KEY;
  else process.env.OPENAI_API_KEY = saved;
  if (savedLlm === undefined) delete process.env.LLM_API_KEY;
  else process.env.LLM_API_KEY = savedLlm;
});

describe("MCP tool model wiring", () => {
  it("gives each tool a model bound to its own extraction schema", () => {
    process.env.OPENAI_API_KEY = "test-key-not-used";
    expect(optionalQuoteModel()?.schema).toBe("quote_lead_time_extraction");
    expect(optionalExtractionModel()?.schema).toBe("vendor_email_extraction");
    expect(optionalSubmittalExtractor()).toBeInstanceOf(SubmittalExtractor);
  });

  it("configures no model without an API key, so text is reported unread rather than guessed", () => {
    delete process.env.OPENAI_API_KEY;
    expect(optionalQuoteModel()).toBeUndefined();
    expect(optionalExtractionModel()).toBeUndefined();
    expect(optionalSubmittalExtractor()).toBeUndefined();
  });
});
