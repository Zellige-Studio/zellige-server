/**
 * Allow-list key walker (M2-A §9.4 item 1): every key of every projected object must be on the
 * allow-list for its shape, recursively, and every required key must be present. Leaves are
 * type-checked too, so a card object (rather than a card id) can never slip through.
 */
import assert from "assert";
import type { ProjectedEvent } from "../../../src/protocol/dto.js";

export type Leaf = "number" | "string" | "boolean" | "cardId" | "seat" | "seatOrNone" | "rank";
export interface ArrayShape { readonly array: Shape }
export interface ObjectShape { readonly object: Readonly<Record<string, Shape>>; readonly optional?: readonly string[] }
/** A JSON object whose keys are card ids (as strings). */
export interface CardKeyedRecordShape { readonly cardKeyed: Shape }
export interface LiteralShape { readonly literal: string }
export type Shape = Leaf | ArrayShape | ObjectShape | CardKeyedRecordShape | LiteralShape;

const RANKS = new Set([1, 2, 3, 4, 5, 6, 7, 10, 11, 12]);

function isCardId(v: unknown): boolean {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 && v < 40;
}

function assertPlainObject(value: unknown, path: string): asserts value is Record<string, unknown> {
  assert.ok(value !== null && typeof value === "object" && !Array.isArray(value), `${path}: expected an object`);
  assert.strictEqual(Object.getPrototypeOf(value), Object.prototype, `${path}: expected a plain object`);
}

export function assertShape(value: unknown, shape: Shape, path = "$"): void {
  if (typeof shape === "string") {
    switch (shape) {
      case "number":
        assert.ok(typeof value === "number" && Number.isFinite(value), `${path}: expected a number, got ${JSON.stringify(value)}`);
        return;
      case "string":
        assert.strictEqual(typeof value, "string", `${path}: expected a string`);
        return;
      case "boolean":
        assert.strictEqual(typeof value, "boolean", `${path}: expected a boolean`);
        return;
      case "cardId":
        assert.ok(isCardId(value), `${path}: expected a card id, got ${JSON.stringify(value)}`);
        return;
      case "seat":
        assert.ok(value === 0 || value === 1, `${path}: expected a seat, got ${JSON.stringify(value)}`);
        return;
      case "seatOrNone":
        assert.ok(value === -1 || value === 0 || value === 1, `${path}: expected a seat or -1, got ${JSON.stringify(value)}`);
        return;
      case "rank":
        assert.ok(RANKS.has(value as number), `${path}: expected a rank, got ${JSON.stringify(value)}`);
        return;
      default: {
        const n: never = shape;
        throw new Error(`unknown leaf ${String(n)}`);
      }
    }
  }
  if ("literal" in shape) {
    assert.strictEqual(value, shape.literal, `${path}: expected ${shape.literal}`);
    return;
  }
  if ("array" in shape) {
    assert.ok(Array.isArray(value), `${path}: expected an array`);
    value.forEach((item, i) => assertShape(item, shape.array, `${path}[${i}]`));
    return;
  }
  if ("cardKeyed" in shape) {
    assertPlainObject(value, path);
    for (const key of Object.keys(value)) {
      assert.ok(/^(0|[1-9][0-9]*)$/.test(key) && isCardId(Number(key)), `${path}: key ${key} is not a card id`);
      assertShape(value[key], shape.cardKeyed, `${path}[${key}]`);
    }
    return;
  }
  assertPlainObject(value, path);
  const optional = new Set(shape.optional ?? []);
  const allowed = Object.keys(shape.object);
  for (const key of Object.keys(value)) {
    assert.ok(allowed.includes(key), `${path}: key "${key}" is not on the allow-list`);
    assert.notStrictEqual(value[key], undefined, `${path}.${key}: present but undefined`);
    assertShape(value[key], shape.object[key], `${path}.${key}`);
  }
  for (const key of allowed) {
    if (!optional.has(key)) assert.ok(Object.prototype.hasOwnProperty.call(value, key), `${path}: missing key "${key}"`);
  }
}

const CARD_IDS: Shape = { array: "cardId" };
const NUMBERS: Shape = { array: "number" };

/** The exact key set of each projected event type (§9.2). */
export const EVENT_SHAPES: { readonly [T in ProjectedEvent["type"]]: ObjectShape } = {
  deckStarted: { object: { type: { literal: "deckStarted" }, deckRound: "number", dealer: "seat" } },
  dealStarted: {
    object: { type: { literal: "dealStarted" }, dealNumber: "number", yourHand: CARD_IDS, handCounts: NUMBERS, stockRemaining: "number" },
  },
  turnStarted: { object: { type: { literal: "turnStarted" }, seat: "seat" } },
  cardPlayed: { object: { type: { literal: "cardPlayed" }, seat: "seat", card: "cardId", captured: CARD_IDS, isCapture: "boolean" } },
  announcementsResolved: {
    object: {
      type: { literal: "announcementsResolved" },
      announcements: { array: { object: { seat: "seat", rank: "rank", isTringla: "boolean", value: "number", count: "number" } } },
      winner: "seatOrNone",
    },
  },
  scoreAwarded: {
    object: {
      type: { literal: "scoreAwarded" }, seat: "seat", points: "number", requested: "number", reason: "string", newScore: "number",
    },
  },
  deckTallied: {
    object: {
      type: { literal: "deckTallied" }, leftover: CARD_IDS, leftoverTo: "seatOrNone", lastCapturer: "seatOrNone", pileCounts: NUMBERS, dealer: "seat",
    },
  },
  matchEnded: { object: { type: { literal: "matchEnded" }, winner: "seat", scores: NUMBERS } },
};

const CAPTURE_PREVIEWS: Shape = { cardKeyed: CARD_IDS };

/** The exact key set of `turn_options`. */
export const TURN_OPTIONS_SHAPE: ObjectShape = {
  object: { eventSeq: "number", legalCardIds: CARD_IDS, announceableRanks: { array: "rank" }, capturePreviews: CAPTURE_PREVIEWS },
};

/** The exact key set of `match_snapshot` (`result` optional; `graceRemainingMs` optional per seat). */
export const SNAPSHOT_SHAPE: ObjectShape = {
  object: {
    eventSeq: "number",
    yourLastSeq: "number",
    phase: "string",
    yourSeat: "seat",
    dealer: "seat",
    currentPlayer: "seat",
    deckRound: "number",
    dealNumber: "number",
    scores: NUMBERS,
    pileCounts: NUMBERS,
    stockCount: "number",
    table: CARD_IDS,
    yourHand: CARD_IDS,
    handCounts: NUMBERS,
    announceWindowOpen: "boolean",
    yourSealedAnnouncements: { array: { object: { rank: "rank", kind: "string" } } },
    seats: {
      array: { object: { displayName: "string", connected: "boolean", graceRemainingMs: "number" }, optional: ["graceRemainingMs"] },
    },
    legalCardIds: CARD_IDS,
    announceableRanks: { array: "rank" },
    capturePreviews: CAPTURE_PREVIEWS,
    result: { object: { reason: "string", winnerSeat: "number", scores: NUMBERS, finalEventSeq: "number" } },
  },
  optional: ["result"],
};

export function assertProjectedEventShape(e: ProjectedEvent, path = "$"): void {
  const shape = EVENT_SHAPES[e.type];
  assert.ok(shape !== undefined, `${path}: unknown projected type ${String(e.type)}`);
  assertShape(e, shape, path);
}
