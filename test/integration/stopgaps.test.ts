/**
 * Retained M2.3 stopgaps in REAL played matches (M2.4 decision I — TEMPORARY pending M2.5; plan
 * §5.1 I-2, I-3): departure, malformed message, unknown type and COMMAND_LIMIT abort an
 * `InProgress` match; none of them aborts in `Finished`.
 *
 * Seeded engine, bots for the plays, `maxCommandsPerSeat` = CAP (above a full match, so it can be
 * reached on purpose with rejected commands).
 */
import assert from "assert";
import { DotNetRandom } from "../../src/game/index.js";
import { bootTestServer, type TestServer } from "./support/server.js";
import { Bot, startBots, type PlayBudget } from "./helpers/bot.js";
import {
  Secrets,
  closedWith,
  delay,
  installConsoleGuard,
  installSuiteHooks,
  lastSeqOf,
  listings,
  messagesOf,
  resultFor,
  sendAnnounce,
  sendPlay,
  sendResync,
  serverGame,
  serverRoom,
  startedMatch,
  waitFor,
  type Player,
} from "./helpers/harness.js";

const PORT = 2666;
const SEED = 4242;
const CAP = 600;
const PLAYS = 5;

describe("integration/stopgaps: decision I in real played matches (M2.4)", function () {
  this.timeout(30_000);
  let t: TestServer;
  const secrets = new Secrets();
  installConsoleGuard(secrets);
  installSuiteHooks(() => t);

  before(async () => {
    t = await bootTestServer({ port: PORT, rngFactory: () => new DotNetRandom(SEED), limits: { maxCommandsPerSeat: CAP } });
  });
  after(async () => { await t?.close(); });

  /** A started match after PLAYS real plays; the bots are detached. */
  async function playedMatch(): Promise<{ a: Player; b: Player; bots: Bot[]; roomId: string }> {
    const [a, b] = await startedMatch(t, secrets);
    const budget: PlayBudget = { remaining: PLAYS };
    const bots = startBots([a, b], { budget });
    await waitFor("plays done", () => budget.remaining === 0 && bots.every((x) => x.idle) && messagesOf(a, "match_events").length === 1 + PLAYS);
    await delay(20);
    for (const x of bots) x.detach();
    assert.strictEqual(serverRoom(a.room.roomId).lobby.phase, "InProgress");
    return { a, b, bots, roomId: a.room.roomId };
  }

  async function assertAbortedFor(remaining: Player[], roomId: string, lastToSeq: number): Promise<void> {
    for (const p of remaining) {
      assert.strictEqual(await closedWith(p), 4000);
      const f = messagesOf(p, "match_finished");
      assert.strictEqual(f.length, 1);
      assert.deepStrictEqual([f[0].reason, f[0].winnerSeat, f[0].finalEventSeq], ["abandoned", -1, lastToSeq]);
      assert.strictEqual(f[0].scores.length, 2);
    }
    await waitFor("disposed", () => serverRoom(roomId) === undefined);
    assert.strictEqual(t.services.registry.size, 0, "registry released");
    assert.ok(!(await listings()).some((l) => l.roomId === roomId));
  }

  const lastToSeq = (p: Player) => messagesOf(p, "match_events").at(-1).toSeq;

  it("I-2: a consented leave in the middle of a played match aborts it for the remaining seat", async () => {
    const { a, b, roomId } = await playedMatch();
    const last = lastToSeq(b);
    await a.room.leave();
    await assertAbortedFor([b], roomId, last);
    assert.deepStrictEqual(messagesOf(a, "match_finished"), []);
  });

  it("I-2: a drop in the middle of a played match aborts it for the remaining seat", async () => {
    const { a, b, roomId } = await playedMatch();
    const last = lastToSeq(b);
    a.room.reconnection.enabled = false;
    await a.room.leave(false);
    await assertAbortedFor([b], roomId, last);
  });

  for (const [label, payload] of [["missing cardId", { seq: 50 }], ["cardId 99", { seq: 50, cardId: 99 }], ["seq 0", { seq: 0, cardId: 1 }]] as const) {
    it(`I-2: a malformed play_card (${label}) closes the sender with 4002 and aborts the match for the other seat`, async () => {
      const { a, b, roomId } = await playedMatch();
      const last = lastToSeq(b);
      a.room.send("play_card", payload);
      assert.strictEqual(await closedWith(a), 4002);
      await assertAbortedFor([b], roomId, last);
    });
  }

  it("I-2: an unknown message type closes the sender with 4002 and aborts the match for the other seat", async () => {
    const { a, b, roomId } = await playedMatch();
    const last = lastToSeq(b);
    b.room.send("no_such_message", { x: 1 });
    assert.strictEqual(await closedWith(b), 4002);
    await assertAbortedFor([a], roomId, last);
  });

  it("I-2 / Q-6: COMMAND_LIMIT after real plays aborts the match for BOTH seats", async () => {
    const { a, b, bots, roomId } = await playedMatch();
    const last = lastToSeq(a);
    const game = serverGame(roomId);
    const offSeat = game.currentPlayer === 0 ? 1 : 0;
    const off = offSeat === 0 ? a : b;
    const offBot = bots[offSeat];
    for (let seq = offBot.nextSeq; seq <= CAP; seq++) sendPlay(off, seq, 0); // NOT_YOUR_TURN: consumes a seq each
    await resultFor(off, CAP);
    assert.strictEqual(lastSeqOf(off), CAP);
    sendPlay(off, CAP + 1, 0);
    assert.deepStrictEqual(await resultFor(off, CAP + 1), { seq: CAP + 1, ok: false, code: "COMMAND_LIMIT" });
    await assertAbortedFor([a, b], roomId, last);
  });

  it("I-3: in Finished none of COMMAND_LIMIT, a malformed play_card, a departure or an unknown type aborts or changes the result", async () => {
    const [a, b] = await startedMatch(t, secrets);
    const bots = startBots([a, b], { announce: true });
    const finished = await bots[0].done;
    await bots[1].done;
    for (const x of bots) x.detach();
    const roomId = a.room.roomId;
    assert.strictEqual(finished.reason, "normal");

    for (let seq = bots[0].nextSeq; seq <= CAP; seq++) sendPlay(a, seq, 0); // MATCH_NOT_ACTIVE: consumes a seq each
    await resultFor(a, CAP);
    sendPlay(a, CAP + 1, 0);
    assert.deepStrictEqual(await resultFor(a, CAP + 1), { seq: CAP + 1, ok: false, code: "COMMAND_LIMIT" });
    await delay(100);
    assert.deepStrictEqual([a.leaveCodes, b.leaveCodes], [[], []], "COMMAND_LIMIT: no abort");

    a.room.send("play_card", { seq: CAP + 2, cardId: 99 });
    assert.strictEqual(await closedWith(a), 4002);
    await waitFor("presence left", () => messagesOf(b, "presence").some((m) => m.status === "left"));
    const n = messagesOf(b, "match_snapshot").length;
    sendResync(b, 0);
    await waitFor("resync", () => messagesOf(b, "match_snapshot").length === n + 1);
    assert.deepStrictEqual(messagesOf(b, "match_snapshot")[n].result, finished, "the result is unchanged");

    b.room.send("no_such_message", {});
    assert.strictEqual(await closedWith(b), 4002);
    await waitFor("disposed (no seat left)", () => serverRoom(roomId) === undefined);
    for (const p of [a, b]) {
      assert.strictEqual(messagesOf(p, "match_finished").length, 1, "exactly one match_finished");
      assert.strictEqual(messagesOf(p, "match_finished")[0].reason, "normal");
    }
  });
  /**
   * PQ-1 (engine fault): the live engine of the room is patched (test-only) to throw. Expected:
   * cached INTERNAL_ERROR to the sender first, then the decision-6 abort for BOTH seats.
   */
  async function assertFaultAbort(a: Player, b: Player, sender: Player, seq: number, send: () => void): Promise<void> {
    const roomId = a.room.roomId;
    const room = serverRoom(roomId);
    const log = room.lobby.seatOf(sender.room.sessionId).commandLog; // seats are removed by the abort
    const lastBefore = log.lastSeq;
    const finalEventSeq = room.lobby.lastEventSeq;
    const marks = [a.inbox.length, b.inbox.length];
    send();
    assert.deepStrictEqual(await resultFor(sender, seq), { seq, ok: false, code: "INTERNAL_ERROR" });
    for (const p of [a, b]) assert.strictEqual(await closedWith(p), 4000, "closed with 4000");
    assert.strictEqual(log.lastSeq, lastBefore + 1, "the failed seq was consumed (and cached)");
    for (const [i, p] of [a, b].entries()) {
      const types = p.inbox.slice(marks[i]).map((m) => m.type);
      assert.ok(!types.includes("match_events") && !types.includes("turn_options"), `no events/options for the failed command: ${types}`);
      const f = messagesOf(p, "match_finished");
      assert.strictEqual(f.length, 1, "exactly one match_finished");
      assert.deepStrictEqual([f[0].reason, f[0].winnerSeat, f[0].finalEventSeq], ["abandoned", -1, finalEventSeq]);
      assert.strictEqual(f[0].scores.length, 2);
      if (p === sender) {
        assert.ok(types.indexOf("command_result") < types.indexOf("match_finished"), "INTERNAL_ERROR before match_finished");
      }
    }
    assert.strictEqual(finalEventSeq, lastToSeq(a), "finalEventSeq = the last delivered event seq");
    await waitFor("disposed", () => serverRoom(roomId) === undefined);
    assert.strictEqual(t.services.registry.size, 0, "registry empty");
    assert.ok(!(await listings()).some((l) => l.roomId === roomId), "room gone");
  }

  it("PQ-1: an engine fault on play_card → cached INTERNAL_ERROR to the sender, then match_finished {abandoned} to BOTH seats, close 4000, registry empty, room gone", async () => {
    const { a, b, bots, roomId } = await playedMatch();
    const game = serverGame(roomId);
    const seat = game.currentPlayer;
    const sender = seat === 0 ? a : b;
    const seq = bots[seat].nextSeq;
    const card = game.getLegalCards(seat)[0];
    const id = card.suit * 10 + [1, 2, 3, 4, 5, 6, 7, 10, 11, 12].indexOf(card.rank);
    game.playCard = () => { throw new Error("injected engine fault"); }; // test-only, on the live instance
    await assertFaultAbort(a, b, sender, seq, () => sendPlay(sender, seq, id));
  });

  it("PQ-1: an engine fault on announce → cached INTERNAL_ERROR to the sender, then the same abort for both seats", async () => {
    const { a, b, bots, roomId } = await playedMatch();
    const game = serverGame(roomId);
    const seat = 1 - game.currentPlayer; // the off-turn seat may announce
    const sender = seat === 0 ? a : b;
    const seq = bots[seat].nextSeq;
    const rank = game.getHand(seat)[0].rank;
    game.getAnnounceableRanks = (s: number) => (s === seat ? [rank] : []); // test-only: let the rank pass the rule check
    game.announce = () => { throw new Error("injected engine fault"); };
    await assertFaultAbort(a, b, sender, seq, () => sendAnnounce(sender, seq, rank));
  });
});
