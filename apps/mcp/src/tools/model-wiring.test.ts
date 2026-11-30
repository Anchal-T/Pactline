import { afterEach, describe, expect, it } from "vitest";
import { optionalQuoteModel } from "./forecast-lead-time.js";
import { optionalExtractionModel } from "./investigate.js";

const saved = process.env.OPENAI_API_KEY;
afterEach(() => {
  if (saved === undefined) delete process.env.OPENAI_API_KEY;
  else process.env.OPENAI_API_KEY = saved;
});

describe("MCP tool model wiring", () => {
  it("gives each tool a model bound to its own extraction schema", () => {
    process.env.OPENAI_API_KEY = "test-key-not-used";
    expect(optionalQuoteModel()?.schema).toBe("quote_lead_time_extraction");
    expect(optionalExtractionModel()?.schema).toBe("vendor_email_extraction");
  });

  it("configures no model without an API key, so text is reported unread rather than guessed", () => {
    delete process.env.OPENAI_API_KEY;
    expect(optionalQuoteModel()).toBeUndefined();
    expect(optionalExtractionModel()).toBeUndefined();
  });
});
