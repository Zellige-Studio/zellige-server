/**
 * Zellige Ronda rules engine: a standalone, deterministic TypeScript port of the Unity
 * Zellige.Core engine. No Colyseus, networking or UI dependencies.
 */
export {
  Suit,
  SUITS,
  RANKS,
  DECK_SIZE,
  type Rank,
  type Card,
  isValidRank,
  isValidSuit,
  isCard,
  rankIndex,
  nextRank,
  createCard,
  cardId,
  cardFromId,
  cardEquals,
  cardToString,
  indexOfCard,
  containsCard,
  createStandardDeck,
  shuffleDeck,
  isCompleteDeck,
} from "./card.js";
export { type RandomSource, DotNetRandom } from "./random.js";
export {
  type Seat,
  type RulesConfig,
  FirstPlayer,
  AnnouncementTie,
  BothReachTarget,
  PendingAnnouncementsAtMatchEnd,
  TringlaAwardCap,
  DEFAULT_RULES,
  createRules,
  validateRules,
} from "./rulesConfig.js";
export { findCaptures } from "./captureRules.js";
export {
  ScoreReason,
  type SeatOrNone,
  type Announcement,
  type GameEvent,
  type GameEventType,
  type DeckStartedEvent,
  type DealStartedEvent,
  type TurnStartedEvent,
  type CardPlayedEvent,
  type AnnouncementsResolvedEvent,
  type ScoreAwardedEvent,
  type DeckTalliedEvent,
  type MatchEndedEvent,
  eventsOfType,
} from "./events.js";
export { IllegalActionError, InvalidArgumentError } from "./errors.js";
export { RondaGame, type StartMatchOptions } from "./rondaGame.js";
export { type GameSetup, type PreviousPlay } from "./gameSetup.js";
