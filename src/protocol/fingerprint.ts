/**
 * Command fingerprints for the per-seat idempotency cache (M2-A §8.1).
 *
 * Fingerprint = `type + "|" + canonicalJson(validated payload without seq)`, for example
 * `play_card|{"cardId":17}`. Input must be validator output (src/protocol/validation.ts).
 */
import type { AnnounceMessage, PlayCardMessage, SetReadyMessage } from "./dto.js";
import type { CommandMessageType } from "./messages.js";

/**
 * Canonical JSON: object keys sorted by UTF-16 code-unit order (recursively), arrays kept in
 * order, no whitespace, primitives via `JSON.stringify`. Object keys whose value is `undefined`
 * are omitted, as in `JSON.stringify`. Throws `TypeError` for a value JSON cannot represent
 * (`undefined` at top level or in an array, functions, symbols, bigints, non-finite numbers);
 * validator output never contains one.
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "string":
    case "boolean":
      return JSON.stringify(value);
    case "number":
      if (!Number.isFinite(value)) throw new TypeError("canonicalJson: non-finite number");
      return JSON.stringify(value);
    case "object": {
      if (Array.isArray(value)) return "[" + value.map((item) => canonicalJson(item)).join(",") + "]";
      const record = value as Record<string, unknown>;
      const parts: string[] = [];
      // Default sort compares UTF-16 code units.
      for (const key of Object.keys(record).sort()) {
        const item = record[key];
        if (item === undefined) continue;
        parts.push(JSON.stringify(key) + ":" + canonicalJson(item));
      }
      return "{" + parts.join(",") + "}";
    }
    default:
      throw new TypeError("canonicalJson: unsupported value type");
  }
}

export function commandFingerprint(type: "set_ready", message: SetReadyMessage): string;
export function commandFingerprint(type: "play_card", message: PlayCardMessage): string;
export function commandFingerprint(type: "announce", message: AnnounceMessage): string;
export function commandFingerprint(
  type: CommandMessageType,
  message: SetReadyMessage | PlayCardMessage | AnnounceMessage,
): string {
  const payload: Record<string, unknown> = {};
  for (const key of Object.keys(message)) {
    if (key !== "seq") payload[key] = (message as unknown as Record<string, unknown>)[key];
  }
  return type + "|" + canonicalJson(payload);
}
