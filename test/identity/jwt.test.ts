/**
 * The JWT wrapper (M2.2 Decision Contract rev. 5, §2.1, §2.4, W1–W12).
 */
import assert from "assert";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { MAX_TOKEN_BYTES, TokenRejected, readTokenKid, signToken, verifyTokenSignature } from "../../src/identity/jwt.js";
import { claims, forge, header, peek, secret, installConsoleGuard } from "./support/fixtures.js";

const key = { kid: "k1", secret: secret() };
const ISS = "zellige";
const AUD = "zellige-online";

function rejected(fn: () => unknown): void {
  assert.throws(fn, (e: unknown) => e instanceof TokenRejected && (e as Error).message === "AUTH_INVALID");
}

describe("identity/jwt (wrapper rules W1–W12)", () => {
  installConsoleGuard();
  describe("signToken", () => {
    it("signs exactly the given claims with header {alg:HS256, typ:JWT, kid}", () => {
      const c = claims("guest", 1000);
      const t = signToken(c as Record<string, string | number>, key);
      const { header: h, payload } = peek(t);
      assert.deepStrictEqual(h, { alg: "HS256", typ: "JWT", kid: "k1" });
      assert.deepStrictEqual(payload, c, "exactly the given claims: our iat is kept, nothing is added");
    });

    it("requires a positive integer iat, so jsonwebtoken never substitutes its own clock", () => {
      const c = claims("guest", 1000);
      for (const iat of [undefined, 0, -1, 1.5, "1000"]) {
        const bad = { ...c, iat } as Record<string, string | number>;
        if (iat === undefined) delete bad.iat;
        assert.throws(() => signToken(bad, key), TypeError);
      }
    });
  });

  describe("readTokenKid (structural checks, §5 step 2)", () => {
    const good = (): string => signToken(claims("guest", 1000) as Record<string, string | number>, key);

    it("returns the kid of a well-formed token", () => {
      assert.strictEqual(readTokenKid(good()), "k1");
    });

    it("rejects non-strings, empty and oversized tokens", () => {
      for (const v of [undefined, null, 42, {}, [], ""]) rejected(() => readTokenKid(v));
      const big = forge(header("k1"), { pad: "x".repeat(MAX_TOKEN_BYTES) }, key);
      assert.ok(Buffer.byteLength(big) > MAX_TOKEN_BYTES);
      rejected(() => readTokenKid(big));
    });

    it("rejects 2 or 4 segments, empty segments and invalid base64url characters", () => {
      const [h, p, s] = good().split(".");
      for (const t of [`${h}.${p}`, `${h}.${p}.${s}.${s}`, `${h}..${s}`, `${h}.${p}.`, `${h}.${p}.${s}=`, `${h}.${p}.${s}!`, `${h}+.${p}.${s}`]) {
        rejected(() => readTokenKid(t));
      }
    });

    it("rejects header problems: extra key, missing/wrong typ, alg none/HS512/RS256, bad kid", () => {
      const c = claims("guest", 1000);
      const cases: unknown[] = [
        { ...header("k1"), x5u: "https://evil" },
        { alg: "HS256", kid: "k1" },
        header("k1", { typ: "jwt" }),
        header("k1", { alg: "none" }),
        header("k1", { alg: "HS512" }),
        header("k1", { alg: "RS256" }),
        header("bad kid!"),
        header("k".repeat(33)),
        header(""),
        { alg: "HS256", typ: "JWT", kid: 7 },
        ["HS256"],
      ];
      for (const h of cases) rejected(() => readTokenKid(forge(h, c, key)));
    });

    it("rejects a non-object payload (W8) and non-JSON segments", () => {
      rejected(() => readTokenKid(forge(header("k1"), null, key, { rawPayload: "\"just a string\"" })));
      rejected(() => readTokenKid(forge(header("k1"), null, key, { rawPayload: "not json" })));
      rejected(() => readTokenKid(forge(header("k1"), null, key, { rawPayload: "[1,2]" })));
    });
  });

  describe("verifyTokenSignature", () => {
    it("returns the payload of a valid token (W1: synchronous)", () => {
      const c = claims("guest", 1000);
      const out = verifyTokenSignature(signToken(c as Record<string, string | number>, key), key, ISS, AUD);
      assert.ok(!(out instanceof Promise));
      assert.deepStrictEqual(out, c);
    });

    it("does NOT check expiry (W5): the caller checks it after the claims", () => {
      const c = claims("guest", 1000, { exp: 1001 }); // long expired
      assert.doesNotThrow(() => verifyTokenSignature(signToken(c as Record<string, string | number>, key), key, ISS, AUD));
    });

    it("W5: an expired token with the wrong audience is rejected as invalid, not expired", () => {
      const c = claims("guest", 1000, { exp: 1001, aud: "zellige-join" });
      rejected(() => verifyTokenSignature(signToken(c as Record<string, string | number>, key), key, ISS, AUD));
    });

    it("rejects the wrong key, issuer or audience, and an array aud (W7)", () => {
      const t = signToken(claims("guest", 1000) as Record<string, string | number>, key);
      rejected(() => verifyTokenSignature(t, { kid: "k1", secret: secret() }, ISS, AUD));
      rejected(() => verifyTokenSignature(t, key, "other", AUD));
      rejected(() => verifyTokenSignature(t, key, ISS, "zellige-join"));
      const arr = forge(header("k1"), claims("guest", 1000, { aud: ["x", AUD] }), key);
      rejected(() => verifyTokenSignature(arr, key, ISS, AUD));
    });

    it("rejects a string payload (W8) and a future nbf", () => {
      rejected(() => verifyTokenSignature(forge(header("k1"), null, key, { rawPayload: "\"s\"" }), key, ISS, AUD));
      const nbf = forge(header("k1"), claims("guest", 1000, { nbf: 9_999_999_999 }), key);
      rejected(() => verifyTokenSignature(nbf, key, ISS, AUD));
    });

    it("rejects alg none and HS512 even with a valid HMAC (W4)", () => {
      const c = claims("guest", 1000);
      const none = forge(header("k1", { alg: "none" }), c, key, { sig: "" });
      rejected(() => verifyTokenSignature(none, key, ISS, AUD));
      rejected(() => verifyTokenSignature(forge(header("k1", { alg: "HS512" }), c, key), key, ISS, AUD));
    });

    it("rejects a tampered payload and a non-canonical signature string (W10)", () => {
      const t = signToken(claims("guest", 1000) as Record<string, string | number>, key);
      const [h, , s] = t.split(".");
      const tampered = `${h}.${Buffer.from(JSON.stringify(claims("guest", 1000))).toString("base64url")}.${s}`;
      rejected(() => verifyTokenSignature(tampered, key, ISS, AUD));
      const last = s[s.length - 1];
      const alt = String.fromCharCode(last.charCodeAt(0) ^ 1);
      rejected(() => verifyTokenSignature(`${h}.${t.split(".")[1]}.${s.slice(0, -1)}${alt}`, key, ISS, AUD));
    });

    it("never surfaces jsonwebtoken messages (W9)", () => {
      const t = signToken(claims("guest", 1000) as Record<string, string | number>, key);
      try {
        verifyTokenSignature(t, key, ISS, "zellige-join");
        assert.fail("should throw");
      } catch (e) {
        assert.strictEqual((e as Error).message, "AUTH_INVALID");
        assert.ok(!String((e as Error).message).includes("expected"));
      }
    });
  });

  const LOADS_JWT = /(?:\bfrom|\bimport|\brequire)\s*\(?\s*["'`]jsonwebtoken(?:\/[^"'`]*)?["'`]/;

  it("the importer scan recognises every loading form", () => {
    const Q = "jsonwebtoken";
    for (const s of [`import jwt from "${Q}";`, `import "${Q}"`, `await import ( '${Q}/verify.js' )`, `require ("${Q}")`, "export { sign } from `" + Q + "`"]) assert.ok(LOADS_JWT.test(s), s);
    for (const s of [`const x = "${Q}";`, `describe("${Q} messages")`]) assert.ok(!LOADS_JWT.test(s), s);
  });

  it("jwt.ts is the only module importing jsonwebtoken (DC-D14), in src and test", () => {
    const root = fileURLToPath(new URL("../../", import.meta.url));
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) walk(p);
        // Module-loading forms only, with comments stripped: `from "…"`, `import "…"`, `import("…")`
        // and `require("…")`, any spacing, the package or any subpath.
        else if (/\.(ts|js|mjs|cjs)$/.test(name) && LOADS_JWT.test(readFileSync(p, "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, ""))) {
          offenders.push(p.slice(root.length).replace(/\\/g, "/"));
        }
      }
    };
    walk(join(root, "src"));
    walk(join(root, "test"));
    assert.deepStrictEqual(offenders, ["src/identity/jwt.ts"]);
  });
});
