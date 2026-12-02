/**
 * Per-seat command rate limiter (M2.4 decision G; AM-5; plan §2.8, §5.1 G-1 … G-5).
 *
 * `limits: {commandBurst: 2, commandsPerSecond: 1, maxCommandsPerSeat: CAP}` and a fully manual
 * limiter clock (`nowMs`, advanced explicitly). Inactivity abort shortened for G-3.
 */
import assert from "assert";
import type { StartMatchOptions } from "../../src/game/index.js";
import { bootTestServer, type TestServer } from "./support/server.js";
import {
  Secrets,
  closedWith,
  delay,
  installConsoleGuard,
  installSuiteHooks,
  join,
  lastSeqOf,
  messagesOf,
  resultFor,
  results,
  sendAnnounce,
  sendPlay,
  sendReady,
  serverGame,
  serverHand,
  waitFor,
  type Player,
} from "./helpers/harness.js";
import { COPAS, OROS, idOf, scriptedStart } from "./helpers/scripts.js";

const PORT = 2665;
const CAP = 4;
const INACT = 1_500;

let nowMs = 1_000;
let script: StartMatchOptions = {};

describe("integration/rateLimit: decision G over the wire (M2.4)", function () {
  this.timeout(20_000);
  let t: TestServer;
  const secrets = new Secrets();
  installConsoleGuard(secrets);
  installSuiteHooks(() => t);

  before(async () => {
    t = await bootTestServer({
      port: PORT,
      now: () => nowMs,
      matchStart: () => script,
      limits: { commandBurst: 2, commandsPerSecond: 1, maxCommandsPerSeat: CAP },
      timings: { inactivityAbortMs: INACT },
    });
  });
  after(async () => { await t?.close(); });
  beforeEach(() => { nowMs += 60_000; script = {}; }); // every test starts with full buckets

  async function ready(p: Player, seq: number, rv: number, n = 1): Promise<any> {
    sendReady(p, seq, false, rv);
    return resultFor(p, seq, n);
  }

  it("G-1 / G-2 / AM-5: set_ready in Waiting beyond the bucket → RATE_LIMITED, not cached and no seq consumed; the same seq succeeds after the refill", async () => {
    const a = await join(t, secrets, { name: "Ana" });
    assert.deepStrictEqual(await ready(a, 1, 1), { seq: 1, ok: true });
    assert.deepStrictEqual(await ready(a, 2, 1), { seq: 2, ok: true });
    assert.deepStrictEqual(await ready(a, 3, 1), { seq: 3, ok: false, code: "RATE_LIMITED" });
    assert.deepStrictEqual(await ready(a, 3, 1, 2), { seq: 3, ok: false, code: "RATE_LIMITED" }, "a retry is limited again (not a cached replay)");
    assert.strictEqual(lastSeqOf(a), 2, "lastSeq not advanced");
    nowMs += 999;
    assert.deepStrictEqual(await ready(a, 3, 1, 3), { seq: 3, ok: false, code: "RATE_LIMITED" }, "999 ms: not yet one token");
    nowMs += 1;
    assert.deepStrictEqual(await ready(a, 3, 1, 4), { seq: 3, ok: true }, "after 1000 ms the same seq is processed normally");
    assert.strictEqual(lastSeqOf(a), 3);
  });

  it("G-4 / G-1: seats are independent and get identical outcomes for identical input; nobody else sees a limited command", async () => {
    const a = await join(t, secrets, { name: "Ana" });
    const b = await join(t, secrets, { name: "Bob" });
    await waitFor("A sees B", () => messagesOf(a, "presence").length === 1);
    const before = [a.inbox.length, b.inbox.length];
    const outcome = async (p: Player) => [await ready(p, 1, 2), await ready(p, 2, 2), await ready(p, 3, 2)].map((r) => r.code ?? "ok");
    const ra = await outcome(a);
    const rb = await outcome(b);
    assert.deepStrictEqual(ra, ["ok", "ok", "RATE_LIMITED"]);
    assert.deepStrictEqual(rb, ra, "the other seat's bucket was untouched and behaves identically");
    await delay(100);
    for (const [i, p] of [a, b].entries()) {
      assert.deepStrictEqual(p.inbox.slice(before[i]).map((m) => m.type), ["command_result", "command_result", "command_result"], "only one's own results");
    }
  });

  it("G-1 in a match: play_card and announce beyond the bucket → RATE_LIMITED (lastSeq unchanged, nothing applied); after the refill the same seq is processed normally", async () => {
    script = scriptedStart([[OROS, 1], [COPAS, 1], [OROS, 2], [OROS, 3]], [[OROS, 4], [COPAS, 4], [OROS, 5], [OROS, 6]]).options;
    const a = await join(t, secrets, { name: "Ana" });
    const b = await join(t, secrets, { name: "Bob" });
    sendReady(a, 1, true, 2);
    await resultFor(a, 1);
    sendReady(b, 1, true, 2);
    await waitFor("started", () => messagesOf(b, "match_events").length === 1);
    nowMs += 10_000; // full buckets (2 tokens each)
    sendAnnounce(a, 2, 1);
    assert.strictEqual((await resultFor(a, 2)).ok, true);
    sendPlay(a, 3, idOf(OROS, 2));
    assert.strictEqual((await resultFor(a, 3)).ok, true);
    sendAnnounce(a, 4, 2);
    assert.deepStrictEqual(await resultFor(a, 4), { seq: 4, ok: false, code: "RATE_LIMITED" });
    sendPlay(a, 4, idOf(OROS, 3));
    assert.deepStrictEqual(await resultFor(a, 4, 2), { seq: 4, ok: false, code: "RATE_LIMITED" });
    assert.strictEqual(lastSeqOf(a), 3);
    assert.ok(serverHand(a.room.roomId, 0).includes(idOf(OROS, 3)), "nothing applied");
    sendAnnounce(b, 2, 4); // b's bucket is independent
    assert.strictEqual((await resultFor(b, 2)).ok, true);
    nowMs += 1_000;
    sendPlay(a, 4, idOf(OROS, 3));
    assert.deepStrictEqual(await resultFor(a, 4, 3), { seq: 4, ok: false, code: "NOT_YOUR_TURN" }, "processed normally now (it is b's turn)");
  });

  it("G-3: limited commands do not count toward maxCommandsPerSeat (the cap is reached only by processed seqs)", async () => {
    const a = await join(t, secrets, { name: "Ana" });
    await ready(a, 1, 1);
    await ready(a, 2, 1);
    for (let i = 1; i <= 6; i++) assert.strictEqual((await ready(a, 3, 1, i)).code, "RATE_LIMITED");
    nowMs += 1_000;
    assert.strictEqual((await ready(a, 3, 1, 7)).ok, true);
    nowMs += 1_000;
    assert.strictEqual((await ready(a, 4, 1)).ok, true);
    assert.strictEqual(lastSeqOf(a), CAP);
    nowMs += 1_000;
    assert.deepStrictEqual(await ready(a, 5, 1), { seq: 5, ok: false, code: "COMMAND_LIMIT" }, "the cap counts the 4 processed seqs only");
    assert.strictEqual(await closedWith(a), 4000, "Q-6a: the sole offender is removed");
  });

  it("G-3: a limited (otherwise legal) play_card does not restart the inactivity timer", async () => {
    const a = await join(t, secrets, { name: "Ana" });
    const b = await join(t, secrets, { name: "Bob" });
    sendReady(a, 1, true, 2);
    await resultFor(a, 1);
    sendReady(b, 1, true, 2);
    await waitFor("started", () => messagesOf(b, "match_events").length === 1);
    const started = Date.now();
    await delay(INACT / 2);
    const game = serverGame(a.room.roomId);
    const p = game.currentPlayer === 0 ? a : b;
    const seat = game.currentPlayer;
    const notAnnounceable = [1, 2, 3, 4, 5, 6, 7, 10, 11, 12].find((r) => !game.getAnnounceableRanks(seat).includes(r));
    sendAnnounce(p, 2, notAnnounceable); // the last token (rule-rejected: no restart either)
    assert.strictEqual((await resultFor(p, 2)).code, "ANNOUNCE_NOT_ALLOWED");
    const hand = serverHand(a.room.roomId, seat);
    sendPlay(p, 3, hand[0]);
    assert.deepStrictEqual(await resultFor(p, 3), { seq: 3, ok: false, code: "RATE_LIMITED" });
    assert.deepStrictEqual(serverHand(a.room.roomId, seat), hand, "not applied");
    await waitFor("inactivity abort", () => messagesOf(a, "match_finished").length === 1, INACT * 3);
    const at = Date.now() - started;
    assert.ok(at >= INACT - 60 && at < INACT + 600, `abort at the original deadline (${at} ms)`);
    assert.strictEqual(messagesOf(a, "match_finished")[0].reason, "abandoned");
    assert.ok(results(p).every((r) => r.code !== "COMMAND_LIMIT"));
  });
});
