import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createApp } from "./app.js";
import { authorizeWebSocketUpgrade } from "./websocket.js";

const secret = "security-check-secret";
process.env.PACTLINE_AUTH_SECRET = secret;
process.env.WEB_ORIGIN = "https://dashboard.pactline.test";

function token(): string {
  const payload = Buffer.from(JSON.stringify({ actor: "test-manager", role: "PROJECT_MANAGER", exp: Math.floor(Date.now() / 1000) + 60 })).toString("base64url");
  return `${payload}.${createHmac("sha256", secret).update(payload).digest("base64url")}`;
}

const app = createApp();
const unauthenticated = await app.fetch(new Request("http://api.test/api/approvals"));
assert.equal(unauthenticated.status, 401);
assert.equal(unauthenticated.headers.get("x-content-type-options"), "nosniff");
assert.equal(unauthenticated.headers.get("x-frame-options"), "DENY");

const simpleWrite = await app.fetch(new Request("http://api.test/api/approvals/approval-budget-increase/decide", {
  method: "POST", headers: { authorization: `Bearer ${token()}`, "content-type": "text/plain" }, body: '{"decision":"APPROVE"}',
}));
assert.equal(simpleWrite.status, 415);

assert.equal(authorizeWebSocketUpgrade(new Headers({ origin: "https://evil.example", authorization: `Bearer ${token()}` })), false);
assert.equal(authorizeWebSocketUpgrade(new Headers({ origin: "https://dashboard.pactline.test" })), false);
assert.equal(authorizeWebSocketUpgrade(new Headers({ origin: "https://dashboard.pactline.test", authorization: `Bearer ${token()}` })), true);
console.log("API security checks passed");
