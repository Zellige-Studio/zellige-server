/**
 * Public matchmaking order and races (D15, D15-a; M2-A §5.1 MM2–MM6, §14 queue-order tests
 * QO-1 … QO-4; plan §2.4, §5.2; Q-4 Schema).
 *
 * `matchMaker.driver.rooms` (the in-memory driver's insertion order) is reversed in some tests:
 * the order must then come from the registered `sortBy({creationSeq: 1})`, not from insertion
 * order, so those checks cannot pass by accident.
 */
import assert from "assert";
import { matchMaker } from "colyseus";
import { bootTestServer, type TestServer } from "./support/server.js";
import {
  PUBLIC_OPTS,
  ROOM,
  Secrets,
  installConsoleGuard,
  installSuiteHooks,
  join,
  leave,
  listings,
  lobbyOf,
  messagesOf,
  newGuest,
  joinToken,
  newSdk,
  serverRoom,
  stateSeats,
  waitFor,
  type Player,
} from "./helpers/harness.js";

const PORT = 2634;

/** Reverses the local driver's insertion order (test-only): a missing sort would now pick the newest room. */
function reverseDriverOrder(): void {
  const driver = matchMaker.driver as unknown as { rooms: unknown[] };
  assert.ok(Array.isArray(driver.rooms), "the local driver keeps its rooms in an array");
  driver.rooms.reverse();
}

const seqOf = (roomId: string): number => serverRoom(roomId).metadata.creationSeq;

describe("integration/matchmaking: oldest waiting room first (D15, D15-a) and races", function () {
  this.timeout(30_000);
  let t: TestServer;
  const secrets = new Secrets();
  installConsoleGuard(secrets);
  installSuiteHooks(() => t);

  before(async () => { t = await bootTestServer({ port: PORT }); });
  after(async () => { await t?.close(); });

  /** R1 = {A, B} full; R2 = {C}; then B leaves R1. Returns the players. */
  async function twoWaitingRooms(): Promise<{ a: Player; b: Player; c: Player; r1: string; r2: string }> {
    const a = await join(t, secrets, { name: "Ana" });
    const b = await join(t, secrets, { name: "Bob" });
    assert.strictEqual(b.room.roomId, a.room.roomId);
    const c = await join(t, secrets, { name: "Cleo" });
    assert.notStrictEqual(c.room.roomId, a.room.roomId, "R1 full → R2 created");
    await leave(t, b);
    return { a, b, c, r1: a.room.roomId, r2: c.room.roomId };
  }

  it("none waiting → joinOrCreate creates one room; the joiner gets seat 0", async () => {
    assert.deepStrictEqual(await listings(), []);
    const a = await join(t, secrets);
    const listed = await listings();
    assert.strictEqual(listed.length, 1);
    assert.strictEqual(listed[0].roomId, a.room.roomId);
    assert.deepStrictEqual(lobbyOf(a.room.roomId).seats.map((s) => s.seat), [0]);
    await leave(t, a);
  });

  it("QO-1: a seat freed in the older room R1 is refilled before the newer R2 (R1 kept its priority; vacated seat reusable)", async () => {
    const { a, c, r1, r2 } = await twoWaitingRooms();
    const seq1 = seqOf(r1);
    const seq2 = seqOf(r2);
    assert.ok(seq1 < seq2);
    reverseDriverOrder();
    const d = await join(t, secrets, { name: "Dan" });
    assert.strictEqual(d.room.roomId, r1, "the older room is chosen");
    await waitFor("welcome D", () => messagesOf(d, "welcome").length === 1);
    assert.strictEqual(messagesOf(d, "welcome")[0].yourSeat, 1, "the vacated seat 1 is reused");
    assert.strictEqual(seqOf(r1), seq1, "creationSeq unchanged by occupancy");
    for (const p of [a, c, d]) await leave(t, p);
  });

  it("QO-2: with R1 (older) and R2 (newer) both eligible, requests always fill R1 first, also after R2's occupancy changes", async () => {
    const { a, c, r1, r2 } = await twoWaitingRooms();
    reverseDriverOrder();
    const d = await join(t, secrets, { name: "Dan" });
    assert.strictEqual(d.room.roomId, r1, "first request → R1");
    const e = await join(t, secrets, { name: "Eve" });
    assert.strictEqual(e.room.roomId, r2, "R1 full → R2");
    // Both rooms get a vacancy again; R2's vacancy happens first and R2 changed occupancy most recently.
    await leave(t, e);
    await leave(t, d);
    reverseDriverOrder();
    const f = await join(t, secrets, { name: "Fay" });
    assert.strictEqual(f.room.roomId, r1, "R1 again, whatever happened to R2");
    const g = await join(t, secrets, { name: "Gus" });
    assert.strictEqual(g.room.roomId, r2);
    for (const p of [a, c, f, g]) await leave(t, p);
  });

  it("QO-3: R2 created after R1 but with an EARLIER createdAt (Date stubbed) → requests still fill R1 first (creationSeq, not createdAt)", async () => {
    const a = await join(t, secrets, { name: "Ana" });
    const b = await join(t, secrets, { name: "Bob" });
    const r1 = a.room.roomId;
    const r1CreatedAt = (await listings()).find((l) => l.roomId === r1).createdAt as Date;

    // Narrow stub: only `new Date()` without arguments returns a time one hour earlier, for R2's creation.
    const RealDate = Date;
    const earlier = RealDate.now() - 3_600_000;
    class EarlyDate extends RealDate {
      constructor(...args: any[]) {
        if (args.length === 0) super(earlier);
        else super(...(args as [any]));
      }
    }
    let c: Player;
    (globalThis as any).Date = EarlyDate;
    try {
      c = await join(t, secrets, { name: "Cleo" });
    } finally {
      (globalThis as any).Date = RealDate;
    }
    const r2 = c.room.roomId;
    assert.notStrictEqual(r2, r1);
    const r2CreatedAt = (await listings()).find((l) => l.roomId === r2).createdAt as Date;
    assert.ok(r2CreatedAt.getTime() < r1CreatedAt.getTime(), "R2's createdAt is earlier than R1's");
    assert.ok(seqOf(r1) < seqOf(r2), "but R1's creationSeq is lower");

    await leave(t, b); // R1 has a vacancy; R2 has one too
    reverseDriverOrder();
    const d = await join(t, secrets, { name: "Dan" });
    assert.strictEqual(d.room.roomId, r1, "creationSeq decides; createdAt has no influence");
    for (const p of [a, c, d]) await leave(t, p);
  });

  it("QO-4: the registered sortBy is exactly {creationSeq: 1}; filterBy is [visibility]", () => {
    const handler = matchMaker.getHandler(ROOM) as any;
    assert.deepStrictEqual(handler.sortOptions, { creationSeq: 1 }, "no createdAt sort key");
    assert.deepStrictEqual(handler.filterOptions, ["visibility"]);
  });

  it("QO-4: every listed room has a unique, strictly increasing creationSeq, unchanged after joins and leaves; a client-sent creationSeq is overwritten", async () => {
    const players: Player[] = [];
    // Six players with hostile creationSeq options → three rooms.
    for (const [i, seq] of [999_999, -1, 0, 1, 2 ** 40, 1.5].entries()) {
      players.push(await join(t, secrets, { name: `P${"abcdef"[i]}x`, options: { ...PUBLIC_OPTS, creationSeq: seq } }));
    }
    const roomIds = [...new Set(players.map((p) => p.room.roomId))];
    assert.strictEqual(roomIds.length, 3);
    const seqs = roomIds.map(seqOf);
    for (let i = 1; i < seqs.length; i++) assert.ok(seqs[i] === seqs[i - 1] + 1, `strictly increasing in creation order: ${seqs}`);
    assert.strictEqual(new Set(seqs).size, seqs.length, "unique");
    for (const id of roomIds) {
      assert.deepStrictEqual(serverRoom(id).metadata, { visibility: "public", creationSeq: seqOf(id) }, "merge: visibility kept, client value overwritten");
      assert.ok(Number.isSafeInteger(seqOf(id)) && seqOf(id) >= 1);
    }
    const listed = await listings();
    for (const l of listed) assert.strictEqual(l.metadata.creationSeq, seqOf(l.roomId), "listing metadata carries the server value");

    // Leaves and rejoins do not change any creationSeq.
    await leave(t, players[1]);
    await leave(t, players[3]);
    const refill = await join(t, secrets, { name: "Refill", options: { ...PUBLIC_OPTS, creationSeq: -100 } });
    assert.strictEqual(refill.room.roomId, roomIds[0], "oldest first");
    assert.deepStrictEqual(roomIds.map(seqOf), seqs, "unchanged after joins/leaves");
    for (const p of [players[0], players[2], players[4], players[5], refill]) await leave(t, p);
  });

  it("three waiting rooms → the request joins the oldest", async () => {
    const p: Player[] = [];
    for (const n of ["Ana", "Bob", "Cleo", "Dan", "Eve"]) p.push(await join(t, secrets, { name: n }));
    const [r1, r2, r3] = [p[0].room.roomId, p[2].room.roomId, p[4].room.roomId];
    assert.strictEqual(new Set([r1, r2, r3]).size, 3);
    await leave(t, p[3]); // R2 vacancy (most recent)
    await leave(t, p[1]); // R1 vacancy
    reverseDriverOrder();
    const f = await join(t, secrets, { name: "Fay" });
    assert.strictEqual(f.room.roomId, r1);
    const g = await join(t, secrets, { name: "Gus" });
    assert.strictEqual(g.room.roomId, r2);
    const h = await join(t, secrets, { name: "Hal" });
    assert.strictEqual(h.room.roomId, r3);
    for (const x of [p[0], p[2], p[4], f, g, h]) await leave(t, x);
  });

  it("N concurrent requests for one final seat → exactly one gets it; the others land elsewhere (retry), every room ≤ 2 seats", async () => {
    const a = await join(t, secrets, { name: "Ana" });
    const r1 = a.room.roomId;
    const sdks = [];
    const guests = [];
    for (let i = 0; i < 5; i++) {
      const g = await newGuest(t, secrets);
      const s = newSdk(t);
      s.auth.token = await joinToken(t, secrets, g);
      sdks.push(s);
      guests.push(g);
    }
    const rooms = await Promise.all(sdks.map((s, i) => s.joinOrCreate(ROOM, { ...PUBLIC_OPTS, displayName: `Racer ${"abcde"[i]}` })));
    for (const r of rooms) secrets.add(r.roomId, r.sessionId);
    assert.strictEqual(rooms.filter((r: any) => r.roomId === r1).length, 1, "exactly one took R1's final seat");
    for (const id of new Set(rooms.map((r: any) => r.roomId))) {
      assert.ok(lobbyOf(id as string).seats.length <= 2);
    }
    assert.strictEqual(t.services.registry.size, 6);
    await leave(t, a);
    for (const r of rooms) await r.leave();
    await waitFor("released", () => t.services.registry.size === 0);
  });

  it("concurrent requests with no room → one shared new room (creation coalescing), not one room each", async () => {
    for (let round = 0; round < 3; round++) {
      const sdks = [];
      for (let i = 0; i < 2; i++) {
        const g = await newGuest(t, secrets);
        const s = newSdk(t);
        s.auth.token = await joinToken(t, secrets, g);
        sdks.push(s);
      }
      const rooms = await Promise.all(sdks.map((s) => s.joinOrCreate(ROOM, PUBLIC_OPTS)));
      for (const r of rooms) secrets.add(r.roomId, r.sessionId);
      assert.strictEqual(rooms[0].roomId, rooms[1].roomId, "one shared room");
      assert.strictEqual((await listings()).length, 1);
      for (const r of rooms) await r.leave();
      await waitFor("released", () => t.services.registry.size === 0);
      await waitFor("disposed", () => serverRoom(rooms[0].roomId) === undefined);
    }
    // Four concurrent → exactly two full rooms.
    const sdks = [];
    for (let i = 0; i < 4; i++) {
      const g = await newGuest(t, secrets);
      const s = newSdk(t);
      s.auth.token = await joinToken(t, secrets, g);
      sdks.push(s);
    }
    const rooms = await Promise.all(sdks.map((s) => s.joinOrCreate(ROOM, PUBLIC_OPTS)));
    for (const r of rooms) secrets.add(r.roomId, r.sessionId);
    const ids = new Set(rooms.map((r: any) => r.roomId));
    assert.strictEqual(ids.size, 2, "two rooms of two");
    for (const id of ids) assert.strictEqual(lobbyOf(id as string).seats.length, 2);
    for (const r of rooms) await r.leave();
    await waitFor("released", () => t.services.registry.size === 0);
  });

  it("Q-4 Schema: seats holds only occupied seats with correct seat fields; after seat 0 leaves the remaining entry keeps seat 1", async () => {
    const a = await join(t, secrets, { name: "Ana" });
    await waitFor("A schema", () => stateSeats(a).length === 1);
    assert.deepStrictEqual(stateSeats(a), [{ seat: 0, displayName: "Ana", connected: true, ready: false }]);
    const b = await join(t, secrets, { name: "Bob" });
    await waitFor("schema with two seats", () => stateSeats(a).length === 2 && stateSeats(b).length === 2);
    for (const p of [a, b]) {
      assert.deepStrictEqual(stateSeats(p), [
        { seat: 0, displayName: "Ana", connected: true, ready: false },
        { seat: 1, displayName: "Bob", connected: true, ready: false },
      ]);
      assert.deepStrictEqual(
        { phase: p.room.state.phase, visibility: p.room.state.visibility, seatCount: p.room.state.seatCount, rosterVersion: p.room.state.rosterVersion, rulesetVersion: p.room.state.rulesetVersion },
        { phase: "Waiting", visibility: "public", seatCount: 2, rosterVersion: 2, rulesetVersion: 1 },
      );
      const keys = Object.keys(p.room.state.toJSON()).sort();
      assert.deepStrictEqual(keys, ["phase", "rosterVersion", "rulesetVersion", "seatCount", "seats", "visibility"], "public fields only");
      for (const s of p.room.state.toJSON().seats) assert.deepStrictEqual(Object.keys(s).sort(), ["connected", "displayName", "ready", "seat"]);
    }
    await leave(t, a);
    await waitFor("schema after leave", () => b.room.state.rosterVersion === 3);
    assert.deepStrictEqual(stateSeats(b), [{ seat: 1, displayName: "Bob", connected: true, ready: false }]);
    const c = await join(t, secrets, { name: "Cleo" });
    assert.strictEqual(c.room.roomId, b.room.roomId);
    await waitFor("schema refilled", () => stateSeats(b).length === 2 && b.room.state.rosterVersion === 4);
    assert.deepStrictEqual(stateSeats(b).map((s) => [s.seat, s.displayName]), [[0, "Cleo"], [1, "Bob"]], "ordered by seat; lowest free seat");
    await leave(t, b);
    await leave(t, c);
  });
});
