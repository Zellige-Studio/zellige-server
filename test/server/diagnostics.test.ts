/**
 * Matchmaking diagnostics (M2.3 Decision Record rev 7, decision 7e, Option ii).
 */
import assert from "assert";
import { logger } from "colyseus";
import { installConsoleGuard } from "../identity/support/fixtures.js";
import { DIAGNOSTIC_METHOD_ALLOW_LIST, MATCHMAKING_ERROR_EVENT, createDiagnostics } from "../../src/server/diagnostics.js";
import { M23_EXPOSED_METHODS } from "../../src/server/publicErrors.js";

function capture() {
  const lines: string[] = [];
  return { lines, diagnostics: createDiagnostics((line) => lines.push(line)) };
}

const KEYS = ["errorClass", "event", "method", "originalCode"];

describe("server/diagnostics (decision 7e)", () => {
  describe("injected sink", () => {
    installConsoleGuard();

    it("emits exactly one JSON line per call with only the four keys", () => {
      const { lines, diagnostics } = capture();
      diagnostics.matchmakingErrorSanitised({ method: "joinOrCreate", originalCode: 523, errorClass: "ServerError" });
      assert.strictEqual(lines.length, 1);
      assert.ok(!lines[0].includes("\n"));
      const record = JSON.parse(lines[0]);
      assert.deepStrictEqual(Object.keys(record).sort(), KEYS);
      assert.deepStrictEqual(record, {
        event: "matchmaking_error_sanitised",
        method: "joinOrCreate",
        originalCode: 523,
        errorClass: "ServerError",
      });
      assert.strictEqual(MATCHMAKING_ERROR_EVENT, "matchmaking_error_sanitised");

      diagnostics.matchmakingErrorSanitised({ method: "reconnect", originalCode: 7101, errorClass: "Error" });
      assert.strictEqual(lines.length, 2);
    });

    it("the method allow-list is exactly the M2.3 exposed methods (7e; decision 10, 10-ii)", () => {
      assert.deepStrictEqual([...DIAGNOSTIC_METHOD_ALLOW_LIST], [...M23_EXPOSED_METHODS]);
      assert.deepStrictEqual([...DIAGNOSTIC_METHOD_ALLOW_LIST], ["joinOrCreate", "reconnect"]);
      assert.ok(Object.isFrozen(DIAGNOSTIC_METHOD_ALLOW_LIST));
    });

    it('maps the non-exposed methods create, join and joinById to "other"', () => {
      for (const method of ["create", "join", "joinById"]) {
        const { lines, diagnostics } = capture();
        diagnostics.matchmakingErrorSanitised({ method, originalCode: 1, errorClass: "Error" });
        assert.strictEqual(JSON.parse(lines[0]).method, "other");
      }
    });

    it("keeps every allow-listed method", () => {
      for (const method of ["joinOrCreate", "reconnect"]) {
        const { lines, diagnostics } = capture();
        diagnostics.matchmakingErrorSanitised({ method, originalCode: 1, errorClass: "Error" });
        assert.strictEqual(JSON.parse(lines[0]).method, method);
      }
    });

    it("keeps every allow-listed error class", () => {
      for (const errorClass of ["Error", "ServerError", "SeatReservationError", "TypeError", "RangeError", "SyntaxError"]) {
        const { lines, diagnostics } = capture();
        diagnostics.matchmakingErrorSanitised({ method: "join", originalCode: 1, errorClass });
        assert.strictEqual(JSON.parse(lines[0]).errorClass, errorClass);
      }
    });

    it('falls back to "other" for any method outside the allow-list', () => {
      for (const method of ["evil", "JOINORCREATE", "joinOrCreate ", "", undefined, null, 5, {}, ["join"], "__proto__"]) {
        const { lines, diagnostics } = capture();
        diagnostics.matchmakingErrorSanitised({ method, originalCode: 1, errorClass: "Error" });
        assert.strictEqual(JSON.parse(lines[0]).method, "other");
      }
    });

    it('falls back to "none" for a code that is not a safe integer', () => {
      for (const originalCode of [undefined, null, "523", 1.5, NaN, Infinity, 2 ** 60, {}, true]) {
        const { lines, diagnostics } = capture();
        diagnostics.matchmakingErrorSanitised({ method: "join", originalCode, errorClass: "Error" });
        assert.strictEqual(JSON.parse(lines[0]).originalCode, "none");
      }
      const { lines, diagnostics } = capture();
      diagnostics.matchmakingErrorSanitised({ method: "join", originalCode: -3, errorClass: "Error" });
      assert.strictEqual(JSON.parse(lines[0]).originalCode, -3);
    });

    it('falls back to "Other" for any error class outside the allow-list', () => {
      for (const errorClass of ["HackerError", "error", "Object", "", undefined, null, 7, {}, "ServerError\n"]) {
        const { lines, diagnostics } = capture();
        diagnostics.matchmakingErrorSanitised({ method: "join", originalCode: 1, errorClass });
        assert.strictEqual(JSON.parse(lines[0]).errorClass, "Other");
      }
    });

    it("never includes sentinel messages, stacks, guest ids, room ids, tokens or URLs", () => {
      const sentinels = {
        message: "msg-sentinel-90210",
        stack: "stack-sentinel-at-file.ts:1:1",
        guestId: "guest-sentinel-3c1f",
        roomId: "room-sentinel-77aa",
        token: "eyJsentinel.token.value",
        url: "/matchmake/joinOrCreate/ronda?q=sentinel-query",
      };
      const { lines, diagnostics } = capture();
      diagnostics.matchmakingErrorSanitised({
        method: sentinels.url,
        originalCode: sentinels.token,
        errorClass: sentinels.message,
        ...({ message: sentinels.message, stack: sentinels.stack, guestId: sentinels.guestId, roomId: sentinels.roomId } as object),
      } as { method: unknown; originalCode: unknown; errorClass: unknown });
      assert.strictEqual(lines.length, 1);
      for (const s of Object.values(sentinels)) assert.ok(!lines[0].includes(s), `diagnostic must not contain ${s}`);
      assert.ok(!lines[0].includes("eyJ"));
      assert.deepStrictEqual(JSON.parse(lines[0]), {
        event: "matchmaking_error_sanitised",
        method: "other",
        originalCode: "none",
        errorClass: "Other",
      });
    });

    it("tolerates a missing input object", () => {
      const { lines, diagnostics } = capture();
      diagnostics.matchmakingErrorSanitised(undefined as never);
      assert.deepStrictEqual(JSON.parse(lines[0]), {
        event: "matchmaking_error_sanitised",
        method: "other",
        originalCode: "none",
        errorClass: "Other",
      });
    });
  });

  describe("default sink (Colyseus logger.warn)", () => {
    // Intentionally exercises the default sink: `logger.warn` is spied instead of the console guard.
    it("writes exactly one line through logger.warn", () => {
      const target = logger as unknown as { warn: (...a: unknown[]) => void };
      const saved = target.warn;
      const calls: unknown[][] = [];
      target.warn = (...args: unknown[]) => {
        calls.push(args);
      };
      try {
        createDiagnostics().matchmakingErrorSanitised({ method: "reconnect", originalCode: 520, errorClass: "ServerError" });
      } finally {
        target.warn = saved;
      }
      assert.strictEqual(calls.length, 1);
      assert.strictEqual(calls[0].length, 1);
      assert.deepStrictEqual(JSON.parse(calls[0][0] as string), {
        event: "matchmaking_error_sanitised",
        method: "reconnect",
        originalCode: 520,
        errorClass: "ServerError",
      });
    });
  });
});
