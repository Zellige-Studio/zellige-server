/**
 * Ready system and TR13 over the wire (M2-A §3.4, §14 T13-1 … T13-4; R-D1.3, R-D1.11; D1-a;
 * §8.1 sequence gate; plan §3.1, §5.2 "Ready / TR13").
 *
 * Production room timings: neither timer fires during these tests.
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
  lobbyOf,
  messagesOf,
  resultFor,
  results,
  rosterVersionOf,
  sendReady,
  serverRoom,
  startedMatch,
  stateSeats,
  waitFor,
  type Player,
} from "./helpers/harness.js";

const PORT = 2639;

describe("integration/ready: set_ready, TR13 and the sequence gate (Work Stage 2)", function () {
  this.timeout(20_000);
  let t: TestServer;
  const secrets = new Secrets();
  installConsoleGuard(secrets);
  installSuiteHooks(() => t);

  before(async () => { t = await bootTestServer({ port: PORT }); });
  after(async () => { await t?.close(); });

  const readyFlags = (p: Player) => lobbyOf(p.room.roomId).seats.map((s) => s.ready);
  const notStarted = (p: Player) => {
    assert.strictEqual(lobbyOf(p.room.roomId).phase, "Waiting");
    assert.deepStrictEqual(messagesOf(p, "match_snapshot"), []);
  };

  it("T13-1: a Ready with the previous rosterVersion after a JOIN → ROSTER_CHANGED carrying the current roster; the retry of that seq returns the identical cached result", async () => {
    const a = await join(t, secrets, { name: "Ana" });
    const rvBeforeJoin = rosterVersionOf(a);
    assert.strictEqual(rvBeforeJoin, 1);
    const b = await join(t, secrets, { name: "Bob" });
    sendReady(a, 1, true, rvBeforeJoin);
    const r = await resultFor(a, 1);
    assert.deepStrictEqual(r, {
      seq: 1,
      ok: false,
      code: "ROSTER_CHANGED",
      roster: {
        rosterVersion: 2,
        seats: [
          { seat: 0, displayName: "Ana", connected: true, ready: false },
          { seat: 1, displayName: "Bob", connected: true, ready: false },
        ],
      },
    });
    sendReady(a, 1, true, rvBeforeJoin); // same seq, same payload → replay
    assert.deepStrictEqual(await resultFor(a, 1, 2), r, "identical cached result");
    assert.deepStrictEqual(results(b), [], "only the sender gets its result");
    notStarted(a);
    await leave(t, a);
    await leave(t, b);
  });

  it("T13-2: a Ready with the previous rosterVersion after a DEPARTURE → ROSTER_CHANGED with the current roster", async () => {
    const a = await join(t, secrets, { name: "Ana" });
    const b = await join(t, secrets, { name: "Bob" });
    const rvFull = rosterVersionOf(a);
    await leave(t, b);
    await waitFor("A sees the departure", () => a.room.state.rosterVersion === rvFull + 1);
    sendReady(a, 1, true, rvFull);
    assert.deepStrictEqual(await resultFor(a, 1), {
      seq: 1,
      ok: false,
      code: "ROSTER_CHANGED",
      roster: { rosterVersion: rvFull + 1, seats: [{ seat: 0, displayName: "Ana", connected: true, ready: false }] },
    });
    assert.deepStrictEqual(readyFlags(a), [false]);
    await leave(t, a);
  });

  it("T13-3: a Ready with the current rosterVersion succeeds ({seq, ok: true}); the last needed Ready starts the match", async () => {
    const a = await join(t, secrets, { name: "Ana" });
    const b = await join(t, secrets, { name: "Bob" });
    const rv = rosterVersionOf(a);
    sendReady(a, 1, true, rv);
    assert.deepStrictEqual(await resultFor(a, 1), { seq: 1, ok: true });
    await waitFor("A Ready in the Schema", () => stateSeats(b).find((s) => s.seat === 0)?.ready === true);
    assert.deepStrictEqual(readyFlags(a), [true, false]);
    assert.strictEqual(rosterVersionOf(a), rv, "a toggle is not a roster change");
    notStarted(a);
    sendReady(b, 1, true, rv);
    assert.deepStrictEqual(await resultFor(b, 1), { seq: 1, ok: true });
    for (const p of [a, b]) await waitFor("snapshot", () => messagesOf(p, "match_snapshot").length === 1);
    assert.strictEqual(lobbyOf(a.room.roomId).phase, "InProgress");
    await leave(t, a);
    await closedWith(b);
  });

  it("T13-4: a rejected stale Ready changes no seat's ready flag and no rosterVersion, and does not start the match", async () => {
    const a = await join(t, secrets, { name: "Ana" });
    const b = await join(t, secrets, { name: "Bob" });
    const rv = rosterVersionOf(a);
    sendReady(b, 1, true, rv); // B Ready
    await resultFor(b, 1);
    await waitFor("A's Schema shows B Ready", () => stateSeats(a).length === 2 && stateSeats(a)[1].ready === true);
    const flags = readyFlags(a);
    const schemaBefore = JSON.stringify(stateSeats(a));
    sendReady(a, 1, true, rv - 1); // stale: would be the final Ready
    assert.strictEqual((await resultFor(a, 1)).code, "ROSTER_CHANGED");
    await delay(100);
    assert.deepStrictEqual(readyFlags(a), flags, "no flag changed");
    assert.strictEqual(rosterVersionOf(a), rv, "no version change");
    assert.strictEqual(a.room.state.rosterVersion, rv);
    assert.strictEqual(JSON.stringify(stateSeats(a)), schemaBefore);
    notStarted(a);
    notStarted(b);
    await leave(t, a);
    await leave(t, b);
  });

  it("a newer-than-current rosterVersion is rejected (ROSTER_CHANGED); a stale cancel (ready:false) is rejected with no state change", async () => {
    const a = await join(t, secrets, { name: "Ana" });
    const b = await join(t, secrets, { name: "Bob" });
    const rv = rosterVersionOf(a);
    sendReady(a, 1, true, rv + 5);
    const newer = await resultFor(a, 1);
    assert.deepStrictEqual([newer.ok, newer.code, newer.roster.rosterVersion], [false, "ROSTER_CHANGED", rv]);
    assert.deepStrictEqual(readyFlags(a), [false, false]);

    sendReady(a, 2, true, rv);
    assert.deepStrictEqual(await resultFor(a, 2), { seq: 2, ok: true });
    sendReady(a, 3, false, rv - 1); // stale cancel
    const cancel = await resultFor(a, 3);
    assert.deepStrictEqual([cancel.ok, cancel.code], [false, "ROSTER_CHANGED"]);
    assert.deepStrictEqual(readyFlags(a), [true, false], "still Ready");
    sendReady(a, 4, false, rv); // a current cancel works
    assert.deepStrictEqual(await resultFor(a, 4), { seq: 4, ok: true });
    assert.deepStrictEqual(readyFlags(a), [false, false]);
    await leave(t, a);
    await leave(t, b);
  });

  it("sequence gate: SEQ_GAP (uncached, nothing consumed) and SEQ_CONFLICT (a used seq with another payload); replays are identical", async () => {
    const a = await join(t, secrets, { name: "Ana" });
    const b = await join(t, secrets, { name: "Bob" });
    const rv = rosterVersionOf(a);
    sendReady(a, 3, true, rv);
    assert.deepStrictEqual(await resultFor(a, 3), { seq: 3, ok: false, code: "SEQ_GAP", expectedSeq: 1 });
    assert.deepStrictEqual(readyFlags(a), [false, false], "nothing executed");
    sendReady(a, 1, true, rv);
    const first = await resultFor(a, 1);
    assert.deepStrictEqual(first, { seq: 1, ok: true }, "seq 1 was not consumed by the gap");
    sendReady(a, 1, false, rv); // same seq, different payload
    assert.deepStrictEqual(await resultFor(a, 1, 2), { seq: 1, ok: false, code: "SEQ_CONFLICT" });
    assert.deepStrictEqual(readyFlags(a), [true, false], "the conflict changed nothing");
    sendReady(a, 1, true, rv);
    assert.deepStrictEqual(await resultFor(a, 1, 3), first, "the replay returns the cached result");
    assert.strictEqual(lobbyOf(a.room.roomId).seatOf(a.room.sessionId) !== undefined, true);
    await leave(t, a);
    await leave(t, b);
  });

  it("Ready after the start → MATCH_ALREADY_STARTED (cached under its seq)", async () => {
    const [a, b] = await startedMatch(t, secrets);
    const rv = rosterVersionOf(a);
    sendReady(a, 2, false, rv);
    const r = await resultFor(a, 2);
    assert.deepStrictEqual(r, { seq: 2, ok: false, code: "MATCH_ALREADY_STARTED" });
    sendReady(a, 2, false, rv);
    assert.deepStrictEqual(await resultFor(a, 2, 2), r);
    assert.strictEqual(lobbyOf(a.room.roomId).phase, "InProgress");
    assert.strictEqual(rosterVersionOf(a), rv, "rosterVersion frozen after the start");
    await leave(t, a);
    await closedWith(b);
  });

  it("D1-a over the wire: a JOIN resets a Ready player to Not Ready (rosterVersion +1); a LEAVE does too", async () => {
    const a = await join(t, secrets, { name: "Ana" });
    sendReady(a, 1, true, 1); // alone: allowed, cannot start
    assert.deepStrictEqual(await resultFor(a, 1), { seq: 1, ok: true });
    await waitFor("A Ready in the Schema", () => stateSeats(a)[0]?.ready === true);
    const b = await join(t, secrets, { name: "Bob" });
    await waitFor("A reset by the join", () => a.room.state.rosterVersion === 2 && stateSeats(a).length === 2);
    assert.deepStrictEqual(stateSeats(a).map((s) => s.ready), [false, false]);
    sendReady(a, 2, true, 2);
    await resultFor(a, 2);
    await waitFor("A Ready again", () => stateSeats(b)[0]?.ready === true);
    await leave(t, b);
    await waitFor("A reset by the leave", () => a.room.state.rosterVersion === 3);
    assert.deepStrictEqual(stateSeats(a), [{ seat: 0, displayName: "Ana", connected: true, ready: false }]);
    assert.deepStrictEqual(readyFlags(a), [false]);
    await leave(t, a);
  });

  it("an invalid set_ready payload is refused by Colyseus with close 4002 (a pre-start leave for the other player); nothing executed", async () => {
    const a = await join(t, secrets, { name: "Ana" });
    const b = await join(t, secrets, { name: "Bob" });
    a.room.send("set_ready", { seq: 1, ready: "yes", rosterVersion: 2 });
    assert.strictEqual(await closedWith(a), 4002);
    await waitFor("presence left to B", () => messagesOf(b, "presence").some((m) => m.status === "left"));
    assert.deepStrictEqual(results(a), [], "no command_result");
    assert.deepStrictEqual(lobbyOf(b.room.roomId).seats.map((s) => [s.seat, s.ready]), [[1, false]]);
    assert.ok(serverRoom(b.room.roomId));
    await leave(t, b);
  });
});
