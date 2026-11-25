/** Port of Unity RulesTests.cs › AnnouncementTests. Inputs and expected values are the C# test's own. */
import assert from "assert";
import { type RondaGame, type Card, IllegalActionError, ScoreReason, Suit, eventsOfType } from "../../src/game/index.js";
import { C, start } from "./support/fixtures.js";

/** Both players drop one harmless card, which closes the announcement window. */
function closeWindow(game: RondaGame, seat0Drop: Card, seat1Drop: Card): void {
  game.playCard(0, seat0Drop);
  game.playCard(1, seat1Drop);
}

describe("game/Announcements", () => {
  it("E12 LoneRonda_ScoresOne_WhenWindowCloses", () => {
    const game = start(
      [C(Suit.Oros, 5), C(Suit.Copas, 5), C(Suit.Oros, 2), C(Suit.Oros, 11)],
      [C(Suit.Copas, 3), C(Suit.Copas, 6), C(Suit.Copas, 7), C(Suit.Copas, 12)]);

    assert.ok(game.announce(0, 5));
    assert.strictEqual(game.getScore(0), 0, "sealed until the window closes");
    closeWindow(game, C(Suit.Oros, 2), C(Suit.Copas, 12));

    assert.strictEqual(game.getScore(0), 1);
    assert.ok(!game.isAnnounceWindowOpen);
  });

  it("E9 TringlaBeatsRonda_AndCollectsOneForTheOpposingAnnouncement", () => {
    const game = start(
      [C(Suit.Oros, 5), C(Suit.Copas, 5), C(Suit.Oros, 2), C(Suit.Oros, 11)],
      [C(Suit.Oros, 3), C(Suit.Copas, 3), C(Suit.Espadas, 3), C(Suit.Copas, 12)]);

    assert.ok(game.announce(0, 5));
    assert.ok(game.announce(1, 3));
    closeWindow(game, C(Suit.Oros, 2), C(Suit.Copas, 12));

    assert.strictEqual(game.getScore(0), 0);
    assert.strictEqual(game.getScore(1), 6);
  });

  it("E10 HigherRondaWins", () => {
    const game = start(
      [C(Suit.Oros, 7), C(Suit.Copas, 7), C(Suit.Oros, 1), C(Suit.Oros, 2)],
      [C(Suit.Oros, 4), C(Suit.Copas, 4), C(Suit.Copas, 5), C(Suit.Copas, 6)]);

    game.announce(0, 7);
    game.announce(1, 4);
    closeWindow(game, C(Suit.Oros, 1), C(Suit.Copas, 5));

    assert.strictEqual(game.getScore(0), 2);
    assert.strictEqual(game.getScore(1), 0);
  });

  it("E11 LowerTringlaWins", () => {
    const game = start(
      [C(Suit.Oros, 3), C(Suit.Copas, 3), C(Suit.Espadas, 3), C(Suit.Oros, 1)],
      [C(Suit.Oros, 6), C(Suit.Copas, 6), C(Suit.Espadas, 6), C(Suit.Copas, 12)]);

    game.announce(0, 3);
    game.announce(1, 6);
    closeWindow(game, C(Suit.Oros, 1), C(Suit.Copas, 12));

    assert.strictEqual(game.getScore(0), 6);
    assert.strictEqual(game.getScore(1), 0);
  });

  it("E13 EqualRondas_ScoreNothing", () => {
    const game = start(
      [C(Suit.Oros, 5), C(Suit.Copas, 5), C(Suit.Oros, 1), C(Suit.Oros, 2)],
      [C(Suit.Espadas, 5), C(Suit.Bastos, 5), C(Suit.Copas, 3), C(Suit.Copas, 4)]);

    game.announce(0, 5);
    game.announce(1, 5);
    closeWindow(game, C(Suit.Oros, 1), C(Suit.Copas, 3));

    assert.strictEqual(game.getScore(0), 0);
    assert.strictEqual(game.getScore(1), 0);
  });

  it("E14 TwoRondas_ScoreTwoPlusBonus", () => {
    const game = start(
      [C(Suit.Oros, 3), C(Suit.Copas, 3), C(Suit.Oros, 10), C(Suit.Copas, 10)],
      [C(Suit.Oros, 5), C(Suit.Copas, 5), C(Suit.Copas, 1), C(Suit.Copas, 2)]);

    assert.ok(game.announce(0, 3));
    assert.ok(game.announce(0, 10));
    assert.ok(game.announce(1, 5));
    game.playCard(0, C(Suit.Oros, 3));
    game.playCard(1, C(Suit.Copas, 1));

    assert.strictEqual(game.getScore(0), 3);
  });

  it("Announce_IsRefused_WithoutAPair_Twice_OrAfterPlayingTheRank", () => {
    const game = start(
      [C(Suit.Oros, 5), C(Suit.Copas, 5), C(Suit.Oros, 2), C(Suit.Oros, 11)],
      [C(Suit.Oros, 4), C(Suit.Copas, 4), C(Suit.Copas, 7), C(Suit.Copas, 12)]);

    assert.ok(!game.announce(0, 2), "no pair of 2s");
    assert.ok(game.announce(0, 5));
    assert.ok(!game.announce(0, 5), "already announced");

    game.playCard(0, C(Suit.Oros, 2));
    game.playCard(1, C(Suit.Oros, 4)); // plays one of the pair without announcing
    assert.ok(!game.announce(1, 4), "window closed and the rank was played");
    assert.strictEqual(game.getScore(1), 0);
  });

  it("E16 RondaPoints_CannotReachTheTarget (scaled down: target 3)", () => {
    const game = start(
      [C(Suit.Oros, 3), C(Suit.Copas, 3), C(Suit.Oros, 10), C(Suit.Copas, 10)],
      [C(Suit.Oros, 5), C(Suit.Copas, 5), C(Suit.Copas, 1), C(Suit.Copas, 2)],
      { targetScore: 3 });

    game.announce(0, 3);
    game.announce(0, 10);
    game.announce(1, 5);
    game.playCard(0, C(Suit.Oros, 3));
    game.playCard(1, C(Suit.Copas, 1));

    assert.strictEqual(game.getScore(0), 2, "worth 3 but capped at target - 1");
    assert.ok(!game.isMatchOver);
  });

  it("E17 TringlaPoints_CanWinTheMatch (scaled down: target 5)", () => {
    const game = start(
      [C(Suit.Oros, 3), C(Suit.Copas, 3), C(Suit.Espadas, 3), C(Suit.Oros, 1)],
      [C(Suit.Copas, 5), C(Suit.Copas, 6), C(Suit.Copas, 7), C(Suit.Copas, 12)],
      { targetScore: 5 });

    game.announce(0, 3);
    game.playCard(0, C(Suit.Oros, 1));
    const events = game.playCard(1, C(Suit.Copas, 12));

    assert.ok(game.isMatchOver);
    assert.strictEqual(game.winner, 0);
    assert.strictEqual(events[events.length - 1].type, "matchEnded");
    assert.ok(!game.canPlay(0, C(Suit.Oros, 3)), "no plays after the match ends");
    assert.throws(() => game.playCard(0, C(Suit.Oros, 3)), IllegalActionError);
  });

  it("window closes after the second play of the deal; a play before it keeps it open", () => {
    const game = start(
      [C(Suit.Oros, 5), C(Suit.Copas, 5), C(Suit.Oros, 2), C(Suit.Oros, 11)],
      [C(Suit.Oros, 4), C(Suit.Copas, 4), C(Suit.Copas, 7), C(Suit.Copas, 12)]);

    game.playCard(0, C(Suit.Oros, 2));
    assert.ok(game.isAnnounceWindowOpen, "one play so far");
    assert.ok(game.announce(1, 4), "the second player can still announce before its first card");
    assert.ok(game.announce(0, 5), "the first player too, while the window is open");
    const closing = game.playCard(1, C(Suit.Copas, 7));
    assert.ok(!game.isAnnounceWindowOpen);

    const resolved = eventsOfType(closing, "announcementsResolved")[0];
    assert.strictEqual(resolved.winner, 0, "ronda of 5 beats ronda of 4");
    assert.deepStrictEqual(resolved.announcements.map((a) => [a.seat, a.rank, a.isTringla, a.value]), [[1, 4, false, 1], [0, 5, false, 1]]);
    // Own 1 + bonus 1 for the opposing announcement.
    assert.deepStrictEqual(eventsOfType(closing, "scoreAwarded").map((e) => [e.seat, e.reason, e.points]),
      [[0, ScoreReason.Announcement, 1], [0, ScoreReason.AnnouncementBonus, 1]]);
  });

  it("a rank already played this deal cannot be announced", () => {
    const game = start(
      [C(Suit.Oros, 5), C(Suit.Copas, 5), C(Suit.Espadas, 5), C(Suit.Oros, 11)],
      [C(Suit.Oros, 4), C(Suit.Copas, 6), C(Suit.Copas, 7), C(Suit.Copas, 12)]);

    game.playCard(0, C(Suit.Oros, 5)); // still holds two 5s, but has played one
    assert.deepStrictEqual(game.getAnnounceableRanks(0), []);
    assert.ok(!game.announce(0, 5));
  });

  it("only the current window's holder of the pair can announce; invalid seats are refused", () => {
    const game = start(
      [C(Suit.Oros, 5), C(Suit.Copas, 5), C(Suit.Oros, 2), C(Suit.Oros, 11)],
      [C(Suit.Copas, 3), C(Suit.Copas, 6), C(Suit.Copas, 7), C(Suit.Copas, 12)]);
    assert.deepStrictEqual(game.getAnnounceableRanks(0), [5]);
    assert.deepStrictEqual(game.getAnnounceableRanks(1), []);
    assert.ok(!game.announce(1, 5));
    assert.deepStrictEqual(game.getAnnounceableRanks(2), []);
    assert.ok(!game.announce(2, 5));
    assert.ok(!game.announce(0, 8));
  });
});
