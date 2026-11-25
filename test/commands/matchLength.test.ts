/**
 * Measurement for sizing MAX_COMMANDS_PER_SEAT (M2-A §8.1 "Hard cap", §13 M2.1): the number of
 * sequenced commands a real client would send per seat over a whole simulated match.
 *
 * Per seat: 1 `set_ready` + one `play_card` per play + one `announce` per announcement made.
 * Matches use DEFAULT_RULES (`new RondaGame({}, seed)`, the seeded .NET random source) and the
 * SimpleAi players of test/game/fullMatch.test.ts (each seat announces everything it may just
 * before its own play). SimpleAi is not adversarial: a deliberately slow or random player can
 * produce longer matches, so this is a typical-play measurement, not a proven worst case.
 *
 * The values below are a deterministic regression pin, not a requirement.
 */
import assert from "assert";
import { RondaGame } from "../../src/game/index.js";
import { SimpleAi } from "../game/support/simpleAi.js";

const FIRST_SEED = 1;
const LAST_SEED = 10_000;

/** Commands per seat for one match: [seat 0, seat 1]. */
function commandsPerSeat(seed: number): [number, number] {
  const game = new RondaGame({}, seed);
  game.startMatch();
  const ais = [new SimpleAi(seed), new SimpleAi(seed + 1000)];
  const counts: [number, number] = [1, 1]; // one set_ready each
  let plays = 0;
  while (!game.isMatchOver) {
    const seat = game.currentPlayer;
    for (const rank of ais[seat].chooseAnnouncements(game, seat)) {
      assert.ok(game.announce(seat, rank));
      counts[seat]++;
    }
    game.playCard(seat, ais[seat].chooseCard(game, seat));
    counts[seat]++;
    assert.ok(++plays < 20000, "match must terminate");
  }
  return counts;
}

describe("commands/match length (MAX_COMMANDS_PER_SEAT sizing)", function () {
  this.timeout(120_000);

  it(`longest SimpleAi match over seeds ${FIRST_SEED}..${LAST_SEED}, DEFAULT_RULES`, () => {
    let max = 0;
    let maxSeed = 0;
    let maxSeat = -1;
    let total = 0;
    let samples = 0;
    for (let seed = FIRST_SEED; seed <= LAST_SEED; seed++) {
      const counts = commandsPerSeat(seed);
      for (const seat of [0, 1]) {
        total += counts[seat];
        samples++;
        if (counts[seat] > max) {
          max = counts[seat];
          maxSeed = seed;
          maxSeat = seat;
        }
      }
    }

    assert.strictEqual(samples, 2 * (LAST_SEED - FIRST_SEED + 1));
    assert.deepStrictEqual({ max, maxSeed, maxSeat }, { max: 163, maxSeed: 4820, maxSeat: 0 });
    assert.strictEqual(total, 1_776_627); // mean = 1,776,627 / 20,000 = 88.83135 commands per seat
  });

  it("seeds 1..1000 subset (the minimum required range)", () => {
    let max = 0;
    let maxSeed = 0;
    let total = 0;
    for (let seed = 1; seed <= 1000; seed++) {
      const counts = commandsPerSeat(seed);
      for (const c of counts) {
        total += c;
        if (c > max) { max = c; maxSeed = seed; }
      }
    }
    assert.deepStrictEqual({ max, maxSeed }, { max: 153, maxSeed: 450 });
    assert.strictEqual(total, 176_866); // mean 88.433
  });
});
