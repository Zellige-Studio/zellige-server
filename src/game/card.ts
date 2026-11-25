/**
 * Cards, ranks and the 40-card Spanish deck (port of Zellige.Core Card.cs).
 */
import type { RandomSource } from "./random.js";

/** The four suits of the Spanish deck. Numeric values match the C# enum (used in card ids). */
export const Suit = {
  Oros: 0,
  Copas: 1,
  Espadas: 2,
  Bastos: 3,
} as const;
export type Suit = (typeof Suit)[keyof typeof Suit];

/** All suits in enum order. */
export const SUITS: readonly Suit[] = Object.freeze([Suit.Oros, Suit.Copas, Suit.Espadas, Suit.Bastos]);

const SUIT_NAMES: readonly string[] = Object.freeze(["Oros", "Copas", "Espadas", "Bastos"]);

/** A Spanish-deck rank. There is no 8 or 9. */
export type Rank = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 10 | 11 | 12;

/** The rank order: 1 2 3 4 5 6 7 10 11 12 (the rank after 7 is 10). */
export const RANKS: readonly Rank[] = Object.freeze([1, 2, 3, 4, 5, 6, 7, 10, 11, 12] as Rank[]);

export function isValidRank(rank: unknown): rank is Rank {
  return typeof rank === "number" && Number.isInteger(rank) && ((rank >= 1 && rank <= 7) || (rank >= 10 && rank <= 12));
}

export function isValidSuit(suit: unknown): suit is Suit {
  return suit === 0 || suit === 1 || suit === 2 || suit === 3;
}

/** Position of the rank in the rank order (0..9). Throws RangeError for a non-Spanish-deck rank. */
export function rankIndex(rank: number): number {
  if (!isValidRank(rank)) throw new RangeError(`Not a Spanish-deck rank: ${rank}.`);
  return rank <= 7 ? rank - 1 : rank - 3;
}

/** The next rank up, or null for 12 (the order itself never wraps; see RulesConfig.chainWrapsAfterTwelve). */
export function nextRank(rank: Rank): Rank | null {
  if (rank === 12) return null;
  return (rank === 7 ? 10 : rank + 1) as Rank;
}

/** One playing card. Immutable; two cards are equal when suit and rank are equal ({@link cardEquals}). */
export interface Card {
  readonly suit: Suit;
  readonly rank: Rank;
}

/** Creates a (frozen) card. Throws RangeError for an invalid suit or rank. */
export function createCard(suit: number, rank: number): Card {
  if (!isValidSuit(suit)) throw new RangeError(`Not a suit: ${suit}.`);
  if (!isValidRank(rank)) throw new RangeError(`Not a Spanish-deck rank: ${rank}.`);
  return Object.freeze({ suit, rank });
}

/** True when the value is a well-formed card (useful for validating untrusted input). */
export function isCard(value: unknown): value is Card {
  if (typeof value !== "object" || value === null) return false;
  const v = value as { suit?: unknown; rank?: unknown };
  return isValidSuit(v.suit) && isValidRank(v.rank);
}

/** Unique id 0..39 (suit * 10 + rank index). */
export function cardId(card: Card): number {
  return card.suit * 10 + rankIndex(card.rank);
}

/** Inverse of {@link cardId}. */
export function cardFromId(id: number): Card {
  if (!Number.isInteger(id) || id < 0 || id >= DECK_SIZE) throw new RangeError(`Not a card id: ${id}.`);
  return createCard(Math.floor(id / 10), RANKS[id % 10]);
}

export function cardEquals(a: Card, b: Card): boolean {
  return a.suit === b.suit && a.rank === b.rank;
}

/** "5 of Oros", as C# Card.ToString(). */
export function cardToString(card: Card): string {
  return `${card.rank} of ${SUIT_NAMES[card.suit] ?? String(card.suit)}`;
}

/** Index of the first card equal to `card`, or -1. */
export function indexOfCard(cards: readonly Card[], card: Card): number {
  for (let i = 0; i < cards.length; i++) {
    if (cardEquals(cards[i], card)) return i;
  }
  return -1;
}

export function containsCard(cards: readonly Card[], card: Card): boolean {
  return indexOfCard(cards, card) >= 0;
}

export const DECK_SIZE = 40;

/** The 40 cards in suit then rank order. */
export function createStandardDeck(): Card[] {
  const cards: Card[] = [];
  for (const suit of SUITS) {
    for (const rank of RANKS) cards.push(createCard(suit, rank));
  }
  return cards;
}

/** In-place Fisher–Yates shuffle; the same random source state gives the same order (as C# Deck.Shuffle). */
export function shuffleDeck(cards: Card[], rng: RandomSource): void {
  for (let i = cards.length - 1; i > 0; i--) {
    const j = rng.next(i + 1);
    const tmp = cards[i];
    cards[i] = cards[j];
    cards[j] = tmp;
  }
}

/**
 * True when the list holds each of the 40 cards exactly once (and nothing else).
 * Matches the C# checks `Count == 40 && new HashSet<Card>(cards).Count == 40`; the extra
 * well-formedness check stands in for C#'s struct constructor, which cannot build an invalid card.
 */
export function isCompleteDeck(cards: readonly unknown[]): cards is readonly Card[] {
  if (cards.length !== DECK_SIZE) return false;
  const seen = new Set<number>();
  for (const card of cards) {
    if (!isCard(card)) return false;
    seen.add(cardId(card));
  }
  return seen.size === DECK_SIZE;
}
