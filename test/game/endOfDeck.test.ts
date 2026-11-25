/**
 * Port of Unity EndOfDeckTests.cs: EndOfDeckTests (QA ED-01…ED-07) and MatchEndTests
 * (ME-01, ME-02, ME-05, ME-06, DB-07, RN-13). Fixtures, comments and expected values are the
 * C# test's own (worked out by hand in Unity and cross-checked with an independent model).
 */
import assert from "assert";
import { IllegalActionError, RondaGame, ScoreReason, eventsOfType, type GameEvent, type DeckTalliedEvent } from "../../src/game/index.js";
import { A, Expect, H, ScriptedDeck, ed02 } from "./support/fixtures.js";

const P = (...ranks: number[]): number[] => ranks;

// ---------- Fixtures ----------

/** ED-01 and ED-07. Dealer H. … Deal 5 ends with table {5, 12}; last capture H (the dealer). Piles H 20 / A 18. */
function ed0107(): ScriptedDeck {
  return new ScriptedDeck(H)
    .deal(P(1, 2, 3, 6), P(2, 3, 6, 1))
    .deal(P(7, 7, 10, 10), P(7, 7, 10, 10))
    .deal(P(1, 2, 3, 6), P(2, 3, 6, 1))
    .deal(P(4, 5, 11, 12), P(5, 11, 12, 4))
    .deal(P(5, 11, 4, 5), P(12, 11, 4, 12));
}

/** ED-04. Dealer H. Deals 1-4 as ED-01. Deal 5 ends with table {12}; last capture H. */
function ed04(): ScriptedDeck {
  return new ScriptedDeck(H)
    .deal(P(1, 2, 3, 6), P(2, 3, 6, 1))
    .deal(P(7, 7, 10, 10), P(7, 7, 10, 10))
    .deal(P(1, 2, 3, 6), P(2, 3, 6, 1))
    .deal(P(4, 5, 11, 12), P(5, 11, 12, 4))
    .deal(P(11, 4, 4, 5), P(12, 11, 12, 5));
}

/** ED-05. Dealer H. Deals 1-4 → piles H 20 / A 12, scores H 18 / A 6. Deal 5 as ED-02; last capture A. */
function ed05(): ScriptedDeck {
  return new ScriptedDeck(H)
    .deal(P(5, 5, 6, 6), P(5, 5, 6, 6))
    .deal(P(1, 2, 3, 4), P(2, 3, 4, 1))
    .deal(P(7, 7, 10, 10), P(7, 7, 10, 10))
    .deal(P(1, 2, 3, 4), P(2, 3, 4, 1))
    .deal(P(11, 11, 11, 12), P(12, 11, 12, 12));
}

/** ED-06. Dealer H. Deals 1-4 → piles H 26 / A 6, scores H 25 / A 3. Deal 5 ends with table {5}; last capture A. */
function ed06(): ScriptedDeck {
  return new ScriptedDeck(H)
    .deal(P(4, 5, 11, 12), P(5, 11, 12, 4))
    .deal(P(1, 1, 2, 2), P(1, 1, 2, 2))
    .deal(P(3, 3, 6, 6), P(3, 3, 6, 6))
    .deal(P(7, 7, 10, 10), P(7, 7, 10, 10))
    .deal(P(5, 4, 11, 4), P(12, 12, 11, 5));
}

function playLastCard(deck: ScriptedDeck, game: RondaGame): { tally: DeckTalliedEvent; events: GameEvent[] } {
  const events = deck.playRange(game, 5, 8, 8);
  const tallies = eventsOfType(events, "deckTallied");
  assert.strictEqual(tallies.length, 1);
  return { tally: tallies[0], events };
}

describe("game/EndOfDeck", () => {
  it("ED01_LeftoverCards_GoToTheLastCapturer", () => {
    const deck = ed0107();
    const game = deck.start();
    deck.playDeals(game, 4);
    Expect.piles(game, 14, 18, "after deal 4");
    Expect.scores(game, 11, 9, "after deal 4");
    deck.playRange(game, 5, 1, 7);
    Expect.piles(game, 20, 18, "before the last card");
    Expect.scores(game, 14, 9, "before the last card");

    const { tally } = playLastCard(deck, game);

    Expect.tableRanks(tally.leftover, 5, 12);
    assert.strictEqual(tally.lastCapturer, H);
    assert.strictEqual(tally.leftoverTo, H);
    assert.deepStrictEqual(tally.pileCounts, [22, 18]);
    assert.strictEqual(tally.pileCounts[0] + tally.pileCounts[1], 40);
    assert.strictEqual(game.deckRound, 2, "a new deck starts");
    assert.strictEqual(game.table.length, 0);
  });

  it("ED02_DealerNotLastToTake_OtherSideGetsFive_PlusCardsOverTwenty", () => {
    const deck = ed02();
    const game = deck.start();
    deck.playDeals(game, 4);
    Expect.piles(game, 8, 24, "after deal 4");
    Expect.scores(game, 4, 12, "after deal 4");
    deck.playRange(game, 5, 1, 7);
    Expect.piles(game, 8, 31, "before the last card");
    Expect.scores(game, 4, 17, "before the last card");

    const { tally, events } = playLastCard(deck, game);

    assert.strictEqual(tally.dealer, H);
    assert.strictEqual(tally.lastCapturer, A);
    Expect.tableRanks(tally.leftover, 12);
    assert.strictEqual(tally.leftoverTo, A);
    assert.deepStrictEqual(tally.pileCounts, [8, 32]);
    Expect.awards(events, [A, ScoreReason.DealerPenalty, 5], [A, ScoreReason.CardsOverThreshold, 12]);
    Expect.scores(game, 4, 34, "after the tally");
    assert.ok(!game.isMatchOver);
    assert.strictEqual(game.deckRound, 2);
    assert.strictEqual(game.dealer, A, "the dealer alternates");
    Expect.piles(game, 0, 0, "at the start of deck 2");
  });

  it("ED04_TwentyEach_DealerTookLast_NoTallyPoints", () => {
    const deck = ed04();
    const game = deck.start();
    deck.playDeals(game, 4);
    deck.playRange(game, 5, 1, 7);
    Expect.piles(game, 17, 20, "before the last card");
    Expect.scores(game, 11, 10, "before the last card");

    const { tally, events } = playLastCard(deck, game);

    assert.strictEqual(tally.dealer, H);
    assert.strictEqual(tally.lastCapturer, H);
    Expect.tableRanks(tally.leftover, 12);
    assert.deepStrictEqual(tally.pileCounts, [20, 20]);
    Expect.awards(events, [H, ScoreReason.Derba, 1]); // the last play's own Derba; nothing from the tally
    Expect.scores(game, 12, 10, "after the tally");
  });

  it("ED05_TwentyEach_NonDealerTookLast_GetsFiveOnly", () => {
    const deck = ed05();
    const game = deck.start();
    deck.playDeals(game, 4);
    Expect.piles(game, 20, 12, "after deal 4");
    Expect.scores(game, 18, 6, "after deal 4");
    deck.playRange(game, 5, 1, 7);
    Expect.piles(game, 20, 19, "before the last card");
    Expect.scores(game, 18, 11, "before the last card");

    const { tally, events } = playLastCard(deck, game);

    assert.strictEqual(tally.lastCapturer, A);
    assert.deepStrictEqual(tally.pileCounts, [20, 20]);
    Expect.awards(events, [A, ScoreReason.DealerPenalty, 5]);
    Expect.scores(game, 18, 16, "after the tally");
  });

  it("ED06_DealerOverTwenty_AndNonDealerTookLast_BothScore", () => {
    const deck = ed06();
    const game = deck.start();
    deck.playDeals(game, 4);
    Expect.piles(game, 26, 6, "after deal 4");
    Expect.scores(game, 25, 3, "after deal 4");
    deck.playRange(game, 5, 1, 7);
    Expect.piles(game, 30, 9, "before the last card");
    Expect.scores(game, 26, 4, "before the last card");

    const { tally, events } = playLastCard(deck, game);

    assert.strictEqual(tally.lastCapturer, A);
    Expect.tableRanks(tally.leftover, 5);
    assert.deepStrictEqual(tally.pileCounts, [30, 10]);
    Expect.awards(events, [A, ScoreReason.DealerPenalty, 5], [H, ScoreReason.CardsOverThreshold, 10]);
    Expect.scores(game, 36, 9, "after the tally");
  });

  it("ED07_LeftoverCountsTowardsCardsOverTwenty", () => {
    const deck = ed0107();
    const game = deck.start();
    deck.playDeals(game, 4);
    deck.playRange(game, 5, 1, 7);
    Expect.piles(game, 20, 18, "before the last card");

    const { events } = playLastCard(deck, game);

    Expect.awards(events, [H, ScoreReason.CardsOverThreshold, 2]);
    Expect.scores(game, 16, 9, "after the tally");
  });

  it("the new deck after a tally is dealt by the other seat, and the new leader is its non-dealer", () => {
    const deck = ed02();
    const game = deck.start();
    deck.playDeals(game, 4);
    deck.playRange(game, 5, 1, 7);
    const { events } = playLastCard(deck, game);

    const types = events.map((e) => e.type);
    const tallyAt = types.indexOf("deckTallied");
    assert.deepStrictEqual(types.slice(tallyAt + 3), ["deckStarted", "dealStarted", "turnStarted"]);
    const started = eventsOfType(events, "deckStarted")[0];
    assert.strictEqual(started.deckRound, 2);
    assert.strictEqual(started.dealer, A);
    assert.strictEqual(game.currentPlayer, H, "the non-dealer leads");
    assert.strictEqual(game.stockCount, 32);
  });
});

// ---------- Match end ----------

function march(deck: ScriptedDeck, r: number, s: number): ScriptedDeck {
  return deck.deal(P(r, r, s, s), P(r, r, s, s), r, s);
}

/** Deals 1-4 march (1,2), (3,4), (5,6), (7,11) → dealer 40. Deal 5: the dealer's Missa on play 4 → 41. */
function missaToFortyOne(dealer: 0 | 1): ScriptedDeck {
  const deck = new ScriptedDeck(dealer);
  march(deck, 1, 2);
  march(deck, 3, 4);
  march(deck, 5, 6);
  march(deck, 7, 11);
  return deck.deal(P(10, 10, 12, 12), P(12, 12, 10, 10), 10, 12);
}

function playToForty(deck: ScriptedDeck, game: RondaGame): void {
  const expected = [10, 20, 30, 40];
  for (let deal = 1; deal <= 4; deal++) {
    deck.playRange(game, deal);
    assert.strictEqual(game.getScore(deck.dealer), expected[deal - 1], "dealer score after deal " + deal);
    assert.strictEqual(game.getScore(deck.leader), 0, "leader score after deal " + deal);
    assert.ok(!game.isMatchOver);
  }
}

describe("game/MatchEnd", () => {
  for (const [scorer, name] of [[H, "HumanWins"], [A, "HumanLoses"]] as const) {
    it(`ME01_MissaToExactly41_EndsTheMatch_${name}`, () => {
      const deck = missaToFortyOne(scorer);
      const game = deck.start();
      playToForty(deck, game);

      const windowCloses = deck.playRange(game, 5, 1, 2);
      const rondas = eventsOfType(windowCloses, "scoreAwarded");
      assert.strictEqual(rondas.length, 1);
      assert.strictEqual(rondas[0].reason, ScoreReason.Announcement);
      assert.strictEqual(rondas[0].requested, 2, "two rondas requested");
      assert.strictEqual(rondas[0].points, 0, "ronda points cannot go past 40 (RN-13)");
      deck.playRange(game, 5, 3, 3);
      assert.strictEqual(game.getScore(scorer), 40, "one point short, immediately before the threshold");
      assert.ok(!game.isMatchOver);

      const deciding = deck.playRange(game, 5, 4, 4);

      Expect.awards(deciding, [scorer, ScoreReason.Missa, 1]);
      const ends = eventsOfType(deciding, "matchEnded");
      assert.strictEqual(ends.length, 1);
      assert.strictEqual(ends[0].winner, scorer);
      assert.strictEqual(ends[0].scores[scorer], 41);
      assert.strictEqual(ends[0].scores[1 - scorer], 0);
      assert.deepStrictEqual(eventsOfType(deciding, "deckTallied"), [], "no tally when the match ends during play");
      assert.ok(game.isMatchOver);
      assert.strictEqual(game.winner, scorer);
      assert.deepStrictEqual(game.getLegalCards(game.currentPlayer), [], "no card can be played after the match ends");
      assert.throws(() => game.playCard(deck.leader, deck.cardAt(5, 5)), IllegalActionError);
    });
  }

  it("DB07_DerbaToExactly41_EndsTheMatch", () => {
    const deck = new ScriptedDeck(A);
    march(deck, 3, 4);
    march(deck, 5, 6);
    march(deck, 7, 10);
    march(deck, 11, 12);
    deck.deal(P(1, 1, 2, 1), P(2, 1, 2, 2));
    const game = deck.start();
    playToForty(deck, game);

    deck.playRange(game, 5, 1, 5);
    Expect.scores(game, 1, 40, "immediately before the deciding play");

    const deciding = deck.playRange(game, 5, 6, 6);

    Expect.awards(deciding, [A, ScoreReason.Derba, 1]);
    Expect.tableRanks(game.table, 1);
    const ends = eventsOfType(deciding, "matchEnded");
    assert.strictEqual(ends.length, 1);
    assert.strictEqual(ends[0].winner, A);
    assert.deepStrictEqual(ends[0].scores, [1, 41]);
    assert.ok(game.isMatchOver);
  });

  it("ME02_TallyLiftsPast41_WinnerDecidedAfterTheWholeTally", () => {
    const deck = new ScriptedDeck(A);
    march(deck, 1, 2);
    march(deck, 3, 4);
    march(deck, 5, 6);
    march(deck, 7, 10);
    deck.deal(P(11, 11, 11, 11), P(12, 12, 12, 12));
    const game = deck.start();
    playToForty(deck, game);

    deck.playRange(game, 5, 1, 7);
    Expect.scores(game, 2, 40, "before the tally");
    Expect.piles(game, 5, 34, "before the tally");
    assert.ok(!game.isMatchOver, "40 is not a win");

    const last = deck.playRange(game, 5, 8, 8);

    const tally = eventsOfType(last, "deckTallied");
    assert.strictEqual(tally.length, 1);
    assert.strictEqual(tally[0].lastCapturer, H);
    Expect.tableRanks(tally[0].leftover, 12);
    assert.deepStrictEqual(tally[0].pileCounts, [6, 34]);
    Expect.awards(last, [H, ScoreReason.DealerPenalty, 5], [A, ScoreReason.CardsOverThreshold, 14]);
    const ends = eventsOfType(last, "matchEnded");
    assert.strictEqual(ends.length, 1);
    assert.strictEqual(ends[0].winner, A);
    assert.deepStrictEqual(ends[0].scores, [7, 54]);
    assert.deepStrictEqual(eventsOfType(last, "deckStarted"), [], "no new deck after the match ends");
  });

  it("ME05_ConfiguredTarget_MovesTheThresholdAndTheRondaCap", () => {
    const rules = { targetScore: 21 };
    const deck = new ScriptedDeck(A);
    march(deck, 1, 2);
    march(deck, 3, 4);
    deck.deal(P(10, 10, 12, 12), P(12, 12, 10, 10), 10, 12);
    march(deck, 5, 6);
    march(deck, 7, 11);
    const game = deck.start(rules);

    deck.playRange(game, 1);
    deck.playRange(game, 2);
    Expect.scores(game, 0, 20, "after deal 2");
    const rondas = eventsOfType(deck.playRange(game, 3, 1, 2), "scoreAwarded");
    assert.strictEqual(rondas.length, 1);
    assert.strictEqual(rondas[0].points, 0, "ronda points stop at target − 1 = 20");
    deck.playRange(game, 3, 3, 3);
    assert.ok(!game.isMatchOver);

    const deciding = deck.playRange(game, 3, 4, 4);

    Expect.awards(deciding, [A, ScoreReason.Missa, 1]);
    assert.ok(game.isMatchOver);
    assert.strictEqual(game.winner, A);
    assert.strictEqual(game.getScore(A), 21);
  });

  it("ME06_NewMatchAfterAFinishedOne_StartsClean_AndReplaysIdentically", () => {
    const rules = {};
    const deck = missaToFortyOne(A);
    const first = deck.start(rules);
    deck.playDeals(first, 4);
    deck.playRange(first, 5, 1, 4);
    assert.ok(first.isMatchOver);

    const replay = missaToFortyOne(A);
    const second = replay.start(rules);

    Expect.scores(second, 0, 0, "at the start of the new match");
    Expect.piles(second, 0, 0, "at the start of the new match");
    assert.strictEqual(second.table.length, 0);
    assert.strictEqual(second.getHand(0).length, 4);
    assert.strictEqual(second.getHand(1).length, 4);
    assert.strictEqual(second.stockCount, 32);
    assert.strictEqual(second.deckRound, 1);
    assert.strictEqual(second.dealNumber, 1);
    assert.ok(!second.isMatchOver);
    assert.strictEqual(second.winner, -1);
    assert.deepStrictEqual(rules, {}, "the rules object is not changed by a match");
    assert.strictEqual(second.rules.targetScore, 41);

    replay.playDeals(second, 4);
    replay.playRange(second, 5, 1, 4);
    assert.ok(second.isMatchOver);
    assert.strictEqual(second.winner, first.winner);
    assert.strictEqual(second.getScore(0), first.getScore(0));
    assert.strictEqual(second.getScore(1), first.getScore(1));
  });
});
