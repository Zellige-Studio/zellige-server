/**
 * `turn_options` (M2-A §8.5): the seat's server-computed choices, so the client needs no rules.
 * Read-only use of the engine; every array and object in the output is newly allocated.
 */
import { type Rank, type RondaGame, type Seat, cardId } from "../game/index.js";
import type { CapturePreviews, CardId, TurnOptions } from "../protocol/dto.js";
import { requireSeat, toCardIds } from "./projectEvent.js";

/** The seat-private choice fields shared by `turn_options` and `match_snapshot`. */
export interface SeatChoices {
  readonly legalCardIds: CardId[];
  readonly announceableRanks: Rank[];
  readonly capturePreviews: CapturePreviews;
}

/**
 * Computes `legalCardIds`, `announceableRanks` and `capturePreviews` for `seat`.
 * `capturePreviews` has exactly one key per legal card (`String(cardId)`); the value is the
 * table cards that card would capture, `[]` for a drop. Empty everything when it is not the
 * seat's turn (the engine returns no legal cards then).
 */
export function computeSeatChoices(seat: Seat, game: RondaGame): SeatChoices {
  requireSeat(seat);
  const legalCards = game.getLegalCards(seat);
  const legalCardIds = toCardIds(legalCards);

  const announceableRanks: Rank[] = [];
  for (const rank of game.getAnnounceableRanks(seat)) announceableRanks.push(rank);

  const capturePreviews: { [cardId: string]: CardId[] } = {};
  for (const card of legalCards) {
    capturePreviews[String(cardId(card))] = toCardIds(game.previewCaptures(card));
  }

  return { legalCardIds, announceableRanks, capturePreviews };
}

/** Builds the `turn_options` payload for `seat`. Throws RangeError for an invalid seat. */
export function turnOptions(seat: Seat, game: RondaGame, eventSeq: number): TurnOptions {
  const choices = computeSeatChoices(seat, game);
  return {
    eventSeq,
    legalCardIds: choices.legalCardIds,
    announceableRanks: choices.announceableRanks,
    capturePreviews: choices.capturePreviews,
  };
}
