/**
 * Port of Unity StateFactoryTests.cs: the test-only state factory (RondaGame.fromSetup) builds
 * exactly the state asked for, refuses impossible states and agrees with full scripted decks.
 * C# `Factory_IsNotPartOfThePublicApi` (a reflection check of `internal`) has no TypeScript
 * equivalent and is not ported; see the port notes.
 */
import assert from "assert";
import { type GameEvent, InvalidArgumentError, ScoreReason, Suit, eventsOfType } from "../../src/game/index.js";
import { A, C, Expect, H, StateBuilder, assertCards, ed02 } from "./support/fixtures.js";

describe("game/StateFactory", () => {
  it("ED03_DealerTookLast_TwentyThreePlusThreeLeftover_ScoresSix", () => {
    const game = new StateBuilder()
      .dealer(H).turn(H).deal(1, 5)
      .scores(10, 8)
      .hand(H, C(Suit.Copas, 12))
      .table(C(Suit.Oros, 2), C(Suit.Oros, 6), C(Suit.Oros, 10), C(Suit.Oros, 12))
      .lastPlay(A, C(Suit.Oros, 10), true)
      .lastCapturer(A)
      .pilesWithRest(21)
      .build();
    Expect.piles(game, 21, 14, "at the start");

    const events = game.playCard(H, C(Suit.Copas, 12));

    const played = eventsOfType(events, "cardPlayed");
    assert.strictEqual(played.length, 1);
    Expect.tableRanks(played[0].captured, 12);
    const tally = eventsOfType(events, "deckTallied");
    assert.strictEqual(tally.length, 1);
    assert.strictEqual(tally[0].dealer, H);
    assert.strictEqual(tally[0].lastCapturer, H);
    Expect.tableRanks(tally[0].leftover, 2, 6, 10);
    assert.strictEqual(tally[0].leftoverTo, H);
    assert.deepStrictEqual(tally[0].pileCounts, [26, 14]);
    Expect.awards(events, [H, ScoreReason.CardsOverThreshold, 6]);
    Expect.scores(game, 16, 8, "after the tally");
    assert.strictEqual(game.deckRound, 2);
    assert.strictEqual(game.dealer, A);
  });

  it("Factory_ReproducesTheFullDeckResult_OfED02", () => {
    const deck = ed02();
    const full = deck.start();
    deck.playDeals(full, 4);
    deck.playRange(full, 5, 1, 7);
    const fullEvents = deck.playRange(full, 5, 8, 8);

    const hLast = C(Suit.Bastos, 12);
    const direct = new StateBuilder()
      .dealer(H).turn(H).deal(1, 5)
      .scores(4, 17)
      .hand(H, hLast)
      .lastPlay(A, C(Suit.Espadas, 12), false)
      .lastCapturer(A)
      .pilesWithRest(8)
      .build();
    Expect.piles(direct, 8, 31, "before the last card");
    const directEvents = direct.playCard(H, hLast);

    const a = eventsOfType(fullEvents, "deckTallied")[0];
    const b = eventsOfType(directEvents, "deckTallied")[0];
    assert.deepStrictEqual(b.pileCounts, a.pileCounts);
    assert.strictEqual(b.lastCapturer, a.lastCapturer);
    assert.strictEqual(b.leftoverTo, a.leftoverTo);
    assert.strictEqual(b.dealer, a.dealer);
    Expect.tableRanks(b.leftover, ...a.leftover.map((c) => c.rank));
    const awards = (events: readonly GameEvent[]): string[] =>
      eventsOfType(events, "scoreAwarded").map((e) => `${e.seat}|${e.reason}|${e.points}|${e.newScore}`).sort();
    assert.deepStrictEqual(awards(directEvents), awards(fullEvents));
    assert.strictEqual(direct.getScore(H), full.getScore(H));
    assert.strictEqual(direct.getScore(A), full.getScore(A));
    assert.strictEqual(direct.deckRound, full.deckRound);
    assert.strictEqual(direct.dealer, full.dealer);
  });

  it("Factory_BuildsExactlyTheStateAskedFor", () => {
    const game = new StateBuilder()
      .dealer(A).turn(H).deal(2, 3)
      .scores(12, 30)
      .hand(H, C(Suit.Oros, 1), C(Suit.Oros, 2))
      .hand(A, C(Suit.Copas, 1), C(Suit.Copas, 2))
      .table(C(Suit.Espadas, 7))
      .stock(C(Suit.Bastos, 1), C(Suit.Bastos, 2), C(Suit.Bastos, 3), C(Suit.Bastos, 4),
        C(Suit.Bastos, 5), C(Suit.Bastos, 6), C(Suit.Bastos, 7), C(Suit.Bastos, 10))
      .lastCapturer(A)
      .pilesWithRest(10)
      .build();

    assert.strictEqual(game.dealer, A);
    assert.strictEqual(game.currentPlayer, H);
    assert.strictEqual(game.deckRound, 2);
    assert.strictEqual(game.dealNumber, 3);
    Expect.scores(game, 12, 30, "as set");
    Expect.piles(game, 10, 17, "as set"); // 40 − 4 in hands − 1 on the table − 8 in stock − 10
    assertCards(game.getHand(H), [C(Suit.Oros, 1), C(Suit.Oros, 2)]);
    assertCards(game.table, [C(Suit.Espadas, 7)]);
    assert.strictEqual(game.stockCount, 8);
    assert.ok(!game.isMatchOver);
    assert.ok(!game.isAnnounceWindowOpen);
    assert.ok(game.canPlay(H, C(Suit.Oros, 1)));
    assert.ok(!game.canPlay(A, C(Suit.Copas, 1)), "not A's turn");
  });

  // ---------- Impossible states are refused ----------

  function valid(): StateBuilder {
    return new StateBuilder()
      .dealer(H).turn(H).deal(1, 5)
      .hand(H, C(Suit.Copas, 12))
      .table(C(Suit.Oros, 2))
      .lastCapturer(A)
      .pilesWithRest(18);
  }

  it("Factory_AcceptsTheValidBaseState", () => {
    assert.doesNotThrow(() => valid().build());
  });

  it("Factory_Refuses_MissingOrDuplicatedCards", () => {
    let b = valid();
    b.setup.piles[1].splice(0, 1);
    assert.throws(() => b.build(), InvalidArgumentError, "39 cards");

    b = valid();
    b.setup.piles[1].push(C(Suit.Copas, 12)); // also in H's hand
    assert.throws(() => b.build(), InvalidArgumentError, "a card twice");
  });

  it("Factory_Refuses_TwoCardsOfOneRankOnTheTable", () => {
    const b = new StateBuilder()
      .dealer(H).turn(H).deal(1, 5)
      .hand(H, C(Suit.Copas, 12))
      .table(C(Suit.Oros, 2), C(Suit.Copas, 2))
      .lastCapturer(A)
      .pilesWithRest(18);
    assert.throws(() => b.build(), InvalidArgumentError);
  });

  it("Factory_Refuses_HandsThatCannotAlternate", () => {
    const b = new StateBuilder()
      .dealer(H).turn(A).deal(1, 5) // A to move with an empty hand
      .hand(H, C(Suit.Copas, 12))
      .lastCapturer(A)
      .pilesWithRest(19);
    assert.throws(() => b.build(), InvalidArgumentError);
  });

  it("Factory_Refuses_AFinishedMatch", () => {
    assert.throws(() => valid().scores(41, 3).build(), InvalidArgumentError);
  });

  it("Factory_Refuses_InconsistentCaptureHistory", () => {
    assert.throws(() => valid().lastCapturer(-1).build(), InvalidArgumentError, "piles are not empty");

    assert.throws(() => valid().lastPlay(A, C(Suit.Copas, 5), true).build(), InvalidArgumentError,
      "that card is not on the table");

    // The previous play was a capture by H, but A is named as the last capturer.
    const b = new StateBuilder()
      .dealer(H).turn(H).deal(1, 5)
      .hand(H, C(Suit.Copas, 12))
      .lastPlay(H, C(Suit.Espadas, 4), false)
      .lastCapturer(A)
      .pilesWithRest(18);
    assert.throws(() => b.build(), InvalidArgumentError);

    assert.throws(() => valid().deal(1, 2).lastPlay(A, C(Suit.Oros, 2), true, 3).build(), InvalidArgumentError,
      "a later deal");
  });

  it("Factory_Refuses_AnAnnouncementWindowPastItsClosingPlay", () => {
    assert.throws(() => valid().announceWindow(2).build(), InvalidArgumentError);
  });

  it("Factory copies the cards it is given (no shared mutable state with the caller)", () => {
    const b = valid();
    const game = b.build();
    b.setup.hands[0].length = 0;
    b.setup.table.push(C(Suit.Bastos, 2));
    assert.strictEqual(game.getHand(H).length, 1);
    assertCards(game.table, [C(Suit.Oros, 2)]);
  });
});
