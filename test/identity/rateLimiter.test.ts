/**
 * Rate limiters (M2.2 Decision Contract rev. 5, §8; DC-RATE, AMB-3, AMB-8, R5-6).
 */
import assert from "assert";
import { RATE_LIMITS, TokenBucketLimiter, createIdentityLimits, startLimitPruning, stopLimitPruning, takeAll } from "../../src/identity/rateLimiter.js";
import { FakeClock, installConsoleGuard } from "./support/fixtures.js";

function drain(l: TokenBucketLimiter, key: string): number {
  let n = 0;
  while (takeAll([[l, key]])) n++;
  return n;
}

describe("identity/rateLimiter (§8)", () => {
  installConsoleGuard();
  it("approved thresholds, including three independent 50/s global buckets (R5-6)", () => {
    assert.deepStrictEqual(JSON.parse(JSON.stringify(RATE_LIMITS)), {
      guestPerIp: { capacity: 5, windowMs: 3_600_000 },
      guestGlobal: { capacity: 50, windowMs: 1_000 },
      refreshPerGuest: { capacity: 10, windowMs: 3_600_000 },
      refreshGlobal: { capacity: 50, windowMs: 1_000 },
      sessionPerGuest: { capacity: 20, windowMs: 600_000 },
      sessionGlobal: { capacity: 50, windowMs: 1_000 },
    });
    const limits = createIdentityLimits(new FakeClock());
    const all = Object.values(limits);
    assert.strictEqual(new Set(all).size, 6, "six distinct limiter instances");
  });

  it("burst to capacity, then refill over the window (fake clock)", () => {
    const clock = new FakeClock();
    const l = new TokenBucketLimiter({ capacity: 5, windowMs: 3_600_000 }, clock);
    assert.strictEqual(drain(l, "ip"), 5);
    clock.ms += 720_000 - 1; // just under one token's refill time (1 h / 5)
    assert.strictEqual(l.canTake("ip"), false);
    clock.ms += 1;
    assert.strictEqual(drain(l, "ip"), 1);
    clock.ms += 10 * 3_600_000;
    assert.strictEqual(drain(l, "ip"), 5, "refill never exceeds capacity");
  });

  it("per-key isolation", () => {
    const l = new TokenBucketLimiter({ capacity: 2, windowMs: 1000 }, new FakeClock());
    assert.strictEqual(drain(l, "a"), 2);
    assert.strictEqual(drain(l, "b"), 2);
  });

  it("AMB-3 check then debit: a request rejected by any bucket debits none", () => {
    const clock = new FakeClock();
    const perKey = new TokenBucketLimiter({ capacity: 10, windowMs: 1000 }, clock);
    const global = new TokenBucketLimiter({ capacity: 1, windowMs: 1000 }, clock);
    assert.ok(takeAll([[perKey, "g"], [global, "*"]]));
    for (let i = 0; i < 5; i++) assert.ok(!takeAll([[perKey, "g"], [global, "*"]]));
    // Only the one admitted request was debited from the per-key bucket.
    assert.strictEqual(drain(perKey, "g"), 9);
    // And the reverse: an exhausted per-key bucket debits nothing from the global one.
    const g2 = new TokenBucketLimiter({ capacity: 3, windowMs: 1000 }, clock);
    const k2 = new TokenBucketLimiter({ capacity: 1, windowMs: 1000 }, clock);
    assert.ok(takeAll([[k2, "x"], [g2, "*"]]));
    assert.ok(!takeAll([[k2, "x"], [g2, "*"]]));
    assert.strictEqual(drain(g2, "*"), 2);
  });

  it("AMB-8: separate global buckets, so a /guest flood can't use /session capacity", () => {
    const limits = createIdentityLimits(new FakeClock());
    assert.strictEqual(drain(limits.guestGlobal, "*"), 50);
    assert.ok(limits.sessionGlobal.canTake("*"));
    assert.ok(limits.refreshGlobal.canTake("*"));
  });

  it("pruning removes only buckets that have refilled to capacity", () => {
    const clock = new FakeClock();
    const l = new TokenBucketLimiter({ capacity: 2, windowMs: 1000 }, clock);
    takeAll([[l, "a"]]);
    clock.ms += 400;
    takeAll([[l, "b"]]);
    clock.ms += 200; // a: refilled (600 ms ≥ 500 ms), b: not (200 ms)
    assert.strictEqual(l.prune(), 1);
    assert.strictEqual(l.size, 1);
    assert.strictEqual(drain(l, "b"), 1, "b kept its state");
  });

  it("the key cap fails closed for new keys while existing keys keep working; pruning frees room", () => {
    const clock = new FakeClock();
    const l = new TokenBucketLimiter({ capacity: 2, windowMs: 1000 }, clock, 3);
    for (const k of ["a", "b", "c"]) assert.ok(takeAll([[l, k]]));
    assert.strictEqual(l.canTake("d"), false);
    assert.ok(!takeAll([[l, "d"]]));
    assert.strictEqual(l.size, 3, "never exceeds the cap");
    assert.ok(takeAll([[l, "a"]]), "an existing key still works");
    clock.ms += 1000;
    assert.ok(takeAll([[l, "d"]]), "canTake prunes full buckets before refusing");
  });

  it("validates its rule, clock and key", () => {
    const clock = new FakeClock();
    assert.throws(() => new TokenBucketLimiter({ capacity: 0, windowMs: 1 }, clock), RangeError);
    assert.throws(() => new TokenBucketLimiter({ capacity: 1, windowMs: 0.5 }, clock), RangeError);
    assert.throws(() => new TokenBucketLimiter({ capacity: 1, windowMs: 1 }, null as never), TypeError);
    assert.throws(() => new TokenBucketLimiter({ capacity: 1, windowMs: 1 }, clock, 0), RangeError);
    assert.throws(() => new TokenBucketLimiter({ capacity: 1, windowMs: 1 }, clock).canTake(5 as never), TypeError);
  });

  it("pruning timers are unref'd and stoppable", () => {
    const limits = createIdentityLimits(new FakeClock());
    startLimitPruning(limits, 1000);
    for (const l of Object.values(limits)) {
      const t = (l as unknown as { timer: NodeJS.Timeout }).timer;
      assert.ok(t && !t.hasRef());
    }
    stopLimitPruning(limits);
    for (const l of Object.values(limits)) assert.strictEqual((l as unknown as { timer: unknown }).timer, null);
  });
});
