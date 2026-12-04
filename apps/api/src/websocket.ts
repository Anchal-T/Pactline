import { WebSocketServer, WebSocket } from "ws";
import type { Server } from "node:http";
import { authenticateWebSocket, allowedWebOrigins } from "./auth.js";

interface IncidentUpdate {
  type: "incident_updated" | "incident_created" | "incident_deleted";
  incidentId: string;
  timestamp: string;
  data?: unknown;
}

/** Shared with regression checks so origin and authentication are never bypassed at upgrade. */
export function authorizeWebSocketUpgrade(headers: Headers): boolean {
  const origin = headers.get("origin");
  return Boolean(origin && allowedWebOrigins().includes(origin) && authenticateWebSocket(headers));
}

export function websocketUpgradePath(requestTarget: string | undefined): string | null {
  try { return new URL(requestTarget ?? "/", "http://pactline.invalid").pathname; }
  catch { return null; }
}

class IncidentWebSocketManager {
  private wss: WebSocketServer | null = null;
  private clients: Set<WebSocket> = new Set();

  initialize(server: Server) {
    this.wss = new WebSocketServer({ noServer: true });
    server.on("upgrade", (request, socket, head) => {
      const pathname = websocketUpgradePath(request.url);
      if (!pathname) {
        socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      if (pathname !== "/ws/incidents") {
        socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      if (!authorizeWebSocketUpgrade(new Headers(request.headers as Record<string, string>))) {
        socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      this.wss?.handleUpgrade(request, socket, head, (ws) => this.wss?.emit("connection", ws, request));
    });

    this.wss.on("connection", (ws: WebSocket) => {
      console.log("WebSocket client connected");
      this.clients.add(ws);

      ws.on("close", () => {
        console.log("WebSocket client disconnected");
        this.clients.delete(ws);
      });

      ws.on("error", (error) => {
        console.error("WebSocket error:", error);
        this.clients.delete(ws);
      });

      // Send initial connection confirmation
      ws.send(JSON.stringify({
        type: "connected",
        timestamp: new Date().toISOString(),
      }));
    });

    console.log("WebSocket server initialized on /ws/incidents");
  }

  /**
   * Broadcast an incident update to all connected clients.
   */
  broadcast(update: IncidentUpdate) {
    const message = JSON.stringify(update);
    
    this.clients.forEach((client) => {
      if (client.readyState === WebSocket.OPEN) {
        client.send(message);
      }
    });

    console.log(`Broadcast to ${this.clients.size} clients: ${update.type} - ${update.incidentId}`);
  }

  /**
   * Notify clients of an incident update.
   */
  notifyIncidentUpdated(incidentId: string, data?: unknown) {
    this.broadcast({
      type: "incident_updated",
      incidentId,
      timestamp: new Date().toISOString(),
      data,
    });
  }

  /**
   * Notify clients of a new incident.
   */
  notifyIncidentCreated(incidentId: string, data?: unknown) {
    this.broadcast({
      type: "incident_created",
      incidentId,
      timestamp: new Date().toISOString(),
      data,
    });
  }

  /**
   * Notify clients of an incident deletion/closure.
   */
  notifyIncidentDeleted(incidentId: string) {
    this.broadcast({
      type: "incident_deleted",
      incidentId,
      timestamp: new Date().toISOString(),
    });
  }

  /**
   * Get the number of connected clients.
   */
  get clientCount(): number {
    return this.clients.size;
  }

  /**
   * Close all connections and cleanup.
   */
  close() {
    this.clients.forEach((client) => client.close());
    this.wss?.close();
    this.clients.clear();
    console.log("WebSocket server closed");
  }
}

export const wsManager = new IncidentWebSocketManager();
