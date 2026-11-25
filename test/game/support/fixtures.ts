/**
 * Ports of the Unity test helpers: TestDecks (RulesTests.cs), StateBuilder (StateBuilder.cs),
 * ScriptedDeck and Expect (EndOfDeckTests.cs). Same inputs, same behaviour.
 */
import assert from "assert";
import {
  type Card,
  type GameEvent,
  type GameSetup,
  type PreviousPlay,
  type Rank,
  type RulesConfig,
  type ScoreReason,
  type Seat,
  type SeatOrNone,
  RondaGame,
  Suit,
  cardEquals,
  cardId,
  containsCard,
  createCard,
  createStandardDeck,
  eventsOfType,
} from "../../../src/game/index.js";

export const H = 0 as const; // human
export const A = 1 as const; // Nadia (the AI opponent in Unity)

export function C(suit: Suit, rank: number): Card {
  return createCard(suit, rank);
}

// ---------- TestDecks ----------

/**
 * A full 40-card order whose first deal gives `firstPlayerHand` to the first player (the
 * non-dealer) and `dealerHand` to the dealer. The remaining cards follow in standard order.
 */
export function stacked(firstPlayerHand: readonly Card[], dealerHand: readonly Card[]): Card[] {
  const order = [...firstPlayerHand, ...dealerHand];
  order.push(...createStandardDeck().filter((card) => !containsCard(order, card)));
  return order;
}

/** Starts a match where seat 1 deals, so seat 0 plays first. */
export function start(seat0Hand: readonly Card[], seat1Hand: readonly Card[], rules: Partial<RulesConfig> = {}): RondaGame {
  const game = new RondaGame(rules, 1);
  game.startMatch({ firstDealer: 1, firstDeckOrder: stacked(seat0Hand, seat1Hand) });
  return game;
}

export function tableOf(...ranks: number[]): Card[] {
  return ranks.map((rank) => createCard(Suit.Oros, rank));
}

export function totalCards(game: RondaGame): number {
  return game.getHand(0).length + game.getHand(1).length + game.table.length
    + game.getPileCount(0) + game.getPileCount(1) + game.stockCount;
}

// ---------- StateBuilder ----------

interface MutableSetup {
  rules: Partial<RulesConfig>;
  seed: number;
  dealer: Seat;
  currentPlayer: Seat;
  deckRound: number;
  dealNumber: number;
  hands: [Card[], Card[]];
  table: Card[];
  piles: [Card[], Card[]];
  stock: Card[];
  scores: [number, number];
  lastCapturer: number;
  lastPlay: PreviousPlay | null;
  announceWindowOpen: boolean;
  playsThisDeal: number;
}

/**
 * Short, readable game states for tests, built on RondaGame.fromSetup. Place the cards that
 * matter (hands, table, stock), then pilesWithRest puts every remaining card into the captured
 * piles so the state holds all 40 cards. Only pile sizes matter for scoring.
 */
export class StateBuilder {
  /** Mutable so tests can corrupt it on purpose (as the C# tests do through `Setup`). */
  readonly setup: MutableSetup;

  constructor(rules: Partial<RulesConfig> = {}) {
    this.setup = {
      rules, seed: 1, dealer: 0, currentPlayer: 0, deckRound: 1, dealNumber: 1,
      hands: [[], []], table: [], piles: [[], []], stock: [], scores: [0, 0],
      lastCapturer: -1, lastPlay: null, announceWindowOpen: false, playsThisDeal: 0,
    };
  }

  dealer(seat: Seat): this { this.setup.dealer = seat; return this; }
  turn(seat: Seat): this { this.setup.currentPlayer = seat; return this; }
  deal(deckRound: number, dealNumber: number): this { this.setup.deckRound = deckRound; this.setup.dealNumber = dealNumber; return this; }
  scores(seat0: number, seat1: number): this { this.setup.scores = [seat0, seat1]; return this; }
  hand(seat: Seat, ...cards: Card[]): this { this.setup.hands[seat] = cards; return this; }
  table(...cards: Card[]): this { this.setup.table = cards; return this; }
  stock(...cards: Card[]): this { this.setup.stock = cards; return this; }
  lastCapturer(seat: number): this { this.setup.lastCapturer = seat; return this; }
  seed(seed: number): this { this.setup.seed = seed; return this; }

  lastPlay(seat: Seat, card: Card, wasDrop: boolean, deal = 0): this {
    this.setup.lastPlay = { seat, card, wasDrop, deal };
    return this;
  }

  announceWindow(playsSoFar: number): this {
    this.setup.announceWindowOpen = true;
    this.setup.playsThisDeal = playsSoFar;
    return this;
  }

  /**
   * Every card not placed yet goes into the piles: `seat0Pile` cards to seat 0, the rest to
   * seat 1. A capturing lastPlay card is put in its player's pile.
   */
  pilesWithRest(seat0Pile: number): this {
    const s = this.setup;
    const placed = new Set([...s.hands[0], ...s.hands[1], ...s.table, ...s.stock].map(cardId));
    const piles: [Card[], Card[]] = [[], []];
    if (s.lastPlay !== null && !s.lastPlay.wasDrop) {
      piles[s.lastPlay.seat].push(s.lastPlay.card);
      placed.add(cardId(s.lastPlay.card));
    }
    for (const card of createStandardDeck().filter((c) => !placed.has(cardId(c)))) {
      (piles[0].length < seat0Pile ? piles[0] : piles[1]).push(card);
    }
    if (piles[0].length !== seat0Pile) throw new Error("Not enough free cards for a seat-0 pile of " + seat0Pile);
    s.piles = piles;
    return this;
  }

  build(): RondaGame {
    return RondaGame.fromSetup(this.setup as unknown as GameSetup);
  }
}

// ---------- ScriptedDeck ----------

const SUIT_ORDER: readonly Suit[] = [Suit.Oros, Suit.Copas, Suit.Espadas, Suit.Bastos];

/**
 * A whole first deck written as a script: for each of the five deals, the ranks the leader
 * (non-dealer) and the dealer play, in play order. Suits are handed out automatically (each
 * rank's 1st card is Oros, 2nd Copas, 3rd Espadas, 4th Bastos). The deck order is built so the
 * engine deals exactly these hands. playRange asserts the turn order before every play.
 */
export class ScriptedDeck {
  private readonly suitsUsed = new Map<number, number>();
  private readonly leaderCards: Card[][] = [];
  private readonly dealerCards: Card[][] = [];
  private readonly dealerAnnouncements: number[][] = [];

  constructor(readonly dealer: Seat) {}

  get leader(): Seat { return this.dealer === 0 ? 1 : 0; }

  /** Adds a deal. The dealer announces the given ranks before its first card. */
  deal(leaderPlays: number[], dealerPlays: number[], ...dealerAnnounces: number[]): this {
    assert.strictEqual(leaderPlays.length, 4);
    assert.strictEqual(dealerPlays.length, 4);
    this.leaderCards.push(leaderPlays.map((r) => this.nextCard(r)));
    this.dealerCards.push(dealerPlays.map((r) => this.nextCard(r)));
    this.dealerAnnouncements.push(dealerAnnounces);
    return this;
  }

  /** The card played at a play number (1-8) of a deal (1-5): odd = leader, even = dealer. */
  cardAt(deal: number, play: number): Card {
    return play % 2 === 1 ? this.leaderCards[deal - 1][(play - 1) / 2] : this.dealerCards[deal - 1][play / 2 - 1];
  }

  start(rules: Partial<RulesConfig> = {}): RondaGame {
    assert.strictEqual(this.leaderCards.length, 5, "a fixture must script all five deals");
    const order: Card[] = [];
    for (let i = 0; i < this.leaderCards.length; i++) {
      order.push(...this.leaderCards[i], ...this.dealerCards[i]);
    }
    const game = new RondaGame(rules, 1);
    game.startMatch({ firstDealer: this.dealer, firstDeckOrder: order });
    return game;
  }

  /** Plays plays `first` to `last` of one deal; returns their events. */
  playRange(game: RondaGame, deal: number, first = 1, last = 8): GameEvent[] {
    const events: GameEvent[] = [];
    for (let play = first; play <= last; play++) {
      const seat = play % 2 === 1 ? this.leader : this.dealer;
      assert.strictEqual(game.currentPlayer, seat,
        `fixture assumes the non-dealer leads every deal (deal ${deal}, play ${play})`);
      if (play === 2) {
        for (const rank of this.dealerAnnouncements[deal - 1]) {
          assert.ok(game.announce(this.dealer, rank), "dealer must be able to announce " + rank);
        }
      }
      events.push(...game.playCard(seat, this.cardAt(deal, play)));
    }
    return events;
  }

  playDeals(game: RondaGame, deals: number): GameEvent[] {
    const events: GameEvent[] = [];
    for (let deal = 1; deal <= deals; deal++) events.push(...this.playRange(game, deal));
    return events;
  }

  private nextCard(rank: number): Card {
    const used = this.suitsUsed.get(rank) ?? 0;
    assert.ok(used < 4, `rank ${rank} used more than four times`);
    this.suitsUsed.set(rank, used + 1);
    return createCard(SUIT_ORDER[used], rank);
  }
}

/**
 * EndOfDeckTests.Ed02 (ED-02), shared with the state-factory tests. Dealer H.
 * Deals 1-4: L(1,2,3,4) x2, L(5,6,7,10) x2 → piles H 8 / A 24, scores H 4 / A 12.
 * Deal 5 (A leads): A 11 drop · H 12 drop · A 11 takes 11+12 (chain, Missa: A 13) · H 11 drop ·
 * A 11 takes 11 (Derba+Missa: 15) · H 12 drop · A 12 takes 12 (Derba+Missa: 17) · H 12 drop
 * → table {12}. Last capture: A. Piles H 8 / A 31.
 */
export function ed02(): ScriptedDeck {
  const P = (...ranks: number[]): number[] => ranks;
  return new ScriptedDeck(H)
    .deal(P(1, 2, 3, 4), P(2, 3, 4, 1))
    .deal(P(1, 2, 3, 4), P(2, 3, 4, 1))
    .deal(P(5, 6, 7, 10), P(6, 7, 10, 5))
    .deal(P(5, 6, 7, 10), P(6, 7, 10, 5))
    .deal(P(11, 11, 11, 12), P(12, 11, 12, 12));
}

// ---------- Expect ----------

export const Expect = {
  scores(game: RondaGame, seat0: number, seat1: number, when: string): void {
    assert.strictEqual(game.getScore(0), seat0, "seat 0 score " + when);
    assert.strictEqual(game.getScore(1), seat1, "seat 1 score " + when);
  },

  piles(game: RondaGame, seat0: number, seat1: number, when: string): void {
    assert.strictEqual(game.getPileCount(0), seat0, "seat 0 pile " + when);
    assert.strictEqual(game.getPileCount(1), seat1, "seat 1 pile " + when);
  },

  /** The points awarded by a group of events, as [seat, reason, points], in any order. */
  awards(events: readonly GameEvent[], ...expected: [SeatOrNone, ScoreReason, number][]): void {
    const key = (t: readonly [number, string, number]): string => `${t[0]}|${t[1]}|${t[2]}`;
    const actual = eventsOfType(events, "scoreAwarded").map((e) => key([e.seat, e.reason, e.points])).sort();
    assert.deepStrictEqual(actual, expected.map(key).sort(), "score events");
  },

  /** Same ranks, in any order. */
  tableRanks(cards: readonly Card[], ...ranks: number[]): void {
    assert.deepStrictEqual(cards.map((c) => c.rank).sort((a, b) => a - b), [...ranks].sort((a, b) => a - b));
  },
};

/** Card list equality, in order. */
export function assertCards(actual: readonly Card[], expected: readonly Card[], message?: string): void {
  assert.strictEqual(actual.length, expected.length, message);
  actual.forEach((card, i) => assert.ok(cardEquals(card, expected[i]), message ?? `card ${i}`));
}

export function ranksOf(cards: readonly Card[]): Rank[] {
  return cards.map((c) => c.rank);
}
