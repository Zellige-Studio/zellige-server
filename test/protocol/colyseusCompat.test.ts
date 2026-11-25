/**
 * Type and runtime compatibility of the protocol schemas with Colyseus 0.18 `validate()` and
 * `Room.onMessage(type, schema, cb)`. The type assertions are checked by `tsc --noEmit`.
 */
import assert from "assert";
import { validate, type Room } from "colyseus";
import type { AnnounceMessage, PlayCardMessage, ResyncMessage, SetReadyMessage } from "../../src/protocol/dto.js";
import { CLIENT_MESSAGE } from "../../src/protocol/messages.js";
import {
  AnnounceSchema,
  CLIENT_MESSAGE_SCHEMAS,
  PlayCardSchema,
  ResyncSchema,
  SetReadySchema,
} from "../../src/protocol/validation.js";

describe("protocol/colyseus compatibility", () => {
  it("validate(SetReadySchema, handler) types the message as SetReadyMessage and returns {format, handler}", () => {
    const seen: SetReadyMessage[] = [];
    const handler = (_client: unknown, message: SetReadyMessage): void => {
      const m: SetReadyMessage = message;
      seen.push(m);
    };
    const registered = validate(SetReadySchema, (client, message) => {
      const m: SetReadyMessage = message;
      // @ts-expect-error the inferred message type is not `any`: a boolean field is not a number.
      const wrong: number = message.ready;
      void wrong;
      handler(client, m);
    });
    assert.strictEqual(registered.format, SetReadySchema);
    assert.strictEqual(typeof registered.handler, "function");
    assert.deepStrictEqual(Object.keys(registered).sort(), ["format", "handler"]);
    assert.strictEqual(seen.length, 0);
  });

  it("validate() infers the other message types", () => {
    const a = validate(PlayCardSchema, (_client, message) => { const m: PlayCardMessage = message; void m; });
    const b = validate(AnnounceSchema, (_client, message) => { const m: AnnounceMessage = message; void m; });
    const c = validate(ResyncSchema, (_client, message) => { const m: ResyncMessage = message; void m; });
    const d = validate(CLIENT_MESSAGE_SCHEMAS[CLIENT_MESSAGE.PLAY_CARD], (_client, message) => {
      const m: PlayCardMessage = message;
      // @ts-expect-error not `any`
      const wrong: string = message.cardId;
      void m; void wrong;
    });
    assert.strictEqual(a.format, PlayCardSchema);
    assert.strictEqual(b.format, AnnounceSchema);
    assert.strictEqual(c.format, ResyncSchema);
    assert.strictEqual(d.format, PlayCardSchema);
  });

  it("Room.onMessage(type, schema, cb) infers the message type (type-level only)", () => {
    // Never called: this only has to type-check.
    const typeOnly = (room: Room): void => {
      room.onMessage(CLIENT_MESSAGE.SET_READY, SetReadySchema, (_client, message) => {
        const m: SetReadyMessage = message;
        // @ts-expect-error not `any`
        const wrong: number = message.ready;
        void m; void wrong;
      });
      room.onMessage(CLIENT_MESSAGE.RESYNC, ResyncSchema, (_client, message) => {
        const m: ResyncMessage = message;
        void m;
      });
    };
    assert.strictEqual(typeof typeOnly, "function");
  });

  it("behaves like Colyseus standardValidate expects: sync result, value or issues", () => {
    // Mirrors @colyseus/core/build/utils/StandardSchema.mjs.
    const standardValidate = (schema: typeof PlayCardSchema, input: unknown): unknown => {
      const result = schema["~standard"].validate(input);
      if ((result as unknown) instanceof Promise) throw new Error("Schema validation must be synchronous");
      if (result.issues) throw new Error(JSON.stringify(result.issues, null, 2));
      // `in` narrowing (truthiness narrowing needs strictNullChecks, which this repo disables).
      return "value" in result ? result.value : undefined;
    };
    assert.deepStrictEqual(standardValidate(PlayCardSchema, { seq: 1, cardId: 17 }), { seq: 1, cardId: 17 });
    assert.throws(() => standardValidate(PlayCardSchema, { seq: 1, cardId: 40 }), /Expected an integer from 0 to 39/);
  });
});
