/**
 * Per-seat event projection (M2-A §9.2). Turns one engine event into what one seat may see.
 *
 * - The switch on `event.type` is exhaustive: a new engine event type fails the build (the
 *   `never` default) and, at run time, an unknown type throws.
 * - Every output is a fresh object literal built field by field. Nothing is spread, assigned or
 *   cloned from the engine event, so a new engine field can never leak silently.
 * - Every Card becomes `cardId(card)`; every array in the output is newly allocated.
 * - `dealStarted` is the only per-seat event: the other seat's hand is read only for its length.
 */
import { type Card, type GameEvent, type Seat, RondaGame, cardId } from "../game/index.js";
import type { CardId, ProjectedAnnouncement, ProjectedEvent } from "../protocol/dto.js";

/** Returns `seat` when it is a valid seat index (0..PLAYER_COUNT-1); throws RangeError otherwise. */
export function requireSeat(seat: Seat): Seat {
  if (typeof seat !== "number" || !Number.isInteger(seat) || seat < 0 || seat >= RondaGame.PLAYER_COUNT) {
    throw new RangeError(`Seat must be 0 or 1, got ${String(seat)}.`);
  }
  return seat;
}

/** Card ids of `cards`, in order, as a new array. */
export function toCardIds(cards: readonly Card[]): CardId[] {
  const ids: CardId[] = [];
  for (const card of cards) ids.push(cardId(card));
  return ids;
}

/** Projects one engine event for `seat`. Throws RangeError for an invalid seat, Error for an unknown event type. */
export function projectEvent(seat: Seat, event: GameEvent): ProjectedEvent {
  requireSeat(seat);
  if (event === null || typeof event !== "object") throw new TypeError("event must be an engine event object.");

  switch (event.type) {
    case "deckStarted":
      return { type: "deckStarted", deckRound: event.deckRound, dealer: event.dealer };

    case "dealStarted": {
      const handCounts: number[] = [];
      for (const hand of event.hands) handCounts.push(hand.length);
      return {
        type: "dealStarted",
        dealNumber: event.dealNumber,
        yourHand: toCardIds(event.hands[seat]),
        handCounts,
        stockRemaining: event.stockRemaining,
      };
    }

    case "turnStarted":
      return { type: "turnStarted", seat: event.seat };

    case "cardPlayed":
      return {
        type: "cardPlayed",
        seat: event.seat,
        card: cardId(event.card),
        captured: toCardIds(event.captured),
        isCapture: event.isCapture,
      };

    case "announcementsResolved": {
      const announcements: ProjectedAnnouncement[] = [];
      for (const a of event.announcements) {
        announcements.push({ seat: a.seat, rank: a.rank, isTringla: a.isTringla, value: a.value, count: a.count });
      }
      return { type: "announcementsResolved", announcements, winner: event.winner };
    }

    case "scoreAwarded":
      return {
        type: "scoreAwarded",
        seat: event.seat,
        points: event.points,
        requested: event.requested,
        reason: event.reason,
        newScore: event.newScore,
      };

    case "deckTallied": {
      const pileCounts: number[] = [];
      for (const count of event.pileCounts) pileCounts.push(count);
      return {
        type: "deckTallied",
        leftover: toCardIds(event.leftover),
        leftoverTo: event.leftoverTo,
        lastCapturer: event.lastCapturer,
        pileCounts,
        dealer: event.dealer,
      };
    }

    case "matchEnded": {
      const scores: number[] = [];
      for (const score of event.scores) scores.push(score);
      return { type: "matchEnded", winner: event.winner, scores };
    }

    default: {
      const unhandled: never = event;
      const type: unknown = (unhandled as { type?: unknown }).type;
      throw new Error(`No projection rule for engine event type ${JSON.stringify(String(type))}.`);
    }
  }
}

/** Projects a batch of engine events for `seat`, in order, into a new array. */
export function projectEvents(seat: Seat, events: readonly GameEvent[]): ProjectedEvent[] {
  requireSeat(seat);
  const projected: ProjectedEvent[] = [];
  for (const event of events) projected.push(projectEvent(seat, event));
  return projected;
}
