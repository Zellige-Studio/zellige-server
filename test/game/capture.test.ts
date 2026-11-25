/**
 * Port of Unity RulesTests.cs › CaptureTests and the capture-level H-4 tests of
 * RulesSettingsTests.cs. Expected values are the C# test's own.
 */
import assert from "assert";
import { Suit, createCard, findCaptures } from "../../src/game/index.js";
import { C, ranksOf, tableOf } from "./support/fixtures.js";

function capturedRanks(table: ReturnType<typeof tableOf>, playedRank: number): number[] {
  return ranksOf(findCaptures(table, createCard(Suit.Copas, playedRank)));
}

describe("game/CaptureRules", () => {
  it("E1 MatchingRank_CapturesOnlyThatCard_WhenNextRankIsAbsent", () => {
    assert.deepStrictEqual(capturedRanks(tableOf(4, 7, 11), 7), [7]);
  });

  it("E2 Chain_ContinuesUpward_UntilFirstMissingRank", () => {
    assert.deepStrictEqual(capturedRanks(tableOf(3, 4, 5, 10), 3), [3, 4, 5]);
  });

  it("E3 Chain_JumpsFromSevenToTen", () => {
    assert.deepStrictEqual(capturedRanks(tableOf(2, 7, 10, 11), 7), [7, 10, 11]);
  });

  it("Chain_DoesNotWrapFromTwelveToOne", () => {
    assert.deepStrictEqual(capturedRanks(tableOf(1, 2, 12), 12), [12]);
  });

  it("E5 NoMatchingRank_CapturesNothing", () => {
    assert.deepStrictEqual(capturedRanks(tableOf(4, 7), 2), []);
  });

  it("captured cards come back in chain order, whatever the table order", () => {
    assert.deepStrictEqual(capturedRanks(tableOf(5, 4, 3), 3), [3, 4, 5]);
  });

  it("does not modify the table it is given", () => {
    const table = tableOf(3, 4);
    findCaptures(table, C(Suit.Copas, 3));
    assert.deepStrictEqual(ranksOf(table), [3, 4]);
  });

  describe("H-4 chain wraps after twelve", () => {
    it("H4_CaptureRules_WrapOnlyWhenAsked", () => {
      const table = tableOf(12, 1, 2, 5);
      const played = C(Suit.Copas, 12);

      assert.deepStrictEqual(ranksOf(findCaptures(table, played)), [12]);
      assert.deepStrictEqual(ranksOf(findCaptures(table, played, true)), [12, 1, 2],
        "12, then wraps to 1, 2; stops at the missing 3");
    });

    it("H4_Wrap_TakesEachRankOnceAndStops", () => {
      const table = tableOf(1, 2, 3, 4, 5, 6, 7, 10, 11, 12);
      const taken = findCaptures(table, C(Suit.Copas, 5), true);

      assert.deepStrictEqual(ranksOf(taken), [5, 6, 7, 10, 11, 12, 1, 2, 3, 4]);
    });
  });
});
