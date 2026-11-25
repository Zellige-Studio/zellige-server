/**
 * `command_result` codes (M2-A §8.1, §8.4 "command_result codes" table).
 *
 * Shared contract (owned by the M2.1 lead). Only the codes listed in the report exist;
 * conditional codes for unresolved decisions (for example a turn-timeout code, D3) are
 * deliberately absent.
 */

/**
 * Rule or state rejections of an ACCEPTED sequence number. The result is cached under its
 * seq and replayed unchanged on a retry (§8.1 step 4).
 */
export const CACHED_COMMAND_CODES = Object.freeze([
  "NOT_YOUR_TURN",
  "CARD_NOT_IN_HAND",
  "ILLEGAL_CARD",
  "ANNOUNCE_NOT_ALLOWED",
  "MATCH_NOT_ACTIVE",
  "MATCH_ALREADY_STARTED",
  "NOT_WAITING",
  "ROSTER_CHANGED",
  "INTERNAL_ERROR",
] as const);

/**
 * Rejections by the sequence gate or a limiter: the seq is NOT accepted, nothing is cached
 * and the seq is not consumed (§8.1 steps 2, 3b, 3c and the cap).
 */
export const UNCACHED_COMMAND_CODES = Object.freeze([
  "SEQ_GAP",
  "SEQ_CONFLICT",
  "RATE_LIMITED",
  "COMMAND_LIMIT",
] as const);

export type CachedCommandCode = (typeof CACHED_COMMAND_CODES)[number];
export type UncachedCommandCode = (typeof UNCACHED_COMMAND_CODES)[number];
export type CommandResultCode = CachedCommandCode | UncachedCommandCode;

export function isCachedCommandCode(code: unknown): code is CachedCommandCode {
  return typeof code === "string" && (CACHED_COMMAND_CODES as readonly string[]).includes(code);
}

export function isUncachedCommandCode(code: unknown): code is UncachedCommandCode {
  return typeof code === "string" && (UNCACHED_COMMAND_CODES as readonly string[]).includes(code);
}
