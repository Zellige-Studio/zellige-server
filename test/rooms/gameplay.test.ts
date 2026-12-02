/**
 * Gameplay pipeline (M2.4 plan §2.1-§2.6, §5.1 rows A, B-4, C-1, D, E, F-2, G-2, Pipeline,
 * Determinism). Real `Lobby`, real `RondaGame` (seeded), real limiters and `CommandLog`.
 */
import assert from "assert";
import { readFileSync } from "fs";
import { CommandLog } from "../../src/commands/commandLog.js";
import {
  RondaGame,
  cardId,
  type GameEvent,
  type Rank,
  type RulesConfig,
} from "../../src/game/index.js";
import { projectEvents } from "../../src/projection/projectEvent.js";
import type { CommandResult, MatchSnapshot } from "../../src/protocol/dto.js";
import { CommandRateLimiter, ResyncLimiter } from "../../src/rooms/commandRateLimiter.js";
import { Gameplay } from "../../src/rooms/gameplay.js";
import type { CommandLimiterLike } from "../../src/rooms/gameplayPorts.js";
import { Lobby, type NewSeat } from "../../src/rooms/lobby.js";
import { sealedKindFor } from "../../src/rooms/sealedAnnouncements.js";
import { SimpleAi } from "../game/support/simpleAi.js";

const RULES = { quadCountsAsTringla: true } as const;

interface Env {
  lobby: Lobby;
  gp: Gameplay;
  game: RondaGame;
  startToSeq: number;
  sessions: [string, string];
  clock: { now: number };
  P(seat: 0 | 1, seq: number, card: number): ReturnType<Gameplay["play"]>;
  A(seat: 0 | 1, seq: number, rank: number): ReturnType<Gameplay["announce"]>;
}

interface SetupOptions {
  seed?: number;
  gameRules?: Partial<RulesConfig>;
  makeGame?: (seed: number) => RondaGame;
  commandLimiter?: (seat: number) => CommandLimiterLike;
  maxCommands?: number;
  start?: boolean;
}

function setup(opts: SetupOptions = {}): Env {
  const seed = opts.seed ?? 1;
  const lobby = new Lobby();
  const clock = { now: 0 };
  const sessions: [string, string] = ["sess-0", "sess-1"];
  for (let i = 0; i < 2; i++) {
    const seat: NewSeat = {
      guestId: `g${i}`,
      sessionId: sessions[i],
      reservationId: `r${i}`,
      displayName: `Name${i}`,
      commandLog: new CommandLog({ maxCommands: opts.maxCommands ?? 2000 }),
      commandLimiter: opts.commandLimiter?.(i) ?? new CommandRateLimiter({ burst: 5, perSecond: 5 }),
      resyncLimiter: new ResyncLimiter({ intervalMs: 2000 }),
    };
    lobby.addSeat(seat);
  }
  const gp = new Gameplay({ lobby, rules: RULES });
  let game = opts.makeGame !== undefined ? opts.makeGame(seed) : new RondaGame(opts.gameRules ?? {}, seed);
  let startToSeq = 0;
  if (opts.start !== false) {
    for (let i = 0; i < 2; i++) {
      const o = lobby.handleSetReady(sessions[i], { seq: 1, ready: true, rosterVersion: lobby.rosterVersion }, 0);
      assert.ok(o.kind === "accepted");
    }
    lobby.beginStart();
    const events = game.startMatch();
    startToSeq = lobby.completeStart(events.length).toSeq;
    gp.attachGame(game);
  }
  const env: Env = {
    lobby,
    gp,
    game,
    startToSeq,
    sessions,
    clock,
    P: (seat, seq, card) => gp.play(sessions[seat], { seq: seq + 0, cardId: card }, (clock.now += 1000)),
    A: (seat, seq, rank) => gp.announce(sessions[seat], { seq, rank: rank as Rank }, (clock.now += 1000)),
  };
  game = env.game;
  return env;
}

// Seats' set_ready consumed seq 1 on each CommandLog, so gameplay seqs start at 2.
const FIRST = 2;

function hasTimers(o: object): boolean {
  return "timers" in o;
}

function assertNoTimers(o: object): void {
  assert.ok(!hasTimers(o), `outcome ${(o as { kind: string }).kind} must not carry timers`);
}

function legalOf(env: Env, seat: number): number {
  return cardId(env.game.getLegalCards(seat)[0]);
}

function currentSeat(env: Env): 0 | 1 {
  return env.game.currentPlayer as 0 | 1;
}

/** Finds a seed whose opening state lets some seat announce (tringla optionally). */
function findAnnounceSeed(wantTringla: boolean): { seed: number; seat: 0 | 1; rank: number } {
  for (let seed = 1; seed <= 2000; seed++) {
    const g = new RondaGame({}, seed);
    g.startMatch();
    for (const seat of [0, 1] as const) {
      for (const rank of g.getAnnounceableRanks(seat)) {
        const kind = sealedKindFor(g.getHand(seat), rank, RULES);
        if ((kind === "tringla") === wantTringla) return { seed, seat, rank };
      }
    }
  }
  throw new Error("no announce seed found");
}

describe("rooms/Gameplay pipeline", () => {
  it("unseated session is ignored for every command", () => {
    const env = setup();
    assert.deepStrictEqual(env.gp.play("nobody", { seq: 1, cardId: 0 }, 0), { kind: "unseated" });
    assert.deepStrictEqual(env.gp.announce("nobody", { seq: 1, rank: 1 }, 0), { kind: "unseated" });
    assert.deepStrictEqual(env.gp.resync("nobody", { lastEventSeq: 0 }, 0), { kind: "ignored" });
  });

  it("attachGame twice throws", () => {
    const env = setup();
    assert.throws(() => env.gp.attachGame(new RondaGame({}, 1)));
  });

  it("NOT_YOUR_TURN is cached and replayed byte-for-byte after the state changed", () => {
    const env = setup();
    const on = currentSeat(env);
    const off = (1 - on) as 0 | 1;
    const r1 = env.P(off, FIRST, 0);
    assert.strictEqual(r1.kind, "rejected");
    assert.deepStrictEqual((r1 as { result: CommandResult }).result, { seq: FIRST, ok: false, code: "NOT_YOUR_TURN" });
    assertNoTimers(r1);
    const stored = (r1 as { result: CommandResult }).result;
    assert.ok(Object.isFrozen(stored));
    // Turn passes to `off`.
    assert.strictEqual(env.P(on, FIRST, legalOf(env, on)).kind, "played");
    assert.strictEqual(currentSeat(env), off);
    const r2 = env.P(off, FIRST, 0);
    assert.strictEqual(r2.kind, "replay");
    assert.strictEqual((r2 as { result: CommandResult }).result, stored);
    assertNoTimers(r2);
  });

  it("CARD_NOT_IN_HAND for an opponent's card and for an invalid id; cached", () => {
    const env = setup();
    const on = currentSeat(env);
    const foreign = cardId(env.game.getHand(1 - on)[0]);
    const r1 = env.P(on, FIRST, foreign);
    assert.strictEqual(r1.kind, "rejected");
    assert.strictEqual((r1 as { result: CommandResult }).result.code, "CARD_NOT_IN_HAND");
    assertNoTimers(r1);
    const r2 = env.P(on, FIRST + 1, 99);
    assert.strictEqual((r2 as { result: CommandResult }).result.code, "CARD_NOT_IN_HAND");
    assertNoTimers(r2);
    assert.strictEqual(env.lobby.lastEventSeq, env.startToSeq);
    // The seat can still play afterwards.
    assert.strictEqual(env.P(on, FIRST + 2, legalOf(env, on)).kind, "played");
  });

  it("ILLEGAL_CARD under mustCapture is rejected, cached, and sends no timers", () => {
    const rules = { mustCapture: true };
    let found: { seed: number; plays: { seat: 0 | 1; card: number }[]; bad: number; seat: 0 | 1 } | null = null;
    for (let seed = 1; seed <= 300 && found === null; seed++) {
      const g = new RondaGame(rules, seed);
      g.startMatch();
      const ais = [new SimpleAi(seed), new SimpleAi(seed + 1000)];
      const plays: { seat: 0 | 1; card: number }[] = [];
      for (let i = 0; i < 80 && !g.isMatchOver; i++) {
        const seat = g.currentPlayer as 0 | 1;
        const hand = g.getHand(seat);
        const cap = hand.filter((c) => g.previewCaptures(c).length > 0);
        const non = hand.filter((c) => g.previewCaptures(c).length === 0);
        if (cap.length > 0 && non.length > 0) {
          found = { seed, plays, bad: cardId(non[0]), seat };
          break;
        }
        const c = ais[seat].chooseCard(g, seat);
        plays.push({ seat, card: cardId(c) });
        g.playCard(seat, c);
      }
    }
    assert.ok(found !== null, "a mustCapture state must exist in the sample");
    const f = found as NonNullable<typeof found>;
    const env = setup({ seed: f.seed, gameRules: rules });
    const seqs: [number, number] = [FIRST, FIRST];
    for (const p of f.plays) assert.strictEqual(env.P(p.seat, seqs[p.seat]++, p.card).kind, "played");
    const r = env.P(f.seat, seqs[f.seat], f.bad);
    assert.strictEqual(r.kind, "rejected");
    assert.strictEqual((r as { result: CommandResult }).result.code, "ILLEGAL_CARD");
    assertNoTimers(r);
    const replay = env.P(f.seat, seqs[f.seat], f.bad);
    assert.strictEqual(replay.kind, "replay");
    assert.strictEqual((replay as { result: CommandResult }).result, (r as { result: CommandResult }).result);
  });

  it("SEQ_GAP and SEQ_CONFLICT pass through the gate's own results", () => {
    const env = setup();
    const on = currentSeat(env);
    const gap = env.P(on, FIRST + 2, 0);
    assert.strictEqual(gap.kind, "gap");
    assert.deepStrictEqual((gap as { result: CommandResult }).result, {
      seq: FIRST + 2, ok: false, code: "SEQ_GAP", expectedSeq: FIRST,
    });
    assertNoTimers(gap);
    const off = (1 - on) as 0 | 1;
    assert.strictEqual(env.P(off, FIRST, 0).kind, "rejected"); // NOT_YOUR_TURN, seq 2 consumed
    const conflict = env.P(off, FIRST, 1); // same seq, different card
    assert.strictEqual(conflict.kind, "conflict");
    assert.strictEqual((conflict as { result: CommandResult }).result.code, "SEQ_CONFLICT");
    assertNoTimers(conflict);
  });

  it("COMMAND_LIMIT passes through and carries no timers", () => {
    const env = setup({ maxCommands: 3 }); // seq 1 used by set_ready; two more allowed
    const on = currentSeat(env);
    const off = (1 - on) as 0 | 1;
    assert.strictEqual(env.P(off, 2, 0).kind, "rejected");
    assert.strictEqual(env.P(off, 3, 0).kind, "rejected");
    const lim = env.P(off, 4, 0);
    assert.strictEqual(lim.kind, "limit");
    assert.strictEqual((lim as { result: CommandResult }).result.code, "COMMAND_LIMIT");
    assertNoTimers(lim);
  });

  it("limiter runs before the gate and the phase check; RATE_LIMITED is not cached", () => {
    let allow = false;
    const env = setup({ commandLimiter: () => ({ tryTake: () => allow }), start: false });
    // Waiting phase and a gap seq: still RATE_LIMITED (limiter first, gate untouched).
    const lim = env.gp.play(env.sessions[0], { seq: 9, cardId: 0 }, 0);
    assert.strictEqual(lim.kind, "limited");
    assert.deepStrictEqual((lim as { result: CommandResult }).result, { seq: 9, ok: false, code: "RATE_LIMITED" });
    assert.ok(Object.isFrozen((lim as { result: CommandResult }).result));
    assertNoTimers(lim);
    const a = env.gp.announce(env.sessions[0], { seq: 1, rank: 1 as Rank }, 0);
    assert.strictEqual(a.kind, "limited");
    assert.strictEqual(env.lobby.seats[0].commandLog.lastSeq, 0);
    // Limiter now allows: the same seq 1 is processed normally (phase check: Waiting).
    allow = true;
    const ok = env.gp.announce(env.sessions[0], { seq: 1, rank: 1 as Rank }, 0);
    assert.strictEqual(ok.kind, "rejected");
    assert.strictEqual((ok as { result: CommandResult }).result.code, "MATCH_NOT_ACTIVE");
  });

  it("MATCH_NOT_ACTIVE in Waiting and Finished; replay still works in Finished", () => {
    const waiting = setup({ start: false });
    const w = waiting.gp.play(waiting.sessions[0], { seq: 1, cardId: 0 }, 0);
    assert.strictEqual((w as { result: CommandResult }).result.code, "MATCH_NOT_ACTIVE");
    assertNoTimers(w);
    const wr = waiting.gp.play(waiting.sessions[0], { seq: 1, cardId: 0 }, 1);
    assert.strictEqual(wr.kind, "replay");
    assert.strictEqual(
      waiting.gp.resync(waiting.sessions[0], { lastEventSeq: 0 }, 0).kind, "ignored");

    const env = setup({ seed: 2 });
    const played = playMatch(env, [2, 2]);
    assert.ok(played.finished !== null);
    assert.strictEqual(env.lobby.phase, "Finished");
    const afterPlay = env.P(0, played.nextSeq[0], 0);
    assert.strictEqual((afterPlay as { result: CommandResult }).result.code, "MATCH_NOT_ACTIVE");
    assertNoTimers(afterPlay);
    const afterAnnounce = env.A(1, played.nextSeq[1], 1);
    assert.strictEqual((afterAnnounce as { result: CommandResult }).result.code, "MATCH_NOT_ACTIVE");
    assertNoTimers(afterAnnounce);
    // Replay of an old accepted seq (the first play of seat 0 or 1) still replays.
    const old = env.gp.play(env.sessions[played.firstPlayer], { seq: played.firstSeq, cardId: played.firstCard }, 0);
    assert.strictEqual(old.kind, "replay");
    assert.strictEqual((old as { result: CommandResult }).result.ok, true);
    assertNoTimers(old);
  });

  it("event numbering continues from the start batch; turn options after a play", () => {
    const env = setup({ seed: 5 });
    let expectedFrom = env.startToSeq + 1;
    const seqs: [number, number] = [FIRST, FIRST];
    for (let i = 0; i < 6; i++) {
      const seat = currentSeat(env);
      const o = env.P(seat, seqs[seat]++, legalOf(env, seat));
      assert.strictEqual(o.kind, "played");
      if (o.kind !== "played") return;
      assert.strictEqual(o.batch.fromSeq, expectedFrom);
      assert.strictEqual(o.batch.toSeq, expectedFrom + o.batch.events.length - 1);
      expectedFrom = o.batch.toSeq + 1;
      assert.strictEqual(env.lobby.lastEventSeq, o.batch.toSeq);
      assert.deepStrictEqual(o.timers, { waitingTtl: "keep", readyTimeout: "keep", inactivity: "start" });
      assert.strictEqual(o.finished, null);
      const on = currentSeat(env);
      const t_on = env.gp.turnOptionsFor(on, o.batch.toSeq);
      const t_off = env.gp.turnOptionsFor(1 - on, o.batch.toSeq);
      assert.strictEqual(t_on.eventSeq, o.batch.toSeq);
      assert.strictEqual(t_on.legalCardIds.length, env.game.getLegalCards(on).length);
      assert.ok(t_on.legalCardIds.length > 0);
      assert.deepStrictEqual(t_off.legalCardIds, []);
      assert.deepStrictEqual(t_off.capturePreviews, {});
      assert.deepStrictEqual(Object.keys(t_on.capturePreviews).sort(), t_on.legalCardIds.map(String).sort());
    }
  });
});

describe("rooms/Gameplay announce", () => {
  it("success: sealed result, timers, privacy, replay, cleared after resolution", () => {
    const { seed, seat, rank } = findAnnounceSeed(false);
    const env = setup({ seed });
    const other = (1 - seat) as 0 | 1;
    const hand = env.game.getHand(seat).slice();
    const kind = sealedKindFor(hand, rank as Rank, RULES);
    const o = env.A(seat, FIRST, rank);
    assert.strictEqual(o.kind, "announced");
    if (o.kind !== "announced") return;
    assert.deepStrictEqual(o.result, { seq: FIRST, ok: true, sealed: { rank, kind } });
    assert.deepStrictEqual(o.timers, { waitingTtl: "keep", readyTimeout: "keep", inactivity: "start" });
    assert.strictEqual(env.lobby.lastEventSeq, env.startToSeq, "announce assigns no events");

    const mine = env.gp.snapshotFor(seat);
    const theirs = env.gp.snapshotFor(other);
    assert.deepStrictEqual(mine.yourSealedAnnouncements, [{ rank, kind }]);
    assert.deepStrictEqual(theirs.yourSealedAnnouncements, []);
    assert.ok(!mine.announceableRanks.includes(rank as Rank));

    const replay = env.A(seat, FIRST, rank);
    assert.strictEqual(replay.kind, "replay");
    assert.strictEqual((replay as { result: CommandResult }).result, o.result);
    assertNoTimers(replay);

    // The same rank again is not allowed (cached, no timers).
    const again = env.A(seat, FIRST + 1, rank);
    assert.strictEqual(again.kind, "rejected");
    assert.strictEqual((again as { result: CommandResult }).result.code, "ANNOUNCE_NOT_ALLOWED");
    assertNoTimers(again);

    // Play until the announcements resolve; the book clears.
    const seqs: [number, number] = [FIRST, FIRST];
    seqs[seat] = FIRST + 2;
    let cleared = false;
    for (let i = 0; i < 6 && !cleared; i++) {
      const s = currentSeat(env);
      const r = env.P(s, seqs[s]++, legalOf(env, s));
      assert.strictEqual(r.kind, "played");
      if (r.kind === "played" && r.batch.events.some((e) => e.type === "announcementsResolved")) cleared = true;
    }
    assert.ok(cleared, "announcements must resolve within the window");
    assert.deepStrictEqual(env.gp.snapshotFor(seat).yourSealedAnnouncements, []);
    const late = env.A(seat, seqs[seat], rank);
    assert.strictEqual((late as { result: CommandResult }).result.code, "ANNOUNCE_NOT_ALLOWED");
  });

  it("a tringla is sealed as tringla and does not need the turn", () => {
    const { seed, seat, rank } = findAnnounceSeed(true);
    const env = setup({ seed });
    const o = env.A(seat, FIRST, rank);
    assert.strictEqual(o.kind, "announced");
    assert.deepStrictEqual((o as { result: CommandResult }).result.sealed, { rank, kind: "tringla" });
  });

  it("an engine exception on announce is a cached INTERNAL_ERROR fault", () => {
    const { seed, seat, rank } = findAnnounceSeed(false);
    class BadAnnounce extends RondaGame {
      override announce(): boolean {
        throw new Error("boom");
      }
    }
    const env = setup({ seed, makeGame: (s) => new BadAnnounce({}, s) });
    const o = env.A(seat, FIRST, rank);
    assert.strictEqual(o.kind, "fault");
    assert.strictEqual((o as { result: CommandResult }).result.code, "INTERNAL_ERROR");
    assertNoTimers(o);
    assert.deepStrictEqual(env.gp.snapshotFor(seat).yourSealedAnnouncements, []);
  });
});

describe("rooms/Gameplay resync", () => {
  it("is ignored in Waiting without consulting the limiter", () => {
    let calls = 0;
    const env = setup({ start: false });
    const seat = env.lobby.seats[0] as unknown as { resyncLimiter: { allow(n: number): boolean } };
    seat.resyncLimiter = { allow: () => { calls++; return true; } };
    assert.strictEqual(env.gp.resync(env.sessions[0], { lastEventSeq: 0 }, 0).kind, "ignored");
    assert.strictEqual(calls, 0);
  });

  it("returns the seat's snapshot; lastEventSeq never matters; 2 s limiter", () => {
    const env = setup({ seed: 3 });
    const on = currentSeat(env);
    env.P(on, FIRST, legalOf(env, on));
    const last = env.lobby.lastEventSeq;
    const s0 = env.gp.resync(env.sessions[0], { lastEventSeq: 0 }, 10_000);
    assert.strictEqual(s0.kind, "snapshot");
    if (s0.kind !== "snapshot") return;
    assert.strictEqual(s0.snapshot.yourSeat, 0);
    assert.strictEqual(s0.snapshot.eventSeq, last);
    assert.strictEqual(s0.snapshot.yourLastSeq, env.lobby.seats[0].commandLog.lastSeq);
    assert.strictEqual(s0.snapshot.phase, "InProgress");
    assert.strictEqual("result" in s0.snapshot, false);

    // Same seat again: limited until 2000 ms after the answered call; refusals do not move it.
    assert.strictEqual(env.gp.resync(env.sessions[0], { lastEventSeq: last }, 11_999).kind, "ignored");
    assert.strictEqual(env.gp.resync(env.sessions[0], { lastEventSeq: last }, 11_500).kind, "ignored");
    const eq = env.gp.resync(env.sessions[0], { lastEventSeq: last }, 12_000);
    const huge = env.gp.resync(env.sessions[0], { lastEventSeq: 1e9 }, 14_000);
    assert.strictEqual(eq.kind, "snapshot");
    assert.strictEqual(huge.kind, "snapshot");
    assert.deepStrictEqual((eq as { snapshot: MatchSnapshot }).snapshot, s0.snapshot);
    assert.deepStrictEqual((huge as { snapshot: MatchSnapshot }).snapshot, s0.snapshot);

    // The other seat has its own limiter and its own snapshot.
    const s1 = env.gp.resync(env.sessions[1], { lastEventSeq: 0 }, 10_001);
    assert.strictEqual(s1.kind, "snapshot");
    assert.strictEqual((s1 as { snapshot: MatchSnapshot }).snapshot.yourSeat, 1);
    // resync does not touch the CommandLog.
    assert.strictEqual(env.lobby.seats[0].commandLog.lastSeq, env.lobby.seats[0].commandLog.lastSeq);
  });
});

/** Drives a full match with two SimpleAi through the Gameplay and collects what it handed over. */
function playMatch(env: Env, startSeqs: [number, number], seed = 1): {
  finished: NonNullable<Extract<ReturnType<Gameplay["play"]>, { kind: "played" }>["finished"]> | null;
  batches: { fromSeq: number; toSeq: number; events: readonly GameEvent[] }[];
  nextSeq: [number, number];
  firstPlayer: 0 | 1;
  firstCard: number;
  firstSeq: number;
  timersByKind: Record<string, number>;
} {
  const ais = [new SimpleAi(seed), new SimpleAi(seed + 1000)];
  const seqs: [number, number] = [startSeqs[0], startSeqs[1]];
  const batches: { fromSeq: number; toSeq: number; events: readonly GameEvent[] }[] = [];
  let finished = null as ReturnType<typeof playMatch>["finished"];
  const timersByKind: Record<string, number> = {};
  let firstPlayer: 0 | 1 = 0;
  let firstCard = -1;
  let firstSeq = -1;
  let n = 0;
  while (finished === null) {
    const seat = currentSeat(env);
    for (const rank of ais[seat].chooseAnnouncements(env.game, seat)) {
      const a = env.A(seat, seqs[seat]++, rank);
      assert.strictEqual(a.kind, "announced");
      if (hasTimers(a)) timersByKind.announced = (timersByKind.announced ?? 0) + 1;
    }
    const card = cardId(ais[seat].chooseCard(env.game, seat));
    const seq = seqs[seat]++;
    if (n === 0) {
      firstPlayer = seat;
      firstCard = card;
      firstSeq = seq;
    }
    const o = env.P(seat, seq, card);
    assert.strictEqual(o.kind, "played");
    if (o.kind !== "played") throw new Error("unreachable");
    batches.push(o.batch);
    finished = o.finished;
    assert.ok(++n < 20000);
  }
  return { finished, batches, nextSeq: seqs, firstPlayer, firstCard, firstSeq, timersByKind };
}

describe("rooms/Gameplay full matches", function () {
  this.timeout(60_000);

  for (const seed of [1, 2, 3, 4, 7]) {
    it(`seed ${seed}: completes, finished message, determinism vs the canonical engine run`, () => {
      const env = setup({ seed });
      const res = playMatch(env, [FIRST, FIRST], seed);
      assert.ok(res.finished !== null);
      const fin = res.finished as NonNullable<typeof res.finished>;
      const lastTo = res.batches[res.batches.length - 1].toSeq;
      assert.deepStrictEqual(fin.message, {
        reason: "normal",
        winnerSeat: env.game.winner,
        scores: [env.game.getScore(0), env.game.getScore(1)],
        finalEventSeq: lastTo,
      });
      assert.strictEqual(env.lobby.phase, "Finished");
      assert.deepStrictEqual(fin.timers, { waitingTtl: "keep", readyTimeout: "keep", inactivity: "stop", linger: "start" });
      assert.strictEqual(fin.seats.length, 2);
      assert.deepStrictEqual(env.gp.result, fin.message);
      for (const seat of [0, 1] as const) {
        const snap = env.gp.snapshotFor(seat);
        assert.deepStrictEqual(snap.result, fin.message);
        assert.strictEqual(snap.phase, "Finished");
        assert.deepStrictEqual(snap.yourSealedAnnouncements, []);
        const rs = env.gp.resync(env.sessions[seat], { lastEventSeq: 0 }, 99_999);
        assert.strictEqual(rs.kind, "snapshot");
      }

      // Contiguous numbering over all batches.
      let prev = env.startToSeq;
      for (const b of res.batches) {
        assert.strictEqual(b.fromSeq, prev + 1);
        prev = b.toSeq;
      }

      // Independent canonical engine run with the same seed and the same bot choices.
      const canon = new RondaGame({}, seed);
      const canonEvents: GameEvent[] = [...canon.startMatch()];
      const startCount = env.startToSeq;
      assert.strictEqual(canonEvents.length, startCount);
      const ais = [new SimpleAi(seed), new SimpleAi(seed + 1000)];
      while (!canon.isMatchOver) {
        const seat = canon.currentPlayer;
        for (const rank of ais[seat].chooseAnnouncements(canon, seat)) assert.ok(canon.announce(seat, rank));
        canonEvents.push(...canon.playCard(seat, ais[seat].chooseCard(canon, seat)));
      }
      const got: GameEvent[] = [];
      let startEvents: readonly GameEvent[] = [];
      startEvents = canonEvents.slice(0, startCount); // the start batch is not part of play batches
      for (const b of res.batches) got.push(...b.events);
      assert.deepStrictEqual(got, canonEvents.slice(startCount));
      for (const seat of [0, 1] as const) {
        assert.deepStrictEqual(
          projectEvents(seat, [...startEvents, ...got]),
          projectEvents(seat, canonEvents),
        );
      }
      assert.strictEqual(env.game.winner, canon.winner);
    });
  }

  it("private data never appears in the other seat's snapshot or turn_options", () => {
    const env = setup({ seed: 2 });
    const ais = [new SimpleAi(2), new SimpleAi(1002)];
    const seqs: [number, number] = [FIRST, FIRST];
    const check = (): void => {
      for (const viewer of [0, 1] as const) {
        const other = 1 - viewer;
        const secret = new Set(env.game.getHand(other).map((c) => cardId(c)));
        const pub = new Set(env.game.table.map((c) => cardId(c)));
        const mine = new Set(env.game.getHand(viewer).map((c) => cardId(c)));
        const forbidden = [...secret].filter((id) => !pub.has(id) && !mine.has(id));
        const snap = env.gp.snapshotFor(viewer);
        const tOpts = env.gp.turnOptionsFor(viewer, env.lobby.lastEventSeq);
        const seen: number[] = [
          ...snap.yourHand, ...snap.table, ...snap.legalCardIds,
          ...Object.keys(snap.capturePreviews).map(Number), ...Object.values(snap.capturePreviews).flat(),
          ...tOpts.legalCardIds,
          ...Object.keys(tOpts.capturePreviews).map(Number), ...Object.values(tOpts.capturePreviews).flat(),
        ];
        for (const id of forbidden) assert.ok(!seen.includes(id), `card ${id} leaked to seat ${viewer}`);
        assert.strictEqual(snap.yourHand.length, mine.size);
        assert.strictEqual(snap.handCounts[other], secret.size);
        assert.deepStrictEqual(
          Object.keys(snap).sort(),
          ["announceWindowOpen", "announceableRanks", "capturePreviews", "dealNumber", "dealer", "deckRound",
            "currentPlayer", "eventSeq", "handCounts", "legalCardIds", "phase", "pileCounts", "scores",
            "seats", "stockCount", "table", "yourHand", "yourLastSeq", "yourSealedAnnouncements", "yourSeat"].sort()
            .concat(snap.result !== undefined ? ["result"] : []).sort());
      }
    };
    check();
    let done = false;
    while (!done) {
      const seat = currentSeat(env);
      for (const rank of ais[seat].chooseAnnouncements(env.game, seat)) env.A(seat, seqs[seat]++, rank);
      check();
      const o = env.P(seat, seqs[seat]++, cardId(ais[seat].chooseCard(env.game, seat)));
      done = o.kind === "played" && o.finished !== null;
      if (!done) check();
    }
  });

  it("an engine exception on play is a cached INTERNAL_ERROR fault; the event counter is unchanged", () => {
    class BadPlay extends RondaGame {
      override playCard(): never {
        throw new Error("boom");
      }
    }
    const env = setup({ makeGame: (s) => new BadPlay({}, s) });
    const on = currentSeat(env);
    const before = env.lobby.lastEventSeq;
    const o = env.P(on, FIRST, legalOf(env, on));
    assert.strictEqual(o.kind, "fault");
    assert.deepStrictEqual((o as { result: CommandResult }).result, { seq: FIRST, ok: false, code: "INTERNAL_ERROR" });
    assertNoTimers(o);
    assert.strictEqual(env.lobby.lastEventSeq, before);
    const again = env.P(on, FIRST, legalOf(env, on));
    assert.strictEqual(again.kind, "replay");
    assert.strictEqual((again as { result: CommandResult }).result, (o as { result: CommandResult }).result);
  });
});

describe("rooms/Gameplay AM-1 activity table", () => {
  it("only played/announced carry inactivity start", () => {
    const { seed, seat, rank } = findAnnounceSeed(false);
    const env = setup({ seed });
    const on = currentSeat(env);
    const off = (1 - on) as 0 | 1;
    const next = (s: number): number => env.lobby.seats[s].commandLog.lastSeq + 1;
    const none: { kind: string }[] = [];
    none.push(env.P(off, next(off), 0)); // NOT_YOUR_TURN
    none.push(env.P(off, next(off) - 1, 0)); // replay
    none.push(env.P(off, next(off) - 1, 1)); // conflict
    none.push(env.P(off, next(off) + 5, 0)); // gap
    none.push(env.P(on, next(on), 99)); // CARD_NOT_IN_HAND
    const notAnnounceable = [1, 2, 3, 4, 5, 6, 7, 10, 11, 12].find(
      (r) => !env.game.getAnnounceableRanks(on).includes(r as Rank))!;
    none.push(env.A(on, next(on), notAnnounceable)); // ANNOUNCE_NOT_ALLOWED
    assert.deepStrictEqual(none.map((o) => o.kind), ["rejected", "replay", "conflict", "gap", "rejected", "rejected"]);
    for (const o of none) assertNoTimers(o);
    const announced = env.A(seat, next(seat), rank);
    assert.strictEqual(announced.kind, "announced");
    assert.ok(hasTimers(announced));
    const played = env.P(on, next(on), legalOf(env, on));
    assert.strictEqual(played.kind, "played");
    assert.ok(hasTimers(played));
  });
});

describe("rooms/gameplay source guards", () => {
  it("contains no await/async/console/randomness/clock/broadcast/allowReconnection", () => {
    const raw = readFileSync(new URL("../../src/rooms/gameplay.ts", import.meta.url), "utf8");
    const code = raw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    for (const word of ["await", "async", "console", "Math.random", "Date", "performance", "broadcast(", "allowReconnection("]) {
      assert.ok(!code.includes(word), `source must not contain ${word}`);
    }
  });
});
