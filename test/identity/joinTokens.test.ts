/**
 * Join tokens and the single-use replay store (M2.2 Decision Contract rev. 5, §2.3, §4;
 * DC-TR4, DC-IR13). JT-1 to JT-8 and JT-8a to JT-8e (M2-A §14; contract §11).
 */
import assert from "assert";
import { randomUUID } from "node:crypto";
import { JOIN_TOKEN_DEFAULTS, JoinTokenService } from "../../src/identity/joinTokens.js";
import { createJoinSigningKey } from "../../src/identity/keys.js";
import { UUID_V4 } from "../../src/identity/types.js";
import { FakeClock, claims, codeOf, forge, guestService, header, joinService, peek, installConsoleGuard } from "./support/fixtures.js";

const TOL = 30;

function verifiedFor(svc: JoinTokenService, guestId = randomUUID()) {
  return svc.verify(svc.issue(guestId).joinToken);
}

describe("identity/joinTokens", () => {
  installConsoleGuard();
  it("approved defaults: 600 s lifetime, 30 s tolerance, 100,000 cap, 60 s pruning", () => {
    assert.deepStrictEqual({ ...JOIN_TOKEN_DEFAULTS }, { lifetimeSeconds: 600, clockToleranceSeconds: 30, maxConsumed: 100_000, pruneIntervalMs: 60_000 });
  });

  describe("issuance", () => {
    it("issues exact claims with the boot kid and a 600 s lifetime", () => {
      const clock = new FakeClock(1_800_000_000_500);
      const key = createJoinSigningKey();
      const svc = new JoinTokenService({ key, clock });
      const gid = randomUUID();
      const out = svc.issue(gid);
      assert.strictEqual(out.expiresInSeconds, 600);
      const { header: h, payload } = peek(out.joinToken);
      assert.deepStrictEqual(h, { alg: "HS256", typ: "JWT", kid: key.kid });
      assert.deepStrictEqual(Object.keys(payload).sort(), ["aud", "exp", "iat", "iss", "jti", "sub"]);
      assert.strictEqual(payload.sub, gid);
      assert.strictEqual(payload.iat, 1_800_000_000);
      assert.strictEqual(payload.exp, 1_800_000_600);
      assert.strictEqual(payload.aud, "zellige-join");
    });

    it("gives every issuance a fresh UUIDv4 jti, including retries for the same guest", () => {
      const svc = joinService(new FakeClock());
      const gid = randomUUID();
      const jtis = new Set(Array.from({ length: 50 }, () => peek(svc.issue(gid).joinToken).payload.jti));
      assert.strictEqual(jtis.size, 50);
      for (const j of jtis) assert.match(String(j), UUID_V4);
    });

    it("rejects a lifetime above 600 s and a non-UUID guest", () => {
      const clock = new FakeClock();
      assert.throws(() => joinService(clock, { lifetimeSeconds: 601 }), RangeError);
      assert.throws(() => joinService(clock).issue("guest"), TypeError);
    });
  });

  describe("verification (§5 steps 2–4)", () => {
    it("accepts a fresh token and returns guestId, jti, exp", () => {
      const svc = joinService(new FakeClock());
      const gid = randomUUID();
      const v = verifiedFor(svc, gid);
      assert.strictEqual(v.guestId, gid);
      assert.match(v.jti, UUID_V4);
    });

    it("JT-4 expiry: valid until exp + 30 s, then AUTH_EXPIRED; nothing is stored", () => {
      const clock = new FakeClock();
      const svc = joinService(clock);
      const t = svc.issue(randomUUID());
      const exp = Number(peek(t.joinToken).payload.exp);
      clock.setSeconds(exp + TOL - 1, 999);
      assert.ok(svc.verify(t.joinToken));
      clock.setSeconds(exp + TOL);
      assert.strictEqual(codeOf(() => svc.verify(t.joinToken)), "AUTH_EXPIRED");
      assert.strictEqual(svc.size, 0);
    });

    it("JT-6: an earlier process's key, a guest token, and exp − iat > 600 are AUTH_INVALID", () => {
      const clock = new FakeClock();
      const before = joinService(clock);
      const after = joinService(clock); // a "restart": new boot key
      const t = before.issue(randomUUID()).joinToken;
      assert.strictEqual(codeOf(() => after.verify(t)), "AUTH_INVALID");
      const guest = guestService(clock).issue().token;
      assert.strictEqual(codeOf(() => after.verify(guest)), "AUTH_INVALID");
      const key = createJoinSigningKey();
      const svc = new JoinTokenService({ key, clock });
      const long = forge(header(key.kid), claims("join", clock.seconds, { exp: clock.seconds + 601 }), key);
      assert.strictEqual(codeOf(() => svc.verify(long)), "AUTH_INVALID");
    });

    it("JT-5: malformed tokens are AUTH_INVALID", () => {
      const key = createJoinSigningKey();
      const svc = new JoinTokenService({ key, clock: new FakeClock() });
      const c = claims("join", 1_800_000_000);
      for (const t of ["", "x", "a.b", forge(header(key.kid, { alg: "none" }), c, key), forge(header(key.kid), { ...c, extra: true }, key), forge(header(key.kid), { ...c, aud: ["zellige-join"] }, key)]) {
        assert.strictEqual(codeOf(() => svc.verify(t)), "AUTH_INVALID");
      }
    });

    it("TOKENS_NOT_BEFORE applies to join tokens too; a future cut-off refuses construction", () => {
      const clock = new FakeClock();
      const key = createJoinSigningKey();
      const t = new JoinTokenService({ key, clock }).issue(randomUUID()).joinToken;
      clock.advanceSeconds(5);
      assert.strictEqual(codeOf(() => new JoinTokenService({ key, clock, tokensNotBefore: clock.seconds }).verify(t)), "AUTH_INVALID");
      assert.throws(() => new JoinTokenService({ key, clock, tokensNotBefore: clock.seconds + 1 }), RangeError);
    });
  });

  describe("consumption (§4.2)", () => {
    it("JT-1 replay: a consumed token is refused for any other request context", () => {
      const svc = joinService(new FakeClock());
      const v = verifiedFor(svc);
      assert.strictEqual(svc.consume(v.jti, v.exp, {}), "OK");
      assert.strictEqual(svc.consume(v.jti, v.exp, {}), "JOIN_TOKEN_CONSUMED");
    });

    it("JT-2 concurrent: 50 contexts, one token → exactly one OK and one stored entry", () => {
      const svc = joinService(new FakeClock());
      const v = verifiedFor(svc);
      const results = Array.from({ length: 50 }, () => svc.consume(v.jti, v.exp, {}));
      assert.strictEqual(results.filter((r) => r === "OK").length, 1);
      assert.strictEqual(results.filter((r) => r === "JOIN_TOKEN_CONSUMED").length, 49);
      assert.strictEqual(svc.size, 1);
    });

    it("JT-3 same-request re-entry (joinOrCreate retry): accepted again, no second entry", () => {
      const svc = joinService(new FakeClock());
      const v = verifiedFor(svc);
      const ctx = {};
      assert.strictEqual(svc.consume(v.jti, v.exp, ctx), "OK");
      assert.strictEqual(svc.consume(v.jti, v.exp, ctx), "OK");
      assert.strictEqual(svc.size, 1);
    });

    it("JT-8a race: at cap − 1, many issued tokens → exactly one inserted, others TEMPORARILY_UNAVAILABLE, size never exceeds the cap", () => {
      const svc = joinService(new FakeClock(), { maxConsumed: 5 });
      for (let i = 0; i < 4; i++) {
        const v = verifiedFor(svc);
        assert.strictEqual(svc.consume(v.jti, v.exp, {}), "OK");
      }
      const tokens = Array.from({ length: 10 }, () => verifiedFor(svc)); // the early check passes for all (size 4 < 5)
      const results = tokens.map((v) => svc.consume(v.jti, v.exp, {}));
      assert.strictEqual(results.filter((r) => r === "OK").length, 1);
      assert.strictEqual(results.filter((r) => r === "TEMPORARILY_UNAVAILABLE").length, 9);
      assert.strictEqual(svc.size, 5);
    });

    it("JT-8b at the cap: a replay still gets JOIN_TOKEN_CONSUMED and the same-context retry still gets OK", () => {
      const svc = joinService(new FakeClock(), { maxConsumed: 2 });
      const ctx = {};
      const a = verifiedFor(svc);
      const b = verifiedFor(svc);
      assert.strictEqual(svc.consume(a.jti, a.exp, ctx), "OK");
      assert.strictEqual(svc.consume(b.jti, b.exp, {}), "OK");
      assert.ok(svc.isFull());
      assert.strictEqual(svc.consume(a.jti, a.exp, {}), "JOIN_TOKEN_CONSUMED");
      assert.strictEqual(svc.consume(a.jti, a.exp, ctx), "OK");
    });

    it("JT-8c at the cap no live entry is evicted; after pruning removes expired entries, a new token is accepted", () => {
      const clock = new FakeClock();
      const svc = joinService(clock, { maxConsumed: 2 });
      const a = verifiedFor(svc);
      svc.consume(a.jti, a.exp, {});
      clock.advanceSeconds(300);
      const b = verifiedFor(svc);
      const c = verifiedFor(svc); // issued while the store still has room
      svc.consume(b.jti, b.exp, {});
      assert.strictEqual(svc.consume(c.jti, c.exp, {}), "TEMPORARILY_UNAVAILABLE");
      assert.strictEqual(svc.consume(a.jti, a.exp, {}), "JOIN_TOKEN_CONSUMED", "a is still stored (not evicted)");
      clock.setSeconds(a.exp + TOL + 1); // a's retention has passed; b's has not
      assert.strictEqual(svc.prune(), 1);
      assert.strictEqual(svc.consume(b.jti, b.exp, {}), "JOIN_TOKEN_CONSUMED", "b is live and kept");
      const d = verifiedFor(svc);
      assert.strictEqual(svc.consume(d.jti, d.exp, {}), "OK");
    });

    it("JT-8d a TEMPORARILY_UNAVAILABLE outcome stores nothing", () => {
      const svc = joinService(new FakeClock(), { maxConsumed: 1 });
      const a = verifiedFor(svc);
      const b = verifiedFor(svc); // issued while the store still has room
      svc.consume(a.jti, a.exp, {});
      assert.strictEqual(svc.consume(b.jti, b.exp, {}), "TEMPORARILY_UNAVAILABLE");
      assert.strictEqual(svc.size, 1);
      // b was not recorded: the same context can't later be treated as having consumed it.
      svc.prune();
      assert.strictEqual(svc.size, 1);
    });

    it("JT-8 / JT-8e: issuance answers TEMPORARILY_UNAVAILABLE while the store is full", () => {
      const svc = joinService(new FakeClock(), { maxConsumed: 1 });
      const a = verifiedFor(svc);
      svc.consume(a.jti, a.exp, {});
      assert.strictEqual(codeOf(() => svc.issue(randomUUID())), "TEMPORARILY_UNAVAILABLE");
    });

    it("pruning: an entry is kept while exp + tolerance ≥ now, removed after; retention ≤ ~11 min 30 s after issuance", () => {
      const clock = new FakeClock();
      const svc = joinService(clock);
      const issuedAt = clock.seconds;
      const v = verifiedFor(svc);
      svc.consume(v.jti, v.exp, {});
      clock.setSeconds(v.exp + TOL);
      assert.strictEqual(svc.prune(), 0);
      clock.setSeconds(v.exp + TOL + 1);
      assert.strictEqual(svc.prune(), 1);
      assert.ok(v.exp + TOL + 60 - issuedAt <= 690, "lifetime + tolerance + one pruning interval = 11 min 30 s");
    });

    it("the store holds only jti → exp (no token, guest id or context)", () => {
      const svc = joinService(new FakeClock());
      const v = verifiedFor(svc);
      svc.consume(v.jti, v.exp, {});
      const map = (svc as unknown as { consumed: Map<string, number> }).consumed;
      assert.deepStrictEqual([...map.entries()], [[v.jti, v.exp]]);
    });

    it("consume() rejects bad arguments (programming errors)", () => {
      const svc = joinService(new FakeClock());
      const v = verifiedFor(svc);
      assert.throws(() => svc.consume("x", v.exp, {}), TypeError);
      assert.throws(() => svc.consume(v.jti, 1.5, {}), TypeError);
      assert.throws(() => svc.consume(v.jti, v.exp, null as never), TypeError);
      assert.strictEqual(svc.size, 0);
    });

    it("the pruning timer is unref'd and stoppable", () => {
      const svc = joinService(new FakeClock());
      svc.startPruning(1000);
      const timer = (svc as unknown as { pruneTimer: NodeJS.Timeout }).pruneTimer;
      assert.ok(timer && !timer.hasRef());
      svc.startPruning(1000); // idempotent
      svc.stopPruning();
      assert.strictEqual((svc as unknown as { pruneTimer: unknown }).pruneTimer, null);
    });
  });
});

describe("identity/joinTokens — security review follow-ups", () => {
  installConsoleGuard();

  it("JT-8d: after TEMPORARILY_UNAVAILABLE, the same context is not treated as having consumed the token", () => {
    const svc = joinService(new FakeClock(), { maxConsumed: 1 });
    const a = verifiedFor(svc);
    const b = verifiedFor(svc);
    const ctx = {};
    svc.consume(a.jti, a.exp, {});
    assert.strictEqual(svc.consume(b.jti, b.exp, ctx), "TEMPORARILY_UNAVAILABLE");
    assert.strictEqual(svc.consume(b.jti, b.exp, ctx), "TEMPORARILY_UNAVAILABLE", "the same context retrying is still refused, not OK");
    assert.strictEqual(svc.size, 1);
  });

  it("L3: key bytes never appear in inspect, console formatting, spread or JSON", async () => {
    const { inspect, format } = await import("node:util");
    const key = createJoinSigningKey();
    const hex = key.secret.toString("hex");
    assert.strictEqual(key.secret.length, 32, "still readable by property access");
    for (const out of [inspect(key, { depth: 5 }), format("%o", key), format("%j", key), JSON.stringify({ ...key }), JSON.stringify(key)]) {
      assert.ok(!out.includes(hex.slice(0, 8)) && !/<Buffer|"data":\[/.test(out), out);
    }
    assert.deepStrictEqual(Object.keys(key), ["kid"]);
  });
});
