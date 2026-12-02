/**
 * Pure per-seat limiters for M2.4 (decision G, AM-5, AM-6). Colyseus-free and deterministic:
 * integer arithmetic only, and time arrives solely as the `nowMs` argument of each call.
 */
import type { CommandLimiterLike, ResyncLimiterLike } from "./gameplayPorts.js";

function requirePositiveSafeInt(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive safe integer, got ${String(value)}.`);
  }
  return value;
}

/** Whole milliseconds of a time value, or null when it is not finite. */
function wholeMs(nowMs: number): number | null {
  return Number.isFinite(nowMs) ? Math.floor(nowMs) : null;
}

/** Token bucket in milli-tokens: capacity `burst`, refill `perSecond` tokens per second. */
export class CommandRateLimiter implements CommandLimiterLike {
  private readonly capacityMilli: number;
  private readonly perSecond: number;
  private milli: number;
  private lastMs: number | null = null;

  constructor(options: { burst: number; perSecond: number }) {
    const burst = requirePositiveSafeInt(options?.burst, "burst");
    this.perSecond = requirePositiveSafeInt(options?.perSecond, "perSecond");
    this.capacityMilli = burst * 1000;
    if (!Number.isSafeInteger(this.capacityMilli)) throw new RangeError("burst is too large.");
    this.milli = this.capacityMilli;
  }

  tryTake(nowMs: number): boolean {
    const now = wholeMs(nowMs);
    if (now !== null) {
      if (this.lastMs === null) {
        this.lastMs = now;
      } else {
        const elapsed = now - this.lastMs;
        if (elapsed > 0) {
          const refill = Math.min(elapsed, this.capacityMilli) * this.perSecond;
          this.milli = Math.min(this.capacityMilli, this.milli + refill);
          this.lastMs = now;
        }
        // A backwards clock never grants tokens and never rewinds the reference time.
      }
    }
    if (this.milli >= 1000) {
      this.milli -= 1000;
      return true;
    }
    return false;
  }
}

/** One answered `resync` per interval; refused calls do not move the window. */
export class ResyncLimiter implements ResyncLimiterLike {
  private readonly intervalMs: number;
  private lastAnsweredMs: number | null = null;

  constructor(options: { intervalMs: number }) {
    this.intervalMs = requirePositiveSafeInt(options?.intervalMs, "intervalMs");
  }

  allow(nowMs: number): boolean {
    const now = wholeMs(nowMs);
    if (this.lastAnsweredMs === null) {
      this.lastAnsweredMs = now ?? 0; // a non-finite first time is treated as time 0
      return true;
    }
    if (now === null || now - this.lastAnsweredMs < this.intervalMs) return false;
    this.lastAnsweredMs = now;
    return true;
  }
}
