/**
 * Gameplay over the wire (M2.4 plan §2.1–§2.4, §5.1 D-1…D-4, AM-3, "Determinism through the room",
 * pipeline; decisions C, D; M2-A §8.1).
 *
 * Seeded room engine (`DotNetRandom(SEED)`), generous limiter (boot-helper default), production
 * timings. Two small client bots (`helpers/bot.ts`) play full matches.
 */
import assert from "assert";
import { DotNetRandom, RondaGame, cardFromId, type GameEvent } from "../../src/game/index.js";
import { projectEvents } from "../../src/projection/projectEvent.js";
import { buildSnapshot } from "../../src/projection/snapshot.js";
import { RULESET_V1 } from "../../src/protocol/version.js";
import type { StartMatchOptions } from "../../src/game/index.js";
import { bootTestServer, type TestServer } from "./support/server.js";
import { recordApplied, startBots } from "./helpers/bot.js";
import {
  Secrets,
  countOf,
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
  startedMatch,
  typesOf,
  waitFor,
  type Player,
} from "./helpers/harness.js";
import { COPAS, ESPADAS, OROS, scriptedStart } from "./helpers/scripts.js";

const PORT = 2660;
const SEED = 4242;
const MATCH_TIMEOUT = 25_000;

/** Mutable per-test scripted start; `{}` behaves exactly like no script. */
let script: StartMatchOptions = {};

/** Every `match_events` batch a player received, in order. */
const batchesOf = (p: Player): any[] => messagesOf(p, "match_events");

describe("integration/gameplay: play_card, announce, turn_options and determinism (M2.4)", function () {
  this.timeout(MATCH_TIMEOUT + 5_000);
  let t: TestServer;
  const secrets = new Secrets();
  installConsoleGuard(secrets);
  installSuiteHooks(() => t);

  before(async () => {
    t = await bootTestServer({ port: PORT, rngFactory: () => new DotNetRandom(SEED), matchStart: () => script });
  });
  after(async () => { await t?.close(); });
  beforeEach(() => { script = {}; });

  /** The player whose seat is on turn (server truth). */
  function onTurn(a: Player, b: Player): [Player, Player] {
    const seat = serverGame(a.room.roomId).currentPlayer;
    return seat === 0 ? [a, b] : [b, a];
  }

  /** Plays the on-turn seat's first legal card with `seq`; waits until both seats got the follow-up. */
  async function playFirstLegal(a: Player, b: Player, seq: number): Promise<{ player: Player; cardId: number }> {
    const [p] = onTurn(a, b);
    const roomId = a.room.roomId;
    const cardId = serverHand(roomId, serverGame(roomId).currentPlayer)[0];
    const before = [countOf(a, "turn_options") + countOf(a, "match_finished"), countOf(b, "turn_options") + countOf(b, "match_finished")];
    sendPlay(p, seq, cardId);
    await resultFor(p, seq);
    await waitFor("follow-up for both seats", () =>
      countOf(a, "turn_options") + countOf(a, "match_finished") > before[0] && countOf(b, "turn_options") + countOf(b, "match_finished") > before[1]);
    return { player: p, cardId };
  }

  it("two bots play a full match: both receive an identical match_finished {normal}; finalEventSeq = the last toSeq; no turn_options after the final events (AM-3)", async () => {
    const [a, b] = await startedMatch(t, secrets);
    const bots = startBots([a, b], { announce: true });
    const [fa, fb] = await Promise.all(bots.map((x) => x.done));
    assert.deepStrictEqual(fa, fb, "identical match_finished");
    assert.deepStrictEqual(Object.keys(fa).sort(), ["finalEventSeq", "reason", "scores", "winnerSeat"]);
    assert.strictEqual(fa.reason, "normal");
    assert.ok(fa.winnerSeat === 0 || fa.winnerSeat === 1);
    assert.ok(fa.scores[fa.winnerSeat] >= 41, `winner reached the target: ${fa.scores}`);
    for (const p of [a, b]) {
      const batches = batchesOf(p);
      const last = batches[batches.length - 1];
      assert.strictEqual(fa.finalEventSeq, last.toSeq);
      assert.strictEqual(last.events.at(-1).type, "matchEnded");
      const types = typesOf(p);
      const tail = types.slice(types.lastIndexOf("match_events"));
      assert.ok(!tail.includes("turn_options"), "no turn_options after the final batch");
      assert.strictEqual(tail[1], "match_finished", "match_finished follows the final match_events");
      for (let i = 1; i < batches.length; i++) assert.strictEqual(batches[i].fromSeq, batches[i - 1].toSeq + 1, "the event counter continues across batches");
      for (const bot of bots) assert.deepStrictEqual(bot.rejections.filter((r) => r.cmd.type === "play_card"), [], "no play was rejected");
    }
  });

  it("determinism through the room: the applied (seat, action) sequence replayed on a local engine gives each seat exactly its received events and start snapshot", async () => {
    const a = await join(t, secrets, { name: "Ana" });
    const b = await join(t, secrets, { name: "Bob" });
    const applied = recordApplied(a.room.roomId);
    sendReady(a, 1, true, 2);
    await resultFor(a, 1);
    sendReady(b, 1, true, 2);
    for (const p of [a, b]) await waitFor("start", () => batchesOf(p).length === 1);
    const bots = startBots([a, b], { announce: true });
    await Promise.all(bots.map((x) => x.done));
    assert.ok(applied.some((x) => x.kind === "announce"), "the run exercised announcements");

    const local = new RondaGame(RULESET_V1, new DotNetRandom(SEED));
    const canonical: GameEvent[] = [...local.startMatch()];
    const startCount = canonical.length;
    const seats = [{ displayName: "Ana", connected: true }, { displayName: "Bob", connected: true }];
    const startSnapshots = [0, 1].map((seat) => JSON.parse(JSON.stringify(buildSnapshot(seat as 0 | 1, local, {
      eventSeq: startCount, yourLastSeq: 1, phase: "InProgress", seats, yourSealedAnnouncements: [],
    }))));
    for (const step of applied) {
      if (step.kind === "announce") assert.strictEqual(local.announce(step.seat, step.value), true);
      else canonical.push(...local.playCard(step.seat, cardFromId(step.value)));
    }
    assert.strictEqual(local.isMatchOver, true);
    for (const [seat, p] of [a, b].entries()) {
      assert.deepStrictEqual(messagesOf(p, "match_snapshot")[0], startSnapshots[seat], `seat ${seat}: start snapshot = engine`);
      const received = batchesOf(p).flatMap((x) => x.events);
      assert.deepStrictEqual(received, JSON.parse(JSON.stringify(projectEvents(seat as 0 | 1, canonical))), `seat ${seat}: events = projectEvents(seat, canonical)`);
    }
    const ended = canonical.at(-1) as any;
    assert.deepStrictEqual(messagesOf(a, "match_finished")[0], { reason: "normal", winnerSeat: ended.winner, scores: [...ended.scores], finalEventSeq: canonical.length });
  });

  it("D-1 / D-4: per play — command_result (sender), match_events (both), turn_options (both); eventSeq = toSeq; one capturePreviews key per legal card; the off-turn seat has no legal cards", async () => {
    const [a, b] = await startedMatch(t, secrets);
    const seqs = new Map<Player, number>([[a, 2], [b, 2]]);
    for (let i = 0; i < 6; i++) {
      const marks = [a.inbox.length, b.inbox.length];
      const [p, other] = onTurn(a, b);
      const seq = seqs.get(p);
      await playFirstLegal(a, b, seq);
      seqs.set(p, seq + 1);
      const newTypes = (x: Player, mark: number) => x.inbox.slice(mark).map((m) => m.type);
      assert.deepStrictEqual(newTypes(p, marks[p === a ? 0 : 1]), ["command_result", "match_events", "turn_options"], "sender order");
      assert.deepStrictEqual(newTypes(other, marks[other === a ? 0 : 1]), ["match_events", "turn_options"], "other seat order");
      for (const x of [a, b]) {
        const batch = batchesOf(x).at(-1);
        const opts = messagesOf(x, "turn_options").at(-1);
        assert.strictEqual(opts.eventSeq, batch.toSeq, "D-4: eventSeq = the batch's toSeq");
        assert.deepStrictEqual(Object.keys(opts.capturePreviews).map(Number).sort((m, n) => m - n), [...opts.legalCardIds].sort((m, n) => m - n), "D-4: one preview key per legal card");
      }
      const game = serverGame(a.room.roomId);
      const [nextP, nextOther] = onTurn(a, b);
      const optsOn = messagesOf(nextP, "turn_options").at(-1);
      const optsOff = messagesOf(nextOther, "turn_options").at(-1);
      assert.deepStrictEqual([...optsOn.legalCardIds].sort(), serverHand(a.room.roomId, game.currentPlayer).sort(), "on-turn seat: legal = its hand (RULESET_V1)");
      assert.deepStrictEqual([optsOff.legalCardIds, optsOff.capturePreviews], [[], {}], "D-1: off-turn seat has none");
    }
  });

  it("idempotency: a resent accepted seq returns the byte-identical command_result with no new events/turn_options; a rejected seq stays rejected after the state changed; SEQ_GAP and SEQ_CONFLICT", async () => {
    const [a, b] = await startedMatch(t, secrets);
    const [p, q] = onTurn(a, b);
    const { cardId } = await playFirstLegal(a, b, 2);
    const accepted = (await resultFor(p, 2));
    assert.deepStrictEqual(accepted, { seq: 2, ok: true });
    const counts = [a.inbox.length, b.inbox.length];
    sendPlay(p, 2, cardId);
    const replay = await resultFor(p, 2, 2);
    assert.strictEqual(JSON.stringify(replay), JSON.stringify(accepted), "byte-identical");
    await delay(150);
    assert.deepStrictEqual([a.inbox.length, b.inbox.length], [counts[0] + (p === a ? 1 : 0), counts[1] + (p === b ? 1 : 0)], "only the replayed command_result");

    // p is now off turn: NOT_YOUR_TURN under seq 3 (cached); after q plays it is p's turn, yet seq 3 replays the rejection.
    const pSeat = p === a ? 0 : 1;
    const pCard = serverHand(a.room.roomId, pSeat)[0];
    sendPlay(p, 3, pCard);
    const rejected = await resultFor(p, 3);
    assert.deepStrictEqual(rejected, { seq: 3, ok: false, code: "NOT_YOUR_TURN" });
    await playFirstLegal(a, b, 2); // q's seq 2
    assert.strictEqual(serverGame(a.room.roomId).currentPlayer, pSeat, "now p is on turn");
    const handBefore = serverHand(a.room.roomId, pSeat);
    sendPlay(p, 3, pCard);
    assert.strictEqual(JSON.stringify(await resultFor(p, 3, 2)), JSON.stringify(rejected), "the cached rejection, not an execution");
    assert.deepStrictEqual(serverHand(a.room.roomId, pSeat), handBefore, "nothing played");

    sendPlay(p, 9, pCard);
    assert.deepStrictEqual(await resultFor(p, 9), { seq: 9, ok: false, code: "SEQ_GAP", expectedSeq: 4 });
    sendPlay(p, 2, (cardId + 1) % 40);
    assert.deepStrictEqual(await resultFor(p, 2, 3), { seq: 2, ok: false, code: "SEQ_CONFLICT" });
    assert.strictEqual(lastSeqOf(p), 3, "gap and conflict consumed nothing");
    assert.ok(q);
  });

  it("rule rejections are cached under their seq: NOT_YOUR_TURN, CARD_NOT_IN_HAND (the opponent's card; a card already played); MATCH_NOT_ACTIVE for play_card/announce in Waiting", async () => {
    const w = await join(t, secrets, { name: "Wes" });
    sendPlay(w, 1, 0);
    assert.deepStrictEqual(await resultFor(w, 1), { seq: 1, ok: false, code: "MATCH_NOT_ACTIVE" });
    sendAnnounce(w, 2, 1);
    assert.deepStrictEqual(await resultFor(w, 2), { seq: 2, ok: false, code: "MATCH_NOT_ACTIVE" });
    sendPlay(w, 1, 0);
    assert.deepStrictEqual(await resultFor(w, 1, 2), { seq: 1, ok: false, code: "MATCH_NOT_ACTIVE" }, "cached");
    assert.strictEqual(lastSeqOf(w), 2);
    const x = await join(t, secrets, { name: "Xan" });
    sendReady(w, 3, true, 2);
    assert.deepStrictEqual(await resultFor(w, 3), { seq: 3, ok: true });
    sendReady(x, 1, true, 2);
    for (const p of [w, x]) await waitFor("start", () => batchesOf(p).length === 1);

    const [p, q] = onTurn(w, x);
    const roomId = w.room.roomId;
    const seqP = lastSeqOf(p) + 1;
    const seqQ = lastSeqOf(q) + 1;
    sendPlay(q, seqQ, serverHand(roomId, q === w ? 0 : 1)[0]);
    assert.deepStrictEqual(await resultFor(q, seqQ), { seq: seqQ, ok: false, code: "NOT_YOUR_TURN" });
    const opponentCard = serverHand(roomId, q === w ? 0 : 1)[0];
    sendPlay(p, seqP, opponentCard);
    assert.deepStrictEqual(await resultFor(p, seqP), { seq: seqP, ok: false, code: "CARD_NOT_IN_HAND" }, "the opponent's card");
    const { cardId: played } = await playFirstLegal(w, x, seqP + 1);
    await playFirstLegal(w, x, seqQ + 1); // q plays; p on turn again
    sendPlay(p, seqP + 2, played);
    assert.deepStrictEqual(await resultFor(p, seqP + 2), { seq: seqP + 2, ok: false, code: "CARD_NOT_IN_HAND" }, "a card already played");
    sendPlay(p, seqP + 2, played);
    assert.deepStrictEqual(await resultFor(p, seqP + 2, 2), { seq: seqP + 2, ok: false, code: "CARD_NOT_IN_HAND" }, "cached");
    assert.strictEqual(results(p).filter((r) => r.code === "ILLEGAL_CARD").length, 0);
  });

  it("D-2: announceableRanks are correct for BOTH seats while the window is open (the off-turn seat included) and empty once it closes", async () => {
    const s = scriptedStart([[OROS, 1], [COPAS, 1], [OROS, 2], [OROS, 3]], [[OROS, 4], [COPAS, 4], [OROS, 5], [OROS, 6]]);
    script = s.options;
    const [a, b] = await startedMatch(t, secrets);
    assert.deepStrictEqual([...messagesOf(a, "match_snapshot")[0].yourHand].sort(), [...s.hands[0]].sort());
    assert.deepStrictEqual(messagesOf(a, "match_snapshot")[0].announceableRanks, [1]);
    assert.deepStrictEqual(messagesOf(b, "match_snapshot")[0].announceableRanks, [4], "the off-turn seat may announce");
    const game = serverGame(a.room.roomId);
    await playFirstLegal(a, b, 2); // first play: window still open
    assert.strictEqual(game.isAnnounceWindowOpen, true);
    for (const [seat, p] of [a, b].entries()) {
      assert.deepStrictEqual(messagesOf(p, "turn_options").at(-1).announceableRanks, game.getAnnounceableRanks(seat));
    }
    assert.ok(messagesOf(b, "turn_options").at(-1).announceableRanks.includes(4));
    await playFirstLegal(a, b, 2); // second play closes the window
    assert.strictEqual(game.isAnnounceWindowOpen, false);
    for (const p of [a, b]) assert.deepStrictEqual(messagesOf(p, "turn_options").at(-1).announceableRanks, []);
    void ESPADAS;
  });
});
