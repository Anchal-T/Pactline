// WS /ws/incidents — real-time incident state push to frontend
// WS /ws/agent-activity — live agent action stream
// Broadcasts on every IncidentRuntime tick that produces state changes
import { connect } from "@pactline/db";
import type { PgPool, PgPoolClient } from "@pactline/db";

export const INCIDENT_CHANGE_CHANNEL = "pactline_incident_changes";
const RECONNECT_MS = 5_000;

export interface IncidentNotifier {
  notifyIncidentCreated(incidentId: string): void;
  notifyIncidentUpdated(incidentId: string): void;
  notifyIncidentDeleted(incidentId: string): void;
}

interface IncidentChange {
  type: "incident_created" | "incident_updated" | "incident_deleted";
  incidentId: string;
}

/** Convert the transactional Postgres notification into the existing WebSocket message contract. */
export function dispatchIncidentChange(payload: string, notifier: IncidentNotifier): boolean {
  let change: unknown;
  try {
    change = JSON.parse(payload);
  } catch {
    return false;
  }

  if (typeof change !== "object" || change === null) return false;
  const { type, incidentId } = change as Partial<IncidentChange>;
  if (typeof incidentId !== "string" || incidentId.length === 0) return false;

  switch (type) {
    case "incident_created":
      notifier.notifyIncidentCreated(incidentId);
      return true;
    case "incident_updated":
      notifier.notifyIncidentUpdated(incidentId);
      return true;
    case "incident_deleted":
      notifier.notifyIncidentDeleted(incidentId);
      return true;
    default:
      return false;
  }
}

interface ActiveConnection {
  pool: PgPool;
  client: PgPoolClient;
  closed: boolean;
  onNotification(message: { channel?: string; payload?: string }): void;
  onError(error: Error): void;
  onEnd(): void;
}

export interface IncidentNotificationListener {
  stop(): Promise<void>;
}

/**
 * Listen on a direct PostgreSQL connection so worker-process incident writes can notify the API process.
 * A failed listener reconnects; WebSocket consumers keep their polling fallback while it is unavailable.
 */
export function startIncidentNotificationListener(
  notifier: IncidentNotifier,
  options: { url?: string; retryMs?: number; logger?: Pick<Console, "info" | "warn"> } = {},
): IncidentNotificationListener {
  const url = options.url ?? (process.env.DATABASE_URL_UNPOOLED?.trim() || process.env.DATABASE_URL?.trim());
  const logger = options.logger ?? console;
  const retryMs = options.retryMs ?? RECONNECT_MS;
  if (!url) return { stop: async () => undefined };

  try {
    if (new URL(url).hostname.includes("-pooler.")) {
      logger.warn("Incident WebSocket notifications need a direct DATABASE_URL_UNPOOLED; polling remains active.");
      return { stop: async () => undefined };
    }
  } catch {
    // Let the normal connection path report malformed URLs and retry them like other connection errors.
  }

  let stopped = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let opening: Promise<void> | undefined;
  let active: ActiveConnection | undefined;

  const scheduleReconnect = (error?: unknown) => {
    if (stopped || retryTimer) return;
    if (error) logger.warn(`Incident notification listener disconnected; retrying in ${retryMs}ms.`);
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      start();
    }, retryMs);
  };

  const disconnect = async (connection: ActiveConnection, error?: Error) => {
    if (connection.closed) return;
    connection.closed = true;
    connection.client.removeListener("notification", connection.onNotification);
    connection.client.removeListener("error", connection.onError);
    connection.client.removeListener("end", connection.onEnd);
    if (active === connection) active = undefined;
    try {
      connection.client.release(error);
    } catch {
      // The pool may already have discarded a client after its connection failed.
    }
    await connection.pool.end().catch(() => undefined);
    scheduleReconnect(error);
  };

  const open = async () => {
    let pool: PgPool | undefined;
    let client: PgPoolClient | undefined;
    let connection: ActiveConnection | undefined;
    try {
      ({ pool } = await connect({ url, max: 1 }));
      client = await pool.connect();
      if (stopped) {
        client.release();
        await pool.end();
        return;
      }

      connection = {
        pool,
        client,
        closed: false,
        onNotification: (message) => {
          if (message.channel !== INCIDENT_CHANGE_CHANNEL || !message.payload) return;
          if (!dispatchIncidentChange(message.payload, notifier)) {
            logger.warn("Ignoring malformed incident change notification.");
          }
        },
        onError: (error) => void disconnect(connection!, error),
        onEnd: () => void disconnect(connection!),
      };
      active = connection;
      client.on("notification", connection.onNotification);
      client.on("error", connection.onError);
      client.on("end", connection.onEnd);
      await client.query(`LISTEN ${INCIDENT_CHANGE_CHANNEL}`);

      if (stopped) await disconnect(connection);
      else logger.info("Listening for committed incident changes from PostgreSQL.");
    } catch (error) {
      if (connection) {
        await disconnect(connection, error instanceof Error ? error : new Error(String(error)));
      } else {
        try {
          client?.release(error instanceof Error ? error : undefined);
        } catch {
          // The pool may already have discarded a client after a connection error.
        }
        await pool?.end().catch(() => undefined);
        scheduleReconnect(error);
      }
    }
  };

  function start() {
    if (stopped || active || opening) return;
    opening = open().finally(() => {
      opening = undefined;
    });
  }

  start();
  return {
    async stop() {
      stopped = true;
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = undefined;
      await opening;
      if (active) await disconnect(active);
    },
  };
}
