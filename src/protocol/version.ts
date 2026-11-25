/**
 * Protocol and ruleset version constants (M2-A §7.3, §8).
 *
 * The rules are a server constant: clients never send or choose them (§7.3), and any rules
 * supplied in client options are ignored.
 */
import { DEFAULT_RULES, type RulesConfig } from "../game/index.js";

/** Wire protocol version (§8). Clients with a different version get `UPDATE_REQUIRED` (§8.3). */
export const PROTOCOL_VERSION = 1;

/** Identifier of the server-authoritative ruleset, sent as `rulesetVersion` (§7.3, §8.5). */
export const RULESET_VERSION = 1;

/** The frozen server ruleset for `rulesetVersion: 1` (§7.3): the engine defaults (`DEFAULT_RULES` is frozen in M1). */
export const RULESET_V1: RulesConfig = DEFAULT_RULES;
