/**
 * Port of Unity GoldenMasterTests.cs. The fingerprints and event counts are the values
 * recorded in Unity (2026-11-17) from the C# engine with the default rules. Matching them
 * proves the TypeScript engine, the .NET random-number port and the SimpleAi port reproduce
 * the C# matches event for event: every card, capture, score, tally, winner and event order.
 */
import assert from "assert";
import { type Card, DotNetRandom, RondaGame } from "../../src/game/index.js";
import { canonical, fingerprint } from "./support/eventLog.js";
import { SimpleAi } from "./support/simpleAi.js";

const MATCHES = 20;

// Recorded baseline, copied from GoldenMasterTests.cs.
const AI_MATCHES_FINGERPRINT = "7ff012fe113351e9";
const AI_MATCHES_EVENT_COUNT = 8563;
const RANDOM_MATCHES_FINGERPRINT = "390f3d5d08a2cfb2";
const RANDOM_MATCHES_EVENT_COUNT = 12722;

type Chooser = (game: RondaGame, seat: number) => Card;

function playMatches(playerFactory: (seed: number) => Chooser, announce: (seed: number) => boolean): string[] {
  const lines: string[] = [];
  for (let seed = 1; seed <= MATCHES; seed++) {
    const game = new RondaGame({}, seed);
    const choose = playerFactory(seed);
    lines.push("match " + seed);
    lines.push(...game.startMatch().map(canonical));
    let plays = 0;
    while (!game.isMatchOver && plays++ < 20000) {
      const seat = game.currentPlayer;
      if (announce(seed)) {
        for (const rank of game.getAnnounceableRanks(seat)) game.announce(seat, rank);
      }
      lines.push(...game.playCard(seat, choose(game, seat)).map(canonical));
    }
    assert.ok(game.isMatchOver, `match ${seed} must finish`);
  }
  return lines;
}

describe("game/GoldenMaster (Unity recorded matches)", () => {
  it("DefaultRules_AiVersusAi_ReproduceTheRecordedMatches", () => {
    const lines = playMatches((seed) => {
      const ais = [new SimpleAi(seed), new SimpleAi(seed + 1000)];
      return (game, seat) => ais[seat].chooseCard(game, seat);
    }, () => true);

    const actual = fingerprint(lines);
    assert.strictEqual(lines.length, AI_MATCHES_EVENT_COUNT, "event count; fingerprint " + actual);
    assert.strictEqual(actual, AI_MATCHES_FINGERPRINT);
  });

  it("DefaultRules_RandomPlayers_ReproduceTheRecordedMatches", () => {
    const lines = playMatches((seed) => {
      const rng = new DotNetRandom(seed * 31);
      return (game, seat) => {
        const legal = game.getLegalCards(seat);
        return legal[rng.next(legal.length)];
      };
    }, (seed) => seed % 2 === 0);

    const actual = fingerprint(lines);
    assert.strictEqual(lines.length, RANDOM_MATCHES_EVENT_COUNT, "event count; fingerprint " + actual);
    assert.strictEqual(actual, RANDOM_MATCHES_FINGERPRINT);
  });
});
