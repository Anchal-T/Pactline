const SESSION_KEY = "pactline.session";

export interface BrowserSession {
  readonly token: string;
  readonly actor: string;
  readonly role: string;
  readonly expiresAt: string;
}

export function currentSession(): BrowserSession | null {
  if (typeof window === "undefined") return null;
  try {
    const value: unknown = JSON.parse(window.sessionStorage.getItem(SESSION_KEY) ?? "null");
    if (!value || typeof value !== "object") return null;
    const session = value as Record<string, unknown>;
    if (typeof session.token !== "string" || typeof session.actor !== "string" || typeof session.role !== "string"
      || typeof session.expiresAt !== "string" || Date.parse(session.expiresAt) <= Date.now()) {
      window.sessionStorage.removeItem(SESSION_KEY);
      return null;
    }
    return {
      token: session.token,
      actor: session.actor,
      role: session.role,
      expiresAt: session.expiresAt,
    };
  } catch { return null; }
}

export function storeSession(session: BrowserSession): void {
  window.sessionStorage.setItem(SESSION_KEY, JSON.stringify(session));
}

export function clearSession(): void {
  if (typeof window !== "undefined") window.sessionStorage.removeItem(SESSION_KEY);
}
