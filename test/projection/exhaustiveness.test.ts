/**
 * Exhaustiveness (M2-A §9.4 item 2).
 * - Type level (checked by `tsc --noEmit`, which includes test/): the engine and projected event
 *   type unions are identical, an exhaustive switch over GameEventType compiles with a `never`
 *   default, and a switch missing one case does NOT compile (`@ts-expect-error`).
 * - Run time: every GameEvent["type"] occurs in simulated matches and projects without throwing,
 *   keeping its type; an unknown type throws.
 */
import assert from "assert";
import { type GameEvent, type GameEventType, RondaGame } from "../../src/game/index.js";
import type { ProjectedEvent } from "../../src/protocol/dto.js";
import { projectEvent, projectEvents } from "../../src/projection/projectEvent.js";
import { SEATS, playObservedMatch } from "./support/harness.js";

// ---------- Type level ----------

type ProjectedType = ProjectedEvent["type"];
type IsNever<T> = [T] extends [never] ? true : false;

/** Every engine event type has a projected counterpart... */
const engineTypesCovered: IsNever<Exclude<GameEventType, ProjectedType>> = true;
/** ...and the projection invents no event type. */
const noInventedTypes: IsNever<Exclude<ProjectedType, GameEventType>> = true;

/** Compiles only while the case list covers GameEventType. */
function exhaustiveOverEngineTypes(t: GameEventType): string {
  switch (t) {
    case "deckStarted":
    case "dealStarted":
    case "turnStarted":
    case "cardPlayed":
    case "announcementsResolved":
    case "scoreAwarded":
    case "deckTallied":
    case "matchEnded":
      return t;
    default: {
      const unreachable: never = t;
      return unreachable;
    }
  }
}

/** Proves the `never` default really catches a missing case: tsc must report an error here. */
function missingCaseIsACompileError(t: GameEventType): string {
  switch (t) {
    case "deckStarted":
    case "dealStarted":
    case "turnStarted":
    case "cardPlayed":
    case "announcementsResolved":
    case "scoreAwarded":
    case "deckTallied":
      return t;
    default: {
      // @ts-expect-error "matchEnded" is not assignable to never
      const unreachable: never = t;
      return String(unreachable);
    }
  }
}

/** A Record over the union: a missing or extra key is a compile error. */
const ALL_EVENT_TYPES: Readonly<Record<GameEventType, true>> = {
  deckStarted: true,
  dealStarted: true,
  turnStarted: true,
  cardPlayed: true,
  announcementsResolved: true,
  scoreAwarded: true,
  deckTallied: true,
  matchEnded: true,
};

// ---------- Run time ----------

describe("projection/exhaustiveness", () => {
  it("type-level checks are present (compiled by tsc)", () => {
    assert.strictEqual(engineTypesCovered, true);
    assert.strictEqual(noInventedTypes, true);
    assert.strictEqual(exhaustiveOverEngineTypes("matchEnded"), "matchEnded");
    assert.strictEqual(missingCaseIsACompileError("deckStarted"), "deckStarted");
  });

  it("every GameEvent type occurs in simulated matches (seeds 1-40) and projects for both seats", () => {
    const seen = new Map<string, number>();
    for (let seed = 1; seed <= 40; seed++) {
      playObservedMatch(seed, (step) => {
        for (const e of step.events) {
          seen.set(e.type, (seen.get(e.type) ?? 0) + 1);
          for (const seat of SEATS) {
            const p = projectEvent(seat, e);
            assert.strictEqual(p.type, e.type);
          }
        }
      });
    }
    assert.deepStrictEqual([...seen.keys()].sort(), Object.keys(ALL_EVENT_TYPES).sort());
    for (const type of Object.keys(ALL_EVENT_TYPES)) assert.ok((seen.get(type) ?? 0) > 0, `${type} never occurred`);
  });

  it("an unknown event type throws, for both seats and inside a batch", () => {
    const bogus = Object.freeze({ type: "handRevealed", hands: [[{ suit: 0, rank: 1 }]] }) as unknown as GameEvent;
    for (const seat of SEATS) {
      assert.throws(() => projectEvent(seat, bogus), /No projection rule/);
      assert.throws(() => projectEvents(seat, [bogus]), /No projection rule/);
    }
    assert.throws(() => projectEvent(0, {} as unknown as GameEvent), /No projection rule/);
    assert.throws(() => projectEvent(0, null as unknown as GameEvent), TypeError);
  });

  it("the engine's player count is the projection's seat range", () => {
    assert.strictEqual(RondaGame.PLAYER_COUNT, SEATS.length);
  });
});
