/**
 * `match_snapshot` (M2-A §8.5) for one seat: the public game data, the seat's own hand and
 * choices, and the room data passed in by the room layer (`SnapshotContext`).
 *
 * - Uses only read-only members of the engine; never mutates the game.
 * - Never aliases an engine or context array/object: everything is copied field by field.
 * - Sealed announcements come from the context, never from the engine (owner decision).
 */
import { RondaGame, type Seat } from "../game/index.js";
import type {
  MatchFinishedMessage,
  MatchSnapshot,
  SealedAnnouncement,
  SnapshotContext,
  SnapshotSeat,
} from "../protocol/dto.js";
import { requireSeat, toCardIds } from "./projectEvent.js";
import { computeSeatChoices } from "./turnOptions.js";

function copySeat(seat: SnapshotSeat): SnapshotSeat {
  if (seat.graceRemainingMs !== undefined && seat.graceRemainingMs !== null) {
    return { displayName: seat.displayName, connected: seat.connected, graceRemainingMs: seat.graceRemainingMs };
  }
  return { displayName: seat.displayName, connected: seat.connected };
}

function copySealed(sealed: SealedAnnouncement): SealedAnnouncement {
  return { rank: sealed.rank, kind: sealed.kind };
}

function copyResult(result: MatchFinishedMessage): MatchFinishedMessage {
  const scores: number[] = [];
  for (const score of result.scores) scores.push(score);
  return { reason: result.reason, winnerSeat: result.winnerSeat, scores, finalEventSeq: result.finalEventSeq };
}

/**
 * Builds the `match_snapshot` payload for `seat`.
 * Throws RangeError for an invalid seat and Error when the match has not started (a programming error).
 */
export function buildSnapshot(seat: Seat, game: RondaGame, context: SnapshotContext): MatchSnapshot {
  requireSeat(seat);
  if (game === null || game === undefined) throw new TypeError("game is required.");
  if (context === null || context === undefined) throw new TypeError("context is required.");
  if (!game.isStarted) throw new Error("buildSnapshot called before the match started.");

  const scores: number[] = [];
  const pileCounts: number[] = [];
  const handCounts: number[] = [];
  for (let s = 0; s < RondaGame.PLAYER_COUNT; s++) {
    scores.push(game.getScore(s));
    pileCounts.push(game.getPileCount(s));
    handCounts.push(game.getHand(s).length); // the other seat's hand: its length only
  }

  const seats: SnapshotSeat[] = [];
  for (const s of context.seats) seats.push(copySeat(s));
  const yourSealedAnnouncements: SealedAnnouncement[] = [];
  for (const a of context.yourSealedAnnouncements) yourSealedAnnouncements.push(copySealed(a));

  const choices = computeSeatChoices(seat, game);

  const snapshot: { -readonly [K in keyof MatchSnapshot]: MatchSnapshot[K] } = {
    eventSeq: context.eventSeq,
    yourLastSeq: context.yourLastSeq,
    phase: context.phase,
    yourSeat: seat,
    dealer: game.dealer,
    currentPlayer: game.currentPlayer,
    deckRound: game.deckRound,
    dealNumber: game.dealNumber,
    scores,
    pileCounts,
    stockCount: game.stockCount,
    table: toCardIds(game.table),
    yourHand: toCardIds(game.getHand(seat)),
    handCounts,
    announceWindowOpen: game.isAnnounceWindowOpen,
    yourSealedAnnouncements,
    seats,
    legalCardIds: choices.legalCardIds,
    announceableRanks: choices.announceableRanks,
    capturePreviews: choices.capturePreviews,
  };
  // The key is omitted (not set to undefined) when there is no result yet.
  if (context.result !== undefined && context.result !== null) snapshot.result = copyResult(context.result);
  return snapshot;
}
