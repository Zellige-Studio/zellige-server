/**
 * Schema guard (Q-4; M2.3 Implementation Plan rev 4, §2.5; M2-A §7.4, §9.1, §14 "Schema guard").
 *
 * The public Schema holds exactly the approved fields with the approved types, and nothing a
 * client must not see: no guest id, token, card, hand, score or deadline.
 */
import assert from "assert";
import { RondaRoomState, SeatState } from "../../src/rooms/schema/RondaRoomState.js";
import { installConsoleGuard } from "../identity/support/fixtures.js";

interface FieldInfo {
  readonly name: string;
  readonly type: unknown;
}

/** The declared Schema fields of a builder class, in declaration order. */
function fieldsOf(klass: object): FieldInfo[] {
  const metadata = (klass as Record<symbol, Record<string, FieldInfo> | undefined>)[Symbol.metadata];
  assert.ok(metadata, "the class carries Schema metadata");
  return Object.keys(metadata)
    .filter((k) => /^\d+$/.test(k))
    .sort((a, b) => Number(a) - Number(b))
    .map((k) => ({ name: metadata[k].name, type: metadata[k].type }));
}

const FORBIDDEN = /guest|token|jwt|secret|session|reservation|card|hand|score|deadline|deck|stock|pile|table|seed|rng|ip/i;

describe("rooms/schema: RondaRoomState public Schema guard (Q-4)", () => {
  installConsoleGuard();

  it("RondaRoomState has exactly {phase, visibility, seatCount, rosterVersion, rulesetVersion, seats} with the approved types", () => {
    const fields = fieldsOf(RondaRoomState);
    assert.deepStrictEqual(
      fields.map((f) => f.name),
      ["phase", "visibility", "seatCount", "rosterVersion", "rulesetVersion", "seats"],
    );
    const byName = new Map(fields.map((f) => [f.name, f.type]));
    assert.strictEqual(byName.get("phase"), "string");
    assert.strictEqual(byName.get("visibility"), "string");
    assert.strictEqual(byName.get("seatCount"), "uint8");
    assert.strictEqual(byName.get("rosterVersion"), "uint32");
    assert.strictEqual(byName.get("rulesetVersion"), "uint16");
    assert.deepStrictEqual(Object.keys(byName.get("seats") as object), ["array"]);
    assert.strictEqual((byName.get("seats") as { array: unknown }).array, SeatState, "seats is an array of SeatState");
  });

  it("SeatState has exactly {seat, displayName, connected, ready} with the approved types (M2.1 RosterSeat)", () => {
    const fields = fieldsOf(SeatState);
    assert.deepStrictEqual(
      fields.map((f) => [f.name, f.type]),
      [["seat", "uint8"], ["displayName", "string"], ["connected", "boolean"], ["ready", "boolean"]],
    );
  });

  it("no forbidden field name anywhere in the Schema (guestId, token, cards, hand, score, deadline, …)", () => {
    for (const klass of [RondaRoomState, SeatState]) {
      for (const f of fieldsOf(klass)) assert.ok(!FORBIDDEN.test(f.name), `forbidden public field: ${f.name}`);
    }
  });

  it("a fresh instance serialises to the declared fields only, with an empty seats array", () => {
    const state = new RondaRoomState();
    assert.deepStrictEqual(state.toJSON(), {
      phase: "Waiting",
      visibility: "public",
      seatCount: 0,
      rosterVersion: 0,
      rulesetVersion: 0,
      seats: [],
    });
    const seat = new SeatState();
    seat.seat = 1;
    seat.displayName = "Yassine";
    state.seats.push(seat);
    assert.deepStrictEqual(state.toJSON().seats, [{ seat: 1, displayName: "Yassine", connected: false, ready: false }]);
  });
});
