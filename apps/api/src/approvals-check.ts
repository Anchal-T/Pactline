// Approval invalidation (invariant 4, scenario 6): the pure derivation, then the routes in mock mode (no database).
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { classifyApproval, explainInvalidation, pinDrift, type Pins } from "./approval-invalidation.js";
import { createApp } from "./app.js";
import type { InvalidatedApproval } from "./routes/approvals.js";

delete process.env.DATABASE_URL;
const secret = "approvals-check-secret";
process.env.PACTLINE_AUTH_SECRET = secret;

const NOW = new Date("2026-12-26T12:00:00Z");
const pins = (p: Partial<Pins>): Pins => ({ requirement_rev: null, config_rev: null, offer_rev: null, plan_rev: null, schedule_rev: null, ...p });
const approved = pins({ requirement_rev: "reqset-pump-r2", offer_rev: "offer-bg-e1510-r1", plan_rev: "plan-r2" });

// pinDrift uses the gateway's rule: every pin, null included, must equal the current one.
assert.deepEqual(pinDrift(approved, approved), []);
assert.deepEqual(pinDrift(approved, null), [], "no revisions row: nothing to compare");
const offerRevised = pinDrift(approved, { ...approved, offer_rev: "offer-bg-e1510-r2" });
assert.deepEqual(offerRevised, [{ pin: "offer_rev", label: "Supplier offer", approved: "offer-bg-e1510-r1", current: "offer-bg-e1510-r2" }]);
assert.deepEqual(pinDrift(approved, { ...approved, schedule_rev: "sched-r5" }).map((c) => c.pin), ["schedule_rev"]);

// Plain-language reasons.
assert.equal(
  explainInvalidation("REVISED", offerRevised, "Supplier offer revised"),
  "Supplier offer revised from offer-bg-e1510-r1 to offer-bg-e1510-r2 after approval — re-approval required.",
);
const both = pinDrift(approved, { ...approved, requirement_rev: "reqset-pump-r3", offer_rev: "offer-bg-e1510-r2" });
assert.equal(
  explainInvalidation("REVISED", both, null),
  "Requirement set revised from reqset-pump-r2 to reqset-pump-r3 and supplier offer revised from offer-bg-e1510-r1 to offer-bg-e1510-r2 after approval — re-approval required.",
);
assert.equal(explainInvalidation("REVISED", [], "Product configuration revised"), "Product configuration revised after approval — re-approval required.");
assert.match(explainInvalidation("REQUEST_STALE", offerRevised, null), /^Supplier offer revised .* cannot be approved\.$/);

// Classification.
const granted = { outcome: "GRANTED", decision: "APPROVED", pins: approved, invalidatedAt: null, expiresAt: new Date("2026-12-27T00:00:00Z") };
assert.equal(classifyApproval(granted, approved, NOW), null, "a current grant is still usable");
assert.deepEqual(classifyApproval({ ...granted, invalidatedAt: new Date("2026-12-26T09:00:00Z") }, approved, NOW), { kind: "REVISED", at: new Date("2026-12-26T09:00:00Z") });
assert.deepEqual(classifyApproval({ ...granted, expiresAt: NOW }, approved, NOW), { kind: "EXPIRED", at: NOW });
const pending = { outcome: "PENDING", decision: "PENDING", pins: approved, invalidatedAt: null, expiresAt: new Date("2026-12-27T00:00:00Z") };
assert.equal(classifyApproval(pending, approved, NOW), null);
assert.equal(classifyApproval(pending, null, NOW), null, "a request with no revisions row is left to the gateway");
assert.deepEqual(classifyApproval(pending, { ...approved, plan_rev: "plan-r3" }, NOW), { kind: "REQUEST_STALE", at: null });
assert.deepEqual(classifyApproval({ ...pending, expiresAt: new Date("2026-12-26T11:00:00Z") }, approved, NOW)?.kind, "REQUEST_EXPIRED");
assert.equal(classifyApproval({ ...granted, outcome: "REJECTED", decision: "REJECTED" }, { ...approved, plan_rev: "plan-r3" }, NOW), null, "rejections are not invalidations");
// A grant whose action was confirmed did its job: neither expiry nor a later revision lists it as needing re-approval.
assert.equal(classifyApproval({ ...granted, expiresAt: NOW, used: true }, approved, NOW), null);
assert.equal(classifyApproval({ ...granted, invalidatedAt: NOW, used: true }, approved, NOW), null);
assert.match(explainInvalidation("EXPIRED", [], null), /no confirmed action/);
// A grant whose pins drifted with no invalidated_at (a revision raced the grant) still cannot authorize.
assert.deepEqual(classifyApproval(granted, { ...approved, offer_rev: "offer-bg-e1510-r2" }, NOW), { kind: "REVISED", at: null });
// REQUEST_INFO keeps outcome PENDING: it is still awaiting a decision and goes stale like PENDING does.
const asked = { ...pending, decision: "REQUEST_INFO" };
assert.equal(classifyApproval(asked, approved, NOW), null);
assert.deepEqual(classifyApproval(asked, { ...approved, plan_rev: "plan-r3" }, NOW), { kind: "REQUEST_STALE", at: null });

// Routes.
function bearer(role: string): string {
  const payload = Buffer.from(JSON.stringify({ actor: "check-user", role, exp: Math.floor(Date.now() / 1000) + 60 })).toString("base64url");
  return `Bearer ${payload}.${createHmac("sha256", secret).update(payload).digest("base64url")}`;
}
const app = createApp();
const get = (path: string, role = "PROJECT_MANAGER") => app.fetch(new Request(`http://api.test${path}`, { headers: { authorization: bearer(role) } }));

assert.equal((await app.fetch(new Request("http://api.test/api/approvals/invalidated"))).status, 401, "behind the API auth middleware");

const res = await get("/api/approvals/invalidated", "VIEWER");
assert.equal(res.status, 200, "a read: viewers may see it");
const body = (await res.json()) as { approvals: InvalidatedApproval[]; total: number };
assert.equal(body.total, body.approvals.length);
const byId = new Map(body.approvals.map((a) => [a.approval_id, a]));

const apr001 = byId.get("apr-001");
assert.ok(apr001, "scenario 6: apr-001 is listed");
assert.equal(apr001.kind, "REVISED");
assert.equal(apr001.granted_by, "eor-001");
assert.ok(apr001.invalidated_at);
assert.deepEqual(apr001.changed_pins.map((c) => [c.pin, c.approved, c.current]), [["offer_rev", "quote-bg-001-rev1", "quote-bg-001-rev2"]]);
assert.equal(apr001.explanation, "Supplier offer revised from quote-bg-001-rev1 to quote-bg-001-rev2 after approval — re-approval required.");

const apr002 = byId.get("apr-002");
assert.equal(apr002?.kind, "REVISED", "invalidation outranks the later expiry");
assert.equal(apr002?.trigger?.record_id, "plan:plan-inc-demo-001-rev3:r3");
assert.equal(byId.get("apr-003")?.kind, "EXPIRED");
assert.deepEqual(byId.get("apr-003")?.changed_pins, []);

// `/invalidated` is not swallowed by `/:id`.
assert.equal((await get("/api/approvals/apr-001")).status, 404);

// The pending queue still lists only decidable requests.
const pendingRes = (await (await get("/api/approvals?status=PENDING")).json()) as { approvals: Array<{ approval_id: string; status: string }> };
assert.ok(pendingRes.approvals.every((a) => a.status === "PENDING"));
assert.ok(!pendingRes.approvals.some((a) => byId.has(a.approval_id)), "nothing invalidated is actionable");

// Request More Info does not strand the request: it stays in the awaiting-decision queue and can still be decided.
const post = (path: string, payload: unknown) =>
  app.fetch(new Request(`http://api.test${path}`, { method: "POST", headers: { authorization: bearer("PROJECT_MANAGER"), "content-type": "application/json" }, body: JSON.stringify(payload) }));
const askedRes = await post("/api/approvals/approval-budget-increase/decide", { decision: "REQUEST_INFO", reason: "Confirm the freight quote" });
assert.equal(askedRes.status, 200);
const awaiting = (await (await get("/api/approvals?status=PENDING,REQUEST_INFO")).json()) as { approvals: Array<{ approval_id: string; status: string }> };
assert.equal(awaiting.approvals.find((a) => a.approval_id === "approval-budget-increase")?.status, "REQUEST_INFO");
assert.equal((await post("/api/approvals/approval-budget-increase/decide", { decision: "APPROVE" })).status, 200, "decidable after the answer");
assert.equal((await post("/api/approvals/approval-budget-increase/decide", { decision: "APPROVE" })).status, 409, "but only once");

console.log("Approval invalidation checks passed");
