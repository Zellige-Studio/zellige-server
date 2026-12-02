/**
 * Pure lobby state machine (M2.3 Implementation Plan rev 4, §2.3, §3.1–§3.6; decisions 1, C-1, 2,
 * 3a, 4, 6, 9; D1-a, TR13 / R-D1.8–R-D1.11; Q-6, Q-6a rows L-1…L-5, L-7, L-8, L-11 (unit parts);
 * M2-A §3.2, §3.5, §8.1).
 *
 * No Colyseus: decisions are asserted directly, and timer behaviour through `LobbyTimers` on a
 * manual `FakeScheduler` (exact boundaries). `Glue` mirrors what `RondaRoom` does with each
 * decision (registry calls, timer plans), so registry effects can be checked without a server.
 */
import assert from "assert";
import { CommandLog } from "../../src/commands/commandLog.js";
import type { CommandResult, SetReadyMessage } from "../../src/protocol/dto.js";
import {
  Lobby,
  LobbyStateError,
  LobbyTimers,
  type LobbySeat,
  type NewSeat,
  type SetReadyOutcome,
} from "../../src/rooms/lobby.js";
import {
  COMMAND_BURST,
  COMMANDS_PER_SECOND,
  DEFAULT_ROOM_LIMITS,
  DEFAULT_ROOM_TIMINGS,
  FINISHED_LINGER_MS,
  INACTIVITY_ABORT_MS,
  RESYNC_MIN_INTERVAL_MS,
  SEAT_COUNT,
} from "../../src/rooms/roomConfig.js";
import { installConsoleGuard } from "../identity/support/fixtures.js";
import { FakeGuestRegistry, FakeScheduler } from "./support/fakes.js";

let n = 0;
function newSeat(tag?: string, maxCommands = 5): NewSeat {
  n++;
  const id = tag ?? `p${n}`;
  return {
    guestId: `guest-${id}`,
    sessionId: `session-${id}`,
    reservationId: `res-${id}`,
    displayName: `Name ${id}`,
    commandLog: new CommandLog({ maxCommands }),
    commandLimiter: { tryTake: () => true },
    resyncLimiter: { allow: () => true },
  };
}

/** Test-only: simulate a Ready flag without a command. */
function forceReady(seat: LobbySeat): void {
  (seat as { ready: boolean }).ready = true;
}

const KEEP = { waitingTtl: "keep", readyTimeout: "keep" };
const STOP_ALL = { waitingTtl: "stop", readyTimeout: "stop", inactivity: "stop", linger: "stop" };

/** Invariants of decisions 3a and 4. */
function assertTimerInvariant(lobby: Lobby): void {
  const t = lobby.timerState();
  assert.strictEqual(t.waitingTtl, lobby.phase === "Waiting" && lobby.size < lobby.seatCount, "waiting TTL invariant");
  if (t.readyTimeout) assert.ok(lobby.phase === "Waiting" && lobby.isFull, "the Ready timeout runs only while Waiting and full");
}

function resultOf(o: SetReadyOutcome): CommandResult {
  assert.ok(o.kind !== "unseated", "expected a command result");
  return o.result;
}

const TTL = 1000;
const READY = 600;

/**
 * Mirrors `RondaRoom`'s handling of each lobby decision with a fake clock and a fake registry:
 * reservations, releases, timer plans, Ready-timeout and TTL expiries, start, abort.
 */
class Glue {
  readonly scheduler = new FakeScheduler();
  readonly registry = new FakeGuestRegistry();
  readonly lobby: Lobby;
  readonly timers: LobbyTimers;
  readonly log: string[] = [];
  draining = false;
  private seqs = new Map<string, number>();

  constructor(seatCount = 2, readonly cap = 5) {
    this.lobby = new Lobby({ seatCount });
    this.timers = new LobbyTimers(this.scheduler, { waitingTtl: TTL, readyTimeout: READY }, {
      waitingTtl: () => {
        const r = this.lobby.expireWaitingTtl();
        if (r === null) return;
        this.timers.apply(r.timers);
        for (const s of r.removed) this.registry.release(s.guestId, s.reservationId);
        this.log.push(`ttl@${this.scheduler.now}:${r.removed.map((s) => s.seat).join(",")}`);
      },
      readyTimeout: () => {
        const r = this.lobby.expireReadyTimeout();
        if (r === null) return;
        this.timers.apply(r.timers);
        for (const s of r.removed) this.registry.release(s.guestId, s.reservationId);
        this.log.push(`ready_timeout@${this.scheduler.now}:${r.removed.map((s) => s.seat).join(",")}`);
      },
    });
    this.timers.apply(this.lobby.open());
  }

  join(tag?: string): NewSeat {
    const input = newSeat(tag, this.cap);
    const reserved = this.registry.tryReserve(input.guestId, "room", input.sessionId);
    assert.ok(reserved);
    const seat = { ...input, reservationId: reserved.reservationId };
    this.timers.apply(this.lobby.addSeat(seat).timers);
    return seat;
  }

  /** The pre-start leave / Q-6a removal path. */
  leave(sessionId: string) {
    const r = this.lobby.removeSeat(sessionId);
    if (r === null) return null;
    this.registry.release(r.removed.guestId, r.removed.reservationId);
    this.timers.apply(r.timers);
    return r;
  }

  /** `set_ready` with the next seq for this session, and `canStart` → start, as the room does. */
  ready(sessionId: string, ready: boolean, rosterVersion = this.lobby.rosterVersion, seq?: number): SetReadyOutcome {
    const s = seq ?? (this.seqs.get(sessionId) ?? 0) + 1;
    if (seq === undefined) this.seqs.set(sessionId, s);
    const out = this.lobby.handleSetReady(sessionId, { seq: s, ready, rosterVersion }, this.scheduler.now);
    if (out.kind === "accepted" && this.lobby.canStart(this.draining)) this.start();
    return out;
  }

  start(): void {
    const begun = this.lobby.beginStart();
    this.timers.apply(begun.timers);
    for (const s of begun.seats) this.registry.markInMatch(s.guestId, s.reservationId);
    this.timers.apply(this.lobby.completeStart(7).timers);
    this.log.push(`start@${this.scheduler.now}`);
  }
}

describe("rooms/lobby: pure lobby state machine", () => {
  installConsoleGuard();

  // =========================================================================
  // Work Stage 1
  // =========================================================================

  describe("creation", () => {
    it("starts Waiting, empty, rosterVersion 0, lastEventSeq 0, seatCount = SEAT_COUNT (2)", () => {
      const lobby = new Lobby();
      assert.strictEqual(SEAT_COUNT, 2);
      assert.strictEqual(lobby.seatCount, 2);
      assert.strictEqual(lobby.phase, "Waiting");
      assert.strictEqual(lobby.size, 0);
      assert.strictEqual(lobby.rosterVersion, 0);
      assert.strictEqual(lobby.lastEventSeq, 0);
      assert.deepStrictEqual(lobby.rosterSnapshot(), { rosterVersion: 0, seats: [] });
      assert.strictEqual(lobby.joinRefusal(), null);
    });

    it("open() starts the waiting TTL (decision 3a: from creation), not the Ready timeout; once only", () => {
      const lobby = new Lobby();
      assert.deepStrictEqual(lobby.timerState(), { waitingTtl: false, readyTimeout: false });
      assert.deepStrictEqual(lobby.open(), { waitingTtl: "start", readyTimeout: "keep" });
      assert.deepStrictEqual(lobby.timerState(), { waitingTtl: true, readyTimeout: false });
      assert.throws(() => lobby.open(), LobbyStateError);
    });

    it("rejects an invalid seatCount", () => {
      for (const seatCount of [0, -1, 1.5, 256, Number.NaN]) {
        assert.throws(() => new Lobby({ seatCount }), RangeError, String(seatCount));
      }
    });
  });

  describe("seat assignment", () => {
    it("assigns the lowest free seat: 0, then 1", () => {
      const lobby = new Lobby();
      lobby.open();
      assert.strictEqual(lobby.addSeat(newSeat()).seat.seat, 0);
      assert.strictEqual(lobby.addSeat(newSeat()).seat.seat, 1);
      assert.deepStrictEqual(lobby.seats.map((s) => s.seat), [0, 1]);
    });

    it("a vacated lower seat is reused, and seats stay ordered by index", () => {
      const lobby = new Lobby({ seatCount: 4 });
      lobby.open();
      const a = newSeat("a"), b = newSeat("b"), c = newSeat("c");
      lobby.addSeat(a); lobby.addSeat(b); lobby.addSeat(c);
      lobby.removeSeat(a.sessionId);
      lobby.removeSeat(c.sessionId);
      assert.strictEqual(lobby.lowestFreeSeat(), 0);
      const d = lobby.addSeat(newSeat("d"));
      assert.strictEqual(d.seat.seat, 0);
      assert.strictEqual(lobby.addSeat(newSeat("e")).seat.seat, 2);
      assert.deepStrictEqual(lobby.seats.map((s) => s.seat), [0, 1, 2]);
      assert.deepStrictEqual(lobby.seats.map((s) => s.sessionId), ["session-d", "session-b", "session-e"]);
    });

    it("a new seat holds the given identity, connected, Not Ready, with its CommandLog at lastSeq 0", () => {
      const lobby = new Lobby();
      lobby.open();
      const input = newSeat("x");
      const { seat } = lobby.addSeat(input);
      assert.deepStrictEqual(
        { seat: seat.seat, guestId: seat.guestId, sessionId: seat.sessionId, reservationId: seat.reservationId, displayName: seat.displayName, connected: seat.connected, ready: seat.ready },
        { seat: 0, guestId: "guest-x", sessionId: "session-x", reservationId: "res-x", displayName: "Name x", connected: true, ready: false },
      );
      assert.strictEqual(seat.commandLog, input.commandLog);
      assert.strictEqual(seat.commandLog.lastSeq, 0);
      assert.strictEqual(lobby.seatOf("session-x"), seat);
      assert.strictEqual(lobby.hasGuest("guest-x"), true);
    });

    it("at most seatCount seats: a full room refuses with FULL and addSeat throws without changing anything", () => {
      const lobby = new Lobby();
      lobby.open();
      lobby.addSeat(newSeat());
      lobby.addSeat(newSeat());
      assert.strictEqual(lobby.isFull, true);
      assert.strictEqual(lobby.joinRefusal(), "FULL");
      assert.strictEqual(lobby.lowestFreeSeat(), null);
      const before = lobby.rosterSnapshot();
      assert.throws(() => lobby.addSeat(newSeat()), LobbyStateError);
      assert.deepStrictEqual(lobby.rosterSnapshot(), before);
      assert.strictEqual(lobby.size, 2);
    });

    it("the same session or the same guest cannot hold two seats (defensive; the registry decides first)", () => {
      const lobby = new Lobby({ seatCount: 3 });
      lobby.open();
      const a = newSeat("a");
      lobby.addSeat(a);
      assert.throws(() => lobby.addSeat({ ...newSeat("z"), sessionId: a.sessionId }), LobbyStateError);
      assert.throws(() => lobby.addSeat({ ...newSeat("y"), guestId: a.guestId }), LobbyStateError);
      assert.strictEqual(lobby.size, 1);
      assert.strictEqual(lobby.rosterVersion, 1);
    });

    it("a closed room is NOT_WAITING and refuses seats", () => {
      const lobby = new Lobby();
      lobby.open();
      lobby.close();
      assert.strictEqual(lobby.joinRefusal(), "NOT_WAITING");
      assert.throws(() => lobby.addSeat(newSeat()), LobbyStateError);
    });
  });

  describe("roster change on join (D1-a, R-D1.11)", () => {
    it("each join increments rosterVersion by exactly 1 and returns it", () => {
      const lobby = new Lobby();
      lobby.open();
      assert.strictEqual(lobby.addSeat(newSeat()).rosterVersion, 1);
      assert.strictEqual(lobby.rosterVersion, 1);
      assert.strictEqual(lobby.addSeat(newSeat()).rosterVersion, 2);
      assert.strictEqual(lobby.rosterVersion, 2);
    });

    it("a join resets every existing seat to Not Ready", () => {
      const lobby = new Lobby({ seatCount: 3 });
      lobby.open();
      const a = lobby.addSeat(newSeat()).seat;
      const b = lobby.addSeat(newSeat()).seat;
      forceReady(a); forceReady(b);
      lobby.addSeat(newSeat());
      assert.deepStrictEqual(lobby.seats.map((s) => s.ready), [false, false, false]);
    });

    it("rosterSnapshot mirrors the seats (M2.1 RosterSnapshot: no guestId, sessionId or reservationId)", () => {
      const lobby = new Lobby();
      lobby.open();
      lobby.addSeat(newSeat("a"));
      lobby.addSeat(newSeat("b"));
      assert.deepStrictEqual(lobby.rosterSnapshot(), {
        rosterVersion: 2,
        seats: [
          { seat: 0, displayName: "Name a", connected: true, ready: false },
          { seat: 1, displayName: "Name b", connected: true, ready: false },
        ],
      });
    });
  });

  describe("roster change on leave/drop before the start (decision 2)", () => {
    it("removes the seat, resets the remaining seats, increments rosterVersion once, and returns what the room needs", () => {
      const lobby = new Lobby();
      lobby.open();
      const a = newSeat("a"), b = newSeat("b");
      lobby.addSeat(a);
      const seatB = lobby.addSeat(b).seat;
      forceReady(seatB);
      const r = lobby.removeSeat(a.sessionId);
      assert.ok(r !== null);
      assert.strictEqual(r.removed.seat, 0);
      assert.strictEqual(r.removed.guestId, a.guestId);
      assert.strictEqual(r.removed.reservationId, a.reservationId);
      assert.strictEqual(r.rosterVersion, 3);
      assert.strictEqual(lobby.rosterVersion, 3);
      assert.deepStrictEqual(r.remaining.map((s) => [s.seat, s.sessionId, s.ready]), [[1, b.sessionId, false]]);
      assert.strictEqual(lobby.seatOf(a.sessionId), undefined);
      // Q-4: the remaining seat keeps its index (seat 1).
      assert.deepStrictEqual(lobby.rosterSnapshot().seats, [{ seat: 1, displayName: "Name b", connected: true, ready: false }]);
    });

    it("removal is exactly once: a second removal (onDrop then onLeave) is null and changes nothing", () => {
      const lobby = new Lobby();
      lobby.open();
      const a = newSeat("a"), b = newSeat("b");
      lobby.addSeat(a);
      lobby.addSeat(b);
      assert.ok(lobby.removeSeat(a.sessionId) !== null);
      const version = lobby.rosterVersion;
      const timers = lobby.timerState();
      assert.strictEqual(lobby.removeSeat(a.sessionId), null);
      assert.strictEqual(lobby.rosterVersion, version);
      assert.deepStrictEqual(lobby.timerState(), timers);
      assert.strictEqual(lobby.size, 1);
    });

    it("a seatless session (rejected or rolled-back join) is a no-op", () => {
      const lobby = new Lobby();
      lobby.open();
      lobby.addSeat(newSeat());
      assert.strictEqual(lobby.removeSeat("never-seated"), null);
      assert.strictEqual(lobby.rosterVersion, 1);
      assert.strictEqual(lobby.size, 1);
    });

    it("the last seat leaving empties the room (rosterVersion still increments)", () => {
      const lobby = new Lobby();
      lobby.open();
      const a = newSeat();
      lobby.addSeat(a);
      const r = lobby.removeSeat(a.sessionId);
      assert.ok(r !== null);
      assert.deepStrictEqual(r.remaining, []);
      assert.strictEqual(lobby.rosterVersion, 2);
      assert.strictEqual(lobby.joinRefusal(), null);
    });

    it("rosterVersion never decreases across any sequence of joins and leaves; timer invariants hold throughout", () => {
      const lobby = new Lobby({ seatCount: 3 });
      lobby.open();
      const seated: NewSeat[] = [];
      let last = lobby.rosterVersion;
      for (let i = 0; i < 40; i++) {
        if (seated.length > 0 && (i % 3 === 2 || lobby.isFull)) lobby.removeSeat(seated.shift().sessionId);
        else { const s = newSeat(); lobby.addSeat(s); seated.push(s); }
        assert.strictEqual(lobby.rosterVersion, last + 1);
        last = lobby.rosterVersion;
        assertTimerInvariant(lobby);
      }
    });
  });

  describe("waiting TTL decisions (decision 3a)", () => {
    it("a join that leaves the room under capacity keeps both timers (no restart)", () => {
      const lobby = new Lobby();
      lobby.open();
      assert.deepStrictEqual(lobby.addSeat(newSeat()).timers, KEEP);
      assert.strictEqual(lobby.timerState().waitingTtl, true);
    });

    it("the join that fills the room stops the TTL and starts the Ready timeout", () => {
      const lobby = new Lobby();
      lobby.open();
      lobby.addSeat(newSeat());
      assert.deepStrictEqual(lobby.addSeat(newSeat()).timers, { waitingTtl: "stop", readyTimeout: "start" });
      assert.deepStrictEqual(lobby.timerState(), { waitingTtl: false, readyTimeout: true });
    });

    it("a removal from a full room restarts the TTL and cancels the Ready timeout; from an under-capacity room it keeps both", () => {
      const lobby = new Lobby({ seatCount: 3 });
      lobby.open();
      const a = newSeat(), b = newSeat(), c = newSeat();
      lobby.addSeat(a); lobby.addSeat(b); lobby.addSeat(c);
      assert.deepStrictEqual(lobby.removeSeat(a.sessionId).timers, { waitingTtl: "start", readyTimeout: "stop" });
      assert.deepStrictEqual(lobby.timerState(), { waitingTtl: true, readyTimeout: false });
      assert.deepStrictEqual(lobby.removeSeat(b.sessionId).timers, KEEP);
      assert.deepStrictEqual(lobby.timerState(), { waitingTtl: true, readyTimeout: false });
    });

    it("expiry closes the room and returns every waiting seat; a second expiry is stale (null)", () => {
      const lobby = new Lobby();
      lobby.open();
      const a = newSeat("a");
      lobby.addSeat(a);
      const version = lobby.rosterVersion;
      const r = lobby.expireWaitingTtl();
      assert.ok(r !== null);
      assert.deepStrictEqual(r.removed.map((s) => s.sessionId), [a.sessionId]);
      assert.deepStrictEqual(r.timers, STOP_ALL);
      assert.strictEqual(lobby.phase, "Closed");
      assert.strictEqual(lobby.size, 0);
      assert.strictEqual(lobby.rosterVersion, version, "closing is not a roster change");
      assert.strictEqual(lobby.joinRefusal(), "NOT_WAITING");
      assert.strictEqual(lobby.expireWaitingTtl(), null);
      // The removed seat's later onLeave/onDrop finds no seat.
      assert.strictEqual(lobby.removeSeat(a.sessionId), null);
    });

    it("expiry while the room is full (TTL stopped) is stale and changes nothing", () => {
      const lobby = new Lobby();
      lobby.open();
      lobby.addSeat(newSeat());
      lobby.addSeat(newSeat());
      assert.strictEqual(lobby.expireWaitingTtl(), null);
      assert.strictEqual(lobby.phase, "Waiting");
      assert.strictEqual(lobby.size, 2);
    });

    it("close() is terminal and idempotent: every seat removed, both timers stopped", () => {
      const lobby = new Lobby();
      lobby.open();
      lobby.addSeat(newSeat());
      lobby.addSeat(newSeat());
      const r = lobby.close();
      assert.strictEqual(r.removed.length, 2);
      assert.deepStrictEqual(r.timers, STOP_ALL);
      assert.strictEqual(lobby.close().removed.length, 0);
      assert.strictEqual(lobby.phase, "Closed");
      assert.deepStrictEqual(lobby.timerState(), { waitingTtl: false, readyTimeout: false });
    });
  });

  describe("waiting TTL on a fake clock (exact boundaries)", () => {
    it("starts at creation and fires at exactly creation + TTL, not earlier", () => {
      const g = new Glue();
      assert.strictEqual(g.timers.isScheduled("waitingTtl"), true);
      g.scheduler.advance(TTL - 1);
      assert.deepStrictEqual(g.log, []);
      g.scheduler.advance(1);
      assert.deepStrictEqual(g.log, [`ttl@${TTL}:`]);
      assert.strictEqual(g.timers.isScheduled("waitingTtl"), false);
    });

    it("a non-filling join does NOT restart it: expiry stays at creation + TTL", () => {
      const g = new Glue(3);
      g.scheduler.advance(600);
      g.join();
      g.scheduler.advance(300);
      g.join();
      g.scheduler.advance(TTL - 900 - 1);
      assert.deepStrictEqual(g.log, []);
      g.scheduler.advance(1);
      assert.deepStrictEqual(g.log, [`ttl@${TTL}:0,1`]);
      assert.strictEqual(g.registry.size, 0, "the expiry released every waiting seat");
    });

    it("stops when the room becomes full: no TTL expiry past its original deadline while full", () => {
      const g = new Glue();
      g.join();
      g.scheduler.advance(500);
      g.join(); // full at 500; the original TTL deadline was 1000
      assert.strictEqual(g.timers.isScheduled("waitingTtl"), false);
      g.scheduler.advance(READY - 1); // t = 1099, still full (the Ready timeout is due at 1100)
      assert.deepStrictEqual(g.log, []);
    });

    it("restarts when the room becomes under capacity again: fires at removal + TTL, not earlier", () => {
      const g = new Glue();
      const a = g.join();
      g.scheduler.advance(400);
      g.join(); // full at t=400; Ready timeout due at 1000
      g.scheduler.advance(300); // t=700
      g.leave(a.sessionId); // under capacity at t=700: TTL restarts, Ready timeout cancelled
      assert.strictEqual(g.timers.isScheduled("waitingTtl"), true);
      assert.strictEqual(g.timers.isScheduled("readyTimeout"), false);
      g.scheduler.advance(TTL - 1);
      assert.deepStrictEqual(g.log, []);
      g.scheduler.advance(1);
      assert.deepStrictEqual(g.log, [`ttl@${700 + TTL}:1`]);
    });

    it("a stopped timer never fires its handler; clearAll cancels everything; start replaces; keep keeps", () => {
      const scheduler = new FakeScheduler();
      const at: number[] = [];
      const timers = new LobbyTimers(scheduler, { waitingTtl: TTL }, { waitingTtl: () => { at.push(scheduler.now); } });
      timers.apply({ waitingTtl: "start", readyTimeout: "start" }); // readyTimeout has no handler: ignored
      timers.apply({ waitingTtl: "stop", readyTimeout: "keep" });
      scheduler.advance(TTL * 2);
      assert.deepStrictEqual(at, []);
      timers.apply({ waitingTtl: "start", readyTimeout: "keep" });
      timers.clearAll();
      scheduler.advance(TTL * 2);
      assert.deepStrictEqual(at, []);
      assert.strictEqual(scheduler.pending, 0);
      const t0 = scheduler.now;
      timers.apply({ waitingTtl: "start", readyTimeout: "keep" });
      scheduler.advance(300);
      timers.apply({ waitingTtl: "start", readyTimeout: "keep" }); // replaces
      scheduler.advance(200);
      timers.apply({ waitingTtl: "keep", readyTimeout: "keep" });
      scheduler.advance(TTL * 3);
      assert.deepStrictEqual(at, [t0 + 300 + TTL]);
    });

    it("rejects a non-positive duration", () => {
      for (const ms of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
        assert.throws(() => new LobbyTimers(new FakeScheduler(), { waitingTtl: ms }, { waitingTtl: () => undefined }), RangeError);
      }
    });
  });

  // =========================================================================
  // Work Stage 2
  // =========================================================================

  describe("set_ready and TR13 (R-D1.3, R-D1.10, R-D1.11)", () => {
    it("the current rosterVersion is accepted: own flag set, {seq, ok:true}; not a roster change (no version or timer change)", () => {
      const g = new Glue();
      const a = g.join("a");
      g.join("b");
      g.scheduler.advance(100);
      const version = g.lobby.rosterVersion;
      const out = g.ready(a.sessionId, true);
      assert.strictEqual(out.kind, "accepted");
      assert.deepStrictEqual(resultOf(out), { seq: 1, ok: true });
      assert.strictEqual(g.lobby.seatOf(a.sessionId).ready, true);
      assert.strictEqual(g.lobby.rosterVersion, version);
      assert.strictEqual(g.timers.isScheduled("readyTimeout"), true);
      assert.deepStrictEqual(g.lobby.rosterSnapshot().seats.map((s) => s.ready), [true, false]);
    });

    it("T13: a version made stale by a join → ROSTER_CHANGED with the current roster; nothing changes", () => {
      const g = new Glue();
      const a = g.join("a"); // v1
      g.join("b"); // v2
      const out = g.ready(a.sessionId, true, 1);
      assert.strictEqual(out.kind, "rejected");
      assert.deepStrictEqual(resultOf(out), {
        seq: 1, ok: false, code: "ROSTER_CHANGED",
        roster: { rosterVersion: 2, seats: [
          { seat: 0, displayName: "Name a", connected: true, ready: false },
          { seat: 1, displayName: "Name b", connected: true, ready: false },
        ] },
      });
      assert.strictEqual(g.lobby.seatOf(a.sessionId).ready, false);
      assert.strictEqual(g.lobby.rosterVersion, 2);
      assert.strictEqual(a.commandLog.lastSeq, 1, "a rule rejection consumes and caches its seq");
    });

    it("T13: a version made stale by a departure → ROSTER_CHANGED; nothing changes", () => {
      const g = new Glue(3);
      const a = g.join("a");
      const b = g.join("b"); // v2
      g.leave(b.sessionId); // v3
      const out = g.ready(a.sessionId, true, 2);
      assert.strictEqual(resultOf(out).code, "ROSTER_CHANGED");
      assert.strictEqual(resultOf(out).roster.rosterVersion, 3);
      assert.strictEqual(g.lobby.seatOf(a.sessionId).ready, false);
      assert.strictEqual(g.lobby.rosterVersion, 3);
    });

    it("a newer-than-current version is rejected too (any difference)", () => {
      const g = new Glue();
      const a = g.join("a");
      const out = g.ready(a.sessionId, true, g.lobby.rosterVersion + 1);
      assert.strictEqual(resultOf(out).code, "ROSTER_CHANGED");
      assert.strictEqual(g.lobby.seatOf(a.sessionId).ready, false);
    });

    it("a stale cancel (ready:false) is rejected and leaves the Ready flag set", () => {
      const g = new Glue(3);
      const a = g.join("a");
      g.join("b");
      assert.strictEqual(g.ready(a.sessionId, true).kind, "accepted");
      const out = g.ready(a.sessionId, false, g.lobby.rosterVersion - 1);
      assert.strictEqual(resultOf(out).code, "ROSTER_CHANGED");
      assert.strictEqual(g.lobby.seatOf(a.sessionId).ready, true);
    });

    it("a cached retry returns the identical stored object (success and ROSTER_CHANGED); a different payload is SEQ_CONFLICT; a skipped seq is SEQ_GAP", () => {
      const g = new Glue(3);
      const a = g.join("a");
      g.join("b");
      const ok = g.lobby.handleSetReady(a.sessionId, { seq: 1, ready: true, rosterVersion: 2 }, 0);
      const stale = g.lobby.handleSetReady(a.sessionId, { seq: 2, ready: false, rosterVersion: 1 }, 0);
      const okRetry = g.lobby.handleSetReady(a.sessionId, { seq: 1, ready: true, rosterVersion: 2 }, 0);
      const staleRetry = g.lobby.handleSetReady(a.sessionId, { seq: 2, ready: false, rosterVersion: 1 }, 0);
      assert.strictEqual(okRetry.kind, "replay");
      assert.strictEqual(resultOf(okRetry), resultOf(ok), "the identical stored object");
      assert.strictEqual(resultOf(staleRetry), resultOf(stale));
      assert.ok(Object.isFrozen(resultOf(ok)));
      const conflict = g.lobby.handleSetReady(a.sessionId, { seq: 1, ready: false, rosterVersion: 2 }, 0);
      assert.deepStrictEqual([conflict.kind, resultOf(conflict)], ["conflict", { seq: 1, ok: false, code: "SEQ_CONFLICT" }]);
      const gap = g.lobby.handleSetReady(a.sessionId, { seq: 5, ready: true, rosterVersion: 2 }, 0);
      assert.deepStrictEqual([gap.kind, resultOf(gap)], ["gap", { seq: 5, ok: false, code: "SEQ_GAP", expectedSeq: 3 }]);
      assert.strictEqual(g.lobby.seatOf(a.sessionId).ready, true, "replays, conflicts and gaps change nothing");
    });

    it("setting the current value is accepted and changes nothing (changed: false)", () => {
      const g = new Glue();
      const a = g.join("a");
      const out = g.ready(a.sessionId, false);
      assert.deepStrictEqual([out.kind, out.kind === "accepted" && out.changed], ["accepted", false]);
    });

    it("an unseated sender is ignored (nothing consumed)", () => {
      const g = new Glue();
      assert.deepStrictEqual(g.lobby.handleSetReady("nobody", { seq: 1, ready: true, rosterVersion: 0 }, 0), { kind: "unseated" });
    });

    it("after the start: MATCH_ALREADY_STARTED (cached); the flag and the frozen rosterVersion are unchanged", () => {
      const g = new Glue();
      const a = g.join("a"), b = g.join("b");
      g.ready(a.sessionId, true);
      g.ready(b.sessionId, true); // starts
      assert.strictEqual(g.lobby.phase, "InProgress");
      const version = g.lobby.rosterVersion;
      const out = g.ready(a.sessionId, false, version);
      assert.deepStrictEqual([out.kind, resultOf(out)], ["rejected", { seq: 2, ok: false, code: "MATCH_ALREADY_STARTED" }]);
      assert.strictEqual(resultOf(g.lobby.handleSetReady(a.sessionId, { seq: 2, ready: false, rosterVersion: version }, 0)), resultOf(out));
      assert.strictEqual(g.lobby.seatOf(a.sessionId).ready, true);
      assert.strictEqual(g.lobby.rosterVersion, version);
    });
  });

  describe("canStart and the synchronous start (R-D1.4, decisions 1, C-1, 9)", () => {
    it("canStart only when every seat is filled, connected and Ready, not draining, and Waiting", () => {
      const g = new Glue();
      const a = g.join("a");
      assert.strictEqual(g.lobby.canStart(false), false, "one seat empty");
      forceReady(g.lobby.seatOf(a.sessionId));
      assert.strictEqual(g.lobby.canStart(false), false, "one seat empty, even if Ready");
      const b = g.join("b"); // resets A
      forceReady(g.lobby.seatOf(a.sessionId));
      assert.strictEqual(g.lobby.canStart(false), false, "B Not Ready");
      forceReady(g.lobby.seatOf(b.sessionId));
      assert.strictEqual(g.lobby.canStart(false), true);
      assert.strictEqual(g.lobby.canStart(true), false, "draining (decision 9)");
      assert.throws(() => new Lobby().beginStart(), LobbyStateError);
    });

    it("the final Ready starts in the same call: Starting is never left behind; both timers stopped; InProgress with eventSeq 1..N", () => {
      const g = new Glue();
      const a = g.join("a"), b = g.join("b");
      g.ready(a.sessionId, true);
      assert.strictEqual(g.lobby.phase, "Waiting");
      g.ready(b.sessionId, true);
      assert.strictEqual(g.lobby.phase, "InProgress", "never observable as Starting");
      assert.strictEqual(g.lobby.lastEventSeq, 7);
      assert.deepStrictEqual(g.lobby.timerState(), { waitingTtl: false, readyTimeout: false });
      assert.strictEqual(g.scheduler.pending, 0, "the Ready timeout is cancelled at the start");
      assert.deepStrictEqual(g.registry.snapshot().map((e) => e.state), ["inMatch", "inMatch"]);
      assert.strictEqual(g.lobby.joinRefusal(), "NOT_WAITING");
      assert.throws(() => g.lobby.removeSeat(a.sessionId), LobbyStateError, "after the start a departure is the abort path");
      g.scheduler.advance(READY * 5 + TTL * 5);
      assert.deepStrictEqual(g.log, ["start@0"]);
    });

    it("beginStart/completeStart: Starting in between; completeStart assigns fromSeq..toSeq and only from Starting", () => {
      const lobby = new Lobby();
      lobby.open();
      const a = lobby.addSeat(newSeat()).seat, b = lobby.addSeat(newSeat()).seat;
      forceReady(a); forceReady(b);
      assert.throws(() => lobby.completeStart(3), LobbyStateError);
      const begun = lobby.beginStart();
      assert.strictEqual(lobby.phase, "Starting");
      assert.deepStrictEqual(begun.timers, STOP_ALL);
      assert.deepStrictEqual(begun.seats.map((s) => s.seat), [0, 1]);
      assert.strictEqual(lobby.canStart(false), false);
      assert.deepStrictEqual(lobby.completeStart(12), {
        fromSeq: 1, toSeq: 12, timers: { waitingTtl: "keep", readyTimeout: "keep", inactivity: "start" },
      });
      assert.strictEqual(lobby.phase, "InProgress");
      assert.strictEqual(lobby.lastEventSeq, 12);
      assert.throws(() => lobby.completeStart(1), LobbyStateError);
    });

    it("draining: Ready flags may be set but the match does not start", () => {
      const g = new Glue();
      g.draining = true;
      const a = g.join("a"), b = g.join("b");
      assert.strictEqual(g.ready(a.sessionId, true).kind, "accepted");
      assert.strictEqual(g.ready(b.sessionId, true).kind, "accepted");
      assert.strictEqual(g.lobby.phase, "Waiting");
      assert.deepStrictEqual(g.lobby.seats.map((s) => s.ready), [true, true]);
      assert.deepStrictEqual(g.log, []);
    });
  });

  describe("Ready timeout on a fake clock (decision 4)", () => {
    it("starts when the room becomes full and fires at exactly full + timeout, not earlier", () => {
      const g = new Glue();
      g.join("a");
      g.scheduler.advance(250);
      assert.strictEqual(g.timers.isScheduled("readyTimeout"), false, "not before full");
      g.join("b"); // full at 250
      g.scheduler.advance(READY - 1);
      assert.deepStrictEqual(g.log, []);
      g.scheduler.advance(1);
      assert.deepStrictEqual(g.log, [`ready_timeout@${250 + READY}:0,1`]);
    });

    it("Ready/Not Ready toggles do not reset it", () => {
      const g = new Glue();
      const a = g.join("a");
      g.join("b"); // full at 0
      g.scheduler.advance(200);
      g.ready(a.sessionId, true);
      g.scheduler.advance(200);
      g.ready(a.sessionId, false);
      g.scheduler.advance(150);
      g.ready(a.sessionId, true);
      g.scheduler.advance(READY - 550 - 1);
      assert.deepStrictEqual(g.log, []);
      g.scheduler.advance(1);
      assert.deepStrictEqual(g.log, [`ready_timeout@${READY}:1`], "only the Not Ready seat (B) is removed");
    });

    it("cancelled when the room drops below full (and restarted only when a roster change fills it again)", () => {
      const g = new Glue();
      const a = g.join("a");
      const b = g.join("b"); // full at 0
      g.scheduler.advance(300);
      g.leave(b.sessionId); // below full at 300
      assert.strictEqual(g.timers.isScheduled("readyTimeout"), false);
      g.scheduler.advance(200);
      g.join("c"); // full again at 500: fresh timeout
      g.scheduler.advance(READY - 1);
      assert.deepStrictEqual(g.log, []);
      g.scheduler.advance(1);
      assert.deepStrictEqual(g.log, [`ready_timeout@${500 + READY}:0,1`]);
      void a;
    });

    it("removes only the Not Ready seats in ONE roster change: Ready seats stay and are reset; the waiting TTL restarts; reservations released", () => {
      const g = new Glue(3);
      const a = g.join("a"), b = g.join("b"), c = g.join("c"); // full at 0, v3
      g.ready(a.sessionId, true);
      g.scheduler.advance(READY); // expiry at 600: B and C Not Ready
      assert.deepStrictEqual(g.log, [`ready_timeout@${READY}:1,2`]);
      assert.deepStrictEqual(g.lobby.seats.map((s) => [s.sessionId, s.ready]), [[a.sessionId, false]], "A stays, reset to Not Ready (D1-a)");
      assert.strictEqual(g.lobby.rosterVersion, 4, "exactly one roster change for both removals");
      assert.deepStrictEqual(g.registry.snapshot().map((e) => e.guestId), [a.guestId], "B and C released; A kept");
      assert.strictEqual(g.lobby.seatOf(b.sessionId), undefined);
      assert.strictEqual(g.lobby.removeSeat(c.sessionId), null, "their later onLeave is a no-op");
      assert.strictEqual(g.timers.isScheduled("waitingTtl"), true);
      g.scheduler.advance(TTL - 1);
      assert.strictEqual(g.log.length, 1);
      g.scheduler.advance(1);
      assert.deepStrictEqual(g.log.slice(1), [`ttl@${READY + TTL}:0`], "the waiting TTL restarted at the removal");
    });

    it("all Not Ready → every seat removed (one roster change); the room is empty", () => {
      const g = new Glue();
      g.join("a"); g.join("b");
      g.scheduler.advance(READY);
      assert.strictEqual(g.lobby.size, 0);
      assert.strictEqual(g.lobby.rosterVersion, 3);
      assert.strictEqual(g.registry.size, 0);
    });

    it("every seat Ready while draining → the expiry removes nothing and changes no version", () => {
      const g = new Glue();
      g.draining = true;
      const a = g.join("a"), b = g.join("b");
      g.ready(a.sessionId, true);
      g.ready(b.sessionId, true);
      const r = (() => { g.scheduler.advance(READY); return g.lobby; })();
      assert.strictEqual(r.size, 2);
      assert.strictEqual(r.rosterVersion, 2);
      assert.deepStrictEqual(g.log, [`ready_timeout@${READY}:`]);
      assert.deepStrictEqual(r.timerState(), { waitingTtl: false, readyTimeout: false });
    });

    it("ordering, final Ready first: the match starts and the timeout is cancelled (a late expiry is stale)", () => {
      const g = new Glue();
      const a = g.join("a"), b = g.join("b");
      g.ready(a.sessionId, true);
      g.scheduler.advance(READY - 1);
      g.ready(b.sessionId, true); // starts at READY-1
      g.scheduler.advance(10);
      assert.deepStrictEqual(g.log, [`start@${READY - 1}`]);
      assert.strictEqual(g.lobby.expireReadyTimeout(), null);
    });

    it("ordering, expiry first: Not Ready removed; its late Ready finds no seat; the Ready player's late command gets ROSTER_CHANGED", () => {
      const g = new Glue();
      const a = g.join("a"), b = g.join("b"); // v2
      g.ready(a.sessionId, true);
      g.scheduler.advance(READY); // B removed, v3
      assert.deepStrictEqual(g.ready(b.sessionId, true, 2).kind, "unseated");
      const late = g.ready(a.sessionId, true, 2);
      assert.strictEqual(resultOf(late).code, "ROSTER_CHANGED");
      assert.strictEqual(g.lobby.phase, "Waiting");
    });

    it("never runs after the start", () => {
      const g = new Glue();
      const a = g.join("a"), b = g.join("b");
      g.ready(a.sessionId, true);
      g.ready(b.sessionId, true);
      assert.strictEqual(g.lobby.expireReadyTimeout(), null);
      assert.strictEqual(g.lobby.size, 2);
    });
  });

  describe("command limit before the start (Q-6a, owner Option A; small cap 3)", () => {
    /** A (offender) and B seated, full; A used all 3 seqs; B Ready. */
    function atLimit() {
      const g = new Glue(2, 3);
      const a = g.join("a"), b = g.join("b"); // full at 0, v2
      g.ready(a.sessionId, true);
      g.ready(a.sessionId, false);
      g.ready(a.sessionId, false); // seq 3 = cap
      g.ready(b.sessionId, true);
      return { g, a, b };
    }

    it("L-1: the command at the limit → COMMAND_LIMIT, not executed, not recorded; no state changes before the removal", () => {
      const { g, a, b } = atLimit();
      const before = { roster: g.lobby.rosterSnapshot(), last: a.commandLog.lastSeq };
      const out = g.lobby.handleSetReady(a.sessionId, { seq: 4, ready: true, rosterVersion: 2 }, 0);
      assert.deepStrictEqual([out.kind, resultOf(out)], ["limit", { seq: 4, ok: false, code: "COMMAND_LIMIT" }]);
      assert.strictEqual(a.commandLog.lastSeq, before.last, "nothing consumed");
      assert.deepStrictEqual(g.lobby.rosterSnapshot(), before.roster, "A's flag (and everything else) unchanged");
      assert.strictEqual(g.lobby.seatOf(a.sessionId).ready, false);
      assert.strictEqual(g.lobby.seatOf(b.sessionId).ready, true);
      const again = g.lobby.handleSetReady(a.sessionId, { seq: 4, ready: true, rosterVersion: 2 }, 0);
      assert.strictEqual(again.kind, "limit", "no cached result for seq 4");
      assert.notStrictEqual(resultOf(again), resultOf(out));
    });

    it("L-2…L-5, L-7, L-8: only A is removed; B keeps seat/name/connection and its reservation; one roster change; B reset; Ready timeout cancelled; TTL restarts from the removal", () => {
      const { g, a, b } = atLimit();
      const bEntry = g.registry.snapshot().find((e) => e.guestId === b.guestId);
      g.scheduler.advance(200);
      assert.strictEqual(g.lobby.handleSetReady(a.sessionId, { seq: 4, ready: true, rosterVersion: 2 }, 0).kind, "limit");
      const r = g.leave(a.sessionId); // the room's Q-6a removal path
      assert.ok(r !== null);
      assert.strictEqual(r.removed.sessionId, a.sessionId);
      // L-2
      assert.deepStrictEqual(g.lobby.seats.map((s) => [s.seat, s.sessionId, s.displayName, s.connected]), [[1, b.sessionId, "Name b", true]]);
      // L-3
      assert.deepStrictEqual(g.registry.snapshot(), [bEntry], "B's reservation intact (same reservationId); A's released");
      // L-4
      assert.strictEqual(g.lobby.rosterVersion, 3);
      // L-5
      assert.strictEqual(g.lobby.seatOf(b.sessionId).ready, false);
      // L-7
      assert.strictEqual(g.timers.isScheduled("readyTimeout"), false);
      g.scheduler.advance(READY);
      assert.ok(!g.log.some((l) => l.startsWith("ready_timeout")), "the Ready timeout never fires");
      // L-8: TTL restarted at 200 → fires at 200 + TTL, not earlier
      g.scheduler.advance(TTL - READY - 1);
      assert.ok(!g.log.some((l) => l.startsWith("ttl@")));
      g.scheduler.advance(1);
      assert.deepStrictEqual(g.log, [`ttl@${200 + TTL}:1`]);
    });

    it("L-11: repeated handling is idempotent — a further over-limit message and A's later onLeave/onDrop remove nobody, keep rosterVersion and B's reservation", () => {
      const { g, a, b } = atLimit();
      g.lobby.handleSetReady(a.sessionId, { seq: 4, ready: true, rosterVersion: 2 }, 0);
      g.leave(a.sessionId);
      const version = g.lobby.rosterVersion;
      const bEntry = g.registry.snapshot();
      assert.deepStrictEqual(g.lobby.handleSetReady(a.sessionId, { seq: 5, ready: true, rosterVersion: version }, 0), { kind: "unseated" });
      assert.strictEqual(g.leave(a.sessionId), null, "onDrop");
      assert.strictEqual(g.leave(a.sessionId), null, "onLeave");
      assert.strictEqual(g.lobby.rosterVersion, version);
      assert.deepStrictEqual(g.registry.snapshot(), bEntry);
      assert.strictEqual(g.lobby.seatOf(b.sessionId).seat, 1);
      // A stale release with A's old reservation after A reserved elsewhere does not remove the newer entry.
      const newer = g.registry.tryReserve(a.guestId, "other-room", "s2");
      assert.ok(newer);
      assert.strictEqual(g.registry.release(a.guestId, a.reservationId), false);
      assert.ok(g.registry.has(a.guestId));
    });

    it("L-12 (unit part): the sole player at the limit is removed and the room is empty", () => {
      const g = new Glue(2, 1);
      const a = g.join("a");
      g.ready(a.sessionId, true);
      assert.strictEqual(g.ready(a.sessionId, false).kind, "limit");
      const r = g.leave(a.sessionId);
      assert.deepStrictEqual(r.remaining, []);
      assert.strictEqual(g.lobby.size, 0);
      assert.strictEqual(g.registry.size, 0);
    });
  });

  describe("after the start: abort (decision 6 stopgap; Q-6 command limit)", () => {
    function started(cap = 5) {
      const g = new Glue(2, cap);
      const a = g.join("a"), b = g.join("b");
      g.ready(a.sessionId, true);
      g.ready(b.sessionId, true);
      assert.strictEqual(g.lobby.phase, "InProgress");
      return { g, a, b };
    }

    it("abort is exactly once: phase Aborted, every seat returned with finalEventSeq, later departures find no seat", () => {
      const { g, a, b } = started();
      const r = g.lobby.abort();
      assert.ok(r !== null);
      assert.deepStrictEqual(r.removed.map((s) => s.sessionId), [a.sessionId, b.sessionId]);
      assert.strictEqual(r.finalEventSeq, 7);
      assert.deepStrictEqual(r.timers, STOP_ALL);
      assert.strictEqual(g.lobby.phase, "Aborted");
      assert.strictEqual(g.lobby.abort(), null);
      assert.strictEqual(g.lobby.seatOf(a.sessionId), undefined);
      assert.strictEqual(g.lobby.removeSeat(b.sessionId), null);
      assert.strictEqual(g.lobby.joinRefusal(), "NOT_WAITING");
    });

    it("abort is refused outside InProgress (Waiting, Closed)", () => {
      const lobby = new Lobby();
      lobby.open();
      lobby.addSeat(newSeat());
      assert.strictEqual(lobby.abort(), null);
      assert.strictEqual(lobby.phase, "Waiting");
      lobby.close();
      assert.strictEqual(lobby.abort(), null);
    });

    it("Q-6: at the cap after the start → COMMAND_LIMIT (nothing executed or cached); earlier seqs still replay identically; then the abort", () => {
      const { g, a } = started(3); // A used seq 1
      const r2 = g.ready(a.sessionId, false); // MATCH_ALREADY_STARTED (seq 2)
      const r3 = g.ready(a.sessionId, false); // seq 3 = cap
      assert.strictEqual(resultOf(r3).code, "MATCH_ALREADY_STARTED");
      const limit = g.lobby.handleSetReady(a.sessionId, { seq: 4, ready: true, rosterVersion: 2 }, 0);
      assert.deepStrictEqual([limit.kind, resultOf(limit)], ["limit", { seq: 4, ok: false, code: "COMMAND_LIMIT" }]);
      assert.strictEqual(a.commandLog.lastSeq, 3);
      assert.strictEqual(resultOf(g.lobby.handleSetReady(a.sessionId, { seq: 2, ready: false, rosterVersion: 2 }, 0)), resultOf(r2));
      const aborted = g.lobby.abort();
      assert.strictEqual(aborted.removed.length, 2, "every seat gets match_finished");
      assert.strictEqual(g.lobby.phase, "Aborted");
    });
  });

  // =========================================================================
  // M2.4 Stage 1: inactivity, Finished, linger, limiter
  // =========================================================================

  describe("M2.4 constants", () => {
    it("production values and defaults (decisions A, E, G, AM-5, AM-6)", () => {
      assert.strictEqual(INACTIVITY_ABORT_MS, 600000);
      assert.strictEqual(FINISHED_LINGER_MS, 30000);
      assert.strictEqual(COMMAND_BURST, 5);
      assert.strictEqual(COMMANDS_PER_SECOND, 5);
      assert.strictEqual(RESYNC_MIN_INTERVAL_MS, 2000);
      assert.strictEqual(DEFAULT_ROOM_TIMINGS.inactivityAbortMs, 600000);
      assert.strictEqual(DEFAULT_ROOM_TIMINGS.finishedLingerMs, 30000);
      assert.strictEqual(DEFAULT_ROOM_LIMITS.commandBurst, 5);
      assert.strictEqual(DEFAULT_ROOM_LIMITS.commandsPerSecond, 5);
      assert.strictEqual(DEFAULT_ROOM_LIMITS.resyncIntervalMs, 2000);
    });
  });

  describe("M2.4 inactivity and linger timers", () => {
    const INACT = 500;
    const LINGER = 300;

    /** Glue-like harness with all four timers wired to the lobby. */
    function wired() {
      const scheduler = new FakeScheduler();
      const lobby = new Lobby();
      const log: string[] = [];
      const timers: LobbyTimers = new LobbyTimers(scheduler, { inactivity: INACT, linger: LINGER }, {
        inactivity: () => { log.push(`inactivity@${scheduler.now}`); },
        linger: () => { log.push(`linger@${scheduler.now}`); },
      });
      lobby.open();
      const a = newSeat("a"), b = newSeat("b");
      lobby.addSeat(a); lobby.addSeat(b);
      for (const s of lobby.seats) forceReady(s);
      timers.apply(lobby.beginStart().timers);
      return { scheduler, lobby, log, timers, a, b };
    }

    it("inactivity starts at completeStart and fires at start + duration", () => {
      const { scheduler, lobby, log, timers } = wired();
      assert.strictEqual(lobby.inactivityRunning, false);
      timers.apply(lobby.completeStart(7).timers);
      assert.strictEqual(lobby.inactivityRunning, true);
      assert.strictEqual(timers.isScheduled("inactivity"), true);
      scheduler.advance(INACT - 1);
      assert.deepStrictEqual(log, []);
      scheduler.advance(1);
      assert.deepStrictEqual(log, [`inactivity@${INACT}`]);
    });

    it("inactivity stops on finishMatch, abort and close", () => {
      for (const how of ["finish", "abort", "close"] as const) {
        const { scheduler, lobby, log, timers } = wired();
        timers.apply(lobby.completeStart(7).timers);
        scheduler.advance(100);
        const plan = how === "finish" ? lobby.finishMatch().timers : how === "abort" ? lobby.abort().timers : lobby.close().timers;
        assert.strictEqual(plan.inactivity, "stop", how);
        timers.apply(plan);
        assert.strictEqual(lobby.inactivityRunning, false, how);
        assert.strictEqual(timers.isScheduled("inactivity"), false, how);
        scheduler.advance(INACT * 2);
        assert.ok(!log.some((l) => l.startsWith("inactivity")), how);
      }
    });

    it("linger starts on finishMatch and stops on expireLinger and close", () => {
      const f = wired();
      f.timers.apply(f.lobby.completeStart(7).timers);
      const fin = f.lobby.finishMatch();
      assert.deepStrictEqual(fin.timers, { waitingTtl: "keep", readyTimeout: "keep", inactivity: "stop", linger: "start" });
      f.timers.apply(fin.timers);
      assert.strictEqual(f.lobby.lingerRunning, true);
      f.scheduler.advance(LINGER);
      assert.deepStrictEqual(f.log, [`linger@${LINGER}`]);
      const exp = f.lobby.expireLinger();
      assert.deepStrictEqual(exp.timers, STOP_ALL);
      assert.strictEqual(f.lobby.lingerRunning, false);

      const c = wired();
      c.timers.apply(c.lobby.completeStart(7).timers);
      c.timers.apply(c.lobby.finishMatch().timers);
      c.timers.apply(c.lobby.close().timers);
      assert.strictEqual(c.lobby.lingerRunning, false);
      c.scheduler.advance(LINGER * 3);
      assert.ok(!c.log.some((l) => l.startsWith("linger")));
    });

    it("LobbyTimers still ignores timers without a handler or duration", () => {
      const scheduler = new FakeScheduler();
      const timers = new LobbyTimers(scheduler, { waitingTtl: TTL }, { waitingTtl: () => undefined });
      timers.apply({ waitingTtl: "keep", readyTimeout: "keep", inactivity: "start", linger: "start" });
      assert.strictEqual(scheduler.pending, 0);
    });
  });

  describe("M2.4 assignEvents, finishMatch, expireLinger, leaveFinished", () => {
    function inProgress() {
      const lobby = new Lobby();
      lobby.open();
      const a = newSeat("a"), b = newSeat("b");
      lobby.addSeat(a); lobby.addSeat(b);
      for (const s of lobby.seats) forceReady(s);
      lobby.beginStart();
      lobby.completeStart(7);
      return { lobby, a, b };
    }

    it("assignEvents continues after the start batch; count 0 gives toSeq = fromSeq - 1", () => {
      const { lobby } = inProgress();
      assert.deepStrictEqual(lobby.assignEvents(3), { fromSeq: 8, toSeq: 10 });
      assert.deepStrictEqual(lobby.assignEvents(0), { fromSeq: 11, toSeq: 10 });
      assert.deepStrictEqual(lobby.assignEvents(1), { fromSeq: 11, toSeq: 11 });
      assert.strictEqual(lobby.lastEventSeq, 11);
    });

    it("assignEvents is InProgress-only and rejects an invalid count", () => {
      const waiting = new Lobby();
      waiting.open();
      assert.throws(() => waiting.assignEvents(1), LobbyStateError);
      const { lobby } = inProgress();
      for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        assert.throws(() => lobby.assignEvents(bad), RangeError, String(bad));
      }
      assert.strictEqual(lobby.lastEventSeq, 7);
      lobby.finishMatch();
      assert.throws(() => lobby.assignEvents(1), LobbyStateError);
    });

    it("finishMatch is exactly once, retains the seats and sets Finished", () => {
      const { lobby, a, b } = inProgress();
      lobby.assignEvents(2);
      const r = lobby.finishMatch();
      assert.ok(r !== null);
      assert.strictEqual(lobby.phase, "Finished");
      assert.strictEqual(r.finalEventSeq, 9);
      assert.deepStrictEqual(r.seats.map((s) => s.sessionId), [a.sessionId, b.sessionId]);
      assert.strictEqual(lobby.size, 2);
      assert.ok(lobby.seatOf(a.sessionId) !== undefined);
      assert.strictEqual(lobby.finishMatch(), null);
      assert.strictEqual(lobby.joinRefusal(), "NOT_WAITING");
    });

    it("finishMatch is null outside InProgress, including after abort; abort is null in Finished (stale expiries)", () => {
      assert.strictEqual(new Lobby().finishMatch(), null);
      const x = inProgress();
      assert.ok(x.lobby.abort() !== null);
      assert.strictEqual(x.lobby.finishMatch(), null);
      const y = inProgress();
      assert.ok(y.lobby.finishMatch() !== null);
      assert.strictEqual(y.lobby.abort(), null);
      assert.strictEqual(y.lobby.phase, "Finished");
      assert.strictEqual(y.lobby.size, 2);
    });

    it("expireLinger: null unless Finished; closes, removes every seat, stops all timers; once only", () => {
      const w = inProgress();
      assert.strictEqual(w.lobby.expireLinger(), null);
      assert.strictEqual(w.lobby.phase, "InProgress");
      w.lobby.finishMatch();
      const r = w.lobby.expireLinger();
      assert.ok(r !== null);
      assert.deepStrictEqual(r.removed.map((s) => s.sessionId), [w.a.sessionId, w.b.sessionId]);
      assert.deepStrictEqual(r.timers, STOP_ALL);
      assert.strictEqual(w.lobby.phase, "Closed");
      assert.strictEqual(w.lobby.size, 0);
      assert.strictEqual(w.lobby.expireLinger(), null);
    });

    it("leaveFinished removes just that seat: no rosterVersion change, no Ready reset, exactly once", () => {
      const { lobby, a, b } = inProgress();
      lobby.finishMatch();
      const version = lobby.rosterVersion;
      const r = lobby.leaveFinished(a.sessionId);
      assert.ok(r !== null);
      assert.strictEqual(r.removed.sessionId, a.sessionId);
      assert.deepStrictEqual(r.remaining.map((s) => s.sessionId), [b.sessionId]);
      assert.strictEqual(lobby.rosterVersion, version);
      assert.strictEqual(lobby.seatOf(b.sessionId).ready, true, "no Ready reset");
      assert.strictEqual(lobby.phase, "Finished");
      assert.strictEqual(lobby.leaveFinished(a.sessionId), null);
      assert.strictEqual(lobby.leaveFinished("nobody"), null);
      const last = lobby.leaveFinished(b.sessionId);
      assert.deepStrictEqual(last.remaining, []);
      assert.strictEqual(lobby.phase, "Finished");
    });

    it("leaveFinished is null outside Finished", () => {
      const { lobby, a } = inProgress();
      assert.strictEqual(lobby.leaveFinished(a.sessionId), null);
      assert.strictEqual(lobby.size, 2);
      lobby.abort();
      assert.strictEqual(lobby.leaveFinished(a.sessionId), null);
      const waiting = new Lobby();
      waiting.open();
      const s = newSeat();
      waiting.addSeat(s);
      assert.strictEqual(waiting.leaveFinished(s.sessionId), null);
      assert.strictEqual(waiting.size, 1);
    });
  });

  describe("M2.4 set_ready command limiter (AM-5)", () => {
    function limited(allow: () => boolean, calls: number[] = []) {
      const lobby = new Lobby();
      lobby.open();
      const input: NewSeat = { ...newSeat("l"), commandLimiter: { tryTake: (t) => { calls.push(t); return allow(); } } };
      lobby.addSeat(input);
      return { lobby, input, calls };
    }

    it("a refused take returns a frozen, uncached RATE_LIMITED and consumes nothing", () => {
      let ok = false;
      const { lobby, input } = limited(() => ok);
      const msg = { seq: 1, ready: true, rosterVersion: lobby.rosterVersion };
      const out = lobby.handleSetReady(input.sessionId, msg, 42);
      assert.strictEqual(out.kind, "limited");
      assert.deepStrictEqual(resultOf(out), { seq: 1, ok: false, code: "RATE_LIMITED" });
      assert.ok(Object.isFrozen(resultOf(out)));
      assert.strictEqual(input.commandLog.lastSeq, 0);
      assert.strictEqual(lobby.seatOf(input.sessionId).ready, false);
      // Not cached: the same seq, once the limiter allows, is processed normally.
      ok = true;
      const retry = lobby.handleSetReady(input.sessionId, msg, 43);
      assert.strictEqual(retry.kind, "accepted");
      assert.deepStrictEqual(resultOf(retry), { seq: 1, ok: true });
      assert.strictEqual(input.commandLog.lastSeq, 1);
      assert.strictEqual(lobby.seatOf(input.sessionId).ready, true);
    });

    it("the limiter is consulted before the gate (a replay and a gap also consume a token) and receives nowMs", () => {
      const calls: number[] = [];
      let ok = true;
      const { lobby, input } = limited(() => ok, calls);
      lobby.handleSetReady(input.sessionId, { seq: 1, ready: true, rosterVersion: 1 }, 10);
      ok = false;
      const out = lobby.handleSetReady(input.sessionId, { seq: 1, ready: true, rosterVersion: 1 }, 11);
      assert.strictEqual(out.kind, "limited", "a would-be replay is limited first");
      const gap = lobby.handleSetReady(input.sessionId, { seq: 9, ready: true, rosterVersion: 1 }, 12);
      assert.strictEqual(gap.kind, "limited", "a would-be gap is limited first");
      assert.deepStrictEqual(calls, [10, 11, 12]);
      assert.strictEqual(input.commandLog.lastSeq, 1);
    });

    it("an unseated sender is ignored without consulting any limiter", () => {
      const calls: number[] = [];
      const { lobby } = limited(() => true, calls);
      assert.deepStrictEqual(lobby.handleSetReady("nobody", { seq: 1, ready: true, rosterVersion: 1 }, 5), { kind: "unseated" });
      assert.deepStrictEqual(calls, []);
    });
  });
});
