/**
 * Reveal-order property test (M2-A §9.4 item 3). Seeds 1-40, SimpleAi players, both seats.
 * After the start and after every command, each seat's projected batch, `match_snapshot` and
 * `turn_options` are checked against engine truth: every card id in a card-bearing field is in
 * that seat's own current hand or already publicly revealed in this deck round (played, so on the
 * table or captured, or a tally leftover). The opponent's unplayed cards and the stock never appear.
 */
import assert from "assert";
import { type Seat, RondaGame } from "../../src/game/index.js";
import { projectEvents } from "../../src/projection/projectEvent.js";
import { buildSnapshot } from "../../src/projection/snapshot.js";
import { turnOptions } from "../../src/projection/turnOptions.js";
import {
  RevealTracker,
  SEATS,
  choiceCardIds,
  eventCardIds,
  ids,
  makeContext,
  playObservedMatch,
} from "./support/harness.js";

function assertOnlyVisible(seenIds: readonly number[], tracker: RevealTracker, seat: Seat, where: string): void {
  const allowed = tracker.allowedFor(seat);
  const opponent = tracker.hands[(1 - seat) as Seat];
  const stock = tracker.stock();
  for (const id of seenIds) {
    assert.ok(!opponent.has(id), `${where}: seat ${seat} saw the opponent's unplayed card ${id}`);
    assert.ok(!stock.has(id), `${where}: seat ${seat} saw stock card ${id}`);
    assert.ok(allowed.has(id), `${where}: seat ${seat} saw card ${id}, neither in its hand nor revealed`);
  }
}

describe("projection/reveal-order property (seeds 1-40, SimpleAi, both seats)", () => {
  for (let seed = 1; seed <= 40; seed++) {
    it(`seed ${seed}`, () => {
      const tracker = new RevealTracker();
      let checkedIds = 0;
      let steps = 0;
      playObservedMatch(seed, (step) => {
        steps++;
        const projected = SEATS.map((seat) => projectEvents(seat, step.events));

        // Events in stream order: the truth advances one event at a time, then each seat's copy is checked.
        step.events.forEach((raw, i) => {
          tracker.apply(raw);
          for (const seat of SEATS) {
            const seen = eventCardIds(projected[seat][i]);
            checkedIds += seen.length;
            assertOnlyVisible(seen, tracker, seat, `seed ${seed} step ${steps} event ${i} (${raw.type})`);
          }
        });

        // The oracle agrees with the engine's own read-only view.
        const game: RondaGame = step.game;
        for (const seat of SEATS) {
          assert.deepStrictEqual([...tracker.hands[seat]].sort((a, b) => a - b), ids(game.getHand(seat)).sort((a, b) => a - b));
        }
        for (const id of ids(game.table)) assert.ok(tracker.revealed.has(id));
        assert.strictEqual(tracker.stock().size, game.stockCount);

        // The per-seat messages sent after every command.
        for (const seat of SEATS) {
          const snap = buildSnapshot(seat, game, makeContext(seat, step));
          const where = `seed ${seed} step ${steps}`;
          assertOnlyVisible(snap.yourHand, tracker, seat, `${where} snapshot.yourHand`);
          assertOnlyVisible(snap.table, tracker, seat, `${where} snapshot.table`);
          assertOnlyVisible(choiceCardIds(snap), tracker, seat, `${where} snapshot choices`);
          const options = turnOptions(seat, game, step.eventSeq);
          assertOnlyVisible(choiceCardIds(options), tracker, seat, `${where} turnOptions`);
          checkedIds += snap.yourHand.length + snap.table.length + choiceCardIds(options).length;

          // Only the seat to move has choices; the waiting seat's choices are empty.
          if (seat !== game.currentPlayer || game.isMatchOver) {
            assert.deepStrictEqual(options.legalCardIds, []);
            assert.deepStrictEqual(options.capturePreviews, {});
          }
          // The opponent's hand is reduced to a count everywhere.
          assert.strictEqual(snap.handCounts[1 - seat], game.getHand(1 - seat).length);
        }
      });
      assert.ok(steps > 10 && checkedIds > 0);
    });
  }
});
