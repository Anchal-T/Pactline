import { readdirSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import { createPool, NO_QUERY_TIMEOUT_MS } from "./client.js";

/*
 * Applies migrations/NNNN_*.sql in order, inside one transaction per file, recording each in
 * <schema>.__pl_migrations. Written in-house rather than drizzle-kit migrate so that (a) it uses the
 * same DNS-tolerant connection as the app and (b) the same files can be applied to a throwaway
 * schema for tests: drizzle-kit hardcodes "public". in foreign keys, which is rewritten here.
 */

export const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");

const ident = (s: string) => {
  if (!/^[a-z_][a-z0-9_]*$/.test(s)) throw new Error(`unsafe schema name: ${s}`);
  return `"${s}"`;
};

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/**
 * Reads a migration with line endings normalised to LF, so a Windows checkout (core.autocrlf) and a
 * Linux one hash the same file identically. `legacySha` is the CRLF hash that runs before this
 * normalisation recorded on Windows; it is still accepted and rewritten to the LF hash.
 */
function readMigration(file: string) {
  const text = readFileSync(join(MIGRATIONS_DIR, file), "utf8").replace(/\r\n/g, "\n");
  return { text, sha: sha256(text), legacySha: sha256(text.replace(/\n/g, "\r\n")) };
}

export async function migrate(pool: pg.Pool, schema = "public"): Promise<string[]> {
  const files = readdirSync(MIGRATIONS_DIR).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();
  const connection = await pool.connect();
  // DDL and the advisory-lock wait may outlast the app's query timeouts, so this session runs without them.
  // node-postgres reads a per-query query_timeout that its type definitions omit.
  const client = {
    query: <R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, values?: unknown[]): Promise<pg.QueryResult<R>> =>
      connection.query<R>({ text, values, query_timeout: NO_QUERY_TIMEOUT_MS } as pg.QueryConfig),
  };
  const applied: string[] = [];
  try {
    await client.query("SET statement_timeout = 0");
    await client.query("SET idle_in_transaction_session_timeout = 0");
    await client.query(`CREATE SCHEMA IF NOT EXISTS ${ident(schema)}`);
    await client.query(`SET search_path TO ${ident(schema)}`);
    await client.query(`CREATE TABLE IF NOT EXISTS __pl_migrations (name text PRIMARY KEY, sha256 text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);
    // Serialise concurrent migrators on this schema.
    await client.query("SELECT pg_advisory_lock(hashtext($1))", [`pl_migrate:${schema}`]);
    const done = new Map((await client.query<{ name: string; sha256: string }>("SELECT name, sha256 FROM __pl_migrations")).rows.map((r) => [r.name, r.sha256]));

    // Preserve migration history if the database was previously migrated via drizzle-kit
    // (which records applied migrations in drizzle.__drizzle_migrations or __drizzle_migrations).
    if (done.size === 0 && schema === "public") {
      const drizzleCountRes = await client
        .query<{ cnt: string }>(
          `SELECT count(*)::text AS cnt FROM drizzle.__drizzle_migrations`,
        )
        .catch(() =>
          client
            .query<{ cnt: string }>(`SELECT count(*)::text AS cnt FROM __drizzle_migrations`)
            .catch(() => null),
        );
      const priorCount = drizzleCountRes ? Number(drizzleCountRes.rows[0]?.cnt ?? 0) : 0;
      if (priorCount > 0) {
        await client.query("BEGIN");
        try {
          for (const file of files.slice(0, priorCount)) {
            const { sha } = readMigration(file);
            await client.query(
              "INSERT INTO __pl_migrations (name, sha256) VALUES ($1, $2) ON CONFLICT (name) DO NOTHING",
              [file, sha],
            );
            done.set(file, sha);
          }
          await client.query("COMMIT");
        } catch (err) {
          await client.query("ROLLBACK");
          throw err;
        }
      }
    }

    for (const file of files) {
      const { text, sha, legacySha } = readMigration(file);
      const prior = done.get(file);
      if (prior) {
        if (prior === legacySha) {
          await client.query("UPDATE __pl_migrations SET sha256 = $2 WHERE name = $1", [file, sha]);
        } else if (prior !== sha) {
          throw new Error(`migration ${file} changed after it was applied`);
        }
        continue;
      }
      const body = text.replaceAll('"public".', `${ident(schema)}.`);
      await client.query("BEGIN");
      try {
        for (const stmt of body.split("--> statement-breakpoint")) if (stmt.trim()) await client.query(stmt);
        await client.query("INSERT INTO __pl_migrations (name, sha256) VALUES ($1, $2)", [file, sha]);
        await client.query("COMMIT");
        applied.push(file);
      } catch (err) {
        await client.query("ROLLBACK");
        throw new Error(`migration ${file} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  } finally {
    await client.query("SELECT pg_advisory_unlock(hashtext($1))", [`pl_migrate:${schema}`]).catch(() => undefined);
    const reset = await client.query("RESET statement_timeout; RESET idle_in_transaction_session_timeout").then(() => true, () => false);
    // A connection that cannot restore its timeouts is closed rather than returned to the pool without them.
    connection.release(reset ? undefined : new Error("could not restore session timeouts after migrating"));
  }
  return applied;
}

/**
 * Applies migrations using either an existing pg.Pool or a connection string
 * (defaulting to DATABASE_URL_UNPOOLED ?? DATABASE_URL).
 */
export async function applyMigrations(
  poolOrUrl: pg.Pool | string | undefined = process.env.DATABASE_URL_UNPOOLED ?? process.env.DATABASE_URL,
  schema = "public",
): Promise<string[]> {
  if (typeof poolOrUrl === "string" || poolOrUrl === undefined) {
    const pool = createPool(poolOrUrl);
    try {
      return await migrate(pool, schema);
    } finally {
      await pool.end();
    }
  }
  return migrate(poolOrUrl, schema);
}
