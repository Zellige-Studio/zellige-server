/**
 * Command limit (Q-6 after the start, Q-6a before it; plan §3.6, §5.1 rows Q-6 / Q-6a, the
 * integration rows of the Q-6a table L-2 … L-12).
 *
 * A small injected cap: `maxCommandsPerSeat: 3` (production: 2000). Waiting TTL `WT` = 3000 ms
 * (L-8); the Ready timeout is far beyond every wait.
 *
 * Before the start, the offender A spends its three seqs on `ready:false` (accepted, no change),
 * so nothing starts; the fourth seq is over the limit.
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
  lobbyOf,
  messagesOf,
  resultFor,
  results,
  rosterVersionOf,
  sendReady,
  serverRoom,
  startedMatch,
  stateSeats,
  typesOf,
  waitFor,
  type Player,
} from "./helpers/harness.js";

const PORT = 2643;
const CAP = 3;
const WT = 3000;
const SLACK = 400;

describe("integration/commandLimit: Q-6 and Q-6a with a small injected cap (Work Stage 2)", function () {
  this.timeout(30_000);
  let t: TestServer;
  const secrets = new Secrets();
  installConsoleGuard(secrets);
  installSuiteHooks(() => t);

  before(async () => {
    t = await bootTestServer({ port: PORT, limits: { maxCommandsPerSeat: CAP }, timings: { waitingTtlMs: WT, readyTimeoutMs: 60_000 } });
  });
  after(async () => { await t?.close(); });

  const reservationOf = (p: Player) => t.services.registry.snapshot().find((e) => e.guestId === p.guest.guestId)?.reservationId;

  /** A uses seqs 1..CAP on `ready:false` with the current rosterVersion (accepted; no start). */
  async function exhaust(a: Player): Promise<any[]> {
    const out = [];
    for (let seq = 1; seq <= CAP; seq++) {
      sendReady(a, seq, false, rosterVersionOf(a));
      out.push(await resultFor(a, seq));
    }
    for (const r of out) assert.strictEqual(r.ok, true);
    return out;
  }

  it("Q-6 after the start: a new seq at the cap gets COMMAND_LIMIT (not executed, not cached); earlier seqs replay identically; abort to EVERY seat, close 4000, registry empty, room disposed", async () => {
    const [a, b] = await startedMatch(t, secrets); // seq 1 each
    const roomId = a.room.roomId;
    sendReady(a, 2, true, rosterVersionOf(a));
    sendReady(a, 3, true, rosterVersionOf(a));
    const r2 = await resultFor(a, 2);
    const r3 = await resultFor(a, 3);
    assert.deepStrictEqual([r2.code, r3.code], ["MATCH_ALREADY_STARTED", "MATCH_ALREADY_STARTED"]);
    const first = results(a).find((r) => r.seq === 1);
    for (const [seq, cached] of [[1, first], [2, r2], [3, r3]] as const) {
      sendReady(a, seq, true, seq === 1 ? 2 : rosterVersionOf(a));
      assert.deepStrictEqual(await resultFor(a, seq, 2), cached, `seq ${seq} replays identically at the cap`);
    }
    const eventSeq = lobbyOf(roomId).lastEventSeq;
    sendReady(a, 4, true, rosterVersionOf(a));
    assert.deepStrictEqual(await resultFor(a, 4), { seq: 4, ok: false, code: "COMMAND_LIMIT" });
    for (const p of [a, b]) {
      assert.strictEqual(await closedWith(p), 4000);
      const finished = messagesOf(p, "match_finished");
      assert.strictEqual(finished.length, 1, "match_finished to every seat (the offender too)");
      assert.deepStrictEqual([finished[0].reason, finished[0].winnerSeat, finished[0].finalEventSeq], ["abandoned", -1, eventSeq]);
    }
    const order = typesOf(a).filter((x) => x === "command_result" || x === "match_finished" || x === "(leave)").slice(-3);
    assert.deepStrictEqual(order, ["command_result", "match_finished", "(leave)"], "COMMAND_LIMIT, then match_finished, then close");
    await waitFor("disposed", () => serverRoom(roomId) === undefined);
    assert.strictEqual(t.services.registry.size, 0);
  });

  it("Q-6a L-2 … L-6, L-8, L-9: before the start only the offender is removed — the other keeps seat/name/connection and reservation, reset to Not Ready, rosterVersion +1 once, presence{left}; offender gets COMMAND_LIMIT then 4000; waiting TTL restarts from the removal; priority and metadata kept", async () => {
    const a = await join(t, secrets, { name: "Ana" }); // offender, seat 0
    const b = await join(t, secrets, { name: "Bob" }); // seat 1
    const r1 = a.room.roomId;
    const room = serverRoom(r1);
    const metadata = { ...room.metadata };
    sendReady(b, 1, true, rosterVersionOf(b));
    await resultFor(b, 1);
    await waitFor("B Ready in A's Schema", () => stateSeats(a)[1]?.ready === true);
    const c = await join(t, secrets, { name: "Cleo" }); // R2, newer (R1 is full)
    assert.notStrictEqual(c.room.roomId, r1);
    const reservationB = reservationOf(b);
    await exhaust(a);
    const rv = rosterVersionOf(a);
    const fired = (async () => { await waitFor("B timeout", () => messagesOf(b, "matchmaking_timeout").length === 1, 20_000); return Date.now(); })();

    const removedAt = Date.now();
    sendReady(a, CAP + 1, false, rv);
    assert.deepStrictEqual(await resultFor(a, CAP + 1), { seq: CAP + 1, ok: false, code: "COMMAND_LIMIT" });
    assert.strictEqual(await closedWith(a), 4000, "L-6: the offender is closed with 4000");
    const orderA = typesOf(a).filter((x) => x === "command_result" || x === "(leave)").slice(-2);
    assert.deepStrictEqual(orderA, ["command_result", "(leave)"], "L-6: COMMAND_LIMIT before the close");
    await waitFor("presence to B", () => messagesOf(b, "presence").some((m) => m.status === "left"));
    assert.deepStrictEqual(messagesOf(b, "presence").filter((m) => m.status === "left"), [{ seat: 0, status: "left" }], "L-6");

    const lobby = lobbyOf(r1);
    assert.deepStrictEqual(lobby.seats.map((s) => [s.seat, s.displayName, s.connected, s.sessionId]), [[1, "Bob", true, b.room.sessionId]], "L-2");
    assert.deepStrictEqual(b.leaveCodes, [], "L-2: B stays connected");
    assert.strictEqual(reservationOf(b), reservationB, "L-3: B's reservation intact");
    assert.strictEqual(reservationOf(a), undefined, "L-3: A's reservation released");
    assert.strictEqual(lobby.rosterVersion, rv + 1, "L-4: exactly one roster change");
    assert.strictEqual(lobby.seatOf(b.room.sessionId).ready, false, "L-5: B reset to Not Ready");
    await waitFor("B Schema", () => b.room.state.rosterVersion === rv + 1);
    assert.deepStrictEqual(stateSeats(b), [{ seat: 1, displayName: "Bob", connected: true, ready: false }]);

    // L-9: metadata and creationSeq unchanged, unlocked, priority kept (R1 before the newer R2).
    assert.deepStrictEqual({ ...room.metadata }, metadata);
    assert.strictEqual(room.locked, false);
    const listed = (await listings()).find((l) => l.roomId === r1);
    assert.deepStrictEqual([listed.locked, listed.metadata.creationSeq], [false, metadata.creationSeq]);

    // L-8: the waiting TTL restarts from the removal (B is alone in R1 now).
    const at = await fired;
    assert.ok(at - removedAt >= WT - 50 && at - removedAt < WT + SLACK, `waiting TTL from the removal (${at - removedAt} ms)`);
    assert.strictEqual(await closedWith(b), 4000);
    assert.strictEqual(await closedWith(c), 4000, "R2 expired too (it was created later)");
  });

  it("Q-6a L-9 (priority) + L-10: a replacement joins the same room through joinOrCreate before the newer room; both Ready → the match starts", async () => {
    const a = await join(t, secrets, { name: "Ana" });
    const b = await join(t, secrets, { name: "Bob" });
    const r1 = a.room.roomId;
    const c = await join(t, secrets, { name: "Cleo" }); // R2, newer
    await exhaust(a);
    sendReady(a, CAP + 1, false, rosterVersionOf(a));
    await closedWith(a);
    await waitFor("A removed", () => lobbyOf(r1).seats.length === 1);
    const d = await join(t, secrets, { name: "Dan" });
    assert.strictEqual(d.room.roomId, r1, "L-9/L-10: the older room R1 is refilled first");
    const rv = rosterVersionOf(b);
    sendReady(b, 1, true, rv);
    await resultFor(b, 1);
    sendReady(d, 1, true, rv);
    for (const p of [b, d]) await waitFor("started", () => messagesOf(p, "match_events").length === 1);
    assert.strictEqual(lobbyOf(r1).phase, "InProgress", "L-10: the match starts");
    await b.room.leave();
    await closedWith(d);
    await leave(t, c);
  });

  it("Q-6a L-11: repeated handling is idempotent — a second over-limit message before the close and the offender's later onLeave/onDrop remove no one else; one version bump; a stale release never removes the offender's newer entry", async () => {
    const a = await join(t, secrets, { name: "Ana" });
    const b = await join(t, secrets, { name: "Bob" });
    const r1 = a.room.roomId;
    const room = serverRoom(r1);
    const departures: string[] = [];
    for (const m of ["onDrop", "onLeave"]) {
      const original = room[m];
      room[m] = function (client: any, ...args: unknown[]) {
        departures.push(`${m}:${client.sessionId === a.room.sessionId ? "A" : "other"}`);
        return original.call(this, client, ...args);
      };
    }
    await exhaust(a);
    const rv = rosterVersionOf(a);
    const reservationB = reservationOf(b);
    const oldReservationA = reservationOf(a);
    sendReady(a, CAP + 1, false, rv);
    sendReady(a, CAP + 2, false, rv); // a second over-limit message in the same burst
    assert.strictEqual(await closedWith(a), 4000);
    await delay(150);
    assert.ok(departures.some((d) => d.endsWith(":A")), "the offender's own departure hook ran");
    assert.ok(!departures.some((d) => d.endsWith(":other")), "nobody else departed");
    const limitResults = results(a).filter((r) => r.code === "COMMAND_LIMIT");
    assert.ok(limitResults.length >= 1 && limitResults.length <= 2);
    assert.strictEqual(rosterVersionOf(b), rv + 1, "exactly one version bump");
    assert.deepStrictEqual(lobbyOf(r1).seats.map((s) => s.seat), [1]);
    assert.strictEqual(reservationOf(b), reservationB, "B's reservation intact");
    assert.deepStrictEqual(messagesOf(b, "presence").filter((m) => m.status === "left").length, 1, "one presence{left}");

    // The offender rejoins (fresh token); a stale release with its old reservation is a no-op.
    const a2 = await join(t, secrets, { guest: a.guest });
    const newReservationA = reservationOf(a2);
    assert.notStrictEqual(newReservationA, oldReservationA);
    assert.strictEqual(t.services.registry.release(a.guest.guestId, oldReservationA), false);
    assert.strictEqual(reservationOf(a2), newReservationA);
    await leave(t, a2);
    await leave(t, b);
  });

  it("Q-6a L-12: the sole player at the limit is removed and the empty room is disposed; registry empty", async () => {
    const a = await join(t, secrets, { name: "Ana" });
    const roomId = a.room.roomId;
    await exhaust(a);
    sendReady(a, CAP + 1, false, rosterVersionOf(a));
    assert.deepStrictEqual(await resultFor(a, CAP + 1), { seq: CAP + 1, ok: false, code: "COMMAND_LIMIT" });
    assert.strictEqual(await closedWith(a), 4000);
    await waitFor("disposed", () => serverRoom(roomId) === undefined);
    assert.strictEqual(t.services.registry.size, 0);
    assert.deepStrictEqual(await listings(), []);
  });
});
