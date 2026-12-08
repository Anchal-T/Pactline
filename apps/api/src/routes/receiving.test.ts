import { afterEach, beforeEach, expect, it } from "vitest";
import { createApp } from "../app.js";
import { issueSession } from "../auth.js";
import { RECEIVING_BODY_LIMIT_BYTES } from "./receiving.js";

const saved = { db: process.env.DATABASE_URL, secret: process.env.PACTLINE_AUTH_SECRET, openai: process.env.OPENAI_API_KEY };
beforeEach(() => {
  delete process.env.DATABASE_URL;
  delete process.env.OPENAI_API_KEY;
  process.env.PACTLINE_AUTH_SECRET = "receiving-test-secret";
});
afterEach(() => {
  if (saved.db === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = saved.db;
  if (saved.secret === undefined) delete process.env.PACTLINE_AUTH_SECRET; else process.env.PACTLINE_AUTH_SECRET = saved.secret;
  if (saved.openai === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = saved.openai;
});

const sha = `sha256:${"a".repeat(64)}`;

function body(imageUrl = "data:image/jpeg;base64,/9j/4AAQ") {
  return {
    po_line_id: "pol-001",
    units: [{
      unit_id: "pump-1",
      photos: [{ evidence_ref: "ev-1", uri: "receiving-upload://ev-1", content_hash: sha, captured_at: "2026-12-05T10:00:00Z", image_url: imageUrl }],
    }],
  };
}

function post(payload: unknown, role: "PROCUREMENT_MANAGER" | "VIEWER" = "PROCUREMENT_MANAGER") {
  const { token } = issueSession({ actor: "tester", role });
  return createApp().request("/api/receiving/verify", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(payload),
  });
}

it("rejects an invalid body with 400 and the schema issues", async () => {
  const res = await post({ po_line_id: "pol-001", units: [] });
  expect(res.status).toBe(400);
  const json = await res.json() as { issues: unknown[] };
  expect(json.issues.length).toBeGreaterThan(0);
});

it("rejects a body that is not JSON with 400", async () => {
  const { token } = issueSession({ actor: "tester", role: "PROCUREMENT_MANAGER" });
  const res = await createApp().request("/api/receiving/verify", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: "{not json",
  });
  expect(res.status).toBe(400);
});

it("forbids VIEWER from running a receipt check", async () => {
  const res = await post(body(), "VIEWER");
  expect(res.status).toBe(403);
});

it("answers 413 for a photo over the 6 MB cap", async () => {
  const oversized = `data:image/jpeg;base64,${"A".repeat(8_000_001)}`;
  const res = await post(body(oversized));
  expect(res.status).toBe(413);
});

it("answers with the sandbox snapshot when the database is not configured", async () => {
  const res = await post({ ...body(), po_line_id: "pol-pump-001" });
  expect(res.status).toBe(200);
  const json = await res.json() as {
    status: string;
    result: { disposition_recommendation: string; quantity: { required_qty: number } };
  };
  // No vision reader is configured, so no nameplate is read and the check abstains rather than accepting.
  expect(json.status).toBe("ABSTAINED");
  expect(json.result.disposition_recommendation).toBe("HOLD");
  expect(json.result.quantity.required_qty).toBe(2);
});

it("answers 413 for a chunked body over the byte cap when no Content-Length is sent", async () => {
  const { token } = issueSession({ actor: "tester", role: "PROCUREMENT_MANAGER" });
  const chunk = new TextEncoder().encode("x".repeat(1024 * 1024));
  let sent = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent > RECEIVING_BODY_LIMIT_BYTES) {
        controller.close();
        return;
      }
      controller.enqueue(chunk);
      sent += chunk.byteLength;
    },
  });
  const request = new Request("http://api.test/api/receiving/verify", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: stream,
    duplex: "half",
  } as RequestInit);
  expect(request.headers.get("content-length")).toBeNull();
  const res = await createApp().request(request);
  expect(res.status).toBe(413);
});
