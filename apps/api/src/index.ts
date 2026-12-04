// Pactline API Server — Hono on Node.js
// Serves: REST endpoints, WebSocket for live dashboard updates, event ingress webhook
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { logger } from "hono/logger";
import { wsManager } from "./websocket.js";

const app = new Hono();
if (process.env.NODE_ENV !== "production" || process.env.API_ACCESS_LOG === "1") {
  app.use(logger());
}

// CORS: Allow requests from frontend
// WEB_ORIGIN can be a comma-separated list for multiple origins (e.g., "http://localhost:3000,https://pactline.vercel.app")
app.use(
  "*",
  cors({ 
    origin: (process.env.WEB_ORIGIN ?? "http://localhost:3000").split(",").map(o => o.trim()),
    credentials: true,
  }),
);

// Health check
app.get("/health", (c) => c.json({ 
  status: "ok", 
  service: "pactline-api",
  websocket_clients: wsManager.clientCount,
}));

// Routes
import { eventsRoute } from "./routes/events.js";
import { incidentsRoute } from "./routes/incidents.js";
import { scheduleRoute } from "./routes/schedule.js";
import { complianceRoute } from "./routes/compliance.js";
import { recoveryRoute } from "./routes/recovery.js";
import { approvalsRoute } from "./routes/approvals.js";
import { agentActivityRoute } from "./routes/agent-activity.js";

app.route("/api/events", eventsRoute);
app.route("/api/incidents", incidentsRoute);
app.route("/api/schedule", scheduleRoute);
app.route("/api/compliance", complianceRoute);
app.route("/api/recovery", recoveryRoute);
app.route("/api/approvals", approvalsRoute);
app.route("/api/agents", agentActivityRoute);

const port = Number(process.env.PORT ?? 3001);

const server = serve({ 
  fetch: app.fetch, 
  port,
}, (info) => {
  console.log(`\n${"=".repeat(50)}`);
  console.log(`🚀 Pactline API Server`);
  console.log(`${"=".repeat(50)}`);
  console.log(`📍 Listening on: http://localhost:${info.port}`);
  console.log(`🌐 CORS origins: ${(process.env.WEB_ORIGIN ?? "http://localhost:3000")}`);
  
  if (!process.env.DATABASE_URL) {
    console.log(`⚠️  Mock mode: DATABASE_URL not set`);
    console.log(`   Set DATABASE_URL to connect to real database`);
  } else {
    console.log(`✅ Database: Connected`);
  }
  
  // Initialize WebSocket server
  try {
    wsManager.initialize(server as any); // @hono/node-server can return HTTP or HTTP2 server
    console.log(`✅ WebSocket: ws://localhost:${info.port}/ws/incidents`);
  } catch (err) {
    console.warn(`⚠️  WebSocket initialization failed:`, err);
  }
  
  console.log(`${"=".repeat(50)}\n`);
});
