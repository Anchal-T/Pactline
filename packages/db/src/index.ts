// WorldStore – Neon Postgres via node-postgres + Drizzle ORM.
// Sole owner of canonical world state per AGENTS.md.
export {
  connect,
  poolConfig,
  createPool,
  createDb,
  getDb,
  closeDefaultPool,
  db,
  isTimeoutError,
  type ConnectOptions,
  type DB,
  type DbHandle,
  type PgPool,
  type PgPoolClient,
} from "./client.js";
export { migrate, applyMigrations, MIGRATIONS_DIR } from "./migrate.js";
export { seed, toNetwork, transcriptionDocuments, type SeedSummary } from "./seed.js";
export * from "./schema/index.js";
export * from "./stores/index.js";
export { IncidentStore, s1DriftReasons, type S1TaskPin, type IncidentSummaryRow, type IncidentDetailRow, type IncidentTimelineRow } from "./stores/incident-store.js";
