/**
 * Matchmaking authentication (M2.2 Decision Contract rev. 5, §5; DC-ORDER, DC-AUTHSHAPE, AMB-1,
 * AMB-6; JT-2, JT-3, JT-7, JT-8a through the full function).
 */
import assert from "assert";
import { randomUUID } from "node:crypto";
import { ServerError } from "colyseus";
import { JoinTokenService } from "../../src/identity/joinTokens.js";
import { authenticateMatchmaking, createMatchmakingAuth, type MatchmakingAuthenticator } from "../../src/identity/matchmakingAuth.js";
import { FakeClock, claims, forge, header, joinService, installConsoleGuard } from "./support/fixtures.js";
import { createJoinSigningKey } from "../../src/identity/keys.js";

const OPTS = Object.freeze({ protocolVersion: 1, displayName: "Yassine" });

function setup(over: { draining?: boolean; active?: boolean; maxConsumed?: number } = {}) {
  const clock = new FakeClock();
  const join = joinService(clock, over.maxConsumed === undefined ? {} : { maxConsumed: over.maxConsumed });
  const calls = { draining: 0, active: 0 };
  const auth = createMatchmakingAuth({
    joinTokens: join,
    isDraining: () => { calls.draining++; return over.draining === true; },
    isGuestActive: () => { calls.active++; return over.active === true; },
  });
  const guestId = randomUUID();
  const token = (): string => join.issue(guestId).joinToken;
  return { clock, join, auth, guestId, token, calls };
}

function fails(fn: () => unknown, name: string, code: number): ServerError {
  try {
    fn();
  } catch (e) {
    assert.ok(e instanceof ServerError, "a ServerError");
    assert.strictEqual(e.message, name);
    assert.strictEqual(e.code, code);
    return e;
  }
  assert.fail(`expected ${name}`);
}

describe("identity/matchmakingAuth (§5)", () => {
  installConsoleGuard();
  it("returns exactly {guestId, displayName}, synchronously (DC-AUTHSHAPE)", () => {
    const { auth, guestId, token } = setup();
    const out = auth(token(), OPTS, {});
    assert.ok(!(out instanceof Promise));
    assert.deepStrictEqual(Object.keys(out).sort(), ["displayName", "guestId"]);
    assert.deepStrictEqual(out, { guestId, displayName: "Yassine" });
  });

  it("construction fails without either required port: no permissive defaults (AMB-6)", () => {
    const join = joinService(new FakeClock());
    assert.throws(() => createMatchmakingAuth({ joinTokens: join, isGuestActive: () => false } as never), TypeError);
    assert.throws(() => createMatchmakingAuth({ joinTokens: join, isDraining: () => false } as never), TypeError);
    assert.throws(() => createMatchmakingAuth({ isDraining: () => false, isGuestActive: () => false } as never), TypeError);
    assert.throws(() => createMatchmakingAuth(null as never), TypeError);
    fails(() => authenticateMatchmaking("t", OPTS, {}, { joinTokens: join } as never), "INTERNAL_ERROR", 7112);
  });

  describe("step order 1 → 2–4 → 5a → 5b → 5c → 5d → 5e → 6 (DC-ORDER)", () => {
    it("1: missing token → AUTH_REQUIRED, before anything else", () => {
      const { auth, calls } = setup({ draining: true, active: true });
      for (const t of [undefined, null, "", 42]) fails(() => auth(t, "not-an-object", {}), "AUTH_REQUIRED", 7101);
      assert.deepStrictEqual(calls, { draining: 0, active: 0 });
    });

    it("2–4: invalid → AUTH_INVALID, expired → AUTH_EXPIRED, before the options are looked at", () => {
      const { auth, token, clock } = setup();
      fails(() => auth("a.b.c", null, {}), "AUTH_INVALID", 7102);
      const t = token();
      clock.advanceSeconds(600 + 30);
      fails(() => auth(t, null, {}), "AUTH_EXPIRED", 7103);
    });

    it("5a: options must be a plain object → INVALID_OPTIONS", () => {
      const { auth, token } = setup();
      for (const o of [null, undefined, "x", 1, [OPTS], new Date()]) fails(() => auth(token(), o, {}), "INVALID_OPTIONS", 7109);
    });

    it("5b: a wrong or missing protocolVersion → UPDATE_REQUIRED", () => {
      const { auth, token } = setup();
      for (const o of [{}, { protocolVersion: 2 }, { protocolVersion: "1" }, { protocolVersion: 1.0001 }]) fails(() => auth(token(), o, {}), "UPDATE_REQUIRED", 7105);
    });

    it("5c: draining → SERVER_DRAINING, checked before the guest pre-check", () => {
      const { auth, token, calls } = setup({ draining: true, active: true });
      fails(() => auth(token(), OPTS, {}), "SERVER_DRAINING", 7107);
      assert.strictEqual(calls.active, 0);
    });

    it("5d: guest already active → ALREADY_IN_MATCH", () => {
      const { auth, token } = setup({ active: true });
      fails(() => auth(token(), OPTS, {}), "ALREADY_IN_MATCH", 7106);
    });

    it("5e: a displayName of the wrong type or more than 32 code points → INVALID_OPTIONS; absent → Player", () => {
      const { auth, token } = setup();
      fails(() => auth(token(), { protocolVersion: 1, displayName: 7 }, {}), "INVALID_OPTIONS", 7109);
      fails(() => auth(token(), { protocolVersion: 1, displayName: "x".repeat(33) }, {}), "INVALID_OPTIONS", 7109);
      assert.strictEqual(auth(token(), { protocolVersion: 1 }, {}).displayName, "Player");
      assert.strictEqual(auth(token(), { protocolVersion: 1, displayName: "<sprite=0>" }, {}).displayName, "Player");
    });

    it("AMB-1: keys owned by later milestones are ignored, not rejected", () => {
      const { auth, token } = setup();
      const out = auth(token(), { protocolVersion: 1, displayName: "Ali", visibility: "private", inviteCode: "K7M2QX", junk: { x: 1 } }, {});
      assert.deepStrictEqual(out.displayName, "Ali");
    });

    it("never invokes getters on options", () => {
      const { auth, token } = setup();
      let touched = false;
      const o = { protocolVersion: 1 };
      Object.defineProperty(o, "displayName", { enumerable: true, get() { touched = true; return "Evil"; } });
      assert.strictEqual(auth(token(), o, {}).displayName, "Player", "an accessor is treated as absent");
      assert.ok(!touched);
    });
  });

  describe("single use (§4.2, step 6)", () => {
    it("JT-7: a rejection before step 6 consumes nothing; the same token works afterwards", () => {
      const s = setup();
      const t = s.token();
      fails(() => s.auth(t, { protocolVersion: 2 }, {}), "UPDATE_REQUIRED", 7105);
      fails(() => s.auth(t, { protocolVersion: 1, displayName: 5 }, {}), "INVALID_OPTIONS", 7109);
      assert.strictEqual(s.join.size, 0);
      assert.ok(s.auth(t, OPTS, {}));
      assert.strictEqual(s.join.size, 1);
    });

    it("JT-1 replay → JOIN_TOKEN_CONSUMED (7104); JT-3 the same context is accepted again", () => {
      const { auth, token, join } = setup();
      const t = token();
      const ctx = {};
      assert.ok(auth(t, OPTS, ctx));
      assert.ok(auth(t, OPTS, ctx), "a joinOrCreate retry re-enters with the same context");
      fails(() => auth(t, OPTS, {}), "JOIN_TOKEN_CONSUMED", 7104);
      assert.strictEqual(join.size, 1);
    });

    it("JT-2 through the full function: 50 contexts, one token → exactly 1 success", () => {
      const { auth, token } = setup();
      const t = token();
      let ok = 0;
      let consumed = 0;
      for (let i = 0; i < 50; i++) {
        try { auth(t, OPTS, {}); ok++; } catch (e) { if ((e as ServerError).code === 7104) consumed++; }
      }
      assert.deepStrictEqual({ ok, consumed }, { ok: 1, consumed: 49 });
    });

    it("JT-8a through the full function: at cap − 1, exactly one token is admitted; others get TEMPORARILY_UNAVAILABLE (7113)", () => {
      const { auth, join, guestId } = setup({ maxConsumed: 3 });
      for (let i = 0; i < 2; i++) auth(join.issue(guestId).joinToken, OPTS, {});
      const pending = Array.from({ length: 6 }, () => join.issue(guestId).joinToken);
      const outcomes = pending.map((t) => { try { auth(t, OPTS, {}); return "OK"; } catch (e) { return (e as ServerError).message; } });
      assert.strictEqual(outcomes.filter((o) => o === "OK").length, 1);
      assert.strictEqual(outcomes.filter((o) => o === "TEMPORARILY_UNAVAILABLE").length, 5);
      assert.strictEqual(join.size, 3);
    });
  });

  describe("failure hygiene", () => {
    it("an unexpected exception becomes INTERNAL_ERROR (7112) and never leaks its message", () => {
      const join = joinService(new FakeClock());
      const auth: MatchmakingAuthenticator = createMatchmakingAuth({
        joinTokens: join,
        isDraining: () => { throw new Error("secret-detail eyJabc"); },
        isGuestActive: () => false,
      });
      const e = fails(() => auth(join.issue(randomUUID()).joinToken, OPTS, {}), "INTERNAL_ERROR", 7112);
      assert.ok(!e.message.includes("secret") && !e.message.includes("eyJ"));
    });

    it("a token-derived failure never echoes the token", () => {
      const { auth } = setup();
      const bogus = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.c2ln";
      const e = fails(() => auth(bogus, OPTS, {}), "AUTH_INVALID", 7102);
      assert.ok(!e.message.includes("eyJ"));
    });

    it("writes nothing to the console", () => {
      const original = { log: console.log, warn: console.warn, error: console.error, info: console.info, debug: console.debug };
      let calls = 0;
      for (const k of Object.keys(original) as (keyof typeof original)[]) console[k] = () => { calls++; };
      try {
        const { auth, token } = setup();
        auth(token(), OPTS, {});
        try { auth("bad", OPTS, {}); } catch { /* expected */ }
      } finally {
        Object.assign(console, original);
      }
      assert.strictEqual(calls, 0);
    });

    it("the JoinTokenService satisfies the port used by the authenticator", () => {
      const s: JoinTokenService = joinService(new FakeClock());
      assert.strictEqual(typeof s.verify, "function");
      assert.strictEqual(typeof s.consume, "function");
    });
  });
});

describe("identity/matchmakingAuth — §11 / M2-A JT-4, JT-5, JT-7, JT-8a coverage", () => {
  installConsoleGuard();

  it("JT-4: a consumed token that later expires → AUTH_EXPIRED (expired beats consumed), for any context", () => {
    const s = setup();
    const t = s.token();
    const ctx = {};
    s.auth(t, OPTS, ctx);
    s.clock.advanceSeconds(600 + 30);
    fails(() => s.auth(t, OPTS, ctx), "AUTH_EXPIRED", 7103);
    fails(() => s.auth(t, OPTS, {}), "AUTH_EXPIRED", 7103);
  });

  it("JT-4: clock steps keep 'rejected' and 'stored' consistent (pruning uses the verification clock)", () => {
    const s = setup();
    const t = s.token();
    s.auth(t, OPTS, {});
    s.clock.advanceSeconds(600 + 29); // forward, still inside exp + tolerance
    assert.strictEqual(s.join.prune(), 0);
    fails(() => s.auth(t, OPTS, {}), "JOIN_TOKEN_CONSUMED", 7104);
    s.clock.advanceSeconds(-500); // back: still stored, still refused
    assert.strictEqual(s.join.prune(), 0);
    fails(() => s.auth(t, OPTS, {}), "JOIN_TOKEN_CONSUMED", 7104);
    s.clock.advanceSeconds(500 + 2); // forward past exp + tolerance: expired, then pruned
    fails(() => s.auth(t, OPTS, {}), "AUTH_EXPIRED", 7103);
    assert.strictEqual(s.join.prune(), 1);
    fails(() => s.auth(t, OPTS, {}), "AUTH_EXPIRED", 7103);
    assert.strictEqual(s.join.size, 0);
  });

  it("JT-5: missing or ill-typed sub/jti/exp, over 2 KB, alg none, non-JWT → AUTH_INVALID; nothing stored", () => {
    const clock = new FakeClock();
    const key = createJoinSigningKey();
    const join = new JoinTokenService({ key, clock });
    const auth = createMatchmakingAuth({ joinTokens: join, isDraining: () => false, isGuestActive: () => false });
    const base = claims("join", clock.seconds);
    const drop = (k: string): Record<string, unknown> => Object.fromEntries(Object.entries(base).filter(([x]) => x !== k));
    const tokens = [
      forge(header(key.kid), drop("sub"), key), forge(header(key.kid), drop("jti"), key), forge(header(key.kid), drop("exp"), key),
      forge(header(key.kid), { ...base, sub: 1 }, key), forge(header(key.kid), { ...base, jti: null }, key), forge(header(key.kid), { ...base, exp: "1" }, key),
      forge(header(key.kid), { ...base, pad: "x".repeat(2100) }, key),
      forge(header(key.kid, { alg: "none" }), base, key, { sig: "" }),
      "not-a-jwt",
    ];
    for (const t of tokens) fails(() => auth(t, OPTS, {}), "AUTH_INVALID", 7102);
    assert.strictEqual(join.size, 0);
  });

  it("JT-7: SERVER_DRAINING leaves the token unconsumed", () => {
    const clock = new FakeClock();
    const join = joinService(clock);
    let draining = true;
    const auth = createMatchmakingAuth({ joinTokens: join, isDraining: () => draining, isGuestActive: () => false });
    const t = join.issue(randomUUID()).joinToken;
    fails(() => auth(t, OPTS, {}), "SERVER_DRAINING", 7107);
    assert.strictEqual(join.size, 0);
    draining = false;
    assert.ok(auth(t, OPTS, {}));
  });

  it("JT-8a concurrently: at cap − 1, Promise.all over many tokens → exactly one admitted; size never above the cap", async () => {
    const { auth, join, guestId } = setup({ maxConsumed: 4 });
    for (let i = 0; i < 3; i++) auth(join.issue(guestId).joinToken, OPTS, {});
    const pending = Array.from({ length: 20 }, () => join.issue(guestId).joinToken);
    const outcomes = await Promise.all(pending.map(async (t) => {
      await Promise.resolve();
      try { auth(t, OPTS, {}); return "OK"; } catch (e) { return (e as ServerError).message; }
    }));
    assert.strictEqual(outcomes.filter((o) => o === "OK").length, 1);
    assert.strictEqual(outcomes.filter((o) => o === "TEMPORARILY_UNAVAILABLE").length, 19);
    assert.strictEqual(join.size, 4);
  });
});

describe("identity/matchmakingAuth — security review follow-ups", () => {
  installConsoleGuard();

  it("L1: a port returning a non-boolean fails closed as INTERNAL_ERROR and consumes nothing", () => {
    for (const bad of [1, "yes", {}, null, undefined, 0, ""]) {
      for (const which of ["isDraining", "isGuestActive"] as const) {
        const clock = new FakeClock();
        const join = joinService(clock);
        const deps = { joinTokens: join, isDraining: () => false as unknown, isGuestActive: () => false as unknown };
        deps[which] = () => bad;
        const auth = createMatchmakingAuth(deps as never);
        fails(() => auth(join.issue(randomUUID()).joinToken, OPTS, {}), "INTERNAL_ERROR", 7112);
        assert.strictEqual(join.size, 0, `${which} → ${String(bad)}`);
      }
    }
  });

  it("log guard: no failure message or code carries the guest id or the token", () => {
    const { auth, token, guestId } = setup({ active: true });
    const t = token();
    for (const run of [() => auth(t, OPTS, {}), () => auth(t, { protocolVersion: 9 }, {}), () => auth("bad", OPTS, {})]) {
      try { run(); assert.fail("expected a failure"); } catch (e) {
        const text = `${(e as Error).message} ${String(e)} ${JSON.stringify(e)}`;
        assert.ok(!text.includes(guestId) && !text.includes("eyJ"), text);
      }
    }
  });
});
