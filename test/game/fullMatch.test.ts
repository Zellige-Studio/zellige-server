/**
 * Port of Unity RulesTests.cs › FullMatchTests (whole matches played by machines, checking
 * invariants on every step, seeds 1-40) and AiTests (the test-only SimpleAi port).
 */
import assert from "assert";
import {
  type Card,
  type DeckTalliedEvent,
  type GameEvent,
  type RulesConfig,
  type ScoreAwardedEvent,
  DEFAULT_RULES,
  DotNetRandom,
  RondaGame,
  ScoreReason,
  Suit,
  cardEquals,
} from "../../src/game/index.js";
import { C, assertCards, start, totalCards } from "./support/fixtures.js";
import { SimpleAi } from "./support/simpleAi.js";

function playMatch(seed: number, chooseCard: (game: RondaGame, seat: number) => Card, announce: boolean): void {
  const rules = DEFAULT_RULES;
  const game = new RondaGame(rules, seed);
  const allEvents: GameEvent[] = [...game.startMatch()];
  const trackedScores = [0, 0];
  let plays = 0;

  while (!game.isMatchOver) {
    const seat = game.currentPlayer;
    if (announce) {
      for (const rank of game.getAnnounceableRanks(seat)) assert.ok(game.announce(seat, rank));
    }
    const card = chooseCard(game, seat);
    assert.ok(game.canPlay(seat, card));
    allEvents.push(...game.playCard(seat, card));

    assert.strictEqual(totalCards(game), 40, "cards must be conserved");
    const tableRanks = new Set(game.table.map((c) => c.rank));
    assert.ok(tableRanks.size <= 10);
    assert.strictEqual(game.table.length, tableRanks.size, "at most one card of each rank on the table");
    assert.ok(++plays < 20000, "match must terminate");
  }

  // The score shown by the engine equals the sum of the awards it reported.
  for (const e of allEvents) {
    if (e.type !== "scoreAwarded") continue;
    trackedScores[e.seat] += e.points;
    assert.strictEqual(e.newScore, trackedScores[e.seat]);
  }
  assert.strictEqual(game.getScore(0), trackedScores[0]);
  assert.strictEqual(game.getScore(1), trackedScores[1]);

  const winner = game.winner;
  assert.ok(winner === 0 || winner === 1);
  assert.ok(game.getScore(winner) >= rules.targetScore);
  assert.ok(game.getScore(winner) > game.getScore(1 - winner));
  assert.strictEqual(allEvents[allEvents.length - 1].type, "matchEnded");

  checkTallies(allEvents, rules);
}

/** Every end-of-deck tally must follow the dealer rule and the over-20 rule. */
function checkTallies(events: GameEvent[], rules: RulesConfig): void {
  for (let i = 0; i < events.length; i++) {
    const tally = events[i];
    if (tally.type !== "deckTallied") continue;
    const t: DeckTalliedEvent = tally;

    assert.strictEqual(t.pileCounts[0] + t.pileCounts[1], 40);
    const awards: ScoreAwardedEvent[] = [];
    for (let j = i + 1; j < events.length; j++) {
      const e = events[j];
      if (e.type !== "scoreAwarded") break;
      awards.push(e);
    }

    const expectPenalty = t.lastCapturer !== t.dealer;
    const penalties = awards.filter((a) => a.reason === ScoreReason.DealerPenalty);
    assert.ok(penalties.length <= 1);
    assert.strictEqual(penalties.length === 1, expectPenalty);
    if (penalties.length === 1) {
      assert.strictEqual(penalties[0].seat, 1 - t.dealer);
      assert.strictEqual(penalties[0].points, rules.dealerPenaltyPoints);
    }

    for (const seat of [0, 1]) {
      const expected = Math.max(0, t.pileCounts[seat] - rules.pileThreshold);
      const actual = awards
        .filter((a) => a.reason === ScoreReason.CardsOverThreshold && a.seat === seat)
        .reduce((sum, a) => sum + a.points, 0);
      assert.strictEqual(actual, expected);
    }
  }
}

describe("game/FullMatch", () => {
  describe("RandomPlayers_AlwaysFinishAValidMatch", () => {
    for (let seed = 1; seed <= 40; seed++) {
      it(`seed ${seed}`, () => {
        const rng = new DotNetRandom(seed * 31);
        playMatch(seed, (game, seat) => {
          const legal = game.getLegalCards(seat);
          return legal[rng.next(legal.length)];
        }, seed % 2 === 0);
      });
    }
  });

  describe("AiPlayers_AlwaysFinishAValidMatch", () => {
    for (let seed = 1; seed <= 40; seed++) {
      it(`seed ${seed}`, () => {
        const ais = [new SimpleAi(seed), new SimpleAi(seed + 1000)];
        playMatch(seed, (game, seat) => ais[seat].chooseCard(game, seat), true);
      });
    }
  });
});

describe("game/SimpleAi (test-only port)", () => {
  it("Ai_PrefersACapture_OverADrop", () => {
    const game = start(
      [C(Suit.Oros, 10), C(Suit.Oros, 5), C(Suit.Oros, 1), C(Suit.Oros, 2)],
      [C(Suit.Copas, 5), C(Suit.Copas, 3), C(Suit.Copas, 6), C(Suit.Copas, 12)]);
    game.playCard(0, C(Suit.Oros, 5));

    for (let seed = 0; seed < 20; seed++) {
      assert.ok(cardEquals(new SimpleAi(seed).chooseCard(game, 1), C(Suit.Copas, 5)));
    }
  });

  it("Ai_ChoosesALegalCard_AndDoesNotChangeTheGame", () => {
    const game = new RondaGame({}, 5);
    game.startMatch();
    const seat = game.currentPlayer;
    const handBefore = game.getHand(seat);

    const choice = new SimpleAi(9).chooseCard(game, seat);

    assert.ok(game.canPlay(seat, choice));
    assertCards(game.getHand(seat), handBefore);
    assert.strictEqual(game.currentPlayer, seat);
    assert.strictEqual(game.table.length, 0);
  });

  it("Ai_AnnouncesItsPairs", () => {
    const game = start(
      [C(Suit.Oros, 5), C(Suit.Copas, 5), C(Suit.Oros, 2), C(Suit.Oros, 11)],
      [C(Suit.Copas, 3), C(Suit.Copas, 6), C(Suit.Copas, 7), C(Suit.Copas, 12)]);

    assert.deepStrictEqual(new SimpleAi(1).chooseAnnouncements(game, 0), [5]);
    assert.deepStrictEqual(new SimpleAi(1).chooseAnnouncements(game, 1), []);
  });
});
