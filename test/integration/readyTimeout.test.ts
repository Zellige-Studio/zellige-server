/**
 * Ready timeout (decision 4; plan §3.4, §5.1 row 4; Q-5 for this removal; D15-a priority).
 *
 * Short timings: Ready timeout `RT` = 1500 ms, waiting TTL `WT` = 4000 ms. Boundaries are
 * asserted with a tolerance; exact boundaries are unit-tested with a fake clock in
 * `test/rooms/lobby.test.ts`.
 */
import assert from "assert";
import { matchMaker } from "colyseus";
import { bootTestServer, type TestServer } from "./support/server.js";
import {
  Secrets,
  closedWith,
  delay,
  installConsoleGuard,
  installSuiteHooks,
  join,
  leave,
  listings,
  lobbyOf,
  messagesOf,
  resultFor,
  rosterVersionOf,
  sendReady,
  serverRoom,
  stateSeats,
  typesOf,
  waitFor,
  type Player,
} from "./helpers/harness.js";

const PORT = 2641;
const RT = 1500;
const WT = 4000;
const SLACK = 400;

/**
 * Resolves with the time (5 ms polling) at which a message matching `type` / `match` first is in the
 * player's inbox. Polling, not `room.onMessage(type)`: a specific SDK handler would bypass the inbox.
 */
async function arrival(p: Player, type: string, match: (m: any) => boolean = () => true): Promise<number> {
  await waitFor(`${type} arrives`, () => p.inbox.some((m) => m.type === type && match(m.message)), 20_000);
  return Date.now();
}

describe("integration/readyTimeout: decision 4 (Work Stage 2)", function () {
  this.timeout(30_000);
  let t: TestServer;
  const secrets = new Secrets();
  const guard = installConsoleGuard(secrets);
  installSuiteHooks(() => t);

  before(async () => { t = await bootTestServer({ port: PORT, timings: { waitingTtlMs: WT, readyTimeoutMs: RT } }); });
  after(async () => { await t?.close(); });

  it("starts on the transition to full; nobody Ready → both removed, each gets ready_timeout {} then close 4000 (Q-5: no auto-reconnect); the empty room is disposed", async () => {
    const a = await join(t, secrets, { name: "Ana" });
    const roomId = a.room.roomId;
    await delay(600); // the timeout does not start with the first (non-filling) join
    const fired = arrival(a, "ready_timeout");
    const full = Date.now();
    const b = await join(t, secrets, { name: "Bob" });
    const at = await fired;
    assert.ok(at - full >= RT - 50, `from the transition to full (${at - full} ms)`);
    assert.ok(at - full < RT + SLACK, `(${at - full} ms)`);
    for (const p of [a, b]) {
      assert.strictEqual(await closedWith(p), 4000);
      assert.deepStrictEqual(messagesOf(p, "ready_timeout"), [{}]);
      const order = typesOf(p).filter((x) => x === "ready_timeout" || x === "(leave)");
      assert.deepStrictEqual(order, ["ready_timeout", "(leave)"], "the message precedes the close");
    }
    await waitFor("disposed", () => serverRoom(roomId) === undefined);
    assert.strictEqual(t.services.registry.size, 0);
    assert.deepStrictEqual(await listings(), []);
    await delay(1200);
    for (const p of [a, b]) {
      assert.deepStrictEqual([p.dropCodes, p.reconnects, p.room.reconnection.isReconnecting], [[], [], false], "no SDK auto-reconnect");
    }
    assert.ok(!guard.lines().some((l) => l.includes("[Colyseus reconnection]")));
  });

  it("Ready toggles do not reset it; on expiry only the Not Ready player is removed; the Ready one stays, reset to Not Ready; rosterVersion +1 once; presence{left}; waiting TTL restarts from the expiry", async () => {
    const a = await join(t, secrets, { name: "Ana" });
    const fired = arrival(a, "presence", (m) => m.status === "left");
    const full = Date.now();
    const b = await join(t, secrets, { name: "Bob" });
    const rv = rosterVersionOf(a);
    const reservationA = t.services.registry.snapshot().find((e) => e.guestId === a.guest.guestId).reservationId;
    await delay(400);
    sendReady(a, 1, true, rv);
    await resultFor(a, 1);
    await delay(300);
    sendReady(a, 2, false, rv);
    await resultFor(a, 2);
    await delay(200);
    sendReady(a, 3, true, rv); // last toggle at ~900 ms: a reset would push the expiry to ~2400 ms
    await resultFor(a, 3);
    const ttlFired = arrival(a, "matchmaking_timeout");

    const removedAt = await fired; // presence{left} for B at the expiry
    assert.ok(removedAt - full < RT + SLACK, `toggles did not reset the timeout (${removedAt - full} ms)`);
    assert.ok(removedAt - full >= RT - 50);
    assert.deepStrictEqual(messagesOf(a, "presence"), [{ seat: 1, status: "connected" }, { seat: 1, status: "left" }]);
    assert.strictEqual(await closedWith(b), 4000);
    assert.deepStrictEqual(messagesOf(b, "ready_timeout"), [{}]);
    assert.deepStrictEqual(messagesOf(a, "ready_timeout"), [], "the Ready player is not removed");
    const lobby = lobbyOf(a.room.roomId);
    assert.deepStrictEqual(lobby.seats.map((s) => [s.seat, s.ready]), [[0, false]], "D1-a: reset to Not Ready");
    assert.strictEqual(lobby.rosterVersion, rv + 1, "exactly one roster change");
    await waitFor("Schema", () => a.room.state.rosterVersion === rv + 1);
    assert.deepStrictEqual(stateSeats(a), [{ seat: 0, displayName: "Ana", connected: true, ready: false }]);
    assert.deepStrictEqual(t.services.registry.snapshot().map((e) => [e.guestId, e.reservationId]), [[a.guest.guestId, reservationA]]);
    assert.deepStrictEqual(a.leaveCodes, []);

    const ttlAt = await ttlFired; // decision 3a: under capacity again → the waiting TTL restarts
    assert.ok(ttlAt - removedAt >= WT - 50 && ttlAt - removedAt < WT + SLACK, `waiting TTL from the expiry (${ttlAt - removedAt} ms)`);
    assert.strictEqual(await closedWith(a), 4000);
  });

  it("the room keeps its creationSeq priority after a Ready-timeout removal (the older room is refilled before a newer one)", async () => {
    const a = await join(t, secrets, { name: "Ana" });
    const r1 = a.room.roomId;
    const seq = serverRoom(r1).metadata.creationSeq;
    const b = await join(t, secrets, { name: "Bob" });
    sendReady(a, 1, true, rosterVersionOf(a));
    await resultFor(a, 1);
    const c = await join(t, secrets, { name: "Cleo" }); // R2, newer
    assert.notStrictEqual(c.room.roomId, r1);
    await closedWith(b, RT + 2000);
    assert.strictEqual(serverRoom(r1).metadata.creationSeq, seq);
    assert.strictEqual(serverRoom(r1).locked, false);
    const d = await join(t, secrets, { name: "Dan" });
    assert.strictEqual(d.room.roomId, r1, "R1 (older) before R2");
    await leave(t, a);
    await leave(t, d);
    await leave(t, c);
  });

  it("cancelled when the room drops below full: no ready_timeout afterwards", async () => {
    const a = await join(t, secrets, { name: "Ana" });
    const b = await join(t, secrets, { name: "Bob" });
    await delay(500);
    await leave(t, b);
    await delay(RT + 300);
    assert.deepStrictEqual(messagesOf(a, "ready_timeout"), []);
    assert.deepStrictEqual(a.leaveCodes, []);
    assert.deepStrictEqual(lobbyOf(a.room.roomId).seats.map((s) => s.seat), [0]);
    await leave(t, a);
  });

  it("cancelled at the start: the match runs past the timeout; no ready_timeout", async () => {
    const a = await join(t, secrets, { name: "Ana" });
    const b = await join(t, secrets, { name: "Bob" });
    const rv = rosterVersionOf(a);
    sendReady(a, 1, true, rv);
    await resultFor(a, 1);
    sendReady(b, 1, true, rv);
    await waitFor("started", () => messagesOf(b, "match_events").length === 1);
    await delay(RT + 300);
    for (const p of [a, b]) {
      assert.deepStrictEqual(messagesOf(p, "ready_timeout"), []);
      assert.deepStrictEqual(p.leaveCodes, []);
    }
    assert.strictEqual(lobbyOf(a.room.roomId).phase, "InProgress");
    await a.room.leave();
    await closedWith(b);
  });

  it("ordering: the final Ready just before the expiry starts the match and cancels the timeout", async () => {
    const a = await join(t, secrets, { name: "Ana" });
    const full = Date.now();
    const b = await join(t, secrets, { name: "Bob" });
    const rv = rosterVersionOf(a);
    sendReady(a, 1, true, rv);
    await resultFor(a, 1);
    await delay(Math.max(0, RT - 250 - (Date.now() - full)));
    sendReady(b, 1, true, rv);
    await waitFor("started", () => messagesOf(b, "match_events").length === 1);
    await delay(600);
    assert.strictEqual(lobbyOf(a.room.roomId).phase, "InProgress");
    for (const p of [a, b]) assert.deepStrictEqual(messagesOf(p, "ready_timeout"), []);
    await a.room.leave();
    await closedWith(b);
  });

  it("ordering: expiry first → the Not Ready player is removed; its late Ready (sent on receiving ready_timeout) finds no seat: no start, no result", async () => {
    const a = await join(t, secrets, { name: "Ana" });
    const b = await join(t, secrets, { name: "Bob" });
    const rv = rosterVersionOf(a);
    sendReady(a, 1, true, rv);
    await resultFor(a, 1);
    b.room.onMessage("ready_timeout", () => { b.room.send("set_ready", { seq: 1, ready: true, rosterVersion: rv }); });
    assert.strictEqual(await closedWith(b, RT + 2000), 4000);
    await delay(200);
    assert.deepStrictEqual(messagesOf(b, "command_result"), [], "the late Ready was not processed");
    assert.strictEqual(lobbyOf(a.room.roomId).phase, "Waiting", "no start");
    assert.deepStrictEqual(messagesOf(a, "match_snapshot"), []);
    assert.deepStrictEqual(lobbyOf(a.room.roomId).seats.map((s) => [s.seat, s.ready]), [[0, false]]);
    await leave(t, a);
  });
  it("I-1 (A)+(B): the Ready timeout removes EVERY seat → both get ready_timeout {} then 4000; the room is delisted at once and disposed; both guests released; a new joinOrCreate lands in a DIFFERENT fresh room (seat 0, rosterVersion 1)", async () => {
    const a = await join(t, secrets, { name: "Ana" });
    const b = await join(t, secrets, { name: "Bob" });
    const roomId = a.room.roomId;
    assert.strictEqual(b.room.roomId, roomId);
    for (const p of [a, b]) {
      assert.strictEqual(await closedWith(p, RT + 2000), 4000);
      assert.deepStrictEqual(messagesOf(p, "ready_timeout"), [{}]);
      assert.deepStrictEqual(typesOf(p).filter((x) => x === "ready_timeout" || x === "(leave)"), ["ready_timeout", "(leave)"]);
    }
    assert.ok(!(await matchMaker.query({})).some((l: any) => l.roomId === roomId), "the emptied room is no longer listed");
    for (const p of [a, b]) assert.ok(!t.services.registry.has(p.guest.guestId), "guest released");
    await t.assertRegistryInvariant();
    await waitFor("disposed", () => serverRoom(roomId) === undefined);

    // (B) the emptied room cannot take another player: a released guest gets a fresh room.
    const a2 = await join(t, secrets, { guest: a.guest, name: "Ana" });
    assert.notStrictEqual(a2.room.roomId, roomId, "a different room");
    await waitFor("welcome", () => messagesOf(a2, "welcome").length === 1);
    assert.strictEqual(messagesOf(a2, "welcome")[0].yourSeat, 0);
    assert.strictEqual(rosterVersionOf(a2), 1, "fresh rosterVersion");
    await leave(t, a2);
  });

  it("I-1 (C): one Ready, one Not Ready → only the Not Ready player gets ready_timeout and 4000; the Ready player stays connected with presence{left}, and the room stays listed and joinable", async () => {
    const a = await join(t, secrets, { name: "Ana" });
    const b = await join(t, secrets, { name: "Bob" });
    const roomId = a.room.roomId;
    sendReady(a, 1, true, rosterVersionOf(a));
    await resultFor(a, 1);
    assert.strictEqual(await closedWith(b, RT + 2000), 4000);
    assert.deepStrictEqual(messagesOf(b, "ready_timeout"), [{}]);
    await waitFor("presence left", () => messagesOf(a, "presence").some((m) => m.status === "left"));
    assert.deepStrictEqual(messagesOf(a, "presence").filter((m) => m.status === "left"), [{ seat: 1, status: "left" }]);
    assert.deepStrictEqual(messagesOf(a, "ready_timeout"), []);
    assert.deepStrictEqual(a.leaveCodes, [], "the Ready player stays connected");
    const listed = (await matchMaker.query({})).find((l: any) => l.roomId === roomId);
    assert.ok(listed, "the room is still listed");
    assert.strictEqual(listed.locked, false);
    const c = await join(t, secrets, { name: "Cleo" });
    assert.strictEqual(c.room.roomId, roomId, "and still joinable");
    await leave(t, c);
    await leave(t, a);
  });
});
