/**
 * Duplicate guest and the atomic guest reservation (M2-A §3.5; plan §2.2, §2.3, §5.2
 * "Duplicate guest"; Q-7; IR2).
 *
 * The registry invariant runs after every test (`installSuiteHooks`).
 */
import assert from "assert";
import { bootTestServer, type TestServer } from "./support/server.js";
import {
  PUBLIC_OPTS,
  ROOM,
  Secrets,
  consume,
  expectRejection,
  installConsoleGuard,
  installSuiteHooks,
  join,
  joinError,
  joinToken,
  leave,
  lobbyOf,
  messagesOf,
  newGuest,
  newSdk,
  rawMatchmake,
  reserveSeat,
  serverRoom,
  waitFor,
} from "./helpers/harness.js";

const PORT = 2633;

describe("integration/duplicateGuest: one seat per guest (GuestRegistry)", function () {
  this.timeout(30_000);
  let t: TestServer;
  const secrets = new Secrets();
  const guard = installConsoleGuard(secrets);
  installSuiteHooks(() => t);

  before(async () => { t = await bootTestServer({ port: PORT }); });
  after(async () => { await t?.close(); });

  it("same guest twice concurrently (SDK race, two tokens) → exactly one seat; the other gets 7106 ALREADY_IN_MATCH", async () => {
    for (let round = 0; round < 3; round++) {
      const g = await newGuest(t, secrets);
      const tokens = [await joinToken(t, secrets, g), await joinToken(t, secrets, g)];
      const sdks = tokens.map((jt) => { const s = newSdk(t); s.auth.token = jt; return s; });
      const results = await Promise.allSettled(sdks.map((s) => s.joinOrCreate(ROOM, PUBLIC_OPTS)));
      const ok = results.filter((r) => r.status === "fulfilled") as PromiseFulfilledResult<any>[];
      const failed = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
      assert.strictEqual(ok.length, 1, "exactly one seat");
      assert.strictEqual(failed.length, 1);
      assert.deepStrictEqual({ code: failed[0].reason.code, message: failed[0].reason.message }, { code: 7106, message: "ALREADY_IN_MATCH" });
      const room = ok[0].value;
      secrets.add(room.roomId, room.sessionId);
      const entries = t.services.registry.snapshot();
      assert.deepStrictEqual(entries.map((e) => [e.guestId, e.roomId, e.sessionId]), [[g.guestId, room.roomId, room.sessionId]]);
      assert.strictEqual(lobbyOf(room.roomId).seats.length, 1);
      await room.leave();
      await waitFor("released", () => t.services.registry.size === 0);
    }
  });

  it("same guest, two reservations in the SAME room (both pass onAuth) → the second onJoin rejects 7106; rollback leaves no entry, no seat, no presence", async () => {
    const g = await newGuest(t, secrets);
    const jt1 = await joinToken(t, secrets, g);
    const jt2 = await joinToken(t, secrets, g);
    const r1 = await reserveSeat(t, secrets, jt1);
    const r2 = await reserveSeat(t, secrets, jt2);
    assert.strictEqual(r2.roomId, r1.roomId, "same room");
    const p1 = await consume(secrets, g, newSdk(t), jt1, r1);
    const before = t.services.registry.snapshot();
    const versionBefore = lobbyOf(r1.roomId).rosterVersion;

    const err = await expectRejection(newSdk(t).consumeSeatReservation(r2));
    assert.deepStrictEqual(err, { code: 7106, message: "ALREADY_IN_MATCH" });
    assert.deepStrictEqual(t.services.registry.snapshot(), before, "registry unchanged");
    assert.strictEqual(lobbyOf(r1.roomId).seats.length, 1);
    assert.strictEqual(lobbyOf(r1.roomId).rosterVersion, versionBefore, "no roster change");
    assert.deepStrictEqual(messagesOf(p1, "presence"), [], "no presence for a rejected join");
    await leave(t, p1);
  });

  it("same guest, reservations in DIFFERENT rooms → exactly one seat across rooms; the other onJoin rejects 7106", async () => {
    const g = await newGuest(t, secrets);
    const jt1 = await joinToken(t, secrets, g);
    const jt2 = await joinToken(t, secrets, g);
    const r1 = await reserveSeat(t, secrets, jt1); // creates R1 (1/2 reserved)
    const filler = await join(t, secrets, { name: "Filler" }); // R1 now 2/2 → locked
    assert.strictEqual(filler.room.roomId, r1.roomId);
    const r2 = await reserveSeat(t, secrets, jt2); // the guest is not seated yet: passes onAuth → creates R2
    assert.notStrictEqual(r2.roomId, r1.roomId, "different rooms");

    const p1 = await consume(secrets, g, newSdk(t), jt1, r1);
    const err = await expectRejection(newSdk(t).consumeSeatReservation(r2));
    assert.deepStrictEqual(err, { code: 7106, message: "ALREADY_IN_MATCH" });
    const mine = t.services.registry.snapshot().filter((e) => e.guestId === g.guestId);
    assert.deepStrictEqual(mine.map((e) => e.roomId), [r1.roomId], "one entry, in R1");
    await waitFor("R2 disposed (empty after the rejected join)", () => serverRoom(r2.roomId) === undefined);
    await leave(t, p1);
    await leave(t, filler);
  });

  it("onJoin failure after tryReserve (injected) → rollback: no registry entry, no seat; the client gets 7112 only; no raw message printed", async () => {
    const a = await join(t, secrets);
    const room = serverRoom(a.room.roomId);
    const before = t.services.registry.snapshot();
    const versionBefore = room.lobby.rosterVersion;
    const sync = room.syncState;
    let injected = 0;
    room.syncState = function (...args: unknown[]) {
      if (injected === 0) { injected++; throw new Error("injected failure with secret detail"); }
      return sync.apply(this, args);
    };
    try {
      const b = await newGuest(t, secrets);
      const err = await joinError(t, secrets, { guest: b });
      assert.deepStrictEqual(err, { code: 7112, message: "INTERNAL_ERROR" });
      assert.strictEqual(injected, 1);
      assert.ok(!t.services.registry.has(b.guestId), "rolled back: no entry for the failed guest");
      assert.deepStrictEqual(t.services.registry.snapshot(), before);
      assert.strictEqual(room.lobby.seats.length, 1);
      assert.ok(room.lobby.rosterVersion >= versionBefore, "rosterVersion never decreases");
      assert.ok(!guard.lines().some((l) => l.includes("secret detail")), "the raw message is never printed");
      // The failed guest can join again with a fresh token (no ghost).
      const b2 = await join(t, secrets, { guest: b });
      assert.strictEqual(b2.room.roomId, a.room.roomId);
      await leave(t, b2);
    } finally {
      room.syncState = sync;
    }
    await leave(t, a);
  });

  it("leave then rejoin with a fresh token succeeds (seat and registry entry are new)", async () => {
    const other = await join(t, secrets, { name: "Other" });
    const a = await join(t, secrets);
    const first = t.services.registry.snapshot().find((e) => e.guestId === a.guest.guestId);
    await leave(t, a);
    const again = await join(t, secrets, { guest: a.guest });
    assert.strictEqual(again.room.roomId, other.room.roomId);
    const second = t.services.registry.snapshot().find((e) => e.guestId === a.guest.guestId);
    assert.ok(first && second);
    assert.notStrictEqual(second.reservationId, first.reservationId, "a new reservation");
    assert.notStrictEqual(second.sessionId, first.sessionId);
    await leave(t, again);
    await leave(t, other);
  });

  it("Q-7: rejoin while seated → 7106 ALREADY_IN_MATCH (HTTP 409 at matchmaking); the seat and entry are unchanged", async () => {
    const a = await join(t, secrets);
    const before = t.services.registry.snapshot();
    const viaSdk = await joinError(t, secrets, { guest: a.guest });
    assert.deepStrictEqual(viaSdk, { code: 7106, message: "ALREADY_IN_MATCH" });
    const raw = await rawMatchmake(t, "joinOrCreate", ROOM, PUBLIC_OPTS, await joinToken(t, secrets, a.guest));
    assert.deepStrictEqual([raw.status, raw.json], [409, { code: 7106, error: "ALREADY_IN_MATCH" }]);
    assert.deepStrictEqual(t.services.registry.snapshot(), before);
    assert.strictEqual(lobbyOf(a.room.roomId).seats.length, 1);
    await leave(t, a);
  });

  it("dispose sweep with a newer entry: releaseRoom(R1) on dispose never removes the guest's newer reservation in R2", async () => {
    const a = await join(t, secrets, { name: "Anchor" });
    const g = await join(t, secrets, { name: "Mover" });
    const r1 = serverRoom(a.room.roomId);
    assert.strictEqual(g.room.roomId, a.room.roomId);
    const oldEntry = t.services.registry.snapshot().find((e) => e.guestId === g.guest.guestId);
    await leave(t, g);
    await r1.lock(); // test-only: keep R1 out of matchmaking so the guest lands in a new room
    const g2 = await join(t, secrets, { guest: g.guest });
    assert.notStrictEqual(g2.room.roomId, a.room.roomId, "R2");
    const newEntry = t.services.registry.snapshot().find((e) => e.guestId === g.guest.guestId);
    assert.ok(oldEntry && newEntry && newEntry.reservationId !== oldEntry.reservationId);

    // A stale compare-and-delete with the old reservation is a no-op (IR2).
    assert.strictEqual(t.services.registry.release(g.guest.guestId, oldEntry.reservationId), false);

    // R1 closes and disposes: its sweep removes only its own entries.
    const r1Id = a.room.roomId;
    await r1.disconnect();
    await waitFor("R1 disposed", () => serverRoom(r1Id) === undefined);
    const entries = t.services.registry.snapshot();
    assert.ok(!entries.some((e) => e.roomId === r1Id), "R1 entries swept");
    assert.deepStrictEqual(entries.find((e) => e.guestId === g.guest.guestId), newEntry, "the newer entry in R2 is intact");
    await leave(t, g2);
  });
});
