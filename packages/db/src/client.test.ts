import { EventEmitter } from "node:events";
import { createServer, type Server, type Socket } from "node:net";
import pg from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPool, isTimeoutError, survivePoolErrors, timeoutConfig } from "./client.js";

describe("survivePoolErrors", () => {
  it("reports a reset on an idle or checked-out connection instead of throwing", async () => {
    const logged: string[] = [];
    const pool = survivePoolErrors(new pg.Pool({ connectionString: "postgresql://unused@127.0.0.1:1/none" }), (m) => logged.push(m));
    const client = new EventEmitter() as EventEmitter & { query: () => void };
    client.query = () => undefined;

    pool.emit("connect", client);
    expect(() => client.emit("error", new Error("read ECONNRESET"))).not.toThrow();
    expect(() => pool.emit("error", new Error("idle client terminated"))).not.toThrow();

    expect(logged).toEqual(["[db] connection error: read ECONNRESET", "[db] connection error: idle client terminated"]);
    await pool.end();
  });
});

describe("timeoutConfig", () => {
  it("sets every timeout and keepalive on a direct host by default", () => {
    expect(timeoutConfig("ep-cool-123.us-east-2.aws.neon.tech", {})).toEqual({
      connectionTimeoutMillis: 10_000,
      query_timeout: 60_000,
      keepAlive: true,
      keepAliveInitialDelayMillis: 10_000,
      statement_timeout: 30_000,
      idle_in_transaction_session_timeout: 60_000,
    });
  });

  it("leaves out the server-side startup parameters on a Neon pooled host, which rejects them", () => {
    const config = timeoutConfig("ep-cool-123-pooler.us-east-2.aws.neon.tech", {});
    expect(config).not.toHaveProperty("statement_timeout");
    expect(config).not.toHaveProperty("idle_in_transaction_session_timeout");
    expect(config).toMatchObject({ connectionTimeoutMillis: 10_000, query_timeout: 60_000, keepAlive: true });
  });

  it("takes overrides from the environment, and 0 turns a timeout off", () => {
    const config = timeoutConfig("localhost", {
      PG_CONNECT_TIMEOUT_MS: "2500",
      PG_QUERY_TIMEOUT_MS: "0",
      PG_STATEMENT_TIMEOUT_MS: "5000",
      PG_IDLE_IN_TRANSACTION_TIMEOUT_MS: "0",
    });
    expect(config.connectionTimeoutMillis).toBe(2_500);
    expect(config.query_timeout).toBeUndefined();
    expect(config.statement_timeout).toBe(5_000);
    expect(config).not.toHaveProperty("idle_in_transaction_session_timeout");
  });

  it("refuses a value that is not a non-negative integer", () => {
    expect(() => timeoutConfig("localhost", { PG_QUERY_TIMEOUT_MS: "-1" })).toThrow(/PG_QUERY_TIMEOUT_MS/);
    expect(() => timeoutConfig("localhost", { PG_CONNECT_TIMEOUT_MS: "10s" })).toThrow(/PG_CONNECT_TIMEOUT_MS/);
  });
});

describe("isTimeoutError", () => {
  it("recognises server cancellations, node-postgres timeouts and wrapped ones", () => {
    expect(isTimeoutError(Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" }))).toBe(true);
    expect(isTimeoutError(Object.assign(new Error("terminating connection due to idle-in-transaction timeout"), { code: "25P03" }))).toBe(true);
    expect(isTimeoutError(new Error("Query read timeout"))).toBe(true);
    expect(isTimeoutError(new Error("timeout exceeded when trying to connect"))).toBe(true);
    expect(isTimeoutError(new Error("Failed query: select 1", { cause: new Error("Query read timeout") }))).toBe(true);
  });

  it("does not mistake other failures for timeouts", () => {
    expect(isTimeoutError(Object.assign(new Error("duplicate key"), { code: "23505" }))).toBe(false);
    expect(isTimeoutError(new Error("read ECONNRESET"))).toBe(false);
    expect(isTimeoutError("Query read timeout")).toBe(false);
    expect(isTimeoutError(null)).toBe(false);
  });
});

/**
 * A stand-in Postgres that completes the startup handshake (AuthenticationOk, ReadyForQuery) and then never answers,
 * like a stalled connection. With `silent`, it does not even answer the startup message.
 */
async function stalledServer(silent = false): Promise<{ server: Server; port: number; sockets: Socket[] }> {
  const sockets: Socket[] = [];
  const server = createServer((socket) => {
    sockets.push(socket);
    socket.on("error", () => undefined);
    socket.once("data", () => {
      if (silent) return;
      const authOk = Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 0]);
      const ready = Buffer.from([0x5a, 0, 0, 0, 5, 0x49]);
      socket.write(Buffer.concat([authOk, ready]));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  return { server, port: address.port, sockets };
}

describe("createPool against a stalled connection", () => {
  const cleanup: Array<() => Promise<void>> = [];
  afterEach(async () => {
    vi.unstubAllEnvs();
    for (const step of cleanup.splice(0)) await step();
  });

  async function pool(env: Record<string, string>, silent = false) {
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    const stalled = await stalledServer(silent);
    const p = createPool(`postgresql://worker@127.0.0.1:${stalled.port}/pactline`);
    cleanup.push(async () => {
      await p.end().catch(() => undefined);
      for (const socket of stalled.sockets) socket.destroy();
      await new Promise((resolve) => stalled.server.close(resolve));
    });
    return { pool: p, ...stalled };
  }

  it("fails a connection that never completes the handshake", async () => {
    const { pool: p } = await pool({ PG_CONNECT_TIMEOUT_MS: "100" }, true);
    const error = await p.query("SELECT 1").catch((e: unknown) => e);
    expect(isTimeoutError(error)).toBe(true);
  });

  it("fails a query that never gets a reply", async () => {
    const { pool: p } = await pool({ PG_QUERY_TIMEOUT_MS: "100" });
    const error = await p.query("SELECT 1").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("Query read timeout");
    expect(isTimeoutError(error)).toBe(true);
  });

  it("closes a checked-out client after its query times out, so the pool does not hand the stall on", async () => {
    const { pool: p, sockets } = await pool({ PG_QUERY_TIMEOUT_MS: "100" });
    const client = await p.connect();
    await expect(client.query("BEGIN")).rejects.toThrow("Query read timeout");
    // What drizzle does on failure: roll back, then release without an error.
    await expect(client.query("ROLLBACK")).rejects.toThrow();
    client.release();

    await vi.waitFor(() => expect(sockets[0]?.destroyed || sockets[0]?.readableEnded).toBe(true));
    expect(p.totalCount).toBe(0);
  });
});
