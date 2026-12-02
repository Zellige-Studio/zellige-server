/**
 * Scripted match starts for the M2.4 integration suites (test-only seam `matchStart`, AM-8).
 *
 * With `firstDealer: 1` the first player is seat 0 (RULESET_V1: `firstPlayer` NonDealer), who
 * receives deck cards 0..3; seat 1 receives cards 4..7. The rest of the deck follows in the
 * standard order.
 */
import { cardId, createCard, createStandardDeck, type Card, type StartMatchOptions } from "../../../src/game/index.js";

export type CardSpec = readonly [suit: number, rank: number];

export interface ScriptedStart {
  readonly options: StartMatchOptions;
  /** Expected card ids of each seat's first hand. */
  readonly hands: readonly [number[], number[]];
}

export function scriptedStart(seat0: readonly CardSpec[], seat1: readonly CardSpec[]): ScriptedStart {
  if (seat0.length !== 4 || seat1.length !== 4) throw new Error("each scripted hand has 4 cards");
  const chosen: Card[] = [...seat0, ...seat1].map(([s, r]) => createCard(s, r));
  const ids = chosen.map(cardId);
  if (new Set(ids).size !== 8) throw new Error("duplicate scripted card");
  const rest = createStandardDeck().filter((c) => !ids.includes(cardId(c)));
  return {
    options: { firstDealer: 1, firstDeckOrder: [...chosen, ...rest] },
    hands: [ids.slice(0, 4), ids.slice(4, 8)],
  };
}

export const OROS = 0;
export const COPAS = 1;
export const ESPADAS = 2;
export const BASTOS = 3;

/** `cardId` for a (suit, rank) pair. */
export function idOf(suit: number, rank: number): number {
  return cardId(createCard(suit, rank));
}
