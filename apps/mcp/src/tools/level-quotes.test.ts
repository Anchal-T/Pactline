import { spawnSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { QuoteLevelingResultSchema } from "@pactline/agent-workers";
import { specialistResultSchema } from "@pactline/domain";
import { expect, it } from "vitest";
import { registerLevelQuotesTool } from "./level-quotes.js";
import { quoteLevelingSource } from "./quote-leveling-source.js";

const popplerAvailable = spawnSync("pdftotext", ["-v"], { stdio: "ignore" }).status === 0;

it.skipIf(!popplerAvailable)("levels and cites all three Phase 1D sandbox PDFs through the MCP tool", async () => {
  const server = new McpServer({ name: "pactline", version: "0.1.0" });
  const client = new Client({ name: "test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  registerLevelQuotesTool(server, quoteLevelingSource(), () => new Date("2026-12-20T00:00:00Z"));
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const name = "pactline_level_quotes";
    const quotes = ["offer-demo-pump-a", "offer-demo-pump-b", "offer-demo-pump-c"];
    expect((await client.listTools()).tools).toContainEqual(expect.objectContaining({ name, outputSchema: expect.objectContaining({ type: "object" }) }));
    const response = await client.callTool({ name, arguments: { quotes, scope_ref: "req-pump-chw-001", quantity: 2 } });
    expect(response.isError).not.toBe(true);
    const { result: comparison, evidence, model_usage } = specialistResultSchema(QuoteLevelingResultSchema).parse(response.structuredContent);
    expect(comparison.bidders.map((bid) => bid.normalised_total?.amount_minor)).toEqual([1305000, 1210000, 1235000]);
    expect(comparison.ranking).toEqual([{ currency: "USD", quotes: [quotes[1], quotes[2], quotes[0]] }]);
    const freight = comparison.matrix.find((row) => row.item === "freight");
    expect(freight?.bids.map((cell) => cell.status)).toEqual(["EXCLUDED", "INCLUDED", "INCLUDED"]);
    expect(comparison.rfi_drafts).toContainEqual(expect.objectContaining({ quote_ref: quotes[0], item: "freight", question: expect.stringContaining("excludes freight") }));
    expect(evidence).toContainEqual(expect.objectContaining({ kind: "quote", locator: expect.objectContaining({ page: 1 }), trust_tier: "synthetic" }));
    expect(model_usage).toEqual([]);
    expect(comparison.latency_ms).toBeGreaterThanOrEqual(0);
  } finally {
    await client.close();
    await server.close();
  }
});
