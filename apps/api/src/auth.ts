import { createHmac, timingSafeEqual } from "node:crypto";
import type { MiddlewareHandler } from "hono";

export const API_ROLES = ["PROCUREMENT_MANAGER", "ENGINEER_OF_RECORD", "PROJECT_MANAGER", "VIEWER"] as const;
export type ApiRole = (typeof API_ROLES)[number];

export interface ApiPrincipal {
  readonly actor: string;
  readonly role: ApiRole;
  readonly kind: "human" | "internal_connector";
}

declare module "hono" {
  interface ContextVariableMap { principal: ApiPrincipal; }
}

function constantTimeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

function normalizeRole(role: unknown): ApiRole | null {
  if (typeof role !== "string") return null;
  const normalized = role.trim().toUpperCase().replace(/\s+/g, "_");
  if (normalized === "ENGINEER") return "ENGINEER_OF_RECORD";
  return (API_ROLES as readonly string[]).includes(normalized) ? normalized as ApiRole : null;
}

function bearerToken(headers: Headers): string | null {
  const value = headers.get("authorization");
  return value?.startsWith("Bearer ") ? value.slice("Bearer ".length).trim() || null : null;
}

/** Verifies only signed human sessions or the deployment's internal connector secret. */
export function authenticate(headers: Headers): ApiPrincipal | null {
  const bearer = bearerToken(headers);
  const secret = process.env.PACTLINE_AUTH_SECRET;
  if (secret && bearer) {
    const [payload, signature, extra] = bearer.split(".");
    const expected = payload && createHmac("sha256", secret).update(payload).digest("base64url");
    if (payload && signature && !extra && expected && constantTimeEqual(signature, expected)) {
      try {
        const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Record<string, unknown>;
        const role = normalizeRole(claims.role);
        if (typeof claims.actor === "string" && claims.actor.trim() && role
          && typeof claims.exp === "number" && Number.isFinite(claims.exp) && claims.exp * 1000 > Date.now()) {
          return { actor: claims.actor.trim(), role, kind: "human" };
        }
      } catch { /* Invalid tokens are unauthenticated. */ }
    }
  }
  const internalSecret = process.env.PACTLINE_INTERNAL_TOKEN;
  const internalToken = headers.get("x-pactline-internal-token")?.trim() || bearer;
  const role = normalizeRole(headers.get("x-actor-role"));
  const actor = headers.get("x-actor-id")?.trim();
  if (internalSecret && internalToken && actor && role && constantTimeEqual(internalToken, internalSecret)) {
    return { actor, role, kind: "internal_connector" };
  }
  return null;
}

export function apiAuth(): MiddlewareHandler {
  return async (c, next) => {
    const principal = authenticate(c.req.raw.headers);
    if (!principal) return c.json({ error: "Unauthorized" }, 401);
    c.set("principal", principal);
    await next();
  };
}

/** State-changing browser requests must use JSON, preventing simple-form CSRF requests. */
export function requireJsonForWrites(): MiddlewareHandler {
  return async (c, next) => {
    if (["POST", "PUT", "PATCH", "DELETE"].includes(c.req.method)) {
      const contentType = c.req.header("content-type")?.split(";", 1)[0]?.toLowerCase();
      if (contentType !== "application/json") return c.json({ error: "Content-Type application/json is required for state-changing requests" }, 415);
    }
    await next();
  };
}

export function allowedWebOrigins(): string[] {
  return (process.env.WEB_ORIGIN ?? "http://localhost:3000").split(",").map((origin) => origin.trim()).filter(Boolean);
}
