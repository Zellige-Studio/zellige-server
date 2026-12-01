/**
 * Public matchmaking error sanitisation (M2.3 Decision Record rev 7: decisions 7a, 7c, 7d as
 * amended by 10-ii, 7e, 8; Implementation Plan rev 4, §2.6).
 *
 * `sanitizeMatchmakingError` is the exact 7a mapping ("M23-ERR: exact public error mapping").
 * Raw messages are never forwarded: every public error is a fresh `ServerError` built from a
 * fixed code and its fixed symbolic name.
 *
 * `installMatchmakingErrorHandling` wires the mapping into the Colyseus HTTP matchmaking
 * controller (`matchMaker.controller`):
 * - `invokeMethod` is wrapped; any rejection is replaced by the sanitised error, and each
 *   mapping to `7112 INTERNAL_ERROR` emits exactly one 7e diagnostic record;
 * - `getHttpStatus` becomes `matchmakingHttpStatus(code) ?? original(code)` (7c);
 * - `exposedMethods` becomes `["joinOrCreate", "reconnect"]` (7d as amended by 10-ii);
 * - `standardHttpStatus` is not touched (decision 8: stays `false`).
 * Install is idempotent; `uninstallMatchmakingErrorHandling` restores the exact originals.
 */
import { ServerError } from "colyseus";
import { AUTH_COLYSEUS_CODE, matchmakingHttpStatus } from "../protocol/authErrors.js";
import type { Diagnostics } from "./diagnostics.js";

/** The parts of Colyseus's `matchMaker.controller` this module reads and replaces. */
export interface MatchmakingControllerLike {
  invokeMethod(method: string, roomName: string, clientOptions?: unknown, authOptions?: unknown): Promise<any>;
  getHttpStatus(code: number): number;
  exposedMethods: string[];
  standardHttpStatus: boolean;
}

/** M2.3 exposed matchmaking methods (decision 7d as amended by 10-ii). */
export const M23_EXPOSED_METHODS: readonly string[] = Object.freeze(["joinOrCreate", "reconnect"]);

const INTERNAL_ERROR_CODE = 7112;
const INTERNAL_ERROR_NAME = "INTERNAL_ERROR";

/** Colyseus `ErrorCode` values that keep their own code, with their fixed public names (7a). */
const COLYSEUS_PUBLIC_NAMES: ReadonlyMap<number, string> = new Map([
  [520, "MATCHMAKE_NO_HANDLER"],
  [521, "MATCHMAKE_INVALID_CRITERIA"],
  [522, "MATCHMAKE_INVALID_ROOM_ID"],
  [524, "MATCHMAKE_EXPIRED"],
  [525, "AUTH_FAILED"],
  [526, "APPLICATION_ERROR"],
]);

/** 7101–7113 → symbolic name (the inverse of M2.2 `AUTH_COLYSEUS_CODE`). */
const AUTH_NAME_BY_CODE: ReadonlyMap<number, string> = new Map(
  Object.entries(AUTH_COLYSEUS_CODE).map(([name, code]) => [code as number, name]),
);

/** Reads a property without letting a hostile getter or proxy throw out of the sanitiser. */
function safeRead(read: () => unknown): unknown {
  try {
    return read();
  } catch {
    return undefined;
  }
}

function readCode(err: unknown): unknown {
  return safeRead(() => (err as { code?: unknown })?.code);
}

function readMessage(err: unknown): unknown {
  return safeRead(() => (err as { message?: unknown })?.message);
}

/**
 * The error's class name for the 7e allow-list. The installed Colyseus build declares
 * `ServerError` as a named class expression, so its `constructor.name` is `"_ServerError"`;
 * instances are therefore recognised with `instanceof` and reported as `"ServerError"`.
 */
function readClassName(err: unknown): unknown {
  return safeRead(() =>
    err instanceof ServerError ? "ServerError" : (err as { constructor?: { name?: unknown } })?.constructor?.name,
  );
}

/** The exact 7a mapping. Pure: no I/O, no logging. */
export function sanitizeMatchmakingError(err: unknown): { error: ServerError; mappedToInternal: boolean } {
  const code = readCode(err);
  if (typeof code === "number") {
    const authName = AUTH_NAME_BY_CODE.get(code);
    if (authName !== undefined) {
      if (readMessage(err) === authName) {
        return { error: new ServerError(code, authName), mappedToInternal: false };
      }
      return { error: new ServerError(INTERNAL_ERROR_CODE, INTERNAL_ERROR_NAME), mappedToInternal: true };
    }
    const colyseusName = COLYSEUS_PUBLIC_NAMES.get(code);
    if (colyseusName !== undefined) {
      return { error: new ServerError(code, colyseusName), mappedToInternal: false };
    }
  }
  return { error: new ServerError(INTERNAL_ERROR_CODE, INTERNAL_ERROR_NAME), mappedToInternal: true };
}

interface Installation {
  readonly invokeMethod: MatchmakingControllerLike["invokeMethod"];
  readonly getHttpStatus: MatchmakingControllerLike["getHttpStatus"];
  readonly exposedMethods: string[];
  diagnostics: Diagnostics;
}

const installations = new WeakMap<MatchmakingControllerLike, Installation>();

export function installMatchmakingErrorHandling(controller: MatchmakingControllerLike, diagnostics: Diagnostics): void {
  const existing = installations.get(controller);
  if (existing !== undefined) {
    // Already wrapped: never wrap twice. A later install only replaces the diagnostics target
    // and re-asserts the M2.3 method list.
    existing.diagnostics = diagnostics;
    controller.exposedMethods = [...M23_EXPOSED_METHODS];
    return;
  }

  const originalInvokeMethod = controller.invokeMethod;
  const originalGetHttpStatus = controller.getHttpStatus;

  const wrappedInvokeMethod = async function (
    method: string,
    roomName: string,
    clientOptions?: unknown,
    authOptions?: unknown,
  ): Promise<any> {
    try {
      return await originalInvokeMethod.call(controller, method, roomName, clientOptions, authOptions);
    } catch (e) {
      const { error, mappedToInternal } = sanitizeMatchmakingError(e);
      if (mappedToInternal) {
        try {
          installation.diagnostics.matchmakingErrorSanitised({
            method,
            originalCode: readCode(e),
            errorClass: readClassName(e),
          });
        } catch {
          // A failing diagnostics sink must never change or leak into the public error.
        }
      }
      throw error;
    }
  };

  const wrappedGetHttpStatus = function (this: unknown, code: number): number {
    return matchmakingHttpStatus(code) ?? originalGetHttpStatus.call(this, code);
  };

  const installation: Installation = {
    invokeMethod: originalInvokeMethod,
    getHttpStatus: originalGetHttpStatus,
    exposedMethods: controller.exposedMethods,
    diagnostics,
  };
  installations.set(controller, installation);

  controller.invokeMethod = wrappedInvokeMethod;
  controller.getHttpStatus = wrappedGetHttpStatus;
  controller.exposedMethods = [...M23_EXPOSED_METHODS];
}

/** Test-only: restores the exact original `invokeMethod`, `getHttpStatus` and `exposedMethods`. */
export function uninstallMatchmakingErrorHandling(controller: MatchmakingControllerLike): void {
  const installation = installations.get(controller);
  if (installation === undefined) return;
  controller.invokeMethod = installation.invokeMethod;
  controller.getHttpStatus = installation.getHttpStatus;
  controller.exposedMethods = installation.exposedMethods;
  installations.delete(controller);
}
