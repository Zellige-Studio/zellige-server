/**
 * Allow-list key walker over everything the projection layer produces (M2-A §9.4 item 1, §14):
 * the exact key set per projected event type (recursively, including announcement objects),
 * `turn_options` and `match_snapshot`. Also checks the walker itself rejects extra keys.
 */
import assert from "assert";
import { RondaGame, Suit, createCard } from "../../src/game/index.js";
import type { SnapshotContext } from "../../src/protocol/dto.js";
import { projectEvent, projectEvents } from "../../src/projection/projectEvent.js";
import { buildSnapshot } from "../../src/projection/snapshot.js";
import { turnOptions } from "../../src/projection/turnOptions.js";
import { SEATS, makeContext, playObservedMatch } from "./support/harness.js";
import { EVENT_SHAPES, SNAPSHOT_SHAPE, TURN_OPTIONS_SHAPE, assertProjectedEventShape, assertShape } from "./support/shapes.js";

describe("projection/allow-listed keys", () => {
  it("exact key sets per projected event type", () => {
    assert.deepStrictEqual(Object.fromEntries(Object.entries(EVENT_SHAPES).map(([t, s]) => [t, Object.keys(s.object).sort()])), {
      deckStarted: ["dealer", "deckRound", "type"],
      dealStarted: ["dealNumber", "handCounts", "stockRemaining", "type", "yourHand"],
      turnStarted: ["seat", "type"],
      cardPlayed: ["captured", "card", "isCapture", "seat", "type"],
      announcementsResolved: ["announcements", "type", "winner"],
      scoreAwarded: ["newScore", "points", "reason", "requested", "seat", "type"],
      deckTallied: ["dealer", "lastCapturer", "leftover", "leftoverTo", "pileCounts", "type"],
      matchEnded: ["scores", "type", "winner"],
    });
  });

  it("every projected event, turn_options and match_snapshot in 40 matches matches its allow-list (both seats)", () => {
    let withResult = 0;
    let sealedSeen = 0;
    let announcementsSeen = 0;
    for (let seed = 1; seed <= 40; seed++) {
      playObservedMatch(seed, (step) => {
        for (const seat of SEATS) {
          projectEvents(seat, step.events).forEach((p, i) => {
            assertProjectedEventShape(p, `seed ${seed} seat ${seat} event ${i}`);
            if (p.type === "announcementsResolved") announcementsSeen += p.announcements.length;
          });
          assertShape(turnOptions(seat, step.game, step.eventSeq), TURN_OPTIONS_SHAPE, `seed ${seed} turnOptions`);
          const snap = buildSnapshot(seat, step.game, makeContext(seat, step));
          assertShape(snap, SNAPSHOT_SHAPE, `seed ${seed} snapshot`);
          if (snap.result !== undefined) withResult++;
          sealedSeen += snap.yourSealedAnnouncements.length;
        }
      });
    }
    // The optional and nested parts were actually exercised.
    assert.ok(withResult > 0);
    assert.ok(sealedSeen > 0);
    assert.ok(announcementsSeen > 0);
  });

  it("snapshot without a result has no `result` key; a seat without grace has no `graceRemainingMs` key", () => {
    const game = new RondaGame({}, 2);
    game.startMatch();
    const context: SnapshotContext = {
      eventSeq: 3,
      yourLastSeq: 0,
      phase: "InProgress",
      seats: [{ displayName: "a", connected: true }, { displayName: "b", connected: true, graceRemainingMs: undefined }],
      yourSealedAnnouncements: [],
      result: undefined,
    };
    const snap = buildSnapshot(0, game, context);
    assert.ok(!Object.prototype.hasOwnProperty.call(snap, "result"));
    for (const s of snap.seats) assert.deepStrictEqual(Object.keys(s).sort(), ["connected", "displayName"]);
    assertShape(snap, SNAPSHOT_SHAPE);
    assert.deepStrictEqual(Object.keys(snap).sort(), Object.keys(SNAPSHOT_SHAPE.object).filter((k) => k !== "result").sort());
    assert.deepStrictEqual(Object.keys(turnOptions(0, game, 3)).sort(), Object.keys(TURN_OPTIONS_SHAPE.object).sort());
  });

  it("the walker rejects an extra key, a missing key, an undefined key and a card object", () => {
    const played = projectEvent(0, {
      type: "cardPlayed", seat: 0, card: createCard(Suit.Oros, 1), captured: [], isCapture: false,
    });
    assert.throws(() => assertProjectedEventShape({ ...played, hand: [1] } as never));
    assert.throws(() => assertProjectedEventShape({ type: "turnStarted" } as never));
    assert.throws(() => assertProjectedEventShape({ type: "turnStarted", seat: 0, extra: undefined } as never));
    assert.throws(() => assertProjectedEventShape({ ...played, card: { suit: 0, rank: 1 } } as never));
    assert.throws(() => assertProjectedEventShape({
      type: "announcementsResolved", winner: 0, announcements: [{ seat: 0, rank: 5, isTringla: false, value: 1, count: 1, cards: [3] }],
    } as never));
    assert.throws(() => assertShape({ "41": [] }, { cardKeyed: { array: "cardId" } }));
  });
});
