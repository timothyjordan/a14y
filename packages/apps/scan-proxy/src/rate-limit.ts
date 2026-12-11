export interface RateLimiter {
  /** Consume one token for `key`. Returns false when the bucket is empty. */
  take(key: string): boolean;
}

export interface RateLimiterOptions {
  /** Bucket size: the most requests allowed in a burst. */
  capacity: number;
  /** Tokens added back per second. */
  refillPerSec: number;
  /** Clock injection point for tests. Defaults to Date.now. */
  now?: () => number;
  /** Maximum distinct keys tracked in memory before evicting stale/oldest entries. */
  maxEntries?: number;
}

export const DEFAULT_MAX_ENTRIES = 10_000;
const MAX_KEY_LENGTH = 128;
const STALE_SCAN_BUDGET = 64;

interface Bucket {
  tokens: number;
  last: number;
}

/**
 * A small in-memory token-bucket limiter, keyed by client IP. Per-instance
 * only (Cloud Run may run several instances), so it blunts obvious abuse
 * rather than enforcing a global quota; the hard ceiling is `--max-instances`.
 *
 * Bounded to `maxEntries` via insertion-order LRU + stale-bucket pruning so
 * high-cardinality keys cannot grow memory unboundedly.
 */
export function createRateLimiter(opts: RateLimiterOptions): RateLimiter {
  const { capacity, refillPerSec } = opts;
  const now = opts.now ?? (() => Date.now());
  const maxEntries = Math.max(1, Math.floor(opts.maxEntries ?? DEFAULT_MAX_ENTRIES));
  const buckets = new Map<string, Bucket>();

  function isFullyRefilled(bucket: Bucket, t: number): boolean {
    if (refillPerSec <= 0) return false;
    const elapsedSec = Math.max(0, (t - bucket.last) / 1000);
    return bucket.tokens + elapsedSec * refillPerSec >= capacity;
  }

  return {
    take(rawKey: string): boolean {
      const key = rawKey.length > MAX_KEY_LENGTH ? rawKey.slice(0, MAX_KEY_LENGTH) : rawKey;
      const t = now();
      let bucket = buckets.get(key);
      if (bucket) {
        // Refresh insertion order for LRU eviction.
        buckets.delete(key);
        buckets.set(key, bucket);
      } else {
        // Opportunistically prune stale entries from the head of the map.
        let headPruned = 0;
        for (const [oldKey, oldBucket] of buckets) {
          if (headPruned >= 2 || !isFullyRefilled(oldBucket, t)) break;
          buckets.delete(oldKey);
          headPruned++;
        }

        // If still at capacity, sweep up to STALE_SCAN_BUDGET entries for stale
        // buckets before falling back to LRU eviction of the oldest entry.
        if (buckets.size >= maxEntries) {
          let checked = 0;
          for (const [oldKey, oldBucket] of buckets) {
            if (isFullyRefilled(oldBucket, t)) {
              buckets.delete(oldKey);
              if (buckets.size < maxEntries) break;
            }
            checked++;
            if (checked >= STALE_SCAN_BUDGET) break;
          }
        }
        while (buckets.size >= maxEntries) {
          const oldest = buckets.keys().next().value;
          if (oldest === undefined) break;
          buckets.delete(oldest);
        }

        bucket = { tokens: capacity, last: t };
        buckets.set(key, bucket);
      }

      const elapsedSec = Math.max(0, (t - bucket.last) / 1000);
      bucket.tokens = Math.min(capacity, bucket.tokens + elapsedSec * refillPerSec);
      bucket.last = t;
      if (bucket.tokens >= 1) {
        bucket.tokens -= 1;
        return true;
      }
      return false;
    },
  };
}
