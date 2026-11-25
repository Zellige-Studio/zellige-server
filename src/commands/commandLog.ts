/**
 * Per-seat command sequence gate and result cache (M2-A §8.1, §8.4 "command_result codes").
 *
 * Pure: no I/O, timers, async or logging. One instance belongs to one seat and lives as long
 * as the seat. The caller (the room handler) is synchronous, so a `gate` and the `commit` of
 * its accepted seq never interleave with another message.
 *
 * Pre-gate rejections (no seat, the in-room `RATE_LIMITED`) never reach this class: the caller
 * answers them without calling `gate`, so nothing is consumed.
 *
 * Fail-safe (§8.1: every accepted seq has exactly one cached result; an unexpected failure
 * becomes `INTERNAL_ERROR`): an accepted seq is never left without a result.
 * - If `commit` receives an invalid result (or the result cannot be cloned), the seq's result
 *   becomes a cached `INTERNAL_ERROR` and the error is rethrown to surface the caller's bug.
 * - If the caller never commits (it threw between accept and commit), the next `gate` call
 *   caches `INTERNAL_ERROR` for that seq before handling its own seq. The abandoned `commit`
 *   can no longer store anything.
 */
import { isCachedCommandCode } from "../protocol/codes.js";
import type { CommandResult } from "../protocol/dto.js";

export interface CommandLogOptions {
  /** Hard cap on accepted seqs (`MAX_COMMANDS_PER_SEAT`). Required: a safe integer >= 1. */
  readonly maxCommands: number;
}

export type GateOutcome =
  | { readonly kind: "accept"; commit(result: CommandResult): CommandResult }
  | { readonly kind: "replay"; readonly result: CommandResult }
  | { readonly kind: "conflict"; readonly result: CommandResult }
  | { readonly kind: "gap"; readonly result: CommandResult }
  | { readonly kind: "limit"; readonly result: CommandResult };

interface LogEntry {
  readonly fingerprint: string;
  readonly result: CommandResult;
}

interface Pending {
  readonly seq: number;
  readonly fingerprint: string;
}

/** Recursively freezes a plain-data value (objects and arrays) and returns it. */
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze((value as Record<string, unknown>)[key]);
  }
  return value;
}

export class CommandLog {
  private readonly cap: number;
  private last = 0;
  private readonly entries = new Map<number, LogEntry>();
  private pending: Pending | null = null;

  constructor(options: CommandLogOptions) {
    if (options === null || options === undefined || typeof options !== "object") {
      throw new TypeError("CommandLog options are required ({ maxCommands }).");
    }
    const { maxCommands } = options;
    if (!Number.isSafeInteger(maxCommands) || maxCommands < 1) {
      throw new RangeError(`maxCommands must be a safe integer >= 1, got ${String(maxCommands)}.`);
    }
    this.cap = maxCommands;
  }

  /** The highest accepted seq; 0 before the first command. Accepted seqs are exactly 1..lastSeq. */
  get lastSeq(): number {
    return this.last;
  }

  get maxCommands(): number {
    return this.cap;
  }

  /**
   * Runs the §8.1 sequence gate for one sequenced command.
   *
   * - `replay`: a retry with the same fingerprint; `result` is the identical frozen object stored
   *   by `commit` (rejections included). Send it unchanged; do not re-execute.
   * - `conflict` / `limit` / `gap`: a fresh frozen rejection; nothing stored, nothing consumed.
   * - `accept`: the seq is consumed now. Evaluate the command once, then call `commit` exactly
   *   once, synchronously, before any further `gate`, and send the object `commit` returns.
   *
   * Throws TypeError/RangeError for an invalid `seq` or `fingerprint` (nothing changes then).
   * If the previous accepted seq was never committed, its result first becomes a cached
   * `INTERNAL_ERROR` (fail-safe; see the class comment).
   */
  gate(seq: number, fingerprint: string): GateOutcome {
    if (!Number.isSafeInteger(seq) || seq < 1) {
      throw new RangeError(`seq must be a safe integer >= 1, got ${String(seq)}.`);
    }
    if (typeof fingerprint !== "string" || fingerprint.length === 0) {
      throw new TypeError("fingerprint must be a non-empty string.");
    }
    if (this.pending !== null) this.storeInternalError(this.pending);

    if (seq <= this.last) {
      const entry = this.entries.get(seq);
      if (entry === undefined) {
        // Unreachable: accepted seqs are exactly 1..lastSeq and each is committed before the next gate.
        throw new Error(`Internal invariant broken: no stored result for accepted seq ${seq}.`);
      }
      if (entry.fingerprint === fingerprint) {
        return Object.freeze({ kind: "replay" as const, result: entry.result });
      }
      return Object.freeze({
        kind: "conflict" as const,
        result: Object.freeze({ seq, ok: false, code: "SEQ_CONFLICT" as const }),
      });
    }

    if (this.last >= this.cap) {
      return Object.freeze({
        kind: "limit" as const,
        result: Object.freeze({ seq, ok: false, code: "COMMAND_LIMIT" as const }),
      });
    }

    if (seq > this.last + 1) {
      return Object.freeze({
        kind: "gap" as const,
        result: Object.freeze({ seq, ok: false, code: "SEQ_GAP" as const, expectedSeq: this.last + 1 }),
      });
    }

    // seq === lastSeq + 1: accept and consume now.
    this.last = seq;
    const pending: Pending = Object.freeze({ seq, fingerprint });
    this.pending = pending;
    let committed = false;

    const commit = (result: CommandResult): CommandResult => {
      if (committed) throw new Error(`commit() called twice for seq ${seq}.`);
      if (this.pending !== pending) {
        // The accept was abandoned: a later gate() already cached INTERNAL_ERROR for this seq.
        throw new Error(`commit() for seq ${seq} is stale: its result was already recorded.`);
      }
      committed = true;
      let stored: CommandResult;
      try {
        validateResult(seq, result);
        stored = deepFreeze(structuredClone(result));
      } catch (error) {
        // Fail-safe: the accepted seq still gets exactly one cached result.
        this.storeInternalError(pending);
        throw error;
      }
      this.entries.set(seq, Object.freeze({ fingerprint, result: stored }));
      this.pending = null;
      return stored;
    };

    return Object.freeze({ kind: "accept" as const, commit });
  }

  /** Caches the frozen `INTERNAL_ERROR` result for an accepted seq and clears the pending state. */
  private storeInternalError(pending: Pending): void {
    const result: CommandResult = Object.freeze({ seq: pending.seq, ok: false, code: "INTERNAL_ERROR" as const });
    this.entries.set(pending.seq, Object.freeze({ fingerprint: pending.fingerprint, result }));
    this.pending = null;
  }
}

/** The only keys a cached result may carry (§8.5; `expectedSeq` belongs to the uncached SEQ_GAP). */
const CACHED_RESULT_KEYS: ReadonlySet<string> = new Set(["seq", "ok", "code", "sealed", "roster"]);

function isObject(value: unknown): boolean {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Throws when `result` cannot be the cached result of accepted `seq` (§8.4, §8.5, R-D1.11):
 * - only the keys `seq`, `ok`, `code`, `sealed`, `roster`;
 * - `ok: true` carries no `code` and no `roster`; `sealed` (a successful announce) is optional;
 * - `ok: false` carries a cached code and no `sealed`; `roster` is present exactly when the
 *   code is `ROSTER_CHANGED`.
 */
function validateResult(seq: number, result: CommandResult): void {
  if (result === null || result === undefined || typeof result !== "object") {
    throw new TypeError("commit() requires a CommandResult object.");
  }
  if (result.seq !== seq) {
    throw new Error(`commit() result.seq ${String(result.seq)} does not match the accepted seq ${seq}.`);
  }
  if (typeof result.ok !== "boolean") {
    throw new TypeError("commit() result.ok must be a boolean.");
  }
  for (const key of Reflect.ownKeys(result)) {
    if (typeof key !== "string" || !CACHED_RESULT_KEYS.has(key)) {
      throw new TypeError("commit() a cached result may only carry seq, ok, code, sealed and roster.");
    }
  }
  const has = (key: string): boolean => Object.prototype.hasOwnProperty.call(result, key);
  if (has("sealed") && !isObject(result.sealed)) throw new TypeError("commit() sealed must be an object.");
  if (has("roster") && !isObject(result.roster)) throw new TypeError("commit() roster must be an object.");
  if (result.ok) {
    if (has("code")) throw new TypeError("commit() a successful result must not carry a code.");
    if (has("roster")) throw new TypeError("commit() a successful result must not carry a roster.");
    return;
  }
  if (!isCachedCommandCode(result.code)) {
    throw new TypeError(
      `commit() a rejected result needs a cached command code, got ${String(result.code)}.`);
  }
  if (has("sealed")) throw new TypeError("commit() a rejected result must not carry sealed.");
  if ((result.code === "ROSTER_CHANGED") !== has("roster")) {
    throw new TypeError("commit() roster is required with ROSTER_CHANGED and allowed only with it.");
  }
}
