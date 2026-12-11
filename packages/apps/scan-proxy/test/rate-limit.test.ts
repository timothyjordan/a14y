import { describe, it, expect } from 'vitest';
import { createRateLimiter } from '../src/rate-limit';

describe('createRateLimiter', () => {
  it('allows up to capacity then blocks', () => {
    let t = 0;
    const rl = createRateLimiter({ capacity: 3, refillPerSec: 1, now: () => t });
    expect(rl.take('a')).toBe(true);
    expect(rl.take('a')).toBe(true);
    expect(rl.take('a')).toBe(true);
    expect(rl.take('a')).toBe(false);
  });

  it('refills over time', () => {
    let t = 0;
    const rl = createRateLimiter({ capacity: 2, refillPerSec: 1, now: () => t });
    expect(rl.take('a')).toBe(true);
    expect(rl.take('a')).toBe(true);
    expect(rl.take('a')).toBe(false);
    t = 1000; // 1 second -> +1 token
    expect(rl.take('a')).toBe(true);
    expect(rl.take('a')).toBe(false);
  });

  it('tracks buckets per key independently', () => {
    let t = 0;
    const rl = createRateLimiter({ capacity: 1, refillPerSec: 1, now: () => t });
    expect(rl.take('a')).toBe(true);
    expect(rl.take('a')).toBe(false);
    expect(rl.take('b')).toBe(true);
  });

  it('caps tracked keys at maxEntries using LRU eviction', () => {
    let t = 0;
    const rl = createRateLimiter({ capacity: 1, refillPerSec: 0, now: () => t, maxEntries: 2 });
    // Exhaust a and b
    expect(rl.take('a')).toBe(true);
    expect(rl.take('b')).toBe(true);
    // Touch a so b becomes the least-recently-used entry
    expect(rl.take('a')).toBe(false);
    // Inserting c evicts b (oldest) while keeping a throttled
    expect(rl.take('c')).toBe(true);
    expect(rl.take('a')).toBe(false);
    // b was evicted so it gets a fresh bucket
    expect(rl.take('b')).toBe(true);
  });

  it('prunes fully refilled stale buckets before evicting throttled buckets', () => {
    let t = 0;
    const rl = createRateLimiter({ capacity: 2, refillPerSec: 1, now: () => t, maxEntries: 2 });
    // Exhaust 'throttled' completely (0 tokens left) and take 1 from 'light' (1 token left)
    expect(rl.take('throttled')).toBe(true);
    expect(rl.take('throttled')).toBe(true);
    expect(rl.take('light')).toBe(true);

    // After 1s: 'throttled' has 1 token (not full), 'light' has 2 tokens (full/stale).
    t = 1000;
    // Inserting 'new' should prune stale 'light' rather than evicting 'throttled'.
    expect(rl.take('new')).toBe(true);
    // 'throttled' still has only 1 token left (not reset to 2).
    expect(rl.take('throttled')).toBe(true);
    expect(rl.take('throttled')).toBe(false);
  });

  it('clamps backwards clock jumps so tokens are never subtracted', () => {
    let t = 10_000;
    const rl = createRateLimiter({ capacity: 2, refillPerSec: 1, now: () => t });
    expect(rl.take('a')).toBe(true); // 1 token left
    t = 5_000; // clock jumps backwards by 5s
    expect(rl.take('a')).toBe(true); // should still have 1 token
    expect(rl.take('a')).toBe(false);
  });

  it('truncates excessively long keys to bound memory per entry', () => {
    const rl = createRateLimiter({ capacity: 1, refillPerSec: 0, now: () => 0 });
    const prefix = 'x'.repeat(128);
    expect(rl.take(`${prefix}-one`)).toBe(true);
    expect(rl.take(`${prefix}-two`)).toBe(false);
  });
});
