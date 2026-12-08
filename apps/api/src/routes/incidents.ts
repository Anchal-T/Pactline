import { Hono } from "hono";
import { getDb, IncidentStore } from "@pactline/db";
import { sandboxIncidentDetailFor, sandboxIncidentSummaries } from "../incidents-fixture.js";

export const incidentsRoute = new Hono();

incidentsRoute.get("/", async (c) => {
  const incidents = process.env.DATABASE_URL
    ? await new IncidentStore(getDb()).listIncidents()
    : sandboxIncidentSummaries();
  return c.json({ incidents, total: incidents.length, timestamp: new Date().toISOString() });
});

incidentsRoute.get("/:id", async (c) => {
  const id = c.req.param("id");
  if (!process.env.DATABASE_URL) {
    const detail = sandboxIncidentDetailFor(id);
    if (!detail) return c.json({ error: "Incident not found" }, 404);
    return c.json(detail);
  }
  const incident = await new IncidentStore(getDb()).getIncident(id);
  if (!incident) return c.json({ error: "Incident not found" }, 404);
  return c.json(incident);
});
