/**
 * Guest tokens (M2.2 Decision Contract rev. 5, §2.2, §3; DC-TR3, DC-D5, DC-DENY, R5-1, R5-2).
 *
 * - `issue()` creates a new guest identity: `guestId = crypto.randomUUID()`.
 * - `verify()` accepts a fully valid token: refresh grace does not apply (`/session`, §4.1).
 * - `refresh()` accepts a token expired by up to the refresh grace. It keeps the `guestId`, gives
 *   a fresh `jti`, and signs with the active key. The old token is not revoked.
 * - Revocation is key rotation and `TOKENS_NOT_BEFORE` only. There is no deny list (DC-DENY).
 *
 * Failures are `IdentityError("AUTH_INVALID" | "AUTH_EXPIRED")`, with no other detail.
 */
import { randomUUID as cryptoRandomUUID } from "node:crypto";
import { TokenRejected, readTokenKid, signToken, verifyTokenSignature } from "./jwt.js";
import type { GuestKeyRing } from "./keys.js";
import {
  type Clock,
  type GuestTokenIssue,
  IdentityError,
  UUID_V4,
  type VerifiedGuestToken,
  hasExactKeys,
  toNumericDate,
} from "./types.js";

export const GUEST_TOKEN_ISSUER = "zellige";
export const GUEST_TOKEN_AUDIENCE = "zellige-online";

/** Approved values (DC-D5): 30 days, a 7-day refresh grace, a 30 s tolerance. */
export const GUEST_TOKEN_DEFAULTS = Object.freeze({
  lifetimeSeconds: 2_592_000,
  refreshGraceSeconds: 604_800,
  clockToleranceSeconds: 30,
});

const GUEST_CLAIMS = Object.freeze(["sub", "jti", "iat", "exp", "iss", "aud"]);

export interface GuestTokenServiceOptions {
  readonly keys: GuestKeyRing;
  readonly clock: Clock;
  readonly lifetimeSeconds?: number;
  readonly refreshGraceSeconds?: number;
  readonly clockToleranceSeconds?: number;
  /** The revocation cut-off in epoch seconds (`iat` below it is rejected). Must be ≤ now (AMB-13). */
  readonly tokensNotBefore?: number | null;
  readonly randomUUID?: () => string;
}

function positiveSafeInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`${label} must be a positive safe integer.`);
  return value;
}

function nonNegativeSafeInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`${label} must be a non-negative safe integer.`);
  return value;
}

export class GuestTokenService {
  private readonly keys: GuestKeyRing;
  private readonly clock: Clock;
  private readonly lifetime: number;
  private readonly grace: number;
  private readonly tolerance: number;
  private readonly notBefore: number | null;
  private readonly uuid: () => string;

  constructor(options: GuestTokenServiceOptions) {
    if (options === null || typeof options !== "object") throw new TypeError("GuestTokenService options are required.");
    if (options.keys === null || typeof options.keys !== "object" || typeof options.keys.find !== "function") {
      throw new TypeError("GuestTokenService: a guest key ring is required.");
    }
    if (options.clock === null || typeof options.clock !== "object" || typeof options.clock.now !== "function") {
      throw new TypeError("GuestTokenService: a clock is required.");
    }
    this.keys = options.keys;
    this.clock = options.clock;
    this.lifetime = positiveSafeInteger(options.lifetimeSeconds ?? GUEST_TOKEN_DEFAULTS.lifetimeSeconds, "lifetimeSeconds");
    this.grace = nonNegativeSafeInteger(options.refreshGraceSeconds ?? GUEST_TOKEN_DEFAULTS.refreshGraceSeconds, "refreshGraceSeconds");
    this.tolerance = nonNegativeSafeInteger(options.clockToleranceSeconds ?? GUEST_TOKEN_DEFAULTS.clockToleranceSeconds, "clockToleranceSeconds");
    const nb = options.tokensNotBefore;
    if (nb === undefined || nb === null) {
      this.notBefore = null;
    } else {
      nonNegativeSafeInteger(nb, "tokensNotBefore");
      if (nb > toNumericDate(this.clock.now())) throw new RangeError("tokensNotBefore must not be later than the current time.");
      this.notBefore = nb;
    }
    this.uuid = options.randomUUID ?? cryptoRandomUUID;
  }

  /** Issues a token for a **new** guest identity (§3.1). */
  issue(): GuestTokenIssue {
    return this.sign(this.newUuid());
  }

  /** Verifies a fully valid guest token: refresh grace does **not** apply (§4.1). */
  verify(token: string): VerifiedGuestToken {
    return this.check(token, 0);
  }

  /**
   * The refresh acceptance check (§3.2), without signing. The router runs it **before** the rate
   * limit, and calls `refresh()` only once the request is admitted, so a rate-limited request costs
   * no signature.
   */
  checkRefreshable(token: string): VerifiedGuestToken {
    return this.check(token, this.grace);
  }

  /** Refreshes a token valid apart from expiry within the grace window (§3.2). The same `guestId`. */
  refresh(token: string): GuestTokenIssue {
    const verified = this.check(token, this.grace);
    return this.sign(verified.guestId);
  }

  private newUuid(): string {
    const id = this.uuid();
    if (typeof id !== "string" || !UUID_V4.test(id)) throw new Error("randomUUID produced an invalid UUIDv4.");
    return id;
  }

  private sign(guestId: string): GuestTokenIssue {
    const iat = toNumericDate(this.clock.now());
    const exp = iat + this.lifetime;
    const token = signToken(
      { sub: guestId, jti: this.newUuid(), iat, exp, iss: GUEST_TOKEN_ISSUER, aud: GUEST_TOKEN_AUDIENCE },
      this.keys.active,
    );
    return Object.freeze({ guestId, token, expiresAt: exp });
  }

  private check(token: string, graceSeconds: number): VerifiedGuestToken {
    let payload: Record<string, unknown>;
    try {
      const kid = readTokenKid(token);
      const key = this.keys.find(kid);
      if (key === null) throw new TokenRejected();
      payload = verifyTokenSignature(token, key, GUEST_TOKEN_ISSUER, GUEST_TOKEN_AUDIENCE);
    } catch {
      throw new IdentityError("AUTH_INVALID");
    }
    if (!hasExactKeys(payload, GUEST_CLAIMS)) throw new IdentityError("AUTH_INVALID");
    const { sub, jti, iat, exp } = payload;
    if (typeof sub !== "string" || !UUID_V4.test(sub)) throw new IdentityError("AUTH_INVALID");
    if (typeof jti !== "string" || !UUID_V4.test(jti)) throw new IdentityError("AUTH_INVALID");
    if (typeof iat !== "number" || !Number.isSafeInteger(iat)) throw new IdentityError("AUTH_INVALID");
    if (typeof exp !== "number" || !Number.isSafeInteger(exp)) throw new IdentityError("AUTH_INVALID");
    const lifetime = exp - iat;
    if (!(lifetime > 0 && lifetime <= this.lifetime)) throw new IdentityError("AUTH_INVALID"); // R5-1
    if (this.notBefore !== null && iat < this.notBefore) throw new IdentityError("AUTH_INVALID");
    const now = toNumericDate(this.clock.now());
    if (now >= exp + graceSeconds + this.tolerance) throw new IdentityError("AUTH_EXPIRED");
    return Object.freeze({ guestId: sub, jti, iat, exp });
  }
}
