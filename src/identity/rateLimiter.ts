/**
 * Bounded token-bucket rate limiters (M2.2 Decision Contract rev. 5, §8; DC-RATE, AMB-3, AMB-8,
 * R5-6).
 *
 * - Each bucket refills `capacity` tokens evenly over `windowMs`.
 * - **Check, then debit (AMB-3):** `takeAll()` checks every applicable bucket first, and debits
 *   all of them only if every check passes. A rejected request debits nothing. It is synchronous.
 * - **Bounded maps:**
 *   - a sweep (60 s) removes buckets that have refilled to capacity, since they carry no state;
 *   - a hard key cap applies: when it's reached and no full bucket can be dropped, **new keys are
 *     rejected** (fail closed), while existing keys keep working.
 * - Keys (IP addresses, guest ids) live only in memory, and are never logged (D8).
 */
import type { Clock } from "./types.js";

export interface RateLimitRule {
  readonly capacity: number;
  readonly windowMs: number;
}

/**
 * The approved thresholds (DC-RATE): three independent global buckets at 50/s each (AMB-8, R5-6).
 */
export const RATE_LIMITS = Object.freeze({
  guestPerIp: Object.freeze({ capacity: 5, windowMs: 3_600_000 }),
  guestGlobal: Object.freeze({ capacity: 50, windowMs: 1_000 }),
  refreshPerGuest: Object.freeze({ capacity: 10, windowMs: 3_600_000 }),
  refreshGlobal: Object.freeze({ capacity: 50, windowMs: 1_000 }),
  sessionPerGuest: Object.freeze({ capacity: 20, windowMs: 600_000 }),
  sessionGlobal: Object.freeze({ capacity: 50, windowMs: 1_000 }),
});

export const LIMITER_MAX_KEYS = 100_000;
export const LIMITER_PRUNE_INTERVAL_MS = 60_000;

interface Bucket {
  tokens: number;
  updatedMs: number;
}

export class TokenBucketLimiter {
  private readonly capacity: number;
  private readonly ratePerMs: number;
  private readonly clock: Clock;
  private readonly maxKeys: number;
  private readonly buckets = new Map<string, Bucket>();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(rule: RateLimitRule, clock: Clock, maxKeys: number = LIMITER_MAX_KEYS) {
    if (rule === null || typeof rule !== "object") throw new TypeError("a rate-limit rule is required.");
    if (!Number.isSafeInteger(rule.capacity) || rule.capacity < 1) throw new RangeError("capacity must be a positive integer.");
    if (!Number.isSafeInteger(rule.windowMs) || rule.windowMs < 1) throw new RangeError("windowMs must be a positive integer.");
    if (clock === null || typeof clock !== "object" || typeof clock.now !== "function") throw new TypeError("a clock is required.");
    if (!Number.isSafeInteger(maxKeys) || maxKeys < 1) throw new RangeError("maxKeys must be a positive integer.");
    this.capacity = rule.capacity;
    this.ratePerMs = rule.capacity / rule.windowMs;
    this.clock = clock;
    this.maxKeys = maxKeys;
  }

  get size(): number {
    return this.buckets.size;
  }

  private level(b: Bucket, nowMs: number): number {
    const elapsed = Math.max(0, nowMs - b.updatedMs);
    return Math.min(this.capacity, b.tokens + elapsed * this.ratePerMs);
  }

  /** Whether one token can be taken for `key` now. It doesn't debit. */
  canTake(key: string): boolean {
    if (typeof key !== "string") throw new TypeError("a limiter key must be a string.");
    const now = this.clock.now();
    const b = this.buckets.get(key);
    if (b !== undefined) return this.level(b, now) >= 1;
    if (this.buckets.size >= this.maxKeys) {
      this.prune();
      if (this.buckets.size >= this.maxKeys) return false; // fail closed for new keys
    }
    return true;
  }

  /** Debits one token for `key`. Call only after `canTake(key)` returned true, synchronously. */
  take(key: string): void {
    const now = this.clock.now();
    const b = this.buckets.get(key);
    const current = b === undefined ? this.capacity : this.level(b, now);
    this.buckets.set(key, { tokens: current - 1, updatedMs: now });
  }

  /** Removes buckets that have refilled to capacity (they carry no state). Returns the count. */
  prune(): number {
    const now = this.clock.now();
    let removed = 0;
    for (const [key, b] of this.buckets) {
      if (this.level(b, now) >= this.capacity) {
        this.buckets.delete(key);
        removed++;
      }
    }
    return removed;
  }

  startPruning(intervalMs: number = LIMITER_PRUNE_INTERVAL_MS): void {
    if (this.timer !== null) return;
    this.timer = setInterval(() => this.prune(), intervalMs);
    this.timer.unref?.();
  }

  stopPruning(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

/**
 * AMB-3: checks every `(limiter, key)` pair, then debits all of them only if every check passed.
 * Returns whether the request is admitted. Synchronous, with no partial debit.
 */
export function takeAll(pairs: ReadonlyArray<readonly [TokenBucketLimiter, string]>): boolean {
  for (const [limiter, key] of pairs) if (!limiter.canTake(key)) return false;
  for (const [limiter, key] of pairs) limiter.take(key);
  return true;
}

export interface IdentityLimits {
  readonly guestPerIp: TokenBucketLimiter;
  readonly guestGlobal: TokenBucketLimiter;
  readonly refreshPerGuest: TokenBucketLimiter;
  readonly refreshGlobal: TokenBucketLimiter;
  readonly sessionPerGuest: TokenBucketLimiter;
  readonly sessionGlobal: TokenBucketLimiter;
}

/** Starts the 60 s sweep on every limiter (unref'd timers). M2.3 calls it at boot. */
export function startLimitPruning(limits: IdentityLimits, intervalMs: number = LIMITER_PRUNE_INTERVAL_MS): void {
  for (const l of Object.values(limits)) l.startPruning(intervalMs);
}

export function stopLimitPruning(limits: IdentityLimits): void {
  for (const l of Object.values(limits)) l.stopPruning();
}

/** The six approved limiters. `rules` may be overridden only by tests. */
export function createIdentityLimits(clock: Clock, rules: typeof RATE_LIMITS = RATE_LIMITS, maxKeys: number = LIMITER_MAX_KEYS): IdentityLimits {
  return Object.freeze({
    guestPerIp: new TokenBucketLimiter(rules.guestPerIp, clock, maxKeys),
    guestGlobal: new TokenBucketLimiter(rules.guestGlobal, clock, maxKeys),
    refreshPerGuest: new TokenBucketLimiter(rules.refreshPerGuest, clock, maxKeys),
    refreshGlobal: new TokenBucketLimiter(rules.refreshGlobal, clock, maxKeys),
    sessionPerGuest: new TokenBucketLimiter(rules.sessionPerGuest, clock, maxKeys),
    sessionGlobal: new TokenBucketLimiter(rules.sessionGlobal, clock, maxKeys),
  });
}
