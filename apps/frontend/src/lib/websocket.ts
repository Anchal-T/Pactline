import { useEffect, useRef, useCallback } from "react";
import { currentSession } from "./session";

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
  const isMountedRef = useRef(true);

  // Keep callback ref up to date
  useEffect(() => {
    onUpdateRef.current = onUpdate;
  }, [onUpdate]);

  const connect = useCallback(() => {
    if (typeof window === "undefined") return; // SSR guard
    if (!isMountedRef.current) return; // Don't reconnect if unmounted

    try {
      const session = currentSession();
      if (!session) return;
      const ws = new WebSocket(`${WS_URL}${WS_PATH}`, `pactline.auth.${session.token}`);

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
        console.log("WebSocket disconnected");
        wsRef.current = null;

        // Only reconnect if component is still mounted
        if (isMountedRef.current) {
          console.log("Reconnecting in 5s...");
          reconnectTimerRef.current = setTimeout(() => {
            connect();
          }, 5000);
        }
      };

      wsRef.current = ws;
    } catch (err) {
      console.error("Failed to create WebSocket:", err);
      // Retry connection after 5 seconds only if still mounted
      if (isMountedRef.current) {
        reconnectTimerRef.current = setTimeout(() => {
          connect();
        }, 5000);
      }
    }
  }, []);

  useEffect(() => {
    isMountedRef.current = true;
    connect();

    return () => {
      // Mark as unmounted to prevent reconnection
      isMountedRef.current = false;
      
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
