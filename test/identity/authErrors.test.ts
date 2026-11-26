/**
 * The error contract (M2.2 Decision Contract rev. 5, §6.2; DC-IR14 option B, DC-ERRNAMES).
 */
import assert from "assert";
import { readFileSync } from "node:fs";
import { installConsoleGuard } from "./support/fixtures.js";
import {
  AUTH_COLYSEUS_CODE,
  AUTH_ERROR_NAMES,
  AUTH_HTTP_STATUS,
  PAYLOAD_TOO_LARGE_STATUS,
  isAuthErrorName,
  matchmakingHttpStatus,
} from "../../src/protocol/authErrors.js";

describe("identity/authErrors (§6.2)", () => {
  installConsoleGuard();
  it("defines exactly the 14 symbolic names of §6.2", () => {
    assert.deepStrictEqual([...AUTH_ERROR_NAMES].sort(), [
      "ALREADY_IN_MATCH", "AUTH_EXPIRED", "AUTH_INVALID", "AUTH_REQUIRED", "INTERNAL_ERROR", "INVALID_OPTIONS",
      "INVALID_REQUEST", "INVITE_INVALID", "JOIN_TOKEN_CONSUMED", "RATE_LIMITED", "ROOM_NOT_JOINABLE",
      "SERVER_DRAINING", "TEMPORARILY_UNAVAILABLE", "UPDATE_REQUIRED",
    ]);
    assert.ok(Object.isFrozen(AUTH_ERROR_NAMES));
  });

  it("uses option B Colyseus codes 7101–7113 exactly as §6.2, unique, with INVALID_REQUEST HTTP-only", () => {
    assert.deepStrictEqual({ ...AUTH_COLYSEUS_CODE }, {
      AUTH_REQUIRED: 7101, AUTH_INVALID: 7102, AUTH_EXPIRED: 7103, JOIN_TOKEN_CONSUMED: 7104,
      UPDATE_REQUIRED: 7105, ALREADY_IN_MATCH: 7106, SERVER_DRAINING: 7107, RATE_LIMITED: 7108,
      INVALID_OPTIONS: 7109, INVITE_INVALID: 7110, ROOM_NOT_JOINABLE: 7111, INTERNAL_ERROR: 7112,
      TEMPORARILY_UNAVAILABLE: 7113,
    });
    const codes = Object.values(AUTH_COLYSEUS_CODE);
    assert.strictEqual(new Set(codes).size, codes.length);
    assert.strictEqual(AUTH_COLYSEUS_CODE.INVALID_REQUEST, undefined);
  });

  it("collides with no Colyseus ErrorCode/CloseCode and no HTTP status", () => {
    const colyseus = [520, 521, 522, 523, 524, 525, 526, 4217, 1000, 1001, 1005, 1006, 4000, 4001, 4002, 4003, 4010];
    for (const c of Object.values(AUTH_COLYSEUS_CODE)) {
      assert.ok(!colyseus.includes(c as number));
      assert.ok((c as number) > 599);
    }
  });

  it("maps HTTP API statuses per §6.2", () => {
    assert.deepStrictEqual({ ...AUTH_HTTP_STATUS }, {
      AUTH_REQUIRED: 401, AUTH_INVALID: 401, AUTH_EXPIRED: 401, RATE_LIMITED: 429,
      TEMPORARILY_UNAVAILABLE: 503, INVALID_REQUEST: 400, INVITE_INVALID: 404, INTERNAL_ERROR: 500,
    });
    assert.strictEqual(PAYLOAD_TOO_LARGE_STATUS, 413);
  });

  it("maps matchmaking codes to standard HTTP statuses (option B), none for 7111 or foreign codes", () => {
    const expected: Record<number, number> = {
      7101: 401, 7102: 401, 7103: 401, 7104: 401, 7105: 426, 7106: 409, 7107: 503,
      7108: 429, 7109: 400, 7110: 404, 7112: 500, 7113: 503,
    };
    for (const [code, status] of Object.entries(expected)) assert.strictEqual(matchmakingHttpStatus(Number(code)), status);
    for (const c of [7111, 523, 525, 7100, 7114, 0]) assert.strictEqual(matchmakingHttpStatus(c), undefined);
  });

  it("recognises names", () => {
    assert.ok(isAuthErrorName("AUTH_INVALID"));
    for (const v of ["auth_invalid", "STALE_SEQ", "", 7102, null, undefined]) assert.ok(!isAuthErrorName(v));
  });

  it("imports nothing from Colyseus (pure mapping; wiring is M2.3)", () => {
    const src = readFileSync(new URL("../../src/protocol/authErrors.ts", import.meta.url), "utf8");
    assert.ok(!/from\s+["'](colyseus|@colyseus\/)/.test(src));
  });
});
