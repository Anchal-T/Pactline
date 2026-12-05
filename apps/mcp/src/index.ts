// Pactline MCP Server entry point — exposes procurement specialists to Amber.
// Transport: stdio (default) or Streamable HTTP (MCP_TRANSPORT=http or --http; MCP_PORT defaults to 3100).
// All tools return structured JSON with confidence scores + source citations
// Never makes things up — UNKNOWN when evidence is missing
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createMcpHttpServer, resolveBindHost } from "./http.js";
import { countRegisteredTools, createServer } from "./server.js";

const DEFAULT_HTTP_PORT = 3100;

function httpRequested(): boolean {
  const mode = process.env.MCP_TRANSPORT ?? "stdio";
  if (mode !== "stdio" && mode !== "http") throw new Error(`Unsupported MCP_TRANSPORT "${mode}"; use "stdio" or "http".`);
  return mode === "http" || process.argv.includes("--http");
}

/** Comma-separated env list; undefined when unset or blank so the caller's default applies. */
function envList(name: string): string[] | undefined {
  const items = (process.env[name] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return items.length > 0 ? items : undefined;
}

function httpPort(): number {
  const raw = process.env.MCP_PORT ?? String(DEFAULT_HTTP_PORT);
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`Invalid MCP_PORT "${raw}".`);
  return port;
}

if (httpRequested()) {
  const port = httpPort();
  const authToken = process.env.MCP_AUTH_TOKEN || undefined;
  const httpServer = createMcpHttpServer({
    createMcpServer: createServer,
    toolCount: await countRegisteredTools(),
    authToken,
    allowedHosts: envList("MCP_ALLOWED_HOSTS"),
    allowedOrigins: envList("MCP_ALLOWED_ORIGINS"),
  });
  const bindHost = resolveBindHost(process.env.MCP_BIND_HOST, authToken);
  httpServer.listen(port, bindHost, () => {
    const shown = bindHost.includes(":") ? `[${bindHost}]` : bindHost;
    console.error(`Pactline MCP server listening on http://${shown}:${port}/mcp${authToken ? " (bearer auth on)" : " (no auth; loopback only)"}`);
  });
} else {
  await createServer().connect(new StdioServerTransport());
  console.error("Pactline MCP server running on stdio");
}
