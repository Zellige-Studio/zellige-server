/**
 * Inactivity abort (M2.4 decision A — TEMPORARY pending M2.7; AM-1, AM-2; plan §2.7, §5.1
 * A-1 … A-5).
 *
 * `inactivityAbortMs` = INACT. Seeded engine. The limiter clock `now` runs 10 000× faster than real
 * time (so the bucket never empties during normal play) unless a test freezes it to provoke
 * `RATE_LIMITED`. Deadlines are asserted with generous margins and explicit waits on events.
 */
import assert from "assert";
import { DotNetRandom, RondaGame, type StartMatchOptions } from "../../src/game/index.js";
import { RULESET_V1 } from "../../src/protocol/version.js";
import { bootTestServer, type TestServer } from "./support/server.js";
import { Bot, type PlayBudget } from "./helpers/bot.js";
import {
  Secrets,
  closedWith,
  delay,
  installConsoleGuard,
  installSuiteHooks,
  join,
  listings,
  messagesOf,
  onAny,
  resultFor,
  sendAnnounce,
  sendPlay,
  sendReady,
  sendResync,
  serverGame,
  serverHand,
  serverRoom,
  startedMatch,
  waitFor,
  type Player,
} from "./helpers/harness.js";
import { COPAS, OROS, scriptedStart } from "./helpers/scripts.js";

const PORT = 2664;
const SEED = 4242;
const INACT = 1_500;
/** Deadline tolerance: never earlier than this before, never later than this after. */
const EARLY = 60;
const LATE = 600;

let script: StartMatchOptions = {};
let frozenAt: number | null = null;
const now = (): number => frozenAt ?? performance.now() * 10_000;

/** Plays of the full seeded match with "first legal card" on both seats (no announcements). */
function seededMatchLength(): number {
  const g = new RondaGame(RULESET_V1, new DotNetRandom(SEED));
  g.startMatch();
  let plays = 0;
  while (!g.isMatchOver) {
    g.playCard(g.currentPlayer, g.getLegalCards(g.currentPlayer)[0]);
    plays++;
  }
  return plays;
}

describe("integration/inactivity: decision A (TEMPORARY) over the wire (M2.4)", function () {
  this.timeout(30_000);
  let t: TestServer;
  const secrets = new Secrets();
  installConsoleGuard(secrets);
  installSuiteHooks(() => t);

  before(async () => {
    t = await bootTestServer({
      port: PORT,
      rngFactory: () => new DotNetRandom(SEED),
      matchStart: () => script,
      now,
      timings: { inactivityAbortMs: INACT },
      limits: { commandBurst: 3, commandsPerSecond: 1 },
    });
  });
  after(async () => { await t?.close(); });
  beforeEach(() => { script = {}; frozenAt = null; });

  /** Resolves with the arrival time of the first `match_finished` on `p`. */
  async function finishedAt(p: Player, timeoutMs = INACT * 4): Promise<number> {
    await waitFor("match_finished", () => messagesOf(p, "match_finished").length > 0, timeoutMs);
    return Date.now();
  }

  function assertAbandonedBoth(a: Player, b: Player): void {
    for (const p of [a, b]) {
      const f = messagesOf(p, "match_finished");
      assert.strictEqual(f.length, 1, "exactly one match_finished");
      assert.deepStrictEqual([f[0].reason, f[0].winnerSeat], ["abandoned", -1], "AM-2: both seats get abandoned");
      assert.deepStrictEqual(Object.keys(f[0]).sort(), ["finalEventSeq", "reason", "scores", "winnerSeat"]);
    }
  }

  const onTurnOf = (a: Player, b: Player): [Player, Player] => (serverGame(a.room.roomId).currentPlayer === 0 ? [a, b] : [b, a]);

  it("A-1 / AM-2: no applied command → both seats get match_finished {abandoned, -1} one INACT after the start; close 4000; registry empty; room gone; open idle connections (pings) do not postpone it", async () => {
    const [a, b] = await startedMatch(t, secrets);
    const started = Date.now();
    const roomId = a.room.roomId;
    const pinger = setInterval(() => { try { a.room.ping((): void => undefined); b.room.ping((): void => undefined); } catch { /* closed */ } }, 200);
    try {
      const at = await finishedAt(b);
      assert.ok(at - started >= INACT - EARLY && at - started < INACT + LATE, `from InProgress (${at - started} ms)`);
    } finally {
      clearInterval(pinger);
    }
    for (const p of [a, b]) assert.strictEqual(await closedWith(p), 4000);
    assertAbandonedBoth(a, b);
    await waitFor("disposed", () => serverRoom(roomId) === undefined);
    assert.strictEqual(t.services.registry.size, 0);
    assert.ok(!(await listings()).some((l) => l.roomId === roomId));
  });

  it("A-2: an applied play_card restarts the timer — no abort at the original deadline, abort one INACT after the play", async () => {
    const [a, b] = await startedMatch(t, secrets);
    const started = Date.now();
    await delay(INACT / 2);
    const [p] = onTurnOf(a, b);
    sendPlay(p, 2, serverHand(a.room.roomId, serverGame(a.room.roomId).currentPlayer)[0]);
    assert.strictEqual((await resultFor(p, 2)).ok, true);
    const played = Date.now();
    const at = await finishedAt(a);
    assert.ok(at - started > INACT + INACT / 4, `not at the original deadline (${at - started} ms after the start)`);
    assert.ok(at - played >= INACT - EARLY - 20 && at - played < INACT + LATE, `one INACT after the play (${at - played} ms)`);
    assertAbandonedBoth(a, b);
  });

  it("A-2: an accepted announce restarts the timer (the announcing seat need not be on turn)", async () => {
    script = scriptedStart([[OROS, 1], [COPAS, 1], [OROS, 2], [OROS, 3]], [[OROS, 4], [COPAS, 4], [OROS, 5], [OROS, 6]]).options;
    const [a, b] = await startedMatch(t, secrets);
    const started = Date.now();
    await delay(INACT / 2);
    sendAnnounce(b, 2, 4); // seat 1 is off turn
    assert.deepStrictEqual(await resultFor(b, 2), { seq: 2, ok: true, sealed: { rank: 4, kind: "ronda" } });
    const announced = Date.now();
    const at = await finishedAt(a);
    assert.ok(at - started > INACT + INACT / 4, `not at the original deadline (${at - started} ms)`);
    assert.ok(at - announced >= INACT - EARLY - 20 && at - announced < INACT + LATE, `one INACT after the announce (${at - announced} ms)`);
    assertAbandonedBoth(a, b);
  });

  it("A-3 / AM-1: none of NOT_YOUR_TURN, CARD_NOT_IN_HAND, ANNOUNCE_NOT_ALLOWED, set_ready, resync, a replay, SEQ_GAP or RATE_LIMITED restarts the timer", async () => {
    const [a, b] = await startedMatch(t, secrets);
    const started = Date.now();
    const roomId = a.room.roomId;
    await delay(INACT / 2);
    const [p, q] = onTurnOf(a, b);
    const game = serverGame(roomId);
    const qSeat = game.currentPlayer === 0 ? 1 : 0;
    const notAnnounceable = [1, 2, 3, 4, 5, 6, 7, 10, 11, 12].find((r) => !game.getAnnounceableRanks(qSeat).includes(r));

    sendPlay(q, 2, serverHand(roomId, qSeat)[0]);
    assert.strictEqual((await resultFor(q, 2)).code, "NOT_YOUR_TURN");
    sendPlay(q, 2, serverHand(roomId, qSeat)[0]);
    assert.strictEqual((await resultFor(q, 2, 2)).code, "NOT_YOUR_TURN", "replay");
    sendAnnounce(q, 3, notAnnounceable);
    assert.strictEqual((await resultFor(q, 3)).code, "ANNOUNCE_NOT_ALLOWED");
    sendPlay(p, 2, serverHand(roomId, qSeat)[0]);
    assert.strictEqual((await resultFor(p, 2)).code, "CARD_NOT_IN_HAND");
    sendReady(p, 3, false, 2);
    assert.strictEqual((await resultFor(p, 3)).code, "MATCH_ALREADY_STARTED");
    sendPlay(p, 9, serverHand(roomId, game.currentPlayer)[0]);
    assert.strictEqual((await resultFor(p, 9)).code, "SEQ_GAP");
    sendResync(p, 0);
    sendResync(q, 0);
    frozenAt = now(); // the limiter clock stops: q has at most 3 tokens left
    for (let s = 4; s <= 8; s++) sendAnnounce(q, s, notAnnounceable);
    await waitFor("q results", () => messagesOf(q, "command_result").filter((r) => r.seq >= 4).length === 5);
    const qr = messagesOf(q, "command_result").filter((r) => r.seq >= 4).map((r) => r.code);
    assert.ok(qr.includes("RATE_LIMITED"), `RATE_LIMITED reached: ${qr}`);
    frozenAt = null;

    const at = await finishedAt(a);
    assert.ok(at - started >= INACT - EARLY && at - started < INACT + LATE, `the original deadline (${at - started} ms after the start)`);
    assertAbandonedBoth(a, b);
  });

  it("A-4: the timer never runs in Waiting (a full, un-Ready room outlives INACT)", async () => {
    const a = await join(t, secrets, { name: "Ana" });
    const b = await join(t, secrets, { name: "Bob" });
    await delay(INACT + 700);
    for (const p of [a, b]) {
      assert.deepStrictEqual([messagesOf(p, "match_finished"), p.leaveCodes], [[], []]);
    }
    assert.strictEqual(serverRoom(a.room.roomId).lobby.phase, "Waiting");
  });

  it("A-4: a normal end cancels the timer (no abandoned match_finished during the linger)", async () => {
    const [a, b] = await startedMatch(t, secrets);
    const bots = [a, b].map((p) => new Bot(p, { announce: true }).start());
    const finished = await bots[0].done;
    await bots[1].done;
    assert.strictEqual(finished.reason, "normal");
    await delay(INACT + 700);
    for (const p of [a, b]) {
      assert.strictEqual(messagesOf(p, "match_finished").length, 1, "exactly one outcome");
      assert.deepStrictEqual(p.leaveCodes, [], "still lingering (production linger 30 s)");
    }
    assert.strictEqual(serverRoom(a.room.roomId).lobby.phase, "Finished");
  });

  /** Plays the seeded match to one card before its end; returns the bots and the time of the last batch. */
  async function oneCardBeforeTheEnd(): Promise<{ a: Player; b: Player; bots: Bot[]; lastBatchAt: () => number }> {
    const total = seededMatchLength();
    const [a, b] = await startedMatch(t, secrets);
    let last = Date.now();
    onAny(a.room, (type) => { if (type === "match_events") last = Date.now(); });
    const budget: PlayBudget = { remaining: total - 1 };
    const bots = [a, b].map((p) => new Bot(p, { budget }).start());
    await waitFor("one card before the end", () => budget.remaining === 0 && bots.every((x) => x.idle)
      && messagesOf(a, "match_events").length === total && messagesOf(b, "turn_options").length === total - 1, 20_000);
    await delay(20);
    assert.strictEqual(serverGame(a.room.roomId).isMatchOver, false);
    const g = serverGame(a.room.roomId);
    assert.strictEqual(g.getHand(0).length + g.getHand(1).length, 1, "exactly one card left in play");
    return { a, b, bots, lastBatchAt: () => last };
  }

  it("A-5 race, final card first: the final card shortly before the deadline ends the match normally; the expiry is a no-op (exactly one match_finished)", async () => {
    const { a, b, bots, lastBatchAt } = await oneCardBeforeTheEnd();
    await delay(Math.max(0, lastBatchAt() + INACT - 400 - Date.now()));
    const onTurn = bots.find((x) => serverGame(a.room.roomId).currentPlayer === (x.player === a ? 0 : 1));
    const seat = serverGame(a.room.roomId).currentPlayer;
    sendPlay(onTurn.player, onTurn.nextSeq, serverHand(a.room.roomId, seat)[0]);
    await finishedAt(a);
    await delay(INACT); // well past the original deadline
    for (const p of [a, b]) {
      const f = messagesOf(p, "match_finished");
      assert.strictEqual(f.length, 1, "exactly one outcome");
      assert.strictEqual(f[0].reason, "normal");
    }
  });

  it("A-5 race, expiry first: the abort is the only outcome; a final card sent after it changes nothing", async () => {
    const { a, b, bots } = await oneCardBeforeTheEnd();
    const seat = serverGame(a.room.roomId).currentPlayer;
    const onTurn = bots.find((x) => (x.player === a ? 0 : 1) === seat);
    const card = serverHand(a.room.roomId, seat)[0];
    await finishedAt(b);
    try { sendPlay(onTurn.player, onTurn.nextSeq, card); } catch { /* the connection may already be closing */ }
    await delay(300);
    assertAbandonedBoth(a, b);
    for (const p of [a, b]) assert.strictEqual(await closedWith(p), 4000);
  });
});
