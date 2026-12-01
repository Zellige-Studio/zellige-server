/**
 * Post-start departure (decision 6, TEMPORARY M2.3 STOPGAP — replaced in M2.5; Q-5; Q-7; plan
 * §3.5, §5.1 row 6).
 *
 * Any departure after the start (consented leave or drop) aborts the match:
 * `match_finished {reason: "abandoned", winnerSeat: -1, scores, finalEventSeq}` to the remaining
 * player, every client closed with 4000, room disposed, registry empty, no reconnection hold.
 */
import assert from "assert";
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
  messagesOf,
  rawMatchmake,
  serverRoom,
  startedMatch,
  typesOf,
  waitFor,
  type Player,
} from "./helpers/harness.js";

const PORT = 2642;

describe("integration/abort: decision 6 post-start departure (Work Stage 2, temporary stopgap)", function () {
  this.timeout(20_000);
  let t: TestServer;
  const secrets = new Secrets();
  const guard = installConsoleGuard(secrets);
  installSuiteHooks(() => t);

  before(async () => { t = await bootTestServer({ port: PORT }); });
  after(async () => { await t?.close(); });

  function assertAbandoned(remaining: Player): void {
    const finished = messagesOf(remaining, "match_finished");
    assert.strictEqual(finished.length, 1, "exactly one match_finished");
    const snap = messagesOf(remaining, "match_snapshot")[0];
    assert.deepStrictEqual(Object.keys(finished[0]).sort(), ["finalEventSeq", "reason", "scores", "winnerSeat"]);
    assert.deepStrictEqual(finished[0], { reason: "abandoned", winnerSeat: -1, scores: snap.scores, finalEventSeq: snap.eventSeq });
    const order = typesOf(remaining).filter((x) => x === "match_finished" || x === "(leave)");
    assert.deepStrictEqual(order, ["match_finished", "(leave)"], "match_finished precedes the close");
  }

  async function afterAbort(a: Player, b: Player, roomId: string): Promise<void> {
    await waitFor("disposed", () => serverRoom(roomId) === undefined);
    assert.strictEqual(t.services.registry.size, 0, "every reservation released");
    assert.ok(!(await listings()).some((l) => l.roomId === roomId));
    // No reconnection hold: the old reconnection token is refused. (The room is gone, so Colyseus
    // answers 522 and, outside production, logs an informational line naming the disposed room id.)
    guard.allowForThisTest(/^❌ room ".*" has been disposed/);
    for (const p of [a, b]) {
      const r = await rawMatchmake(t, "reconnect", roomId, { reconnectionToken: p.room.reconnectionToken.split(":")[1] });
      assert.deepStrictEqual([r.status, r.json], [522, { code: 522, error: "MATCHMAKE_INVALID_ROOM_ID" }]);
    }
    // Q-7: both guests matchmake again with fresh tokens.
    const a2 = await join(t, secrets, { guest: a.guest });
    const b2 = await join(t, secrets, { guest: b.guest });
    assert.strictEqual(b2.room.roomId, a2.room.roomId);
    assert.notStrictEqual(a2.room.roomId, roomId);
    await leave(t, a2);
    await leave(t, b2);
  }

  it("a consented leave after the start → the other gets match_finished{abandoned, -1, scores, finalEventSeq}; both closed 4000; room disposed; registry empty; rejoin succeeds", async () => {
    const [a, b] = await startedMatch(t, secrets);
    const roomId = a.room.roomId;
    assert.deepStrictEqual(t.services.registry.snapshot().map((e) => e.state), ["inMatch", "inMatch"]);
    await a.room.leave();
    assert.strictEqual(await closedWith(b), 4000, "Q-5: the remaining player is closed with 4000");
    assert.strictEqual(a.leaveCodes[0], 4000, "the consented leave");
    assertAbandoned(b);
    assert.deepStrictEqual(messagesOf(a, "match_finished"), [], "the departed player is not sent match_finished");
    await afterAbort(a, b, roomId);
  });

  it("a drop after the start → the same abort; the remaining client sees 4000 and the SDK does not auto-reconnect", async () => {
    const [a, b] = await startedMatch(t, secrets);
    const roomId = a.room.roomId;
    a.room.reconnection.enabled = false;
    await a.room.leave(false);
    assert.strictEqual(await closedWith(b), 4000);
    assertAbandoned(b);
    await delay(1200);
    assert.deepStrictEqual([b.dropCodes, b.reconnects, b.room.reconnection.isReconnecting], [[], [], false], "Q-5: no auto-reconnect");
    assert.ok(!guard.lines().some((l) => l.includes("[Colyseus reconnection]")));
    await afterAbort(a, b, roomId);
  });

  it("both leave at once after the start → one abort, the registry is empty, the room disposed", async () => {
    const [a, b] = await startedMatch(t, secrets);
    const roomId = a.room.roomId;
    await Promise.all([a.room.leave(), b.room.leave()]);
    await waitFor("disposed", () => serverRoom(roomId) === undefined);
    assert.strictEqual(t.services.registry.size, 0);
    assert.ok(messagesOf(a, "match_finished").length + messagesOf(b, "match_finished").length <= 1, "at most one match_finished");
  });
});
