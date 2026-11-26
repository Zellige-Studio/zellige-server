/**
 * Matchmaking authentication: the body of `static onAuth` (M2.2 Decision Contract rev. 5, §5;
 * DC-ORDER, DC-AUTHSHAPE, AMB-1, AMB-6).
 *
 * **Fully synchronous**, with no `await`, so the check-and-set of step 6 is atomic. The order is:
 *
 * | Step | Check | Failure |
 * |---|---|---|
 * | 1 | the token is present | `AUTH_REQUIRED` |
 * | 2–4 | well-formed, valid, not expired | `AUTH_INVALID` / `AUTH_EXPIRED` |
 * | 5a | `options` is a plain object | `INVALID_OPTIONS` |
 * | 5b | `protocolVersion` | `UPDATE_REQUIRED` |
 * | 5c | `isDraining` | `SERVER_DRAINING` |
 * | 5d | `isGuestActive` | `ALREADY_IN_MATCH` |
 * | 5e | `displayName` | `INVALID_OPTIONS` |
 * | 6 | `consume()` | `JOIN_TOKEN_CONSUMED` / `TEMPORARILY_UNAVAILABLE` |
 * | 7 | returns `{guestId, displayName}` | — |
 *
 * - Only the fields M2.2 owns are validated: other option keys are ignored (AMB-1).
 * - Every failure is `ServerError(<option B code>, "<NAME>")`. Any unexpected exception becomes
 *   `INTERNAL_ERROR`, so no raw message reaches Colyseus.
 * - `ctx.ip`, headers and URLs are never consulted.
 *
 * M2.3 attaches it: `static async onAuth(token, options, ctx) { return auth(token, options, ctx); }`.
 */
import { ServerError } from "colyseus";
import { AUTH_COLYSEUS_CODE, type AuthErrorName } from "../protocol/authErrors.js";
import { PROTOCOL_VERSION } from "../protocol/version.js";
import { parseDisplayName } from "./displayName.js";
import { IdentityError, type MatchmakingAuthDeps, type MatchmakingAuthResult, isPlainObject, ownDataValue } from "./types.js";

export type MatchmakingAuthenticator = (token: unknown, options: unknown, ctx: object) => MatchmakingAuthResult;

/** The fixed matchmaking error for `name`. The message is exactly the name (§6). */
export function matchmakingError(name: AuthErrorName): ServerError {
  const code = AUTH_COLYSEUS_CODE[name];
  if (code === undefined) throw new TypeError(`no Colyseus code for ${name}`); // programming error (INVALID_REQUEST)
  return new ServerError(code, name);
}

function assertDeps(deps: MatchmakingAuthDeps): void {
  if (deps === null || typeof deps !== "object") throw new TypeError("matchmaking authentication: dependencies are required.");
  const jt = deps.joinTokens;
  if (jt === null || typeof jt !== "object" || typeof jt.verify !== "function" || typeof jt.consume !== "function") {
    throw new TypeError("matchmaking authentication: joinTokens is required.");
  }
  if (typeof deps.isDraining !== "function") throw new TypeError("matchmaking authentication: the isDraining port is required.");
  if (typeof deps.isGuestActive !== "function") throw new TypeError("matchmaking authentication: the isGuestActive port is required.");
}

/**
 * Builds the authenticator. **Construction fails** without every required port (AMB-6); there
 * are no permissive defaults.
 */
export function createMatchmakingAuth(deps: MatchmakingAuthDeps): MatchmakingAuthenticator {
  assertDeps(deps);
  const { joinTokens, isDraining, isGuestActive } = deps;

  return function authenticate(token: unknown, options: unknown, ctx: object): MatchmakingAuthResult {
    try {
      // 1. A token is present (Colyseus passes the Bearer value).
      if (typeof token !== "string" || token.length === 0) throw new IdentityError("AUTH_REQUIRED");
      // 2–4. Well-formed, valid, not expired.
      const verified = joinTokens.verify(token);
      // 5a. options is a plain object. Only M2.2-owned fields are validated (AMB-1).
      if (!isPlainObject(options)) throw new IdentityError("INVALID_OPTIONS");
      // 5b. The protocol version.
      const pv = ownDataValue(options, "protocolVersion");
      if (!pv.present || pv.value !== PROTOCOL_VERSION) throw new IdentityError("UPDATE_REQUIRED");
      // 5c. Draining.
      // The ports must return a real boolean: anything else fails closed as INTERNAL_ERROR (below).
      const draining: unknown = isDraining();
      if (typeof draining !== "boolean") throw new TypeError("isDraining must return a boolean.");
      if (draining) throw new IdentityError("SERVER_DRAINING");
      // 5d. The non-binding guest pre-check (M2-A §3.5).
      const active: unknown = isGuestActive(verified.guestId);
      if (typeof active !== "boolean") throw new TypeError("isGuestActive must return a boolean.");
      if (active) throw new IdentityError("ALREADY_IN_MATCH");
      // 5e. displayName (§7 stage 1).
      const dn = ownDataValue(options, "displayName");
      const name = parseDisplayName(dn.value, dn.present);
      if (!name.ok) throw new IdentityError("INVALID_OPTIONS");
      // 6. Single-use consumption: the atomic capacity guard is inside consume().
      const consumed = joinTokens.consume(verified.jti, verified.exp, ctx);
      if (consumed !== "OK") throw new IdentityError(consumed);
      // 7. Exactly {guestId, displayName}: no jti (DC-AUTHSHAPE).
      return { guestId: verified.guestId, displayName: name.name };
    } catch (e) {
      if (e instanceof IdentityError && AUTH_COLYSEUS_CODE[e.code] !== undefined) throw matchmakingError(e.code);
      throw matchmakingError("INTERNAL_ERROR");
    }
  };
}

/** One-shot form of the contract's signature, `authenticateMatchmaking(token, options, ctx, deps)`. */
export function authenticateMatchmaking(token: unknown, options: unknown, ctx: object, deps: MatchmakingAuthDeps): MatchmakingAuthResult {
  let authenticate: MatchmakingAuthenticator;
  try {
    authenticate = createMatchmakingAuth(deps);
  } catch {
    throw matchmakingError("INTERNAL_ERROR");
  }
  return authenticate(token, options, ctx);
}
