import { getConnInfo } from "@hono/node-server/conninfo";
import type { HttpBindings } from "@hono/node-server";
import { Hono, type Context } from "hono";
import { z } from "zod";
import { authenticateConfiguredUser, hasConfiguredUsers, issueSession } from "../auth.js";

type AuthEnv = { Bindings: HttpBindings };
export const authRoute = new Hono<AuthEnv>();

const loginSchema = z.object({ email: z.string().email(), password: z.string().min(1) }).strict();
const WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILURES = 5;
const MAX_TRACKED_FAILURES = 10_000;
const failures = new Map<string, { count: number; windowStartedAt: number; blockedUntil: number }>();

function clientKey(c: Context<AuthEnv>): string {
  if (process.env.PACTLINE_TRUST_PROXY_HEADERS === "1") {
    const forwarded = c.req.header("x-forwarded-for")?.split(",", 1)[0]?.trim() || c.req.header("x-real-ip")?.trim();
    if (forwarded) return `client:${forwarded}`;
  }
  try {
    const address = getConnInfo(c).remote.address;
    return address ? `client:${address}` : "client:unavailable";
  } catch {
    // Hono's in-memory fetch adapter has no peer socket; production Node requests always do.
    return "client:unavailable";
  }
}

function pruneFailures(now: number): void {
  for (const [key, record] of failures) {
    if (record.blockedUntil <= now && record.windowStartedAt + WINDOW_MS <= now) failures.delete(key);
  }
  while (failures.size >= MAX_TRACKED_FAILURES) {
    const oldest = failures.keys().next().value;
    if (!oldest) break;
    failures.delete(oldest);
  }
}

function blocked(key: string, now: number): boolean {
  const record = failures.get(key);
  if (!record) return false;
  if (record.blockedUntil > now) return true;
  if (record.windowStartedAt + WINDOW_MS <= now) failures.delete(key);
  return false;
}

function recordFailure(key: string, now: number): boolean {
  const prior = failures.get(key);
  const record = !prior || prior.windowStartedAt + WINDOW_MS <= now
    ? { count: 1, windowStartedAt: now, blockedUntil: 0 }
    : { ...prior, count: prior.count + 1 };
  if (record.count >= MAX_FAILURES) record.blockedUntil = now + WINDOW_MS;
  failures.set(key, record);
  return record.blockedUntil > now;
}

/** Deliberately outside /api: it exchanges a configured demo user for a short-lived signed session. */
authRoute.post("/session", async (c) => {
  if (!hasConfiguredUsers()) return c.json({ error: "Login is not configured" }, 503);
  const parsed = loginSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: "Invalid credentials" }, 401);
  const now = Date.now();
  pruneFailures(now);
  const accountKey = `account:${parsed.data.email.trim().toLowerCase()}`;
  const sourceKey = `client:${clientKey(c)}`;
  if (blocked(accountKey, now) || blocked(sourceKey, now)) return c.json({ error: "Too many sign-in attempts. Try again later." }, 429);
  const principal = authenticateConfiguredUser(parsed.data.email, parsed.data.password);
  if (!principal) {
    const accountBlocked = recordFailure(accountKey, now);
    const sourceBlocked = recordFailure(sourceKey, now);
    return c.json({ error: accountBlocked || sourceBlocked ? "Too many sign-in attempts. Try again later." : "Invalid credentials" }, accountBlocked || sourceBlocked ? 429 : 401);
  }
  failures.delete(accountKey);
  failures.delete(sourceKey);
  const session = issueSession(principal);
  c.header("Cache-Control", "no-store");
  return c.json({ ...session, actor: principal.actor, role: principal.role });
});
