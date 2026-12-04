import { Hono } from "hono";
import { z } from "zod";
import { authenticateConfiguredUser, issueSession } from "../auth.js";

export const authRoute = new Hono();

const loginSchema = z.object({ email: z.string().email(), password: z.string().min(1) }).strict();

/** Deliberately outside /api: it exchanges a configured demo user for a short-lived signed session. */
authRoute.post("/session", async (c) => {
  const parsed = loginSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: "Invalid credentials" }, 401);
  const principal = authenticateConfiguredUser(parsed.data.email, parsed.data.password);
  if (!principal) return c.json({ error: "Invalid credentials" }, 401);
  const session = issueSession(principal);
  c.header("Cache-Control", "no-store");
  return c.json({ ...session, actor: principal.actor, role: principal.role });
});
