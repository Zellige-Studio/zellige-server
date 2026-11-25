/**
 * Test-only port of Zellige.AI.SimpleAi (Unity Scripts/AI/SimpleAi.cs). The golden-master
 * matches were recorded with this AI, so it is ported exactly, including its use of the
 * seeded .NET random generator for tie-breaks. It only reads the game through the public API.
 */
import {
  type Card,
  type Rank,
  type RondaGame,
  DotNetRandom,
  findCaptures,
} from "../../../src/game/index.js";

export class SimpleAi {
  private readonly rng: DotNetRandom;

  constructor(seed: number) {
    this.rng = new DotNetRandom(seed);
  }

  /** The AI always announces every pair or triple it is allowed to. */
  chooseAnnouncements(game: RondaGame, seat: number): Rank[] {
    return game.getAnnounceableRanks(seat);
  }

  /** Picks the legal card with the best simple score; ties are broken at random. */
  chooseCard(game: RondaGame, seat: number): Card {
    const legal = game.getLegalCards(seat);
    if (legal.length === 0) throw new Error(`Seat ${seat} has no legal card to play.`);

    let best: Card[] = [];
    let bestScore = Number.MIN_SAFE_INTEGER;
    for (const card of legal) {
      const score = SimpleAi.evaluate(game, seat, card);
      if (score > bestScore) {
        bestScore = score;
        best = [];
      }
      if (score === bestScore) best.push(card);
    }
    return best[this.rng.next(best.length)];
  }

  private static evaluate(game: RondaGame, seat: number, card: Card): number {
    const table = game.table;
    const captured = game.previewCaptures(card);

    if (captured.length > 0) {
      let score = 100 + 10 * captured.length;
      if (captured.length === table.length) score += 60; // Missa
      if (game.wouldBeDerba(seat, card)) score += 60; // Derba
      return score;
    }

    const tableAfterDrop = [...table, card];
    const chainGiven = findCaptures(tableAfterDrop, card, game.rules.chainWrapsAfterTwelve).length;
    let dropScore = -10 * chainGiven;
    if (game.getHand(seat).filter((c) => c.rank === card.rank).length >= 2) dropScore += 15;
    return dropScore;
  }
}
