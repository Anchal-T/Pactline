// Streamable HTTP entry point: POST/GET/DELETE /mcp plus GET /health. Stateless: each request gets its own server and transport.
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

export interface McpHttpOptions {
  createMcpServer: () => McpServer;
  toolCount: number;
  /** When set, /mcp requires `Authorization: Bearer <authToken>`. /health stays open for liveness probes. */
  authToken?: string;
  /** Upper bound on a JSON-RPC request body. */
  maxBodyBytes?: number;
}

const DEFAULT_MAX_BODY_BYTES = 4 * 1024 * 1024;

export function createMcpHttpServer(options: McpHttpOptions): Server {
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  return createHttpServer((req, res) => {
    handle(req, res, options, maxBodyBytes).catch((error: unknown) => {
      console.error("MCP HTTP request failed:", error);
      if (!res.headersSent) sendJson(res, 500, { error: "Internal server error" });
    });
  });
}

async function handle(req: IncomingMessage, res: ServerResponse, options: McpHttpOptions, maxBodyBytes: number): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");

  if (url.pathname === "/health") {
    if (req.method !== "GET") return sendJson(res, 405, { error: "Method not allowed" }, { Allow: "GET" });
    return sendJson(res, 200, { ok: true, tools: options.toolCount });
  }

  if (url.pathname !== "/mcp") return sendJson(res, 404, { error: "Not found" });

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
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, parsedBody);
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
