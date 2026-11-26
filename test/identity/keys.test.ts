/**
 * Signing keys (M2.2 Decision Contract rev. 5, §2.2, §2.3; DC-TR3, DC-SECRETS).
 */
import assert from "assert";
import { MIN_SECRET_BYTES, createGuestKeyRing, createJoinSigningKey } from "../../src/identity/keys.js";
import { KID_PATTERN } from "../../src/identity/jwt.js";
import { secret, installConsoleGuard } from "./support/fixtures.js";

describe("identity/keys", () => {
  installConsoleGuard();
  it("builds a guest ring with an active key and an optional previous key, found by explicit kid", () => {
    const ring = createGuestKeyRing({ kid: "a-1", secret: secret() }, { kid: "a-0", secret: secret() });
    assert.strictEqual(ring.find("a-1"), ring.active);
    assert.strictEqual(ring.find("a-0"), ring.previous);
    assert.strictEqual(ring.find("a-2"), null);
    const solo = createGuestKeyRing({ kid: "a-1", secret: secret() });
    assert.strictEqual(solo.previous, null);
    assert.strictEqual(solo.find("a-0"), null);
  });

  it("rejects invalid kids, short secrets and identical kids, without echoing key material", () => {
    const s = secret();
    const bad: Array<() => unknown> = [
      () => createGuestKeyRing({ kid: "bad kid", secret: s }),
      () => createGuestKeyRing({ kid: "", secret: s }),
      () => createGuestKeyRing({ kid: "k".repeat(33), secret: s }),
      () => createGuestKeyRing({ kid: "a", secret: secret(MIN_SECRET_BYTES - 1) }),
      () => createGuestKeyRing({ kid: "a", secret: "x".repeat(64) as unknown as Uint8Array }),
      () => createGuestKeyRing({ kid: "same", secret: s }, { kid: "same", secret: secret() }),
      () => createGuestKeyRing(null as never),
    ];
    for (const f of bad) {
      assert.throws(f, (e: unknown) => !String((e as Error).message).includes(s.toString("hex")) && !String((e as Error).message).includes(s.toString("base64")));
    }
  });

  it("copies secrets, so mutating the caller's buffer doesn't change the ring", () => {
    const s = secret();
    const ring = createGuestKeyRing({ kid: "a", secret: s });
    const before = Buffer.from(ring.active.secret);
    s.fill(0);
    assert.deepStrictEqual(ring.active.secret, before);
  });

  it("generates a per-process join key: 32 random bytes and a random explicit kid", () => {
    const a = createJoinSigningKey();
    const b = createJoinSigningKey();
    assert.strictEqual(a.secret.length, 32);
    assert.match(a.kid, /^j-[0-9a-f]{16}$/);
    assert.ok(KID_PATTERN.test(a.kid));
    assert.notStrictEqual(a.kid, b.kid);
    assert.ok(!a.secret.equals(b.secret));
  });

  it("the join kid is not derived from the key (distinct randomBytes draws)", () => {
    const draws: number[] = [];
    const fake = (n: number): Buffer => { draws.push(n); return Buffer.alloc(n, draws.length); };
    const k = createJoinSigningKey(fake);
    assert.deepStrictEqual(draws, [32, 8]);
    assert.strictEqual(k.kid, "j-" + Buffer.alloc(8, 2).toString("hex"));
  });
});
