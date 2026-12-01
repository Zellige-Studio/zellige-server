/**
 * Room lifecycle before the start (decision 2 pre-start drop = leave; decision 3a public waiting
 * TTL; Q-5 close code 4000 and no SDK auto-reconnect; decision 10 public only).
 *
 * Short waiting TTL (`waitingTtlMs: 2500`) and a long Ready timeout (60 s, decision 4 is tested in `readyTimeout.test.ts`) so the TTL can be observed; boundaries are asserted
 * with a tolerance, exact boundaries are unit-tested with a fake clock in `test/rooms/lobby.test.ts`.
 */
import assert from "assert";
import { readFileSync } from "node:fs";
import { bootTestServer, type TestServer } from "./support/server.js";
import {
  PUBLIC_OPTS,
  ROOM,
  Secrets,
  consume,
  delay,
  installConsoleGuard,
  installSuiteHooks,
  join,
  joinError,
  joinToken,
  leave,
  listings,
  lobbyOf,
  messagesOf,
  newGuest,
  newSdk,
  rawMatchmake,
  reserveSeat,
  serverRoom,
  stateSeats,
  waitFor,
  type Player,
} from "./helpers/harness.js";

const PORT = 2635;
const TTL = 2500;
/** How long after the room creation the first (non-filling) join happens in the 3a start test. */
const JOIN_DELAY = 1000;
/**
 * Decision 4's Ready timeout is not under test here (see `readyTimeout.test.ts`): it is set far
 * beyond every wait in this suite, so a full room with nobody Ready is never cleared by it.
 */
const READY_TIMEOUT = 60_000;
/** Timer and delivery slack on a busy machine. */
const SLACK = 400;

describe("integration/lifecycle: pre-start leave/drop, waiting TTL, close code, public only", function () {
  this.timeout(30_000);
  let t: TestServer;
  const secrets = new Secrets();
  const guard = installConsoleGuard(secrets);
  installSuiteHooks(() => t);

  before(async () => { t = await bootTestServer({ port: PORT, timings: { waitingTtlMs: TTL, readyTimeoutMs: READY_TIMEOUT } }); });
  after(async () => { await t?.close(); });

  /** Time at which the player received `matchmaking_timeout`. */
  function timeoutAt(p: Player): Promise<number> {
    return new Promise((resolve) => {
      p.room.onMessage("matchmaking_timeout", () => resolve(Date.now()));
    });
  }

  it("decision 2: a drop before the start is a leave — seat + registry released, other reset, rosterVersion +1, presence{left}, matchable with its priority, no hold", async () => {
    const a = await join(t, secrets, { name: "Ana" });
    const b = await join(t, secrets, { name: "Bob" });
    const r1 = a.room.roomId;
    assert.strictEqual(b.room.roomId, r1);
    const c = await join(t, secrets, { name: "Cleo" }); // R2 (newer) waits as well
    assert.notStrictEqual(c.room.roomId, r1);
    const room = serverRoom(r1);
    const seq = room.metadata.creationSeq;
    await waitFor("schema with two seats", () => stateSeats(b).length === 2);
    room.lobby.seatOf(b.room.sessionId).ready = true; // test-only: Stage 1 has no set_ready; simulate B Ready (D1-a check)
    const calls: string[] = [];
    for (const m of ["onDrop", "onLeave"]) {
      const original = room[m];
      room[m] = function (...args: unknown[]) { calls.push(m); return original.apply(this, args); };
    }
    const oldReconnectionToken = a.room.reconnectionToken;
    a.room.reconnection.enabled = false; // the client side is not under test here (see the Q-5 test)

    await a.room.leave(false); // not consented: the server sees a drop
    await waitFor("presence left to B", () => messagesOf(b, "presence").some((m) => m.status === "left"));
    assert.deepStrictEqual(calls.slice(0, 1), ["onDrop"], "Colyseus called onDrop (a drop, not a consented leave)");
    assert.deepStrictEqual(messagesOf(b, "presence"), [{ seat: 0, status: "left" }]);
    assert.deepStrictEqual(t.services.registry.snapshot().map((e) => e.guestId).sort(), [b.guest.guestId, c.guest.guestId].sort(), "A's reservation released");
    const lobby = lobbyOf(r1);
    assert.deepStrictEqual(lobby.seats.map((s) => s.seat), [1]);
    assert.strictEqual(lobby.seatOf(b.room.sessionId).ready, false, "D1-a: the remaining player is Not Ready");
    assert.strictEqual(lobby.rosterVersion, 3, "join, join, drop");
    await waitFor("B schema", () => b.room.state.rosterVersion === 3);
    assert.deepStrictEqual(stateSeats(b), [{ seat: 1, displayName: "Bob", connected: true, ready: false }]);

    // No hold: Colyseus has no pending reconnection, and the old reconnection token is refused.
    assert.deepStrictEqual(Object.keys(room._reconnections ?? {}), [], "no allowReconnection hold");
    const reconnect = await rawMatchmake(t, "reconnect", r1, { reconnectionToken: oldReconnectionToken.split(":")[1] });
    assert.deepStrictEqual([reconnect.status, reconnect.json], [524, { code: 524, error: "MATCHMAKE_EXPIRED" }]);
    const viaSdk = await newSdk(t).reconnect(oldReconnectionToken).then(() => "joined", (e) => e.code);
    assert.strictEqual(viaSdk, 524, "the SDK reconnect is refused");

    // Matchable again, with its original priority (R1 older than R2).
    assert.strictEqual(room.metadata.creationSeq, seq);
    assert.strictEqual(room.locked, false, "unlocked after the drop");
    const d = await join(t, secrets, { name: "Dan" });
    assert.strictEqual(d.room.roomId, r1, "R1 (older) is chosen before R2");
    await waitFor("D welcome", () => messagesOf(d, "welcome").length === 1);
    assert.strictEqual(messagesOf(d, "welcome")[0].yourSeat, 0, "the vacated seat");
    // The departed guest rejoins through normal matchmaking with a fresh token.
    const a2 = await join(t, secrets, { guest: a.guest });
    assert.strictEqual(a2.room.roomId, c.room.roomId);
    for (const p of [b, c, d, a2]) await leave(t, p);
  });

  it("decision 2: a consented leave before the start takes the same path (onLeave), and the room stays matchable", async () => {
    const a = await join(t, secrets, { name: "Ana" });
    const b = await join(t, secrets, { name: "Bob" });
    await leave(t, b);
    await waitFor("presence left to A", () => messagesOf(a, "presence").some((m) => m.status === "left"));
    assert.deepStrictEqual(messagesOf(a, "presence"), [{ seat: 1, status: "connected" }, { seat: 1, status: "left" }]);
    assert.strictEqual(lobbyOf(a.room.roomId).rosterVersion, 3);
    const c = await join(t, secrets, { name: "Cleo" });
    assert.strictEqual(c.room.roomId, a.room.roomId);
    await leave(t, a);
    await leave(t, c);
  });

  it("3a: the waiting TTL starts at room creation; a non-filling join does not restart it; expiry → matchmaking_timeout {} then close 4000; registry released; room disposed", async () => {
    const g = await newGuest(t, secrets);
    const jt = await joinToken(t, secrets, g);
    const created = Date.now();
    const reservation = await reserveSeat(t, secrets, jt); // creates the room (TTL starts)
    await delay(JOIN_DELAY);
    const p = await consume(secrets, g, newSdk(t), jt, reservation); // non-filling join, JOIN_DELAY later
    const roomId = p.room.roomId;
    await waitFor("closed", () => p.leaveCodes.length === 1, TTL + 3000);
    const expiredAfter = p.inbox.findIndex((m) => m.type === "matchmaking_timeout");
    assert.ok(expiredAfter >= 0, "matchmaking_timeout received");
    const elapsed = Date.now() - created;
    assert.ok(elapsed >= TTL, `not before the TTL (${elapsed} ms)`);
    assert.ok(elapsed < TTL + JOIN_DELAY - 300, `measured from creation, not restarted by the join (${elapsed} ms)`);
    assert.deepStrictEqual(messagesOf(p, "matchmaking_timeout"), [{}]);
    const order = p.inbox.map((m) => m.type).filter((x) => x === "matchmaking_timeout" || x === "(leave)");
    assert.deepStrictEqual(order, ["matchmaking_timeout", "(leave)"], "the message precedes the close");
    assert.deepStrictEqual(p.leaveCodes, [4000], "Q-5: close code 4000");
    await waitFor("disposed", () => serverRoom(roomId) === undefined);
    assert.strictEqual(t.services.registry.size, 0);
    assert.deepStrictEqual(await listings(), []);
  });

  it("3a: the TTL stops when the room is full, and restarts from the moment it is under capacity again", async () => {
    const a = await join(t, secrets, { name: "Ana" });
    const b = await join(t, secrets, { name: "Bob" });
    await delay(TTL + 500); // full: no expiry
    assert.deepStrictEqual(messagesOf(a, "matchmaking_timeout"), []);
    assert.deepStrictEqual([a.leaveCodes, b.leaveCodes], [[], []]);
    const fired = timeoutAt(a);
    const left = Date.now();
    await leave(t, b);
    const at = await fired;
    assert.ok(at - left >= TTL - 50, `restarted at the leave, not earlier (${at - left} ms)`);
    assert.ok(at - left < TTL + SLACK, `fires one TTL after the leave (${at - left} ms)`);
    await waitFor("closed 4000", () => a.leaveCodes.length === 1);
    assert.deepStrictEqual(a.leaveCodes, [4000]);
    await waitFor("registry empty", () => t.services.registry.size === 0);
  });

  it("Q-5: with the installed @colyseus/sdk 0.18.10 the client-visible onLeave code is 4000 and the SDK does not auto-reconnect", async () => {
    const sdkVersion = JSON.parse(readFileSync("node_modules/@colyseus/sdk/package.json", "utf8")).version;
    assert.strictEqual(sdkVersion, "0.18.10");
    const a = await join(t, secrets, { name: "Ana" });
    assert.strictEqual(a.room.reconnection.enabled, true, "auto-reconnect is enabled by default (it would apply to a drop code)");
    await waitFor("closed", () => a.leaveCodes.length === 1, TTL + 3000);
    assert.deepStrictEqual(a.leaveCodes, [4000]);
    await delay(1500); // longer than the SDK's minimum reconnection delay
    assert.deepStrictEqual(a.dropCodes, [], "onDrop never fired");
    assert.deepStrictEqual(a.reconnects, [], "no reconnection");
    assert.strictEqual(a.room.reconnection.isReconnecting, false);
    assert.ok(!guard.lines().some((l) => l.includes("[Colyseus reconnection]")), "the SDK attempted no reconnection");
  });

  it("decision 10: visibility missing / \"private\" / other → 7109 INVALID_OPTIONS (HTTP 400) at room creation; nothing created or reserved", async () => {
    const { visibility: _omit, ...noVisibility } = PUBLIC_OPTS;
    const variants: Record<string, unknown>[] = [
      noVisibility,
      { ...PUBLIC_OPTS, visibility: "private" },
      { ...PUBLIC_OPTS, visibility: "PUBLIC" },
      { ...PUBLIC_OPTS, visibility: "" },
      { ...PUBLIC_OPTS, visibility: 1 },
      { ...PUBLIC_OPTS, visibility: null },
      { ...PUBLIC_OPTS, visibility: ["public"] },
    ];
    for (const options of variants) {
      const err = await joinError(t, secrets, { options });
      assert.deepStrictEqual(err, { code: 7109, message: "INVALID_OPTIONS" }, JSON.stringify(options));
      const g = await newGuest(t, secrets);
      const raw = await rawMatchmake(t, "joinOrCreate", ROOM, options, await joinToken(t, secrets, g));
      assert.deepStrictEqual([raw.status, raw.json], [400, { code: 7109, error: "INVALID_OPTIONS" }], JSON.stringify(options));
    }
    assert.strictEqual(t.services.registry.size, 0);
    assert.deepStrictEqual(await listings(), []);
  });

  it("decision 10: a missing visibility cannot bypass the public-only rule in onJoin (filter bypass → 7109 in onJoin; no second room)", async () => {
    const a = await join(t, secrets, { name: "Ana" });
    const { visibility: _omit, ...noVisibility } = PUBLIC_OPTS;
    const room = serverRoom(a.room.roomId);
    const onJoin = room.onJoin;
    let onJoinCalls = 0;
    room.onJoin = function (...args: unknown[]) { onJoinCalls++; return onJoin.apply(this, args); };
    const before = t.services.registry.snapshot();
    const err = await joinError(t, secrets, { options: noVisibility });
    assert.deepStrictEqual(err, { code: 7109, message: "INVALID_OPTIONS" });
    assert.strictEqual(onJoinCalls, 1, "matched into the public room and rejected by its onJoin");
    assert.strictEqual((await listings()).length, 1, "no second room");
    assert.deepStrictEqual(t.services.registry.snapshot(), before);
    assert.strictEqual(lobbyOf(a.room.roomId).seats.length, 1);
    assert.deepStrictEqual(messagesOf(a, "presence"), []);
    room.onJoin = onJoin;
    // A "private" request never matches the public room: it tries to create one and is refused.
    const priv = await joinError(t, secrets, { options: { ...PUBLIC_OPTS, visibility: "private" } });
    assert.deepStrictEqual(priv, { code: 7109, message: "INVALID_OPTIONS" });
    assert.strictEqual(onJoinCalls, 1);
    await leave(t, a);
  });
});
