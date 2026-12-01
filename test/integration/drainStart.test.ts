/**
 * Drain state at the start (Decision Record rev 7, decision 9 test (3); plan §3.7, §5.1 row 9
 * "Ready room doesn't start"). Its own server: `beginDrain()` is one-way.
 *
 * Ready timeout `RT` = 1000 ms: while draining a fully Ready room cannot start, and when its Ready
 * timeout expires nobody is Not Ready, so nobody is removed (lobby `expireReadyTimeout`).
 */
import assert from "assert";
import { bootTestServer, type TestServer } from "./support/server.js";
import {
  Secrets,
  delay,
  installConsoleGuard,
  installSuiteHooks,
  join,
  leave,
  lobbyOf,
  messagesOf,
  resultFor,
  rosterVersionOf,
  sendReady,
  serverRoom,
  stateSeats,
  waitFor,
} from "./helpers/harness.js";

const PORT = 2644;
const RT = 1000;

describe("integration/drainStart: a fully Ready room does not start while draining (Work Stage 2)", function () {
  this.timeout(20_000);
  let t: TestServer;
  const secrets = new Secrets();
  installConsoleGuard(secrets);
  installSuiteHooks(() => t);

  before(async () => { t = await bootTestServer({ port: PORT, timings: { waitingTtlMs: 60_000, readyTimeoutMs: RT } }); });
  after(async () => { await t?.close(); });

  it("both Ready, drain begun before the final Ready → accepted ({ok: true}) but no start, no snapshot, room not locked; the Ready timeout then removes nobody", async () => {
    const a = await join(t, secrets, { name: "Ana" });
    const b = await join(t, secrets, { name: "Bob" });
    const room = serverRoom(a.room.roomId);
    const rv = rosterVersionOf(a);
    sendReady(a, 1, true, rv);
    await resultFor(a, 1);

    t.services.drain.beginDrain();
    sendReady(b, 1, true, rv);
    assert.deepStrictEqual(await resultFor(b, 1), { seq: 1, ok: true }, "the Ready itself is accepted");
    await waitFor("both Ready in the Schema", () => stateSeats(a).every((s) => s.ready) && stateSeats(a).length === 2);
    await delay(150);
    for (const p of [a, b]) {
      assert.deepStrictEqual(messagesOf(p, "match_snapshot"), [], "no start while draining");
      assert.deepStrictEqual(messagesOf(p, "match_events"), []);
    }
    assert.strictEqual(lobbyOf(a.room.roomId).phase, "Waiting");
    assert.strictEqual(a.room.state.phase, "Waiting");
    assert.strictEqual(room.game, null, "no engine created");
    assert.deepStrictEqual(t.services.registry.snapshot().map((e) => e.state), ["seated", "seated"], "nobody marked inMatch");

    await delay(RT + 400); // the Ready timeout expires: every seat is Ready, so nobody is removed
    for (const p of [a, b]) {
      assert.deepStrictEqual(messagesOf(p, "ready_timeout"), []);
      assert.deepStrictEqual(p.leaveCodes, []);
    }
    assert.strictEqual(rosterVersionOf(a), rv, "no roster change");
    assert.deepStrictEqual(lobbyOf(a.room.roomId).seats.map((s) => s.ready), [true, true]);
    assert.deepStrictEqual(messagesOf(a, "match_snapshot"), []);
    await leave(t, a);
    await leave(t, b);
  });
});
