import { Hono } from "hono";

export function mcpRoute(): Hono {
  const app = new Hono();

  // Proxy all MCP requests to the MCP server running on port 3100
  app.all("*", async (c) => {
    // Strip /api/mcp prefix and forward to MCP server
    const path = c.req.path.replace(/^\/api\/mcp/, "") || "/";
    const target = `http://127.0.0.1:3100${path}`;
    const response = await fetch(target, {
      method: c.req.method,
      headers: c.req.header(),
      body: c.req.method !== "GET" && c.req.method !== "HEAD" ? await c.req.text() : undefined,
    });
    return new Response(response.body, {
      status: response.status,
      headers: response.headers,
    });
  });

  return app;
}
