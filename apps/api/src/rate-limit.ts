// In-memory token-bucket rate limiting for expensive read routes. One process, no dependency: each key (for example an
// actor) gets `capacity` tokens that refill at `refillPerSecond`. The bucket map is bounded so unique keys cannot grow it
// without limit; the least recently touched key is evicted first.
import type { Context, MiddlewareHandler } from "hono";

export type TakeResult = { allowed: true } | { allowed: false; retryAfterSeconds: number };

export class TokenBucketLimiter {
  private readonly buckets = new Map<string, { tokens: number; updatedAt: number }>();

  constructor(
    private readonly capacity: number,
    private readonly refillPerSecond: number,
    private readonly now: () => number = Date.now,
    private readonly maxKeys = 10_000,
  ) {
    if (capacity < 1 || refillPerSecond <= 0) throw new Error("capacity and refillPerSecond must be positive");
  }

  take(key: string): TakeResult {
    const t = this.now();
    const bucket = this.buckets.get(key) ?? { tokens: this.capacity, updatedAt: t };
    const tokens = Math.min(this.capacity, bucket.tokens + ((t - bucket.updatedAt) / 1000) * this.refillPerSecond);
    const allowed = tokens >= 1;
    // Re-insert so Map order tracks recency for eviction.
    this.buckets.delete(key);
    this.buckets.set(key, { tokens: allowed ? tokens - 1 : tokens, updatedAt: t });
    if (this.buckets.size > this.maxKeys) {
      const oldest = this.buckets.keys().next().value;
      if (oldest !== undefined) this.buckets.delete(oldest);
    }
    if (allowed) return { allowed: true };
    return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((1 - tokens) / this.refillPerSecond)) };
  }
}

/** Hono middleware: 429 with Retry-After when the key's bucket is empty. */
export function rateLimit(limiter: TokenBucketLimiter, keyOf: (c: Context) => string): MiddlewareHandler {
  return async (c, next) => {
    const result = limiter.take(keyOf(c));
    if (!result.allowed) {
      c.header("Retry-After", String(result.retryAfterSeconds));
      return c.json({ error: "Too many requests; retry after the Retry-After interval" }, 429);
    }
    await next();
  };
}
