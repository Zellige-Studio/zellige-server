/**
 * Pure lobby state machine for `ronda_1v1` (M2.3 Implementation Plan rev 4, §2.1, §2.3, §3.1–§3.6;
 * M2-A §3.1–§3.5, §8.1; decisions 1, C-1, 2, 3a, 4, 6, 9; D1, D1-a, TR13 / R-D1.1–R-D1.11; Q-6, Q-6a).
 *
 * Colyseus-free, synchronous, no I/O, no logging, no clock. The room (`RondaRoom.ts`) is thin glue:
 * it asks the lobby for a **decision**, performs the side effects the decision names (registry
 * calls, Schema update, private messages, engine start) and hands the returned {@link TimerPlan} to
 * {@link LobbyTimers}, which drives an injected scheduler (the room's `this.clock` in production,
 * a fake scheduler in unit tests).
 *
 * Phases: `Waiting` → (`Starting`, internal only, C-1) → `InProgress` → `Aborted`; `Waiting` →
 * `Closed` (waiting TTL, dispose). `Closed` is also set by `close()` from any phase.
 *
 * Invariants (checked by `test/rooms/lobby.test.ts`):
 * - Seats are kept ordered by seat index; at most `seatCount`; one seat per `sessionId` and per
 *   `guestId`; a new seat takes the **lowest free** index.
 * - Every roster change (seat added or removed before the start) sets `ready = false` on **every**
 *   remaining seat (D1-a) and increments `rosterVersion` by exactly 1 (R-D1.11) — once per change,
 *   even when the Ready timeout removes several seats at once. `rosterVersion` is 0 at creation,
 *   never decreases, and is frozen after the start. A Ready toggle is not a roster change.
 * - Removal is exactly once per seat: a second removal for the same `sessionId` is `null`.
 * - Waiting TTL (decision 3a): running ⇔ `Waiting` and under capacity. It starts at creation; a
 *   join that leaves the room under capacity keeps it (no restart); the join that fills the room
 *   stops it; a removal from a full room restarts it from the removal time.
 * - Ready timeout (decision 4): starts on the transition to full; Ready toggles never touch it;
 *   cancelled when the room drops below full and at the start; on expiry it removes every Not
 *   Ready seat (one roster change) and the waiting TTL restarts.
 */
import type { CommandLog } from "../commands/commandLog.js";
import type { CommandResult, RoomPhase, RosterSeat, RosterSnapshot, SetReadyMessage } from "../protocol/dto.js";
import { commandFingerprint } from "../protocol/fingerprint.js";
import { CLIENT_MESSAGE } from "../protocol/messages.js";
import type { CommandLimiterLike, ResyncLimiterLike } from "./gameplayPorts.js";
import { SEAT_COUNT } from "./roomConfig.js";

/** The phases the lobby can be in. `Starting` exists only inside the synchronous start (C-1). */
export type LobbyPhase = Extract<RoomPhase, "Waiting" | "Starting" | "InProgress" | "Finished" | "Aborted" | "Closed">;

/** One occupied seat (M2-A §3.2). Server-only: `guestId`, `sessionId` and `reservationId` never reach the Schema. */
export interface LobbySeat {
  readonly seat: number;
  readonly guestId: string;
  readonly sessionId: string;
  readonly reservationId: string;
  readonly displayName: string;
  readonly connected: boolean;
  readonly ready: boolean;
  readonly commandLog: CommandLog;
  /** Per-seat command bucket (M2.4 decision G, AM-5). */
  readonly commandLimiter: CommandLimiterLike;
  /** Per-seat `resync` limiter (M2.4 decision F, AM-6). */
  readonly resyncLimiter: ResyncLimiterLike;
}

/** What the room passes to {@link Lobby.addSeat}. The lobby assigns the seat index. */
export interface NewSeat {
  readonly guestId: string;
  readonly sessionId: string;
  readonly reservationId: string;
  readonly displayName: string;
  readonly commandLog: CommandLog;
  readonly commandLimiter: CommandLimiterLike;
  readonly resyncLimiter: ResyncLimiterLike;
}

/**
 * - `start`: (re)start the timer from now (a running instance is cancelled first);
 * - `stop`: cancel it if it is running;
 * - `keep`: leave it exactly as it is (running or not).
 */
export type TimerAction = "start" | "stop" | "keep";

/** The timer transitions a lobby decision requires. */
export interface TimerPlan {
  readonly waitingTtl: TimerAction;
  readonly readyTimeout: TimerAction;
  /** M2.4 decision A (TEMPORARY, pending M2.7): the in-match inactivity abort. Absent = keep. */
  readonly inactivity?: TimerAction;
  /** M2.4 decision E: the `Finished` room linger. Absent = keep. */
  readonly linger?: TimerAction;
}

export type TimerName = keyof TimerPlan;

/** Why a join is refused before any reservation is attempted. Both map to `ROOM_NOT_JOINABLE`. */
export type JoinRefusal = "NOT_WAITING" | "FULL";

export interface SeatAdded {
  readonly seat: LobbySeat;
  readonly rosterVersion: number;
  readonly timers: TimerPlan;
}

export interface SeatRemoved {
  /** The removed seat: the room releases `removed.guestId` / `removed.reservationId` and sends `presence{seat, "left"}`. */
  readonly removed: LobbySeat;
  /** The seats still present (each already reset to Not Ready), ordered by seat. */
  readonly remaining: readonly LobbySeat[];
  readonly rosterVersion: number;
  readonly timers: TimerPlan;
}

export interface WaitingTtlExpired {
  /** Every seat that was waiting: each gets `matchmaking_timeout {}`, its reservation is released and the room closes. */
  readonly removed: readonly LobbySeat[];
  readonly timers: TimerPlan;
}

export interface ReadyTimeoutExpired {
  /** The Not Ready seats, removed: each gets `ready_timeout {}`, is released and closed with 4000. Empty when every seat was Ready (only possible while draining). */
  readonly removed: readonly LobbySeat[];
  /** The Ready seats that stay, reset to Not Ready when anything was removed (D1-a). */
  readonly remaining: readonly LobbySeat[];
  readonly rosterVersion: number;
  readonly timers: TimerPlan;
}

/**
 * The outcome of one `set_ready` (R-D1.11 order). `result` is always the exact object to send as
 * `command_result` to the sender (for an accepted seq, the frozen object `commit()` stored).
 * - `unseated`: no seat for this session → ignore (nothing sent, nothing consumed).
 * - `limited`: the seat's command limiter refused (AM-5): `RATE_LIMITED`, not cached, seq not consumed.
 * - `replay` / `conflict` / `gap`: the sequence gate answered; nothing changed.
 * - `limit`: `COMMAND_LIMIT`; nothing consumed or cached; the room then runs Q-6 / Q-6a.
 * - `rejected`: accepted seq, cached rule rejection (`MATCH_ALREADY_STARTED` or `ROSTER_CHANGED`); nothing changed.
 * - `accepted`: the sender's own flag is now `ready` (`changed` tells whether it was different); evaluate `canStart`.
 */
export type SetReadyOutcome =
  | { readonly kind: "unseated" }
  | { readonly kind: "limited"; readonly result: CommandResult }
  | { readonly kind: "replay" | "conflict" | "gap" | "limit" | "rejected"; readonly result: CommandResult }
  | { readonly kind: "accepted"; readonly result: CommandResult; readonly changed: boolean };

export interface StartBegun {
  /** Every seat, ordered by seat index (all connected and Ready). */
  readonly seats: readonly LobbySeat[];
  readonly timers: TimerPlan;
}

export interface StartCompleted {
  /** The room `eventSeq` range given to the start events: `fromSeq..toSeq` (inclusive). */
  readonly fromSeq: number;
  readonly toSeq: number;
  /** Keep everything; the inactivity timer starts now (the match is `InProgress`; AM-1). */
  readonly timers: TimerPlan;
}

export interface MatchFinished {
  /** Every seat, retained for `resync` during the linger. */
  readonly seats: readonly LobbySeat[];
  readonly finalEventSeq: number;
  readonly timers: TimerPlan;
}

export interface LingerExpired {
  /** Every seat still present: release each and disconnect. */
  readonly removed: readonly LobbySeat[];
  readonly timers: TimerPlan;
}

export interface FinishedLeft {
  readonly removed: LobbySeat;
  readonly remaining: readonly LobbySeat[];
}

export interface MatchAborted {
  /** Every seat that was in the match (now forgotten by the lobby): release each, notify the connected ones. */
  readonly removed: readonly LobbySeat[];
  /** The last room `eventSeq` sent (`finalEventSeq` of `match_finished`). */
  readonly finalEventSeq: number;
  readonly timers: TimerPlan;
}

export interface LobbyOptions {
  /** Seats in the room. Defaults to `SEAT_COUNT` (2); other values are for unit tests and future 2v2. */
  readonly seatCount?: number;
}

/** A programming error in the caller (the room); never shown to a client. */
export class LobbyStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LobbyStateError";
  }
}

interface MutableSeat {
  readonly seat: number;
  readonly guestId: string;
  readonly sessionId: string;
  readonly reservationId: string;
  readonly displayName: string;
  connected: boolean;
  ready: boolean;
  readonly commandLog: CommandLog;
  readonly commandLimiter: CommandLimiterLike;
  readonly resyncLimiter: ResyncLimiterLike;
}

const KEEP_ALL: TimerPlan = Object.freeze({ waitingTtl: "keep", readyTimeout: "keep" });
const STOP_ALL: TimerPlan = Object.freeze({ waitingTtl: "stop", readyTimeout: "stop", inactivity: "stop", linger: "stop" });
const START_INACTIVITY: TimerPlan = Object.freeze({ waitingTtl: "keep", readyTimeout: "keep", inactivity: "start" });
const FINISH_PLAN: TimerPlan = Object.freeze({ waitingTtl: "keep", readyTimeout: "keep", inactivity: "stop", linger: "start" });

export class Lobby {
  readonly seatCount: number;
  private currentPhase: LobbyPhase = "Waiting";
  private version = 0;
  private eventSeq = 0;
  /** Ordered by `seat`. */
  private readonly occupied: MutableSeat[] = [];
  private waitingTtlRunning = false;
  private readyTimeoutRunning = false;
  private inactivityRunningFlag = false;
  private lingerRunningFlag = false;
  private opened = false;

  constructor(options: LobbyOptions = {}) {
    const seatCount = options.seatCount ?? SEAT_COUNT;
    if (!Number.isSafeInteger(seatCount) || seatCount < 1 || seatCount > 255) {
      throw new RangeError("seatCount must be an integer in 1..255.");
    }
    this.seatCount = seatCount;
  }

  get phase(): LobbyPhase {
    return this.currentPhase;
  }

  /** TR13 / R-D1.11: 0 at creation, +1 per roster change; frozen after the start. */
  get rosterVersion(): number {
    return this.version;
  }

  /** The last room `eventSeq` assigned (0 before the start). */
  get lastEventSeq(): number {
    return this.eventSeq;
  }

  /** Occupied seats, ordered by seat index. The array is a copy; the seat objects are read-only views. */
  get seats(): readonly LobbySeat[] {
    return this.occupied.slice();
  }

  get size(): number {
    return this.occupied.length;
  }

  get isFull(): boolean {
    return this.occupied.length >= this.seatCount;
  }

  /** Which timers the lobby currently requires to be running. */
  timerState(): Readonly<Record<"waitingTtl" | "readyTimeout", boolean>> {
    return { waitingTtl: this.waitingTtlRunning, readyTimeout: this.readyTimeoutRunning };
  }

  /** Whether the lobby currently requires the inactivity timer (InProgress only). */
  get inactivityRunning(): boolean {
    return this.inactivityRunningFlag;
  }

  /** Whether the lobby currently requires the linger timer (Finished only). */
  get lingerRunning(): boolean {
    return this.lingerRunningFlag;
  }

  seatOf(sessionId: string): LobbySeat | undefined {
    return this.occupied.find((s) => s.sessionId === sessionId);
  }

  hasGuest(guestId: string): boolean {
    return this.occupied.some((s) => s.guestId === guestId);
  }

  /** The public roster (M2.1 `RosterSnapshot`): what the Schema mirrors and what `ROSTER_CHANGED` carries. */
  rosterSnapshot(): RosterSnapshot {
    return {
      rosterVersion: this.version,
      seats: this.occupied.map((s): RosterSeat => ({
        seat: s.seat,
        displayName: s.displayName,
        connected: s.connected,
        ready: s.ready,
      })),
    };
  }

  /**
   * Called once, from `onCreate`: the room is empty and under capacity, so the waiting TTL starts
   * (decision 3a).
   */
  open(): TimerPlan {
    if (this.opened) throw new LobbyStateError("open() may be called only once.");
    this.opened = true;
    this.waitingTtlRunning = true;
    return { waitingTtl: "start", readyTimeout: "keep" };
  }

  /** `null` when a join may proceed to the guest reservation; otherwise why it is refused. */
  joinRefusal(): JoinRefusal | null {
    if (this.currentPhase !== "Waiting") return "NOT_WAITING";
    if (this.isFull) return "FULL";
    return null;
  }

  /** The lowest free seat index, or `null` when full. */
  lowestFreeSeat(): number | null {
    for (let i = 0; i < this.seatCount; i++) {
      if (!this.occupied.some((s) => s.seat === i)) return i;
    }
    return null;
  }

  /**
   * Seats a reserved guest (the room called `registry.tryReserve` first). A roster change:
   * every seat Not Ready (D1-a), `rosterVersion + 1`. Timers: the join that fills the room stops
   * the waiting TTL and starts the Ready timeout; any other join keeps both unchanged.
   *
   * Throws {@link LobbyStateError} when the join is not allowed (the room checks
   * {@link joinRefusal} first) or the session/guest already holds a seat; nothing changes then.
   */
  addSeat(input: NewSeat): SeatAdded {
    const refusal = this.joinRefusal();
    if (refusal !== null) throw new LobbyStateError(`addSeat refused: ${refusal}`);
    if (this.occupied.some((s) => s.sessionId === input.sessionId)) throw new LobbyStateError("session already seated");
    if (this.occupied.some((s) => s.guestId === input.guestId)) throw new LobbyStateError("guest already seated");
    const index = this.lowestFreeSeat();
    if (index === null) throw new LobbyStateError("no free seat");

    const seat: MutableSeat = {
      seat: index,
      guestId: input.guestId,
      sessionId: input.sessionId,
      reservationId: input.reservationId,
      displayName: input.displayName,
      connected: true,
      ready: false,
      commandLog: input.commandLog,
      commandLimiter: input.commandLimiter,
      resyncLimiter: input.resyncLimiter,
    };
    const at = this.occupied.findIndex((s) => s.seat > index);
    if (at === -1) this.occupied.push(seat);
    else this.occupied.splice(at, 0, seat);
    this.rosterChanged();

    let timers: TimerPlan = KEEP_ALL;
    if (this.isFull) {
      this.waitingTtlRunning = false;
      this.readyTimeoutRunning = true;
      timers = { waitingTtl: "stop", readyTimeout: "start" };
    }
    return { seat, rosterVersion: this.version, timers };
  }

  /**
   * The pre-start leave path (decision 2; R-D1.6, R-D1.8), also used for the Q-6a command-limit
   * removal and for an `onJoin` rollback: removes the seat of `sessionId`, resets every remaining
   * seat to Not Ready (D1-a) and increments `rosterVersion` once. Timers: when the room was full,
   * the Ready timeout is cancelled and the waiting TTL restarts (decisions 3a, 4); otherwise both
   * are kept.
   *
   * Exactly once: returns `null` when `sessionId` holds no seat (a seatless client, a rolled-back
   * join, or a seat already removed). Throws {@link LobbyStateError} for a seated session outside
   * `Waiting` (after the start the room runs {@link abort} instead).
   */
  removeSeat(sessionId: string): SeatRemoved | null {
    const at = this.occupied.findIndex((s) => s.sessionId === sessionId);
    if (at === -1) return null;
    if (this.currentPhase !== "Waiting") throw new LobbyStateError("removeSeat is the pre-start leave path only");

    const wasFull = this.isFull;
    const [removed] = this.occupied.splice(at, 1);
    this.rosterChanged();

    let timers: TimerPlan = KEEP_ALL;
    if (wasFull) {
      this.waitingTtlRunning = true;
      this.readyTimeoutRunning = false;
      timers = { waitingTtl: "start", readyTimeout: "stop" };
    }
    return { removed, remaining: this.seats, rosterVersion: this.version, timers };
  }

  /**
   * `set_ready` (R-D1.3, R-D1.11, TR13), fully synchronous, in this order: seat lookup → sequence
   * limiter (AM-5: `RATE_LIMITED`, uncached, seq not consumed) → sequence gate (§8.1) → phase (`MATCH_ALREADY_STARTED`) → `rosterVersion` (`ROSTER_CHANGED` with the
   * current roster, for any difference) → set the sender's own flag → `{seq, ok: true}`.
   * Rule rejections and the success are committed (cached under the seq). Never touches timers
   * or `rosterVersion`. The payload is already validated by `SetReadySchema`.
   */
  handleSetReady(sessionId: string, message: SetReadyMessage, nowMs: number): SetReadyOutcome {
    const seat = this.occupied.find((s) => s.sessionId === sessionId);
    if (seat === undefined) return { kind: "unseated" };

    if (!seat.commandLimiter.tryTake(nowMs)) {
      return { kind: "limited", result: Object.freeze({ seq: message.seq, ok: false, code: "RATE_LIMITED" } as const) };
    }

    const gate = seat.commandLog.gate(message.seq, commandFingerprint(CLIENT_MESSAGE.SET_READY, message));
    if (gate.kind !== "accept") return { kind: gate.kind, result: gate.result };

    if (this.currentPhase !== "Waiting") {
      return { kind: "rejected", result: gate.commit({ seq: message.seq, ok: false, code: "MATCH_ALREADY_STARTED" }) };
    }
    if (message.rosterVersion !== this.version) {
      return {
        kind: "rejected",
        result: gate.commit({ seq: message.seq, ok: false, code: "ROSTER_CHANGED", roster: this.rosterSnapshot() }),
      };
    }
    const changed = seat.ready !== message.ready;
    seat.ready = message.ready;
    return { kind: "accepted", result: gate.commit({ seq: message.seq, ok: true }), changed };
  }

  /** R-D1.4 + decision 9: every seat filled, connected and Ready, not draining, still `Waiting`. */
  canStart(draining: boolean): boolean {
    return (
      this.currentPhase === "Waiting" &&
      this.occupied.length === this.seatCount &&
      this.occupied.every((s) => s.connected && s.ready) &&
      draining !== true
    );
  }

  /**
   * First step of the synchronous start (decision 1, C-1): phase `Starting` (internal only),
   * both timers stopped. Throws {@link LobbyStateError} unless the room is `Waiting` and full
   * with every seat connected and Ready (the room checks {@link canStart} first).
   */
  beginStart(): StartBegun {
    if (!this.canStart(false)) throw new LobbyStateError("beginStart: the start condition does not hold");
    this.currentPhase = "Starting";
    this.waitingTtlRunning = false;
    this.readyTimeoutRunning = false;
    this.inactivityRunningFlag = false;
    this.lingerRunningFlag = false;
    return { seats: this.seats, timers: STOP_ALL };
  }

  /** Last step of the start: assigns `eventSeq` to the `eventCount` start events and enters `InProgress`. */
  completeStart(eventCount: number): StartCompleted {
    if (this.currentPhase !== "Starting") throw new LobbyStateError("completeStart: not Starting");
    if (!Number.isSafeInteger(eventCount) || eventCount < 0) throw new RangeError("eventCount must be a non-negative integer.");
    const fromSeq = this.eventSeq + 1;
    this.eventSeq += eventCount;
    this.currentPhase = "InProgress";
    this.inactivityRunningFlag = true;
    return { fromSeq, toSeq: this.eventSeq, timers: START_INACTIVITY };
  }

  /**
   * Assigns the next `count` room `eventSeq` values (valid only in `InProgress`). `count` 0 returns
   * `toSeq = fromSeq - 1`.
   */
  assignEvents(count: number): { fromSeq: number; toSeq: number } {
    if (this.currentPhase !== "InProgress") throw new LobbyStateError("assignEvents: not InProgress");
    if (!Number.isSafeInteger(count) || count < 0) throw new RangeError("count must be a non-negative integer.");
    const fromSeq = this.eventSeq + 1;
    this.eventSeq += count;
    return { fromSeq, toSeq: this.eventSeq };
  }

  /**
   * The match ended normally (M2.4). Exactly once: `null` unless `InProgress`. Phase `Finished`;
   * seats are retained (resync during the linger); inactivity stops, linger starts.
   */
  finishMatch(): MatchFinished | null {
    if (this.currentPhase !== "InProgress") return null;
    this.currentPhase = "Finished";
    this.inactivityRunningFlag = false;
    this.lingerRunningFlag = true;
    return { seats: this.seats, finalEventSeq: this.eventSeq, timers: FINISH_PLAN };
  }

  /** The linger fired. `null` unless `Finished`. Phase `Closed`, every seat removed, all timers stopped. */
  expireLinger(): LingerExpired | null {
    if (this.currentPhase !== "Finished") return null;
    this.stopAllFlags();
    this.currentPhase = "Closed";
    const removed = this.occupied.splice(0, this.occupied.length);
    return { removed, timers: STOP_ALL };
  }

  /**
   * A seat leaves during the linger. Only valid in `Finished`; `null` otherwise or when the session
   * holds no seat (exactly once). No roster change, no `rosterVersion` change, no Ready reset, no abort.
   */
  leaveFinished(sessionId: string): FinishedLeft | null {
    if (this.currentPhase !== "Finished") return null;
    const at = this.occupied.findIndex((s) => s.sessionId === sessionId);
    if (at === -1) return null;
    const [removed] = this.occupied.splice(at, 1);
    return { removed, remaining: this.seats };
  }

  /**
   * Decision 4 expiry. `null` for a stale expiry (not `Waiting`, or the timeout is not running):
   * nothing changes. Otherwise every Not Ready seat is removed in **one** roster change (D1-a
   * reset of the remaining seats, `rosterVersion + 1`) and the waiting TTL restarts (the room is
   * under capacity again). When every seat is Ready (only possible while draining) nothing is
   * removed, no roster change happens and the timeout simply ends.
   */
  expireReadyTimeout(): ReadyTimeoutExpired | null {
    if (this.currentPhase !== "Waiting" || !this.readyTimeoutRunning) return null;
    this.readyTimeoutRunning = false;
    const removed = this.occupied.filter((s) => !s.ready);
    if (removed.length === 0) {
      return { removed: [], remaining: this.seats, rosterVersion: this.version, timers: { waitingTtl: "keep", readyTimeout: "stop" } };
    }
    for (const r of removed) this.occupied.splice(this.occupied.indexOf(r), 1);
    this.rosterChanged();
    this.waitingTtlRunning = true;
    return { removed, remaining: this.seats, rosterVersion: this.version, timers: { waitingTtl: "start", readyTimeout: "stop" } };
  }

  /**
   * Decision 6 / Q-6 abort (TEMPORARY M2.3 STOPGAP — replaced in M2.5). Exactly once: `null`
   * unless `InProgress`. Phase `Aborted`; every seat is removed and returned so the room can send
   * `match_finished`, release every reservation and disconnect; later departures find no seat.
   */
  abort(): MatchAborted | null {
    if (this.currentPhase !== "InProgress") return null;
    this.currentPhase = "Aborted";
    this.stopAllFlags();
    const removed = this.occupied.splice(0, this.occupied.length);
    return { removed, finalEventSeq: this.eventSeq, timers: STOP_ALL };
  }

  /**
   * The waiting TTL fired (decision 3a). Returns `null` for a stale expiry (the TTL is not
   * running or the room is no longer `Waiting`): nothing changes. Otherwise the room closes:
   * phase `Closed`, every seat removed (their later `onLeave`/`onDrop` are no-ops). No roster
   * change is counted: the room is terminating and nobody can act on the roster any more.
   */
  expireWaitingTtl(): WaitingTtlExpired | null {
    if (this.currentPhase !== "Waiting" || !this.waitingTtlRunning) return null;
    this.stopAllFlags();
    this.currentPhase = "Closed";
    const removed = this.occupied.splice(0, this.occupied.length);
    return { removed, timers: STOP_ALL };
  }

  /**
   * Terminal: the room is disposing (or failing closed). Every timer stops and every seat is
   * forgotten (the room's `onDispose` sweeps the registry with `releaseRoom`). Idempotent.
   */
  close(): { readonly removed: readonly LobbySeat[]; readonly timers: TimerPlan } {
    this.stopAllFlags();
    this.currentPhase = "Closed";
    const removed = this.occupied.splice(0, this.occupied.length);
    return { removed, timers: STOP_ALL };
  }

  private stopAllFlags(): void {
    this.waitingTtlRunning = false;
    this.readyTimeoutRunning = false;
    this.inactivityRunningFlag = false;
    this.lingerRunningFlag = false;
  }

  /** D1-a + R-D1.11, in the same synchronous step as the roster mutation. */
  private rosterChanged(): void {
    for (const s of this.occupied) s.ready = false;
    this.version += 1;
  }
}

// ---------------------------------------------------------------------------
// Timer driver
// ---------------------------------------------------------------------------

/** A cancellable scheduled callback. Colyseus `Delayed` satisfies it. */
export interface TimerHandle {
  clear(): void;
}

/** A one-shot scheduler. The room's `this.clock` (Colyseus `ClockTimer`) satisfies it. */
export interface TimerScheduler {
  setTimeout(callback: () => void, ms: number): TimerHandle;
}

/**
 * Applies {@link TimerPlan}s to a scheduler. Mechanical only: every decision comes from the
 * {@link Lobby}. A handler runs at most once per `start`, and never after a `stop` or `clearAll`.
 * Timers without a handler (and duration) are ignored.
 */
export class LobbyTimers {
  private readonly handles = new Map<TimerName, TimerHandle>();

  constructor(
    private readonly scheduler: TimerScheduler,
    private readonly durations: Readonly<Partial<Record<TimerName, number>>>,
    private readonly handlers: Readonly<Partial<Record<TimerName, () => void>>>,
  ) {
    for (const name of Object.keys(handlers) as TimerName[]) {
      const ms = durations[name];
      if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) {
        throw new RangeError(`timer ${name}: duration must be a positive number.`);
      }
    }
  }

  apply(plan: TimerPlan): void {
    for (const name of Object.keys(plan) as TimerName[]) {
      if (this.handlers[name] === undefined) continue;
      const action = plan[name];
      if (action === "stop") this.cancel(name);
      else if (action === "start") this.start(name);
    }
  }

  isScheduled(name: TimerName): boolean {
    return this.handles.has(name);
  }

  clearAll(): void {
    for (const name of [...this.handles.keys()]) this.cancel(name);
  }

  private start(name: TimerName): void {
    this.cancel(name);
    const handle = this.scheduler.setTimeout(() => {
      if (this.handles.get(name) !== handle) return; // superseded or cancelled
      this.handles.delete(name);
      this.handlers[name]();
    }, this.durations[name]);
    this.handles.set(name, handle);
  }

  private cancel(name: TimerName): void {
    const handle = this.handles.get(name);
    if (handle === undefined) return;
    this.handles.delete(name);
    handle.clear();
  }
}
