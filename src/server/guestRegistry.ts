/**
 * Process-wide guest registry (M2-A §3.5; M2.3 Implementation Plan rev 4, §2.2).
 *
 * One entry per guest: a guest holds at most one reservation at a time. Every method is
 * synchronous, so a check-and-set in `tryReserve` cannot interleave with another join.
 * `release` is compare-and-delete on `reservationId`: a stale release (an old reservation of a
 * guest who has since reserved again) never removes the newer entry.
 *
 * Entries hold no token and no display name. Entries handed to callers are frozen copies.
 * No logging.
 */
import { randomUUID as cryptoRandomUUID } from "node:crypto";
import type { GuestRegistryLike, GuestReservation } from "./composition.js";

function assertNonEmptyString(value: unknown, field: string): void {
  if (typeof value !== "string" || value.length === 0) {
    // The message names the field only; it never echoes the value.
    throw new TypeError(`GuestRegistry: ${field} must be a non-empty string`);
  }
}

function freezeEntry(entry: GuestReservation): GuestReservation {
  return Object.freeze({
    guestId: entry.guestId,
    reservationId: entry.reservationId,
    roomId: entry.roomId,
    sessionId: entry.sessionId,
    state: entry.state,
  });
}

export class GuestRegistry implements GuestRegistryLike {
  private readonly entries = new Map<string, GuestReservation>();
  private readonly newReservationId: () => string;

  constructor(randomUUID?: () => string) {
    this.newReservationId = randomUUID ?? (() => cryptoRandomUUID());
  }

  has(guestId: string): boolean {
    return this.entries.has(guestId);
  }

  tryReserve(guestId: string, roomId: string, sessionId: string): { readonly reservationId: string } | null {
    assertNonEmptyString(guestId, "guestId");
    assertNonEmptyString(roomId, "roomId");
    assertNonEmptyString(sessionId, "sessionId");
    if (this.entries.has(guestId)) return null;
    const reservationId = this.newReservationId();
    assertNonEmptyString(reservationId, "reservationId");
    this.entries.set(guestId, freezeEntry({ guestId, reservationId, roomId, sessionId, state: "seated" }));
    return Object.freeze({ reservationId });
  }

  markInMatch(guestId: string, reservationId: string): boolean {
    const current = this.entries.get(guestId);
    if (current === undefined || current.reservationId !== reservationId) return false;
    if (current.state !== "inMatch") {
      this.entries.set(guestId, freezeEntry({ ...current, state: "inMatch" }));
    }
    return true;
  }

  release(guestId: string, reservationId: string): boolean {
    const current = this.entries.get(guestId);
    if (current === undefined || current.reservationId !== reservationId) return false;
    this.entries.delete(guestId);
    return true;
  }

  releaseRoom(roomId: string): number {
    let removed = 0;
    for (const [guestId, entry] of this.entries) {
      if (entry.roomId === roomId) {
        this.entries.delete(guestId);
        removed++;
      }
    }
    return removed;
  }

  get size(): number {
    return this.entries.size;
  }

  snapshot(): readonly GuestReservation[] {
    return Object.freeze(Array.from(this.entries.values(), freezeEntry));
  }
}
