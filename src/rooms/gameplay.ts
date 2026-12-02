/**
 * Pure gameplay pipeline for `play_card`, `announce` and `resync` (M2.4 Implementation Plan rev 1,
 * §2.1, §2.4, §2.5, §2.6; decisions A-G; AM-1, AM-5, AM-6).
 *
 * Colyseus-free, fully synchronous, no clock: time arrives only as `nowMs`. It returns
 * outcomes; the room performs every send, timer and registry side effect. Engine events are handed
 * over raw (the room projects them); no object is built from an engine event here.
 */
import { cardFromId, containsCard, type Card, type GameEvent, type RondaGame, type RulesConfig, type Seat } from "../game/index.js";
import { buildSnapshot } from "../projection/snapshot.js";
import { turnOptions } from "../projection/turnOptions.js";
import type {
  AnnounceMessage,
  CommandResult,
  MatchFinishedMessage,
  MatchSnapshot,
  PlayCardMessage,
  ResyncMessage,
  TurnOptions,
} from "../protocol/dto.js";
import { commandFingerprint } from "../protocol/fingerprint.js";
import { CLIENT_MESSAGE } from "../protocol/messages.js";
import type { Lobby, LobbySeat, TimerPlan } from "./lobby.js";
import { SealedBook, sealedKindFor } from "./sealedAnnouncements.js";

export interface EventBatch {
  readonly fromSeq: number;
  readonly toSeq: number;
  readonly events: readonly GameEvent[];
}

export interface FinishedRecord {
  readonly message: MatchFinishedMessage;
  readonly seats: readonly LobbySeat[];
  readonly timers: TimerPlan;
}

type RejectionKind = "limited" | "replay" | "conflict" | "gap" | "limit" | "rejected" | "fault";

export type PlayOutcome =
  | { readonly kind: "unseated" }
  | { readonly kind: RejectionKind; readonly result: CommandResult }
  | {
      readonly kind: "played";
      readonly result: CommandResult;
      readonly batch: EventBatch;
      readonly finished: FinishedRecord | null;
      readonly timers: TimerPlan;
    };

export type AnnounceOutcome =
  | { readonly kind: "unseated" }
  | { readonly kind: RejectionKind; readonly result: CommandResult }
  | { readonly kind: "announced"; readonly result: CommandResult; readonly timers: TimerPlan };

export type ResyncOutcome =
  | { readonly kind: "ignored" }
  | { readonly kind: "snapshot"; readonly snapshot: MatchSnapshot };

export interface GameplayOptions {
  readonly lobby: Lobby;
  readonly rules: Pick<RulesConfig, "quadCountsAsTringla">;
}

/** AM-1: the only plan that restarts the inactivity timer; carried only by `played` / `announced`. */
const INACTIVITY_START: TimerPlan = Object.freeze({ waitingTtl: "keep", readyTimeout: "keep", inactivity: "start" });

type Gate = Extract<ReturnType<LobbySeat["commandLog"]["gate"]>, { kind: "accept" }>;

export class Gameplay {
  private readonly lobby: Lobby;
  private readonly rules: Pick<RulesConfig, "quadCountsAsTringla">;
  private readonly book = new SealedBook();
  private game: RondaGame | null = null;
  private finalResult: MatchFinishedMessage | null = null;

  constructor(options: GameplayOptions) {
    this.lobby = options.lobby;
    this.rules = options.rules;
  }

  attachGame(game: RondaGame): void {
    if (this.game !== null) throw new Error("attachGame: a game is already attached.");
    this.game = game;
  }

  get result(): MatchFinishedMessage | null {
    return this.finalResult;
  }

  play(sessionId: string, message: PlayCardMessage, nowMs: number): PlayOutcome {
    const seat = this.lobby.seatOf(sessionId);
    if (seat === undefined) return { kind: "unseated" };
    const pre = this.preamble(seat, message.seq, commandFingerprint(CLIENT_MESSAGE.PLAY_CARD, message), nowMs);
    if (pre.kind !== "accept") return pre;
    const gate = pre.gate;
    const reject = (code: "NOT_YOUR_TURN" | "CARD_NOT_IN_HAND" | "ILLEGAL_CARD"): PlayOutcome => ({
      kind: "rejected",
      result: gate.commit({ seq: message.seq, ok: false, code }),
    });
    const game = this.requireGame();

    if (seat.seat !== game.currentPlayer) return reject("NOT_YOUR_TURN");
    let card: Card;
    try {
      card = cardFromId(message.cardId);
    } catch {
      return reject("CARD_NOT_IN_HAND");
    }
    if (!containsCard(game.getHand(seat.seat), card)) return reject("CARD_NOT_IN_HAND");
    if (!game.canPlay(seat.seat, card)) return reject("ILLEGAL_CARD");

    let events: readonly GameEvent[];
    try {
      events = game.playCard(seat.seat, card);
    } catch {
      return { kind: "fault", result: gate.commit({ seq: message.seq, ok: false, code: "INTERNAL_ERROR" }) };
    }

    const result = gate.commit({ seq: message.seq, ok: true });
    const range = this.lobby.assignEvents(events.length);
    const batch: EventBatch = { fromSeq: range.fromSeq, toSeq: range.toSeq, events };
    if (events.some((e) => e.type === "announcementsResolved")) this.book.clear();

    const ended = events.find((e) => e.type === "matchEnded");
    if (ended !== undefined && ended.type === "matchEnded") {
      const done = this.lobby.finishMatch();
      this.book.clear();
      const message: MatchFinishedMessage = {
        reason: "normal",
        winnerSeat: ended.winner,
        scores: [...ended.scores],
        finalEventSeq: batch.toSeq,
      };
      this.finalResult = message;
      if (done !== null) {
        return {
          kind: "played",
          result,
          batch,
          finished: { message, seats: done.seats, timers: done.timers },
          timers: done.timers,
        };
      }
      return { kind: "played", result, batch, finished: null, timers: INACTIVITY_START };
    }
    return { kind: "played", result, batch, finished: null, timers: INACTIVITY_START };
  }

  announce(sessionId: string, message: AnnounceMessage, nowMs: number): AnnounceOutcome {
    const seat = this.lobby.seatOf(sessionId);
    if (seat === undefined) return { kind: "unseated" };
    const pre = this.preamble(seat, message.seq, commandFingerprint(CLIENT_MESSAGE.ANNOUNCE, message), nowMs);
    if (pre.kind !== "accept") return pre;
    const gate = pre.gate;
    const notAllowed = (): AnnounceOutcome => ({
      kind: "rejected",
      result: gate.commit({ seq: message.seq, ok: false, code: "ANNOUNCE_NOT_ALLOWED" }),
    });
    const game = this.requireGame();
    const rank = message.rank;

    if (!game.getAnnounceableRanks(seat.seat).includes(rank)) return notAllowed();
    const kind = sealedKindFor(game.getHand(seat.seat), rank, this.rules); // before the engine call
    let ok: boolean;
    try {
      ok = game.announce(seat.seat, rank);
    } catch {
      return { kind: "fault", result: gate.commit({ seq: message.seq, ok: false, code: "INTERNAL_ERROR" }) };
    }
    if (!ok) return notAllowed();

    this.book.record(seat.seat as Seat, { rank, kind });
    const result = gate.commit({ seq: message.seq, ok: true, sealed: { rank, kind } });
    return { kind: "announced", result, timers: INACTIVITY_START };
  }

  resync(sessionId: string, _message: ResyncMessage, nowMs: number): ResyncOutcome {
    const seat = this.lobby.seatOf(sessionId);
    if (seat === undefined) return { kind: "ignored" };
    const phase = this.lobby.phase;
    if (phase !== "InProgress" && phase !== "Finished") return { kind: "ignored" };
    if (!seat.resyncLimiter.allow(nowMs)) return { kind: "ignored" };
    return { kind: "snapshot", snapshot: this.snapshotFor(seat.seat) };
  }

  snapshotFor(seat: number): MatchSnapshot {
    const game = this.requireGame();
    const mine = this.seatAt(seat);
    const context = {
      eventSeq: this.lobby.lastEventSeq,
      yourLastSeq: mine.commandLog.lastSeq,
      phase: this.lobby.phase,
      seats: this.lobby.seats.map((s) => ({ displayName: s.displayName, connected: s.connected })),
      yourSealedAnnouncements: this.book.listFor(seat as Seat),
      ...(this.finalResult !== null ? { result: this.finalResult } : {}),
    };
    return buildSnapshot(seat as Seat, game, context);
  }

  turnOptionsFor(seat: number, eventSeq: number): TurnOptions {
    return turnOptions(seat as Seat, this.requireGame(), eventSeq);
  }

  // ---------------------------------------------------------------------------

  /** Limiter → gate → phase. Returns the early outcome, or the accepted gate. */
  private preamble(
    seat: LobbySeat,
    seq: number,
    fingerprint: string,
    nowMs: number,
  ):
    | { readonly kind: "accept"; readonly gate: Gate }
    | { readonly kind: RejectionKind; readonly result: CommandResult } {
    if (!seat.commandLimiter.tryTake(nowMs)) {
      return { kind: "limited", result: Object.freeze({ seq, ok: false, code: "RATE_LIMITED" } as const) };
    }
    const gate = seat.commandLog.gate(seq, fingerprint);
    if (gate.kind !== "accept") return { kind: gate.kind, result: gate.result };
    if (this.lobby.phase !== "InProgress") {
      return { kind: "rejected", result: gate.commit({ seq, ok: false, code: "MATCH_NOT_ACTIVE" }) };
    }
    return { kind: "accept", gate };
  }

  private seatAt(seat: number): LobbySeat {
    const found = this.lobby.seats.find((s) => s.seat === seat);
    if (found === undefined) throw new RangeError(`No seat ${seat}.`);
    return found;
  }

  private requireGame(): RondaGame {
    if (this.game === null) throw new Error("No game attached.");
    return this.game;
  }
}

