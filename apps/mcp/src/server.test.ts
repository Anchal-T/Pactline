import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "./server.js";

const savedDatabaseUrl = process.env.DATABASE_URL;

beforeEach(() => {
  delete process.env.DATABASE_URL;
});

afterEach(() => {
  if (savedDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = savedDatabaseUrl;
});

async function connectClient() {
  const server = createServer();
  const client = new Client({ name: "test-client", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, close: () => Promise.all([client.close(), server.close()]) };
}

describe("createServer", () => {
  it("registers the specialist tools and both operator read tools", async () => {
    const { client, close } = await connectClient();
    try {
      const { tools } = await client.listTools();
      const names = tools.map((t) => t.name).sort();
      expect(names).toEqual(
        [
          "pactline_assess_delivery_risk",
          "pactline_check_submittal",
          "pactline_explain_decision",
          "pactline_find_equivalents",
          "pactline_forecast_lead_time",
          "pactline_get_incident",
          "pactline_investigate",
          "pactline_level_quotes",
          "pactline_plan_recovery",
          "pactline_prequalify_vendor",
          "pactline_verify_receipt",
        ].sort(),
      );
      expect(names).not.toContain("pactline_submit_approval");
      expect(names).not.toContain("pactline_ingest_event");
    } finally {
      await close();
    }
  });

  it("declares readOnlyHint on the operator tools and an output schema on each", async () => {
    const { client, close } = await connectClient();
    try {
      const { tools } = await client.listTools();
      for (const name of ["pactline_get_incident", "pactline_explain_decision"]) {
        const tool = tools.find((t) => t.name === name);
        expect(tool?.annotations?.readOnlyHint).toBe(true);
        expect(tool?.annotations?.openWorldHint).toBe(false);
        expect(tool?.outputSchema).toBeDefined();
      }
    } finally {
      await close();
    }
  });

  it("answers operator tools with an error naming the database when DATABASE_URL is unset", async () => {
    const { client, close } = await connectClient();
    try {
      for (const name of ["pactline_get_incident", "pactline_explain_decision"]) {
        const result = await client.callTool({ name, arguments: { incident_id: "INC-1" } });
        expect(result.isError).toBe(true);
        expect(JSON.stringify(result.content)).toContain("DATABASE_URL");
      }
    } finally {
      await close();
    }
  });
});
