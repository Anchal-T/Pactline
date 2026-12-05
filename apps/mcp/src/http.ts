// Streamable HTTP entry point: POST/GET/DELETE /mcp plus GET /health. Stateless: each request gets its own server and transport.
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

/** Host names accepted on /mcp when MCP_ALLOWED_HOSTS is unset. Each matches with or without a port. */
export const DEFAULT_ALLOWED_HOSTS: readonly string[] = ["localhost", "127.0.0.1", "[::1]"];

export interface McpHttpOptions {
  createMcpServer: () => McpServer;
  toolCount: number;
  /** When set, /mcp requires `Authorization: Bearer <authToken>`. /health stays open for liveness probes. */
  authToken?: string;
  /** Host header values accepted on /mcp, matched with or without a port. Defaults to loopback names. */
  allowedHosts?: readonly string[];
  /**
   * Origin header values accepted on /mcp. A request with no Origin header is always allowed (MCP clients
   * are not browsers); a request that carries an Origin not listed here is refused. Empty by default.
   */
  allowedOrigins?: readonly string[];
  /** Upper bound on a JSON-RPC request body. */
  maxBodyBytes?: number;
}

const DEFAULT_MAX_BODY_BYTES = 4 * 1024 * 1024;

interface RebindingPolicy {
  hosts: ReadonlySet<string>;
  origins: ReadonlySet<string>;
}

export function createMcpHttpServer(options: McpHttpOptions): Server {
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const policy: RebindingPolicy = {
    hosts: new Set((options.allowedHosts ?? DEFAULT_ALLOWED_HOSTS).map(hostWithoutPort)),
    origins: new Set(options.allowedOrigins ?? []),
  };
  return createHttpServer((req, res) => {
    handle(req, res, options, policy, maxBodyBytes).catch((error: unknown) => {
      console.error("MCP HTTP request failed:", error);
      if (!res.headersSent) sendJson(res, 500, { error: "Internal server error" });
    });
  });
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  options: McpHttpOptions,
  policy: RebindingPolicy,
  maxBodyBytes: number,
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");

  if (url.pathname === "/health") {
    if (req.method !== "GET") return sendJson(res, 405, { error: "Method not allowed" }, { Allow: "GET" });
    return sendJson(res, 200, { ok: true, tools: options.toolCount });
  }

  if (url.pathname !== "/mcp") return sendJson(res, 404, { error: "Not found" });

  // DNS rebinding and cross-site defence: a web page can reach a loopback server under an attacker's hostname,
  // so the Host and Origin headers are checked before anything else runs (including auth).
  const refusal = rebindingRefusal(req, policy);
  if (refusal) return sendJsonRpcError(res, 403, -32000, refusal);

  if (options.authToken !== undefined && !bearerMatches(req.headers.authorization, options.authToken)) {
    return sendJson(res, 401, { error: "Unauthorized" }, { "WWW-Authenticate": 'Bearer realm="pactline-mcp"' });
  }

  let parsedBody: unknown;
  if (req.method === "POST") {
    try {
      parsedBody = await readJsonBody(req, maxBodyBytes);
    } catch {
      return sendJsonRpcError(res, 400, -32700, "Parse error");
    }
  }

  const server = options.createMcpServer();
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    // The SDK's own check matches the full Host header exactly, port included, so it is given the header our check
    // above already accepted. Configured hosts match on name alone: a forwarded port (8443:3100) must still connect.
    enableDnsRebindingProtection: true,
    allowedHosts: req.headers.host ? [req.headers.host] : [],
    allowedOrigins: [...policy.origins],
  });
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, parsedBody);
}

/** Returns the refusal message when Host or Origin is not allowed, otherwise undefined. */
export function rebindingRefusal(req: IncomingMessage, policy: RebindingPolicy): string | undefined {
  const host = req.headers.host;
  if (!host || !policy.hosts.has(hostWithoutPort(host))) return `Invalid Host header: ${host ?? "(missing)"}`;
  const origin = req.headers.origin;
  // Exact match, the same rule the SDK applies to allowedOrigins. Browsers send origins in canonical lower case.
  if (origin !== undefined && !policy.origins.has(origin)) return `Invalid Origin header: ${origin}`;
  return undefined;
}

/** Strips an optional port and lower-cases, so "LocalHost:3100" and "localhost" compare equal. */
export function hostWithoutPort(value: string): string {
  return value.trim().toLowerCase().replace(/:\d+$/, "");
}


/** Constant-time comparison over SHA-256 digests, so neither the token nor its length leaks through timing. */
export function bearerMatches(header: string | undefined, expected: string): boolean {
  if (!header?.startsWith("Bearer ")) return false;
  const presented = createHash("sha256").update(header.slice("Bearer ".length).trim()).digest();
  const wanted = createHash("sha256").update(expected).digest();
  return timingSafeEqual(presented, wanted);
}

async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > maxBytes) throw new Error("Request body too large");
    chunks.push(buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  return text.length === 0 ? undefined : JSON.parse(text);
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

function sendJsonRpcError(res: ServerResponse, status: number, code: number, message: string): void {
  sendJson(res, status, { jsonrpc: "2.0", error: { code, message }, id: null });
}

const LOOPBACK_BIND_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

/**
 * The interface the HTTP server listens on. Loopback unless MCP_BIND_HOST says otherwise, and a non-loopback bind
 * requires a bearer token: the Host/Origin checks only stop browsers, so any other client on the network could
 * otherwise call every tool.
 */
export function resolveBindHost(bindHost: string | undefined, authToken: string | undefined): string {
  const host = bindHost?.trim() || "127.0.0.1";
  if (!LOOPBACK_BIND_HOSTS.has(host.toLowerCase()) && !authToken) {
    throw new Error(`MCP_BIND_HOST=${host} exposes /mcp beyond this machine; set MCP_AUTH_TOKEN as well.`);
  }
  return host;
}
