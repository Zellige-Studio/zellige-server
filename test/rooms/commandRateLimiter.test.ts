import assert from "assert";
import { readFileSync } from "fs";
import { CommandRateLimiter, ResyncLimiter } from "../../src/rooms/commandRateLimiter.js";

function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s;
  };
}

describe("rooms/CommandRateLimiter", () => {
  it("allows a burst then refuses", () => {
    const l = new CommandRateLimiter({ burst: 3, perSecond: 5 });
    assert.deepStrictEqual([l.tryTake(0), l.tryTake(0), l.tryTake(0), l.tryTake(0)], [true, true, true, false]);
  });

  it("refills exactly one token per 200 ms at 5/s", () => {
    const l = new CommandRateLimiter({ burst: 1, perSecond: 5 });
    assert.strictEqual(l.tryTake(1000), true);
    assert.strictEqual(l.tryTake(1199), false);
    assert.strictEqual(l.tryTake(1200), true);
    assert.strictEqual(l.tryTake(1399), false);
    assert.strictEqual(l.tryTake(1400), true);
  });

  it("refused calls consume nothing and do not lose refill time", () => {
    const l = new CommandRateLimiter({ burst: 1, perSecond: 5 });
    assert.strictEqual(l.tryTake(0), true);
    for (let t = 1; t < 200; t++) assert.strictEqual(l.tryTake(t), false);
    assert.strictEqual(l.tryTake(200), true);
  });

  it("never exceeds burst after a long idle", () => {
    const l = new CommandRateLimiter({ burst: 4, perSecond: 5 });
    const r = Array.from({ length: 6 }, () => l.tryTake(10_000_000));
    assert.deepStrictEqual(r, [true, true, true, true, false, false]);
    const l2 = new CommandRateLimiter({ burst: 4, perSecond: 5 });
    l2.tryTake(0);
    const r2 = Array.from({ length: 6 }, () => l2.tryTake(10_000_000));
    assert.deepStrictEqual(r2, [true, true, true, true, false, false]);
  });

  it("is deterministic over a seeded time series", () => {
    const next = lcg(12345);
    const times: number[] = [];
    let t = 0;
    for (let i = 0; i < 2000; i++) {
      t += next() % 400;
      times.push(t);
    }
    const a = new CommandRateLimiter({ burst: 10, perSecond: 5 });
    const b = new CommandRateLimiter({ burst: 10, perSecond: 5 });
    const ra = times.map((x) => a.tryTake(x));
    const rb = times.map((x) => b.tryTake(x));
    assert.deepStrictEqual(ra, rb);
    assert.ok(ra.includes(true) && ra.includes(false));
  });

  it("backwards, NaN and Infinity time never grant tokens and never throw", () => {
    const l = new CommandRateLimiter({ burst: 1, perSecond: 5 });
    assert.strictEqual(l.tryTake(5000), true);
    assert.strictEqual(l.tryTake(0), false);
    assert.strictEqual(l.tryTake(-1e9), false);
    assert.strictEqual(l.tryTake(NaN), false);
    assert.strictEqual(l.tryTake(Infinity), false);
    assert.strictEqual(l.tryTake(-Infinity), false);
    assert.strictEqual(l.tryTake(5199), false);
    assert.strictEqual(l.tryTake(5200), true);
  });

  it("validates construction", () => {
    for (const bad of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "3" as unknown as number]) {
      assert.throws(() => new CommandRateLimiter({ burst: bad, perSecond: 5 }), RangeError);
      assert.throws(() => new CommandRateLimiter({ burst: 5, perSecond: bad }), RangeError);
    }
  });

  it("instances are independent", () => {
    const a = new CommandRateLimiter({ burst: 1, perSecond: 1 });
    const b = new CommandRateLimiter({ burst: 1, perSecond: 1 });
    assert.strictEqual(a.tryTake(0), true);
    assert.strictEqual(a.tryTake(0), false);
    assert.strictEqual(b.tryTake(0), true);
  });
});

describe("rooms/ResyncLimiter", () => {
  it("answers the first call, then respects the 2000 ms boundary", () => {
    const l = new ResyncLimiter({ intervalMs: 2000 });
    assert.strictEqual(l.allow(10_000), true);
    assert.strictEqual(l.allow(11_999), false);
    assert.strictEqual(l.allow(12_000), true);
    assert.strictEqual(l.allow(13_999), false);
    assert.strictEqual(l.allow(14_000), true);
  });

  it("refused calls do not move the window", () => {
    const l = new ResyncLimiter({ intervalMs: 2000 });
    assert.strictEqual(l.allow(0), true);
    assert.strictEqual(l.allow(1500), false);
    assert.strictEqual(l.allow(1999), false);
    assert.strictEqual(l.allow(2000), true);
  });

  it("a backwards clock never answers early and nothing throws", () => {
    const l = new ResyncLimiter({ intervalMs: 2000 });
    assert.strictEqual(l.allow(5000), true);
    assert.strictEqual(l.allow(0), false);
    assert.strictEqual(l.allow(NaN), false);
    assert.strictEqual(l.allow(-Infinity), false);
    assert.strictEqual(l.allow(6999), false);
    assert.strictEqual(l.allow(7000), true);
  });

  it("validates construction", () => {
    for (const bad of [0, -5, 0.5, NaN, Infinity]) {
      assert.throws(() => new ResyncLimiter({ intervalMs: bad }), RangeError);
    }
  });
});

describe("rooms/commandRateLimiter source (decision G: deterministic, no clock)", () => {
  it("contains no randomness, clock, timer, await or console", () => {
    const raw = readFileSync(new URL("../../src/rooms/commandRateLimiter.ts", import.meta.url), "utf8");
    const code = raw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    for (const word of ["Math.random", "Date", "performance", "setTimeout", "setInterval", "await", "console"]) {
      assert.ok(!code.includes(word), `source must not contain ${word}`);
    }
  });
});
