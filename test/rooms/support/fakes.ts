/**
 * Test doubles for the room suites: a manual scheduler (fake clock), and small in-test
 * implementations of the composition ports (`GuestRegistryLike`, `DrainStateLike`).
 * The real modules belong to the Platform agent (`src/server/**`) and are not imported here.
 */
import { randomUUID } from "node:crypto";
import type { DrainStateLike, GuestRegistryLike, GuestReservation } from "../../../src/server/composition.js";
import type { TimerHandle, TimerScheduler } from "../../../src/rooms/lobby.js";

interface Scheduled {
  readonly id: number;
  readonly due: number;
  readonly callback: () => void;
  active: boolean;
}

/** A manual one-shot scheduler: time moves only through {@link advance}. */
export class FakeScheduler implements TimerScheduler {
  now = 0;
  private nextId = 1;
  private queue: Scheduled[] = [];

  setTimeout(callback: () => void, ms: number): TimerHandle {
    const entry: Scheduled = { id: this.nextId++, due: this.now + ms, callback, active: true };
    this.queue.push(entry);
    return { clear: () => { entry.active = false; } };
  }

  /** Active timers, for assertions. */
  get pending(): number {
    return this.queue.filter((e) => e.active).length;
  }

  /** The due time of the earliest active timer, or `null`. */
  nextDue(): number | null {
    const active = this.queue.filter((e) => e.active).sort((a, b) => a.due - b.due || a.id - b.id);
    return active.length === 0 ? null : active[0].due;
  }

  /** Advances time by `ms`, firing every due callback in due order (callbacks may schedule more). */
  advance(ms: number): void {
    const target = this.now + ms;
    for (;;) {
      const due = this.queue
        .filter((e) => e.active && e.due <= target)
        .sort((a, b) => a.due - b.due || a.id - b.id)[0];
      if (due === undefined) break;
      this.now = due.due;
      due.active = false;
      due.callback();
    }
    this.now = target;
    this.queue = this.queue.filter((e) => e.active);
  }
}

/** A faithful in-memory `GuestRegistryLike` (compare-and-delete), for the room suites only. */
export class FakeGuestRegistry implements GuestRegistryLike {
  private readonly entries = new Map<string, GuestReservation>();
  readonly calls: string[] = [];

  has(guestId: string): boolean {
    return this.entries.has(guestId);
  }

  tryReserve(guestId: string, roomId: string, sessionId: string): { readonly reservationId: string } | null {
    this.calls.push("tryReserve");
    if (this.entries.has(guestId)) return null;
    const reservationId = randomUUID();
    this.entries.set(guestId, { guestId, reservationId, roomId, sessionId, state: "seated" });
    return { reservationId };
  }

  markInMatch(guestId: string, reservationId: string): boolean {
    const e = this.entries.get(guestId);
    if (e === undefined || e.reservationId !== reservationId || e.state === "inMatch") return false;
    this.entries.set(guestId, { ...e, state: "inMatch" });
    return true;
  }

  release(guestId: string, reservationId: string): boolean {
    this.calls.push("release");
    const e = this.entries.get(guestId);
    if (e === undefined || e.reservationId !== reservationId) return false;
    this.entries.delete(guestId);
    return true;
  }

  releaseRoom(roomId: string): number {
    this.calls.push(`releaseRoom:${roomId}`);
    let n = 0;
    for (const [guestId, e] of [...this.entries]) {
      if (e.roomId === roomId) {
        this.entries.delete(guestId);
        n++;
      }
    }
    return n;
  }

  get size(): number {
    return this.entries.size;
  }

  snapshot(): readonly GuestReservation[] {
    return [...this.entries.values()].map((e) => ({ ...e }));
  }

  reset(): void {
    this.entries.clear();
    this.calls.length = 0;
  }
}

export class FakeDrainState implements DrainStateLike {
  draining = false;
  isDraining(): boolean {
    return this.draining;
  }
  beginDrain(): void {
    this.draining = true;
  }
}
