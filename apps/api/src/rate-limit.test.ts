import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { rateLimit, TokenBucketLimiter } from "./rate-limit.js";

describe("TokenBucketLimiter", () => {
  it("allows the capacity in a burst, then refuses with a retry interval", () => {
    let now = 0;
    const limiter = new TokenBucketLimiter(3, 1, () => now);
    expect([limiter.take("a"), limiter.take("a"), limiter.take("a")].every((r) => r.allowed)).toBe(true);
    const refused = limiter.take("a");
    expect(refused).toEqual({ allowed: false, retryAfterSeconds: 1 });
  });

  it("refills over time and keeps keys independent", () => {
    let now = 0;
    const limiter = new TokenBucketLimiter(2, 2, () => now);
    limiter.take("a");
    limiter.take("a");
    expect(limiter.take("a").allowed).toBe(false);
    expect(limiter.take("b").allowed).toBe(true);
    now = 500; // half a second at 2 tokens per second refills one token
    expect(limiter.take("a").allowed).toBe(true);
  });

  it("does not let the bucket exceed capacity after a long idle period", () => {
    let now = 0;
    const limiter = new TokenBucketLimiter(2, 1, () => now);
    now = 1_000_000;
    expect(limiter.take("a").allowed).toBe(true);
    expect(limiter.take("a").allowed).toBe(true);
    expect(limiter.take("a").allowed).toBe(false);
  });

  it("bounds the number of tracked keys by evicting the least recently used", () => {
    let now = 0;
    const limiter = new TokenBucketLimiter(1, 1, () => now, 2);
    limiter.take("a");
    limiter.take("b");
    limiter.take("c"); // evicts "a"
    // "a" starts from a full bucket again, so it is allowed even though it was just used.
    expect(limiter.take("a").allowed).toBe(true);
  });
});

describe("rateLimit middleware", () => {
  it("answers 429 with Retry-After once the actor's bucket is empty", async () => {
    let now = 0;
    const limiter = new TokenBucketLimiter(2, 2 / 60, () => now);
    const app = new Hono();
    app.get("/x", rateLimit(limiter, () => "actor-1"), (c) => c.json({ ok: true }));

    expect((await app.request("/x")).status).toBe(200);
    expect((await app.request("/x")).status).toBe(200);
    const blocked = await app.request("/x");
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("Retry-After")).toBe("30");

    now = 30_000;
    expect((await app.request("/x")).status).toBe(200);
  });

  it("keys requests by the function it is given", async () => {
    const limiter = new TokenBucketLimiter(1, 0.001, () => 0);
    const app = new Hono();
    app.get("/x", rateLimit(limiter, (c) => c.req.header("x-actor") ?? "anon"), (c) => c.text("ok"));
    expect((await app.request("/x", { headers: { "x-actor": "a" } })).status).toBe(200);
    expect((await app.request("/x", { headers: { "x-actor": "b" } })).status).toBe(200);
    expect((await app.request("/x", { headers: { "x-actor": "a" } })).status).toBe(429);
  });
});
