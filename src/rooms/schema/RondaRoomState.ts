/**
 * Public room Schema (Q-4; M2.3 Implementation Plan rev 4, §2.5; M2-A §7.4, §9.1).
 *
 * Everything here is visible to every client in the room. It holds the lobby roster only:
 * **no** guest id, token, card, hand, score or deadline (guarded by
 * `test/rooms/rondaRoomState.test.ts`). Game data travels in private per-seat messages.
 */
import { schema, t, type SchemaType } from "@colyseus/schema";

/** One **occupied** seat. Mirrors M2.1 `RosterSeat` (`{seat, displayName, connected, ready}`). */
export const SeatState = schema({
  seat: t.uint8().default(0),
  displayName: t.string().default(""),
  connected: t.boolean().default(false),
  ready: t.boolean().default(false),
}, "SeatState");
export type SeatState = SchemaType<typeof SeatState>;

export const RondaRoomState = schema({
  /** M2.1 `RoomPhase`; clients never observe `Starting` (C-1). */
  phase: t.string().default("Waiting"),
  /** M2.1 `Visibility`; always `"public"` in M2.3 (decision 10). */
  visibility: t.string().default("public"),
  seatCount: t.uint8().default(0),
  /** TR13 / R-D1.11: 0 at creation, +1 per roster change. */
  rosterVersion: t.uint32().default(0),
  rulesetVersion: t.uint16().default(0),
  /** Occupied seats only, kept ordered by `seat`. */
  seats: t.array(SeatState),
}, "RondaRoomState");
export type RondaRoomState = SchemaType<typeof RondaRoomState>;
