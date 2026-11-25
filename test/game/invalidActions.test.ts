/**
 * Invalid actions and API edge cases. The C# engine's behaviour for each case is noted; where
 * C# would crash on an impossible argument (e.g. seat 5) the TS engine refuses it cleanly.
 */
import assert from "assert";
import {
  type Card,
  type RandomSource,
  IllegalActionError,
  InvalidArgumentError,
  RondaGame,
  Suit,
  createStandardDeck,
  eventsOfType,
} from "../../src/game/index.js";
import { C, start } from "./support/fixtures.js";

const Plain0 = [C(Suit.Oros, 10), C(Suit.Oros, 5), C(Suit.Oros, 1), C(Suit.Oros, 2)];
const Plain1 = [C(Suit.Copas, 10), C(Suit.Copas, 3), C(Suit.Copas, 6), C(Suit.Copas, 7)];

describe("game/InvalidActions", () => {
  it("nothing can be played or announced before the match starts", () => {
    const game = new RondaGame({}, 1);
    assert.ok(!game.isStarted);
    assert.deepStrictEqual(game.getLegalCards(0), []);
    assert.ok(!game.canPlay(0, C(Suit.Oros, 1)));
    assert.throws(() => game.playCard(0, C(Suit.Oros, 1)), IllegalActionError);
    assert.deepStrictEqual(game.getAnnounceableRanks(0), []);
    assert.ok(!game.announce(0, 1));
  });

  it("startMatch twice is refused (C#: InvalidOperationException)", () => {
    const game = new RondaGame({}, 1);
    game.startMatch();
    assert.throws(() => game.startMatch(), IllegalActionError);
  });

  it("a fixed deck order must hold each of the 40 cards exactly once (C#: ArgumentException)", () => {
    const deck = createStandardDeck();
    const bad: Card[][] = [
      deck.slice(1),
      [...deck.slice(1), deck[2]],
      [...deck.slice(1), { suit: 0, rank: 8 } as unknown as Card],
    ];
    for (const order of bad) {
      const game = new RondaGame({}, 1);
      assert.throws(() => game.startMatch({ firstDealer: 1, firstDeckOrder: order }), InvalidArgumentError);
      assert.ok(!game.isStarted, "a refused start changes nothing");
    }
  });

  it("an invalid first dealer is refused", () => {
    assert.throws(() => new RondaGame({}, 1).startMatch({ firstDealer: 2 as 0 }), InvalidArgumentError);
  });

  it("rules and random source are required (C#: ArgumentNullException)", () => {
    assert.throws(() => new RondaGame(null as unknown as object, 1), InvalidArgumentError);
    assert.throws(() => new RondaGame({}, undefined as unknown as number), InvalidArgumentError);
  });

  it("an invalid seat cannot play, and seat-indexed getters reject it", () => {
    const game = start(Plain0, Plain1);
    assert.deepStrictEqual(game.getLegalCards(2), []);
    assert.ok(!game.canPlay(-1, Plain0[0]));
    assert.throws(() => game.playCard(2, Plain0[0]), IllegalActionError);
    assert.throws(() => game.getHand(2), RangeError);
    assert.throws(() => game.getScore(-1), RangeError);
    assert.throws(() => game.getPileCount(0.5), RangeError);
  });

  it("malformed cards are refused without changing the game", () => {
    const game = start(Plain0, Plain1);
    for (const bad of [null, undefined, {}, { suit: 0, rank: 8 }, { suit: 9, rank: 1 }, "10 of Oros"]) {
      assert.ok(!game.canPlay(0, bad as unknown as Card));
      assert.throws(() => game.playCard(0, bad as unknown as Card), IllegalActionError);
    }
    assert.strictEqual(game.getHand(0).length, 4);
    assert.strictEqual(game.currentPlayer, 0);
  });

  it("a card equal by value to one in hand can be played (cards compare by suit and rank)", () => {
    const game = start(Plain0, Plain1);
    const events = game.playCard(0, { suit: Suit.Oros, rank: 5 });
    assert.strictEqual(eventsOfType(events, "cardPlayed")[0].card.rank, 5);
  });

  it("returned state and events are read-only copies", () => {
    const game = start(Plain0, Plain1);
    const hand = game.getHand(0) as Card[];
    assert.throws(() => hand.push(C(Suit.Bastos, 1)), TypeError);
    assert.strictEqual(game.getHand(0).length, 4);

    const events = game.playCard(0, C(Suit.Oros, 5));
    assert.ok(Object.isFrozen(events));
    assert.ok(events.every((e) => Object.isFrozen(e)));
    const table = game.table as Card[];
    assert.throws(() => table.pop(), TypeError);
    assert.strictEqual(game.table.length, 1);
  });

  it("the caller's rules object and deck order are never modified", () => {
    const rules = { targetScore: 41 };
    const order = createStandardDeck();
    const before = JSON.stringify(order);
    const game = new RondaGame(rules, 1);
    game.startMatch({ firstDealer: 0, firstDeckOrder: order });
    for (let i = 0; i < 8; i++) game.playCard(game.currentPlayer, game.getHand(game.currentPlayer)[0]);
    assert.deepStrictEqual(rules, { targetScore: 41 });
    assert.strictEqual(JSON.stringify(order), before);
    assert.ok(Object.isFrozen(game.rules));
  });

  it("an injected random source drives the first dealer and the shuffles", () => {
    const calls: number[] = [];
    const zeros: RandomSource = { next: (max) => { calls.push(max); return 0; } };
    const game = new RondaGame({}, zeros);
    game.startMatch();
    assert.strictEqual(game.dealer, 0, "next(2) = 0");
    assert.deepStrictEqual(calls, [2, 40, 39, 38, 37, 36, 35, 34, 33, 32, 31, 30, 29, 28, 27, 26, 25, 24, 23, 22, 21,
      20, 19, 18, 17, 16, 15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2]);
  });

  it("events are JSON-serialisable", () => {
    const game = new RondaGame({}, 3);
    const events = game.startMatch();
    assert.deepStrictEqual(JSON.parse(JSON.stringify(events)), events);
  });
});
