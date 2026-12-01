/**
 * Drain state, Work Stage 1 parts (Decision Record rev 7, decision 9; plan §5.1 row 9 "at
 * matchmaking/join"; 7b for 7107).
 *
 * `DrainState.beginDrain()` is one-way: once called, this suite's server drains for good. The
 * first test therefore prepares its pending join **before** beginning the drain; every later
 * test calls `beginDrain()` itself (idempotent). "A Ready room does not start" is Work Stage 2.
 */
import assert from "assert";
import { bootTestServer, type TestServer } from "./support/server.js";
import {
  PUBLIC_OPTS,
  ROOM,
  Secrets,
  expectRejection,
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
} from "./helpers/harness.js";

const PORT = 2637;

describe("integration/drain: decision 9 (matchmaking and pending joins refused with 7107)", function () {
  this.timeout(30_000);
  let t: TestServer;
  const secrets = new Secrets();
  installConsoleGuard(secrets);
  installSuiteHooks(() => t);

  before(async () => { t = await bootTestServer({ port: PORT }); });
  after(async () => { await t?.close(); });

  it("a pending join (seat reserved before the drain, WebSocket after it) is refused in onJoin with 7107; nothing reserved; the waiting player is unaffected", async () => {
    assert.strictEqual(t.services.drain.isDraining(), false, "this test must run before the drain begins");
    const a = await join(t, secrets, { name: "Ana" });
    const g = await newGuest(t, secrets);
    const jt = await joinToken(t, secrets, g);
    const reservation = await reserveSeat(t, secrets, jt); // passes onAuth (not draining yet)
    assert.strictEqual(reservation.roomId, a.room.roomId);
    const before = t.services.registry.snapshot();
    const versionBefore = lobbyOf(a.room.roomId).rosterVersion;

    t.services.drain.beginDrain();
    const err = await expectRejection(newSdk(t).consumeSeatReservation(reservation));
    assert.deepStrictEqual(err, { code: 7107, message: "SERVER_DRAINING" }, "7b: fixed code and name only");
    assert.deepStrictEqual(t.services.registry.snapshot(), before, "no reservation for the refused join");
    assert.ok(!t.services.registry.has(g.guestId));
    assert.strictEqual(lobbyOf(a.room.roomId).seats.length, 1);
    assert.strictEqual(lobbyOf(a.room.roomId).rosterVersion, versionBefore, "no roster change");
    assert.deepStrictEqual(messagesOf(a, "presence"), [], "no presence for a refused join");
    assert.ok(serverRoom(a.room.roomId), "the room stays open (no drain orchestration in M2.3)");
    await leave(t, a);
  });

  it("matchmaking is refused with 7107 SERVER_DRAINING (HTTP 503) through the SDK and raw HTTP; no room created", async () => {
    t.services.drain.beginDrain(); // idempotent
    assert.strictEqual(t.services.drain.isDraining(), true);
    const viaSdk = await joinError(t, secrets);
    assert.deepStrictEqual(viaSdk, { code: 7107, message: "SERVER_DRAINING" });
    const g = await newGuest(t, secrets);
    const raw = await rawMatchmake(t, "joinOrCreate", ROOM, PUBLIC_OPTS, await joinToken(t, secrets, g));
    assert.deepStrictEqual([raw.status, raw.json], [503, { code: 7107, error: "SERVER_DRAINING" }]);
    assert.deepStrictEqual(await listings(), []);
    assert.strictEqual(t.services.registry.size, 0);
    assert.deepStrictEqual(t.diagnostics, [], "7107 is a pass-through, not INTERNAL_ERROR");
  });

  it("while draining, the earlier §5 checks still answer first (no token → 7101; bad protocol → 7105), and the join token is not consumed by a 7107", async () => {
    t.services.drain.beginDrain();
    const noToken = await rawMatchmake(t, "joinOrCreate", ROOM, PUBLIC_OPTS);
    assert.deepStrictEqual([noToken.status, noToken.json], [401, { code: 7101, error: "AUTH_REQUIRED" }]);
    const g = await newGuest(t, secrets);
    const jt = await joinToken(t, secrets, g);
    const old = await rawMatchmake(t, "joinOrCreate", ROOM, { ...PUBLIC_OPTS, protocolVersion: 0 }, jt);
    assert.deepStrictEqual([old.status, old.json], [426, { code: 7105, error: "UPDATE_REQUIRED" }]);
    const again = await rawMatchmake(t, "joinOrCreate", ROOM, PUBLIC_OPTS, jt);
    assert.deepStrictEqual([again.status, again.json], [503, { code: 7107, error: "SERVER_DRAINING" }], "still 7107, not JOIN_TOKEN_CONSUMED (step 5c precedes step 6)");
  });
});
