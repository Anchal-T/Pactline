import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createMcpHttpServer, bearerMatches } from "./http.js";
import { createServer } from "./server.js";

const servers: { close: () => void }[] = [];

afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

async function start(authToken?: string): Promise<string> {
  const server = createMcpHttpServer({ createMcpServer: createServer, toolCount: 11, authToken });
  servers.push({ close: () => server.close() });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
}

const initialize = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0.0.0" } },
};

describe("Streamable HTTP transport", () => {
  it("serves /health as JSON with the tool count", async () => {
    const base = await start("secret-token");
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(await res.json()).toEqual({ ok: true, tools: 11 });
  });

  it("rejects /mcp without or with a wrong bearer token when MCP_AUTH_TOKEN is set", async () => {
    const base = await start("secret-token");
    const headers = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
    const missing = await fetch(`${base}/mcp`, { method: "POST", headers, body: JSON.stringify(initialize) });
    expect(missing.status).toBe(401);

    const wrong = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { ...headers, Authorization: "Bearer not-the-token" },
      body: JSON.stringify(initialize),
    });
    expect(wrong.status).toBe(401);
  });

  it("accepts /mcp initialize with the correct bearer token", async () => {
    const base = await start("secret-token");
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: "Bearer secret-token",
      },
      body: JSON.stringify(initialize),
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('"serverInfo"');
  });

  it("compares bearer tokens exactly", () => {
    expect(bearerMatches("Bearer abc", "abc")).toBe(true);
    expect(bearerMatches("Bearer abcd", "abc")).toBe(false);
    expect(bearerMatches("abc", "abc")).toBe(false);
    expect(bearerMatches(undefined, "abc")).toBe(false);
  });
});
