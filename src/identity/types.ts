/**
 * Shared identity contracts (M2.2 Decision Contract rev. 5, §10, "Stage 0: lead contracts"):
 * - claim and result types;
 * - the dependency ports;
 * - the fixed error type;
 * - small input helpers.
 *
 * No I/O, no logging, no environment access.
 */
import type { AuthErrorName } from "../protocol/authErrors.js";

/** Clock port. `now()` returns epoch **milliseconds** (R5-2). */
export interface Clock {
  now(): number;
}

export const systemClock: Clock = Object.freeze({ now: (): number => Date.now() });

/** JWT NumericDate from epoch milliseconds: `Math.floor(nowMs / 1000)` (R5-2). */
export function toNumericDate(nowMs: number): number {
  return Math.floor(nowMs / 1000);
}

/**
 * An identity failure carrying only a symbolic name (§6).
 * The message is exactly the name: never input, token or secret data.
 */
export class IdentityError extends Error {
  readonly code: AuthErrorName;
  constructor(code: AuthErrorName) {
    super(code);
    this.name = "IdentityError";
    this.code = code;
  }
}

/** Lowercase UUIDv4, as produced by `crypto.randomUUID()` (§2.2). */
export const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export interface GuestTokenIssue {
  readonly guestId: string;
  readonly token: string;
  /** The token's `exp`, in epoch seconds (§3.1; DC-HTTP). */
  readonly expiresAt: number;
}

export interface VerifiedGuestToken {
  readonly guestId: string;
  readonly jti: string;
  readonly iat: number;
  readonly exp: number;
}

export interface JoinTokenIssue {
  readonly joinToken: string;
  readonly expiresInSeconds: number;
}

export interface VerifiedJoinToken {
  readonly guestId: string;
  readonly jti: string;
  readonly iat: number;
  readonly exp: number;
}

/** The outcome of `consume()` (§4.2). */
export type ConsumeResult = "OK" | "JOIN_TOKEN_CONSUMED" | "TEMPORARILY_UNAVAILABLE";

/** The join-token operations the matchmaking authenticator needs (§5 steps 2–4 and 6). */
export interface JoinTokenVerifier {
  verify(token: string): VerifiedJoinToken;
  consume(jti: string, exp: number, ctx: object): ConsumeResult;
}

/**
 * Ports of the matchmaking authenticator. Every port is **required**, with no permissive
 * default (AMB-6): M2.8 supplies `isDraining`, and M2.3's `GuestRegistry` supplies `isGuestActive`.
 */
export interface MatchmakingAuthDeps {
  readonly joinTokens: JoinTokenVerifier;
  readonly isDraining: () => boolean;
  readonly isGuestActive: (guestId: string) => boolean;
}

/** What `onAuth` returns: exactly these two keys, with no `jti` (DC-AUTHSHAPE). */
export interface MatchmakingAuthResult {
  readonly guestId: string;
  readonly displayName: string;
}

/** A plain object: not null, not an array, with prototype `Object.prototype` or `null`. */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * The value of an own **data** property, never invoking a getter.
 * Returns `{present: false}` when the property is absent, or is an accessor.
 */
export function ownDataValue(obj: object, key: string): { present: boolean; value: unknown } {
  const d = Object.getOwnPropertyDescriptor(obj, key);
  if (d === undefined || !("value" in d)) return { present: false, value: undefined };
  return { present: true, value: d.value };
}

/** True when `obj` has exactly these own string keys, and no symbol keys. */
export function hasExactKeys(obj: object, keys: readonly string[]): boolean {
  const own = Reflect.ownKeys(obj);
  if (own.length !== keys.length) return false;
  return own.every((k) => typeof k === "string" && keys.includes(k));
}
