import { Hono } from "hono";
import { getDb, IncidentStore } from "@pactline/db";

export const incidentsRoute = new Hono();

incidentsRoute.get("/", async (c) => {
  const incidents = process.env.DATABASE_URL ? await new IncidentStore(getDb()).listIncidents() : [];
  return c.json({ incidents, total: incidents.length, timestamp: new Date().toISOString() });
});

incidentsRoute.get("/:id", async (c) => {
  const incident = process.env.DATABASE_URL
    ? await new IncidentStore(getDb()).getIncident(c.req.param("id"))
    : null;
  if (!incident) return c.json({ error: "Incident not found" }, 404);
  return c.json(incident);
});
