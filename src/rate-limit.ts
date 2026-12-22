export interface RateLimitDecision {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetAt: number;
}

export interface RateLimiter {
  check(key: string, limit: number, nowMs: number): RateLimitDecision;
  size(): number;
}

const OVERFLOW_KEY = "\0overflow";
const SWEEP_INTERVAL_MS = 1_000;

// Fixed-window limiter with bounded memory. Buckets expire after the
// window and are swept on later checks, so stale callers do not linger.
// The table never grows past maxBuckets entries, the shared overflow
// bucket included: once it is full, new callers share the overflow
// bucket instead of evicting an active bucket, which would let a caller
// flush their own limit by flooding the table with fresh keys.
export function createRateLimiter(options: { windowMs?: number; maxBuckets?: number } = {}): RateLimiter {
  const windowMs = options.windowMs ?? 60_000;
  const maxBuckets = Math.max(2, options.maxBuckets ?? 10_000);
  const buckets = new Map<string, { count: number; resetAt: number }>();
  let lastSweepAt = Number.NEGATIVE_INFINITY;
  let earliestResetAt = Number.POSITIVE_INFINITY;

  const sweep = (nowMs: number): void => {
    // At most one scan per second, so a flood of fresh keys against a
    // full table cannot force a full scan on every request.
    if (nowMs - lastSweepAt < SWEEP_INTERVAL_MS) return;
    if (buckets.size < maxBuckets && earliestResetAt > nowMs) return;
    lastSweepAt = nowMs;
    earliestResetAt = Number.POSITIVE_INFINITY;
    for (const [key, bucket] of buckets) {
      if (bucket.resetAt <= nowMs) buckets.delete(key);
      else earliestResetAt = Math.min(earliestResetAt, bucket.resetAt);
    }
  };

  return {
    check(key: string, limit: number, nowMs: number): RateLimitDecision {
      sweep(nowMs);
      let bucket = buckets.get(key);
      if (!bucket) {
        // Reserve the last slot for the overflow bucket, so the table
        // including overflow never exceeds maxBuckets.
        const ownSlotFree = buckets.size < maxBuckets - 1 ||
          (buckets.has(OVERFLOW_KEY) && buckets.size < maxBuckets);
        const effectiveKey = ownSlotFree ? key : OVERFLOW_KEY;
        bucket = buckets.get(effectiveKey);
        if (!bucket) {
          bucket = { count: 0, resetAt: nowMs + windowMs };
          buckets.set(effectiveKey, bucket);
        }
      }
      if (bucket.resetAt <= nowMs) {
        bucket.count = 0;
        bucket.resetAt = nowMs + windowMs;
      }
      earliestResetAt = Math.min(earliestResetAt, bucket.resetAt);
      bucket.count += 1;
      return {
        allowed: bucket.count <= limit,
        limit,
        remaining: Math.max(0, limit - bucket.count),
        resetAt: bucket.resetAt,
      };
    },
    size(): number {
      return buckets.size;
    },
  };
}
