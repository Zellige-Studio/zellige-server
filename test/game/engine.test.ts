/** Port of Unity RulesTests.cs › EngineTests. Inputs and expected values are the C# test's own. */
import assert from "assert";
import {
  IllegalActionError,
  RondaGame,
  ScoreReason,
  Suit,
  eventsOfType,
} from "../../src/game/index.js";
import { C, Expect, StateBuilder, assertCards, start, totalCards } from "./support/fixtures.js";

// Hands with no pairs, used when announcements are not the subject of the test.
const PlainHand0 = [C(Suit.Oros, 10), C(Suit.Oros, 5), C(Suit.Oros, 1), C(Suit.Oros, 2)];
const PlainHand1 = [C(Suit.Copas, 10), C(Suit.Copas, 3), C(Suit.Copas, 6), C(Suit.Copas, 7)];

describe("game/Engine", () => {
  it("StartMatch_DealsFourCardsEach_AndNonDealerPlaysFirst", () => {
    const game = new RondaGame({}, 7);
    const events = game.startMatch({ firstDealer: 1 });

    assert.strictEqual(game.getHand(0).length, 4);
    assert.strictEqual(game.getHand(1).length, 4);
    assert.strictEqual(game.stockCount, 32);
    assert.strictEqual(game.table.length, 0);
    assert.strictEqual(game.currentPlayer, 0);
    assert.strictEqual(totalCards(game), 40);
    assert.strictEqual(events[0].type, "deckStarted");
    assert.strictEqual(events[1].type, "dealStarted");
    assert.strictEqual(events[2].type, "turnStarted");
  });

  it("SameSeed_GivesTheSameDeal", () => {
    const a = new RondaGame({}, 123);
    const b = new RondaGame({}, 123);
    a.startMatch();
    b.startMatch();

    assert.strictEqual(a.dealer, b.dealer);
    assertCards(a.getHand(0), b.getHand(0));
    assertCards(a.getHand(1), b.getHand(1));
  });

  it("IllegalPlays_AreRejected_AndChangeNothing", () => {
    const game = start(PlainHand0, PlainHand1);

    assert.ok(!game.canPlay(1, PlainHand1[0]), "not seat 1's turn");
    assert.throws(() => game.playCard(1, PlainHand1[0]), IllegalActionError);
    assert.ok(!game.canPlay(0, PlainHand1[0]), "card is not in seat 0's hand");
    assert.throws(() => game.playCard(0, PlainHand1[0]), IllegalActionError);

    assert.strictEqual(game.getHand(0).length, 4);
    assert.strictEqual(game.getHand(1).length, 4);
    assert.strictEqual(game.currentPlayer, 0);
  });

  it("Drop_PutsCardOnTable_AndPassesTheTurn", () => {
    const game = start(PlainHand0, PlainHand1);
    game.playCard(0, C(Suit.Oros, 5));

    assertCards(game.table, [C(Suit.Oros, 5)]);
    assert.strictEqual(game.currentPlayer, 1);
    assert.strictEqual(game.getHand(0).length, 3);
  });

  it("E8 CapturingTheCardJustDropped_ScoresDerba_AndMissaWhenTableIsCleared", () => {
    const game = start(PlainHand0, PlainHand1);
    game.playCard(0, C(Suit.Oros, 10));
    const events = game.playCard(1, C(Suit.Copas, 10));

    assert.strictEqual(game.getScore(1), 2);
    assert.strictEqual(game.getScore(0), 0);
    assert.strictEqual(game.getPileCount(1), 2);
    assert.strictEqual(game.table.length, 0);
    assert.deepStrictEqual(eventsOfType(events, "scoreAwarded").map((e) => e.reason), [ScoreReason.Derba, ScoreReason.Missa]);
  });

  it("E7 CapturingAnOlderDrop_IsNotDerba", () => {
    const game = start(PlainHand0, PlainHand1);
    game.playCard(0, C(Suit.Oros, 10)); // seat 0 drops 10
    game.playCard(1, C(Suit.Copas, 3)); // seat 1 drops 3
    game.playCard(0, C(Suit.Oros, 5)); // seat 0 drops 5
    game.playCard(1, C(Suit.Copas, 10)); // takes the old 10; table keeps 3 and 5

    assert.strictEqual(game.getScore(1), 0);
    assert.strictEqual(game.getPileCount(1), 2);
    assert.strictEqual(game.table.length, 2);
  });

  it("E6 Derba_WithoutClearingTable_ScoresOne", () => {
    const game = start(PlainHand0, PlainHand1);
    game.playCard(0, C(Suit.Oros, 1)); // drop 1
    game.playCard(1, C(Suit.Copas, 3)); // drop 3
    game.playCard(0, C(Suit.Oros, 10)); // drop 10
    game.playCard(1, C(Suit.Copas, 10)); // derba, table keeps 1 and 3

    assert.strictEqual(game.getScore(1), 1);
  });

  it("MustCapture_LimitsLegalCardsToCapturingOnes", () => {
    const game = start(PlainHand0, PlainHand1, { mustCapture: true });
    game.playCard(0, C(Suit.Oros, 10));

    assertCards(game.getLegalCards(1), [C(Suit.Copas, 10)]);
  });

  it("MustCapture_AllowsAnyCard_WhenNothingCaptures", () => {
    const game = start(PlainHand0, PlainHand1, { mustCapture: true });
    game.playCard(0, C(Suit.Oros, 5));

    assertCards(game.getLegalCards(1), PlainHand1);
  });

  it("NewDeal_StartsWhenBothHandsAreEmpty_AndTablePersists", () => {
    const game = start(PlainHand0, PlainHand1);
    for (let i = 0; i < 4; i++) {
      game.playCard(0, game.getHand(0)[0]);
      game.playCard(1, game.getHand(1)[0]);
    }

    assert.strictEqual(game.dealNumber, 2);
    assert.strictEqual(game.getHand(0).length, 4);
    assert.strictEqual(game.getHand(1).length, 4);
    assert.strictEqual(game.stockCount, 24);
    assert.strictEqual(game.currentPlayer, 0);
    assert.strictEqual(totalCards(game), 40);
  });

  it("CardPlayed event lists the captured cards in chain order, and captures go to the pile", () => {
    // Table 3, 5, 4 of Oros (in that order); seat 0 plays the 3 of Copas: takes 3, 4, 5 → Missa.
    const game = new StateBuilder()
      .dealer(1).turn(0).deal(1, 2)
      .hand(0, C(Suit.Copas, 3), C(Suit.Copas, 1))
      .hand(1, C(Suit.Copas, 11), C(Suit.Copas, 12))
      .table(C(Suit.Oros, 3), C(Suit.Oros, 5), C(Suit.Oros, 4))
      .lastPlay(1, C(Suit.Oros, 4), true)
      .lastCapturer(1).pilesWithRest(10)
      .build();

    const events = game.playCard(0, C(Suit.Copas, 3));

    const played = eventsOfType(events, "cardPlayed")[0];
    assert.ok(played.isCapture);
    assert.deepStrictEqual(played.captured.map((c) => c.rank), [3, 4, 5]);
    assert.strictEqual(game.getPileCount(0), 14, "10 + the played card + 3 captured");
    assert.strictEqual(game.table.length, 0);
    // Not a Derba: the dropped card was a 4, the played card a 3.
    Expect.awards(events, [0, ScoreReason.Missa, 1]);
    assert.deepStrictEqual(events.map((e) => e.type), ["cardPlayed", "scoreAwarded", "turnStarted"]);
  });
});
