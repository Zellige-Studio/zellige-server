/**
 * The project-owned HS256 wrapper (M2.2 Decision Contract rev. 5, §2.1, §2.4; DC-D14).
 *
 * **This is the only module that may import `jsonwebtoken`.** It enforces rules W1–W12 of the
 * installed jsonwebtoken 9.0.3:
 * - synchronous calls only (W1);
 * - the key is selected by `kid` before verifying (W2);
 * - default import only (W3);
 * - `algorithms: ["HS256"]` is always pinned (W4);
 * - `ignoreExpiration: true`, so callers check expiry *after* every claim (W5);
 * - a plain-object payload with a string `aud` is required (W7, W8);
 * - jsonwebtoken messages are never forwarded (W9);
 * - structure and size are checked before parsing (W10).
 *
 * Every failure is the fixed `TokenRejected`, which callers map to `AUTH_INVALID`.
 */
import jwt from "jsonwebtoken";
import { hasExactKeys, isPlainObject } from "./types.js";

/** The maximum token size, in bytes (§5 step 2). */
export const MAX_TOKEN_BYTES = 2048;

/** An explicit key identifier (§2.1). Never derived from the secret (DC-TR3). */
export const KID_PATTERN = /^[A-Za-z0-9._-]{1,32}$/;

const SEGMENT = /^[A-Za-z0-9_-]+$/;
const HEADER_KEYS = Object.freeze(["alg", "typ", "kid"]);

export interface SigningKey {
  readonly kid: string;
  readonly secret: Buffer;
}

/** The single, fixed failure of this module. It carries no detail. */
export class TokenRejected extends Error {
  constructor() {
    super("AUTH_INVALID");
    this.name = "TokenRejected";
  }
}

/**
 * Signs exactly `claims` with HS256 under `key`. The header is `{alg: "HS256", typ: "JWT", kid}`.
 *
 * Installed `jsonwebtoken` 9.0.3 behaviour (`sign.js:185-190`):
 * - `noTimestamp: true` **deletes** the caller's `iat`;
 * - otherwise it keeps `payload.iat` only when it is truthy, and substitutes its own clock.
 *
 * So `iat` must be present and a positive safe integer from our clock (R5-2). Then the signed
 * payload is exactly `claims`.
 */
export function signToken(claims: Readonly<Record<string, string | number>>, key: SigningKey): string {
  const iat = claims.iat;
  if (typeof iat !== "number" || !Number.isSafeInteger(iat) || iat <= 0) {
    throw new TypeError("signToken: claims must carry a positive integer iat.");
  }
  const payload: Record<string, string | number> = {};
  for (const k of Object.keys(claims)) payload[k] = claims[k];
  return jwt.sign(payload, key.secret, { algorithm: "HS256", keyid: key.kid });
}

/**
 * Structural checks, then returns the header `kid` (§5 step 2). Throws `TokenRejected`.
 * - The token is a string of at most `MAX_TOKEN_BYTES` bytes.
 * - It has exactly three non-empty base64url segments.
 * - The header is exactly `{alg: "HS256", typ: "JWT", kid}`.
 * - The payload is a plain object.
 */
export function readTokenKid(token: unknown): string {
  if (typeof token !== "string" || token.length === 0) throw new TokenRejected();
  if (Buffer.byteLength(token, "utf8") > MAX_TOKEN_BYTES) throw new TokenRejected();
  const parts = token.split(".");
  if (parts.length !== 3 || !parts.every((p) => SEGMENT.test(p))) throw new TokenRejected();
  let decoded: unknown;
  try {
    decoded = jwt.decode(token, { complete: true });
  } catch {
    throw new TokenRejected();
  }
  if (!isPlainObject(decoded)) throw new TokenRejected();
  const header = decoded.header;
  const payload = decoded.payload;
  if (!isPlainObject(header) || !hasExactKeys(header, HEADER_KEYS)) throw new TokenRejected();
  if (header.alg !== "HS256" || header.typ !== "JWT") throw new TokenRejected();
  if (typeof header.kid !== "string" || !KID_PATTERN.test(header.kid)) throw new TokenRejected();
  if (!isPlainObject(payload)) throw new TokenRejected();
  return header.kid;
}

/**
 * Verifies the HS256 signature, `iss` and `aud` with the given key. Expiry is deliberately
 * **not** checked here (W5): callers validate every claim first, then check expiry.
 * Returns the payload. Throws `TokenRejected`.
 */
export function verifyTokenSignature(token: string, key: SigningKey, issuer: string, audience: string): Record<string, unknown> {
  let result: unknown;
  try {
    result = jwt.verify(token, key.secret, {
      algorithms: ["HS256"],
      issuer,
      audience,
      ignoreExpiration: true,
      complete: true,
    });
  } catch {
    throw new TokenRejected();
  }
  if (!isPlainObject(result)) throw new TokenRejected();
  const payload = result.payload;
  if (!isPlainObject(payload)) throw new TokenRejected();
  if (typeof payload.aud !== "string" || payload.aud !== audience) throw new TokenRejected();
  if (typeof payload.iss !== "string" || payload.iss !== issuer) throw new TokenRejected();
  return payload;
}
