/**
 * The identity HTTP API (M2.2 Decision Contract rev. 5, §3, §4.1, §6, §8; DC-HTTP, DC-RATE, DC-WIRE).
 *
 * `createIdentityRouter(services, options)` returns a mountable Express **sub-application**:
 * - `POST /guest`, `POST /guest/refresh` and `POST /session`, relative to the mount point. M2.3
 *   mounts it at `/api/v1`; **M2.2 mounts it nowhere** (DC-WIRE).
 * - It is a sub-app, not a bare `Router`, because `req.ip` follows `req.app`'s `trust proxy`
 *   setting. The setting is always set **explicitly**, so a parent app's `trust proxy` is never
 *   inherited (Express inherits it only while the sub-app's own setting is the default).
 *
 * Request handling:
 * - Bodies: `express.json({limit: "16kb", strict: true})` on each route, with an
 *   `application/json` content type required.
 *   - Too large → `413 INVALID_REQUEST`.
 *   - Any other body problem → `400 INVALID_REQUEST`.
 *   - Extra keys are rejected.
 * - Errors: `{"error": "<NAME>"}` with the §6.2 status. The router has its own error handler, so
 *   nothing reaches Express's default handler and no stack trace or message is ever sent.
 * - Every response carries `Cache-Control: no-store`.
 * - Nothing is logged. `clientVersion`, `platform`, tokens, guest ids and IPs are never stored
 *   beyond the limiter keys.
 */
import { BlockList, isIP } from "node:net";
import express, { type NextFunction, type Request, type Response } from "express";
import { AUTH_HTTP_STATUS, PAYLOAD_TOO_LARGE_STATUS, type AuthErrorName } from "../protocol/authErrors.js";
import type { GuestTokenService } from "./guestTokens.js";
import type { JoinTokenService } from "./joinTokens.js";
import { takeAll, type IdentityLimits, TokenBucketLimiter } from "./rateLimiter.js";
import { IdentityError, hasExactKeys, isPlainObject } from "./types.js";

export const BODY_LIMIT = "16kb";
export const CLIENT_VERSION_PATTERN = /^[0-9A-Za-z._+-]{1,32}$/;
export const PLATFORMS: readonly string[] = Object.freeze(["android", "editor"]);
const BEARER = /^Bearer ([^\s]+)$/i;
const GLOBAL_KEY = "*";

export interface IdentityServices {
  readonly guestTokens: Pick<GuestTokenService, "issue" | "verify" | "checkRefreshable" | "refresh">;
  readonly joinTokens: Pick<JoinTokenService, "issue">;
  readonly limits: IdentityLimits;
}

export interface IdentityRouterOptions {
  /**
   * `false` (the default): `req.ip` is the socket peer. Otherwise an explicit, non-empty list of
   * proxy addresses or CIDR ranges (proxy-addr syntax). **`true` is refused** (§8, §9).
   */
  readonly trustProxy?: false | readonly string[];
}

class HttpFailure extends Error {
  constructor(readonly code: AuthErrorName, readonly status: number) {
    super(code);
  }
}

function fail(code: AuthErrorName, status: number = AUTH_HTTP_STATUS[code] ?? 500): never {
  throw new HttpFailure(code, status);
}

function send(res: Response, status: number, body: unknown): void {
  res.status(status).set("Cache-Control", "no-store").json(body);
}

function sendError(res: Response, code: AuthErrorName, status: number): void {
  if (res.headersSent) return;
  send(res, status, { error: code });
}

/** Maps any thrown value to `{code, status}`. Unknown errors are `500 INTERNAL_ERROR`. */
function classify(e: unknown): { code: AuthErrorName; status: number } {
  if (e instanceof HttpFailure) return { code: e.code, status: e.status };
  if (e instanceof IdentityError) {
    const status = AUTH_HTTP_STATUS[e.code];
    if (status !== undefined) return { code: e.code, status };
    return { code: "INTERNAL_ERROR", status: 500 };
  }
  // body-parser errors carry `type`, and a numeric `status`/`statusCode`.
  if (e !== null && typeof e === "object") {
    const type = (e as { type?: unknown }).type;
    if (type === "entity.too.large") return { code: "INVALID_REQUEST", status: PAYLOAD_TOO_LARGE_STATUS };
    const status = (e as { status?: unknown }).status;
    if (typeof type === "string" && typeof status === "number" && status >= 400 && status < 500) {
      return { code: "INVALID_REQUEST", status: 400 };
    }
  }
  return { code: "INTERNAL_ERROR", status: 500 };
}

/**
 * Requests whose JSON body had at least one byte. `body-parser` turns an empty body into `{}`
 * (`types/json.js:77`), which the strict `{}` rule must not accept.
 */
const NON_EMPTY_BODY = new WeakSet<object>();

function requireJsonObject(req: Request, keys: readonly string[]): Record<string, unknown> {
  if (!req.is("application/json") || !NON_EMPTY_BODY.has(req)) fail("INVALID_REQUEST");
  const body: unknown = req.body;
  if (!isPlainObject(body) || !hasExactKeys(body, keys)) fail("INVALID_REQUEST");
  return body;
}

function bearerToken(req: Request): string {
  const header = req.headers.authorization;
  if (typeof header !== "string" || header.length === 0) fail("AUTH_REQUIRED");
  const m = BEARER.exec(header);
  if (m === null) fail("AUTH_REQUIRED");
  return m[1];
}

function limit(pairs: ReadonlyArray<readonly [TokenBucketLimiter, string]>): void {
  if (!takeAll(pairs)) fail("RATE_LIMITED");
}

function assertServices(s: IdentityServices): void {
  if (s === null || typeof s !== "object") throw new TypeError("identity router: services are required.");
  const g = s.guestTokens;
  if (g === null || typeof g !== "object" || typeof g.issue !== "function" || typeof g.verify !== "function" || typeof g.checkRefreshable !== "function" || typeof g.refresh !== "function") {
    throw new TypeError("identity router: guestTokens is required.");
  }
  if (s.joinTokens === null || typeof s.joinTokens !== "object" || typeof s.joinTokens.issue !== "function") {
    throw new TypeError("identity router: joinTokens is required.");
  }
  const l = s.limits;
  if (l === null || typeof l !== "object") throw new TypeError("identity router: limits are required.");
  for (const k of ["guestPerIp", "guestGlobal", "refreshPerGuest", "refreshGlobal", "sessionPerGuest", "sessionGlobal"] as const) {
    if (!(l[k] instanceof TokenBucketLimiter)) throw new TypeError(`identity router: limits.${k} is required.`);
  }
}

const TRUST_PRESETS: readonly string[] = Object.freeze(["loopback", "linklocal", "uniquelocal"]);
/** Minimum CIDR prefixes. A broader range would let most clients spoof `X-Forwarded-For` (§8). */
const MIN_PREFIX = Object.freeze({ v4: 8, v6: 32, mapped: 104 });

/**
 * The IPv4-mapped IPv6 space, `::ffff:0:0/96`. An entry is classified as IPv4-mapped by its
 * address **value**, not its spelling, so `::ffff:0:0`, `0:0:0:0:0:ffff:0:0` and
 * `::ffff:0.0.0.0` are all recognised (N1).
 */
const IPV4_MAPPED = new BlockList();
IPV4_MAPPED.addSubnet("::ffff:0:0", 96, "ipv6");

function isIpv4Mapped(addr: string): boolean {
  try {
    return IPV4_MAPPED.check(addr, "ipv6");
  } catch {
    return true; // unclassifiable: apply the strictest IPv6 floor
  }
}

/**
 * One `trustProxy` entry. It must be a proxy-addr preset, a single IP, or `ip/prefix` with a
 * decimal prefix of at least /8 (IPv4), /32 (IPv6) or /104 (IPv4-mapped IPv6, in any spelling).
 * Netmask notation and over-broad ranges such as `::ffff:0.0.0.0/96` or `::ffff:0:0/96` are refused.
 */
function isAcceptableTrustEntry(entry: string): boolean {
  if (TRUST_PRESETS.includes(entry)) return true;
  const slash = entry.indexOf("/");
  const addr = slash === -1 ? entry : entry.slice(0, slash);
  const family = isIP(addr);
  if (family === 0) return false;
  if (slash === -1) return true;
  const prefixText = entry.slice(slash + 1);
  if (!/^(0|[1-9][0-9]{0,2})$/.test(prefixText)) return false;
  const prefix = Number(prefixText);
  if (family === 4) return prefix >= MIN_PREFIX.v4 && prefix <= 32;
  return prefix <= 128 && prefix >= (isIpv4Mapped(addr) ? MIN_PREFIX.mapped : MIN_PREFIX.v6);
}

function resolveTrustProxy(value: unknown): false | string[] {
  if (value === undefined || value === false) return false;
  if (!Array.isArray(value) || value.length === 0 || !value.every((v) => typeof v === "string" && isAcceptableTrustEntry(v))) {
    throw new TypeError("identity router: trustProxy must be false or a non-empty list of specific proxy addresses or ranges (never true).");
  }
  return [...value];
}

/** Builds the identity sub-application. Throws `TypeError` on invalid services or options. */
export function createIdentityRouter(services: IdentityServices, options: IdentityRouterOptions = {}): express.Express {
  assertServices(services);
  if (options === null || typeof options !== "object") throw new TypeError("identity router: options must be an object.");
  const trust = resolveTrustProxy(options.trustProxy);
  const { guestTokens, joinTokens, limits } = services;

  const app = express();
  app.disable("x-powered-by");
  app.set("etag", false);
  try {
    app.set("trust proxy", trust); // explicit, even when false: blocks inheritance from a parent app
  } catch {
    throw new TypeError("identity router: trustProxy contains an invalid address or range.");
  }

  // inflate: false — compressed bodies are refused (400), so the limit is on bytes actually received.
  const json = express.json({
    limit: BODY_LIMIT,
    strict: true,
    type: "application/json",
    inflate: false,
    verify: (req: object, _res: unknown, buf: Buffer) => {
      if (buf.length > 0) NON_EMPTY_BODY.add(req);
    },
  });

  app.post("/guest", json, (req: Request, res: Response) => {
    const body = requireJsonObject(req, ["clientVersion", "platform"]);
    const { clientVersion, platform } = body;
    if (typeof clientVersion !== "string" || !CLIENT_VERSION_PATTERN.test(clientVersion)) fail("INVALID_REQUEST");
    if (typeof platform !== "string" || !PLATFORMS.includes(platform)) fail("INVALID_REQUEST");
    const ip = typeof req.ip === "string" && req.ip.length > 0 ? req.ip : "unknown";
    limit([[limits.guestPerIp, ip], [limits.guestGlobal, GLOBAL_KEY]]);
    const out = guestTokens.issue();
    send(res, 200, { guestId: out.guestId, token: out.token, expiresAt: out.expiresAt });
  });

  app.post("/guest/refresh", json, (req: Request, res: Response) => {
    requireJsonObject(req, []);
    const token = bearerToken(req);
    const accepted = guestTokens.checkRefreshable(token); // verify only: nothing is signed yet
    limit([[limits.refreshPerGuest, accepted.guestId], [limits.refreshGlobal, GLOBAL_KEY]]);
    const out = guestTokens.refresh(token);
    send(res, 200, { guestId: out.guestId, token: out.token, expiresAt: out.expiresAt });
  });

  app.post("/session", json, (req: Request, res: Response) => {
    requireJsonObject(req, []);
    const token = bearerToken(req);
    const guest = guestTokens.verify(token);
    limit([[limits.sessionPerGuest, guest.guestId], [limits.sessionGlobal, GLOBAL_KEY]]);
    const out = joinTokens.issue(guest.guestId); // early capacity check → TEMPORARILY_UNAVAILABLE (503)
    send(res, 200, { joinToken: out.joinToken, expiresInSeconds: out.expiresInSeconds });
  });

  // The router's own error handler: fixed bodies, no stack traces, no messages, no logging.
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const { code, status } = classify(err);
    sendError(res, code, status);
  });

  return app;
}
