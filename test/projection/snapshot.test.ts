/**
 * `buildSnapshot` (M2-A §8.5, §14 "Snapshot = replayed events").
 * - Applying a seat's projected events from the start to a test-only reducer gives the same view
 *   as its snapshot, for every field derivable from the event stream.
 * - Fields NOT derivable from events are compared with their real source instead (see below).
 * - No aliasing of engine or context data; JSON round trip; seat validation; before-start throws.
 */
import assert from "assert";
import { type Seat, RondaGame } from "../../src/game/index.js";
import type { MatchSnapshot, ProjectedEvent, SnapshotContext } from "../../src/protocol/dto.js";
import { projectEvents } from "../../src/projection/projectEvent.js";
import { buildSnapshot } from "../../src/projection/snapshot.js";
import { turnOptions } from "../../src/projection/turnOptions.js";
import { SEATS, ids, makeContext, playObservedMatch } from "./support/harness.js";

/** What a client can know from its own projected event stream alone. */
interface ReplayedView {
  dealer: number;
  currentPlayer: number;
  deckRound: number;
  dealNumber: number;
  scores: number[];
  pileCounts: number[];
  stockCount: number;
  table: number[];
  yourHand: number[];
  handCounts: number[];
  /** Only "closed" is certain: the window can close without an event when nobody announced. */
  windowKnownClosed: boolean;
}

function initialView(): ReplayedView {
  return {
    dealer: -1, currentPlayer: -1, deckRound: 0, dealNumber: 0, scores: [0, 0], pileCounts: [0, 0],
    stockCount: 0, table: [], yourHand: [], handCounts: [0, 0], windowKnownClosed: true,
  };
}

function removeId(list: number[], id: number): void {
  const i = list.indexOf(id);
  assert.ok(i >= 0, `card ${id} not found while replaying`);
  list.splice(i, 1);
}

/** Test-only reducer: one projected event → the next view. */
function reduce(view: ReplayedView, e: ProjectedEvent, seat: Seat): void {
  switch (e.type) {
    case "deckStarted":
      // A new pass through the deck: table and piles start empty (the engine's deck-round reset).
      view.deckRound = e.deckRound;
      view.dealer = e.dealer;
      view.table = [];
      view.pileCounts = [0, 0];
      break;
    case "dealStarted":
      view.dealNumber = e.dealNumber;
      view.yourHand = [...e.yourHand];
      view.handCounts = [...e.handCounts];
      view.stockCount = e.stockRemaining;
      view.windowKnownClosed = false;
      break;
    case "turnStarted":
      view.currentPlayer = e.seat;
      break;
    case "cardPlayed":
      if (e.seat === seat) removeId(view.yourHand, e.card);
      view.handCounts[e.seat]--;
      if (e.isCapture) {
        for (const id of e.captured) removeId(view.table, id);
        view.pileCounts[e.seat] += 1 + e.captured.length;
      } else {
        view.table.push(e.card);
      }
      break;
    case "announcementsResolved":
      view.windowKnownClosed = true;
      break;
    case "scoreAwarded":
      view.scores[e.seat] = e.newScore;
      break;
    case "deckTallied":
      view.table = [];
      view.pileCounts = [...e.pileCounts];
      view.dealer = e.dealer;
      break;
    case "matchEnded":
      view.scores = [...e.scores];
      view.windowKnownClosed = true;
      break;
    default: {
      const n: never = e;
      throw new Error(`unknown ${JSON.stringify(n)}`);
    }
  }
}

function derivable(s: MatchSnapshot): Omit<ReplayedView, "windowKnownClosed"> {
  return {
    dealer: s.dealer, currentPlayer: s.currentPlayer, deckRound: s.deckRound, dealNumber: s.dealNumber,
    scores: [...s.scores], pileCounts: [...s.pileCounts], stockCount: s.stockCount, table: [...s.table],
    yourHand: [...s.yourHand], handCounts: [...s.handCounts],
  };
}

function contextFixture(): SnapshotContext {
  return {
    eventSeq: 17,
    yourLastSeq: 4,
    phase: "Finished",
    seats: [
      { displayName: "Guest-A", connected: true },
      { displayName: "Guest-B", connected: false, graceRemainingMs: 12000 },
    ],
    yourSealedAnnouncements: [{ rank: 5, kind: "ronda" }, { rank: 11, kind: "tringla" }],
    result: { reason: "forfeit_left", winnerSeat: 0, scores: [12, 30], finalEventSeq: 17 },
  };
}

function engineView(game: RondaGame): string {
  return JSON.stringify({
    h: [ids(game.getHand(0)), ids(game.getHand(1))], t: ids(game.table), p: [game.getPileCount(0), game.getPileCount(1)],
    s: [game.getScore(0), game.getScore(1)], st: game.stockCount, c: game.currentPlayer, d: game.dealer,
    dr: game.deckRound, dn: game.dealNumber, w: game.isAnnounceWindowOpen,
    l: [ids(game.getLegalCards(0)), ids(game.getLegalCards(1))], a: [game.getAnnounceableRanks(0), game.getAnnounceableRanks(1)],
  });
}

describe("projection/buildSnapshot", () => {
  describe("snapshot = replayed events (seeds 1-40, both seats, after every command)", () => {
    for (let seed = 1; seed <= 40; seed++) {
      it(`seed ${seed}`, () => {
        const views = [initialView(), initialView()];
        let compared = 0;
        playObservedMatch(seed, (step) => {
          for (const seat of SEATS) {
            for (const p of projectEvents(seat, step.events)) reduce(views[seat], p, seat);
            const context = makeContext(seat, step);
            const snap = buildSnapshot(seat, step.game, context);
            const { windowKnownClosed, ...view } = views[seat];

            // 1. Derivable from the event stream: must match exactly.
            assert.deepStrictEqual(derivable(snap), view, `seed ${seed} seat ${seat} after event ${step.eventSeq}`);
            assert.strictEqual(snap.yourSeat, seat);
            // announceWindowOpen is only partly derivable: an announcementsResolved/matchEnded closes it for certain.
            if (windowKnownClosed) assert.strictEqual(snap.announceWindowOpen, false);

            // 2. Not derivable from events: compared with their real sources.
            const options = turnOptions(seat, step.game, context.eventSeq);
            assert.deepStrictEqual(snap.legalCardIds, options.legalCardIds);
            assert.deepStrictEqual(snap.announceableRanks, options.announceableRanks);
            assert.deepStrictEqual(snap.capturePreviews, options.capturePreviews);
            assert.strictEqual(snap.announceWindowOpen, step.game.isAnnounceWindowOpen);
            assert.strictEqual(snap.eventSeq, context.eventSeq);
            assert.strictEqual(snap.yourLastSeq, context.yourLastSeq);
            assert.strictEqual(snap.phase, context.phase);
            assert.deepStrictEqual(snap.seats, context.seats);
            assert.deepStrictEqual(snap.yourSealedAnnouncements, context.yourSealedAnnouncements);
            assert.deepStrictEqual(snap.result, context.result);
            compared++;
          }
        });
        assert.ok(compared > 20);
      });
    }
  });

  describe("fields from the game", () => {
    it("reads every engine field for the seat, including the other seat's hand size only", () => {
      const game = new RondaGame({}, 11);
      game.startMatch();
      game.playCard(game.currentPlayer, game.getLegalCards(game.currentPlayer)[0]);
      for (const seat of SEATS) {
        const snap = buildSnapshot(seat, game, contextFixture());
        assert.strictEqual(snap.yourSeat, seat);
        assert.strictEqual(snap.dealer, game.dealer);
        assert.strictEqual(snap.currentPlayer, game.currentPlayer);
        assert.strictEqual(snap.deckRound, game.deckRound);
        assert.strictEqual(snap.dealNumber, game.dealNumber);
        assert.strictEqual(snap.stockCount, game.stockCount);
        assert.deepStrictEqual(snap.scores, [game.getScore(0), game.getScore(1)]);
        assert.deepStrictEqual(snap.pileCounts, [game.getPileCount(0), game.getPileCount(1)]);
        assert.deepStrictEqual(snap.table, ids(game.table));
        assert.deepStrictEqual(snap.yourHand, ids(game.getHand(seat)));
        assert.deepStrictEqual(snap.handCounts, [game.getHand(0).length, game.getHand(1).length]);
        assert.strictEqual(snap.announceWindowOpen, game.isAnnounceWindowOpen);
        const other = new Set(ids(game.getHand(1 - seat)));
        for (const id of [...snap.yourHand, ...snap.legalCardIds]) assert.ok(!other.has(id));
      }
    });
  });

  describe("fields from the context", () => {
    it("copies eventSeq, yourLastSeq, phase, seats, sealed announcements and result field by field", () => {
      const game = new RondaGame({}, 4);
      game.startMatch();
      const context = contextFixture();
      const snap = buildSnapshot(1, game, context);
      assert.strictEqual(snap.eventSeq, 17);
      assert.strictEqual(snap.yourLastSeq, 4);
      assert.strictEqual(snap.phase, "Finished");
      assert.deepStrictEqual(snap.seats, [
        { displayName: "Guest-A", connected: true },
        { displayName: "Guest-B", connected: false, graceRemainingMs: 12000 },
      ]);
      assert.deepStrictEqual(snap.yourSealedAnnouncements, [{ rank: 5, kind: "ronda" }, { rank: 11, kind: "tringla" }]);
      assert.deepStrictEqual(snap.result, { reason: "forfeit_left", winnerSeat: 0, scores: [12, 30], finalEventSeq: 17 });
    });

    it("drops unknown context fields instead of passing them through", () => {
      const game = new RondaGame({}, 4);
      game.startMatch();
      const base = contextFixture();
      const context = {
        ...base,
        guestId: "secret",
        seats: base.seats.map((s) => ({ ...s, guestId: "secret", token: "eyJ..." })),
        yourSealedAnnouncements: [{ rank: 5 as const, kind: "ronda" as const, seat: 1 }],
        result: { ...base.result, opponentHand: [1, 2, 3] },
      } as unknown as SnapshotContext;
      const json = JSON.stringify(buildSnapshot(0, game, context));
      assert.ok(!json.includes("secret") && !json.includes("eyJ") && !json.includes("opponentHand") && !json.includes("guestId"));
      assert.deepStrictEqual(buildSnapshot(0, game, context).yourSealedAnnouncements, [{ rank: 5, kind: "ronda" }]);
    });

    it("omits the result key when the context has none", () => {
      const game = new RondaGame({}, 4);
      game.startMatch();
      const { result: _unused, ...withoutResult } = contextFixture();
      assert.ok(_unused !== undefined);
      const snap = buildSnapshot(0, game, withoutResult);
      assert.ok(!("result" in snap));
    });
  });

  describe("no aliasing", () => {
    it("no output array or object is an engine or context array or object", () => {
      const game = new RondaGame({}, 6);
      game.startMatch();
      const context = contextFixture();
      const snap = buildSnapshot(0, game, context);
      assert.notStrictEqual(snap.seats as unknown, context.seats as unknown);
      snap.seats.forEach((s, i) => assert.notStrictEqual(s, context.seats[i]));
      assert.notStrictEqual(snap.yourSealedAnnouncements as unknown, context.yourSealedAnnouncements as unknown);
      snap.yourSealedAnnouncements.forEach((a, i) => assert.notStrictEqual(a, context.yourSealedAnnouncements[i]));
      assert.notStrictEqual(snap.result, context.result);
      assert.notStrictEqual(snap.result.scores as unknown, context.result.scores as unknown);
      // Two snapshots never share arrays either (nothing cached inside the engine is handed out).
      const again = buildSnapshot(0, game, context);
      for (const key of Object.keys(snap) as (keyof MatchSnapshot)[]) {
        if (snap[key] !== null && typeof snap[key] === "object") assert.notStrictEqual(snap[key], again[key], key);
      }
    });

    it("mutating the snapshot changes neither the game nor the context", () => {
      const game = new RondaGame({}, 6);
      game.startMatch();
      const context = contextFixture();
      const contextBefore = JSON.stringify(context);
      const gameBefore = engineView(game);
      const snap = buildSnapshot(game.currentPlayer, game, context) as unknown as Record<string, unknown>;
      for (const value of Object.values(snap)) {
        if (Array.isArray(value)) {
          for (const item of value) if (item !== null && typeof item === "object") (item as Record<string, unknown>).displayName = "x";
          value.push(39);
          value.reverse();
        } else if (value !== null && typeof value === "object") {
          const record = value as Record<string, unknown>;
          for (const k of Object.keys(record)) {
            const inner = record[k];
            if (Array.isArray(inner)) inner.push(39);
          }
          record.extra = 1;
        }
      }
      assert.strictEqual(engineView(game), gameBefore);
      assert.strictEqual(JSON.stringify(context), contextBefore);
    });

    it("building snapshots for both seats at every step never changes the game (seed 9)", () => {
      playObservedMatch(9, (step) => {
        const before = engineView(step.game);
        for (const seat of SEATS) buildSnapshot(seat, step.game, makeContext(seat, step));
        assert.strictEqual(engineView(step.game), before);
      });
    });
  });

  it("survives a JSON round trip unchanged (seeds 1-5, every step, both seats)", () => {
    for (let seed = 1; seed <= 5; seed++) {
      playObservedMatch(seed, (step) => {
        for (const seat of SEATS) {
          const snap = buildSnapshot(seat, step.game, makeContext(seat, step));
          assert.deepStrictEqual(JSON.parse(JSON.stringify(snap)), snap);
        }
      });
    }
  });

  describe("validation", () => {
    it("throws before the match has started", () => {
      const game = new RondaGame({}, 1);
      assert.throws(() => buildSnapshot(0, game, contextFixture()), /before the match started/);
    });

    for (const bad of [-1, 2, 1.5, NaN, "1", null, undefined]) {
      it(`rejects seat ${typeof bad === "string" ? JSON.stringify(bad) : String(bad)} with RangeError`, () => {
        const game = new RondaGame({}, 1);
        game.startMatch();
        assert.throws(() => buildSnapshot(bad as unknown as Seat, game, contextFixture()), RangeError);
      });
    }

    it("rejects a missing game or context", () => {
      const game = new RondaGame({}, 1);
      game.startMatch();
      assert.throws(() => buildSnapshot(0, null as unknown as RondaGame, contextFixture()), TypeError);
      assert.throws(() => buildSnapshot(0, game, null as unknown as SnapshotContext), TypeError);
    });
  });
});
