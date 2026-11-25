/**
 * CommandLog: the §8.1 sequence gate and result cache (M2-A §8.1, §8.4, §14 "CommandLog").
 */
import assert from "assert";
import { CommandLog, type CommandLogOptions, type GateOutcome } from "../../src/commands/commandLog.js";
import type { CommandResult } from "../../src/protocol/dto.js";

const FP_A = "play_card|{\"cardId\":17}";
const FP_B = "play_card|{\"cardId\":3}";

function isDeepFrozen(value: unknown): boolean {
  if (value === null || typeof value !== "object") return true;
  if (!Object.isFrozen(value)) return false;
  return Object.values(value).every(isDeepFrozen);
}

function expectAccept(outcome: GateOutcome): Extract<GateOutcome, { kind: "accept" }> {
  assert.strictEqual(outcome.kind, "accept");
  return outcome as Extract<GateOutcome, { kind: "accept" }>;
}

/** Asserts a replay and returns its stored result. */
function replayed(outcome: GateOutcome): CommandResult {
  assert.strictEqual(outcome.kind, "replay");
  return (outcome as Extract<GateOutcome, { kind: "replay" }>).result;
}

/** Accepts `seq` and commits `{seq, ok:true}`; returns the stored object. */
function acceptOk(log: CommandLog, seq: number, fingerprint = `cmd|${seq}`): CommandResult {
  return expectAccept(log.gate(seq, fingerprint)).commit({ seq, ok: true });
}

function newLog(maxCommands = 100): CommandLog {
  return new CommandLog({ maxCommands });
}

describe("commands/CommandLog", () => {
  describe("constructor", () => {
    it("requires maxCommands (no default)", () => {
      assert.throws(() => new CommandLog(undefined as unknown as CommandLogOptions), TypeError);
      assert.throws(() => new CommandLog(null as unknown as CommandLogOptions), TypeError);
      assert.throws(() => new CommandLog({} as CommandLogOptions), RangeError);
    });

    it("rejects maxCommands that is not a safe integer >= 1", () => {
      for (const bad of [0, -1, 1.5, NaN, Infinity, -Infinity, 2 ** 53, "5" as unknown as number]) {
        assert.throws(() => new CommandLog({ maxCommands: bad }), RangeError, `maxCommands=${String(bad)}`);
      }
    });

    it("starts at lastSeq 0 and exposes maxCommands", () => {
      const log = new CommandLog({ maxCommands: 1 });
      assert.strictEqual(log.lastSeq, 0);
      assert.strictEqual(log.maxCommands, 1);
    });
  });

  describe("acceptance", () => {
    it("accepts contiguous seqs 1, 2, 3 and advances lastSeq", () => {
      const log = newLog();
      for (let seq = 1; seq <= 5; seq++) {
        const stored = acceptOk(log, seq);
        assert.deepStrictEqual(stored, { seq, ok: true });
        assert.strictEqual(log.lastSeq, seq);
      }
    });

    it("consumes the seq at accept time, before commit", () => {
      const log = newLog();
      const accept = expectAccept(log.gate(1, FP_A));
      assert.strictEqual(log.lastSeq, 1);
      accept.commit({ seq: 1, ok: true });
      assert.strictEqual(log.lastSeq, 1);
    });

    it("commit returns a deep-frozen clone and never freezes or aliases the caller's object", () => {
      const log = newLog();
      const mine = { seq: 1, ok: true } as { seq: number; ok: boolean };
      const stored = expectAccept(log.gate(1, FP_A)).commit(mine);

      assert.notStrictEqual(stored, mine);
      assert.ok(isDeepFrozen(stored));
      assert.ok(!Object.isFrozen(mine));

      mine.ok = false;
      mine.seq = 99;
      const replay = log.gate(1, FP_A);
      assert.strictEqual(replay.kind, "replay");
      assert.strictEqual(replay.result, stored);
      assert.deepStrictEqual(replay.result, { seq: 1, ok: true });
    });

    it("freezes and clones nested roster and sealed objects", () => {
      const log = newLog();
      const roster = { rosterVersion: 3, seats: [{ seat: 0, displayName: "A", ready: true }] };
      const rejected = { seq: 1, ok: false, code: "ROSTER_CHANGED", roster } as unknown as CommandResult;
      const storedRoster = expectAccept(log.gate(1, "set_ready|{\"ready\":true,\"rosterVersion\":2}"))
        .commit(rejected);

      const sealed = { rank: 5, kind: "ronda" };
      const announced = { seq: 2, ok: true, sealed } as unknown as CommandResult;
      const storedSealed = expectAccept(log.gate(2, "announce|{\"rank\":5}")).commit(announced);

      for (const stored of [storedRoster, storedSealed]) assert.ok(isDeepFrozen(stored));
      assert.notStrictEqual(storedRoster.roster, roster);
      assert.notStrictEqual((storedRoster.roster as unknown as typeof roster).seats, roster.seats);
      assert.notStrictEqual(storedSealed.sealed, sealed);
      assert.ok(!Object.isFrozen(roster) && !Object.isFrozen(roster.seats) && !Object.isFrozen(roster.seats[0]));
      assert.ok(!Object.isFrozen(sealed));

      roster.rosterVersion = 42;
      roster.seats[0].ready = false;
      roster.seats.push({ seat: 1, displayName: "B", ready: false });
      sealed.kind = "tringla";
      assert.deepStrictEqual(storedRoster.roster, {
        rosterVersion: 3, seats: [{ seat: 0, displayName: "A", ready: true }],
      });
      assert.deepStrictEqual(storedSealed.sealed, { rank: 5, kind: "ronda" });
    });
  });

  describe("replay (seq <= lastSeq, same fingerprint)", () => {
    it("returns the identical object for an ok result, even after later commands", () => {
      const log = newLog();
      const first = acceptOk(log, 1, FP_A);
      acceptOk(log, 2);
      acceptOk(log, 3);
      for (let i = 0; i < 3; i++) {
        const outcome = log.gate(1, FP_A);
        assert.strictEqual(outcome.kind, "replay");
        assert.strictEqual(outcome.result, first);
      }
      assert.strictEqual(log.lastSeq, 3);
    });

    it("returns the identical object for a cached rejection, even after later commands", () => {
      const log = newLog();
      const rejected = expectAccept(log.gate(1, FP_A)).commit({ seq: 1, ok: false, code: "NOT_YOUR_TURN" });
      acceptOk(log, 2, FP_A); // now "it is that player's turn": the retry of seq 1 must not change
      acceptOk(log, 3);
      const outcome = log.gate(1, FP_A);
      assert.strictEqual(outcome.kind, "replay");
      assert.strictEqual(outcome.result, rejected);
      assert.deepStrictEqual(outcome.result, { seq: 1, ok: false, code: "NOT_YOUR_TURN" });
    });

    it("replays serialise byte for byte like the original", () => {
      const log = newLog();
      const original = expectAccept(log.gate(1, "announce|{\"rank\":7}"))
        .commit({ seq: 1, ok: true, sealed: { rank: 7, kind: "tringla" } });
      const wire = JSON.stringify(original);
      acceptOk(log, 2);
      const outcome = log.gate(1, "announce|{\"rank\":7}");
      assert.strictEqual(outcome.kind, "replay");
      assert.strictEqual(JSON.stringify(outcome.result), wire);
    });

    it("can replay every cached code", () => {
      const log = newLog();
      const codes = ["NOT_YOUR_TURN", "CARD_NOT_IN_HAND", "ILLEGAL_CARD", "ANNOUNCE_NOT_ALLOWED",
        "MATCH_NOT_ACTIVE", "MATCH_ALREADY_STARTED", "NOT_WAITING", "ROSTER_CHANGED", "INTERNAL_ERROR"] as const;
      const roster: { rosterVersion: number; seats: never[] } = { rosterVersion: 2, seats: [] };
      const stored = codes.map((code, i) =>
        expectAccept(log.gate(i + 1, `fp|${code}`)).commit(
          code === "ROSTER_CHANGED" ? { seq: i + 1, ok: false, code, roster } : { seq: i + 1, ok: false, code }));
      codes.forEach((code, i) => {
        const outcome = log.gate(i + 1, `fp|${code}`);
        assert.strictEqual(outcome.kind, "replay");
        assert.strictEqual(outcome.result, stored[i]);
      });
    });
  });

  describe("conflict (seq <= lastSeq, different fingerprint)", () => {
    it("answers SEQ_CONFLICT without storing it; the original stays authoritative", () => {
      const log = newLog();
      const original = acceptOk(log, 1, FP_A);
      acceptOk(log, 2);

      const outcome = log.gate(1, FP_B);
      assert.strictEqual(outcome.kind, "conflict");
      assert.deepStrictEqual(outcome.result, { seq: 1, ok: false, code: "SEQ_CONFLICT" });
      assert.ok(isDeepFrozen(outcome.result));
      assert.strictEqual(log.lastSeq, 2);

      const again = log.gate(1, FP_B);
      assert.strictEqual(again.kind, "conflict");
      assert.notStrictEqual(again.result, outcome.result, "a conflict is not cached");

      const replay = log.gate(1, FP_A);
      assert.strictEqual(replay.kind, "replay");
      assert.strictEqual(replay.result, original);

      expectAccept(log.gate(3, FP_B)).commit({ seq: 3, ok: true });
      assert.strictEqual(log.lastSeq, 3);
    });
  });

  describe("gap (seq > lastSeq + 1)", () => {
    it("answers SEQ_GAP with expectedSeq and consumes nothing", () => {
      const log = newLog();
      acceptOk(log, 1);

      const outcome = log.gate(5, FP_A);
      assert.strictEqual(outcome.kind, "gap");
      assert.deepStrictEqual(outcome.result, { seq: 5, ok: false, code: "SEQ_GAP", expectedSeq: 2 });
      assert.ok(isDeepFrozen(outcome.result));
      assert.strictEqual(log.lastSeq, 1);

      const first = log.gate(3, FP_A);
      assert.strictEqual(first.kind, "gap");
      assert.strictEqual(first.result.expectedSeq, 2);

      const stored = acceptOk(log, 2, FP_A);
      assert.strictEqual(log.lastSeq, 2);
      const replay = log.gate(2, FP_A);
      assert.strictEqual(replay.kind, "replay");
      assert.strictEqual(replay.result, stored);
    });

    it("reports expectedSeq 1 on a fresh log", () => {
      const outcome = newLog().gate(2, FP_A);
      assert.strictEqual(outcome.kind, "gap");
      assert.strictEqual(outcome.result.expectedSeq, 1);
    });
  });

  describe("limit (lastSeq >= maxCommands)", () => {
    it("answers COMMAND_LIMIT for new seqs at the cap, consumes nothing, and still replays old seqs", () => {
      const log = new CommandLog({ maxCommands: 3 });
      const stored = [acceptOk(log, 1, FP_A), acceptOk(log, 2), acceptOk(log, 3)];
      assert.strictEqual(log.lastSeq, 3);

      for (let i = 0; i < 2; i++) {
        const outcome = log.gate(4, FP_A);
        assert.strictEqual(outcome.kind, "limit");
        assert.deepStrictEqual(outcome.result, { seq: 4, ok: false, code: "COMMAND_LIMIT" });
        assert.ok(isDeepFrozen(outcome.result));
        assert.strictEqual(log.lastSeq, 3);
      }

      // The limit check precedes the gap check.
      const beyond = log.gate(10, FP_A);
      assert.strictEqual(beyond.kind, "limit");
      assert.strictEqual(beyond.result.seq, 10);

      for (let seq = 1; seq <= 3; seq++) {
        const replay = log.gate(seq, seq === 1 ? FP_A : `cmd|${seq}`);
        assert.strictEqual(replay.kind, "replay");
        assert.strictEqual(replay.result, stored[seq - 1]);
      }
      assert.strictEqual(log.gate(1, FP_B).kind, "conflict");
    });

    it("maxCommands 1 accepts exactly one command", () => {
      const log = new CommandLog({ maxCommands: 1 });
      acceptOk(log, 1);
      assert.strictEqual(log.gate(2, FP_A).kind, "limit");
    });
  });

  describe("pre-gate rejection (caller-side RATE_LIMITED)", () => {
    it("consumes nothing: the same seq is accepted later", () => {
      const log = newLog();
      acceptOk(log, 1);

      // The room's rate limiter rejects seq 2 before the gate: the caller answers RATE_LIMITED
      // itself and never calls gate(), so the log is untouched.
      const rateLimited = (seq: number): CommandResult => ({ seq, ok: false, code: "RATE_LIMITED" });
      const answer = rateLimited(2);
      assert.strictEqual(answer.code, "RATE_LIMITED");
      assert.strictEqual(log.lastSeq, 1);

      const retry = expectAccept(log.gate(2, FP_A));
      const stored = retry.commit({ seq: 2, ok: true });
      assert.strictEqual(log.lastSeq, 2);
      assert.strictEqual(replayed(log.gate(2, FP_A)), stored);
    });
  });

  describe("commit validation", () => {
    function pendingCommit(): { log: CommandLog; commit: (r: CommandResult) => CommandResult } {
      const log = newLog();
      acceptOk(log, 1);
      return { log, commit: expectAccept(log.gate(2, FP_A)).commit };
    }

    const invalid: Array<[string, unknown, ErrorConstructor | TypeErrorConstructor]> = [
      ["a null result", null, TypeError],
      ["a non-object result", "ok", TypeError],
      ["a wrong seq", { seq: 3, ok: true }, Error],
      ["a missing seq", { ok: true }, Error],
      ["a non-boolean ok", { seq: 2, ok: "true" }, TypeError],
      ["a missing ok", { seq: 2 }, TypeError],
      ["ok:true with a code", { seq: 2, ok: true, code: "NOT_YOUR_TURN" }, TypeError],
      ["ok:true with an undefined code key", { seq: 2, ok: true, code: undefined }, TypeError],
      ["ok:false without a code", { seq: 2, ok: false }, TypeError],
      ["ok:false with an unknown code", { seq: 2, ok: false, code: "STALE_SEQ" }, TypeError],
      ["ok:false with SEQ_GAP", { seq: 2, ok: false, code: "SEQ_GAP", expectedSeq: 2 }, TypeError],
      ["ok:false with SEQ_CONFLICT", { seq: 2, ok: false, code: "SEQ_CONFLICT" }, TypeError],
      ["ok:false with RATE_LIMITED", { seq: 2, ok: false, code: "RATE_LIMITED" }, TypeError],
      ["ok:false with COMMAND_LIMIT", { seq: 2, ok: false, code: "COMMAND_LIMIT" }, TypeError],
      // Strict result shape (§8.4, §8.5, R-D1.11)
      ["an unknown extra key", { seq: 2, ok: true, extra: "anything" }, TypeError],
      ["expectedSeq on an ok result", { seq: 2, ok: true, expectedSeq: 3 }, TypeError],
      ["expectedSeq on a cached rejection", { seq: 2, ok: false, code: "NOT_YOUR_TURN", expectedSeq: 3 }, TypeError],
      ["sealed on a rejection", { seq: 2, ok: false, code: "ANNOUNCE_NOT_ALLOWED", sealed: { rank: 5, kind: "ronda" } }, TypeError],
      ["roster on an ok result", { seq: 2, ok: true, roster: { rosterVersion: 1, seats: [] } }, TypeError],
      ["ROSTER_CHANGED without a roster", { seq: 2, ok: false, code: "ROSTER_CHANGED" }, TypeError],
      ["a roster with another code", { seq: 2, ok: false, code: "NOT_WAITING", roster: { rosterVersion: 1, seats: [] } }, TypeError],
      ["a non-object sealed", { seq: 2, ok: true, sealed: "ronda" }, TypeError],
      ["a non-object roster", { seq: 2, ok: false, code: "ROSTER_CHANGED", roster: [1, 2] }, TypeError],
    ];

    for (const [name, value, type] of invalid) {
      it(`throws for ${name}, then caches INTERNAL_ERROR for the seq (fail-safe) and unblocks the log`, () => {
        const { log, commit } = pendingCommit();
        assert.throws(() => commit(value as CommandResult), type);
        assert.strictEqual(log.lastSeq, 2, "the accepted seq stays consumed");
        const retry = replayed(log.gate(2, FP_A));
        assert.deepStrictEqual(retry, { seq: 2, ok: false, code: "INTERNAL_ERROR" });
        assert.ok(isDeepFrozen(retry));
        assert.strictEqual(replayed(log.gate(2, FP_A)), retry, "the same frozen object on every retry");
        assert.throws(() => commit({ seq: 2, ok: true }), Error, "the failed commit cannot be redone");
        assert.strictEqual(replayed(log.gate(2, FP_A)), retry, "the cached INTERNAL_ERROR stays authoritative");
        assert.strictEqual(log.gate(3, FP_B).kind, "accept", "the next seq is accepted normally");
      });
    }

    it("a result that cannot be cloned caches INTERNAL_ERROR and rethrows", () => {
      const { log, commit } = pendingCommit();
      const unclonable = { seq: 2, ok: false, code: "ROSTER_CHANGED", roster: { rosterVersion: 1, seats: [] as never[], fn: () => 0 } };
      assert.throws(() => commit(unclonable as unknown as CommandResult));
      assert.deepStrictEqual(replayed(log.gate(2, FP_A)), { seq: 2, ok: false, code: "INTERNAL_ERROR" });
    });

    it("throws on a second commit and keeps the first stored result", () => {
      const log = newLog();
      const accept = expectAccept(log.gate(1, FP_A));
      const stored = accept.commit({ seq: 1, ok: true });
      assert.throws(() => accept.commit({ seq: 1, ok: true }), Error);
      assert.throws(() => accept.commit({ seq: 1, ok: false, code: "INTERNAL_ERROR" }), Error);
      assert.strictEqual(replayed(log.gate(1, FP_A)), stored);
      assert.strictEqual(log.lastSeq, 1);
    });

    it("a stale commit cannot overwrite a later seq", () => {
      const log = newLog();
      const accept1 = expectAccept(log.gate(1, FP_A));
      const stored1 = accept1.commit({ seq: 1, ok: true });
      const stored2 = acceptOk(log, 2, FP_B);
      assert.throws(() => accept1.commit({ seq: 1, ok: false, code: "NOT_YOUR_TURN" }), Error);
      assert.strictEqual(replayed(log.gate(1, FP_A)), stored1);
      assert.strictEqual(replayed(log.gate(2, FP_B)), stored2);
    });
  });

  describe("gate argument and state errors", () => {
    it("an abandoned accept (caller threw before commit) becomes a cached INTERNAL_ERROR on the next gate", () => {
      const log = newLog();
      const abandoned = expectAccept(log.gate(1, FP_A));
      // The caller failed before commit; the client retries the same seq.
      const retry = replayed(log.gate(1, FP_A));
      assert.deepStrictEqual(retry, { seq: 1, ok: false, code: "INTERNAL_ERROR" });
      assert.ok(isDeepFrozen(retry));
      assert.strictEqual(replayed(log.gate(1, FP_A)), retry, "identical object on every retry");
      assert.strictEqual(log.gate(1, FP_B).kind, "conflict", "the original fingerprint stays authoritative");
      assert.throws(() => abandoned.commit({ seq: 1, ok: true }), Error, "the stale commit can store nothing");
      assert.strictEqual(replayed(log.gate(1, FP_A)), retry);
      assert.strictEqual(log.lastSeq, 1);
      assert.strictEqual(log.gate(2, FP_B).kind, "accept");
    });

    it("an abandoned accept is recovered whatever seq the next gate carries", () => {
      for (const next of [2, 9]) {
        const log = newLog();
        expectAccept(log.gate(1, FP_A));
        const outcome = log.gate(next, FP_B);
        assert.strictEqual(outcome.kind, next === 2 ? "accept" : "gap");
        if (outcome.kind === "accept") outcome.commit({ seq: 2, ok: true });
        assert.deepStrictEqual(replayed(log.gate(1, FP_A)), { seq: 1, ok: false, code: "INTERNAL_ERROR" });
      }
    });

    it("an invalid gate call does not disturb a pending accept", () => {
      const log = newLog();
      const accept = expectAccept(log.gate(1, FP_A));
      assert.throws(() => log.gate(0, FP_A), RangeError);
      assert.throws(() => log.gate(2, ""), TypeError);
      const stored = accept.commit({ seq: 1, ok: true });
      assert.strictEqual(replayed(log.gate(1, FP_A)), stored);
    });

    it("throws for an invalid seq", () => {
      const log = newLog();
      for (const bad of [0, -1, 1.5, NaN, Infinity, 2 ** 53, "1" as unknown as number, undefined as unknown as number]) {
        assert.throws(() => log.gate(bad, FP_A), RangeError, `seq=${String(bad)}`);
      }
      assert.strictEqual(log.lastSeq, 0);
    });

    it("throws for an invalid fingerprint", () => {
      const log = newLog();
      for (const bad of ["", undefined, null, 5, {}]) {
        assert.throws(() => log.gate(1, bad as unknown as string), TypeError, `fingerprint=${String(bad)}`);
      }
      assert.strictEqual(log.lastSeq, 0);
      assert.strictEqual(log.gate(1, FP_A).kind, "accept");
    });
  });
});
