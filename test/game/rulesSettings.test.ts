/**
 * Port of Unity RulesSettingsTests.cs: the unverified assumptions H-1 … H-10 as RulesConfig
 * settings, each at its default and every implemented alternative. Fixtures and expected values
 * are the C# test's own (worked out by hand in each C# test comment).
 */
import assert from "assert";
import {
  type RulesConfig,
  type ScoreReason as ScoreReasonT,
  AnnouncementTie,
  BothReachTarget,
  DEFAULT_RULES,
  DotNetRandom,
  FirstPlayer,
  InvalidArgumentError,
  PendingAnnouncementsAtMatchEnd,
  RondaGame,
  ScoreReason,
  Suit,
  TringlaAwardCap,
  createRules,
  createStandardDeck,
  eventsOfType,
  type GameEvent,
} from "../../src/game/index.js";
import { A, C, Expect, H, StateBuilder, assertCards, ranksOf } from "./support/fixtures.js";
import { SimpleAi } from "./support/simpleAi.js";

describe("game/RulesSettings", () => {
  // ---------- Defaults ----------

  it("Defaults_AreTheBehaviourBeforeTheSettingsExisted", () => {
    const rules = createRules();
    assert.strictEqual(rules.firstPlayer, FirstPlayer.NonDealer, "H-1");
    assert.strictEqual(rules.announcementTie, AnnouncementTie.NobodyScores, "H-2");
    assert.strictEqual(rules.bothReachTarget, BothReachTarget.HigherScoreWinsTieReplays, "H-3");
    assert.strictEqual(rules.chainWrapsAfterTwelve, false, "H-4");
    assert.strictEqual(rules.derbaAcrossDeals, true, "H-5");
    assert.strictEqual(rules.pointsAfterWinningPointCount, false, "H-6");
    assert.strictEqual(rules.pendingAnnouncementsAtMatchEnd, PendingAnnouncementsAtMatchEnd.Discard, "H-7");
    assert.strictEqual(rules.tringlaAwardCap, TringlaAwardCap.WholeAwardUncapped, "H-8");
    assert.strictEqual(rules.quadCountsAsTwoAnnouncements, false, "H-9");
    assert.strictEqual(rules.firstDealerSeat, null, "H-10");
  });

  it("verified/provisional defaults match C# RulesConfig", () => {
    assert.deepStrictEqual(
      { ...DEFAULT_RULES },
      {
        targetScore: 41, cardsPerDeal: 4, mustCapture: false, missaPoints: 1, missaOnFinalPlay: true,
        derbaPoints: 1, rondaPoints: 1, tringlaPoints: 5, quadCountsAsTringla: true, announceWindowPlays: 2,
        rondaCannotWin: true, dealerPenaltyPoints: 5, pileThreshold: 20, dealerAlternates: true,
        firstPlayer: "NonDealer", announcementTie: "NobodyScores", bothReachTarget: "HigherScoreWinsTieReplays",
        chainWrapsAfterTwelve: false, derbaAcrossDeals: true, pointsAfterWinningPointCount: false,
        pendingAnnouncementsAtMatchEnd: "Discard", tringlaAwardCap: "WholeAwardUncapped",
        quadCountsAsTwoAnnouncements: false, firstDealerSeat: null,
      });
  });

  it("SingleOptionSettings_HaveNoUndefinedAlternatives", () => {
    assert.strictEqual(Object.values(AnnouncementTie).length, 1, "H-2");
    assert.strictEqual(Object.values(PendingAnnouncementsAtMatchEnd).length, 1, "H-7");
    assert.strictEqual(Object.values(TringlaAwardCap).length, 1, "H-8");
  });

  // ---------- H-1 First player ----------

  for (const [setting, expectedLeader] of [[FirstPlayer.NonDealer, H], [FirstPlayer.Dealer, A]] as const) {
    it(`H1_FirstPlayer_LeadsEveryDeal (${setting})`, () => {
      const order = createStandardDeck();
      const game = new RondaGame({ firstPlayer: setting }, 1);
      game.startMatch({ firstDealer: A, firstDeckOrder: order });

      assert.strictEqual(game.currentPlayer, expectedLeader, "deal 1 leader");
      assertCards(game.getHand(expectedLeader), order.slice(0, 4), "the leader gets the first 4 cards");
      assertCards(game.getHand(1 - expectedLeader), order.slice(4, 8));

      for (let play = 0; play < 8; play++) {
        const seat: number = game.currentPlayer;
        assert.strictEqual(seat, play % 2 === 0 ? expectedLeader : 1 - expectedLeader, "players alternate");
        game.playCard(seat, game.getHand(seat)[0]);
      }
      assert.strictEqual(game.dealNumber, 2);
      assert.strictEqual(game.currentPlayer, expectedLeader, "deal 2 leader");
    });
  }

  // ---------- H-2 Equal announcements ----------

  it("H2_EqualAnnouncements_NobodyScores", () => {
    const game = new StateBuilder()
      .dealer(A).turn(H).deal(1, 1).announceWindow(0)
      .hand(H, C(Suit.Oros, 5), C(Suit.Copas, 5), C(Suit.Oros, 1), C(Suit.Oros, 2))
      .hand(A, C(Suit.Espadas, 5), C(Suit.Bastos, 5), C(Suit.Copas, 7), C(Suit.Copas, 11))
      .lastCapturer(A).pilesWithRest(16)
      .build();
    assert.ok(game.announce(H, 5));
    assert.ok(game.announce(A, 5));

    game.playCard(H, C(Suit.Oros, 1));
    const closing = game.playCard(A, C(Suit.Copas, 7));

    const resolved = eventsOfType(closing, "announcementsResolved");
    assert.strictEqual(resolved.length, 1);
    assert.strictEqual(resolved[0].winner, -1);
    assert.deepStrictEqual(eventsOfType(closing, "scoreAwarded"), []);
    Expect.scores(game, 0, 0, "after the tie");
  });

  // ---------- H-3 Both players reach the target in one tally ----------

  /** Last card of the deck. Dealer H drops the 5 of Oros; A made the last capture. Piles H 24 / A 15. */
  function lastCardBothReach(rules: Partial<RulesConfig>, hScore: number, aScore: number): RondaGame {
    return new StateBuilder(rules)
      .dealer(H).turn(H).deal(1, 5)
      .scores(hScore, aScore)
      .hand(H, C(Suit.Oros, 5))
      .lastPlay(A, C(Suit.Copas, 7), false)
      .lastCapturer(A)
      .pilesWithRest(24)
      .build();
  }

  for (const [setting, aWins] of [[BothReachTarget.HigherScoreWinsTieReplays, true], [BothReachTarget.AlwaysPlayAnotherDeck, false]] as const) {
    it(`H3_BothReachTheTarget_DifferentScores (${setting})`, () => {
      const game = lastCardBothReach({ bothReachTarget: setting }, 37, 37);

      const events = game.playCard(H, C(Suit.Oros, 5));

      Expect.awards(events, [A, ScoreReason.DealerPenalty, 5], [H, ScoreReason.CardsOverThreshold, 4]);
      Expect.scores(game, 41, 42, "after the tally");
      assert.strictEqual(game.isMatchOver, aWins);
      if (aWins) assert.strictEqual(game.winner, A);
      else assert.strictEqual(game.deckRound, 2, "another deck is played");
    });
  }

  for (const setting of [BothReachTarget.HigherScoreWinsTieReplays, BothReachTarget.AlwaysPlayAnotherDeck]) {
    it(`H3_BothReachTheTarget_ExactTie_PlaysAnotherDeck (${setting})`, () => {
      const game = lastCardBothReach({ bothReachTarget: setting }, 37, 36);

      game.playCard(H, C(Suit.Oros, 5));

      Expect.scores(game, 41, 41, "after the tally");
      assert.ok(!game.isMatchOver);
      assert.strictEqual(game.deckRound, 2);
    });
  }

  /**
   * CHARACTERISATION of current C# behaviour, not a verified rule (Unity finding F-1): after a tie
   * at or above the target, the first non-capped point of the next deck wins.
   */
  it("H3_AfterATieAtTheTarget_TheFirstPointOfTheNextDeckWins_CurrentBehaviour", () => {
    const game = lastCardBothReach({}, 37, 36);
    game.playCard(H, C(Suit.Oros, 5));
    assert.ok(game.getScore(H) === 41 && game.getScore(A) === 41 && !game.isMatchOver, "setup: a 41-41 tie after the tally");

    const rng = new DotNetRandom(7);
    let firstPoint: Extract<GameEvent, { type: "scoreAwarded" }> | undefined;
    let playEvents: readonly GameEvent[] = [];
    while (!game.isMatchOver) {
      const seat = game.currentPlayer;
      const legal = game.getLegalCards(seat);
      playEvents = game.playCard(seat, legal[rng.next(legal.length)]);
      firstPoint = eventsOfType(playEvents, "scoreAwarded").find((e) => e.points > 0);
      if (firstPoint !== undefined) break;
    }

    assert.ok(firstPoint !== undefined, "someone scores in the next deck");
    assert.ok(game.isMatchOver, "the first point ends the match");
    assert.strictEqual(game.winner, firstPoint.seat);
    assert.strictEqual(game.deckRound, 2, "during the next deck, before its tally");
    assert.deepStrictEqual(eventsOfType(playEvents, "deckTallied"), []);
  });

  // ---------- H-4 Chain wraps after 12 (engine level) ----------

  for (const [wrap, expectedCaptured, expectedTable] of [[false, [12], [1, 2, 6]], [true, [12, 1, 2], [6]]] as const) {
    it(`H4_Engine_UsesTheSetting (wrap=${wrap})`, () => {
      const game = new StateBuilder({ chainWrapsAfterTwelve: wrap })
        .dealer(A).turn(H).deal(1, 4)
        .hand(H, C(Suit.Copas, 12), C(Suit.Copas, 3))
        .hand(A, C(Suit.Copas, 4), C(Suit.Copas, 5))
        .table(C(Suit.Oros, 12), C(Suit.Oros, 1), C(Suit.Oros, 2), C(Suit.Oros, 6))
        .lastCapturer(A).pilesWithRest(15)
        .build();

      const played = eventsOfType(game.playCard(H, C(Suit.Copas, 12)), "cardPlayed");
      assert.strictEqual(played.length, 1);
      assert.deepStrictEqual(ranksOf(played[0].captured), [...expectedCaptured]);
      Expect.tableRanks(game.table, ...expectedTable);
    });
  }

  // ---------- H-5 Derba across a deal boundary ----------

  for (const [setting, lastPlayDeal, expectedDerba] of [[true, 1, 1], [false, 1, 0], [false, 2, 1]] as const) {
    it(`H5_DerbaAcrossDeals (setting=${setting}, drop in deal ${lastPlayDeal})`, () => {
      const game = new StateBuilder({ derbaAcrossDeals: setting })
        .dealer(A).turn(H).deal(1, 2)
        .hand(H, C(Suit.Copas, 7), C(Suit.Copas, 1), C(Suit.Copas, 2), C(Suit.Copas, 4))
        .hand(A, C(Suit.Espadas, 5), C(Suit.Bastos, 5), C(Suit.Espadas, 11), C(Suit.Espadas, 12))
        .table(C(Suit.Oros, 7), C(Suit.Oros, 3))
        .lastPlay(A, C(Suit.Oros, 7), true, lastPlayDeal)
        .lastCapturer(A).pilesWithRest(15)
        .build();

      const events = game.playCard(H, C(Suit.Copas, 7));

      if (expectedDerba === 1) Expect.awards(events, [H, ScoreReason.Derba, 1]);
      else Expect.awards(events);
      Expect.tableRanks(game.table, 3);
    });
  }

  it("H5 never across decks: a new deck forgets the previous play", () => {
    // Dealer H plays the last card of deck 1 as a drop; in deck 2 nothing can be a Derba of it.
    const game = new StateBuilder()
      .dealer(H).turn(H).deal(1, 5)
      .hand(H, C(Suit.Oros, 5))
      .lastPlay(A, C(Suit.Copas, 7), false)
      .lastCapturer(A)
      .pilesWithRest(24)
      .build();
    assert.ok(game.wouldBeDerba(A, C(Suit.Copas, 5)) === false, "before: H's previous play was not a drop");
    game.playCard(H, C(Suit.Oros, 5)); // H drops the 5: the deck ends, deck 2 starts
    assert.strictEqual(game.deckRound, 2);
    assert.ok(!game.wouldBeDerba(A, C(Suit.Copas, 5)), "the drop of the 5 in deck 1 is forgotten");
  });

  // ---------- H-6 Points after the winning point ----------

  for (const [setting, finalScore, awarded] of [
    [false, 41, [ScoreReason.Derba]],
    [true, 42, [ScoreReason.Derba, ScoreReason.Missa]],
  ] as const) {
    it(`H6_DerbaAndMissaOnTheWinningPlay (setting=${setting})`, () => {
      const game = new StateBuilder({ pointsAfterWinningPointCount: setting })
        .dealer(A).turn(A).deal(1, 3)
        .scores(10, 40)
        .hand(A, C(Suit.Copas, 10))
        .table(C(Suit.Oros, 10))
        .stock(C(Suit.Bastos, 1), C(Suit.Bastos, 2), C(Suit.Bastos, 3), C(Suit.Bastos, 4),
          C(Suit.Bastos, 5), C(Suit.Bastos, 6), C(Suit.Bastos, 7), C(Suit.Bastos, 11))
        .lastPlay(H, C(Suit.Oros, 10), true)
        .lastCapturer(H).pilesWithRest(15)
        .build();

      const events = game.playCard(A, C(Suit.Copas, 10));

      assert.deepStrictEqual(eventsOfType(events, "scoreAwarded").map((e) => e.reason), [...awarded] as ScoreReasonT[]);
      const ends = eventsOfType(events, "matchEnded");
      assert.strictEqual(ends.length, 1);
      assert.strictEqual(ends[0].winner, A);
      assert.deepStrictEqual(ends[0].scores, [10, finalScore]);
    });
  }

  /**
   * H announces a ronda of 6; A (score aScore) announces a tringla of 3 and drops the 11, which
   * closes the window. A wins the contest: own 5 (tringla, uncapped) + bonus 1.
   */
  function tringlaAgainstRonda(rules: Partial<RulesConfig>, aScore: number): { events: readonly GameEvent[]; game: RondaGame } {
    const game = new StateBuilder(rules)
      .dealer(A).turn(A).deal(1, 1).announceWindow(1)
      .scores(0, aScore)
      .hand(H, C(Suit.Oros, 6), C(Suit.Copas, 6), C(Suit.Oros, 1))
      .hand(A, C(Suit.Oros, 3), C(Suit.Copas, 3), C(Suit.Espadas, 3), C(Suit.Oros, 11))
      .table(C(Suit.Oros, 2))
      .lastPlay(H, C(Suit.Oros, 2), true)
      .lastCapturer(H).pilesWithRest(16)
      .build();
    assert.ok(game.announce(H, 6));
    assert.ok(game.announce(A, 3));
    return { events: game.playCard(A, C(Suit.Oros, 11)), game };
  }

  for (const [setting, finalScore] of [[false, 43], [true, 44]] as const) {
    it(`H6_AnnouncementBonusAfterTheWinningPoints (setting=${setting})`, () => {
      const { events, game } = tringlaAgainstRonda({ pointsAfterWinningPointCount: setting }, 38);

      const resolved = eventsOfType(events, "announcementsResolved");
      assert.strictEqual(resolved.length, 1);
      assert.strictEqual(resolved[0].winner, A);
      assert.ok(game.isMatchOver);
      assert.strictEqual(game.winner, A);
      assert.strictEqual(game.getScore(A), finalScore);
    });
  }

  // ---------- H-7 Pending announcements when the match ends ----------

  it("H7_PendingAnnouncementsAreDiscardedWhenTheMatchEnds", () => {
    const game = new StateBuilder()
      .dealer(A).turn(H).deal(2, 2).announceWindow(0)
      .scores(40, 20)
      .hand(H, C(Suit.Copas, 6), C(Suit.Copas, 1), C(Suit.Copas, 2), C(Suit.Copas, 4))
      .hand(A, C(Suit.Oros, 5), C(Suit.Copas, 5), C(Suit.Oros, 7), C(Suit.Copas, 11))
      .table(C(Suit.Oros, 6))
      .lastPlay(A, C(Suit.Oros, 12), false)
      .lastCapturer(A).pilesWithRest(15)
      .build();
    assert.ok(game.announce(A, 5));

    const events = game.playCard(H, C(Suit.Copas, 6));

    Expect.awards(events, [H, ScoreReason.Missa, 1]);
    assert.deepStrictEqual(eventsOfType(events, "announcementsResolved"), []);
    const ends = eventsOfType(events, "matchEnded");
    assert.strictEqual(ends.length, 1);
    assert.deepStrictEqual(ends[0].scores, [41, 20]);
  });

  // ---------- H-8 Ronda cap and awards containing a tringla ----------

  it("H8_TheWholeTringlaAwardIsUncapped", () => {
    const { events, game } = tringlaAgainstRonda({ pointsAfterWinningPointCount: true }, 39);

    Expect.awards(events, [A, ScoreReason.Announcement, 5], [A, ScoreReason.AnnouncementBonus, 1]);
    assert.strictEqual(game.getScore(A), 45);
  });

  // ---------- H-9 Four of a kind as two announcements ----------

  for (const [setting, expectedH] of [[false, 6], [true, 7]] as const) {
    it(`H9_QuadAsTwoAnnouncements (setting=${setting})`, () => {
      const game = new StateBuilder({ quadCountsAsTringla: false, quadCountsAsTwoAnnouncements: setting })
        .dealer(A).turn(H).deal(1, 1).announceWindow(0)
        .hand(H, C(Suit.Oros, 3), C(Suit.Copas, 3), C(Suit.Espadas, 3), C(Suit.Oros, 1))
        .hand(A, C(Suit.Oros, 5), C(Suit.Copas, 5), C(Suit.Espadas, 5), C(Suit.Bastos, 5))
        .lastCapturer(H).pilesWithRest(16)
        .build();
      assert.ok(game.announce(H, 3));
      assert.ok(game.announce(A, 5));

      game.playCard(H, C(Suit.Oros, 1));
      const closing = game.playCard(A, C(Suit.Oros, 5));

      const resolved = eventsOfType(closing, "announcementsResolved");
      assert.strictEqual(resolved.length, 1);
      assert.strictEqual(resolved[0].winner, H);
      assert.strictEqual(game.getScore(H), expectedH);
    });
  }

  for (const setting of [false, true]) {
    it(`H9_HasNoEffectWhileQuadsAreTringlas (setting=${setting})`, () => {
      const game = new StateBuilder({ quadCountsAsTwoAnnouncements: setting })
        .dealer(A).turn(H).deal(1, 1).announceWindow(0)
        .hand(H, C(Suit.Oros, 3), C(Suit.Copas, 3), C(Suit.Espadas, 3), C(Suit.Oros, 1))
        .hand(A, C(Suit.Oros, 5), C(Suit.Copas, 5), C(Suit.Espadas, 5), C(Suit.Bastos, 5))
        .lastCapturer(H).pilesWithRest(16)
        .build();
      game.announce(H, 3);
      game.announce(A, 5);
      game.playCard(H, C(Suit.Oros, 1));
      game.playCard(A, C(Suit.Oros, 5));

      // Tringla of 3 vs tringla of 5: the lower tringla wins → H 5 + 1 = 6.
      assert.strictEqual(game.getScore(H), 6);
    });
  }

  it("quad without QuadCountsAsTringla is a ronda-class announcement worth 2 × rondaPoints", () => {
    const game = new StateBuilder({ quadCountsAsTringla: false })
      .dealer(A).turn(H).deal(1, 1).announceWindow(0)
      .hand(H, C(Suit.Oros, 1), C(Suit.Oros, 2), C(Suit.Oros, 4), C(Suit.Oros, 6))
      .hand(A, C(Suit.Oros, 5), C(Suit.Copas, 5), C(Suit.Espadas, 5), C(Suit.Bastos, 5))
      .lastCapturer(H).pilesWithRest(16)
      .build();
    assert.ok(game.announce(A, 5));
    game.playCard(H, C(Suit.Oros, 1));
    const closing = game.playCard(A, C(Suit.Oros, 5));

    const resolved = eventsOfType(closing, "announcementsResolved")[0];
    assert.deepStrictEqual(resolved.announcements.map((a) => [a.isTringla, a.value, a.count]), [[false, 2, 1]]);
    Expect.awards(closing, [A, ScoreReason.Announcement, 2]);
  });

  // ---------- H-10 First dealer ----------

  it("H10_DefaultFirstDealer_IsRandomFromTheSeed", () => {
    const dealers = new Set<number>();
    for (let seed = 1; seed <= 20; seed++) {
      const a = new RondaGame({}, seed);
      const b = new RondaGame({}, seed);
      a.startMatch();
      b.startMatch();
      assert.strictEqual(a.dealer, b.dealer, "same seed, same dealer");
      dealers.add(a.dealer);
    }
    assert.strictEqual(dealers.size, 2, "both seats deal first across seeds");
  });

  for (const seat of [0, 1] as const) {
    it(`H10_FixedFirstDealer (${seat})`, () => {
      for (let seed = 1; seed <= 10; seed++) {
        const game = new RondaGame({ firstDealerSeat: seat }, seed);
        game.startMatch();
        assert.strictEqual(game.dealer, seat);
      }
    });
  }

  it("H10_StartMatchArgumentStillOverridesTheSetting", () => {
    const game = new RondaGame({ firstDealerSeat: 0 }, 3);
    game.startMatch({ firstDealer: 1 });
    assert.strictEqual(game.dealer, 1);
  });

  it("H10_InvalidSeatIsRefused", () => {
    const game = new RondaGame({ firstDealerSeat: 2 as 0 }, 3);
    assert.throws(() => game.startMatch(), InvalidArgumentError);
  });

  // ---------- Unsupported values can never be switched on ----------

  it("UndefinedSettingValues_AreRefusedAtMatchStart", () => {
    const bad: Partial<Record<keyof RulesConfig, unknown>>[] = [
      { firstPlayer: "Seven" },
      { announcementTie: "PayTheOtherSide" },
      { bothReachTarget: 9 },
      { pendingAnnouncementsAtMatchEnd: "Score" },
      { tringlaAwardCap: "OnlyTringlaUncapped" },
    ];
    for (const override of bad) {
      assert.throws(() => new RondaGame(override as Partial<RulesConfig>, 1).startMatch(), InvalidArgumentError,
        JSON.stringify(override));
    }
  });

  it("UndefinedSettingValues_AreRefusedByTheTestFixtureToo", () => {
    const builder = new StateBuilder({ announcementTie: "PayTheOtherSide" as "NobodyScores" })
      .dealer(H).turn(H).deal(1, 5)
      .hand(H, C(Suit.Copas, 12)).lastCapturer(A).pilesWithRest(18);
    assert.throws(() => builder.build(), InvalidArgumentError);
  });

  // ---------- H-4 is applied consistently: engine, AI evaluation, capture preview ----------

  for (const [wrap, expectedAiRank, expectedPreview] of [[false, 5, [12]], [true, 12, [12, 1, 2]]] as const) {
    it(`H4_AiAndCapturePreview_FollowTheEngineRule (wrap=${wrap})`, () => {
      const game = new StateBuilder({ chainWrapsAfterTwelve: wrap })
        .dealer(H).turn(A).deal(1, 4)
        .hand(A, C(Suit.Copas, 12), C(Suit.Espadas, 5))
        .hand(H, C(Suit.Bastos, 3))
        .table(C(Suit.Oros, 12), C(Suit.Oros, 1), C(Suit.Oros, 2), C(Suit.Copas, 5), C(Suit.Copas, 6))
        .lastCapturer(H).pilesWithRest(16)
        .build();

      assert.deepStrictEqual(ranksOf(game.previewCaptures(C(Suit.Copas, 12))), [...expectedPreview]);
      for (let seed = 0; seed < 10; seed++) {
        assert.strictEqual(new SimpleAi(seed).chooseCard(game, A).rank, expectedAiRank);
      }
      // The engine captures exactly what the preview showed.
      const played = eventsOfType(game.playCard(A, C(Suit.Copas, 12)), "cardPlayed");
      assert.strictEqual(played.length, 1);
      assert.deepStrictEqual(ranksOf(played[0].captured), [...expectedPreview]);
    });
  }

  // ---------- Other configurable scoring (not H-x) ----------

  it("MissaOnFinalPlay off: clearing the table with the last card of the deck scores no Missa", () => {
    function lastCardClearsTable(missaOnFinalPlay: boolean): readonly GameEvent[] {
      return new StateBuilder({ missaOnFinalPlay })
        .dealer(H).turn(H).deal(1, 5)
        .hand(H, C(Suit.Copas, 12))
        .table(C(Suit.Oros, 12))
        .lastCapturer(A).pilesWithRest(18)
        .build()
        .playCard(H, C(Suit.Copas, 12));
    }
    // Pile H 18 + 2 = 20: no over-20 point; H (the dealer) took last: no dealer penalty.
    Expect.awards(lastCardClearsTable(true), [H, ScoreReason.Missa, 1]);
    Expect.awards(lastCardClearsTable(false));
  });

  it("dealerAlternates off: the same seat deals the next deck", () => {
    const game = new StateBuilder({ dealerAlternates: false })
      .dealer(H).turn(H).deal(1, 5)
      .hand(H, C(Suit.Oros, 5))
      .lastPlay(A, C(Suit.Copas, 7), false)
      .lastCapturer(A)
      .pilesWithRest(10)
      .build();
    game.playCard(H, C(Suit.Oros, 5));
    assert.strictEqual(game.deckRound, 2);
    assert.strictEqual(game.dealer, H);
  });

  it("point values come from the rules: derba, missa, dealer penalty and pile threshold", () => {
    const rules = { derbaPoints: 3, missaPoints: 2 };
    const game = new StateBuilder(rules)
      .dealer(A).turn(A).deal(1, 3)
      .hand(A, C(Suit.Copas, 10))
      .table(C(Suit.Oros, 10))
      .stock(C(Suit.Bastos, 1), C(Suit.Bastos, 2), C(Suit.Bastos, 3), C(Suit.Bastos, 4),
        C(Suit.Bastos, 5), C(Suit.Bastos, 6), C(Suit.Bastos, 7), C(Suit.Bastos, 11))
      .lastPlay(H, C(Suit.Oros, 10), true)
      .lastCapturer(H).pilesWithRest(15)
      .build();
    Expect.awards(game.playCard(A, C(Suit.Copas, 10)), [A, ScoreReason.Derba, 3], [A, ScoreReason.Missa, 2]);

    // Same tally as H-3 (piles H 24 / A 16 after the leftover) with penalty 2 and threshold 22.
    const tally = new StateBuilder({ dealerPenaltyPoints: 2, pileThreshold: 22 })
      .dealer(H).turn(H).deal(1, 5)
      .hand(H, C(Suit.Oros, 5))
      .lastPlay(A, C(Suit.Copas, 7), false)
      .lastCapturer(A)
      .pilesWithRest(24)
      .build()
      .playCard(H, C(Suit.Oros, 5));
    Expect.awards(tally, [A, ScoreReason.DealerPenalty, 2], [H, ScoreReason.CardsOverThreshold, 2]);
  });

  it("rondaCannotWin off: ronda points can win the match", () => {
    const game = new StateBuilder({ rondaCannotWin: false, targetScore: 41 })
      .dealer(A).turn(H).deal(1, 1).announceWindow(0)
      .scores(40, 0)
      .hand(H, C(Suit.Oros, 5), C(Suit.Copas, 5), C(Suit.Oros, 1), C(Suit.Oros, 2))
      .hand(A, C(Suit.Copas, 3), C(Suit.Copas, 6), C(Suit.Copas, 7), C(Suit.Copas, 11))
      .lastCapturer(A).pilesWithRest(16)
      .build();
    assert.ok(game.announce(H, 5));
    game.playCard(H, C(Suit.Oros, 1));
    const closing = game.playCard(A, C(Suit.Copas, 7));
    Expect.awards(closing, [H, ScoreReason.Announcement, 1]);
    assert.ok(game.isMatchOver);
    assert.strictEqual(game.winner, H);
  });

  it("cardsPerDeal and announceWindowPlays come from the rules", () => {
    const game = new RondaGame({ cardsPerDeal: 5, announceWindowPlays: 4 }, 1);
    game.startMatch({ firstDealer: 1, firstDeckOrder: createStandardDeck() });
    assert.strictEqual(game.getHand(0).length, 5);
    assert.strictEqual(game.getHand(1).length, 5);
    assert.strictEqual(game.stockCount, 30);
    for (let play = 0; play < 3; play++) game.playCard(game.currentPlayer, game.getHand(game.currentPlayer)[0]);
    assert.ok(game.isAnnounceWindowOpen, "three plays: still open");
    game.playCard(game.currentPlayer, game.getHand(game.currentPlayer)[0]);
    assert.ok(!game.isAnnounceWindowOpen, "closed after the fourth play");
  });
});
