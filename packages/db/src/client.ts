import { promises as dns, Resolver } from "node:dns";
import { isIP } from "node:net";
import pg from "pg";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import * as schema from "./schema/index.js";

/*
 * Neon over node-postgres (TCP + TLS), not the HTTP driver: workers need interactive transactions
 * with SELECT … FOR UPDATE SKIP LOCKED, which the HTTP driver cannot hold open.
 *
 * DNS: some networks refuse to resolve *.neon.tech while the endpoint itself is reachable. The
 * client therefore resolves the host with the system resolver first and, if that fails, with the
 * public resolvers in PG_DNS_SERVERS (default 1.1.1.1, 8.8.8.8). It then connects to the address
 * and keeps the real hostname as the TLS server name, which Neon uses to route to the endpoint.
 */

export type DB = NodePgDatabase<typeof schema>;
export type PgPool = pg.Pool;
export type PgPoolClient = pg.PoolClient;

export interface DbHandle {
  db: DB;
  pool: pg.Pool;
  close(): Promise<void>;
}

export interface ConnectOptions {
  /** Defaults to DATABASE_URL. Use DATABASE_URL_UNPOOLED for migrations and session-level settings. */
  url?: string;
  /** Postgres schema to put first on the search_path (tests use a throwaway schema). Needs an unpooled URL. */
  searchPath?: string;
  max?: number;
}

const DEFAULT_DNS = ["1.1.1.1", "8.8.8.8"];

async function resolveHost(host: string): Promise<string> {
  if (isIP(host)) return host;
  try {
    return (await dns.lookup(host, { family: 4 })).address;
  } catch {
    const resolver = new Resolver();
    resolver.setServers((process.env.PG_DNS_SERVERS?.split(",").map((s) => s.trim()).filter(Boolean)) ?? DEFAULT_DNS);
    const addresses = await new Promise<string[]>((ok, fail) => resolver.resolve4(host, (err, a) => (err ? fail(err) : ok(a))));
    const first = addresses[0];
    if (!first) throw new Error(`No IPv4 address for ${host}`);
    return first;
  }
}

/** Pool config from a postgres:// URL, connecting by resolved address with SNI kept on the hostname. */
export async function poolConfig(options: ConnectOptions = {}): Promise<pg.PoolConfig> {
  const raw = options.url ?? process.env.DATABASE_URL;
  if (!raw) throw new Error("DATABASE_URL is not set");
  const url = new URL(raw);
  const host = url.hostname;
  const sslmode = url.searchParams.get("sslmode");
  const ssl = sslmode === "disable" ? false : { servername: host, rejectUnauthorized: true };
  return {
    host: await resolveHost(host),
    port: Number(url.port || 5432),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: url.pathname.replace(/^\//, ""),
    ssl,
    max: options.max ?? 5,
    options: options.searchPath ? `-c search_path=${options.searchPath},public` : undefined,
    ...timeoutConfig(host),
  };
}

/*
 * Timeouts, so a stalled connection fails instead of waiting forever. Each is set in milliseconds; 0 turns it off.
 * - PG_CONNECT_TIMEOUT_MS (10 s): opening a connection, including the wait for a free pool slot.
 * - PG_QUERY_TIMEOUT_MS (60 s): client-side limit on each query's reply. It also catches a dead socket, which the
 *   server cannot cancel. Keep it above the statement timeout so the server cancels a slow statement first.
 * - PG_STATEMENT_TIMEOUT_MS (30 s) and PG_IDLE_IN_TRANSACTION_TIMEOUT_MS (60 s): server-side, sent as startup
 *   parameters. Neon's PgBouncer rejects those on pooled (-pooler) hosts, so there only the client-side limit applies.
 * TCP keepalive starts probing an idle socket after 10 s. Migrations lift the query limits for their own session.
 */
export const TIMEOUT_DEFAULTS = {
  PG_CONNECT_TIMEOUT_MS: 10_000,
  PG_QUERY_TIMEOUT_MS: 60_000,
  PG_STATEMENT_TIMEOUT_MS: 30_000,
  PG_IDLE_IN_TRANSACTION_TIMEOUT_MS: 60_000,
} as const;

/** setTimeout's maximum (about 24 days). A query given this as query_timeout has in effect no client-side limit. */
export const NO_QUERY_TIMEOUT_MS = 2_147_483_647;

function timeoutMs(name: keyof typeof TIMEOUT_DEFAULTS, env: NodeJS.ProcessEnv): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return TIMEOUT_DEFAULTS[name];
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0 || value > NO_QUERY_TIMEOUT_MS) {
    throw new Error(`${name} must be an integer from 0 (off) to ${NO_QUERY_TIMEOUT_MS} ms`);
  }
  return value;
}

/** Neon's pooled endpoints carry "-pooler" at the end of the hostname's first label. */
export function isPooledHost(host: string): boolean {
  return (host.split(".")[0] ?? "").endsWith("-pooler");
}

export function timeoutConfig(host: string, env: NodeJS.ProcessEnv = process.env): pg.PoolConfig {
  const on = (ms: number) => (ms === 0 ? undefined : ms);
  const config: pg.PoolConfig = {
    connectionTimeoutMillis: on(timeoutMs("PG_CONNECT_TIMEOUT_MS", env)),
    query_timeout: on(timeoutMs("PG_QUERY_TIMEOUT_MS", env)),
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
  };
  const statement = on(timeoutMs("PG_STATEMENT_TIMEOUT_MS", env));
  const idleInTransaction = on(timeoutMs("PG_IDLE_IN_TRANSACTION_TIMEOUT_MS", env));
  if (!isPooledHost(host)) {
    if (statement) config.statement_timeout = statement;
    if (idleInTransaction) config.idle_in_transaction_session_timeout = idleInTransaction;
  }
  return config;
}

// query_canceled (statement_timeout) and idle_in_transaction_session_timeout.
const TIMEOUT_CODES = new Set(["57014", "25P03"]);
const QUERY_READ_TIMEOUT = "Query read timeout";
const TIMEOUT_MESSAGES = [QUERY_READ_TIMEOUT, "timeout exceeded when trying to connect", "Connection terminated due to connection timeout"];

/** True for an error raised by one of the timeouts above, by the server or by node-postgres, or wrapping one. */
export function isTimeoutError(error: unknown, depth = 0): boolean {
  if (!(error instanceof Error) || depth > 5) return false;
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string" && TIMEOUT_CODES.has(code)) return true;
  if (TIMEOUT_MESSAGES.some((message) => error.message.includes(message))) return true;
  return isTimeoutError(error.cause, depth + 1);
}

/*
 * After a client-side query timeout node-postgres leaves the query in flight on the socket, and later queries on that
 * client queue behind it. A client used for a transaction goes back to the pool without an error, so it would pass
 * the stall to the next caller. Closing the socket instead fails what is queued and makes the pool discard the client.
 */
function dropOnQueryTimeout(client: pg.PoolClient): void {
  const query = client.query.bind(client) as (...args: unknown[]) => unknown;
  const drop = (error: unknown) => {
    if (!(error instanceof Error) || error.message !== QUERY_READ_TIMEOUT) return;
    const stream = (client as unknown as { connection?: { stream?: { destroy(): void } } }).connection?.stream;
    if (stream) stream.destroy();
    else void client.end().catch(() => undefined);
  };
  (client as unknown as { query: (...args: unknown[]) => unknown }).query = (...args: unknown[]) => {
    const callback = args.at(-1);
    if (typeof callback === "function") {
      args[args.length - 1] = (error: unknown, result: unknown) => {
        drop(error);
        callback(error, result);
      };
      return query(...args);
    }
    const result = query(...args);
    if (result instanceof Promise) result.catch(drop);
    return result;
  };
}

/**
 * A dropped connection (Neon idle timeout, network reset) is reported on the pool for idle clients and on the client
 * itself while it is checked out. Without listeners Node treats either as an unhandled error and exits; with them the
 * pending query rejects and the pool replaces the client. A client whose query timed out is closed (see above).
 */
export function survivePoolErrors(pool: pg.Pool, log: (message: string) => void = console.error): pg.Pool {
  const report = (error: Error) => log(`[db] connection error: ${error.message}`);
  pool.on("error", report);
  pool.on("connect", (client) => {
    client.on("error", report);
    dropOnQueryTimeout(client);
  });
  return pool;
}

export async function connect(options: ConnectOptions = {}): Promise<DbHandle> {
  const pool = survivePoolErrors(new pg.Pool(await poolConfig(options)));
  const db = drizzle(pool, { schema });
  return { db, pool, close: () => pool.end() };
}

// ── Stores-layer helpers (simpler, no DNS) ──────────────────────────────────

export function createPool(connectionString = process.env.DATABASE_URL): pg.Pool {
  if (!connectionString) {
    throw new Error("DATABASE_URL is required to create a Postgres pool");
  }
  return survivePoolErrors(new pg.Pool({ connectionString, ...timeoutConfig(hostOf(connectionString)) }));
}

function hostOf(connectionString: string): string {
  try {
    return new URL(connectionString).hostname;
  } catch {
    return "";
  }
}

export function createDb(poolOrUrl?: pg.Pool | string): { db: DB; pool: pg.Pool } {
  const pool =
    typeof poolOrUrl === "string" || poolOrUrl === undefined
      ? createPool(poolOrUrl)
      : poolOrUrl;
  return { db: drizzle(pool, { schema }), pool };
}

let defaultPool: pg.Pool | undefined;
let defaultDb: DB | undefined;

export function getDb(): DB {
  if (!defaultDb) {
    defaultPool = createPool();
    defaultDb = drizzle(defaultPool, { schema });
  }
  return defaultDb;
}

export async function closeDefaultPool(): Promise<void> {
  if (defaultPool) {
    await defaultPool.end();
    defaultPool = undefined;
    defaultDb = undefined;
  }
}

export const db: DB = new Proxy({} as DB, {
  get(_target, prop, receiver) {
    return Reflect.get(getDb(), prop, receiver);
  },
});
