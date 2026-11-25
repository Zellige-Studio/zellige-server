/**
 * Event immutability (regression for the M1 audit): the arrays inside cardPlayed and dealStarted
 * events are frozen, and mutating events can never change the engine's state.
 * Test files are ES modules (strict mode), so writes to frozen objects throw TypeError.
 */
import assert from "assert";
import {
  type Card,
  type CardPlayedEvent,
  type DealStartedEvent,
  type GameEvent,
  RondaGame,
  Suit,
  cardId,
  createStandardDeck,
  eventsOfType,
} from "../../src/game/index.js";
import { C, StateBuilder, start } from "./support/fixtures.js";

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

const Plain0 = [C(Suit.Oros, 10), C(Suit.Oros, 5), C(Suit.Oros, 1), C(Suit.Oros, 2)];
const Plain1 = [C(Suit.Copas, 10), C(Suit.Copas, 3), C(Suit.Copas, 6), C(Suit.Copas, 7)];

function ids(cards: readonly Card[]): number[] {
  return cards.map(cardId);
}

/** Everything observable about the engine, for before/after comparisons. */
function snapshot(game: RondaGame): string {
  return JSON.stringify({
    hands: [ids(game.getHand(0)), ids(game.getHand(1))],
    table: ids(game.table),
    piles: [game.getPileCount(0), game.getPileCount(1)],
    scores: [game.getScore(0), game.getScore(1)],
    stock: game.stockCount,
    current: game.currentPlayer,
    deal: game.dealNumber,
    deck: game.deckRound,
    legal: ids(game.getLegalCards(game.currentPlayer)),
  });
}

/** Seat 0 holds the 3 of Copas; the table holds 3, 5, 4 of Oros: playing it captures the chain 3, 4, 5. */
function chainCapture(): { game: RondaGame; event: CardPlayedEvent } {
  const game = new StateBuilder()
    .dealer(1).turn(0).deal(1, 2)
    .hand(0, C(Suit.Copas, 3), C(Suit.Copas, 1))
    .hand(1, C(Suit.Copas, 11), C(Suit.Copas, 12))
    .table(C(Suit.Oros, 3), C(Suit.Oros, 5), C(Suit.Oros, 4))
    .lastCapturer(1).pilesWithRest(10)
    .build();
  const event = eventsOfType(game.playCard(0, C(Suit.Copas, 3)), "cardPlayed")[0];
  return { game, event };
}

function attempts(target: () => void): void {
  assert.throws(target, TypeError);
}

describe("game/Event immutability", () => {
  describe("cardPlayed.captured", () => {
    it("is frozen, and so are the captured cards and the played card", () => {
      const { event } = chainCapture();

      assert.deepStrictEqual(event.captured.map((c) => c.rank), [3, 4, 5]);
      assert.ok(Object.isFrozen(event), "the event");
      assert.ok(Object.isFrozen(event.captured), "the captured array");
      for (const card of event.captured) assert.ok(Object.isFrozen(card), "each captured card");
      assert.ok(Object.isFrozen(event.card), "the played card");
    });

    it("is frozen when empty (a drop)", () => {
      const game = start(Plain0, Plain1);
      const event = eventsOfType(game.playCard(0, C(Suit.Oros, 5)), "cardPlayed")[0];
      assert.strictEqual(event.isCapture, false);
      assert.ok(Object.isFrozen(event.captured));
      attempts(() => (event.captured as Card[]).push(C(Suit.Oros, 7)));
      assert.deepStrictEqual(event.captured, []);
    });

    it("mutation attempts throw and change neither the event nor the engine", () => {
      const { game, event } = chainCapture();
      const before = snapshot(game);
      const captured = event.captured as Card[];

      attempts(() => captured.push(C(Suit.Bastos, 7)));
      attempts(() => captured.pop());
      attempts(() => captured.splice(0, 1));
      attempts(() => { captured[0] = C(Suit.Bastos, 1); });
      attempts(() => { captured.length = 0; });
      attempts(() => { (captured[0] as Mutable<Card>).rank = 12; });
      attempts(() => { (event as Mutable<CardPlayedEvent>).captured = []; });
      attempts(() => { (event as Mutable<CardPlayedEvent>).isCapture = false; });

      assert.deepStrictEqual(event.captured.map((c) => c.rank), [3, 4, 5], "the event is unchanged");
      assert.strictEqual(snapshot(game), before, "the engine is unchanged");
      assert.strictEqual(game.getPileCount(0), 14, "10 + the played card + 3 captured");
    });

    it("is not a live view of the engine: later plays do not change it", () => {
      const game = start(Plain0, Plain1);
      game.playCard(0, C(Suit.Oros, 10)); // drop
      const event = eventsOfType(game.playCard(1, C(Suit.Copas, 10)), "cardPlayed")[0]; // takes it (Derba + Missa)
      const recorded = ids(event.captured);

      game.playCard(0, C(Suit.Oros, 5));
      game.playCard(1, C(Suit.Copas, 3));
      assert.deepStrictEqual(ids(event.captured), recorded);
    });
  });

  describe("dealStarted.hands", () => {
    function firstDeal(): { game: RondaGame; event: DealStartedEvent; events: readonly GameEvent[] } {
      const game = new RondaGame({}, 1);
      const events = game.startMatch({ firstDealer: 1, firstDeckOrder: createStandardDeck() });
      return { game, event: eventsOfType(events, "dealStarted")[0], events };
    }

    it("the event, the hands tuple, both nested hand arrays and every card are frozen", () => {
      const { event, events } = firstDeal();

      assert.ok(Object.isFrozen(events), "the returned event list");
      assert.ok(Object.isFrozen(event), "the event");
      assert.ok(Object.isFrozen(event.hands), "the hands tuple");
      assert.ok(Object.isFrozen(event.hands[0]), "seat 0's hand array");
      assert.ok(Object.isFrozen(event.hands[1]), "seat 1's hand array");
      for (const hand of event.hands) for (const card of hand) assert.ok(Object.isFrozen(card), "each card");
    });

    it("mutation attempts throw and change neither the event nor the engine", () => {
      const { game, event } = firstDeal();
      const before = snapshot(game);
      const recorded = event.hands.map(ids);
      const hands = event.hands as unknown as Card[][];

      attempts(() => { hands[0] = []; });
      attempts(() => hands[0].push(C(Suit.Bastos, 12)));
      attempts(() => hands[1].pop());
      attempts(() => hands[1].splice(0, 4));
      attempts(() => { hands[0][0] = C(Suit.Bastos, 12); });
      attempts(() => { hands[0].length = 0; });
      attempts(() => { (hands[0][0] as Mutable<Card>).suit = Suit.Bastos; });
      attempts(() => { (event as Mutable<DealStartedEvent>).hands = [[], []]; });
      attempts(() => { (event as Mutable<DealStartedEvent>).stockRemaining = 0; });

      assert.deepStrictEqual(event.hands.map(ids), recorded, "the event is unchanged");
      assert.strictEqual(snapshot(game), before, "the engine is unchanged");
      // The engine still plays normally from its own state.
      const seat = game.currentPlayer;
      game.playCard(seat, game.getHand(seat)[0]);
      assert.strictEqual(game.getHand(seat).length, 3);
    });

    it("is a snapshot: playing cards afterwards does not change the recorded hands", () => {
      const { game, event } = firstDeal();
      const recorded = event.hands.map(ids);

      for (let i = 0; i < 4; i++) game.playCard(game.currentPlayer, game.getHand(game.currentPlayer)[0]);
      assert.strictEqual(game.getHand(0).length + game.getHand(1).length, 4, "four cards were played");
      assert.deepStrictEqual(event.hands.map(ids), recorded);
      assert.strictEqual(event.hands[0].length, 4);
      assert.strictEqual(event.hands[1].length, 4);
    });

    it("a later deal's event is frozen in the same way", () => {
      const { game } = firstDeal();
      let later: DealStartedEvent | undefined;
      while (later === undefined) {
        const events = game.playCard(game.currentPlayer, game.getHand(game.currentPlayer)[0]);
        later = eventsOfType(events, "dealStarted")[0];
      }
      assert.strictEqual(later.dealNumber, 2);
      assert.ok(Object.isFrozen(later.hands) && Object.isFrozen(later.hands[0]) && Object.isFrozen(later.hands[1]));
      attempts(() => (later.hands[0] as Card[]).push(C(Suit.Bastos, 12)));
    });
  });
});
