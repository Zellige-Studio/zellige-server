/**
 * `turnOptions` (M2-A §8.5): legal card ids, announceable ranks and one capture preview per
 * legal card exactly; no aliasing; JSON round trip; seat validation.
 */
import assert from "assert";
import { type Seat, RondaGame, Suit, cardFromId, createCard } from "../../src/game/index.js";
import { turnOptions } from "../../src/projection/turnOptions.js";
import { start } from "../game/support/fixtures.js";
import { SEATS, ids, playObservedMatch } from "./support/harness.js";

describe("projection/turnOptions", () => {
  it("matches the engine for both seats at every step (seeds 1-40)", () => {
    let captures = 0;
    let drops = 0;
    let announceable = 0;
    for (let seed = 1; seed <= 40; seed++) {
      playObservedMatch(seed, (step) => {
        const game = step.game;
        for (const seat of SEATS) {
          const options = turnOptions(seat, game, step.eventSeq);
          assert.strictEqual(options.eventSeq, step.eventSeq);
          assert.deepStrictEqual(options.legalCardIds, ids(game.getLegalCards(seat)));
          assert.deepStrictEqual(options.announceableRanks, game.getAnnounceableRanks(seat));
          // One key per legal card, exactly.
          assert.deepStrictEqual(Object.keys(options.capturePreviews).sort(), options.legalCardIds.map(String).sort());
          for (const id of options.legalCardIds) {
            const expected = ids(game.previewCaptures(cardFromId(id)));
            assert.deepStrictEqual(options.capturePreviews[String(id)], expected);
            if (expected.length > 0) captures++;
            else drops++;
          }
          announceable += options.announceableRanks.length;
        }
      });
    }
    assert.ok(captures > 0 && drops > 0 && announceable > 0);
  });

  it("a drop previews as []; a capture previews the chain", () => {
    // Seat 0 (non-dealer, first to play) holds 1 and 5 of Copas; the table is empty, so all drops.
    const game = start(
      [createCard(Suit.Copas, 1), createCard(Suit.Copas, 5), createCard(Suit.Copas, 6), createCard(Suit.Copas, 7)],
      [createCard(Suit.Oros, 1), createCard(Suit.Oros, 2), createCard(Suit.Oros, 3), createCard(Suit.Oros, 4)],
    );
    const seat = game.currentPlayer;
    const first = turnOptions(seat, game, 3);
    for (const id of first.legalCardIds) assert.deepStrictEqual(first.capturePreviews[String(id)], []);
    // Drop the 1 of whichever suit the mover holds; the other seat can then capture its 1 → 2 → ... chain.
    const drop = game.getLegalCards(seat).find((c) => c.rank === 1);
    game.playCard(seat, drop);
    const other = game.currentPlayer;
    const after = turnOptions(other, game, 5);
    const one = game.getHand(other).find((c) => c.rank === 1);
    assert.deepStrictEqual(after.capturePreviews[String(ids([one])[0])], ids([drop]));
    assert.deepStrictEqual(turnOptions(seat, game, 5), { eventSeq: 5, legalCardIds: [], announceableRanks: [], capturePreviews: {} });
  });

  it("with mustCapture, only capturing cards are legal and previewed", () => {
    let checked = 0;
    for (let seed = 1; seed <= 20; seed++) {
      const game = new RondaGame({ mustCapture: true }, seed);
      game.startMatch();
      for (let plays = 0; plays < 200 && !game.isMatchOver; plays++) {
        const seat = game.currentPlayer;
        const options = turnOptions(seat, game, plays);
        assert.deepStrictEqual(options.legalCardIds, ids(game.getLegalCards(seat)));
        assert.deepStrictEqual(Object.keys(options.capturePreviews).sort(), options.legalCardIds.map(String).sort());
        const anyCapture = Object.values(options.capturePreviews).some((v) => v.length > 0);
        if (anyCapture) {
          for (const v of Object.values(options.capturePreviews)) assert.ok(v.length > 0);
          if (options.legalCardIds.length < game.getHand(seat).length) checked++;
        }
        game.playCard(seat, game.getLegalCards(seat)[0]);
      }
    }
    assert.ok(checked > 0, "a must-capture restriction occurred");
  });

  it("before the match starts every choice is empty", () => {
    const game = new RondaGame({}, 1);
    assert.deepStrictEqual(turnOptions(0, game, 0), { eventSeq: 0, legalCardIds: [], announceableRanks: [], capturePreviews: {} });
  });

  it("outputs are fresh, mutable and leave the game unchanged", () => {
    const game = new RondaGame({}, 8);
    game.startMatch();
    const seat = game.currentPlayer;
    const before = JSON.stringify([ids(game.getLegalCards(seat)), game.getAnnounceableRanks(seat), ids(game.table), ids(game.getHand(seat))]);
    const a = turnOptions(seat, game, 1);
    const b = turnOptions(seat, game, 1);
    assert.notStrictEqual(a.legalCardIds, b.legalCardIds);
    assert.notStrictEqual(a.announceableRanks, b.announceableRanks);
    assert.notStrictEqual(a.capturePreviews, b.capturePreviews);
    (a.legalCardIds as number[]).push(39);
    (a.announceableRanks as number[]).push(12);
    for (const v of Object.values(a.capturePreviews)) (v as number[]).push(39);
    (a.capturePreviews as Record<string, number[]>)["39"] = [1];
    assert.strictEqual(JSON.stringify([ids(game.getLegalCards(seat)), game.getAnnounceableRanks(seat), ids(game.table), ids(game.getHand(seat))]), before);
    assert.deepStrictEqual(turnOptions(seat, game, 1), b);
  });

  it("survives a JSON round trip unchanged", () => {
    playObservedMatch(12, (step) => {
      for (const seat of SEATS) {
        const options = turnOptions(seat, step.game, step.eventSeq);
        assert.deepStrictEqual(JSON.parse(JSON.stringify(options)), options);
      }
    });
  });

  for (const bad of [-1, 2, 0.5, NaN, "0", null, undefined]) {
    it(`rejects seat ${typeof bad === "string" ? JSON.stringify(bad) : String(bad)} with RangeError`, () => {
      const game = new RondaGame({}, 1);
      game.startMatch();
      assert.throws(() => turnOptions(bad as unknown as Seat, game, 0), RangeError);
    });
  }
});
