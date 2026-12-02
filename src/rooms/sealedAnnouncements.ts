/**
 * Sealed-announcement helpers for the room (M2.4 decision B): the kind is derived here, the M1
 * engine is unchanged. Pure and Colyseus-free.
 */
import type { Card, Rank, RulesConfig, Seat } from "../game/index.js";
import type { SealedAnnouncement } from "../protocol/dto.js";

/** Mirrors `RondaGame.announce`: tringla for three of a kind, or four when a quad counts as one. */
export function sealedKindFor(
  hand: readonly Card[],
  rank: Rank,
  rules: Pick<RulesConfig, "quadCountsAsTringla">,
): "ronda" | "tringla" {
  let count = 0;
  for (const card of hand) if (card.rank === rank) count++;
  return count === 3 || (count === 4 && rules.quadCountsAsTringla) ? "tringla" : "ronda";
}

function requireSeat(seat: number): Seat {
  if (seat !== 0 && seat !== 1) throw new RangeError(`Seat must be 0 or 1, got ${seat}.`);
  return seat;
}

/** Private per-seat store of one's own sealed announcements. */
export class SealedBook {
  private readonly entries: [SealedAnnouncement[], SealedAnnouncement[]] = [[], []];

  record(seat: Seat, entry: SealedAnnouncement): void {
    this.entries[requireSeat(seat)].push({ rank: entry.rank, kind: entry.kind });
  }

  listFor(seat: Seat): SealedAnnouncement[] {
    return this.entries[requireSeat(seat)].map((e) => ({ rank: e.rank, kind: e.kind }));
  }

  clear(): void {
    this.entries[0].length = 0;
    this.entries[1].length = 0;
  }
}
