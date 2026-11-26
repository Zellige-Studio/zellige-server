/**
 * Configuration and secret loading (M2.2 Decision Contract rev. 5, §9, §9.1; DC-SECRETS, AMB-13).
 * Uses an injected env and file reader only: never the real environment or disk.
 */
import assert from "assert";
import { randomBytes } from "node:crypto";
import { IdentityConfigError, decodeStrictBase64Secret, loadIdentityConfig, type IdentityEnv } from "../../src/identity/config.js";
import { FakeClock, installConsoleGuard } from "./support/fixtures.js";

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const KEY = randomBytes(32);
const KEY_B64 = KEY.toString("base64"); // 44 chars, one "=" pad
const PREV = randomBytes(48);

function files(map: Record<string, Uint8Array>) {
  return (path: string): Uint8Array => {
    if (!Object.prototype.hasOwnProperty.call(map, path)) throw new Error(`ENOENT ${path}`);
    return map[path];
  };
}

const BASE_ENV: IdentityEnv = { GUEST_TOKEN_KID: "g-2026a", GUEST_TOKEN_SECRET_FILE: "/run/secrets/g" };
const BASE_FILES = { "/run/secrets/g": enc(KEY_B64 + "\n"), "/run/secrets/p": enc(PREV.toString("base64")) };

function load(env: IdentityEnv, fileMap: Record<string, Uint8Array> = BASE_FILES, clock = new FakeClock()) {
  return loadIdentityConfig({ env, readFile: files(fileMap), clock });
}

/** Asserts a config error naming `setting` whose message never contains secret material. */
function configError(fn: () => unknown, setting: string): void {
  assert.throws(fn, (e: unknown) => {
    assert.ok(e instanceof IdentityConfigError, String(e));
    assert.strictEqual(e.setting, setting);
    for (const leak of [KEY_B64, KEY_B64.slice(0, 8), PREV.toString("base64").slice(0, 8), "ENOENT", "44", "32 bytes"]) {
      assert.ok(!e.message.includes(leak), `message leaks ${leak}: ${e.message}`);
    }
    return true;
  });
}

describe("identity/config (§9, §9.1)", () => {
  installConsoleGuard();
  describe("decodeStrictBase64Secret (§9.1)", () => {
    it("accepts canonical base64 with no newline, one \\n, or one \\r\\n", () => {
      for (const s of [KEY_B64, KEY_B64 + "\n", KEY_B64 + "\r\n"]) assert.deepStrictEqual(decodeStrictBase64Secret(enc(s)), KEY);
      const exact = randomBytes(33); // no padding
      assert.deepStrictEqual(decodeStrictBase64Secret(enc(exact.toString("base64"))), exact);
    });

    it("rejects a BOM, malformed UTF-8 and non-bytes", () => {
      assert.strictEqual(decodeStrictBase64Secret(Uint8Array.from([0xef, 0xbb, 0xbf, ...enc(KEY_B64)])), null);
      assert.strictEqual(decodeStrictBase64Secret(Uint8Array.from([...enc(KEY_B64.slice(0, -1)), 0xff])), null);
      assert.strictEqual(decodeStrictBase64Secret(Uint8Array.from([0xc3])), null);
      assert.strictEqual(decodeStrictBase64Secret(KEY_B64 as never), null);
    });

    it("rejects extra whitespace, two newlines, \\r alone, inner spaces, base64url, missing padding and empty input", () => {
      const bad = [
        KEY_B64 + "\n\n", KEY_B64 + "\r\n\r\n", KEY_B64 + "\r", " " + KEY_B64, KEY_B64 + " ", "\n" + KEY_B64,
        KEY_B64.slice(0, 20) + " " + KEY_B64.slice(20), KEY_B64.slice(0, -1), "-_-_" + KEY_B64.slice(4) /* base64url alphabet */, KEY_B64.slice(0, -1) + "",
        "", "\n", "====",
      ];
      for (const s of bad) assert.strictEqual(decodeStrictBase64Secret(enc(s)), null, JSON.stringify(s));
    });

    it("rejects non-canonical padding bits", () => {
      const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
      const last = KEY_B64[42]; // the final data character before "="; its low 2 bits must be zero
      const altered = KEY_B64.slice(0, 42) + alphabet[alphabet.indexOf(last) | 1] + "=";
      assert.notStrictEqual(altered, KEY_B64);
      assert.strictEqual(Buffer.from(altered, "base64").length, 32, "Node silently decodes it");
      assert.strictEqual(decodeStrictBase64Secret(enc(altered)), null);
    });

    it("requires at least 32 decoded bytes", () => {
      assert.strictEqual(decodeStrictBase64Secret(enc(randomBytes(31).toString("base64"))), null);
      assert.ok(decodeStrictBase64Secret(enc(randomBytes(32).toString("base64"))));
    });
  });

  describe("loadIdentityConfig", () => {
    it("loads the active key; the previous key is optional", () => {
      const c = load(BASE_ENV);
      assert.strictEqual(c.guestKeys.active.kid, "g-2026a");
      assert.deepStrictEqual(c.guestKeys.active.secret, KEY);
      assert.strictEqual(c.guestKeys.previous, null);
      assert.strictEqual(c.tokensNotBefore, null);
      const r = load({ ...BASE_ENV, GUEST_TOKEN_KID_PREVIOUS: "g-2025b", GUEST_TOKEN_SECRET_PREVIOUS_FILE: "/run/secrets/p" });
      assert.strictEqual(r.guestKeys.previous?.kid, "g-2025b");
      assert.deepStrictEqual(r.guestKeys.previous?.secret, PREV);
    });

    it("refuses raw secret values in the environment", () => {
      configError(() => load({ ...BASE_ENV, GUEST_TOKEN_SECRET: KEY_B64 }), "GUEST_TOKEN_SECRET");
      configError(() => load({ ...BASE_ENV, GUEST_TOKEN_SECRET_PREVIOUS: KEY_B64 }), "GUEST_TOKEN_SECRET_PREVIOUS");
    });

    it("refuses any configured join key", () => {
      for (const k of ["JOIN_TOKEN_KEY", "JOIN_TOKEN_KEY_FILE", "JOIN_TOKEN_KEY_ID"]) configError(() => load({ ...BASE_ENV, [k]: "x" }), k);
    });

    it("requires a valid active kid and secret file", () => {
      configError(() => load({ GUEST_TOKEN_SECRET_FILE: "/run/secrets/g" }), "GUEST_TOKEN_KID");
      configError(() => load({ ...BASE_ENV, GUEST_TOKEN_KID: "bad kid" }), "GUEST_TOKEN_KID");
      configError(() => load({ GUEST_TOKEN_KID: "g" }), "GUEST_TOKEN_SECRET_FILE");
      configError(() => load({ ...BASE_ENV, GUEST_TOKEN_SECRET_FILE: "/missing" }), "GUEST_TOKEN_SECRET_FILE");
      configError(() => load(BASE_ENV, { "/run/secrets/g": enc(KEY_B64 + "\n\n") }), "GUEST_TOKEN_SECRET_FILE");
      configError(() => load(BASE_ENV, { "/run/secrets/g": enc(randomBytes(16).toString("base64")) }), "GUEST_TOKEN_SECRET_FILE");
    });

    it("previous kid and file come together or not at all, and the kids must differ", () => {
      configError(() => load({ ...BASE_ENV, GUEST_TOKEN_KID_PREVIOUS: "g-old" }), "GUEST_TOKEN_SECRET_PREVIOUS_FILE");
      configError(() => load({ ...BASE_ENV, GUEST_TOKEN_SECRET_PREVIOUS_FILE: "/run/secrets/p" }), "GUEST_TOKEN_KID_PREVIOUS");
      configError(() => load({ ...BASE_ENV, GUEST_TOKEN_KID_PREVIOUS: "g-2026a", GUEST_TOKEN_SECRET_PREVIOUS_FILE: "/run/secrets/p" }), "GUEST_TOKEN_KID_PREVIOUS");
      configError(() => load({ ...BASE_ENV, GUEST_TOKEN_KID_PREVIOUS: "g-old", GUEST_TOKEN_SECRET_PREVIOUS_FILE: "/missing" }), "GUEST_TOKEN_SECRET_PREVIOUS_FILE");
    });

    it("TOKENS_NOT_BEFORE: integer epoch seconds ≤ now (AMB-13)", () => {
      const clock = new FakeClock();
      assert.strictEqual(load({ ...BASE_ENV, TOKENS_NOT_BEFORE: String(clock.seconds) }, BASE_FILES, clock).tokensNotBefore, clock.seconds);
      assert.strictEqual(load({ ...BASE_ENV, TOKENS_NOT_BEFORE: "0" }, BASE_FILES, clock).tokensNotBefore, 0);
      configError(() => load({ ...BASE_ENV, TOKENS_NOT_BEFORE: String(clock.seconds + 1) }, BASE_FILES, clock), "TOKENS_NOT_BEFORE");
      for (const v of ["-1", "01", "1e9", "1.5", " 5", "abc", "9007199254740993"]) {
        configError(() => load({ ...BASE_ENV, TOKENS_NOT_BEFORE: v }, BASE_FILES, clock), "TOKENS_NOT_BEFORE");
      }
    });

    it("validates its sources", () => {
      assert.throws(() => loadIdentityConfig(null as never), TypeError);
      assert.throws(() => loadIdentityConfig({ env: null as never, readFile: files({}), clock: new FakeClock() }), TypeError);
      assert.throws(() => loadIdentityConfig({ env: {}, readFile: null as never, clock: new FakeClock() }), TypeError);
      assert.throws(() => loadIdentityConfig({ env: {}, readFile: files({}), clock: null as never }), TypeError);
    });

    it("never reads process.env (the module source has no process.env reference)", async () => {
      const { readFileSync } = await import("node:fs");
      const src = readFileSync(new URL("../../src/identity/config.ts", import.meta.url), "utf8");
      assert.ok(!/process\.env/.test(src.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "")));
    });
  });
});

describe("identity/config — §11 strict base64 list (active and previous files)", () => {
  installConsoleGuard();
  const SENTINEL = randomBytes(64);
  const S64 = SENTINEL.toString("base64"); // 88 chars, "==" padded

  it("accepts canonical base64 of 32 and 64 random bytes, plain, with \\n and with \\r\\n", () => {
    for (const n of [32, 64]) {
      const b = randomBytes(n);
      for (const suffix of ["", "\n", "\r\n"]) assert.deepStrictEqual(decodeStrictBase64Secret(enc(b.toString("base64") + suffix)), b);
    }
  });

  it("rejects every §11 case", () => {
    const cases: Array<[string, Uint8Array]> = [
      ["empty", enc("")],
      ["only a newline", enc("\n")],
      ["31 bytes", enc(randomBytes(31).toString("base64"))],
      ["missing padding", enc(S64.replace(/=+$/, ""))],
      ["extra padding A===", enc("A===")],
      ["extra padding", enc(S64 + "=")],
      ["base64url chars", enc("-_" + S64.slice(2))],
      ["inner newline", enc(S64.slice(0, 40) + "\n" + S64.slice(40))],
      ["inner space", enc(S64.slice(0, 40) + " " + S64.slice(40))],
      ["leading space", enc(" " + S64)],
      ["leading tab", enc("\t" + S64)],
      ["two trailing newlines", enc(S64 + "\n\n")],
      ["non-alphabet char", enc(S64.slice(0, 40) + "!" + S64.slice(41))],
      ["non-zero padding bits AB==", enc("AB==")],
      ["BOM", Uint8Array.from([0xef, 0xbb, 0xbf, ...enc(S64)])],
      ["malformed UTF-8 C3 28", Uint8Array.from([0xc3, 0x28])],
      ["lone continuation 80", Uint8Array.from([0x80])],
      ["truncated multi-byte", Uint8Array.from([...enc(S64), 0xe2, 0x82])],
    ];
    for (const [label, b] of cases) assert.strictEqual(decodeStrictBase64Secret(b), null, label);
  });

  it("the previous file follows the same rule; no message carries the sentinel secret or its length", () => {
    const env = { ...BASE_ENV, GUEST_TOKEN_KID_PREVIOUS: "g-old", GUEST_TOKEN_SECRET_PREVIOUS_FILE: "/run/secrets/p" };
    for (const bad of [enc(S64 + "\n\n"), enc(randomBytes(31).toString("base64")), Uint8Array.from([0xc3, 0x28])]) {
      assert.throws(() => load(env, { ...BASE_FILES, "/run/secrets/p": bad }), (e: unknown) => {
        assert.ok(e instanceof IdentityConfigError);
        assert.strictEqual(e.setting, "GUEST_TOKEN_SECRET_PREVIOUS_FILE");
        for (const leak of [S64, S64.slice(0, 6), "64", "31", "88"]) assert.ok(!e.message.includes(leak), e.message);
        return true;
      });
    }
    assert.ok(load(env, { ...BASE_FILES, "/run/secrets/p": enc(S64 + "\r\n") }).guestKeys.previous);
  });
});

describe("identity/config — security review follow-ups", () => {
  installConsoleGuard();

  it("I2: an empty GUEST_TOKEN_SECRET (or _PREVIOUS) variable still refuses startup", () => {
    configError(() => load({ ...BASE_ENV, GUEST_TOKEN_SECRET: "" }), "GUEST_TOKEN_SECRET");
    configError(() => load({ ...BASE_ENV, GUEST_TOKEN_SECRET_PREVIOUS: "" }), "GUEST_TOKEN_SECRET_PREVIOUS");
  });

  it("L3: the loaded configuration never shows key bytes when inspected or serialised", async () => {
    const { inspect } = await import("node:util");
    const c = load({ ...BASE_ENV, GUEST_TOKEN_KID_PREVIOUS: "g-2025b", GUEST_TOKEN_SECRET_PREVIOUS_FILE: "/run/secrets/p" });
    for (const out of [inspect(c, { depth: 10 }), JSON.stringify(c)]) {
      assert.ok(!out.includes(KEY.toString("hex").slice(0, 8)) && !out.includes(PREV.toString("hex").slice(0, 8)) && !/<Buffer/.test(out), out);
    }
    assert.deepStrictEqual(c.guestKeys.active.secret, KEY);
  });
});
