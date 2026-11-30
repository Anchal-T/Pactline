import { useEffect, useRef, useCallback } from "react";

interface IncidentUpdate {
  type: "incident_updated" | "incident_created" | "incident_deleted" | "connected";
  incidentId?: string;
  timestamp: string;
  data?: unknown;
}

type MessageHandler = (update: IncidentUpdate) => void;

const WS_URL = process.env.NEXT_PUBLIC_API_URL?.replace(/^http/, "ws") ?? "ws://localhost:3001";
const WS_PATH = "/ws/incidents";

/**
 * Hook to subscribe to WebSocket incident updates.
 * Automatically reconnects on disconnect.
 */
export function useIncidentWebSocket(onUpdate: MessageHandler) {
  const wsRef = useRef<WebSocket | null>(null);
  const reconnectTimerRef = useRef<NodeJS.Timeout | null>(null);
  const onUpdateRef = useRef(onUpdate);

  // Keep callback ref up to date
  useEffect(() => {
    onUpdateRef.current = onUpdate;
  }, [onUpdate]);

  const connect = useCallback(() => {
    if (typeof window === "undefined") return; // SSR guard

    try {
      const ws = new WebSocket(`${WS_URL}${WS_PATH}`);

      ws.onopen = () => {
        console.log("WebSocket connected");
        // Clear any pending reconnect
        if (reconnectTimerRef.current) {
          clearTimeout(reconnectTimerRef.current);
          reconnectTimerRef.current = null;
        }
      };

      ws.onmessage = (event) => {
        try {
          const update = JSON.parse(event.data) as IncidentUpdate;
          if (update.type !== "connected") {
            onUpdateRef.current(update);
          }
        } catch (err) {
          console.error("Failed to parse WebSocket message:", err);
        }
      };

      ws.onerror = () => {
        // WebSocket errors are often benign (e.g., connection refused during dev restart)
        // Silently ignore - reconnection logic will handle it
      };

      ws.onclose = () => {
        console.log("WebSocket disconnected, reconnecting in 5s...");
        wsRef.current = null;

        // Reconnect after 5 seconds
        reconnectTimerRef.current = setTimeout(() => {
          connect();
        }, 5000);
      };

      wsRef.current = ws;
    } catch (err) {
      console.error("Failed to create WebSocket:", err);
      // Retry connection after 5 seconds
      reconnectTimerRef.current = setTimeout(() => {
        connect();
      }, 5000);
    }
  }, []);

  useEffect(() => {
    connect();

    return () => {
      // Cleanup on unmount
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
      if (reconnectTimerRef.current) {
        clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
    };
  }, [connect]);

  return wsRef.current;
}
