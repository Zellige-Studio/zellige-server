/**
 * Public matchmaking error sanitisation (M2.3 Decision Record rev 7: decisions 7a, 7c, 7d as
 * amended by 10-ii, 7e, 8). Unit tests only: installation is exercised on fake controllers,
 * never on the global `matchMaker.controller`.
 */
import assert from "assert";
import { ServerError, matchMaker } from "colyseus";
import { installConsoleGuard } from "../identity/support/fixtures.js";
import { AUTH_COLYSEUS_CODE } from "../../src/protocol/authErrors.js";
import { createDiagnostics, type Diagnostics } from "../../src/server/diagnostics.js";
import {
  installMatchmakingErrorHandling,
  sanitizeMatchmakingError,
  uninstallMatchmakingErrorHandling,
  type MatchmakingControllerLike,
} from "../../src/server/publicErrors.js";

// Compile-time only: the real Colyseus controller satisfies the structural type.
const _realControllerFits: MatchmakingControllerLike = matchMaker.controller;
void _realControllerFits;

const RAW = "raw-sentinel-message room-7f3a guest-91bc eyJtoken /matchmake?x=1";

function errWith(code: unknown, message: string = RAW): Error {
  const e = new Error(message);
  (e as unknown as { code: unknown }).code = code;
  return e;
}

function assertPublic(result: { error: ServerError; mappedToInternal: boolean }, code: number, message: string, mappedToInternal: boolean): void {
  assert.ok(result.error instanceof ServerError, "public error must be a ServerError");
  assert.strictEqual(result.error.code, code);
  assert.strictEqual(result.error.message, message);
  assert.strictEqual(result.mappedToInternal, mappedToInternal);
}

/** A fake that mirrors Colyseus 0.18.30 `matchmaker/controller.mjs` behaviour. */
function fakeController(impl: (method: string, roomName: string, clientOptions: unknown, authOptions: unknown) => Promise<unknown>) {
  const calls: Array<{ self: unknown; args: unknown[] }> = [];
  const statusCalls: Array<{ self: unknown; code: number }> = [];
  const controller = {
    exposedMethods: ["joinOrCreate", "create", "join", "joinById", "reconnect"],
    standardHttpStatus: false,
    getHttpStatus(this: { standardHttpStatus: boolean }, code: number): number {
      statusCalls.push({ self: this, code });
      return Number.isInteger(code) && code >= 400 && code <= 599 ? code : 500;
    },
    async invokeMethod(this: { exposedMethods: string[] }, method: string, roomName: string, clientOptions: unknown = {}, authOptions?: unknown): Promise<any> {
      calls.push({ self: this, args: [method, roomName, clientOptions, authOptions] });
      if (this.exposedMethods.indexOf(method) === -1) {
        throw new ServerError(520, `invalid method "${method}"`);
      }
      try {
        return await impl(method, roomName, clientOptions, authOptions);
      } catch (e) {
        const err = e as { code?: unknown; message?: string };
        throw new ServerError((typeof err.code === "number" && err.code) || 523, err.message);
      }
    },
  };
  return { controller, calls, statusCalls };
}

function captureDiagnostics(): { lines: string[]; diagnostics: Diagnostics } {
  const lines: string[] = [];
  return { lines, diagnostics: createDiagnostics((line) => lines.push(line)) };
}

async function rejection(p: Promise<unknown>): Promise<ServerError> {
  try {
    await p;
  } catch (e) {
    return e as ServerError;
  }
  assert.fail("expected a rejection");
}

describe("server/publicErrors (decision 7)", () => {
  installConsoleGuard();

  describe("sanitizeMatchmakingError: the exact 7a table", () => {
    const entries = Object.entries(AUTH_COLYSEUS_CODE) as Array<[string, number]>;

    it("covers all of 7101–7113", () => {
      assert.deepStrictEqual(entries.map(([, c]) => c).sort((a, b) => a - b), Array.from({ length: 13 }, (_, i) => 7101 + i));
    });

    for (const [name, code] of entries) {
      it(`${code} with message "${name}" passes through unchanged`, () => {
        assertPublic(sanitizeMatchmakingError(new ServerError(code, name)), code, name, false);
        assertPublic(sanitizeMatchmakingError(errWith(code, name)), code, name, false);
      });

      it(`${code} with any other message → 7112 INTERNAL_ERROR`, () => {
        assertPublic(sanitizeMatchmakingError(new ServerError(code, RAW)), 7112, "INTERNAL_ERROR", true);
        assertPublic(sanitizeMatchmakingError(new ServerError(code, `${name} `)), 7112, "INTERNAL_ERROR", true);
        assertPublic(sanitizeMatchmakingError(new ServerError(code, name.toLowerCase())), 7112, "INTERNAL_ERROR", true);
        assertPublic(sanitizeMatchmakingError(new ServerError(code, "")), 7112, "INTERNAL_ERROR", true);
        assertPublic(sanitizeMatchmakingError({ code }), 7112, "INTERNAL_ERROR", true);
      });
    }

    it("a 7101–7113 code with another code's name → 7112 INTERNAL_ERROR", () => {
      assertPublic(sanitizeMatchmakingError(new ServerError(7101, "AUTH_INVALID")), 7112, "INTERNAL_ERROR", true);
      assertPublic(sanitizeMatchmakingError(new ServerError(7106, "INTERNAL_ERROR")), 7112, "INTERNAL_ERROR", true);
    });

    const colyseusRows: Array<[number, string]> = [
      [520, "MATCHMAKE_NO_HANDLER"],
      [521, "MATCHMAKE_INVALID_CRITERIA"],
      [522, "MATCHMAKE_INVALID_ROOM_ID"],
      [524, "MATCHMAKE_EXPIRED"],
      [525, "AUTH_FAILED"],
      [526, "APPLICATION_ERROR"],
    ];
    for (const [code, name] of colyseusRows) {
      it(`${code} → ${code} "${name}" (raw message dropped)`, () => {
        assertPublic(sanitizeMatchmakingError(new ServerError(code, RAW)), code, name, false);
        assertPublic(sanitizeMatchmakingError(new ServerError(code, `invalid method "create"`)), code, name, false);
        assertPublic(sanitizeMatchmakingError(errWith(code)), code, name, false);
      });
    }

    it('523 → 7112 "INTERNAL_ERROR"', () => {
      assertPublic(sanitizeMatchmakingError(new ServerError(523, RAW)), 7112, "INTERNAL_ERROR", true);
      assertPublic(sanitizeMatchmakingError(new ServerError(523, "INTERNAL_ERROR")), 7112, "INTERNAL_ERROR", true);
    });

    it('any other numeric code → 7112 "INTERNAL_ERROR"', () => {
      for (const code of [0, 1, 400, 401, 404, 500, 503, 519, 527, 4217, 7100, 7114, 7101.5, -7101, NaN, Infinity]) {
        assertPublic(sanitizeMatchmakingError(new ServerError(code, RAW)), 7112, "INTERNAL_ERROR", true);
      }
    });

    it('no numeric code → 7112 "INTERNAL_ERROR"', () => {
      const values: unknown[] = [
        new Error(RAW),
        new TypeError(RAW),
        errWith("7101", "AUTH_REQUIRED"),
        errWith("520"),
        errWith(undefined),
        errWith(null),
        { message: "AUTH_REQUIRED" },
        RAW,
        42,
        null,
        undefined,
        Object.create(null),
      ];
      for (const v of values) assertPublic(sanitizeMatchmakingError(v), 7112, "INTERNAL_ERROR", true);
    });

    it("tolerates hostile getters without throwing", () => {
      const hostileCode = { get code(): number { throw new Error(RAW); }, message: "AUTH_REQUIRED" };
      assertPublic(sanitizeMatchmakingError(hostileCode), 7112, "INTERNAL_ERROR", true);
      const hostileMessage = { code: 7101, get message(): string { throw new Error(RAW); } };
      assertPublic(sanitizeMatchmakingError(hostileMessage), 7112, "INTERNAL_ERROR", true);
      const proxy = new Proxy({}, { get() { throw new Error(RAW); } });
      assertPublic(sanitizeMatchmakingError(proxy), 7112, "INTERNAL_ERROR", true);
    });

    it("always returns a fresh error whose message never contains raw text", () => {
      const input = new ServerError(7101, "AUTH_REQUIRED");
      const { error } = sanitizeMatchmakingError(input);
      assert.notStrictEqual(error, input);
      for (const v of [new ServerError(523, RAW), new ServerError(520, RAW), errWith(7102)]) {
        assert.ok(!sanitizeMatchmakingError(v).error.message.includes("sentinel"));
      }
    });
  });

  describe("installMatchmakingErrorHandling on a fake controller", () => {
    it("passes successful results through unchanged, with the original bound to the controller", async () => {
      const result = { room: { roomId: "r" }, sessionId: "s" };
      const { controller, calls } = fakeController(async () => result);
      const { lines, diagnostics } = captureDiagnostics();
      installMatchmakingErrorHandling(controller, diagnostics);
      try {
        const opts = { visibility: "public" };
        const auth = { token: "t" };
        assert.strictEqual(await controller.invokeMethod("joinOrCreate", "ronda", opts, auth), result);
        assert.strictEqual(calls.length, 1);
        assert.strictEqual(calls[0].self, controller);
        assert.deepStrictEqual(calls[0].args, ["joinOrCreate", "ronda", opts, auth]);
        assert.strictEqual(calls[0].args[2], opts);
        assert.deepStrictEqual(lines, []);
      } finally {
        uninstallMatchmakingErrorHandling(controller);
      }
    });

    it("maps a plain error (523 inside Colyseus) to 7112 and emits exactly one diagnostic", async () => {
      const { controller } = fakeController(async () => {
        throw new TypeError(RAW);
      });
      const { lines, diagnostics } = captureDiagnostics();
      installMatchmakingErrorHandling(controller, diagnostics);
      try {
        const err = await rejection(controller.invokeMethod("joinOrCreate", "ronda", {}));
        assert.ok(err instanceof ServerError);
        assert.strictEqual(err.code, 7112);
        assert.strictEqual(err.message, "INTERNAL_ERROR");
        assert.strictEqual(lines.length, 1);
        assert.deepStrictEqual(JSON.parse(lines[0]), {
          event: "matchmaking_error_sanitised",
          method: "joinOrCreate",
          originalCode: 523,
          errorClass: "ServerError",
        });
        assert.ok(!lines[0].includes("sentinel"));
        assert.ok(!lines[0].includes("ronda"));
      } finally {
        uninstallMatchmakingErrorHandling(controller);
      }
    });

    it("passes a well-formed 7101–7113 error through without a diagnostic", async () => {
      const { controller } = fakeController(async () => {
        throw new ServerError(7106, "ALREADY_IN_MATCH");
      });
      const { lines, diagnostics } = captureDiagnostics();
      installMatchmakingErrorHandling(controller, diagnostics);
      try {
        const err = await rejection(controller.invokeMethod("joinOrCreate", "ronda", {}));
        assert.strictEqual(err.code, 7106);
        assert.strictEqual(err.message, "ALREADY_IN_MATCH");
        assert.deepStrictEqual(lines, []);
      } finally {
        uninstallMatchmakingErrorHandling(controller);
      }
    });

    it("maps a 7101–7113 code with a raw message to 7112 with one diagnostic", async () => {
      const { controller } = fakeController(async () => {
        throw new ServerError(7102, RAW);
      });
      const { lines, diagnostics } = captureDiagnostics();
      installMatchmakingErrorHandling(controller, diagnostics);
      try {
        const err = await rejection(controller.invokeMethod("reconnect", "ronda", {}));
        assert.strictEqual(err.code, 7112);
        assert.strictEqual(err.message, "INTERNAL_ERROR");
        assert.strictEqual(lines.length, 1);
        assert.deepStrictEqual(JSON.parse(lines[0]), {
          event: "matchmaking_error_sanitised",
          method: "reconnect",
          originalCode: 7102,
          errorClass: "ServerError",
        });
      } finally {
        uninstallMatchmakingErrorHandling(controller);
      }
    });

    it("maps Colyseus codes to their fixed names without a diagnostic", async () => {
      for (const [code, name] of [[522, "MATCHMAKE_INVALID_ROOM_ID"], [524, "MATCHMAKE_EXPIRED"], [525, "AUTH_FAILED"]] as const) {
        const { controller } = fakeController(async () => {
          throw new ServerError(code, RAW);
        });
        const { lines, diagnostics } = captureDiagnostics();
        installMatchmakingErrorHandling(controller, diagnostics);
        try {
          const err = await rejection(controller.invokeMethod("reconnect", "ronda", {}));
          assert.strictEqual(err.code, code);
          assert.strictEqual(err.message, name);
          assert.deepStrictEqual(lines, []);
        } finally {
          uninstallMatchmakingErrorHandling(controller);
        }
      }
    });

    it('10-ii: exposedMethods becomes ["joinOrCreate","reconnect"]; create/join/joinById → 520 MATCHMAKE_NO_HANDLER', async () => {
      const { controller } = fakeController(async () => ({ ok: true }));
      const { lines, diagnostics } = captureDiagnostics();
      installMatchmakingErrorHandling(controller, diagnostics);
      try {
        assert.deepStrictEqual(controller.exposedMethods, ["joinOrCreate", "reconnect"]);
        for (const method of ["create", "join", "joinById", "evil"]) {
          const err = await rejection(controller.invokeMethod(method, "ronda", {}));
          assert.strictEqual(err.code, 520);
          assert.strictEqual(err.message, "MATCHMAKE_NO_HANDLER");
        }
        assert.deepStrictEqual(lines, []);
      } finally {
        uninstallMatchmakingErrorHandling(controller);
      }
    });

    it("the diagnostic method falls back to \"other\" for any non-exposed method name", async () => {
      const { controller } = fakeController(async () => ({}));
      controller.invokeMethod = async function (): Promise<any> {
        throw new Error(RAW);
      };
      const { lines, diagnostics } = captureDiagnostics();
      installMatchmakingErrorHandling(controller, diagnostics);
      try {
        const methods = ["evil-method-sentinel", "create", "join", "joinById"];
        for (const method of methods) {
          await rejection(controller.invokeMethod(method, "ronda", {}));
        }
        assert.strictEqual(lines.length, methods.length);
        for (const line of lines) {
          assert.deepStrictEqual(JSON.parse(line), {
            event: "matchmaking_error_sanitised",
            method: "other",
            originalCode: "none",
            errorClass: "Error",
          });
        }
      } finally {
        uninstallMatchmakingErrorHandling(controller);
      }
    });

    it("a throwing diagnostics sink never changes the public error", async () => {
      const { controller } = fakeController(async () => {
        throw new Error(RAW);
      });
      installMatchmakingErrorHandling(controller, createDiagnostics(() => {
        throw new Error("sink-sentinel");
      }));
      try {
        const err = await rejection(controller.invokeMethod("joinOrCreate", "ronda", {}));
        assert.strictEqual(err.code, 7112);
        assert.strictEqual(err.message, "INTERNAL_ERROR");
      } finally {
        uninstallMatchmakingErrorHandling(controller);
      }
    });

    it("7c: getHttpStatus uses matchmakingHttpStatus, else the original (bound to the controller)", () => {
      const { controller, statusCalls } = fakeController(async () => ({}));
      const { diagnostics } = captureDiagnostics();
      installMatchmakingErrorHandling(controller, diagnostics);
      try {
        assert.strictEqual(controller.getHttpStatus(7102), 401);
        assert.strictEqual(controller.getHttpStatus(7105), 426);
        assert.strictEqual(controller.getHttpStatus(7112), 500);
        assert.strictEqual(statusCalls.length, 0, "contract codes never reach the original");

        assert.strictEqual(controller.getHttpStatus(524), 524);
        assert.strictEqual(controller.getHttpStatus(520), 520);
        assert.strictEqual(controller.getHttpStatus(7111), 500, "7111 has no contract status: original decides");
        assert.deepStrictEqual(statusCalls.map((c) => c.code), [524, 520, 7111]);
        for (const c of statusCalls) assert.strictEqual(c.self, controller);
      } finally {
        uninstallMatchmakingErrorHandling(controller);
      }
    });

    it("decision 8: standardHttpStatus is left untouched", () => {
      const { controller } = fakeController(async () => ({}));
      installMatchmakingErrorHandling(controller, captureDiagnostics().diagnostics);
      try {
        assert.strictEqual(controller.standardHttpStatus, false);
      } finally {
        uninstallMatchmakingErrorHandling(controller);
      }
      assert.strictEqual(controller.standardHttpStatus, false);
    });

    it("is idempotent: a second install never double-wraps and only retargets diagnostics", async () => {
      const { controller } = fakeController(async () => {
        throw new Error(RAW);
      });
      const first = captureDiagnostics();
      const second = captureDiagnostics();
      installMatchmakingErrorHandling(controller, first.diagnostics);
      const wrappedInvoke = controller.invokeMethod;
      const wrappedStatus = controller.getHttpStatus;
      installMatchmakingErrorHandling(controller, second.diagnostics);
      try {
        assert.strictEqual(controller.invokeMethod, wrappedInvoke);
        assert.strictEqual(controller.getHttpStatus, wrappedStatus);
        assert.deepStrictEqual(controller.exposedMethods, ["joinOrCreate", "reconnect"]);
        const err = await rejection(controller.invokeMethod("joinOrCreate", "ronda", {}));
        assert.strictEqual(err.code, 7112);
        assert.strictEqual(first.lines.length, 0);
        assert.strictEqual(second.lines.length, 1, "exactly one diagnostic per mapped error");
      } finally {
        uninstallMatchmakingErrorHandling(controller);
      }
    });

    it("uninstall restores the exact originals and is a no-op when not installed", () => {
      const { controller } = fakeController(async () => ({}));
      const originalInvoke = controller.invokeMethod;
      const originalStatus = controller.getHttpStatus;
      const originalExposed = controller.exposedMethods;
      const originalExposedCopy = [...originalExposed];

      uninstallMatchmakingErrorHandling(controller);
      assert.strictEqual(controller.invokeMethod, originalInvoke);

      installMatchmakingErrorHandling(controller, captureDiagnostics().diagnostics);
      installMatchmakingErrorHandling(controller, captureDiagnostics().diagnostics);
      assert.notStrictEqual(controller.invokeMethod, originalInvoke);
      assert.notStrictEqual(controller.getHttpStatus, originalStatus);
      assert.notStrictEqual(controller.exposedMethods, originalExposed);

      uninstallMatchmakingErrorHandling(controller);
      assert.strictEqual(controller.invokeMethod, originalInvoke);
      assert.strictEqual(controller.getHttpStatus, originalStatus);
      assert.strictEqual(controller.exposedMethods, originalExposed);
      assert.deepStrictEqual(controller.exposedMethods, originalExposedCopy, "original array not mutated");
      assert.strictEqual(controller.standardHttpStatus, false);

      uninstallMatchmakingErrorHandling(controller);
      assert.strictEqual(controller.invokeMethod, originalInvoke);
    });

    it("can be reinstalled after uninstall", async () => {
      const { controller } = fakeController(async () => {
        throw new Error(RAW);
      });
      installMatchmakingErrorHandling(controller, captureDiagnostics().diagnostics);
      uninstallMatchmakingErrorHandling(controller);
      const again = captureDiagnostics();
      installMatchmakingErrorHandling(controller, again.diagnostics);
      try {
        const err = await rejection(controller.invokeMethod("joinOrCreate", "ronda", {}));
        assert.strictEqual(err.code, 7112);
        assert.strictEqual(again.lines.length, 1);
      } finally {
        uninstallMatchmakingErrorHandling(controller);
      }
    });

    it("installations on different controllers are independent", () => {
      const a = fakeController(async () => ({}));
      const b = fakeController(async () => ({}));
      const bInvoke = b.controller.invokeMethod;
      installMatchmakingErrorHandling(a.controller, captureDiagnostics().diagnostics);
      try {
        assert.strictEqual(b.controller.invokeMethod, bInvoke);
        assert.deepStrictEqual(b.controller.exposedMethods, ["joinOrCreate", "create", "join", "joinById", "reconnect"]);
      } finally {
        uninstallMatchmakingErrorHandling(a.controller);
      }
    });
  });
});
