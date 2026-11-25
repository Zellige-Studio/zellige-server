/**
 * Hand-written validators for client → server room messages (M2-A §8.4), plus an adapter to
 * the Standard Schema interface that Colyseus 0.18 `validate(format, handler)` and
 * `onMessage(type, schema, cb)` consume. No dependency: zod is deliberately not used.
 *
 * Contract of every validator:
 * - accepts only plain objects (non-null, not an array, prototype `Object.prototype` or `null`);
 * - strict: every allowed key must be an own data property, and any other own key (string or
 *   symbol, enumerable or not) is rejected;
 * - on success returns a NEW frozen object with exactly the allowed keys (primitives only, so it
 *   shares no reference with the input);
 * - is synchronous and never throws, whatever the input (proxies, getters, revoked proxies...);
 * - issue messages are fixed strings and never contain an input value or an input key name,
 *   because Colyseus logs `JSON.stringify(issues)`. `path` only ever names an allowed field.
 *
 * Getters are never invoked: values are read from own property descriptors, and an accessor
 * property on an allowed key is rejected.
 */
import { isValidRank } from "../game/index.js";
import type { AnnounceMessage, PlayCardMessage, ResyncMessage, SetReadyMessage } from "./dto.js";
import { CLIENT_MESSAGE, type ClientMessageType } from "./messages.js";

export type ValidationIssue = { readonly message: string; readonly path?: readonly (string | number)[] };

export type ValidationResult<T> =
  | { readonly value: T; readonly issues?: undefined }
  | { readonly issues: readonly ValidationIssue[] };

export type Validator<T> = (input: unknown) => ValidationResult<T>;

/**
 * The Standard Schema v1 shape (`@standard-schema/spec`), declared locally because Colyseus
 * does not export the type from its root. Structurally assignable to `StandardSchemaV1<unknown, T>`
 * and to `StandardSchemaV1<T>` (the form `Room.onMessage(type, schema, cb)` infers from).
 *
 * `types` exists only at the type level (as in zod); it is absent at runtime.
 */
export interface StandardSchemaLike<T> {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: string;
    readonly validate: (value: unknown) => ValidationResult<T>;
    readonly types?: { readonly input: T; readonly output: T } | undefined;
  };
}

/** The fixed issue messages. None of them ever includes input data. */
export const VALIDATION_MESSAGE = Object.freeze({
  NOT_PLAIN_OBJECT: "Expected a plain object",
  MISSING_FIELD: "Missing required field",
  NOT_DATA_PROPERTY: "Field must be a plain data property",
  UNEXPECTED_FIELD: "Unexpected field",
  SEQ: "Expected a safe integer >= 1",
  READY: "Expected a boolean",
  ROSTER_VERSION: "Expected a safe integer >= 1",
  CARD_ID: "Expected an integer from 0 to 39",
  RANK: "Expected a rank: 1-7 or 10-12",
  LAST_EVENT_SEQ: "Expected a safe integer >= 0",
  VALIDATION_FAILED: "Validation failed",
} as const);

/** The vendor name reported by {@link toStandardSchema} by default. */
export const STANDARD_SCHEMA_VENDOR = "zellige";

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

interface FieldSpec {
  readonly key: string;
  readonly check: (value: unknown) => boolean;
  readonly message: string;
}

const FAILED: { readonly issues: readonly ValidationIssue[] } = Object.freeze({
  issues: Object.freeze([Object.freeze({ message: VALIDATION_MESSAGE.VALIDATION_FAILED })]),
});

function failure(issues: ValidationIssue[]): { readonly issues: readonly ValidationIssue[] } {
  return Object.freeze({ issues: Object.freeze(issues) });
}

function issue(message: string, key?: string): ValidationIssue {
  return key === undefined ? Object.freeze({ message }) : Object.freeze({ message, path: Object.freeze([key]) });
}

function isPlainObject(input: unknown): input is object {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return false;
  const proto: unknown = Object.getPrototypeOf(input);
  return proto === Object.prototype || proto === null;
}

function isSafeIntegerAtLeast(min: number): (value: unknown) => boolean {
  return (value) => typeof value === "number" && Number.isSafeInteger(value) && value >= min;
}

function isCardId(value: unknown): boolean {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 39;
}

function isBoolean(value: unknown): boolean {
  return typeof value === "boolean";
}

/** Builds a strict validator from an ordered field list. The output keys follow that order. */
function strictObjectValidator<T>(fields: readonly FieldSpec[]): Validator<T> {
  const allowed: ReadonlySet<string> = new Set(fields.map((f) => f.key));
  return (input: unknown): ValidationResult<T> => {
    try {
      if (!isPlainObject(input)) return failure([issue(VALIDATION_MESSAGE.NOT_PLAIN_OBJECT)]);

      const issues: ValidationIssue[] = [];
      const output: Record<string, unknown> = {};

      for (const field of fields) {
        const descriptor = Object.getOwnPropertyDescriptor(input, field.key);
        if (descriptor === undefined) {
          issues.push(issue(VALIDATION_MESSAGE.MISSING_FIELD, field.key));
          continue;
        }
        if (!("value" in descriptor)) {
          issues.push(issue(VALIDATION_MESSAGE.NOT_DATA_PROPERTY, field.key));
          continue;
        }
        const value: unknown = descriptor.value;
        if (!field.check(value)) {
          issues.push(issue(field.message, field.key));
          continue;
        }
        // Normalise -0 to 0 so the output (and its fingerprint) is canonical.
        output[field.key] = value === 0 ? 0 : value;
      }

      // Extra keys: reported once, without naming them (the key is input data).
      for (const key of Reflect.ownKeys(input)) {
        if (typeof key !== "string" || !allowed.has(key)) {
          issues.push(issue(VALIDATION_MESSAGE.UNEXPECTED_FIELD));
          break;
        }
      }

      if (issues.length > 0) return failure(issues);
      return Object.freeze({ value: Object.freeze(output) as T });
    } catch {
      return FAILED;
    }
  };
}

// ---------------------------------------------------------------------------
// Validators (§8.4)
// ---------------------------------------------------------------------------

const seqField: FieldSpec = { key: "seq", check: isSafeIntegerAtLeast(1), message: VALIDATION_MESSAGE.SEQ };

/** `set_ready`: `{seq: safe int ≥ 1, ready: boolean, rosterVersion: safe int ≥ 1}`. */
export const validateSetReady: Validator<SetReadyMessage> = strictObjectValidator<SetReadyMessage>([
  seqField,
  { key: "ready", check: isBoolean, message: VALIDATION_MESSAGE.READY },
  { key: "rosterVersion", check: isSafeIntegerAtLeast(1), message: VALIDATION_MESSAGE.ROSTER_VERSION },
]);

/** `play_card`: `{seq: safe int ≥ 1, cardId: int 0..39}`. */
export const validatePlayCard: Validator<PlayCardMessage> = strictObjectValidator<PlayCardMessage>([
  seqField,
  { key: "cardId", check: isCardId, message: VALIDATION_MESSAGE.CARD_ID },
]);

/** `announce`: `{seq: safe int ≥ 1, rank: 1..7 | 10..12}` (`isValidRank`). */
export const validateAnnounce: Validator<AnnounceMessage> = strictObjectValidator<AnnounceMessage>([
  seqField,
  { key: "rank", check: isValidRank, message: VALIDATION_MESSAGE.RANK },
]);

/** `resync`: `{lastEventSeq: safe int ≥ 0}`. */
export const validateResync: Validator<ResyncMessage> = strictObjectValidator<ResyncMessage>([
  { key: "lastEventSeq", check: isSafeIntegerAtLeast(0), message: VALIDATION_MESSAGE.LAST_EVENT_SEQ },
]);

// ---------------------------------------------------------------------------
// Standard Schema adapter
// ---------------------------------------------------------------------------

/**
 * Wraps a validator as a frozen Standard Schema v1 object. `validate` is synchronous and returns
 * the validator's own result object; it never throws (a throwing validator yields a fixed issue).
 */
export function toStandardSchema<T>(validator: Validator<T>, vendor: string = STANDARD_SCHEMA_VENDOR): StandardSchemaLike<T> {
  const validate = (value: unknown): ValidationResult<T> => {
    try {
      return validator(value);
    } catch {
      return FAILED;
    }
  };
  return Object.freeze({ "~standard": Object.freeze({ version: 1 as const, vendor, validate }) });
}

export const SetReadySchema: StandardSchemaLike<SetReadyMessage> = toStandardSchema(validateSetReady);
export const PlayCardSchema: StandardSchemaLike<PlayCardMessage> = toStandardSchema(validatePlayCard);
export const AnnounceSchema: StandardSchemaLike<AnnounceMessage> = toStandardSchema(validateAnnounce);
export const ResyncSchema: StandardSchemaLike<ResyncMessage> = toStandardSchema(validateResync);

/** The schema for each client → server message type. */
export const CLIENT_MESSAGE_SCHEMAS = Object.freeze({
  [CLIENT_MESSAGE.SET_READY]: SetReadySchema,
  [CLIENT_MESSAGE.PLAY_CARD]: PlayCardSchema,
  [CLIENT_MESSAGE.ANNOUNCE]: AnnounceSchema,
  [CLIENT_MESSAGE.RESYNC]: ResyncSchema,
}) satisfies { readonly [K in ClientMessageType]: StandardSchemaLike<unknown> };
