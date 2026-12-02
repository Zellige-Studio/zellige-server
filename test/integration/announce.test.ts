/**
 * Announcements over the wire with scripted hands (M2.4 decisions B, C, D; plan §2.2, §2.4, §5.1
 * B-2, B-3, B-4, C-1, C-2, D-2; test-only `matchStart` seam, AM-8).
 *
 * `firstDealer: 1`, so seat 0 (Ana) is on turn first. The announce window closes after two plays.
 * - Scenario RT: seat 0 holds a pair of 1s (ronda); seat 1 holds three 4s (tringla).
 * - Scenario QR: seat 0 holds all four 7s (a quad, a tringla under RULESET_V1); seat 1 a pair of 10s.
 */
import assert from "assert";
import type { StartMatchOptions } from "../../src/game/index.js";
import { bootTestServer, type TestServer } from "./support/server.js";
import {
  Secrets,
  delay,
  installConsoleGuard,
  installSuiteHooks,
  messagesOf,
  resultFor,
  sendAnnounce,
  sendPlay,
  sendResync,
  serverRoom,
  startedMatch,
  waitFor,
  type Player,
} from "./helpers/harness.js";
import { BASTOS, COPAS, ESPADAS, OROS, idOf, scriptedStart } from "./helpers/scripts.js";

const PORT = 2661;

let script: StartMatchOptions = {};
/** Controllable monotonic time for the limiters (the resync limiter allows one per 2 s). */
let nowMs = 1_000_000;

const RT = scriptedStart([[OROS, 1], [COPAS, 1], [OROS, 2], [OROS, 3]], [[OROS, 4], [COPAS, 4], [ESPADAS, 4], [OROS, 5]]);
const QR = scriptedStart([[OROS, 7], [COPAS, 7], [ESPADAS, 7], [BASTOS, 7]], [[OROS, 10], [COPAS, 10], [OROS, 11], [OROS, 12]]);

describe("integration/announce: sealed announcements, turn_options refresh, privacy (M2.4)", function () {
  this.timeout(20_000);
  let t: TestServer;
  const secrets = new Secrets();
  installConsoleGuard(secrets);
  installSuiteHooks(() => t);

  before(async () => {
    t = await bootTestServer({ port: PORT, matchStart: () => script, now: () => nowMs });
  });
  after(async () => { await t?.close(); });

  async function start(s: typeof RT): Promise<[Player, Player]> {
    script = s.options;
    const [a, b] = await startedMatch(t, secrets);
    for (const [seat, p] of [a, b].entries()) {
      assert.deepStrictEqual([...messagesOf(p, "match_snapshot")[0].yourHand].sort((x, y) => x - y), [...s.hands[seat]].sort((x, y) => x - y), "scripted hand");
    }
    return [a, b];
  }

  /** Sends a resync (advancing the limiter clock past the 2 s window) and returns the snapshot. */
  async function resync(p: Player): Promise<any> {
    nowMs += 2_000;
    const n = messagesOf(p, "match_snapshot").length;
    sendResync(p, 0);
    await waitFor("resync snapshot", () => messagesOf(p, "match_snapshot").length === n + 1);
    return messagesOf(p, "match_snapshot")[n];
  }

  it("C-1 / C-2 / B-2: an accepted announce → command_result {ok, sealed} then turn_options to the announcer only (rank removed, eventSeq unchanged); the opponent receives NO message", async () => {
    const [a, b] = await start(RT);
    const eventSeq = serverRoom(a.room.roomId).lobby.lastEventSeq;
    const [ma, mb] = [a.inbox.length, b.inbox.length];
    sendAnnounce(a, 2, 1);
    const r = await resultFor(a, 2);
    assert.deepStrictEqual(r, { seq: 2, ok: true, sealed: { rank: 1, kind: "ronda" } });
    await waitFor("turn_options", () => a.inbox.length === ma + 2);
    assert.deepStrictEqual(a.inbox.slice(ma).map((m) => m.type), ["command_result", "turn_options"], "order: command_result, then turn_options");
    const opts = messagesOf(a, "turn_options").at(-1);
    assert.ok(!opts.announceableRanks.includes(1), "the announced rank is no longer announceable");
    assert.strictEqual(opts.eventSeq, eventSeq, "eventSeq unchanged (no event)");
    assert.deepStrictEqual(opts.legalCardIds.length, 4, "the announcer's own legal cards");
    await delay(150);
    assert.strictEqual(b.inbox.length, mb, "the opponent receives nothing at all");
  });

  it("an announce by the seat that is NOT on turn is accepted (three of a kind → tringla); the on-turn seat receives nothing", async () => {
    const [a, b] = await start(RT);
    const ma = a.inbox.length;
    sendAnnounce(b, 2, 4);
    assert.deepStrictEqual(await resultFor(b, 2), { seq: 2, ok: true, sealed: { rank: 4, kind: "tringla" } });
    await waitFor("turn_options to b", () => messagesOf(b, "turn_options").length === 1);
    assert.deepStrictEqual(messagesOf(b, "turn_options")[0].legalCardIds, [], "off turn: no legal cards");
    await delay(150);
    assert.strictEqual(a.inbox.length, ma);
  });

  it("B-4 / C-2: a replayed announce returns the identical stored result (with sealed) and no turn_options; rejected announces (rank not held, already announced, window closed) send no turn_options", async () => {
    const [a, b] = await start(RT);
    sendAnnounce(a, 2, 1);
    const first = await resultFor(a, 2);
    await waitFor("turn_options", () => messagesOf(a, "turn_options").length === 1);
    const mb = b.inbox.length;
    sendAnnounce(a, 2, 1);
    const replay = await resultFor(a, 2, 2);
    assert.strictEqual(JSON.stringify(replay), JSON.stringify(first), "identical stored object");
    sendAnnounce(a, 3, 12); // not held
    assert.deepStrictEqual(await resultFor(a, 3), { seq: 3, ok: false, code: "ANNOUNCE_NOT_ALLOWED" });
    sendAnnounce(a, 4, 1); // already announced
    assert.deepStrictEqual(await resultFor(a, 4), { seq: 4, ok: false, code: "ANNOUNCE_NOT_ALLOWED" });
    await delay(150);
    assert.strictEqual(messagesOf(a, "turn_options").length, 1, "no turn_options for a replay or a rejection");
    assert.strictEqual(b.inbox.length, mb, "the opponent saw nothing");

    // Close the window with two plays, then announce b's tringla rank: rejected, no turn_options.
    sendPlay(a, 5, idOf(OROS, 2));
    await resultFor(a, 5);
    await waitFor("b options", () => messagesOf(b, "turn_options").length === 1);
    sendPlay(b, 2, idOf(OROS, 5));
    await resultFor(b, 2);
    await waitFor("options after the second play", () => messagesOf(b, "turn_options").length === 2);
    const optsB = messagesOf(b, "turn_options").length;
    sendAnnounce(b, 3, 4);
    assert.deepStrictEqual(await resultFor(b, 3), { seq: 3, ok: false, code: "ANNOUNCE_NOT_ALLOWED" }, "window closed");
    await delay(150);
    assert.strictEqual(messagesOf(b, "turn_options").length, optsB);
  });

  it("B-3: a resync snapshot holds only the requester's own sealed entries; after announcementsResolved both lists are empty and each derived kind equals isTringla (ronda / tringla)", async () => {
    const [a, b] = await start(RT);
    sendAnnounce(a, 2, 1);
    await resultFor(a, 2);
    sendAnnounce(b, 2, 4);
    await resultFor(b, 2);
    const sa = await resync(a);
    const sb = await resync(b);
    assert.deepStrictEqual(sa.yourSealedAnnouncements, [{ rank: 1, kind: "ronda" }]);
    assert.deepStrictEqual(sb.yourSealedAnnouncements, [{ rank: 4, kind: "tringla" }]);
    assert.ok(!JSON.stringify(sa).includes("tringla"), "a's snapshot never shows b's sealed entry");
    assert.ok(!JSON.stringify(sb).includes("ronda"), "b's snapshot never shows a's sealed entry");

    sendPlay(a, 3, idOf(OROS, 2));
    await resultFor(a, 3);
    sendPlay(b, 3, idOf(OROS, 5));
    await resultFor(b, 3);
    await waitFor("resolution batch", () => messagesOf(a, "match_events").some((m) => m.events.some((e: any) => e.type === "announcementsResolved")));
    const resolved = messagesOf(a, "match_events").flatMap((m) => m.events).find((e: any) => e.type === "announcementsResolved");
    const isTringla = (seat: number, rank: number) => resolved.announcements.find((x: any) => x.seat === seat && x.rank === rank).isTringla;
    assert.strictEqual(isTringla(0, 1), false, "ronda ↔ isTringla false");
    assert.strictEqual(isTringla(1, 4), true, "tringla ↔ isTringla true");
    for (const p of [a, b]) assert.deepStrictEqual((await resync(p)).yourSealedAnnouncements, [], "cleared after resolution");
  });

  it("B-2: a quad announce is a tringla under RULESET_V1 and matches the resolved isTringla; the pair is a ronda", async () => {
    const [a, b] = await start(QR);
    sendAnnounce(a, 2, 7);
    assert.deepStrictEqual(await resultFor(a, 2), { seq: 2, ok: true, sealed: { rank: 7, kind: "tringla" } });
    sendAnnounce(b, 2, 10);
    assert.deepStrictEqual(await resultFor(b, 2), { seq: 2, ok: true, sealed: { rank: 10, kind: "ronda" } });
    sendPlay(a, 3, idOf(OROS, 7));
    await resultFor(a, 3);
    sendPlay(b, 3, idOf(OROS, 11));
    await resultFor(b, 3);
    await waitFor("resolution", () => messagesOf(b, "match_events").some((m) => m.events.some((e: any) => e.type === "announcementsResolved")));
    const resolved = messagesOf(b, "match_events").flatMap((m) => m.events).find((e: any) => e.type === "announcementsResolved");
    const entry = (seat: number) => resolved.announcements.find((x: any) => x.seat === seat);
    assert.deepStrictEqual([entry(0).rank, entry(0).isTringla], [7, true]);
    assert.deepStrictEqual([entry(1).rank, entry(1).isTringla], [10, false]);
  });
});
