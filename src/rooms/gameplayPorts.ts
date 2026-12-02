/**
 * Type-only ports for the M2.4 per-seat limiters (M2.4 Implementation Plan rev 1, §2.8, §4).
 * Owned by the orchestrator.
 *
 * Written first so that the lobby (Room agent) can compile against these ports while the Core
 * agent implements the limiters in `commandRateLimiter.ts`. They stay as the permanent contracts:
 * the real classes declare `implements` against them. Every call receives the current monotonic
 * time explicitly; an implementation never reads a clock itself (decision G: deterministic).
 */

/** Per-seat command limiter (decision G, AM-5): a token bucket, about 5 commands per second. */
export interface CommandLimiterLike {
  /** Consumes one token and returns `true`, or returns `false` without consuming. Never throws. */
  tryTake(nowMs: number): boolean;
}

/** Per-seat `resync` limiter (decision F, AM-6): one answered `resync` per interval. */
export interface ResyncLimiterLike {
  /** Returns `true` (and starts a new window) when this call is answered; refused calls change nothing. Never throws. */
  allow(nowMs: number): boolean;
}
