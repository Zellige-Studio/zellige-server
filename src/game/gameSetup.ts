/**
 * A complete game state to start a test from (port of the test-only part of
 * Zellige.Core RondaGame.TestSetup.cs: GameSetup, PreviousPlay and the FromSetup validation).
 *
 * In Unity this factory is `internal` and editor-only. TypeScript has no assembly-internal
 * visibility, so it is exposed as {@link RondaGame.fromSetup}; it is intended for tests and
 * scripted scenarios, not for normal match flow.
 */
import { type Card, DECK_SIZE, cardId, containsCard, isCard } from "./card.js";
import { InvalidArgumentError } from "./errors.js";
import type { RandomSource } from "./random.js";
import { type RulesConfig, type Seat, createRules, validateRules } from "./rulesConfig.js";
import type { SeatOrNone } from "./events.js";

/** The previous play of the deck (who, which card, drop or capture, in which deal). */
export interface PreviousPlay {
  readonly seat: Seat;
  readonly card: Card;
  readonly wasDrop: boolean;
  /** Deal the play was made in; 0 (or omitted) means "the current deal". */
  readonly deal?: number;
}

export interface GameSetup {
  /** Rules for the game; missing fields take the defaults (like C# `new RulesConfig { ... }`). */
  readonly rules: Partial<RulesConfig>;
  /** Seed (or random source) for every later shuffle (decks after the current one). C# default: 1. */
  readonly seed?: number | RandomSource;
  readonly dealer: Seat;
  readonly currentPlayer: Seat;
  /** C# default: 1. */
  readonly deckRound?: number;
  /** C# default: 1. */
  readonly dealNumber?: number;
  readonly hands: readonly [readonly Card[], readonly Card[]];
  readonly table?: readonly Card[];
  /** Cards captured in the current deck, per seat. */
  readonly piles: readonly [readonly Card[], readonly Card[]];
  /** Undealt cards, top first. */
  readonly stock?: readonly Card[];
  /** C# default: 0 / 0. */
  readonly scores?: readonly [number, number];
  /** Seat that made the last capture of the current deck, or -1 (C# default). */
  readonly lastCapturer?: SeatOrNone;
  /** The previous play, used for Derba. Null/omitted = no play yet in this deck. */
  readonly lastPlay?: PreviousPlay | null;
  /** Announcement window state. Closed by default: no announcement pending. */
  readonly announceWindowOpen?: boolean;
  readonly playsThisDeal?: number;
}

/** GameSetup with every C# default filled in. */
export interface NormalizedGameSetup {
  readonly rules: RulesConfig;
  readonly seed: number | RandomSource;
  readonly dealer: Seat;
  readonly currentPlayer: Seat;
  readonly deckRound: number;
  readonly dealNumber: number;
  readonly hands: readonly [readonly Card[], readonly Card[]];
  readonly table: readonly Card[];
  readonly piles: readonly [readonly Card[], readonly Card[]];
  readonly stock: readonly Card[];
  readonly scores: readonly [number, number];
  readonly lastCapturer: SeatOrNone;
  readonly lastPlay: PreviousPlay | null;
  readonly announceWindowOpen: boolean;
  readonly playsThisDeal: number;
}

function check(condition: boolean, message: string): void {
  if (!condition) throw new InvalidArgumentError("Invalid GameSetup: " + message);
}

function isPair(value: unknown): boolean {
  return Array.isArray(value) && value.length === 2 && Array.isArray(value[0]) && Array.isArray(value[1]);
}

/**
 * Applies the C# defaults and validates the state (port of RondaGame.Validate(GameSetup)).
 * Throws {@link InvalidArgumentError} when the state is impossible.
 */
export function normalizeAndValidateSetup(s: GameSetup): NormalizedGameSetup {
  if (s === null || s === undefined) throw new InvalidArgumentError("Invalid GameSetup: setup is required.");
  check(s.rules !== null && s.rules !== undefined, "Rules are required.");
  const rules = createRules(s.rules);
  validateRules(rules);

  const scores = s.scores ?? [0, 0];
  check(isPair(s.hands) && isPair(s.piles) && Array.isArray(scores) && scores.length === 2,
    "Hands, Piles and Scores need one entry per seat.");
  check(s.dealer === 0 || s.dealer === 1, "Dealer must be 0 or 1.");
  check(s.currentPlayer === 0 || s.currentPlayer === 1, "CurrentPlayer must be 0 or 1.");
  const deckRound = s.deckRound ?? 1;
  const dealNumber = s.dealNumber ?? 1;
  check(Number.isInteger(deckRound) && Number.isInteger(dealNumber) && deckRound >= 1 && dealNumber >= 1,
    "DeckRound and DealNumber start at 1.");

  const table = s.table ?? [];
  const stock = s.stock ?? [];
  const all: readonly unknown[] = [...s.hands[0], ...s.hands[1], ...table, ...s.piles[0], ...s.piles[1], ...stock];
  check(all.every(isCard), "Every card must be a valid card.");
  const ids = new Set((all as Card[]).map(cardId));
  check(all.length === DECK_SIZE && ids.size === DECK_SIZE,
    `Hands, table, piles and stock must hold each of the 40 cards exactly once (found ${all.length}).`);

  const cur = s.hands[s.currentPlayer].length;
  const other = s.hands[1 - s.currentPlayer].length;
  check(s.hands[0].length <= rules.cardsPerDeal && s.hands[1].length <= rules.cardsPerDeal,
    `A hand holds at most ${rules.cardsPerDeal} cards.`);
  check(cur >= 1, "The player to move must hold a card.");
  check(cur === other || cur === other + 1,
    "Players alternate: the player to move holds as many cards as the other, or one more.");

  check(new Set(table.map((c) => c.rank)).size === table.length,
    "At most one card of each rank on the table (current capture model).");

  check(scores.every((score) => Number.isInteger(score) && score >= 0 && score < rules.targetScore),
    "Scores must be below the target: the match cannot already be over.");

  const lastCapturer = s.lastCapturer ?? -1;
  check(lastCapturer === -1 || lastCapturer === 0 || lastCapturer === 1, "LastCapturer must be -1, 0 or 1.");
  const anyPile = s.piles[0].length > 0 || s.piles[1].length > 0;
  check(anyPile === lastCapturer >= 0,
    "Someone has captured this deck exactly when a pile is not empty, and then LastCapturer names them.");
  if (lastCapturer !== -1) check(s.piles[lastCapturer].length > 0, "The last capturer's pile cannot be empty.");

  const lastPlay = s.lastPlay ?? null;
  if (lastPlay !== null) {
    check(lastPlay.seat === 0 || lastPlay.seat === 1, "LastPlay.Seat must be 0 or 1.");
    check(isCard(lastPlay.card), "LastPlay.Card must be a valid card.");
    check(lastPlay.wasDrop ? containsCard(table, lastPlay.card) : containsCard(s.piles[lastPlay.seat], lastPlay.card),
      "A dropped LastPlay card must be on the table; a capturing one must be in that player's pile.");
    check(lastPlay.wasDrop || lastCapturer === lastPlay.seat,
      "If the previous play was a capture, its player is the last capturer.");
    const deal = lastPlay.deal ?? 0;
    check(Number.isInteger(deal) && deal >= 0 && deal <= dealNumber,
      "LastPlay.Deal must be 0 (the current deal) or a deal of this deck up to the current one.");
  }

  const announceWindowOpen = s.announceWindowOpen ?? false;
  const playsThisDeal = s.playsThisDeal ?? 0;
  check(Number.isInteger(playsThisDeal) && playsThisDeal >= 0, "PlaysThisDeal cannot be negative.");
  check(!announceWindowOpen || playsThisDeal < rules.announceWindowPlays,
    "An open announcement window must not have reached its closing play.");

  return {
    rules,
    seed: s.seed ?? 1,
    dealer: s.dealer,
    currentPlayer: s.currentPlayer,
    deckRound,
    dealNumber,
    hands: s.hands,
    table,
    piles: s.piles,
    stock,
    scores: [scores[0], scores[1]],
    lastCapturer,
    lastPlay,
    announceWindowOpen,
    playsThisDeal,
  };
}
