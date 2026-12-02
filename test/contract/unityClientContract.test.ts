/**
 * Contract-drift test (M2.3 Implementation Plan rev 4, §5.2 "Contract drift", decision 5 "Stage 6";
 * extended for contractVersion 1.1.0 by the M2.4 Implementation Plan rev 1, §2.10, decision H, AM-9).
 *
 * `docs/contracts/Unity_Client_Contract.json` is the machine-readable Unity Client Contract. This
 * suite fails whenever the code and the contract disagree: constants are compared with the
 * modules that define them, and the HTTP surface is probed on a live server built from the real
 * composition (`createServerServices` + `createAppConfig`).
 */
import assert from "assert";
import { readFileSync } from "node:fs";
import { CloseCode, ServerError } from "colyseus";
import { RANKS, SUITS, cardFromId, cardId } from "../../src/game/index.js";
import { DISPLAY_NAME_FALLBACK, DISPLAY_NAME_MAX_RAW_CODE_POINTS } from "../../src/identity/displayName.js";
import { GUEST_TOKEN_DEFAULTS } from "../../src/identity/guestTokens.js";
import { CLIENT_VERSION_PATTERN, PLATFORMS } from "../../src/identity/http.js";
import { JOIN_TOKEN_DEFAULTS } from "../../src/identity/joinTokens.js";
import { RATE_LIMITS } from "../../src/identity/rateLimiter.js";
import { AUTH_COLYSEUS_CODE, matchmakingHttpStatus } from "../../src/protocol/authErrors.js";
import { CACHED_COMMAND_CODES, UNCACHED_COMMAND_CODES } from "../../src/protocol/codes.js";
import type {
  CommandResult,
  MatchEventsMessage,
  MatchFinishedMessage,
  MatchSnapshot,
  PresenceMessage,
  RosterSeat,
  RosterSnapshot,
  TurnOptions,
  WelcomeMessage,
} from "../../src/protocol/dto.js";
import { Suit } from "../../src/game/card.js";
import { CLIENT_MESSAGE, SERVER_MESSAGE } from "../../src/protocol/messages.js";
import { validateAnnounce, validatePlayCard, validateResync, validateSetReady } from "../../src/protocol/validation.js";
import { PROTOCOL_VERSION, RULESET_VERSION } from "../../src/protocol/version.js";
import {
  COMMAND_BURST,
  COMMANDS_PER_SECOND,
  FINISHED_LINGER_MS,
  INACTIVITY_ABORT_MS,
  MAX_COMMANDS_PER_SEAT,
  PUBLIC_WAITING_TTL_MS,
  RESYNC_MIN_INTERVAL_MS,
  READY_TIMEOUT_MS,
  ROOM_NAME,
  SEAT_COUNT,
  SERVER_REMOVAL_CLOSE_CODE,
} from "../../src/rooms/roomConfig.js";
import { READY_TIMEOUT } from "../../src/rooms/roomMessages.js";
import { RondaRoomState, SeatState } from "../../src/rooms/schema/RondaRoomState.js";
import { M23_EXPOSED_METHODS, sanitizeMatchmakingError } from "../../src/server/publicErrors.js";
import { bootTestServer, type TestServer } from "../integration/support/server.js";

const ROOT = new URL("../../", import.meta.url);
const contract = JSON.parse(readFileSync(new URL("docs/contracts/Unity_Client_Contract.json", ROOT), "utf8"));
const markdown = readFileSync(new URL("docs/contracts/Unity_Client_Contract.md", ROOT), "utf8");

const sorted = (xs: readonly string[]): string[] => [...xs].sort();

/**
 * Every key of each server-message DTO, checked at compile time: `satisfies Record<keyof T, true>`
 * fails `tsc` when a DTO gains or loses a field, so this list cannot silently drift from `dto.ts`.
 */
const DTO_KEYS: Record<string, readonly string[]> = {
  welcome: Object.keys({ protocolVersion: true, rulesetVersion: true, roomId: true, yourSeat: true, seatCount: true, visibility: true, phase: true, yourLastSeq: true, inviteCode: true } satisfies Record<keyof WelcomeMessage, true>),
  presence: Object.keys({ seat: true, status: true, graceRemainingMs: true } satisfies Record<keyof PresenceMessage, true>),
  command_result: Object.keys({ seq: true, ok: true, code: true, expectedSeq: true, sealed: true, roster: true } satisfies Record<keyof CommandResult, true>),
  match_snapshot: Object.keys({
    eventSeq: true, yourLastSeq: true, phase: true, yourSeat: true, dealer: true, currentPlayer: true, deckRound: true, dealNumber: true,
    scores: true, pileCounts: true, stockCount: true, table: true, yourHand: true, handCounts: true, announceWindowOpen: true,
    yourSealedAnnouncements: true, seats: true, legalCardIds: true, announceableRanks: true, capturePreviews: true, result: true,
  } satisfies Record<keyof MatchSnapshot, true>),
  match_events: Object.keys({ fromSeq: true, toSeq: true, events: true } satisfies Record<keyof MatchEventsMessage, true>),
  match_finished: Object.keys({ reason: true, winnerSeat: true, scores: true, finalEventSeq: true } satisfies Record<keyof MatchFinishedMessage, true>),
  turn_options: Object.keys({ eventSeq: true, legalCardIds: true, announceableRanks: true, capturePreviews: true } satisfies Record<keyof TurnOptions, true>),
  matchmaking_timeout: [],
  ready_timeout: [],
};
const ROSTER_KEYS = Object.keys({ rosterVersion: true, seats: true } satisfies Record<keyof RosterSnapshot, true>);
const ROSTER_SEAT_KEYS = Object.keys({ seat: true, displayName: true, connected: true, ready: true } satisfies Record<keyof RosterSeat, true>);

/** Declared Schema fields of a builder class: name → type ("string", "uint8", …, or the child class). */
function schemaFields(klass: object): Record<string, unknown> {
  const metadata = (klass as Record<symbol, Record<string, { name: string; type: unknown }> | undefined>)[Symbol.metadata];
  assert.ok(metadata, "the class carries Schema metadata");
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(metadata).filter((k) => /^\d+$/.test(k))) out[metadata[key].name] = metadata[key].type;
  return out;
}

describe("contract drift: docs/contracts/Unity_Client_Contract.json vs the code", () => {
  describe("versions and document", () => {
    it("protocol and ruleset versions match the code", () => {
      assert.strictEqual(contract.protocolVersion, PROTOCOL_VERSION);
      assert.strictEqual(contract.rulesetVersion, RULESET_VERSION);
      assert.strictEqual(contract.matchmaking.joinOptions.protocolVersion.value, PROTOCOL_VERSION);
    });

    it("H-2: contractVersion is 1.1.0 and PROTOCOL_VERSION stays 1 (decision H)", () => {
      assert.strictEqual(contract.contractVersion, "1.1.0");
      assert.strictEqual(contract.milestone, "M2.4");
      assert.strictEqual(PROTOCOL_VERSION, 1);
      assert.strictEqual(contract.protocolVersion, 1);
    });

    it("the Markdown contract cites the JSON contractVersion", () => {
      assert.match(String(contract.contractVersion), /^\d+\.\d+\.\d+$/);
      assert.ok(markdown.includes(`contractVersion ${contract.contractVersion}`), "Unity_Client_Contract.md must cite `contractVersion <x.y.z>`");
    });

    it("every route and message carries a milestone and a live flag", () => {
      const items = [...contract.http.routes, contract.http.notFound, ...contract.clientMessages, ...contract.serverMessages, ...contract.closeCodes];
      for (const item of items) {
        assert.match(String(item.milestone), /^(M2\.\d|U-\d)$/, JSON.stringify(item));
        assert.strictEqual(typeof item.live, "boolean", JSON.stringify(item));
      }
    });
  });

  describe("HTTP API", () => {
    it("guest request rules match the identity router", () => {
      const guest = contract.http.routes.find((r: { path: string }) => r.path === "/api/v1/guest");
      assert.strictEqual(guest.clientVersionPattern, CLIENT_VERSION_PATTERN.source);
      assert.deepStrictEqual(sorted(guest.platforms), sorted(PLATFORMS));
    });

    it("token lifetimes and rate limits match the M2.2 defaults", () => {
      assert.strictEqual(contract.tokens.guestTokenLifetimeSeconds, GUEST_TOKEN_DEFAULTS.lifetimeSeconds);
      assert.strictEqual(contract.tokens.guestRefreshGraceSeconds, GUEST_TOKEN_DEFAULTS.refreshGraceSeconds);
      assert.strictEqual(contract.tokens.joinTokenLifetimeSeconds, JOIN_TOKEN_DEFAULTS.lifetimeSeconds);
      for (const [name, rule] of Object.entries(RATE_LIMITS)) {
        assert.deepStrictEqual(contract.rateLimits[name], { ...rule }, name);
      }
    });

    describe("live server", function () {
      this.timeout(30_000);
      let t: TestServer;
      before(async () => { t = await bootTestServer({ port: 2650 }); });
      after(async () => { await t?.close(); });

      it("each documented route exists and returns the documented response keys", async () => {
        const guest = await t.post("/api/v1/guest", { clientVersion: "0.3.0", platform: "editor" });
        assert.strictEqual(guest.status, 200);
        const byPath = new Map<string, { responseKeys: string[] }>(contract.http.routes.map((r: { path: string; responseKeys: string[] }) => [r.path, r]));
        assert.deepStrictEqual(sorted(Object.keys(guest.json)), sorted(byPath.get("/api/v1/guest").responseKeys));
        const refresh = await t.post("/api/v1/guest/refresh", {}, guest.json.token);
        assert.strictEqual(refresh.status, 200);
        assert.deepStrictEqual(sorted(Object.keys(refresh.json)), sorted(byPath.get("/api/v1/guest/refresh").responseKeys));
        const session = await t.post("/api/v1/session", {}, guest.json.token);
        assert.strictEqual(session.status, 200);
        assert.deepStrictEqual(sorted(Object.keys(session.json)), sorted(byPath.get("/api/v1/session").responseKeys));
        assert.strictEqual(session.json.expiresInSeconds, contract.tokens.joinTokenLifetimeSeconds);
      });

      it("unknown /api/v1 requests return the documented 404 body", async () => {
        const r = await fetch(`${t.baseUrl}/api/v1/does-not-exist`);
        assert.strictEqual(r.status, contract.http.notFound.status);
        assert.deepStrictEqual(await r.json(), contract.http.notFound.body);
      });
    });
  });

  describe("matchmaking and errors", () => {
    it("room name, exposed methods and join options match", () => {
      assert.strictEqual(contract.matchmaking.roomName, ROOM_NAME);
      assert.deepStrictEqual(contract.matchmaking.exposedMethods, [...M23_EXPOSED_METHODS]);
      assert.deepStrictEqual(contract.matchmaking.joinOptions.visibility.values, ["public"]);
      assert.strictEqual(contract.matchmaking.joinOptions.displayName.maxRawCodePoints, DISPLAY_NAME_MAX_RAW_CODE_POINTS);
      assert.strictEqual(contract.matchmaking.joinOptions.displayName.fallback, DISPLAY_NAME_FALLBACK);
    });

    it("application error codes, names and HTTP statuses match authErrors.ts exactly", () => {
      const documented = new Map<string, { code: number; httpStatus: number | null }>(
        contract.errors.application.map((e: { name: string; code: number; httpStatus: number | null }) => [e.name, e]),
      );
      assert.deepStrictEqual(sorted([...documented.keys()]), sorted(Object.keys(AUTH_COLYSEUS_CODE)));
      for (const [name, code] of Object.entries(AUTH_COLYSEUS_CODE)) {
        assert.strictEqual(documented.get(name).code, code, name);
        assert.strictEqual(documented.get(name).httpStatus, matchmakingHttpStatus(code) ?? null, name);
      }
    });

    it("Colyseus codes and the fallback match the public error sanitiser (decision 7a)", () => {
      for (const { code, name } of contract.errors.colyseus) {
        const { error } = sanitizeMatchmakingError(new ServerError(code, "raw detail"));
        assert.deepStrictEqual({ code: error.code, name: error.message }, { code, name });
      }
      const { error } = sanitizeMatchmakingError(new ServerError(523, "raw detail"));
      assert.deepStrictEqual({ code: error.code, name: error.message }, { code: contract.errors.everythingElse.code, name: contract.errors.everythingElse.name });
    });
  });

  describe("room", () => {
    it("seat count, timers and command cap match roomConfig.ts", () => {
      assert.strictEqual(contract.room.seatCount, SEAT_COUNT);
      assert.strictEqual(contract.room.waitingTtlSeconds * 1000, PUBLIC_WAITING_TTL_MS);
      assert.strictEqual(contract.room.readyTimeoutSeconds * 1000, READY_TIMEOUT_MS);
      assert.strictEqual(contract.room.maxCommandsPerSeat, MAX_COMMANDS_PER_SEAT);
    });

    it("A-6 / E-6 / G / AM-6: the M2.4 constants and the temporary inactivity abort match roomConfig.ts", () => {
      const r = contract.room;
      assert.strictEqual(r.inactivityAbort.seconds * 1000, INACTIVITY_ABORT_MS);
      assert.strictEqual(INACTIVITY_ABORT_MS, 600_000);
      assert.strictEqual(r.inactivityAbort.temporary, true, "decision A: the inactivity abort is marked temporary");
      assert.strictEqual(r.inactivityAbort.pendingMilestone, "M2.7");
      assert.strictEqual(r.finishedLingerSeconds * 1000, FINISHED_LINGER_MS);
      assert.strictEqual(FINISHED_LINGER_MS, 30_000);
      assert.strictEqual(r.commandRate.perSecond, COMMANDS_PER_SECOND);
      assert.strictEqual(r.commandRate.burst, COMMAND_BURST);
      assert.strictEqual(r.resyncIntervalSeconds * 1000, RESYNC_MIN_INTERVAL_MS);
      assert.strictEqual(r.commandRate.resultCode, "RATE_LIMITED");
    });

    it("visible phases include Finished and the documented message orders use real message names", () => {
      assert.deepStrictEqual(contract.room.visiblePhases, ["Waiting", "InProgress", "Finished"]);
      const known = new Set<string>([...Object.values(SERVER_MESSAGE), READY_TIMEOUT]);
      for (const [moment, order] of Object.entries(contract.room.messageOrder as Record<string, string[]>)) {
        for (const name of order) assert.ok(known.has(name), `${moment}: ${name}`);
      }
      assert.deepStrictEqual(contract.room.messageOrder.play, [SERVER_MESSAGE.COMMAND_RESULT, SERVER_MESSAGE.MATCH_EVENTS, SERVER_MESSAGE.TURN_OPTIONS]);
      assert.deepStrictEqual(contract.room.messageOrder.announce, [SERVER_MESSAGE.COMMAND_RESULT, SERVER_MESSAGE.TURN_OPTIONS]);
      assert.deepStrictEqual(contract.room.messageOrder.matchEnd, [SERVER_MESSAGE.COMMAND_RESULT, SERVER_MESSAGE.MATCH_EVENTS, SERVER_MESSAGE.MATCH_FINISHED]);
      assert.ok(!contract.room.messageOrder.start.includes(SERVER_MESSAGE.TURN_OPTIONS), "PQ-3: no turn_options with the start batch");
    });

    it("the public Schema fields and types match RondaRoomState and SeatState", () => {
      const room = schemaFields(RondaRoomState);
      const documentedRoom = contract.room.schema.RondaRoomState as Record<string, string>;
      assert.deepStrictEqual(sorted(Object.keys(room)), sorted(Object.keys(documentedRoom)));
      for (const [name, type] of Object.entries(room)) {
        if (name === "seats") {
          assert.strictEqual((type as { array: unknown }).array, SeatState);
          assert.strictEqual(documentedRoom.seats, "array<SeatState>");
        } else {
          assert.strictEqual(documentedRoom[name], type, name);
        }
      }
      assert.deepStrictEqual(schemaFields(SeatState), contract.room.schema.SeatState);
    });

    it("client message types and keys match the protocol; every client message is live in M2.4", () => {
      const types = contract.clientMessages.map((m: { type: string }) => m.type);
      assert.deepStrictEqual(sorted(types), sorted(Object.values(CLIENT_MESSAGE)));
      for (const m of contract.clientMessages) assert.strictEqual(m.live, true, m.type);
      const validators: Record<string, (input: unknown) => { issues?: unknown }> = {
        [CLIENT_MESSAGE.SET_READY]: validateSetReady,
        [CLIENT_MESSAGE.PLAY_CARD]: validatePlayCard,
        [CLIENT_MESSAGE.ANNOUNCE]: validateAnnounce,
        [CLIENT_MESSAGE.RESYNC]: validateResync,
      };
      const valueFor = (key: string): unknown => (key === "ready" ? true : key === "lastEventSeq" ? 0 : key === "cardId" ? 3 : key === "rank" ? 7 : 1);
      for (const m of contract.clientMessages as { type: string; keys: string[] }[]) {
        const sample = Object.fromEntries(m.keys.map((k) => [k, valueFor(k)]));
        const validate = validators[m.type];
        assert.strictEqual(validate(sample).issues, undefined, `the documented ${m.type} keys are accepted`);
        assert.ok(validate({ ...sample, extra: 1 }).issues !== undefined, `no undocumented ${m.type} key is accepted`);
        for (const k of m.keys) {
          const { [k]: _omitted, ...rest } = sample;
          assert.ok(validate(rest).issues !== undefined, `${m.type}: missing ${k} is refused`);
        }
      }
    });

    it("server message types match SERVER_MESSAGE plus ready_timeout; only server_notice is still future", () => {
      const types = contract.serverMessages.map((m: { type: string }) => m.type);
      assert.deepStrictEqual(sorted(types), sorted([...Object.values(SERVER_MESSAGE), READY_TIMEOUT]));
      const notLive = contract.serverMessages.filter((m: { live: boolean }) => !m.live).map((m: { type: string }) => m.type);
      assert.deepStrictEqual(notLive, [SERVER_MESSAGE.SERVER_NOTICE], "turn_options is live in M2.4; server_notice is M2.8");
      const finished = contract.serverMessages.find((m: { type: string }) => m.type === "match_finished");
      assert.deepStrictEqual(finished.reasonsLive, ["normal", "abandoned"]);
      assert.strictEqual(finished.provisional, true, "the abandoned outcomes stay provisional (decision I)");
    });

    it("live server-message payload keys (plus documented future keys) match the M2.1 DTOs exactly", () => {
      for (const m of contract.serverMessages.filter((x: { live: boolean }) => x.live)) {
        assert.ok(DTO_KEYS[m.type], `no DTO key list for live message ${m.type}`);
        const documented = [...(m.keys as string[]), ...((m.futureKeys as string[]) ?? [])];
        assert.deepStrictEqual(sorted(documented), sorted(DTO_KEYS[m.type]), m.type);
      }
      const cr = contract.serverMessages.find((m: { type: string }) => m.type === "command_result");
      assert.deepStrictEqual(sorted(cr.rosterKeys), sorted(ROSTER_KEYS));
      assert.deepStrictEqual(sorted(cr.rosterSeatKeys), sorted(ROSTER_SEAT_KEYS));
    });

    it("the command-limit outcome is encoded for both phases (Q-6, Q-6a)", () => {
      const limit = contract.room.commandLimit;
      assert.strictEqual(limit.maxCommandsPerSeat, MAX_COMMANDS_PER_SEAT);
      assert.strictEqual(limit.resultCode, "COMMAND_LIMIT");
      assert.ok((UNCACHED_COMMAND_CODES as readonly string[]).includes(limit.resultCode));
      assert.deepStrictEqual(limit.decisions, ["Q-6", "Q-6a"]);
      assert.match(limit.beforeStart, /only the offending player is removed/i);
      assert.match(limit.afterStart, /aborted for every seat/i);
      for (const text of [limit.beforeStart, limit.afterStart]) assert.match(text, /not executed or recorded/);
    });

    it("command-result codes match codes.ts", () => {
      const c = contract.commandResultCodes;
      const documented = [...c.cached, ...c.uncached, ...c.definedButNotSent];
      assert.deepStrictEqual(sorted(documented), sorted([...CACHED_COMMAND_CODES, ...UNCACHED_COMMAND_CODES]));
      for (const code of c.cached) assert.ok((CACHED_COMMAND_CODES as readonly string[]).includes(code), code);
      for (const code of c.uncached) assert.ok((UNCACHED_COMMAND_CODES as readonly string[]).includes(code), code);
      assert.deepStrictEqual(c.definedButNotSent, ["NOT_WAITING"], "only NOT_WAITING is never sent in M2.4");
      assert.ok(c.uncached.includes("RATE_LIMITED"), "RATE_LIMITED is emitted and uncached (decision G)");
      assert.ok(!("futureM2_4" in c) && !("definedButNotSentInM2_3" in c), "the M2.3 placeholder lists are gone");
    });

    it("projected event types match the M2.1 DTO union", () => {
      const dto = readFileSync(new URL("src/protocol/dto.ts", ROOT), "utf8");
      const declared = [...dto.matchAll(/readonly type: "([A-Za-z]+)";/g)].map((m) => m[1]);
      assert.deepStrictEqual(sorted(contract.projectedEventTypes), sorted(declared));
    });

    it("card ids follow suit * 10 + rank index", () => {
      assert.deepStrictEqual(contract.cardId.ranks, [...RANKS]);
      const suitNamesInIdOrder = [...SUITS].map((value) => Object.keys(Suit).find((name) => (Suit as Record<string, number>)[name] === value));
      assert.deepStrictEqual(contract.cardId.suits, suitNamesInIdOrder);
      for (let id = 0; id < 40; id++) {
        const card = cardFromId(id);
        assert.strictEqual(cardId(card), id);
        assert.strictEqual(id, card.suit * 10 + RANKS.indexOf(card.rank));
      }
    });

    it("close codes match the room and Colyseus", () => {
      const byCode = new Map<number, unknown>(contract.closeCodes.map((c: { code: number }) => [c.code, c]));
      assert.ok(byCode.has(SERVER_REMOVAL_CLOSE_CODE) && SERVER_REMOVAL_CLOSE_CODE === CloseCode.CONSENTED);
      assert.ok(byCode.has(CloseCode.WITH_ERROR));
      assert.ok(byCode.has(CloseCode.SERVER_SHUTDOWN));
      assert.match(contract.closeCodeRule, /Treat unlisted codes the same way/);
    });
  });
});
