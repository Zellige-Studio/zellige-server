/**
 * Fixed first dealer: does fixing the dealer consume a random number? (regression for the M1 audit)
 *
 * C# source (Unity, read-only): Scripts/Core/RondaGame.cs, RondaGame.StartMatch, line 83:
 *
 *     Dealer = firstDealer ?? Rules.FirstDealerSeat ?? rng.Next(PlayerCount);
 *
 * C#'s `??` evaluates its right operand only when the left operand is null (C# language spec,
 * null-coalescing operator). So when the dealer is fixed — by the StartMatch argument or by
 * RulesConfig.FirstDealerSeat — rng.Next(2) is never called and the match Random is untouched.
 * The only other uses of the match Random are the shuffles in StartDeckRound (lines 259-267):
 * a fixed first-deck order is copied without shuffling; every other deck runs
 * Deck.Shuffle(stock, rng) on a fresh Deck.CreateStandard().
 *
 * Consequences, traced to the second deck:
 *   - fixed dealer + fixed first deck  → deck 2 is the FIRST shuffle of new Random(seed)
 *   - fixed dealer, shuffled first deck → deck 1 = first shuffle, deck 2 = second shuffle
 *   - random dealer                    → Next(2) is drawn first, then the shuffles
 * The expected orders are runtime traces from Unity's Mono and .NET Framework
 * (test/game/support/dotnetReference.ts), not values computed by the TypeScript port.
 *
 * Deck order is observed through the public events: at every deal both hands are empty, so a
 * DealStarted event's hands are exactly the 8 cards just drawn — the first player's
 * (the non-dealer's) 4, then the dealer's 4. Five deals reveal the whole 40-card order.
 */
import assert from "assert";
import { type RulesConfig, type Seat, type StartMatchOptions, RondaGame, cardId, createStandardDeck } from "../../src/game/index.js";
import { SHUFFLE_TRACES } from "./support/dotnetReference.js";

interface DeckObservation {
  dealer: Seat;
  order: number[];
  deals: number;
}

/**
 * Plays the match (first legal card every turn) until deck `upToDeck` has been fully dealt,
 * recording each deck's dealer and card order from the events.
 */
function observeDecks(rules: Partial<RulesConfig>, seed: number, options: StartMatchOptions, upToDeck: number): DeckObservation[] {
  const game = new RondaGame(rules, seed);
  const decks: DeckObservation[] = [];
  const record = (events: ReturnType<RondaGame["startMatch"]>): void => {
    for (const e of events) {
      if (e.type === "deckStarted") decks.push({ dealer: e.dealer, order: [], deals: 0 });
      if (e.type === "dealStarted") {
        const deck = decks[decks.length - 1];
        const first = deck.dealer === 0 ? 1 : 0; // default rules: the non-dealer is dealt first and leads
        assert.strictEqual(e.hands[first].length, 4, "the first player's hand holds only the 4 new cards");
        assert.strictEqual(e.hands[deck.dealer].length, 4, "the dealer's hand holds only the 4 new cards");
        deck.order.push(...e.hands[first].map(cardId), ...e.hands[deck.dealer].map(cardId));
        deck.deals++;
      }
    }
  };
  record(game.startMatch(options));
  const fullyDealt = (): boolean => decks.length >= upToDeck && decks[upToDeck - 1].deals === 5;
  while (!game.isMatchOver && !fullyDealt()) {
    const seat = game.currentPlayer;
    record(game.playCard(seat, game.getLegalCards(seat)[0]));
  }
  assert.ok(fullyDealt(), `the match must reach a fully dealt deck ${upToDeck} (ended: ${game.isMatchOver})`);
  return decks;
}

const STANDARD_IDS = createStandardDeck().map(cardId);

describe("game/Fixed first dealer and RNG consumption (C# RondaGame.StartMatch)", () => {
  it("fixed dealer (StartMatch argument) + fixed first deck: deck 2 is the first shuffle of a fresh Random(seed)", () => {
    const decks = observeDecks({}, 7, { firstDealer: 0, firstDeckOrder: createStandardDeck() }, 2);

    assert.strictEqual(decks[0].dealer, 0);
    assert.deepStrictEqual(decks[0].order, STANDARD_IDS, "deck 1 is the fixed order, not shuffled");
    assert.strictEqual(decks[1].dealer, 1, "the dealer alternates");
    assert.deepStrictEqual(decks[1].order, [...SHUFFLE_TRACES[7].noPriorDraw.first], "no Next(2) was drawn before this shuffle");
    assert.notDeepStrictEqual(decks[1].order, [...SHUFFLE_TRACES[7].afterNext2.first],
      "the order a consumed Next(2) would produce must not appear");
  });

  it("fixed dealer (RulesConfig.firstDealerSeat, H-10), shuffled decks: deck 1 = first shuffle, deck 2 = second", () => {
    const decks = observeDecks({ firstDealerSeat: 1 }, 123, {}, 2);

    assert.strictEqual(decks[0].dealer, 1);
    assert.deepStrictEqual(decks[0].order, [...SHUFFLE_TRACES[123].noPriorDraw.first]);
    assert.strictEqual(decks[1].dealer, 0);
    assert.deepStrictEqual(decks[1].order, [...SHUFFLE_TRACES[123].noPriorDraw.second]);
  });

  it("fixed dealer (StartMatch argument), shuffled decks: same RNG stream as the RulesConfig setting", () => {
    const decks = observeDecks({}, 7, { firstDealer: 1 }, 2);

    assert.strictEqual(decks[0].dealer, 1);
    assert.deepStrictEqual(decks[0].order, [...SHUFFLE_TRACES[7].noPriorDraw.first]);
    assert.deepStrictEqual(decks[1].order, [...SHUFFLE_TRACES[7].noPriorDraw.second]);
  });

  it("StartMatch argument overriding RulesConfig.firstDealerSeat also draws nothing", () => {
    const decks = observeDecks({ firstDealerSeat: 0 }, 123, { firstDealer: 1 }, 2);

    assert.strictEqual(decks[0].dealer, 1);
    assert.deepStrictEqual(decks[0].order, [...SHUFFLE_TRACES[123].noPriorDraw.first]);
    assert.deepStrictEqual(decks[1].order, [...SHUFFLE_TRACES[123].noPriorDraw.second]);
  });

  for (const seed of [7, 123] as const) {
    it(`control, seed ${seed}: a random dealer draws Next(2) first, then the shuffles`, () => {
      const trace = SHUFFLE_TRACES[seed].afterNext2;
      const decks = observeDecks({}, seed, {}, 2);

      assert.strictEqual(decks[0].dealer, trace.next2);
      assert.deepStrictEqual(decks[0].order, [...trace.first]);
      assert.deepStrictEqual(decks[1].order, [...trace.second]);
    });
  }
});
