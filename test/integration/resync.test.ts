/**
 * `resync` (M2.4 decision F; AM-6; plan §2.5, §5.1 F-1 … F-6).
 *
 * Controllable monotonic `now` for the per-seat limiters (the resync limiter answers one `resync`
 * per 2000 ms); inactivity abort shortened to `INACTIVITY` ms for F-6; seeded engine.
 */
import assert from "assert";
import { DotNetRandom, cardId } from "../../src/game/index.js";
import { bootTestServer, type TestServer } from "./support/server.js";
import { startBots } from "./helpers/bot.js";
import {
  Secrets,
  delay,
  installConsoleGuard,
  installSuiteHooks,
  join,
  lastSeqOf,
  messagesOf,
  resultFor,
  results,
  rosterVersionOf,
  sendPlay,
  sendResync,
  serverGame,
  serverHand,
  serverRoom,
  startedMatch,
  stateSeats,
  waitFor,
  type Player,
} from "./helpers/harness.js";

const PORT = 2662;
const SEED = 4242;
const INACTIVITY = 4_000;
const QUIET = 200;

let nowMs = 5_000_000;

describe("integration/resync: decision F over the wire (M2.4)", function () {
  this.timeout(30_000);
  let t: TestServer;
  const secrets = new Secrets();
  installConsoleGuard(secrets);
  installSuiteHooks(() => t);

  before(async () => {
    t = await bootTestServer({ port: PORT, rngFactory: () => new DotNetRandom(SEED), now: () => nowMs, timings: { inactivityAbortMs: INACTIVITY } });
  });
  after(async () => { await t?.close(); });

  const snapshots = (p: Player) => messagesOf(p, "match_snapshot");

  /** Sends `resync` (after advancing the limiter clock by `advance`) and returns the reply or null. */
  async function resync(p: Player, lastEventSeq = 0, advance = 2_000): Promise<any | null> {
    nowMs += advance;
    const n = snapshots(p).length;
    sendResync(p, lastEventSeq);
    try {
      await waitFor("resync reply", () => snapshots(p).length > n, QUIET * 4);
    } catch {
      return null;
    }
    return snapshots(p)[n];
  }

  async function playOnTurn(a: Player, b: Player, seqs: Map<Player, number>): Promise<void> {
    const game = serverGame(a.room.roomId);
    const p = game.currentPlayer === 0 ? a : b;
    const seq = seqs.get(p);
    sendPlay(p, seq, serverHand(a.room.roomId, game.currentPlayer)[0]);
    assert.strictEqual((await resultFor(p, seq)).ok, true);
    seqs.set(p, seq + 1);
  }

  it("F-1: resync in Waiting → no reply at all, still connected, roster and Schema unchanged, nothing consumed", async () => {
    const a = await join(t, secrets, { name: "Ana" });
    const b = await join(t, secrets, { name: "Bob" });
    await waitFor("schema", () => stateSeats(a).length === 2);
    const schema = JSON.stringify(a.room.state.toJSON());
    const rv = rosterVersionOf(a);
    const n = a.inbox.length;
    sendResync(a, 0);
    sendResync(a, 99);
    await delay(QUIET * 2);
    assert.strictEqual(a.inbox.length, n, "no reply of any kind");
    assert.deepStrictEqual([a.leaveCodes, b.leaveCodes], [[], []], "still connected");
    assert.strictEqual(rosterVersionOf(a), rv);
    assert.strictEqual(JSON.stringify(a.room.state.toJSON()), schema);
    assert.strictEqual(lastSeqOf(a), 0);
    assert.deepStrictEqual(messagesOf(b, "presence"), [], "the other seat saw nothing");
  });

  it("F-2 / F-6: resync in InProgress → the sender's snapshot equals the server truth (hand, table, scores, yourLastSeq, eventSeq, legalCardIds); lastEventSeq 0 / equal / huge give the same reply; no command_result, no seq used", async () => {
    const [a, b] = await startedMatch(t, secrets);
    const seqs = new Map<Player, number>([[a, 2], [b, 2]]);
    for (let i = 0; i < 3; i++) await playOnTurn(a, b, seqs);
    await delay(50);
    const roomId = a.room.roomId;
    const room = serverRoom(roomId);
    const game = serverGame(roomId);
    for (const [seat, p] of [a, b].entries()) {
      const lastSeq = lastSeqOf(p);
      const resultsBefore = results(p).length;
      const snap = await resync(p, 0);
      assert.ok(snap, "answered");
      assert.deepStrictEqual(snap, JSON.parse(JSON.stringify(room.gameplay.snapshotFor(seat))), "equals the server's own snapshot for that seat");
      assert.deepStrictEqual(snap.yourHand, serverHand(roomId, seat));
      assert.deepStrictEqual(snap.table, game.table.map(cardId));
      assert.deepStrictEqual(snap.scores, [game.getScore(0), game.getScore(1)]);
      assert.strictEqual(snap.yourLastSeq, lastSeq, "yourLastSeq = CommandLog.lastSeq");
      assert.strictEqual(snap.eventSeq, room.lobby.lastEventSeq);
      assert.deepStrictEqual(snap.legalCardIds, game.getLegalCards(seat).map(cardId));
      assert.strictEqual(snap.phase, "InProgress");
      assert.strictEqual(snap.yourSeat, seat);
      assert.deepStrictEqual(await resync(p, snap.eventSeq), snap, "lastEventSeq equal: same snapshot");
      assert.deepStrictEqual(await resync(p, 1e9), snap, "lastEventSeq larger than the server's: same snapshot");
      assert.strictEqual(results(p).length, resultsBefore, "no command_result");
      assert.strictEqual(lastSeqOf(p), lastSeq, "no seq consumed (not counted by the cap)");
    }
  });

  it("F-4: the other seat's snapshot never contains your hand", async () => {
    const [a, b] = await startedMatch(t, secrets);
    const roomId = a.room.roomId;
    const sb = await resync(b, 0);
    const sa = await resync(a, 0);
    const cardsIn = (s: any): number[] => [...s.table, ...s.yourHand, ...s.legalCardIds, ...Object.keys(s.capturePreviews).map(Number), ...Object.values<number[]>(s.capturePreviews).flat()];
    for (const id of serverHand(roomId, 0)) assert.ok(!cardsIn(sb).includes(id), "b never sees a's cards");
    for (const id of serverHand(roomId, 1)) assert.ok(!cardsIn(sa).includes(id), "a never sees b's cards");
    assert.deepStrictEqual(sb.handCounts, [serverHand(roomId, 0).length, serverHand(roomId, 1).length], "counts only");
  });

  it("F-5 / AM-6: one answered resync per 2000 ms per seat; refused ones get no reply and do not move the window; seats are independent", async () => {
    const [a, b] = await startedMatch(t, secrets);
    assert.ok(await resync(a, 0, 10_000), "T: answered");
    assert.strictEqual(await resync(a, 0, 1_500), null, "T+1500: ignored");
    assert.strictEqual(await resync(a, 0, 499), null, "T+1999: ignored");
    assert.ok(await resync(b, 0, 0), "the other seat is independent");
    assert.ok(await resync(a, 0, 1), "T+2000: answered (refused calls did not move the window)");
    assert.strictEqual(await resync(a, 0, 1), null, "T+2001: ignored again");
    assert.deepStrictEqual(a.leaveCodes, [], "never disconnected");
  });

  it("F-3: in Finished the resync snapshot carries result equal to match_finished, phase Finished", async () => {
    const [a, b] = await startedMatch(t, secrets);
    const bots = startBots([a, b], { announce: true });
    const finished = await bots[0].done;
    await bots[1].done;
    for (const p of [a, b]) {
      const snap = await resync(p, 0);
      assert.ok(snap);
      assert.strictEqual(snap.phase, "Finished");
      assert.deepStrictEqual(snap.result, finished);
      assert.strictEqual(snap.eventSeq, finished.finalEventSeq);
    }
  });

  it("F-6: resync does not restart the inactivity timer (abort one INACTIVITY after the start, despite resyncs)", async () => {
    const [a, b] = await startedMatch(t, secrets);
    const started = Date.now();
    for (let i = 0; i < 3; i++) {
      await delay(INACTIVITY / 4);
      assert.ok(await resync(a, 0), "answered");
    }
    await waitFor("abort", () => messagesOf(b, "match_finished").length === 1, INACTIVITY * 2);
    const at = Date.now() - started;
    assert.ok(at >= INACTIVITY - 50, `not before the deadline (${at} ms)`);
    assert.ok(at < INACTIVITY + 700, `the abort came one INACTIVITY after the start (${at} ms), not after the last resync`);
    assert.deepStrictEqual([messagesOf(a, "match_finished")[0].reason, messagesOf(a, "match_finished")[0].winnerSeat], ["abandoned", -1]);
  });
});
