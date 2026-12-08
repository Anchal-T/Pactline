// Pactline API Server — Hono on Node.js
import "dotenv/config";
import { serve } from "@hono/node-server";
import { createApp } from "./app.js";
import { wsManager } from "./websocket.js";
import { startIncidentNotificationListener } from "./ws/incidents.js";

const app = createApp();
const port = Number(process.env.PORT ?? 3001);
const server = serve({ fetch: app.fetch, port }, (info) => {
  console.log(`Pactline API listening on http://localhost:${info.port}`);
  wsManager.initialize(server as never);
});
const incidentNotifications = startIncidentNotificationListener(wsManager);
server.on("close", () => void incidentNotifications.stop());
