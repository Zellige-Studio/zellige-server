/**
 * Test fixtures for the identity modules: a controllable millisecond clock, key and service
 * builders, and a token forger built on raw `node:crypto` HMAC. The forger lets tests build
 * malformed or hostile tokens **without** importing `jsonwebtoken`, which only
 * `src/identity/jwt.ts` may do.
 */
import assert from "assert";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { GuestTokenService, type GuestTokenServiceOptions } from "../../../src/identity/guestTokens.js";
import { JoinTokenService, type JoinTokenServiceOptions } from "../../../src/identity/joinTokens.js";
import { createGuestKeyRing, createJoinSigningKey } from "../../../src/identity/keys.js";
import type { SigningKey } from "../../../src/identity/jwt.js";
import type { Clock } from "../../../src/identity/types.js";

/** A settable clock in epoch milliseconds. */
export class FakeClock implements Clock {
  constructor(public ms: number = 1_800_000_000_000) {}
  now(): number {
    return this.ms;
  }
  /** The current time as JWT seconds. */
  get seconds(): number {
    return Math.floor(this.ms / 1000);
  }
  /** Sets the clock to a whole number of seconds, plus an optional extra in milliseconds. */
  setSeconds(s: number, extraMs = 0): void {
    this.ms = s * 1000 + extraMs;
  }
  advanceSeconds(s: number): void {
    this.ms += s * 1000;
  }
}

export function secret(n = 32): Buffer {
  return randomBytes(n);
}

export function guestRing(opts: { activeKid?: string; previous?: { kid: string; secret: Buffer } | null; activeSecret?: Buffer } = {}) {
  return createGuestKeyRing({ kid: opts.activeKid ?? "g-2026a", secret: opts.activeSecret ?? secret() }, opts.previous ?? null);
}

export function guestService(clock: FakeClock, extra: Partial<GuestTokenServiceOptions> = {}): GuestTokenService {
  return new GuestTokenService({ keys: extra.keys ?? guestRing(), clock, ...extra });
}

export function joinService(clock: FakeClock, extra: Partial<JoinTokenServiceOptions> = {}): JoinTokenService {
  return new JoinTokenService({ key: extra.key ?? createJoinSigningKey(), clock, ...extra });
}

function b64url(input: string | Buffer): string {
  return Buffer.from(input).toString("base64url");
}

/**
 * Forges a compact JWS. `header` and `payload` are serialised verbatim, so tests can build
 * extra keys, wrong types, arrays or strings. The signature is HMAC-SHA256 with `key`, or
 * `sig` when given.
 */
export function forge(header: unknown, payload: unknown, key: Buffer | SigningKey, opts: { sig?: string; rawPayload?: string } = {}): string {
  const secretBytes = Buffer.isBuffer(key) ? key : key.secret;
  const h = b64url(JSON.stringify(header));
  const p = b64url(opts.rawPayload ?? JSON.stringify(payload));
  const sig = opts.sig ?? createHmac("sha256", secretBytes).update(`${h}.${p}`).digest("base64url");
  return `${h}.${p}.${sig}`;
}

/** Standard claims for a guest or join token at `iat`. */
export function claims(kind: "guest" | "join", iat: number, over: Record<string, unknown> = {}): Record<string, unknown> {
  const life = kind === "guest" ? 2_592_000 : 600;
  return {
    sub: randomUUID(),
    jti: randomUUID(),
    iat,
    exp: iat + life,
    iss: "zellige",
    aud: kind === "guest" ? "zellige-online" : "zellige-join",
    ...over,
  };
}

export function header(kid: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return { alg: "HS256", typ: "JWT", kid, ...over };
}

/** Decodes a compact token's header and payload without verifying (tests only). */
export function peek(token: string): { header: Record<string, unknown>; payload: Record<string, unknown> } {
  const [h, p] = token.split(".");
  return { header: JSON.parse(Buffer.from(h, "base64url").toString()), payload: JSON.parse(Buffer.from(p, "base64url").toString()) };
}

/** Asserts `fn` throws an object whose `code` equals `code`. Returns the error. */
export function codeOf(fn: () => unknown): unknown {
  try {
    fn();
  } catch (e) {
    return (e as { code?: unknown }).code;
  }
  return undefined;
}

/**
 * The §11 log guard: registers `beforeEach`/`afterEach` hooks in the calling `describe` that
 * replace every `console.*` method and fail the test if any was called.
 */
export function installConsoleGuard(): void {
  const methods = ["log", "info", "warn", "error", "debug", "trace"] as const;
  let saved: Partial<Record<(typeof methods)[number], (...a: unknown[]) => void>> = {};
  let calls: string[] = [];
  beforeEach(() => {
    calls = [];
    saved = {};
    for (const m of methods) {
      saved[m] = console[m];
      console[m] = (...args: unknown[]) => { calls.push(`${m}: ${args.map(String).join(" ").slice(0, 120)}`); };
    }
  });
  afterEach(() => {
    for (const m of methods) console[m] = saved[m] as never;
    assert.deepStrictEqual(calls, [], "identity code must not log");
  });
}
