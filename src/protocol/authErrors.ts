/**
 * Authentication and matchmaking error contract (M2.2 Decision Contract rev. 5, §6).
 *
 * Three representations of one error:
 * 1. the symbolic name: canonical, and always the exact public message;
 * 2. the HTTP API status, for `/api/v1/*` responses with the body `{"error": NAME}`;
 * 3. the Colyseus matchmaking code: option B, 7101–7113 (DC-IR14, approved).
 *
 * The HTTP status of a matchmaking error is a separate value (§6.3). Mapping it means overriding
 * `matchMaker.controller.getHttpStatus`, which is M2.3 boot wiring (DC-WIRE, DC-HTTPSTATUS).
 * This module only provides the pure mapping. It imports nothing from Colyseus.
 *
 * A new file next to the M2.1 protocol files; no M2.1 file is changed (DC-M21).
 */

export const AUTH_ERROR_NAMES = Object.freeze([
  "AUTH_REQUIRED",
  "AUTH_INVALID",
  "AUTH_EXPIRED",
  "JOIN_TOKEN_CONSUMED",
  "UPDATE_REQUIRED",
  "ALREADY_IN_MATCH",
  "SERVER_DRAINING",
  "RATE_LIMITED",
  "TEMPORARILY_UNAVAILABLE",
  "INVALID_REQUEST",
  "INVALID_OPTIONS",
  "INVITE_INVALID",
  "ROOM_NOT_JOINABLE",
  "INTERNAL_ERROR",
] as const);

export type AuthErrorName = (typeof AUTH_ERROR_NAMES)[number];

/** HTTP API status of each name that can occur on `/api/v1/*` (§6.2 "HTTP API status"). */
export const AUTH_HTTP_STATUS: Readonly<Partial<Record<AuthErrorName, number>>> = Object.freeze({
  AUTH_REQUIRED: 401,
  AUTH_INVALID: 401,
  AUTH_EXPIRED: 401,
  RATE_LIMITED: 429,
  TEMPORARILY_UNAVAILABLE: 503,
  INVALID_REQUEST: 400,
  INVITE_INVALID: 404,
  INTERNAL_ERROR: 500,
});

/** HTTP status for an oversized request body. It keeps the name `INVALID_REQUEST` (§6.2). */
export const PAYLOAD_TOO_LARGE_STATUS = 413;

/** Colyseus matchmaking codes, option B (§6.2; DC-IR14). `INVALID_REQUEST` is HTTP-only. */
export const AUTH_COLYSEUS_CODE: Readonly<Partial<Record<AuthErrorName, number>>> = Object.freeze({
  AUTH_REQUIRED: 7101,
  AUTH_INVALID: 7102,
  AUTH_EXPIRED: 7103,
  JOIN_TOKEN_CONSUMED: 7104,
  UPDATE_REQUIRED: 7105,
  ALREADY_IN_MATCH: 7106,
  SERVER_DRAINING: 7107,
  RATE_LIMITED: 7108,
  INVALID_OPTIONS: 7109,
  INVITE_INVALID: 7110,
  ROOM_NOT_JOINABLE: 7111,
  INTERNAL_ERROR: 7112,
  TEMPORARILY_UNAVAILABLE: 7113,
});

/**
 * Matchmaking HTTP status per Colyseus code, option B (§6.2 "Matchmaking HTTP status").
 * `ROOM_NOT_JOINABLE` (7111) has none: it is a WebSocket error frame, not an HTTP response.
 */
const MATCHMAKING_HTTP_STATUS: ReadonlyMap<number, number> = new Map([
  [7101, 401], [7102, 401], [7103, 401], [7104, 401],
  [7105, 426], [7106, 409], [7107, 503], [7108, 429],
  [7109, 400], [7110, 404], [7112, 500], [7113, 503],
]);

/**
 * The HTTP status for a matchmaking error code of this contract, or `undefined` for any other
 * code. M2.3 wraps `matchMaker.controller.getHttpStatus` with this, falling back to the
 * original for Colyseus's own codes. `standardHttpStatus` stays unset (R5-4).
 */
export function matchmakingHttpStatus(code: number): number | undefined {
  return MATCHMAKING_HTTP_STATUS.get(code);
}

export function isAuthErrorName(value: unknown): value is AuthErrorName {
  return typeof value === "string" && (AUTH_ERROR_NAMES as readonly string[]).includes(value);
}
