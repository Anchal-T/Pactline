import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createApp } from "./app.js";
import { authorizeWebSocketUpgrade, websocketUpgradePath } from "./websocket.js";

const secret = "security-check-secret";
process.env.PACTLINE_AUTH_SECRET = secret;
process.env.WEB_ORIGIN = "https://dashboard.pactline.test";
process.env.PACTLINE_AUTH_USERS_JSON = JSON.stringify([{ email: "manager@example.com", password: "correct-password", actor: "manager-001", role: "PROJECT_MANAGER" }]);

function token(): string {
  const payload = Buffer.from(JSON.stringify({ actor: "test-manager", role: "PROJECT_MANAGER", exp: Math.floor(Date.now() / 1000) + 60 })).toString("base64url");
  return `${payload}.${createHmac("sha256", secret).update(payload).digest("base64url")}`;
}

const app = createApp();
const login = await app.fetch(new Request("http://api.test/auth/session", {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "manager@example.com", password: "correct-password" }),
}));
assert.equal(login.status, 200);
const issued = await login.json() as { token: string };
assert.equal(typeof issued.token, "string");
for (let attempt = 0; attempt < 5; attempt++) {
  const rejected = await app.fetch(new Request("http://api.test/auth/session", {
    method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.10" }, body: JSON.stringify({ email: "locked@example.com", password: "wrong-password" }),
  }));
  assert.equal(rejected.status, attempt === 4 ? 429 : 401);
}
const locked = await app.fetch(new Request("http://api.test/auth/session", {
  method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.10" }, body: JSON.stringify({ email: "locked@example.com", password: "wrong-password" }),
}));
assert.equal(locked.status, 429);
const authorized = await app.fetch(new Request("http://api.test/api/approvals", { headers: { authorization: `Bearer ${issued.token}` } }));
assert.equal(authorized.status, 200);
const unauthenticated = await app.fetch(new Request("http://api.test/api/approvals"));
assert.equal(unauthenticated.status, 401);
assert.equal(unauthenticated.headers.get("x-content-type-options"), "nosniff");
assert.equal(unauthenticated.headers.get("x-frame-options"), "DENY");

const simpleWrite = await app.fetch(new Request("http://api.test/api/approvals/approval-budget-increase/decide", {
  method: "POST", headers: { authorization: `Bearer ${issued.token}`, "content-type": "text/plain" }, body: '{"decision":"APPROVE"}',
}));
assert.equal(simpleWrite.status, 415);

assert.equal(authorizeWebSocketUpgrade(new Headers({ origin: "https://evil.example", authorization: `Bearer ${token()}` })), false);
assert.equal(authorizeWebSocketUpgrade(new Headers({ origin: "https://dashboard.pactline.test" })), false);
assert.equal(authorizeWebSocketUpgrade(new Headers({ origin: "https://dashboard.pactline.test", authorization: `Bearer ${token()}` })), true);
assert.equal(authorizeWebSocketUpgrade(new Headers({ origin: "https://dashboard.pactline.test", "sec-websocket-protocol": `pactline.auth.${issued.token}` })), true);
assert.equal(websocketUpgradePath("/wrong"), "/wrong");
assert.equal(websocketUpgradePath("http://["), null);
console.log("API security checks passed");
