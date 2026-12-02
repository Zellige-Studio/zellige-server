/**
 * Hidden-information leak test over the wire (M2-A §9.4 item 4; M2.4 plan §5.2; decisions B, C, D,
 * F; B-3, F-4).
 *
 * Two SDK clients record every raw server message (the harness inbox) and every decoded Schema
 * state. At quiescent steps — Waiting, after the start, after every play, after `resync`, after
 * replays, during the announce window (scripted hands), at the match end and in `Finished` — the
 * server-side truth (the room's engine, test-only) is compared for BOTH seats with everything the
 * other seat received since the previous step:
 * - no card id of the opponent's current hand appears in any field, except cards the same message
 *   reveals publicly (a played card, captured cards, tally leftovers, the table);
 * - `sealed` and `yourSealedAnnouncements` only ever carry the receiver's own announcements;
 * - the Schema has only its public fields (no card/hand/score/deck/guest/token field);
 * - no opponent guest id, session id or token in any message.
 */
import assert from "assert";
import { DotNetRandom, type StartMatchOptions } from "../../src/game/index.js";
import { bootTestServer, type TestServer } from "./support/server.js";
import { Bot, type PlayBudget } from "./helpers/bot.js";
import {
  Secrets,
  delay,
  installConsoleGuard,
  installSuiteHooks,
  join,
  messagesOf,
  resultFor,
  sendAnnounce,
  sendPlay,
  sendReady,
  sendResync,
  serverGame,
  serverHand,
  waitFor,
  type Player,
} from "./helpers/harness.js";
import { COPAS, ESPADAS, OROS, idOf, scriptedStart } from "./helpers/scripts.js";

const PORT = 2667;
const SEED = 4242;

let script: StartMatchOptions = {};
let nowMs = 3_000_000;

/** Numeric fields that are not card ids (everything else that is numeric is treated as a card). */
const NON_CARD = new Set([
  "seq", "expectedSeq", "fromSeq", "toSeq", "eventSeq", "yourLastSeq", "finalEventSeq", "lastEventSeq",
  "seat", "yourSeat", "dealer", "currentPlayer", "deckRound", "dealNumber", "scores", "pileCounts", "stockCount",
  "handCounts", "stockRemaining", "points", "requested", "newScore", "reason", "winner", "winnerSeat",
  "leftoverTo", "lastCapturer", "rank", "value", "count", "rosterVersion", "protocolVersion", "rulesetVersion",
  "seatCount", "announceableRanks",
]);

/** Every number in `value` outside NON_CARD fields (capturePreviews keys included). */
function cardsIn(value: unknown, key?: string, out: number[] = []): number[] {
  if (typeof value === "number") {
    if (key === undefined || !NON_CARD.has(key)) out.push(value);
  } else if (Array.isArray(value)) {
    for (const v of value) cardsIn(v, key, out);
  } else if (value !== null && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      if (NON_CARD.has(k)) continue;
      if (k === "capturePreviews") for (const id of Object.keys(v as object)) out.push(Number(id));
      cardsIn(v, k, out);
    }
  }
  return out;
}

/** Cards a message reveals publicly: played and captured cards, tally leftovers, the table. */
function publicIn(message: any): Set<number> {
  const out = new Set<number>();
  const events: any[] = Array.isArray(message?.events) ? message.events : [];
  for (const e of events) {
    if (e.type === "cardPlayed") { out.add(e.card); for (const c of e.captured) out.add(c); }
    if (e.type === "deckTallied") for (const c of e.leftover) out.add(c);
  }
  for (const c of message?.table ?? []) out.add(c);
  return out;
}

const SCHEMA_KEYS = ["phase", "rosterVersion", "rulesetVersion", "seatCount", "seats", "visibility"];
const SEAT_KEYS = ["connected", "displayName", "ready", "seat"];

/** One recorded server → client message. */
interface Recorded {
  readonly type: string | number;
  readonly message: any;
}

/**
 * Checks the messages one seat received (pure; no server). Throws on: an opponent identifier; an
 * opponent hidden card id not revealed publicly by the same message; a `sealed` entry or a
 * `yourSealedAnnouncements` entry the receiver did not announce itself. Returns the number of card
 * ids inspected.
 */
export function checkSeatMessages(input: {
  readonly label: string;
  readonly messages: readonly Recorded[];
  /** Card ids of the opponent's current (hidden) hand. */
  readonly hidden: readonly number[];
  /** Ranks the receiver itself announced successfully. */
  readonly ownSealedRanks: ReadonlySet<number>;
  /** Opponent guest id, tokens, session id. */
  readonly opponentSecrets: readonly string[];
}): number {
  const { label } = input;
  let inspected = 0;
  for (const m of input.messages) {
    if (m.type === "(leave)") continue;
    const text = JSON.stringify(m.message ?? null);
    for (const sec of input.opponentSecrets) assert.ok(!text.includes(sec), `${label}: received an opponent identifier in ${m.type}`);
    const revealed = publicIn(m.message);
    const cards = cardsIn(m.message);
    inspected += cards.length;
    const leaked = cards.filter((c) => input.hidden.includes(c) && !revealed.has(c));
    assert.deepStrictEqual(leaked, [], `${label}: received opponent card ids in ${m.type}`);
    if (m.message?.sealed !== undefined) {
      assert.strictEqual(m.type, "command_result", `${label}: sealed outside a command_result`);
      assert.ok(input.ownSealedRanks.has(m.message.sealed.rank), `${label}: received a sealed entry it did not announce`);
    }
    for (const e of m.message?.yourSealedAnnouncements ?? []) {
      assert.ok(input.ownSealedRanks.has(e.rank), `${label}: a snapshot lists a sealed entry it did not announce`);
    }
  }
  return inspected;
}

/** Checks decoded Schema states (JSON text): public fields only, no card-like values, no identifiers. */
export function checkSchemaStates(label: string, states: readonly string[], identifiers: readonly string[]): void {
  for (const st of states) {
    const s = JSON.parse(st);
    assert.deepStrictEqual(Object.keys(s).sort(), SCHEMA_KEYS, `${label}: Schema fields`);
    for (const e of s.seats) assert.deepStrictEqual(Object.keys(e).sort(), SEAT_KEYS, `${label}: Schema seat fields`);
    assert.ok(!/hand|card|score|deck|guest|token|sealed/i.test(st), `${label}: Schema carries a private field`);
    assert.deepStrictEqual(cardsIn(s), [], `${label}: Schema carries a card-id-like value`);
    for (const id of identifiers) assert.ok(!st.includes(id), `${label}: Schema carries an identifier`);
  }
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/** Checks console lines: no token (`eyJ`), no UUID (guest-id-like), no card-id list. */
export function checkConsoleLines(lines: readonly string[]): void {
  for (const line of lines) {
    assert.ok(!line.includes("eyJ"), "a token in the console output");
    assert.ok(!UUID.test(line), "a guest-id-like UUID in the console output");
    assert.ok(!/\b\d{1,2}(\s*,\s*\d{1,2}){3,}\b/.test(line), "a card-id list in the console output");
  }
}

class LeakChecker {
  private readonly marks = [0, 0];
  private readonly schemaMarks = [0, 0];
  readonly states: string[][] = [[], []];
  steps = 0;
  /** Card ids inspected (guards against a vacuous extraction). */
  inspected = 0;

  constructor(private readonly players: [Player, Player]) {
    players.forEach((p, i) => p.room.onStateChange((s: any) => { this.states[i].push(JSON.stringify(s.toJSON())); }));
  }

  /** Ranks the seat itself announced successfully (from its own command results). */
  private ownAnnounced(p: Player): Set<number> {
    return new Set(messagesOf(p, "command_result").filter((r) => r.sealed).map((r) => r.sealed.rank));
  }

  check(label: string): void {
    this.steps++;
    const [a, b] = this.players;
    const roomId = a.room.roomId;
    const game = serverGame(roomId);
    for (const [seat, p] of [a, b].entries()) {
      const other = seat === 0 ? b : a;
      this.inspected += checkSeatMessages({
        label: `${label}: seat ${seat}`,
        messages: p.inbox.slice(this.marks[seat]),
        hidden: game === null ? [] : serverHand(roomId, 1 - seat),
        ownSealedRanks: this.ownAnnounced(p),
        opponentSecrets: [other.guest.guestId, other.guest.token, other.joinToken, other.room.sessionId],
      });
      this.marks[seat] = p.inbox.length;
      checkSchemaStates(label, this.states[seat].slice(this.schemaMarks[seat]), [a.guest.guestId, a.room.sessionId, b.guest.guestId, b.room.sessionId]);
      this.schemaMarks[seat] = this.states[seat].length;
    }
  }
}

describe("integration/leak: hidden information never reaches the other seat (M2.4)", function () {
  this.timeout(30_000);
  let t: TestServer;
  const secrets = new Secrets();
  const guard = installConsoleGuard(secrets);
  installSuiteHooks(() => t);

  before(async () => {
    t = await bootTestServer({ port: PORT, rngFactory: () => new DotNetRandom(SEED), matchStart: () => script, now: () => nowMs });
  });
  after(async () => { await t?.close(); });
  beforeEach(() => { script = {}; });
  afterEach(() => { checkConsoleLines(guard.lines()); });

  async function resyncBoth(players: Player[]): Promise<void> {
    nowMs += 2_000;
    const n = players.map((p) => messagesOf(p, "match_snapshot").length);
    for (const p of players) sendResync(p, 0);
    for (const [i, p] of players.entries()) await waitFor("resync", () => messagesOf(p, "match_snapshot").length === n[i] + 1);
  }

  async function waitingPair(): Promise<[Player, Player, LeakChecker]> {
    const a = await join(t, secrets, { name: "Ana" });
    const b = await join(t, secrets, { name: "Bob" });
    const checker = new LeakChecker([a, b]);
    await waitFor("A sees B", () => messagesOf(a, "presence").length === 1);
    await delay(50);
    checker.check("Waiting");
    return [a, b, checker];
  }

  async function start(a: Player, b: Player, checker: LeakChecker): Promise<void> {
    sendReady(a, 1, true, 2);
    await resultFor(a, 1);
    checker.check("Waiting, after a Ready");
    sendReady(b, 1, true, 2);
    for (const p of [a, b]) await waitFor("start", () => messagesOf(p, "match_events").length === 1);
    checker.check("start");
  }

  it("seeded full match, step by step: after the start, every play, resyncs, replays, the match end and in Finished — no opponent card, sealed entry or identifier reaches either seat", async () => {
    const [a, b, checker] = await waitingPair();
    await start(a, b, checker);
    const budget: PlayBudget = { remaining: 0 };
    const bots = [a, b].map((p) => new Bot(p, { announce: true, budget }).start());
    let step = 0;
    while (bots.every((x) => x.finished === null)) {
      const batches = messagesOf(a, "match_events").length;
      budget.remaining = 1;
      for (const x of bots) x.act();
      await waitFor("one play applied", () => messagesOf(a, "match_events").length === batches + 1 && messagesOf(b, "match_events").length === batches + 1, 4000);
      await waitFor("quiescent", () => bots.every((x) => x.idle) && (bots.every((x) => x.finished !== null)
        || [a, b].every((p) => p.inbox.at(-1).type === "turn_options" || p.inbox.at(-1).type === "command_result")));
      await delay(5);
      checker.check(`play ${++step}`);
      if (step % 15 === 0 && bots.every((x) => x.finished === null)) {
        await resyncBoth([a, b]);
        checker.check(`resync after play ${step}`);
        const last = bots[0].sent.at(-1);
        a.room.send(last.type, last.payload); // replay of an accepted/cached seq
        await resultFor(a, last.seq, 2);
        checker.check(`replay after play ${step}`);
      }
    }
    for (const x of bots) await x.done;
    checker.check("match end");
    assert.ok(bots.some((x) => x.results.some((r) => r.sealed)), "the run covered sealed announcements");
    await resyncBoth([a, b]);
    checker.check("Finished resync");
    assert.ok(checker.steps > 50, `many steps checked (${checker.steps})`);
    assert.ok(checker.inspected > 1000, `card ids were actually inspected (${checker.inspected})`);
  });

  it("scripted announce window: sealed entries stay with their owner (command_result, turn_options, resync) until announcementsResolved", async () => {
    const s = scriptedStart([[OROS, 1], [COPAS, 1], [OROS, 2], [OROS, 3]], [[OROS, 4], [COPAS, 4], [ESPADAS, 4], [OROS, 5]]);
    script = s.options;
    const [a, b, checker] = await waitingPair();
    await start(a, b, checker);
    sendAnnounce(a, 2, 1);
    await resultFor(a, 2);
    await waitFor("turn_options", () => messagesOf(a, "turn_options").length === 1);
    await delay(50);
    checker.check("a announced");
    sendAnnounce(b, 2, 4);
    await resultFor(b, 2);
    await delay(50);
    checker.check("b announced");
    sendAnnounce(a, 2, 1); // replay
    await resultFor(a, 2, 2);
    checker.check("replayed announce");
    await resyncBoth([a, b]);
    checker.check("resync in the window");
    sendPlay(a, 3, idOf(OROS, 2));
    await resultFor(a, 3);
    await waitFor("b options", () => messagesOf(b, "turn_options").length === 2);
    checker.check("first play");
    sendPlay(b, 3, idOf(OROS, 5));
    await resultFor(b, 3);
    await waitFor("resolution", () => messagesOf(a, "match_events").some((m) => m.events.some((e: any) => e.type === "announcementsResolved")));
    await delay(50);
    checker.check("resolution");
    await resyncBoth([a, b]);
    for (const p of [a, b]) assert.deepStrictEqual(messagesOf(p, "match_snapshot").at(-1).yourSealedAnnouncements, []);
    checker.check("resync after the resolution");
  });
});

describe("integration/leak: self-test of the leak checker on synthetic traffic (no server)", function () {
  // A's hidden hand: 3, 14, 25, 36. B's own hand: 0, 11. Table: 7.
  const HIDDEN = [3, 14, 25, 36];
  const base = { label: "self-test", hidden: HIDDEN, ownSealedRanks: new Set<number>(), opponentSecrets: ["a-guest-secret"] };
  const flags = (messages: Recorded[], extra: Partial<typeof base> = {}) =>
    assert.throws(() => checkSeatMessages({ ...base, ...extra, messages }), assert.AssertionError);
  const passes = (messages: Recorded[], extra: Partial<typeof base> = {}) => checkSeatMessages({ ...base, ...extra, messages });

  it("FLAGS an opponent hidden card in a snapshot's yourHand, in turn_options.legalCardIds, in capturePreviews and nested in an events[] entry", () => {
    flags([{ type: "match_snapshot", message: { eventSeq: 5, yourSeat: 1, yourHand: [0, 11, 14], table: [7], handCounts: [4, 2] } }]);
    flags([{ type: "turn_options", message: { eventSeq: 5, legalCardIds: [0, 25], announceableRanks: [], capturePreviews: {} } }]);
    flags([{ type: "turn_options", message: { eventSeq: 5, legalCardIds: [0], announceableRanks: [], capturePreviews: { 0: [36] } } }]);
    flags([{ type: "match_events", message: { fromSeq: 6, toSeq: 7, events: [{ type: "dealStarted", dealNumber: 2, yourHand: [0, 3], handCounts: [4, 4], stockRemaining: 20 }] } }]);
    flags([{ type: "match_events", message: { fromSeq: 6, toSeq: 6, events: [{ type: "futureEvent", detail: { cards: [36] } }] } }], {}, );
    flags([{ type: "command_result", message: { seq: 3, ok: true, extra: 14 } }]);
  });

  it("FLAGS a sealed entry (command_result or snapshot) delivered to the seat that did not announce it, and sealed outside a command_result", () => {
    flags([{ type: "command_result", message: { seq: 2, ok: true, sealed: { rank: 4, kind: "tringla" } } }]);
    flags([{ type: "match_snapshot", message: { eventSeq: 5, yourSealedAnnouncements: [{ rank: 1, kind: "ronda" }] } }]);
    flags([{ type: "turn_options", message: { eventSeq: 5, sealed: { rank: 4, kind: "ronda" } } }], { ownSealedRanks: new Set([4]) });
  });

  it("FLAGS an opponent identifier in any message", () => {
    flags([{ type: "presence", message: { seat: 0, status: "connected", note: "a-guest-secret" } }]);
  });

  it("does NOT flag a hidden card id when the same message reveals it publicly (played, captured, tally leftover, table), nor B's own hand and own sealed entries", () => {
    passes([{ type: "match_events", message: { fromSeq: 8, toSeq: 9, events: [
      { type: "cardPlayed", seat: 0, card: 3, captured: [14], isCapture: true },
      { type: "deckTallied", leftover: [25], leftoverTo: 0, lastCapturer: 0, pileCounts: [10, 8], dealer: 1 },
    ] } }]);
    passes([{ type: "match_snapshot", message: { eventSeq: 9, yourSeat: 1, dealer: 0, currentPlayer: 1, scores: [3, 14], pileCounts: [25, 36], handCounts: [3, 2], stockCount: 14, table: [36], yourHand: [0, 11], legalCardIds: [0, 11], capturePreviews: { 0: [], 11: [36] }, announceableRanks: [4], yourSealedAnnouncements: [{ rank: 4, kind: "ronda" }] } }], { ownSealedRanks: new Set([4]) });
    passes([{ type: "command_result", message: { seq: 2, ok: true, sealed: { rank: 4, kind: "ronda" } } }], { ownSealedRanks: new Set([4]) });
    assert.ok(passes([{ type: "turn_options", message: { eventSeq: 9, legalCardIds: [0, 11], announceableRanks: [], capturePreviews: { 0: [7], 11: [] } } }]) > 0, "card ids were inspected");
  });

  it("FLAGS a Schema state with a forbidden field name or a card-id-like value; passes the public Schema", () => {
    const good = { phase: "InProgress", visibility: "public", seatCount: 2, rosterVersion: 2, rulesetVersion: 1, seats: [{ seat: 0, displayName: "Ana", connected: true, ready: true }] };
    checkSchemaStates("self-test", [JSON.stringify(good)], ["a-guest-secret"]);
    for (const bad of [
      { ...good, hand: [3, 14] },
      { ...good, score: 5 },
      { ...good, seats: [{ ...good.seats[0], guestId: "x" }] },
      { ...good, extra: [3, 14, 25] },
      { ...good, seats: [{ ...good.seats[0], displayName: "a-guest-secret" }] },
    ]) {
      assert.throws(() => checkSchemaStates("self-test", [JSON.stringify(bad)], ["a-guest-secret"]), assert.AssertionError, JSON.stringify(bad));
    }
  });

  it("FLAGS a console line with an eyJ token, a guest-id-like UUID or a card-id list; passes an ordinary framework line", () => {
    checkConsoleLines(["ServerError 7106: ALREADY_IN_MATCH", "Room connection was closed unexpectedly (4002): "]);
    for (const line of ["token eyJhbGciOiJIUzI1NiJ9.e30.x", "guest 0f8fad5b-d9cb-469f-a165-70867728950e joined", "hand: 3, 14, 25, 36"]) {
      assert.throws(() => checkConsoleLines([line]), assert.AssertionError, line);
    }
  });
});
