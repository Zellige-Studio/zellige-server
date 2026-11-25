/**
 * Per-event projection unit tests (M2-A §9.2, §9.4 item 1): Card → id for every event type,
 * dealStarted hides the other hand, handCounts, seat validation, no aliasing, JSON round trip.
 */
import assert from "assert";
import {
  type AnnouncementsResolvedEvent,
  type CardPlayedEvent,
  type DealStartedEvent,
  type DeckStartedEvent,
  type DeckTalliedEvent,
  type GameEvent,
  type MatchEndedEvent,
  type ScoreAwardedEvent,
  type Seat,
  type TurnStartedEvent,
  RondaGame,
  ScoreReason,
  Suit,
  createCard,
  eventsOfType,
} from "../../src/game/index.js";
import { projectEvent, projectEvents } from "../../src/projection/projectEvent.js";
import { ids } from "./support/harness.js";
import { assertProjectedEventShape } from "./support/shapes.js";

// Hand-checked ids (suit * 10 + rank index; rank order 1 2 3 4 5 6 7 10 11 12).
const OROS_1 = createCard(Suit.Oros, 1); // 0
const OROS_5 = createCard(Suit.Oros, 5); // 4
const COPAS_10 = createCard(Suit.Copas, 10); // 17
const COPAS_3 = createCard(Suit.Copas, 3); // 12
const ESPADAS_12 = createCard(Suit.Espadas, 12); // 29
const ESPADAS_4 = createCard(Suit.Espadas, 4); // 23
const BASTOS_7 = createCard(Suit.Bastos, 7); // 36
const BASTOS_11 = createCard(Suit.Bastos, 11); // 38

const deckStarted: DeckStartedEvent = Object.freeze({ type: "deckStarted", deckRound: 3, dealer: 1 });
const dealStarted: DealStartedEvent = Object.freeze({
  type: "dealStarted",
  dealNumber: 2,
  hands: Object.freeze([
    Object.freeze([OROS_1, COPAS_10, ESPADAS_12, BASTOS_7]),
    Object.freeze([OROS_5, COPAS_3, ESPADAS_4]),
  ] as const),
  stockRemaining: 25,
});
const turnStarted: TurnStartedEvent = Object.freeze({ type: "turnStarted", seat: 1 });
const cardPlayed: CardPlayedEvent = Object.freeze({
  type: "cardPlayed",
  seat: 0,
  card: COPAS_3,
  captured: Object.freeze([OROS_5, ESPADAS_4]),
  isCapture: true,
});
const dropPlayed: CardPlayedEvent = Object.freeze({ type: "cardPlayed", seat: 1, card: BASTOS_11, captured: Object.freeze([]), isCapture: false });
const announcementsResolved: AnnouncementsResolvedEvent = Object.freeze({
  type: "announcementsResolved",
  announcements: Object.freeze([
    Object.freeze({ seat: 0 as const, rank: 5 as const, isTringla: false, value: 1, count: 1 }),
    Object.freeze({ seat: 1 as const, rank: 11 as const, isTringla: true, value: 5, count: 1 }),
  ]),
  winner: 1,
});
const scoreAwarded: ScoreAwardedEvent = Object.freeze({
  type: "scoreAwarded", seat: 1, points: 3, requested: 5, reason: ScoreReason.Announcement, newScore: 40,
});
const deckTallied: DeckTalliedEvent = Object.freeze({
  type: "deckTallied",
  leftover: Object.freeze([BASTOS_7, OROS_1]),
  leftoverTo: 0,
  lastCapturer: 0,
  pileCounts: Object.freeze([22, 18] as const),
  dealer: 1,
});
const matchEnded: MatchEndedEvent = Object.freeze({ type: "matchEnded", winner: 0, scores: Object.freeze([41, 37] as const) });

const ALL: readonly GameEvent[] = [deckStarted, dealStarted, turnStarted, cardPlayed, dropPlayed, announcementsResolved, scoreAwarded, deckTallied, matchEnded];

describe("projection/projectEvent", () => {
  describe("Card → card id, per event type", () => {
    it("deckStarted is unchanged", () => {
      for (const seat of [0, 1] as const) {
        assert.deepStrictEqual(projectEvent(seat, deckStarted), { type: "deckStarted", deckRound: 3, dealer: 1 });
      }
    });

    it("dealStarted: own hand as ids, other hand as a count only", () => {
      assert.deepStrictEqual(projectEvent(0, dealStarted), {
        type: "dealStarted", dealNumber: 2, yourHand: [0, 17, 29, 36], handCounts: [4, 3], stockRemaining: 25,
      });
      assert.deepStrictEqual(projectEvent(1, dealStarted), {
        type: "dealStarted", dealNumber: 2, yourHand: [4, 12, 23], handCounts: [4, 3], stockRemaining: 25,
      });
    });

    it("turnStarted is unchanged", () => {
      assert.deepStrictEqual(projectEvent(0, turnStarted), { type: "turnStarted", seat: 1 });
    });

    it("cardPlayed: card and captured cards as ids (capture and drop)", () => {
      assert.deepStrictEqual(projectEvent(1, cardPlayed), { type: "cardPlayed", seat: 0, card: 12, captured: [4, 23], isCapture: true });
      assert.deepStrictEqual(projectEvent(0, dropPlayed), { type: "cardPlayed", seat: 1, card: 38, captured: [], isCapture: false });
    });

    it("announcementsResolved: announcements copied field by field", () => {
      assert.deepStrictEqual(projectEvent(0, announcementsResolved), {
        type: "announcementsResolved",
        announcements: [
          { seat: 0, rank: 5, isTringla: false, value: 1, count: 1 },
          { seat: 1, rank: 11, isTringla: true, value: 5, count: 1 },
        ],
        winner: 1,
      });
    });

    it("scoreAwarded is unchanged", () => {
      assert.deepStrictEqual(projectEvent(1, scoreAwarded), {
        type: "scoreAwarded", seat: 1, points: 3, requested: 5, reason: "Announcement", newScore: 40,
      });
    });

    it("deckTallied: leftover as ids", () => {
      assert.deepStrictEqual(projectEvent(0, deckTallied), {
        type: "deckTallied", leftover: [36, 0], leftoverTo: 0, lastCapturer: 0, pileCounts: [22, 18], dealer: 1,
      });
    });

    it("matchEnded is unchanged", () => {
      assert.deepStrictEqual(projectEvent(1, matchEnded), { type: "matchEnded", winner: 0, scores: [41, 37] });
    });

    it("every projected event passes the allow-list walker", () => {
      for (const seat of [0, 1] as const) {
        for (const e of ALL) assertProjectedEventShape(projectEvent(seat, e));
      }
    });
  });

  describe("dealStarted never leaks the other hand", () => {
    it("projectEvent(1, dealStarted) has none of seat 0's ids, and vice versa (fixture)", () => {
      const hand0 = new Set(ids(dealStarted.hands[0]));
      const hand1 = new Set(ids(dealStarted.hands[1]));
      const p1 = projectEvent(1, dealStarted);
      const p0 = projectEvent(0, dealStarted);
      assert.ok(p1.type === "dealStarted" && p0.type === "dealStarted");
      for (const id of p1.yourHand) assert.ok(!hand0.has(id), `seat 1 saw seat 0's card ${id}`);
      for (const id of p0.yourHand) assert.ok(!hand1.has(id), `seat 0 saw seat 1's card ${id}`);
      // Nothing beyond the allow-listed keys exists that could carry the other hand.
      assert.deepStrictEqual(Object.keys(p1).sort(), ["dealNumber", "handCounts", "stockRemaining", "type", "yourHand"]);
    });

    it("on real deals (seeds 1-10): own hand exact, other hand absent, handCounts = hand lengths", () => {
      for (let seed = 1; seed <= 10; seed++) {
        const game = new RondaGame({}, seed);
        const deal = eventsOfType(game.startMatch(), "dealStarted")[0];
        for (const seat of [0, 1] as const) {
          const other = (1 - seat) as Seat;
          const p = projectEvent(seat, deal);
          assert.ok(p.type === "dealStarted");
          assert.deepStrictEqual(p.yourHand, ids(deal.hands[seat]));
          assert.deepStrictEqual(p.yourHand, ids(game.getHand(seat)));
          const otherIds = new Set(ids(deal.hands[other]));
          for (const id of p.yourHand) assert.ok(!otherIds.has(id));
          assert.deepStrictEqual(p.handCounts, [deal.hands[0].length, deal.hands[1].length]);
          assert.deepStrictEqual(p.handCounts, [4, 4]);
          // The serialised message contains no card object at all.
          assert.ok(!/suit|rank|hands/.test(JSON.stringify(p)));
        }
      }
    });

    it("handCounts reflects unequal hands", () => {
      const p = projectEvent(0, dealStarted);
      assert.ok(p.type === "dealStarted");
      assert.deepStrictEqual(p.handCounts, [4, 3]);
    });
  });

  describe("seat validation", () => {
    for (const bad of [-1, 2, 0.5, NaN, Infinity, "0", null, undefined]) {
      it(`projectEvent rejects seat ${typeof bad === "string" ? JSON.stringify(bad) : String(bad)} with RangeError`, () => {
        assert.throws(() => projectEvent(bad as unknown as Seat, deckStarted), RangeError);
        assert.throws(() => projectEvent(bad as unknown as Seat, dealStarted), RangeError);
      });
    }
    it("projectEvents rejects an invalid seat even for an empty batch", () => {
      assert.throws(() => projectEvents(2 as unknown as Seat, []), RangeError);
    });
  });

  describe("projectEvents", () => {
    it("projects a batch in order into a new array", () => {
      const batch = Object.freeze([deckStarted, dealStarted, turnStarted]);
      const out = projectEvents(1, batch);
      assert.notStrictEqual(out as unknown, batch as unknown);
      assert.deepStrictEqual(out, batch.map((e) => projectEvent(1, e)));
      assert.deepStrictEqual(projectEvents(0, []), []);
    });
  });

  describe("no aliasing", () => {
    it("output arrays and objects are never the engine's", () => {
      const deal = projectEvent(0, dealStarted);
      assert.ok(deal.type === "dealStarted");
      assert.notStrictEqual(deal.yourHand as unknown, dealStarted.hands[0] as unknown);
      const played = projectEvent(0, cardPlayed);
      assert.ok(played.type === "cardPlayed");
      assert.notStrictEqual(played.captured as unknown, cardPlayed.captured as unknown);
      const resolved = projectEvent(0, announcementsResolved);
      assert.ok(resolved.type === "announcementsResolved");
      assert.notStrictEqual(resolved.announcements as unknown, announcementsResolved.announcements as unknown);
      resolved.announcements.forEach((a, i) => assert.notStrictEqual(a as unknown, announcementsResolved.announcements[i] as unknown));
      const tally = projectEvent(0, deckTallied);
      assert.ok(tally.type === "deckTallied");
      assert.notStrictEqual(tally.leftover as unknown, deckTallied.leftover as unknown);
      assert.notStrictEqual(tally.pileCounts as unknown, deckTallied.pileCounts as unknown);
      const end = projectEvent(0, matchEnded);
      assert.ok(end.type === "matchEnded");
      assert.notStrictEqual(end.scores as unknown, matchEnded.scores as unknown);
      for (const e of ALL) assert.notStrictEqual(projectEvent(0, e) as unknown, e as unknown);
    });

    it("mutating every output succeeds (not frozen engine data) and leaves the engine events unchanged", () => {
      const before = JSON.stringify(ALL);
      for (const seat of [0, 1] as const) {
        for (const e of ALL) {
          const p = projectEvent(seat, e) as unknown as Record<string, unknown>;
          for (const value of Object.values(p)) {
            if (Array.isArray(value)) {
              for (const item of value) {
                if (item !== null && typeof item === "object") (item as Record<string, unknown>).seat = 99;
              }
              value.push(99);
              value.reverse();
            }
          }
          p.type = "mutated";
        }
      }
      assert.strictEqual(JSON.stringify(ALL), before);
    });

    it("projecting a real game's events does not change the game", () => {
      const game = new RondaGame({}, 3);
      const events = game.startMatch();
      const before = JSON.stringify({ h0: ids(game.getHand(0)), h1: ids(game.getHand(1)), t: ids(game.table), s: game.stockCount });
      for (const seat of [0, 1] as const) {
        for (const p of projectEvents(seat, events)) {
          if (p.type === "dealStarted") (p.yourHand as number[]).length = 0;
        }
      }
      assert.strictEqual(JSON.stringify({ h0: ids(game.getHand(0)), h1: ids(game.getHand(1)), t: ids(game.table), s: game.stockCount }), before);
    });
  });

  it("every output survives a JSON round trip unchanged", () => {
    for (const seat of [0, 1] as const) {
      for (const e of ALL) {
        const p = projectEvent(seat, e);
        assert.deepStrictEqual(JSON.parse(JSON.stringify(p)), p);
      }
    }
  });
});
