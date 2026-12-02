/**
 * Normal match end, `Finished` and the linger (M2.4 decision E; AM-4; PQ-2; plan §2.6, §5.1
 * E-1 … E-6; decision I does not apply in `Finished`).
 *
 * Seeded engine; full matches played by two bots; `finishedLingerMs` = LINGER; a command cap
 * (`CAP`) above any full match so it can be reached in `Finished`; controllable `now` for the
 * resync limiter.
 */
import assert from "assert";
import { DotNetRandom } from "../../src/game/index.js";
import { bootTestServer, type TestServer } from "./support/server.js";
import { startBots, type Bot } from "./helpers/bot.js";
import {
  Secrets,
  closedWith,
  delay,
  installConsoleGuard,
  installSuiteHooks,
  join,
  lastSeqOf,
  listings,
  messagesOf,
  resultFor,
  sendAnnounce,
  sendPlay,
  sendReady,
  sendResync,
  serverRoom,
  startedMatch,
  waitFor,
  type Player,
} from "./helpers/harness.js";

const PORT = 2663;
const SEED = 4242;
const LINGER = 1_500;
const CAP = 600;

let nowMs = 9_000_000;

describe("integration/finished: match end, Finished phase and the linger (M2.4)", function () {
  this.timeout(30_000);
  let t: TestServer;
  const secrets = new Secrets();
  installConsoleGuard(secrets);
  installSuiteHooks(() => t);

  before(async () => {
    t = await bootTestServer({
      port: PORT,
      rngFactory: () => new DotNetRandom(SEED),
      now: () => nowMs,
      timings: { finishedLingerMs: LINGER },
      limits: { maxCommandsPerSeat: CAP },
    });
  });
  after(async () => { await t?.close(); });

  /** Plays a full match with two bots; resolves at the moment both received match_finished. */
  async function finishedMatch(): Promise<{ a: Player; b: Player; bots: Bot[]; finished: any; at: number; roomId: string }> {
    const [a, b] = await startedMatch(t, secrets);
    const bots = startBots([a, b], { announce: true });
    const [fa, fb] = await Promise.all(bots.map((x) => x.done));
    const at = Date.now();
    assert.deepStrictEqual(fa, fb);
    for (const x of bots) x.detach();
    return { a, b, bots, finished: fa, at, roomId: a.room.roomId };
  }

  async function resync(p: Player): Promise<any> {
    nowMs += 2_000;
    const n = messagesOf(p, "match_snapshot").length;
    sendResync(p, 0);
    await waitFor("resync reply", () => messagesOf(p, "match_snapshot").length > n);
    return messagesOf(p, "match_snapshot")[n];
  }

  it("E-1 / E-2 / E-3 / E-5: identical match_finished {normal}; Schema and snapshot phase Finished; reservations released at once (a finished player queues into a NEW room while still connected); never joinable; closed 4000 at the linger end and disposed", async () => {
    const { a, b, finished, at, roomId } = await finishedMatch();
    assert.strictEqual(finished.reason, "normal");
    for (const p of [a, b]) {
      assert.ok(!t.services.registry.has(p.guest.guestId), "reservation released on entering Finished");
      await waitFor("Schema phase Finished", () => p.room.state.phase === "Finished");
    }
    assert.strictEqual(serverRoom(roomId).lobby.phase, "Finished");
    const snap = await resync(a);
    assert.deepStrictEqual([snap.phase, snap.result], ["Finished", finished]);

    const listed = (await listings()).find((l) => l.roomId === roomId);
    assert.ok(listed && listed.locked === true, "the finished room is listed as locked");
    const a2 = await join(t, secrets, { guest: a.guest, name: "Ana" });
    assert.notStrictEqual(a2.room.roomId, roomId, "a finished player queues into a NEW room");
    assert.deepStrictEqual(a.leaveCodes, [], "while still connected to the finished room");
    const stranger = await join(t, secrets, { name: "Zed" });
    assert.notStrictEqual(stranger.room.roomId, roomId, "a stranger never enters the finished room");

    // E-2: resync near the end of the linger still answers with the result.
    await delay(Math.max(0, LINGER - 300 - (Date.now() - at)));
    const late = await resync(b);
    assert.deepStrictEqual([late.phase, late.result], ["Finished", finished]);
    for (const p of [a, b]) assert.strictEqual(await closedWith(p, LINGER + 2_000), 4000);
    const lingered = Date.now() - at;
    assert.ok(lingered >= LINGER - 100 && lingered < LINGER + 800, `closed at the linger end (${lingered} ms)`);
    await waitFor("disposed", () => serverRoom(roomId) === undefined);
    for (const p of [a, b]) assert.strictEqual(messagesOf(p, "match_finished").length, 1, "exactly one match_finished");
    await a2.room.leave();
    await stranger.room.leave();
  });

  it("E-4: in Finished, play_card/announce → cached MATCH_NOT_ACTIVE; a replay of an earlier accepted seq still replays; set_ready → MATCH_ALREADY_STARTED; nothing else is sent", async () => {
    const { a, b, bots } = await finishedMatch();
    const botA = bots[0];
    const seq = botA.nextSeq;
    const counts = [messagesOf(a, "match_events").length, messagesOf(b, "match_events").length];
    sendPlay(a, seq, 0);
    const r1 = await resultFor(a, seq);
    assert.deepStrictEqual(r1, { seq, ok: false, code: "MATCH_NOT_ACTIVE" });
    sendPlay(a, seq, 0);
    assert.strictEqual(JSON.stringify(await resultFor(a, seq, 2)), JSON.stringify(r1), "cached");
    sendAnnounce(a, seq + 1, 1);
    assert.deepStrictEqual(await resultFor(a, seq + 1), { seq: seq + 1, ok: false, code: "MATCH_NOT_ACTIVE" });
    const firstPlay = botA.sent.find((c) => c.type === "play_card");
    const original = messagesOf(a, "command_result").find((r) => r.seq === firstPlay.seq);
    a.room.send("play_card", firstPlay.payload);
    assert.strictEqual(JSON.stringify(await resultFor(a, firstPlay.seq, 2)), JSON.stringify(original), "an accepted seq replays its stored result");
    sendReady(a, seq + 2, true, 2);
    assert.deepStrictEqual(await resultFor(a, seq + 2), { seq: seq + 2, ok: false, code: "MATCH_ALREADY_STARTED" });
    await delay(150);
    assert.deepStrictEqual([messagesOf(a, "match_events").length, messagesOf(b, "match_events").length], counts, "no events");
    for (const p of [a, b]) {
      assert.strictEqual(messagesOf(p, "match_finished").length, 1);
      const types = p.inbox.map((m) => m.type);
      assert.ok(!types.slice(types.indexOf("match_finished")).includes("turn_options"), "no turn_options after match_finished");
    }
  });

  it("E-4 / decision I: in Finished the command limit and a malformed message (4002) do not abort; the other seat gets presence{left}, keeps resync, and no second match_finished", async () => {
    const { a, b, bots, finished } = await finishedMatch();
    let seq = bots[0].nextSeq;
    for (; seq <= CAP; seq++) sendPlay(a, seq, 0); // each consumes a seq (cached MATCH_NOT_ACTIVE)
    await resultFor(a, CAP);
    assert.strictEqual(lastSeqOf(a), CAP);
    sendPlay(a, CAP + 1, 0);
    assert.deepStrictEqual(await resultFor(a, CAP + 1), { seq: CAP + 1, ok: false, code: "COMMAND_LIMIT" });
    await delay(150);
    assert.deepStrictEqual(a.leaveCodes, [], "COMMAND_LIMIT in Finished removes nobody");
    assert.strictEqual(messagesOf(b, "match_finished").length, 1);

    a.room.send("play_card", { seq: CAP + 2 }); // malformed: no cardId
    assert.strictEqual(await closedWith(a), 4002);
    await waitFor("presence left", () => messagesOf(b, "presence").some((m) => m.status === "left"));
    assert.deepStrictEqual(messagesOf(b, "presence").filter((m) => m.status === "left"), [{ seat: 0, status: "left" }]);
    await delay(150);
    assert.strictEqual(messagesOf(b, "match_finished").length, 1, "no abandoned match_finished");
    assert.deepStrictEqual(b.leaveCodes, [], "the other seat stays");
    const snap = await resync(b);
    assert.deepStrictEqual(snap.result, finished, "the recorded result is unchanged");
  });

  it("AM-4: a departure during the linger → presence{left} only; when both have left the room is disposed at once (before the linger end)", async () => {
    const { a, b, at, roomId } = await finishedMatch();
    await a.room.leave();
    await waitFor("presence left", () => messagesOf(b, "presence").some((m) => m.status === "left"));
    assert.strictEqual(messagesOf(b, "match_finished").length, 1);
    assert.ok(await resync(b), "resync still answered");
    b.room.send("no_such_message", {}); // an unknown type in Finished: closes the sender only, no abort
    assert.strictEqual(await closedWith(b), 4002);
    await waitFor("disposed", () => serverRoom(roomId) === undefined);
    assert.ok(Date.now() - at < LINGER, "disposed before the linger end");
    assert.strictEqual(messagesOf(b, "match_finished").length, 1);
  });
});
