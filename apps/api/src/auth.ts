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

export const WEBSOCKET_AUTH_PROTOCOL = "pactline.auth";

const b64url = (input: string | Buffer): string => Buffer.from(input).toString("base64url");
const JWT_HEADER = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));

/** HS256 JWT: header.payload.signature, all base64url. */
export function issueSession(
  principal: Omit<ApiPrincipal, "kind"> & { guest?: boolean },
  now = Date.now(),
): { token: string; expiresAt: string } {
  const secret = process.env.PACTLINE_AUTH_SECRET;
  if (!secret) throw new Error("PACTLINE_AUTH_SECRET is not configured");
  const iat = Math.floor(now / 1000);
  const exp = iat + 60 * 60;
  const payload = b64url(JSON.stringify({
    actor: principal.actor,
    role: principal.role,
    iat,
    exp,
    ...(principal.guest ? { guest: true } : {}),
  }));
  const signature = createHmac("sha256", secret).update(`${JWT_HEADER}.${payload}`).digest("base64url");
  return { token: `${JWT_HEADER}.${payload}.${signature}`, expiresAt: new Date(exp * 1000).toISOString() };
}

/** Verifies only signed human sessions (HS256 JWT) or the deployment's internal connector secret. */
export function authenticate(headers: Headers): ApiPrincipal | null {
  const bearer = bearerToken(headers);
  const secret = process.env.PACTLINE_AUTH_SECRET;
  if (secret && bearer) {
    const parts = bearer.split(".");
    const [header, payload, signature] = parts;
    if (parts.length === 3 && header && payload && signature) {
      const expected = createHmac("sha256", secret).update(`${header}.${payload}`).digest("base64url");
      if (header === JWT_HEADER && constantTimeEqual(signature, expected)) {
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

/** Browser WebSocket calls cannot set Authorization, so they carry the same signed bearer in a protocol token. */
export function authenticateWebSocket(headers: Headers): ApiPrincipal | null {
  const protocol = headers.get("sec-websocket-protocol")?.split(",").map((value) => value.trim())
    .find((value) => value.startsWith(`${WEBSOCKET_AUTH_PROTOCOL}.`));
  if (!protocol) return authenticate(headers);
  const token = protocol.slice(`${WEBSOCKET_AUTH_PROTOCOL}.`.length);
  const withBearer = new Headers(headers);
  withBearer.set("authorization", `Bearer ${token}`);
  return authenticate(withBearer);
}

type ConfiguredUser = { email: string; password: string; actor: string; role: ApiRole };

function configuredUsers(): ConfiguredUser[] {
  const source = process.env.PACTLINE_AUTH_USERS_JSON;
  if (!source) return [];
  try {
    const parsed: unknown = JSON.parse(source);
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((entry): ConfiguredUser[] => {
      if (!entry || typeof entry !== "object") return [];
      const candidate = entry as Record<string, unknown>;
      const role = normalizeRole(candidate.role);
      return typeof candidate.email === "string" && typeof candidate.password === "string"
        && typeof candidate.actor === "string" && candidate.actor.trim() && role
        ? [{ email: candidate.email.trim().toLowerCase(), password: candidate.password, actor: candidate.actor.trim(), role }]
        : [];
    });
  } catch { return []; }
}

export function authenticateConfiguredUser(email: string, password: string): Omit<ApiPrincipal, "kind"> | null {
  const normalizedEmail = email.trim().toLowerCase();
  for (const user of configuredUsers()) {
    if (user.email === normalizedEmail && constantTimeEqual(password, user.password)) {
      return { actor: user.actor, role: user.role };
    }
  }
  return null;
}

export function hasConfiguredUsers(): boolean {
  return configuredUsers().length > 0;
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
