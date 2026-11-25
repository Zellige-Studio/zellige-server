import assert from "assert";
import {
  CLIENT_MESSAGE,
  SERVER_MESSAGE,
  type ClientMessageType,
  type CommandMessageType,
  type ServerMessageType,
} from "../../src/protocol/messages.js";
import { PROTOCOL_VERSION, RULESET_V1, RULESET_VERSION } from "../../src/protocol/version.js";
import { DEFAULT_RULES } from "../../src/game/index.js";

describe("protocol/messages", () => {
  it("CLIENT_MESSAGE matches §8.4 exactly", () => {
    assert.deepStrictEqual({ ...CLIENT_MESSAGE }, {
      SET_READY: "set_ready",
      PLAY_CARD: "play_card",
      ANNOUNCE: "announce",
      RESYNC: "resync",
    });
    assert.ok(Object.isFrozen(CLIENT_MESSAGE));
  });

  it("SERVER_MESSAGE matches §8.5 exactly, without the conditional D11/D3 messages", () => {
    assert.deepStrictEqual({ ...SERVER_MESSAGE }, {
      WELCOME: "welcome",
      MATCH_SNAPSHOT: "match_snapshot",
      MATCH_EVENTS: "match_events",
      TURN_OPTIONS: "turn_options",
      COMMAND_RESULT: "command_result",
      PRESENCE: "presence",
      MATCH_FINISHED: "match_finished",
      MATCHMAKING_TIMEOUT: "matchmaking_timeout",
      SERVER_NOTICE: "server_notice",
    });
    const names: string[] = Object.values(SERVER_MESSAGE);
    assert.ok(!names.includes("ready_timeout"));
    assert.ok(!names.includes("turn_deadline"));
    assert.ok(Object.isFrozen(SERVER_MESSAGE));
  });

  it("client and server names do not collide", () => {
    const server = new Set<string>(Object.values(SERVER_MESSAGE));
    for (const name of Object.values(CLIENT_MESSAGE)) assert.ok(!server.has(name), name);
  });

  it("the message types are the exact literal unions (type-level)", () => {
    const commands: CommandMessageType[] = ["set_ready", "play_card", "announce"];
    // @ts-expect-error resync is not sequenced
    const notCommand: CommandMessageType = "resync";
    const client: ClientMessageType[] = ["set_ready", "play_card", "announce", "resync"];
    // @ts-expect-error not a client message
    const notClient: ClientMessageType = "welcome";
    const server: ServerMessageType = "server_notice";
    // @ts-expect-error conditional on D3
    const notServer: ServerMessageType = "turn_deadline";
    void notCommand; void notClient; void notServer;
    assert.strictEqual(commands.length, 3);
    assert.strictEqual(client.length, 4);
    assert.strictEqual(server, SERVER_MESSAGE.SERVER_NOTICE);
  });
});

describe("protocol/version", () => {
  it("PROTOCOL_VERSION and RULESET_VERSION are 1", () => {
    assert.strictEqual(PROTOCOL_VERSION, 1);
    assert.strictEqual(RULESET_VERSION, 1);
  });

  it("RULESET_V1 is the frozen DEFAULT_RULES (§7.3)", () => {
    assert.strictEqual(RULESET_V1, DEFAULT_RULES);
    assert.ok(Object.isFrozen(RULESET_V1));
    for (const v of Object.values(RULESET_V1)) {
      assert.ok(v === null || typeof v !== "object", "every setting is a primitive, so a shallow freeze is complete");
    }
  });
});
