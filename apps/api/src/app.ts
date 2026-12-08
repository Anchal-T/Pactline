import { Hono } from "hono";
import { cors } from "hono/cors";
import { logger } from "hono/logger";
import { allowedWebOrigins, apiAuth, requireJsonForWrites } from "./auth.js";
import { wsManager } from "./websocket.js";
import { eventsRoute } from "./routes/events.js";
import { incidentsRoute } from "./routes/incidents.js";
import { scheduleRoute } from "./routes/schedule.js";
import { complianceRoute } from "./routes/compliance.js";
import { recoveryRoute } from "./routes/recovery.js";
import { approvalsRoute } from "./routes/approvals.js";
import { agentActivityRoute } from "./routes/agent-activity.js";
import { authRoute } from "./routes/auth.js";
import { vendorCommitmentsRoute } from "./routes/vendor-commitments.js";
import { receivingRoute } from "./routes/receiving.js";
import { demoRoute } from "./routes/demo.js";
import { mcpRoute } from "./routes/mcp.js";

export function createApp(): Hono {
  const app = new Hono();
  if (process.env.NODE_ENV !== "production" || process.env.API_ACCESS_LOG === "1") app.use(logger());
  app.use("*", async (c, next) => {
    c.header("X-Content-Type-Options", "nosniff");
    c.header("X-Frame-Options", "DENY");
    c.header("Referrer-Policy", "no-referrer");
    c.header("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'; base-uri 'none'");
    if (process.env.NODE_ENV === "production") c.header("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    await next();
  });
  app.use("*", cors({ origin: allowedWebOrigins(), credentials: true }));
  app.get("/health", (c) => c.json({ status: "ok", service: "pactline-api", websocket_clients: wsManager.clientCount }));
  app.route("/auth", authRoute);
  // MCP endpoint is public (no auth) - MCP clients handle their own auth
  app.route("/api/mcp", mcpRoute());
  app.use("/api/*", apiAuth(), requireJsonForWrites());
  app.route("/api/events", eventsRoute);
  app.route("/api/incidents", incidentsRoute);
  app.route("/api/schedule", scheduleRoute);
  app.route("/api/compliance", complianceRoute);
  app.route("/api/recovery", recoveryRoute);
  app.route("/api/approvals", approvalsRoute);
  app.route("/api/agents", agentActivityRoute);
  app.route("/api/vendor-commitments", vendorCommitmentsRoute);
  app.route("/api/receiving", receivingRoute);
  app.route("/api/demo", demoRoute);
  return app;
}
