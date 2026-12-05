import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createMcpHttpServer, bearerMatches, hostWithoutPort, resolveBindHost } from "./http.js";
import { createServer } from "./server.js";

const servers: { close: () => void }[] = [];

afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

interface StartOptions {
  authToken?: string;
  allowedHosts?: string[];
  allowedOrigins?: string[];
}

async function start(options: StartOptions = {}): Promise<{ base: string; port: number }> {
  const server = createMcpHttpServer({ createMcpServer: createServer, toolCount: 11, ...options });
  servers.push({ close: () => server.close() });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  return { base: `http://127.0.0.1:${port}`, port };
}

/** Raw node:http POST so tests can set Host, which fetch does not allow. */
function rawPost(port: number, headers: Record<string, string>, body: unknown): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = request(
      {
        host: "127.0.0.1",
        port,
        path: "/mcp",
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "Content-Length": Buffer.byteLength(payload),
          ...headers,
        },
      },
      (res) => {
        let text = "";
        res.on("data", (chunk: Buffer) => (text += chunk.toString("utf8")));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}

const initialize = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0.0.0" } },
};

describe("Streamable HTTP transport", () => {
  it("serves /health as JSON with the tool count", async () => {
    const { base } = await start({ authToken: "secret-token" });
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(await res.json()).toEqual({ ok: true, tools: 11 });
  });

  it("rejects /mcp without or with a wrong bearer token when MCP_AUTH_TOKEN is set", async () => {
    const { base } = await start({ authToken: "secret-token" });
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
    const { base } = await start({ authToken: "secret-token" });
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

describe("DNS rebinding protection on /mcp", () => {
  it("refuses a disallowed Host with 403, even with the correct bearer token", async () => {
    const { port } = await start({ authToken: "secret-token" });
    const res = await rawPost(
      port,
      { Host: "attacker.example", Authorization: "Bearer secret-token" },
      initialize,
    );
    expect(res.status).toBe(403);
    expect(res.text).toContain("Invalid Host header");
  });

  it("accepts loopback hosts with and without the port", async () => {
    const { port } = await start();
    const withPort = await rawPost(port, { Host: `localhost:${port}` }, initialize);
    expect(withPort.status).toBe(200);
    const bare = await rawPost(port, { Host: "localhost" }, initialize);
    expect(bare.status).toBe(200);
    const ipv6 = await rawPost(port, { Host: `[::1]:${port}` }, initialize);
    expect(ipv6.status).toBe(200);
  });

  it("accepts an allowed host on a forwarded port the server does not listen on", async () => {
    const { port } = await start();
    const forwarded = await rawPost(port, { Host: "localhost:8443" }, initialize);
    expect(forwarded.status).toBe(200);
    const { port: custom } = await start({ allowedHosts: ["pactline.internal:3100"] });
    const otherPort = await rawPost(custom, { Host: "pactline.internal:9443" }, initialize);
    expect(otherPort.status).toBe(200);
  });

  it("honours MCP_ALLOWED_HOSTS in place of the loopback defaults", async () => {
    const { port } = await start({ allowedHosts: ["pactline.internal:3100"] });
    const allowed = await rawPost(port, { Host: "pactline.internal" }, initialize);
    expect(allowed.status).toBe(200);
    const loopback = await rawPost(port, { Host: "localhost" }, initialize);
    expect(loopback.status).toBe(403);
  });

  it("refuses a browser Origin that is not allowed, with 403", async () => {
    const { port } = await start();
    const res = await rawPost(port, { Host: `localhost:${port}`, Origin: "https://evil.example" }, initialize);
    expect(res.status).toBe(403);
    expect(res.text).toContain("Invalid Origin header");
  });

  it("passes an Origin listed in MCP_ALLOWED_ORIGINS and requests with no Origin at all", async () => {
    const { port } = await start({ allowedOrigins: ["https://app.pactline.example"] });
    const listed = await rawPost(port, { Host: `localhost:${port}`, Origin: "https://app.pactline.example" }, initialize);
    expect(listed.status).toBe(200);
    const noOrigin = await rawPost(port, { Host: `localhost:${port}` }, initialize);
    expect(noOrigin.status).toBe(200);
  });

  it("binds loopback by default and refuses a wider bind without a token", () => {
    expect(resolveBindHost(undefined, undefined)).toBe("127.0.0.1");
    expect(resolveBindHost("", undefined)).toBe("127.0.0.1");
    expect(resolveBindHost("::1", undefined)).toBe("::1");
    expect(resolveBindHost("localhost", undefined)).toBe("localhost");
    expect(() => resolveBindHost("0.0.0.0", undefined)).toThrow(/MCP_AUTH_TOKEN/);
    expect(() => resolveBindHost("10.0.0.5", undefined)).toThrow(/MCP_AUTH_TOKEN/);
    expect(resolveBindHost("0.0.0.0", "secret")).toBe("0.0.0.0");
  });

  it("normalises Host headers by dropping the port and lower-casing", () => {
    expect(hostWithoutPort("LocalHost:3100")).toBe("localhost");
    expect(hostWithoutPort("[::1]:3100")).toBe("[::1]");
  });
});
