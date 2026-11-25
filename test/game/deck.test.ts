/** Port of Unity RulesTests.cs › DeckTests, plus card-model and random-source checks. */
import assert from "assert";
import {
  DECK_SIZE,
  DotNetRandom,
  RANKS,
  SUITS,
  Suit,
  cardEquals,
  cardFromId,
  cardId,
  cardToString,
  createCard,
  createStandardDeck,
  isCard,
  isCompleteDeck,
  nextRank,
  rankIndex,
  shuffleDeck,
} from "../../src/game/index.js";
import { assertCards } from "./support/fixtures.js";

describe("game/Deck", () => {
  it("StandardDeck_Has40UniqueCards_WithoutEightsOrNines", () => {
    const deck = createStandardDeck();

    assert.strictEqual(deck.length, 40);
    assert.strictEqual(new Set(deck.map((c) => `${c.suit}/${c.rank}`)).size, 40);
    assert.strictEqual(new Set(deck.map(cardId)).size, 40);
    assert.ok(!deck.some((card) => (card.rank as number) === 8 || (card.rank as number) === 9));
    for (const suit of SUITS) {
      assert.strictEqual(deck.filter((card) => card.suit === suit).length, 10);
    }
  });

  it("Shuffle_IsAPermutation_AndRepeatableWithTheSameSeed", () => {
    const a = createStandardDeck();
    const b = createStandardDeck();
    shuffleDeck(a, new DotNetRandom(42));
    shuffleDeck(b, new DotNetRandom(42));

    assertCards(a, b);
    assert.deepStrictEqual(a.map(cardId).sort((x, y) => x - y), createStandardDeck().map(cardId));
    assert.notDeepStrictEqual(a.map(cardId), createStandardDeck().map(cardId));
  });

  it("RankOrder_JumpsFromSevenToTen_AndStopsAtTwelve", () => {
    assert.strictEqual(nextRank(7), 10);
    assert.strictEqual(nextRank(12), null);
    assert.throws(() => createCard(Suit.Copas, 8), RangeError);
  });

  it("standard order is suit then rank, with ids 0..39 (suit * 10 + rank index)", () => {
    const deck = createStandardDeck();
    assert.deepStrictEqual(deck.map(cardId), Array.from({ length: DECK_SIZE }, (_, i) => i));
    assert.deepStrictEqual(deck.slice(0, 10).map((c) => c.rank), [...RANKS]);
    assert.strictEqual(cardId(createCard(Suit.Bastos, 12)), 39);
    assert.strictEqual(cardId(createCard(Suit.Copas, 10)), 17);
    for (let id = 0; id < DECK_SIZE; id++) assert.strictEqual(cardId(cardFromId(id)), id);
  });

  it("rank index follows the rank order and rejects 8, 9, 0 and 13", () => {
    assert.deepStrictEqual(RANKS.map(rankIndex), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    for (const bad of [0, 8, 9, 13, 1.5]) assert.throws(() => rankIndex(bad), RangeError);
  });

  it("cards are immutable, compare by value and print like C# ToString", () => {
    const card = createCard(Suit.Oros, 5);
    assert.ok(Object.isFrozen(card));
    assert.ok(cardEquals(card, { suit: Suit.Oros, rank: 5 }));
    assert.ok(!cardEquals(card, createCard(Suit.Copas, 5)));
    assert.strictEqual(cardToString(card), "5 of Oros");
    assert.throws(() => createCard(4, 1), RangeError);
    assert.ok(isCard({ suit: 3, rank: 12 }));
    assert.ok(!isCard({ suit: 3, rank: 8 }));
    assert.ok(!isCard(null));
  });

  it("isCompleteDeck accepts exactly the 40 cards once each", () => {
    const deck = createStandardDeck();
    assert.ok(isCompleteDeck(deck));
    assert.ok(!isCompleteDeck(deck.slice(1)));
    assert.ok(!isCompleteDeck([...deck.slice(1), deck[1]]));
    assert.ok(!isCompleteDeck([...deck.slice(1), { suit: 0, rank: 8 }]));
  });
});

describe("game/DotNetRandom", () => {
  it("same seed gives the same sequence; different seeds differ", () => {
    const a = new DotNetRandom(123);
    const b = new DotNetRandom(123);
    const c = new DotNetRandom(124);
    const seqA = Array.from({ length: 50 }, () => a.next(1000));
    const seqB = Array.from({ length: 50 }, () => b.next(1000));
    const seqC = Array.from({ length: 50 }, () => c.next(1000));
    assert.deepStrictEqual(seqA, seqB);
    assert.notDeepStrictEqual(seqA, seqC);
  });

  it("next(max) stays in [0, max) and next(1) is always 0", () => {
    const rng = new DotNetRandom(7);
    for (let i = 0; i < 1000; i++) {
      const v = rng.next(10);
      assert.ok(Number.isInteger(v) && v >= 0 && v < 10);
      assert.strictEqual(rng.next(1), 0);
    }
  });

  it("handles extreme seeds without leaving 32-bit range", () => {
    for (const seed of [0, -1, 2147483647, -2147483648, 161803398, 161803399]) {
      const rng = new DotNetRandom(seed);
      for (let i = 0; i < 200; i++) {
        const v = rng.nextInt32();
        assert.ok(Number.isInteger(v) && v >= 0 && v < 2147483647, `seed ${seed}: ${v}`);
      }
    }
  });

  it("rejects non-integer seeds and bounds", () => {
    assert.throws(() => new DotNetRandom(1.5), RangeError);
    assert.throws(() => new DotNetRandom(2 ** 31), RangeError);
    assert.throws(() => new DotNetRandom(1).next(-1), RangeError);
  });
});
