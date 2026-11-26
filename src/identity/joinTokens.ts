/**
 * Join tokens and the single-use replay store (M2.2 Decision Contract rev. 5, §2.3, §4; DC-TR4,
 * DC-IR13).
 *
 * - **Issuance:** `/session` calls it with a verified guest. A fresh UUIDv4 `jti` every time, a
 *   lifetime of at most 600 s, signed with the per-process join key.
 * - **Verification:** §5 steps 2–4. `kid` must be this process's boot id; the claims are exact;
 *   expiry is checked last.
 * - **Consumption:** a synchronous check-and-set on one in-process `Map`.
 *   - An already-recorded `jti` is answered first: `OK` for the same request context (a
 *     `joinOrCreate` retry), else `JOIN_TOKEN_CONSUMED`.
 *   - Then the **authoritative capacity guard**: a new `jti` at the cap → `TEMPORARILY_UNAVAILABLE`.
 *   - No `await` and no eviction of a live entry, so the store can never exceed its cap.
 * - **Pruning:** removes entries whose `exp + tolerance` has passed, using the verification clock.
 *
 * Requires a single process (TR1).
 */
import { randomUUID as cryptoRandomUUID } from "node:crypto";
import { readTokenKid, signToken, verifyTokenSignature, type SigningKey } from "./jwt.js";
import {
  type Clock,
  type ConsumeResult,
  IdentityError,
  type JoinTokenIssue,
  type JoinTokenVerifier,
  UUID_V4,
  type VerifiedJoinToken,
  hasExactKeys,
  toNumericDate,
} from "./types.js";

export const JOIN_TOKEN_ISSUER = "zellige";
export const JOIN_TOKEN_AUDIENCE = "zellige-join";
/** The maximum lifetime (§2.3; DC-TR4: 10 minutes). */
export const JOIN_TOKEN_MAX_LIFETIME_SECONDS = 600;

/** Approved values (DC-TR4, DC-IR13, DC-RATE). */
export const JOIN_TOKEN_DEFAULTS = Object.freeze({
  lifetimeSeconds: 600,
  clockToleranceSeconds: 30,
  maxConsumed: 100_000,
  pruneIntervalMs: 60_000,
});

const JOIN_CLAIMS = Object.freeze(["sub", "jti", "iat", "exp", "iss", "aud"]);

export interface JoinTokenServiceOptions {
  readonly key: SigningKey;
  readonly clock: Clock;
  readonly lifetimeSeconds?: number;
  readonly clockToleranceSeconds?: number;
  readonly maxConsumed?: number;
  /** The revocation cut-off in epoch seconds. Must be ≤ now (AMB-13). */
  readonly tokensNotBefore?: number | null;
  readonly randomUUID?: () => string;
}

export class JoinTokenService implements JoinTokenVerifier {
  private readonly key: SigningKey;
  private readonly clock: Clock;
  private readonly lifetime: number;
  private readonly tolerance: number;
  private readonly cap: number;
  private readonly notBefore: number | null;
  private readonly uuid: () => string;
  /** `jti` → `exp` in epoch seconds. Holds no token, guest id or context (§4.2). */
  private readonly consumed = new Map<string, number>();
  /** Which request context consumed a `jti`; freed with the context (§4.2). */
  private readonly consumedByRequest = new WeakMap<object, string>();
  private pruneTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: JoinTokenServiceOptions) {
    if (options === null || typeof options !== "object") throw new TypeError("JoinTokenService options are required.");
    const k = options.key;
    if (k === null || typeof k !== "object" || typeof k.kid !== "string" || !(k.secret instanceof Uint8Array) || k.secret.length < 32) {
      throw new TypeError("JoinTokenService: a join signing key is required.");
    }
    if (options.clock === null || typeof options.clock !== "object" || typeof options.clock.now !== "function") {
      throw new TypeError("JoinTokenService: a clock is required.");
    }
    this.key = k;
    this.clock = options.clock;
    const lifetime = options.lifetimeSeconds ?? JOIN_TOKEN_DEFAULTS.lifetimeSeconds;
    if (!Number.isSafeInteger(lifetime) || lifetime <= 0 || lifetime > JOIN_TOKEN_MAX_LIFETIME_SECONDS) {
      throw new RangeError(`lifetimeSeconds must be an integer in 1..${JOIN_TOKEN_MAX_LIFETIME_SECONDS}.`);
    }
    this.lifetime = lifetime;
    const tolerance = options.clockToleranceSeconds ?? JOIN_TOKEN_DEFAULTS.clockToleranceSeconds;
    if (!Number.isSafeInteger(tolerance) || tolerance < 0) throw new RangeError("clockToleranceSeconds must be a non-negative safe integer.");
    this.tolerance = tolerance;
    const cap = options.maxConsumed ?? JOIN_TOKEN_DEFAULTS.maxConsumed;
    if (!Number.isSafeInteger(cap) || cap < 1) throw new RangeError("maxConsumed must be a positive safe integer.");
    this.cap = cap;
    const nb = options.tokensNotBefore;
    if (nb === undefined || nb === null) {
      this.notBefore = null;
    } else {
      if (!Number.isSafeInteger(nb) || nb < 0) throw new RangeError("tokensNotBefore must be a non-negative safe integer.");
      if (nb > toNumericDate(this.clock.now())) throw new RangeError("tokensNotBefore must not be later than the current time.");
      this.notBefore = nb;
    }
    this.uuid = options.randomUUID ?? cryptoRandomUUID;
  }

  /** The number of consumed entries currently stored. */
  get size(): number {
    return this.consumed.size;
  }

  get maxConsumed(): number {
    return this.cap;
  }

  /** The early capacity check used by `/session` (§4.1). It is **not** the capacity guard. */
  isFull(): boolean {
    return this.consumed.size >= this.cap;
  }

  /**
   * Issues a join token for a verified guest (§4.1). The early capacity check comes first:
   * when the store is full → `TEMPORARILY_UNAVAILABLE` (503).
   */
  issue(guestId: string): JoinTokenIssue {
    if (typeof guestId !== "string" || !UUID_V4.test(guestId)) throw new TypeError("issue() requires a guest id (UUIDv4).");
    if (this.isFull()) throw new IdentityError("TEMPORARILY_UNAVAILABLE");
    const jti = this.uuid();
    if (typeof jti !== "string" || !UUID_V4.test(jti)) throw new Error("randomUUID produced an invalid UUIDv4.");
    const iat = toNumericDate(this.clock.now());
    const exp = iat + this.lifetime;
    const joinToken = signToken({ sub: guestId, jti, iat, exp, iss: JOIN_TOKEN_ISSUER, aud: JOIN_TOKEN_AUDIENCE }, this.key);
    return Object.freeze({ joinToken, expiresInSeconds: this.lifetime });
  }

  /**
   * Steps 2–4 of §5: well-formed, valid, not expired. Throws `IdentityError("AUTH_INVALID" | "AUTH_EXPIRED")`.
   * Synchronous.
   */
  verify(token: string): VerifiedJoinToken {
    let payload: Record<string, unknown>;
    try {
      const kid = readTokenKid(token); // step 2
      if (kid !== this.key.kid) throw new IdentityError("AUTH_INVALID"); // step 3: this process's boot id
      payload = verifyTokenSignature(token, this.key, JOIN_TOKEN_ISSUER, JOIN_TOKEN_AUDIENCE);
    } catch {
      throw new IdentityError("AUTH_INVALID");
    }
    if (!hasExactKeys(payload, JOIN_CLAIMS)) throw new IdentityError("AUTH_INVALID");
    const { sub, jti, iat, exp } = payload;
    if (typeof sub !== "string" || !UUID_V4.test(sub)) throw new IdentityError("AUTH_INVALID");
    if (typeof jti !== "string" || !UUID_V4.test(jti)) throw new IdentityError("AUTH_INVALID");
    if (typeof iat !== "number" || !Number.isSafeInteger(iat)) throw new IdentityError("AUTH_INVALID");
    if (typeof exp !== "number" || !Number.isSafeInteger(exp)) throw new IdentityError("AUTH_INVALID");
    if (exp - iat > JOIN_TOKEN_MAX_LIFETIME_SECONDS) throw new IdentityError("AUTH_INVALID");
    if (this.notBefore !== null && iat < this.notBefore) throw new IdentityError("AUTH_INVALID");
    const now = toNumericDate(this.clock.now()); // step 4
    if (now >= exp + this.tolerance) throw new IdentityError("AUTH_EXPIRED");
    return Object.freeze({ guestId: sub, jti, iat, exp });
  }

  /**
   * §4.2, step 6 of §5. A **synchronous** check-and-set: no `await` between the size check and
   * the insertion, so `size` never exceeds the cap under any concurrency (one process).
   */
  consume(jti: string, exp: number, ctx: object): ConsumeResult {
    if (typeof jti !== "string" || !UUID_V4.test(jti)) throw new TypeError("consume() requires a jti (UUIDv4).");
    if (!Number.isSafeInteger(exp)) throw new TypeError("consume() requires an integer exp.");
    if (ctx === null || (typeof ctx !== "object" && typeof ctx !== "function")) throw new TypeError("consume() requires a request context object.");
    if (this.consumed.has(jti)) {
      return this.consumedByRequest.get(ctx) === jti ? "OK" : "JOIN_TOKEN_CONSUMED";
    }
    if (this.consumed.size >= this.cap) return "TEMPORARILY_UNAVAILABLE"; // authoritative guard
    this.consumed.set(jti, exp);
    this.consumedByRequest.set(ctx, jti);
    return "OK";
  }

  /** Removes entries with `exp + tolerance < now` (seconds, the verification clock). Returns the count. */
  prune(): number {
    const now = toNumericDate(this.clock.now());
    let removed = 0;
    for (const [jti, exp] of this.consumed) {
      if (exp + this.tolerance < now) {
        this.consumed.delete(jti);
        removed++;
      }
    }
    return removed;
  }

  /** Starts the 60 s pruning timer (`unref`'d). Idempotent. */
  startPruning(intervalMs: number = JOIN_TOKEN_DEFAULTS.pruneIntervalMs): void {
    if (this.pruneTimer !== null) return;
    if (!Number.isSafeInteger(intervalMs) || intervalMs <= 0) throw new RangeError("intervalMs must be a positive integer.");
    this.pruneTimer = setInterval(() => this.prune(), intervalMs);
    this.pruneTimer.unref?.();
  }

  stopPruning(): void {
    if (this.pruneTimer !== null) {
      clearInterval(this.pruneTimer);
      this.pruneTimer = null;
    }
  }
}
