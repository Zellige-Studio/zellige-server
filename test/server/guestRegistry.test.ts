/**
 * Process-wide guest registry (M2-A §3.5; M2.3 Implementation Plan rev 4, §2.2; L-11 registry
 * compare-and-delete case).
 */
import assert from "assert";
import { installConsoleGuard } from "../identity/support/fixtures.js";
import { GuestRegistry } from "../../src/server/guestRegistry.js";
import type { GuestRegistryLike } from "../../src/server/composition.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Deterministic reservation ids: r1, r2, ... */
function sequentialIds(): () => string {
  let n = 0;
  return () => `r${++n}`;
}

describe("server/guestRegistry (M2-A §3.5)", () => {
  installConsoleGuard();

  describe("tryReserve / has / size", () => {
    it("starts empty", () => {
      const reg: GuestRegistryLike = new GuestRegistry();
      assert.strictEqual(reg.size, 0);
      assert.strictEqual(reg.has("g1"), false);
      assert.deepStrictEqual(reg.snapshot(), []);
    });

    it("reserves a guest with a fresh UUID reservation id and state seated", () => {
      const reg = new GuestRegistry();
      const res = reg.tryReserve("g1", "room1", "s1");
      assert.ok(res !== null);
      assert.match(res.reservationId, UUID_RE);
      assert.strictEqual(reg.has("g1"), true);
      assert.strictEqual(reg.size, 1);
      assert.deepStrictEqual(reg.snapshot(), [
        { guestId: "g1", reservationId: res.reservationId, roomId: "room1", sessionId: "s1", state: "seated" },
      ]);
    });

    it("gives distinct reservation ids per reservation", () => {
      const reg = new GuestRegistry();
      const a = reg.tryReserve("g1", "room1", "s1");
      const b = reg.tryReserve("g2", "room1", "s2");
      assert.notStrictEqual(a.reservationId, b.reservationId);
    });

    it("refuses a second reservation for the same guest (returns null, entry unchanged)", () => {
      const reg = new GuestRegistry(sequentialIds());
      const first = reg.tryReserve("g1", "room1", "s1");
      assert.strictEqual(reg.tryReserve("g1", "room2", "s9"), null);
      assert.strictEqual(reg.tryReserve("g1", "room1", "s1"), null);
      assert.strictEqual(reg.size, 1);
      assert.deepStrictEqual(reg.snapshot(), [
        { guestId: "g1", reservationId: first.reservationId, roomId: "room1", sessionId: "s1", state: "seated" },
      ]);
    });

    it("uses an injected randomUUID", () => {
      const reg = new GuestRegistry(sequentialIds());
      assert.strictEqual(reg.tryReserve("g1", "room1", "s1").reservationId, "r1");
      assert.strictEqual(reg.tryReserve("g2", "room1", "s2").reservationId, "r2");
    });

    it("the returned reservation is frozen", () => {
      const reg = new GuestRegistry();
      const res = reg.tryReserve("g1", "room1", "s1");
      assert.ok(Object.isFrozen(res));
    });
  });

  describe("input validation", () => {
    const bad: unknown[] = ["", undefined, null, 42, {}, ["x"]];
    for (const field of ["guestId", "roomId", "sessionId"] as const) {
      for (const value of bad) {
        it(`throws TypeError for ${field} = ${JSON.stringify(value) ?? "undefined"}`, () => {
          const reg = new GuestRegistry();
          const args: unknown[] = ["g1", "room1", "s1"];
          args[["guestId", "roomId", "sessionId"].indexOf(field)] = value;
          assert.throws(
            () => (reg.tryReserve as (...a: unknown[]) => unknown)(...args),
            (e: unknown) => e instanceof TypeError,
          );
          assert.strictEqual(reg.size, 0);
        });
      }
    }

    it("the TypeError message never echoes the values", () => {
      const reg = new GuestRegistry();
      const sentinelGuest = "guest-sentinel-7731";
      const sentinelRoom = "room-sentinel-5512";
      for (const args of [
        [sentinelGuest, sentinelRoom, ""],
        [sentinelGuest, "", "session-sentinel-8841"],
        ["", sentinelRoom, "session-sentinel-8841"],
      ]) {
        try {
          reg.tryReserve(args[0], args[1], args[2]);
          assert.fail("expected a TypeError");
        } catch (e) {
          assert.ok(e instanceof TypeError);
          for (const s of [sentinelGuest, sentinelRoom, "session-sentinel-8841"]) {
            assert.ok(!e.message.includes(s), "message must not echo input values");
          }
        }
      }
    });

    it("refuses an empty generated reservation id", () => {
      const reg = new GuestRegistry(() => "");
      assert.throws(() => reg.tryReserve("g1", "room1", "s1"), TypeError);
      assert.strictEqual(reg.size, 0);
    });
  });

  describe("markInMatch", () => {
    it("marks the entry inMatch only with the matching reservation id", () => {
      const reg = new GuestRegistry(sequentialIds());
      const { reservationId } = reg.tryReserve("g1", "room1", "s1");
      assert.strictEqual(reg.markInMatch("g1", "wrong"), false);
      assert.strictEqual(reg.snapshot()[0].state, "seated");
      assert.strictEqual(reg.markInMatch("g1", reservationId), true);
      assert.strictEqual(reg.snapshot()[0].state, "inMatch");
      assert.strictEqual(reg.markInMatch("g1", reservationId), true, "repeat is harmless");
      assert.strictEqual(reg.snapshot()[0].state, "inMatch");
    });

    it("returns false for an unknown guest and creates nothing", () => {
      const reg = new GuestRegistry();
      assert.strictEqual(reg.markInMatch("nobody", "r1"), false);
      assert.strictEqual(reg.size, 0);
    });

    it("keeps the other fields unchanged", () => {
      const reg = new GuestRegistry(sequentialIds());
      reg.tryReserve("g1", "room1", "s1");
      reg.markInMatch("g1", "r1");
      assert.deepStrictEqual(reg.snapshot(), [
        { guestId: "g1", reservationId: "r1", roomId: "room1", sessionId: "s1", state: "inMatch" },
      ]);
    });
  });

  describe("release (compare-and-delete)", () => {
    it("removes the entry with the matching reservation id", () => {
      const reg = new GuestRegistry();
      const { reservationId } = reg.tryReserve("g1", "room1", "s1");
      assert.strictEqual(reg.release("g1", reservationId), true);
      assert.strictEqual(reg.has("g1"), false);
      assert.strictEqual(reg.size, 0);
    });

    it("is idempotent: a second release returns false", () => {
      const reg = new GuestRegistry();
      const { reservationId } = reg.tryReserve("g1", "room1", "s1");
      assert.strictEqual(reg.release("g1", reservationId), true);
      assert.strictEqual(reg.release("g1", reservationId), false);
    });

    it("does not remove the entry with a different reservation id", () => {
      const reg = new GuestRegistry(sequentialIds());
      reg.tryReserve("g1", "room1", "s1");
      assert.strictEqual(reg.release("g1", "r999"), false);
      assert.strictEqual(reg.has("g1"), true);
    });

    it("returns false for an unknown guest", () => {
      const reg = new GuestRegistry();
      assert.strictEqual(reg.release("nobody", "r1"), false);
    });

    it("does not remove another guest's entry", () => {
      const reg = new GuestRegistry(sequentialIds());
      reg.tryReserve("g1", "room1", "s1");
      reg.tryReserve("g2", "room1", "s2");
      assert.strictEqual(reg.release("g1", "r2"), false, "g2's reservation id cannot release g1");
      assert.strictEqual(reg.release("g1", "r1"), true);
      assert.strictEqual(reg.has("g2"), true);
    });

    it("L-11: a stale release after the guest re-reserves elsewhere does not remove the newer entry", () => {
      const reg = new GuestRegistry(sequentialIds());
      const old = reg.tryReserve("gA", "room1", "s1");
      assert.strictEqual(reg.release("gA", old.reservationId), true);
      const newer = reg.tryReserve("gA", "room2", "s2");
      assert.notStrictEqual(newer.reservationId, old.reservationId);

      // The old room's late onLeave / onDrop / rollback releases with the old id.
      assert.strictEqual(reg.release("gA", old.reservationId), false);
      assert.strictEqual(reg.release("gA", old.reservationId), false);
      assert.strictEqual(reg.markInMatch("gA", old.reservationId), false);

      assert.strictEqual(reg.has("gA"), true);
      assert.deepStrictEqual(reg.snapshot(), [
        { guestId: "gA", reservationId: newer.reservationId, roomId: "room2", sessionId: "s2", state: "seated" },
      ]);
    });
  });

  describe("releaseRoom", () => {
    it("removes every entry of that room and returns the count; other rooms untouched", () => {
      const reg = new GuestRegistry(sequentialIds());
      reg.tryReserve("g1", "roomA", "s1");
      reg.tryReserve("g2", "roomA", "s2");
      reg.tryReserve("g3", "roomB", "s3");
      reg.markInMatch("g2", "r2");
      assert.strictEqual(reg.releaseRoom("roomA"), 2);
      assert.strictEqual(reg.has("g1"), false);
      assert.strictEqual(reg.has("g2"), false);
      assert.strictEqual(reg.has("g3"), true);
      assert.strictEqual(reg.size, 1);
      assert.deepStrictEqual(reg.snapshot(), [
        { guestId: "g3", reservationId: "r3", roomId: "roomB", sessionId: "s3", state: "seated" },
      ]);
    });

    it("returns 0 for an unknown or already-released room (idempotent)", () => {
      const reg = new GuestRegistry();
      reg.tryReserve("g1", "roomA", "s1");
      assert.strictEqual(reg.releaseRoom("roomZ"), 0);
      assert.strictEqual(reg.releaseRoom("roomA"), 1);
      assert.strictEqual(reg.releaseRoom("roomA"), 0);
      assert.strictEqual(reg.size, 0);
    });

    it("a released guest may reserve again", () => {
      const reg = new GuestRegistry();
      reg.tryReserve("g1", "roomA", "s1");
      reg.releaseRoom("roomA");
      assert.ok(reg.tryReserve("g1", "roomB", "s2") !== null);
    });
  });

  describe("snapshot", () => {
    it("returns frozen copies that cannot change the registry", () => {
      const reg = new GuestRegistry(sequentialIds());
      reg.tryReserve("g1", "room1", "s1");
      const snap = reg.snapshot();
      assert.ok(Object.isFrozen(snap));
      assert.ok(Object.isFrozen(snap[0]));
      assert.throws(() => {
        (snap[0] as { state: string }).state = "inMatch";
      }, TypeError);
      assert.throws(() => {
        (snap as unknown as unknown[]).push({});
      }, TypeError);
      assert.strictEqual(reg.snapshot()[0].state, "seated");
    });

    it("is a point-in-time copy", () => {
      const reg = new GuestRegistry(sequentialIds());
      reg.tryReserve("g1", "room1", "s1");
      const before = reg.snapshot();
      reg.markInMatch("g1", "r1");
      reg.tryReserve("g2", "room1", "s2");
      assert.strictEqual(before.length, 1);
      assert.strictEqual(before[0].state, "seated");
      assert.strictEqual(reg.snapshot().length, 2);
    });

    it("entries hold exactly the five contract fields (no token, no display name)", () => {
      const reg = new GuestRegistry();
      reg.tryReserve("g1", "room1", "s1");
      assert.deepStrictEqual(Object.keys(reg.snapshot()[0]).sort(), [
        "guestId", "reservationId", "roomId", "sessionId", "state",
      ]);
    });
  });

  it("invariant: at most one entry per guest across a mixed sequence", () => {
    const reg = new GuestRegistry();
    const ids = new Map<string, string>();
    for (let i = 0; i < 200; i++) {
      const guest = `g${i % 7}`;
      const room = `room${i % 3}`;
      const op = i % 4;
      if (op === 0 || op === 1) {
        const res = reg.tryReserve(guest, room, `s${i}`);
        if (res !== null) ids.set(guest, res.reservationId);
      } else if (op === 2) {
        const id = ids.get(guest);
        if (id !== undefined) reg.release(guest, id);
      } else {
        reg.releaseRoom(room);
      }
      const snap = reg.snapshot();
      const guests = snap.map((e) => e.guestId);
      assert.strictEqual(new Set(guests).size, guests.length);
      assert.strictEqual(snap.length, reg.size);
      for (const g of guests) assert.strictEqual(reg.has(g), true);
    }
  });
});
