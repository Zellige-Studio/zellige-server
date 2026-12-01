/**
 * Matchmaking diagnostics (M2.3 Decision Record rev 7, decision 7e, Option ii; temporary until
 * the M2.8 structured logger).
 *
 * For each matchmaking error mapped to `7112 INTERNAL_ERROR`, exactly one JSON line with only:
 * `event` (fixed), `method` (allow-listed), `originalCode` (safe integer or fixed placeholder)
 * and `errorClass` (allow-listed). Never a message, stack, room id, guest id, token, URL, query
 * string, header, option or any other client input.
 */
import { logger } from "colyseus";
// Runtime import of a constant only. `publicErrors.ts` imports nothing from this module at
// runtime (`import type` only), so there is no runtime import cycle.
import { M23_EXPOSED_METHODS } from "./publicErrors.js";

export type DiagnosticSink = (line: string) => void;

export interface Diagnostics {
  matchmakingErrorSanitised(input: { method: unknown; originalCode: unknown; errorClass: unknown }): void;
}

export const MATCHMAKING_ERROR_EVENT = "matchmaking_error_sanitised";

/** 7e: `method` is one of the exposed method names (M2.3: decision 10, 10-ii), else `"other"`. */
export const DIAGNOSTIC_METHOD_ALLOW_LIST: readonly string[] = Object.freeze([...M23_EXPOSED_METHODS]);
const ERROR_CLASS_ALLOW_LIST: readonly string[] = Object.freeze([
  "Error",
  "ServerError",
  "SeatReservationError",
  "TypeError",
  "RangeError",
  "SyntaxError",
]);

function allowListed(value: unknown, allowList: readonly string[], fallback: string): string {
  return typeof value === "string" && allowList.includes(value) ? value : fallback;
}

const defaultSink: DiagnosticSink = (line) => {
  logger.warn(line);
};

export function createDiagnostics(sink: DiagnosticSink = defaultSink): Diagnostics {
  return {
    matchmakingErrorSanitised(input) {
      const record = {
        event: MATCHMAKING_ERROR_EVENT,
        method: allowListed(input?.method, DIAGNOSTIC_METHOD_ALLOW_LIST, "other"),
        originalCode: Number.isSafeInteger(input?.originalCode) ? (input.originalCode as number) : "none",
        errorClass: allowListed(input?.errorClass, ERROR_CLASS_ALLOW_LIST, "Other"),
      };
      sink(JSON.stringify(record));
    },
  };
}
