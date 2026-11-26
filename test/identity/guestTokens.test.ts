/**
 * Guest tokens (M2.2 Decision Contract rev. 5, §2.2, §3; DC-TR3, DC-D5, DC-DENY, R5-1, R5-2, AMB-13).
 */
import assert from "assert";
import { GUEST_TOKEN_DEFAULTS, GuestTokenService } from "../../src/identity/guestTokens.js";
import { createGuestKeyRing } from "../../src/identity/keys.js";
import { UUID_V4 } from "../../src/identity/types.js";
import { FakeClock, claims, codeOf, forge, guestRing, guestService, header, joinService, peek, secret, installConsoleGuard } from "./support/fixtures.js";

const LIFE = GUEST_TOKEN_DEFAULTS.lifetimeSeconds;
const GRACE = GUEST_TOKEN_DEFAULTS.refreshGraceSeconds;
const TOL = GUEST_TOKEN_DEFAULTS.clockToleranceSeconds;

describe("identity/guestTokens", () => {
  installConsoleGuard();
  it("approved defaults: 30 days, 7-day grace, 30 s tolerance (DC-D5)", () => {
    assert.deepStrictEqual({ ...GUEST_TOKEN_DEFAULTS }, { lifetimeSeconds: 2_592_000, refreshGraceSeconds: 604_800, clockToleranceSeconds: 30 });
  });

  it("issues a new identity with exact claims, UUIDv4 sub/jti, and floored NumericDates (R5-2)", () => {
    const clock = new FakeClock(1_800_000_000_999); // .999 s must floor
    const svc = guestService(clock);
    const out = svc.issue();
    const { header: h, payload } = peek(out.token);
    assert.deepStrictEqual(Object.keys(payload).sort(), ["aud", "exp", "iat", "iss", "jti", "sub"]);
    assert.strictEqual(payload.iat, 1_800_000_000);
    assert.strictEqual(payload.exp, 1_800_000_000 + LIFE);
    assert.strictEqual(payload.iss, "zellige");
    assert.strictEqual(payload.aud, "zellige-online");
    assert.match(String(payload.sub), UUID_V4);
    assert.match(String(payload.jti), UUID_V4);
    assert.strictEqual(out.guestId, payload.sub);
    assert.strictEqual(out.expiresAt, payload.exp);
    assert.deepStrictEqual(h, { alg: "HS256", typ: "JWT", kid: "g-2026a" });
  });

  it("gives every issuance a fresh guestId and jti", () => {
    const svc = guestService(new FakeClock());
    const a = peek(svc.issue().token).payload;
    const b = peek(svc.issue().token).payload;
    assert.notStrictEqual(a.sub, b.sub);
    assert.notStrictEqual(a.jti, b.jti);
  });

  it("verify(): strict expiry at exp + tolerance (no refresh grace)", () => {
    const clock = new FakeClock();
    const svc = guestService(clock);
    const out = svc.issue();
    const exp = out.expiresAt;
    clock.setSeconds(exp + TOL - 1, 999);
    assert.strictEqual(svc.verify(out.token).guestId, out.guestId);
    clock.setSeconds(exp + TOL);
    assert.strictEqual(codeOf(() => svc.verify(out.token)), "AUTH_EXPIRED");
  });

  it("refresh(): accepted up to exp + 7 d + tolerance, keeps guestId, fresh jti, old token not revoked", () => {
    const clock = new FakeClock();
    const svc = guestService(clock);
    const first = svc.issue();
    clock.setSeconds(first.expiresAt - 1);
    const r1 = svc.refresh(first.token);
    assert.strictEqual(r1.guestId, first.guestId);
    assert.notStrictEqual(peek(r1.token).payload.jti, peek(first.token).payload.jti);
    assert.strictEqual(svc.verify(first.token).guestId, first.guestId, "the old token stays valid until it expires (DC-D5, DC-DENY)");
    clock.setSeconds(first.expiresAt + GRACE + TOL - 1);
    assert.strictEqual(svc.refresh(first.token).guestId, first.guestId);
    clock.setSeconds(first.expiresAt + GRACE + TOL);
    assert.strictEqual(codeOf(() => svc.refresh(first.token)), "AUTH_EXPIRED");
  });

  it("refresh migrates a previous-key token to the active key; removing the previous key rejects it", () => {
    const clock = new FakeClock();
    const oldSecret = secret();
    const oldSvc = new GuestTokenService({ keys: createGuestKeyRing({ kid: "g-old", secret: oldSecret }), clock });
    const oldToken = oldSvc.issue();
    const rotated = new GuestTokenService({ keys: createGuestKeyRing({ kid: "g-new", secret: secret() }, { kid: "g-old", secret: oldSecret }), clock });
    assert.strictEqual(rotated.verify(oldToken.token).guestId, oldToken.guestId);
    const r = rotated.refresh(oldToken.token);
    assert.strictEqual(peek(r.token).header.kid, "g-new");
    assert.strictEqual(r.guestId, oldToken.guestId);
    const dropped = new GuestTokenService({ keys: createGuestKeyRing({ kid: "g-new", secret: secret() }), clock });
    assert.strictEqual(codeOf(() => dropped.verify(oldToken.token)), "AUTH_INVALID");
  });

  it("TOKENS_NOT_BEFORE: iat below the cut-off is invalid, iat equal to it is valid; a future cut-off refuses construction (AMB-13)", () => {
    const clock = new FakeClock();
    const ring = guestRing();
    const issuer = new GuestTokenService({ keys: ring, clock });
    const t = issuer.issue();
    const iat = Number(peek(t.token).payload.iat);
    assert.strictEqual(new GuestTokenService({ keys: ring, clock, tokensNotBefore: iat }).verify(t.token).guestId, t.guestId);
    clock.advanceSeconds(10);
    assert.strictEqual(codeOf(() => new GuestTokenService({ keys: ring, clock, tokensNotBefore: iat + 1 }).verify(t.token)), "AUTH_INVALID");
    assert.throws(() => new GuestTokenService({ keys: ring, clock, tokensNotBefore: clock.seconds + 1 }), RangeError);
  });

  it("lifetime check 0 < exp − iat ≤ lifetime (R5-1)", () => {
    const clock = new FakeClock();
    const ring = guestRing();
    const svc = new GuestTokenService({ keys: ring, clock });
    const iat = clock.seconds;
    const sign = (exp: number): string => forge(header(ring.active.kid), claims("guest", iat, { exp }), ring.active);
    assert.ok(svc.verify(sign(iat + 100)).guestId, "a shorter lifetime is accepted");
    assert.ok(svc.verify(sign(iat + LIFE)).guestId, "exactly the lifetime is accepted");
    for (const exp of [iat, iat - 5, iat + LIFE + 1]) assert.strictEqual(codeOf(() => svc.verify(sign(exp))), "AUTH_INVALID", `exp-iat=${exp - iat}`);
    const shorter = new GuestTokenService({ keys: ring, clock, lifetimeSeconds: 50 });
    assert.strictEqual(codeOf(() => shorter.verify(sign(iat + 100))), "AUTH_INVALID", "a token longer than the configured lifetime");
  });

  it("rejects missing, extra and ill-typed claims, nbf, wrong iss/aud, array aud, unknown kid", () => {
    const clock = new FakeClock();
    const ring = guestRing();
    const svc = new GuestTokenService({ keys: ring, clock });
    const iat = clock.seconds;
    const base = claims("guest", iat);
    const variants: Record<string, unknown>[] = [
      { ...base, extra: 1 },
      { ...base, nbf: iat },
      Object.fromEntries(Object.entries(base).filter(([k]) => k !== "jti")),
      { ...base, sub: "not-a-uuid" },
      { ...base, sub: String(base.sub).toUpperCase() },
      { ...base, jti: 5 },
      { ...base, iat: String(iat) },
      { ...base, exp: iat + 0.5 },
      { ...base, iss: "other" },
      { ...base, aud: "zellige-join" },
      { ...base, aud: ["zellige-online"] },
    ];
    for (const v of variants) assert.strictEqual(codeOf(() => svc.verify(forge(header(ring.active.kid), v, ring.active))), "AUTH_INVALID", JSON.stringify(v));
    assert.strictEqual(codeOf(() => svc.verify(forge(header("unknown"), base, ring.active))), "AUTH_INVALID");
    for (const v of ["", "abc", "a.b.c"]) assert.strictEqual(codeOf(() => svc.verify(v)), "AUTH_INVALID");
  });

  it("a join token is not a guest token (separate keys and audiences, DC-TR3)", () => {
    const clock = new FakeClock();
    const svc = guestService(clock);
    const join = joinService(clock);
    const g = svc.issue();
    const j = join.issue(g.guestId).joinToken;
    assert.strictEqual(codeOf(() => svc.verify(j)), "AUTH_INVALID");
    assert.strictEqual(codeOf(() => svc.refresh(j)), "AUTH_INVALID");
  });

  it("has no deny-list API in M2.2 (DC-DENY)", () => {
    const svc = guestService(new FakeClock()) as unknown as Record<string, unknown>;
    for (const m of ["deny", "revoke", "ban", "addToDenyList"]) assert.strictEqual(svc[m], undefined);
  });

  it("validates its options", () => {
    const clock = new FakeClock();
    assert.throws(() => new GuestTokenService(null as never), TypeError);
    assert.throws(() => new GuestTokenService({ keys: null as never, clock }), TypeError);
    assert.throws(() => new GuestTokenService({ keys: guestRing(), clock: null as never }), TypeError);
    assert.throws(() => new GuestTokenService({ keys: guestRing(), clock, lifetimeSeconds: 0 }), RangeError);
    assert.throws(() => new GuestTokenService({ keys: guestRing(), clock, refreshGraceSeconds: -1 }), RangeError);
  });
});

describe("identity/guestTokens — §11 boundary coverage", () => {
  installConsoleGuard();

  it("W6: a token missing exp, iat, sub, iss or aud is AUTH_INVALID", () => {
    const clock = new FakeClock();
    const ring = guestRing();
    const svc = new GuestTokenService({ keys: ring, clock });
    const base = claims("guest", clock.seconds);
    for (const k of ["exp", "iat", "sub", "iss", "aud"]) {
      const c = Object.fromEntries(Object.entries(base).filter(([x]) => x !== k));
      assert.strictEqual(codeOf(() => svc.verify(forge(header(ring.active.kid), c, ring.active))), "AUTH_INVALID", k);
    }
  });

  it("refresh boundaries: exp − 1 and exp + 7 d − 1 accepted; exp + 7 d + tolerance + 1 refused", () => {
    const clock = new FakeClock();
    const svc = guestService(clock);
    const t = svc.issue();
    for (const at of [t.expiresAt - 1, t.expiresAt + GRACE - 1]) {
      clock.setSeconds(at, 999);
      assert.strictEqual(svc.refresh(t.token).guestId, t.guestId, `at exp ${at - t.expiresAt}`);
    }
    clock.setSeconds(t.expiresAt + GRACE + TOL + 1);
    assert.strictEqual(codeOf(() => svc.refresh(t.token)), "AUTH_EXPIRED");
  });

  it("R5-2: floored seconds — 999 ms into the last accepted second is still accepted", () => {
    const clock = new FakeClock();
    const svc = guestService(clock);
    const t = svc.issue();
    clock.setSeconds(t.expiresAt + TOL - 1, 999);
    assert.ok(svc.verify(t.token));
    clock.setSeconds(t.expiresAt + TOL, 0);
    assert.strictEqual(codeOf(() => svc.verify(t.token)), "AUTH_EXPIRED");
  });
});
