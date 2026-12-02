/**
 * `ronda_1v1` room (M2.3 Implementation Plan rev 4, §1.3, §2.3–§2.5, §3.1–§3.7; Decision Record
 * rev 7, decisions 1, C-1, 2, 3a, 4, 6, 7b, 9, 10; M2-A §3.1–§3.5, §8.1, §8.4, §8.5).
 *
 * Thin Colyseus glue over the pure {@link Lobby}:
 * - Work Stage 1: creation, public-only validation, server-assigned `creationSeq`, atomic guest
 *   reservation + seat assignment, pre-start leave/drop, waiting TTL, dispose sweep.
 * - Work Stage 2: `set_ready` (TR13), synchronous match start with `match_snapshot` +
 *   `match_events`, Ready timeout, command limit (Q-6 / Q-6a), post-start abort (decision 6),
 *   drain in `canStart`.
 *
 * Rules kept here:
 * - **Fixed errors only** (7b): `onCreate`/`onJoin` throw `matchmakingError(NAME)` values; any
 *   other failure becomes `INTERNAL_ERROR`. Raw messages never reach a client.
 * - **No `await`** in `onCreate`, `onJoin`, `onDrop`/`onLeave`, the `set_ready` handler (including
 *   the start) or timer callbacks: each runs in one synchronous block (M2-A §3.5, R-D1.5).
 * - **No reconnection hold is ever granted** (decision 2; M2.3 has no holds). No uncaught-exception hook.
 * - Client messages: `set_ready`, `play_card`, `announce`, `resync` (M2.4); anything else is unhandled.
 * - No logging; no room-wide sends (every message goes to one seat's client).
 *
 * Test-observable members (runtime only, not part of the public type): `lobby` (phase,
 * `rosterVersion`, `lastEventSeq`, `seats`, `seatOf`) and `game` (the `RondaGame`, `null` before the start).
 */
import { Room, ServerError, type AuthContext, type Client } from "colyseus";
import { CommandLog } from "../commands/commandLog.js";
import { RondaGame, type Seat } from "../game/index.js";
import { projectEvents } from "../projection/projectEvent.js";
import { AUTH_COLYSEUS_CODE, type AuthErrorName } from "../protocol/authErrors.js";
import type {
  AnnounceMessage,
  MatchEventsMessage,
  MatchFinishedMessage,
  MatchmakingTimeoutMessage,
  PlayCardMessage,
  PresenceMessage,
  ResyncMessage,
  SetReadyMessage,
  WelcomeMessage,
} from "../protocol/dto.js";
import { CLIENT_MESSAGE, SERVER_MESSAGE } from "../protocol/messages.js";
import { AnnounceSchema, PlayCardSchema, ResyncSchema, SetReadySchema } from "../protocol/validation.js";
import { PROTOCOL_VERSION, RULESET_V1, RULESET_VERSION } from "../protocol/version.js";
import { matchmakingError } from "../identity/matchmakingAuth.js";
import { ownDataValue } from "../identity/types.js";
import type { RoomDeps } from "../server/composition.js";
import { CommandRateLimiter, ResyncLimiter } from "./commandRateLimiter.js";
import { Gameplay, type FinishedRecord } from "./gameplay.js";
import { Lobby, LobbyTimers, type LobbySeat, type SeatRemoved, type TimerPlan } from "./lobby.js";
import {
  COMMAND_BURST,
  COMMANDS_PER_SECOND,
  FINISHED_LINGER_MS,
  INACTIVITY_ABORT_MS,
  RESYNC_MIN_INTERVAL_MS,
  SEAT_COUNT,
  SERVER_REMOVAL_CLOSE_CODE,
} from "./roomConfig.js";
import { READY_TIMEOUT, type ReadyTimeoutMessage } from "./roomMessages.js";
import { RondaRoomState, SeatState } from "./schema/RondaRoomState.js";

/** The only visibility M2.3 accepts (decision 10). */
const PUBLIC = "public" as const;

/** Process-wide room creation counter (D15-a, MM2): the first room gets 1. */
let lastCreationSeq = 0;

/** True when `options` carries an own data property `visibility` exactly equal to `"public"`. */
function isPublicVisibility(options: unknown): boolean {
  if (options === null || typeof options !== "object") return false;
  return ownDataValue(options, "visibility").value === PUBLIC;
}

/** `client.auth` as produced by the M2.2 authenticator (`{guestId, displayName}`), or `null`. */
function readIdentity(auth: unknown): { guestId: string; displayName: string } | null {
  if (auth === null || typeof auth !== "object") return null;
  const guestId = ownDataValue(auth, "guestId").value;
  const displayName = ownDataValue(auth, "displayName").value;
  if (typeof guestId !== "string" || guestId.length === 0 || typeof displayName !== "string") return null;
  return { guestId, displayName };
}

/** One of our fixed errors (code 7101–7113 with the matching name as message), unchanged; anything else → `INTERNAL_ERROR` (7b). */
function toPublicError(e: unknown): ServerError {
  if (e instanceof ServerError && typeof e.message === "string") {
    const code = (AUTH_COLYSEUS_CODE as Readonly<Record<string, number | undefined>>)[e.message];
    if (code !== undefined && code === e.code) return matchmakingError(e.message as AuthErrorName);
  }
  return matchmakingError("INTERNAL_ERROR");
}

/**
 * Builds the `ronda_1v1` room class over the composition-root services (plan §1.2, §1.3).
 * Register it as `defineRoom(createRondaRoom(deps)).filterBy(["visibility"]).sortBy({ creationSeq: 1 })`.
 */
export function createRondaRoom(deps: RoomDeps) {
  /** Monotonic ms for the per-seat limiters (M2.4 decision G); evaluated once. */
  const monotonicNow: () => number = deps.now ?? (() => performance.now());
  return class RondaRoom extends Room<{ state: RondaRoomState }> {
    /** Contract §5: the M2.2 authenticator; its `{guestId, displayName}` becomes `client.auth`. */
    static async onAuth(token: string, options: unknown, ctx: AuthContext): Promise<unknown> {
      return deps.authenticate(token, options, ctx);
    }

    private now(): number {
      return monotonicNow();
    }

    private lobby: Lobby;
    private timers: LobbyTimers;
    private gameplay: Gameplay;
    /** The engine, created at the start (decision 1); `null` before. */
    private game: RondaGame | null = null;

    onCreate(options: unknown): void {
      try {
        // Decision 10: public only; a missing or other value is INVALID_OPTIONS.
        if (!isPublicVisibility(options)) throw matchmakingError("INVALID_OPTIONS");

        // MM2 / decision 10: merge, and overwrite any client-supplied `creationSeq` (client filter
        // and sort options are copied into the new room's metadata before onCreate).
        lastCreationSeq += 1;
        const creationSeq = lastCreationSeq;
        void this.setMetadata({ ...(this.metadata ?? {}), visibility: PUBLIC, creationSeq });

        this.maxClients = SEAT_COUNT;
        this.autoDispose = true;

        const state = new RondaRoomState();
        state.phase = "Waiting";
        state.visibility = PUBLIC;
        state.seatCount = SEAT_COUNT;
        state.rosterVersion = 0;
        state.rulesetVersion = RULESET_VERSION;
        this.state = state;

        this.lobby = new Lobby({ seatCount: SEAT_COUNT });
        this.gameplay = new Gameplay({ lobby: this.lobby, rules: RULESET_V1 });
        this.timers = new LobbyTimers(
          this.clock,
          {
            waitingTtl: deps.timings.waitingTtlMs,
            readyTimeout: deps.timings.readyTimeoutMs,
            // TEMPORARY (decision A, pending M2.7): inactivity abort of an InProgress match.
            inactivity: deps.timings.inactivityAbortMs ?? INACTIVITY_ABORT_MS,
            linger: deps.timings.finishedLingerMs ?? FINISHED_LINGER_MS,
          },
          {
            waitingTtl: () => this.onWaitingTtlExpired(),
            readyTimeout: () => this.onReadyTimeoutExpired(),
            inactivity: () => this.onInactivityExpired(), // TEMPORARY, pending M2.7 (decision A)
            linger: () => this.onLingerExpired(),
          },
        );
        // Decision 3a: the waiting TTL runs from creation.
        this.timers.apply(this.lobby.open());

        // The only client message type in M2.3 (Q-1: no `resync`). An invalid payload is refused
        // by Colyseus with close code 4002 (M2-A §8.4): a leave before the start, an abort after.
        this.onMessage(CLIENT_MESSAGE.SET_READY, SetReadySchema, (client, message) => this.onSetReady(client, message));
        this.onMessage(CLIENT_MESSAGE.PLAY_CARD, PlayCardSchema, (client, message) => this.onPlayCard(client, message));
        this.onMessage(CLIENT_MESSAGE.ANNOUNCE, AnnounceSchema, (client, message) => this.onAnnounce(client, message));
        this.onMessage(CLIENT_MESSAGE.RESYNC, ResyncSchema, (client, message) => this.onResync(client, message));
      } catch (e) {
        throw toPublicError(e);
      }
    }

    /**
     * First synchronous block, no `await` (M2-A §3.5): checks → `tryReserve` → seat → roster change
     * → timers → Schema → `welcome` / `presence`. Any failure after `tryReserve` rolls back the seat
     * and the reservation, then throws a fixed error.
     */
    onJoin(client: Client, options: unknown, auth: unknown): void {
      let reservation: { guestId: string; reservationId: string } | null = null;
      let seated = false;
      let announced = false;
      try {
        // Decision 10: a missing `visibility` option bypasses the matchmaking filter.
        if (!isPublicVisibility(options)) throw matchmakingError("INVALID_OPTIONS");
        // Not `Waiting` (started, aborted, closed) or full → 7111.
        if (this.lobby.joinRefusal() !== null) throw matchmakingError("ROOM_NOT_JOINABLE");
        if (deps.drain.isDraining()) throw matchmakingError("SERVER_DRAINING"); // decision 9
        const identity = readIdentity(auth);
        if (identity === null) throw matchmakingError("INTERNAL_ERROR");

        const reserved = deps.registry.tryReserve(identity.guestId, this.roomId, client.sessionId);
        if (reserved === null) throw matchmakingError("ALREADY_IN_MATCH");
        reservation = { guestId: identity.guestId, reservationId: reserved.reservationId };

        const added = this.lobby.addSeat({
          guestId: identity.guestId,
          sessionId: client.sessionId,
          reservationId: reserved.reservationId,
          displayName: identity.displayName,
          commandLog: new CommandLog({ maxCommands: deps.limits.maxCommandsPerSeat }),
          commandLimiter: new CommandRateLimiter({
            burst: deps.limits.commandBurst ?? COMMAND_BURST,
            perSecond: deps.limits.commandsPerSecond ?? COMMANDS_PER_SECOND,
          }),
          resyncLimiter: new ResyncLimiter({ intervalMs: deps.limits.resyncIntervalMs ?? RESYNC_MIN_INTERVAL_MS }),
        });
        seated = true;

        // Decisions 3a, 4: the join that fills the room stops the waiting TTL and starts the Ready
        // timeout; any other join keeps both.
        this.applyTimers(added.timers);
        this.syncState();

        const welcome: WelcomeMessage = {
          protocolVersion: PROTOCOL_VERSION,
          rulesetVersion: RULESET_VERSION,
          roomId: this.roomId,
          yourSeat: added.seat.seat,
          seatCount: this.lobby.seatCount,
          visibility: PUBLIC,
          phase: "Waiting",
          yourLastSeq: added.seat.commandLog.lastSeq,
        };
        client.send(SERVER_MESSAGE.WELCOME, welcome);

        announced = true;
        const presence: PresenceMessage = { seat: added.seat.seat, status: "connected" };
        this.sendToSeats(this.lobby.seats.filter((s) => s.sessionId !== client.sessionId), SERVER_MESSAGE.PRESENCE, presence);
      } catch (e) {
        if (seated) this.rollbackSeat(client.sessionId, announced);
        if (reservation !== null) {
          try {
            deps.registry.release(reservation.guestId, reservation.reservationId);
          } catch {
            // The onDispose sweep (releaseRoom) still removes it.
          }
        }
        throw toPublicError(e);
      }
    }

    /** Decision 2: before the start a drop is a leave. Colyseus then also calls `onLeave` (a no-op: no seat). */
    onDrop(client: Client): void {
      this.handleDeparture(client);
    }

    onLeave(client: Client): void {
      this.handleDeparture(client);
    }

    /**
     * Deliberate no-op (no logging, no state change, no sends). Without it, Colyseus logs every
     * unhandled message type (e.g. `resync`, Q-1) with the room id and session id, in production
     * too (`RoomMessages.mjs` `#noHandler`), which plan §5.2 forbids. Defining it only replaces that
     * warning: Colyseus still disconnects the client with 4002 outside devMode, so before the start
     * it is a leave and after the start the decision-6 abort.
     */
    onUnhandledMessage(_client: Client, _type: string | number, _message: unknown): void {
      // Intentionally empty.
    }

    onDispose(): void {
      try {
        this.timers?.clearAll();
        this.lobby?.close();
      } finally {
        deps.registry.releaseRoom(this.roomId); // IR2: catches every path the others missed
      }
    }

    // -----------------------------------------------------------------------
    // set_ready, start, command limit
    // -----------------------------------------------------------------------

    /**
     * `set_ready` (R-D1.11), one synchronous block: gate → phase → `rosterVersion` → own flag →
     * `command_result` (the exact object `commit()` stored) → `canStart` → synchronous start.
     * At the command limit: `COMMAND_LIMIT` to the sender, then Q-6 (after the start) or Q-6a (before).
     */
    private onSetReady(client: Client, message: SetReadyMessage): void {
      try {
        const outcome = this.lobby.handleSetReady(client.sessionId, message, this.now());
        if (outcome.kind === "unseated") return; // defensive: a connected client always has a seat
        client.send(SERVER_MESSAGE.COMMAND_RESULT, outcome.result);
        if (outcome.kind === "limited") return; // AM-5: nothing consumed, no timers, no Q-6/Q-6a
        if (outcome.kind === "limit") {
          this.onCommandLimit(client);
          return;
        }
        if (outcome.kind !== "accepted") return;
        if (outcome.changed) this.syncState(); // a toggle: no roster change, no timer change
        // Decision 9: anything but an explicit `false` from the drain port counts as draining (fail closed).
        if (this.lobby.canStart(deps.drain.isDraining() !== false)) this.startMatch();
      } catch {
        this.failClosed();
      }
    }

    /** Common fault path (PQ-1): the cached INTERNAL_ERROR goes to the sender, then the match aborts. */
    private onGameplayFault(client: Client, result: object): void {
      client.send(SERVER_MESSAGE.COMMAND_RESULT, result);
      this.abortMatch(null);
    }

    /** `play_card`, one synchronous block (decisions C, D; AM-1, AM-3). */
    private onPlayCard(client: Client, message: PlayCardMessage): void {
      try {
        const out = this.gameplay.play(client.sessionId, message, this.now());
        if (out.kind === "unseated") return;
        if (out.kind === "played") {
          client.send(SERVER_MESSAGE.COMMAND_RESULT, out.result);
          const { fromSeq, toSeq, events } = out.batch;
          for (const s of this.lobby.seats) {
            const c = this.clients.get(s.sessionId);
            if (c === undefined) continue;
            const batch: MatchEventsMessage = { fromSeq, toSeq, events: projectEvents(s.seat as Seat, events) };
            c.send(SERVER_MESSAGE.MATCH_EVENTS, batch);
          }
          if (out.finished === null) {
            for (const s of this.lobby.seats) {
              this.clients.get(s.sessionId)?.send(SERVER_MESSAGE.TURN_OPTIONS, this.gameplay.turnOptionsFor(s.seat, toSeq));
            }
            this.applyTimers(out.timers);
          } else {
            this.enterFinished(out.finished);
          }
          return;
        }
        if (out.kind === "fault") {
          this.onGameplayFault(client, out.result);
          return;
        }
        client.send(SERVER_MESSAGE.COMMAND_RESULT, out.result);
        if (out.kind === "limit") this.onCommandLimit(client);
      } catch {
        this.failClosed();
      }
    }

    /** `announce`: the sealed result and the fresh `turn_options` go to the announcer only (decision C). */
    private onAnnounce(client: Client, message: AnnounceMessage): void {
      try {
        const out = this.gameplay.announce(client.sessionId, message, this.now());
        if (out.kind === "unseated") return;
        if (out.kind === "announced") {
          client.send(SERVER_MESSAGE.COMMAND_RESULT, out.result);
          const seat = this.lobby.seatOf(client.sessionId);
          if (seat !== undefined) {
            client.send(SERVER_MESSAGE.TURN_OPTIONS, this.gameplay.turnOptionsFor(seat.seat, this.lobby.lastEventSeq));
          }
          this.applyTimers(out.timers);
          return;
        }
        if (out.kind === "fault") {
          this.onGameplayFault(client, out.result);
          return;
        }
        client.send(SERVER_MESSAGE.COMMAND_RESULT, out.result);
        if (out.kind === "limit") this.onCommandLimit(client);
      } catch {
        this.failClosed();
      }
    }

    /** `resync`: a snapshot, or nothing at all (decision F). */
    private onResync(client: Client, message: ResyncMessage): void {
      try {
        const out = this.gameplay.resync(client.sessionId, message, this.now());
        if (out.kind === "snapshot") client.send(SERVER_MESSAGE.MATCH_SNAPSHOT, out.snapshot);
      } catch {
        this.failClosed();
      }
    }

    /** The match ended normally (decision E): result to every seat, reservations released, linger starts. */
    private enterFinished(finished: FinishedRecord): void {
      this.sendToSeats(finished.seats, SERVER_MESSAGE.MATCH_FINISHED, finished.message);
      for (const s of finished.seats) deps.registry.release(s.guestId, s.reservationId);
      this.applyTimers(finished.timers);
      this.syncState();
    }

    /** TEMPORARY, pending M2.7 (decision A, AM-2): inactivity abort. Stale expiry is a no-op. */
    private onInactivityExpired(): void {
      try {
        this.abortMatch(null);
      } catch {
        this.failClosed();
      }
    }

    private onLingerExpired(): void {
      try {
        if (this.lobby.expireLinger() === null) return;
        this.closeRoom();
      } catch {
        this.failClosed();
      }
    }

    /**
     * Decision 1, C-1, Q-3: no `await` from the final Ready to `InProgress`. `Starting` is internal
     * only (the Schema goes from `Waiting` to `InProgress`). No `turn_options` in M2.3.
     */
    private startMatch(): void {
      const begun = this.lobby.beginStart(); // phase Starting
      void this.lock().catch((): void => undefined); // explicit: never auto-unlocked (the flag is set synchronously)
      this.applyTimers(begun.timers); // cancel the Ready timeout and the waiting TTL
      for (const s of begun.seats) deps.registry.markInMatch(s.guestId, s.reservationId);

      const game = new RondaGame(RULESET_V1, deps.rngFactory());
      const events = game.startMatch(deps.matchStart?.() ?? {}); // matchStart: test-only seam (AM-8)
      this.game = game;
      this.gameplay.attachGame(game);
      const started = this.lobby.completeStart(events.length); // phase InProgress
      const { fromSeq, toSeq } = started;
      this.applyTimers(started.timers); // AM-1: the inactivity timer starts when the match is InProgress
      this.syncState();

      for (const s of begun.seats) {
        const client = this.clients.get(s.sessionId);
        if (client === undefined) continue;
        const seat = s.seat as Seat;
        client.send(
          SERVER_MESSAGE.MATCH_SNAPSHOT,
          this.gameplay.snapshotFor(seat),
        );
        const batch: MatchEventsMessage = { fromSeq, toSeq, events: projectEvents(seat, events) };
        client.send(SERVER_MESSAGE.MATCH_EVENTS, batch);
      }
    }

    /**
     * Plan §3.6, after `COMMAND_LIMIT` was sent (nothing executed or recorded).
     * - After the start (Q-6): abort the match for every seat.
     * - Before the start (Q-6a): remove only the offender through the pre-start leave lifecycle,
     *   then close its connection with 4000; its later `onLeave`/`onDrop` finds no seat.
     */
    private onCommandLimit(client: Client): void {
      const phase = this.lobby.phase;
      if (phase === "InProgress") {
        this.abortMatch(null);
        return;
      }
      if (phase !== "Waiting") return;
      const removed = this.removeBeforeStart(client.sessionId);
      if (removed === null) return; // already removed: nothing further
      client.leave(SERVER_REMOVAL_CLOSE_CODE);
    }

    // -----------------------------------------------------------------------
    // Departures, timers, abort
    // -----------------------------------------------------------------------

    /**
     * Seatless client (rejected or rolled-back join, or already removed) → no-op (IR2).
     * Before the start: the decision-2 leave path. After the start: the decision-6 abort.
     * Never throws (Colyseus would print the error); on an unexpected failure the room closes.
     */
    private handleDeparture(client: Client): void {
      try {
        if (this.lobby === undefined) return;
        if (this.lobby.seatOf(client.sessionId) === undefined) return;
        const phase = this.lobby.phase;
        if (phase === "Waiting") this.removeBeforeStart(client.sessionId);
        else if (phase === "InProgress") this.abortMatch(client.sessionId);
        else if (phase === "Finished") {
          const left = this.lobby.leaveFinished(client.sessionId);
          if (left === null) return;
          const presence: PresenceMessage = { seat: left.removed.seat, status: "left" };
          this.sendToSeats(left.remaining, SERVER_MESSAGE.PRESENCE, presence);
          if (left.remaining.length === 0) this.closeRoom();
        }
      } catch {
        this.failClosed();
      }
    }

    /**
     * The pre-start removal (decision 2; Q-6a steps 3–9), one synchronous block: remove the seat
     * (exactly once) → release only its reservation → D1-a reset + `rosterVersion + 1` → Schema →
     * `presence{left}` to the remaining seats → if the room was full, cancel the Ready timeout and
     * restart the waiting TTL. `creationSeq`, metadata and the lock are untouched.
     */
    private removeBeforeStart(sessionId: string): SeatRemoved | null {
      const result = this.lobby.removeSeat(sessionId);
      if (result === null) return null;
      deps.registry.release(result.removed.guestId, result.removed.reservationId);
      this.syncState();
      const presence: PresenceMessage = { seat: result.removed.seat, status: "left" };
      this.sendToSeats(result.remaining, SERVER_MESSAGE.PRESENCE, presence);
      this.applyTimers(result.timers);
      return result;
    }

    /**
     * TEMPORARY M2.3 STOPGAP — replaced in M2.5 (decision 6; Q-6 reuses it).
     * Exactly once: `match_finished {abandoned, winnerSeat -1, scores, finalEventSeq}` to every
     * seat except `departedSessionId` → release every reservation → close with 4000 → dispose.
     * No statistics, no forfeit attribution.
     */
    private abortMatch(departedSessionId: string | null): void {
      // TEMPORARY M2.3 STOPGAP — replaced in M2.5
      const aborted = this.lobby.abort();
      if (aborted === null) return;
      this.applyTimers(aborted.timers);
      const scores: number[] = [];
      for (let s = 0; s < RondaGame.PLAYER_COUNT; s++) scores.push(this.game === null ? 0 : this.game.getScore(s));
      const finished: MatchFinishedMessage = { reason: "abandoned", winnerSeat: -1, scores, finalEventSeq: aborted.finalEventSeq };
      this.sendToSeats(aborted.removed.filter((s) => s.sessionId !== departedSessionId), SERVER_MESSAGE.MATCH_FINISHED, finished);
      for (const s of aborted.removed) deps.registry.release(s.guestId, s.reservationId);
      this.closeRoom();
    }

    /** Decision 3a expiry: `matchmaking_timeout {}` to each waiting seat, release, close with 4000. */
    private onWaitingTtlExpired(): void {
      try {
        const expiry = this.lobby.expireWaitingTtl();
        if (expiry === null) return; // stale: the TTL was stopped by an earlier handler
        this.applyTimers(expiry.timers);
        const timeout: MatchmakingTimeoutMessage = {};
        this.sendToSeats(expiry.removed, SERVER_MESSAGE.MATCHMAKING_TIMEOUT, timeout);
        for (const seat of expiry.removed) deps.registry.release(seat.guestId, seat.reservationId);
        this.closeRoom();
      } catch {
        this.failClosed();
      }
    }

    /**
     * Decision 4 expiry, one synchronous block: `ready_timeout {}` to each Not Ready seat and its
     * removal (release) in **one** roster change (D1-a reset, `rosterVersion + 1`) → Schema →
     * `presence{left}` to the remaining seats → waiting TTL restart → close each removed client
     * with 4000 (their later `onLeave` finds no seat). When **every** seat is removed the room is
     * instead closed through {@link closeRoom} (`disconnect(4000)`: the listing leaves matchmaking
     * at once, so an emptied room cannot be refilled by a concurrent join; decision 4).
     */
    private onReadyTimeoutExpired(): void {
      try {
        const expiry = this.lobby.expireReadyTimeout();
        if (expiry === null) return; // stale: the start or a departure got there first
        this.applyTimers(expiry.timers);
        if (expiry.removed.length === 0) return; // every seat Ready (only while draining)
        const message: ReadyTimeoutMessage = {};
        this.sendToSeats(expiry.removed, READY_TIMEOUT, message);
        for (const s of expiry.removed) deps.registry.release(s.guestId, s.reservationId);
        this.syncState();
        for (const s of expiry.removed) {
          const presence: PresenceMessage = { seat: s.seat, status: "left" };
          this.sendToSeats(expiry.remaining, SERVER_MESSAGE.PRESENCE, presence);
        }
        if (expiry.remaining.length === 0) {
          this.closeRoom(); // every seat removed: close all clients with 4000, unlist, dispose
          return;
        }
        for (const s of expiry.removed) this.clients.get(s.sessionId)?.leave(SERVER_REMOVAL_CLOSE_CODE);
      } catch {
        this.failClosed();
      }
    }

    /** Undo a seat added by a failed `onJoin` (rollback, IR2). Best effort; never throws. */
    private rollbackSeat(sessionId: string, announced: boolean): void {
      try {
        const result = this.lobby.removeSeat(sessionId);
        if (result === null) return;
        this.applyTimers(result.timers);
        this.syncState();
        if (announced) {
          const presence: PresenceMessage = { seat: result.removed.seat, status: "left" };
          this.sendToSeats(result.remaining, SERVER_MESSAGE.PRESENCE, presence);
        }
      } catch {
        // The fixed error is still thrown by the caller; the dispose sweep cleans up the registry.
      }
    }

    private applyTimers(plan: TimerPlan): void {
      this.timers.apply(plan);
    }

    /** Private per-seat delivery (never a room-wide send). */
    private sendToSeats(seats: readonly LobbySeat[], type: string, payload: object): void {
      for (const seat of seats) this.clients.get(seat.sessionId)?.send(type, payload);
    }

    /** Mirrors the lobby into the public Schema: occupied seats only, ordered by seat (Q-4). */
    private syncState(): void {
      const roster = this.lobby.rosterSnapshot();
      const entries = this.state.seats;
      for (let i = entries.length - 1; i >= 0; i--) {
        const seat = entries[i].seat;
        if (!roster.seats.some((s) => s.seat === seat)) entries.splice(i, 1);
      }
      roster.seats.forEach((s, i) => {
        let entry = entries[i];
        if (entry === undefined || entry.seat !== s.seat) {
          entry = new SeatState();
          entry.seat = s.seat;
          entries.splice(i, 0, entry);
        }
        entry.displayName = s.displayName;
        entry.connected = s.connected;
        entry.ready = s.ready;
      });
      this.state.rosterVersion = roster.rosterVersion;
      this.state.phase = this.lobby.phase;
    }

    /** Server-initiated removal of every client (Q-5: close code 4000), then dispose. */
    private closeRoom(): void {
      this.timers?.clearAll();
      this.disconnect(SERVER_REMOVAL_CLOSE_CODE).catch((): void => undefined);
    }

    /** Unexpected internal failure: terminate the room rather than continue in an unknown state. */
    private failClosed(): void {
      try {
        this.lobby?.close();
        this.closeRoom();
      } catch {
        // disconnect() only throws during onCreate, which never reaches here.
      }
    }
  };
}

/** The room class produced by {@link createRondaRoom}. */
export type RondaRoomClass = ReturnType<typeof createRondaRoom>;
