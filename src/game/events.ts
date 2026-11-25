/**
 * What the engine reports (port of Zellige.Core GameEvents.cs). Every command returns an
 * ordered list of events; a client plays them back and never has to work out rules itself.
 * All events are plain, frozen, JSON-serialisable objects discriminated by `type`.
 */
import type { Card, Rank } from "./card.js";
import type { Seat } from "./rulesConfig.js";

/** A seat, or -1 for "nobody" / "tie". */
export type SeatOrNone = Seat | -1;

/** Why points were awarded. Values equal the C# enum names. */
export const ScoreReason = {
  Missa: "Missa",
  Derba: "Derba",
  Announcement: "Announcement",
  AnnouncementBonus: "AnnouncementBonus",
  DealerPenalty: "DealerPenalty",
  CardsOverThreshold: "CardsOverThreshold",
} as const;
export type ScoreReason = (typeof ScoreReason)[keyof typeof ScoreReason];

/** A declared pair (ronda) or three/four of a kind (tringla). */
export interface Announcement {
  readonly seat: Seat;
  readonly rank: Rank;
  readonly isTringla: boolean;
  readonly value: number;
  /** How many announcements this counts as for the opponent's bonus (1; 2 for a quad under H-9). */
  readonly count: number;
}

export interface DeckStartedEvent {
  readonly type: "deckStarted";
  readonly deckRound: number;
  readonly dealer: Seat;
}

export interface DealStartedEvent {
  readonly type: "dealStarted";
  readonly dealNumber: number;
  /** Each seat's whole hand after the deal, index = seat. */
  readonly hands: readonly [readonly Card[], readonly Card[]];
  readonly stockRemaining: number;
}

export interface TurnStartedEvent {
  readonly type: "turnStarted";
  readonly seat: Seat;
}

export interface CardPlayedEvent {
  readonly type: "cardPlayed";
  readonly seat: Seat;
  readonly card: Card;
  /** Table cards taken, in chain order. Empty when the card was dropped. */
  readonly captured: readonly Card[];
  /** captured.length > 0 (C# computed property IsCapture). */
  readonly isCapture: boolean;
}

export interface AnnouncementsResolvedEvent {
  readonly type: "announcementsResolved";
  readonly announcements: readonly Announcement[];
  /** Seat that won the contest, or -1 for a tie. */
  readonly winner: SeatOrNone;
}

export interface ScoreAwardedEvent {
  readonly type: "scoreAwarded";
  readonly seat: Seat;
  /** Points actually added (may be less than `requested` because of the ronda cap). */
  readonly points: number;
  readonly requested: number;
  readonly reason: ScoreReason;
  readonly newScore: number;
}

export interface DeckTalliedEvent {
  readonly type: "deckTallied";
  /** Cards still on the table when the deck ran out. */
  readonly leftover: readonly Card[];
  /** Seat that received the leftover cards (the last capturer), or -1 when there were none. */
  readonly leftoverTo: SeatOrNone;
  /** Seat that made the last capture of the deck, or -1 if nobody captured. */
  readonly lastCapturer: SeatOrNone;
  /** Final captured-card counts, index = seat. */
  readonly pileCounts: readonly [number, number];
  readonly dealer: Seat;
}

export interface MatchEndedEvent {
  readonly type: "matchEnded";
  readonly winner: Seat;
  readonly scores: readonly [number, number];
}

export type GameEvent =
  | DeckStartedEvent
  | DealStartedEvent
  | TurnStartedEvent
  | CardPlayedEvent
  | AnnouncementsResolvedEvent
  | ScoreAwardedEvent
  | DeckTalliedEvent
  | MatchEndedEvent;

export type GameEventType = GameEvent["type"];

/** Narrows an event list to one event type, e.g. `eventsOfType(events, "scoreAwarded")`. */
export function eventsOfType<T extends GameEventType>(
  events: readonly GameEvent[],
  type: T,
): Extract<GameEvent, { type: T }>[] {
  return events.filter((e): e is Extract<GameEvent, { type: T }> => e.type === type);
}
