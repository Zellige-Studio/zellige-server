/**
 * The complete rules engine for a two-player Ronda match (port of Zellige.Core RondaGame.cs).
 *
 * Holds the match state, validates commands (playCard, announce) and returns what happened as
 * an ordered list of events. No networking, UI or global state: the only source of randomness is
 * the injected {@link RandomSource}, so a game is fully reproducible from its seed and commands.
 * Seats are 0 and 1. Rule ids (RL-xx, H-x) refer to the Unity project's rules documentation.
 */
import {
  type Card,
  type Rank,
  RANKS,
  cardToString,
  createCard,
  createStandardDeck,
  indexOfCard,
  isCompleteDeck,
  rankIndex,
  shuffleDeck,
} from "./card.js";
import { findCaptures } from "./captureRules.js";
import { IllegalActionError, InvalidArgumentError } from "./errors.js";
import {
  type Announcement,
  type GameEvent,
  type SeatOrNone,
  ScoreReason,
} from "./events.js";
import { type GameSetup, normalizeAndValidateSetup } from "./gameSetup.js";
import { DotNetRandom, type RandomSource } from "./random.js";
import {
  BothReachTarget,
  FirstPlayer,
  type RulesConfig,
  type Seat,
  createRules,
  validateRules,
} from "./rulesConfig.js";

export interface StartMatchOptions {
  /** First dealer; overrides RulesConfig.firstDealerSeat. Omitted/null = from the rules, else random (H-10). */
  readonly firstDealer?: Seat | null;
  /**
   * Fixed order for the first deck (index 0 is the top card), for tests and scripted games.
   * Each deal gives the first player (the non-dealer by default, see RulesConfig.firstPlayer)
   * the next cardsPerDeal cards, then the other player. Later decks are shuffled.
   */
  readonly firstDeckOrder?: readonly Card[] | null;
}

function other(seat: Seat): Seat {
  return seat === 0 ? 1 : 0;
}

function isSeat(seat: unknown): seat is Seat {
  return seat === 0 || seat === 1;
}

function requireSeat(seat: number): Seat {
  if (!isSeat(seat)) throw new RangeError(`Seat must be 0 or 1, got ${seat}.`);
  return seat;
}

/** Copies a card into a fresh frozen card, so the engine never shares mutable objects with callers. */
function copyCard(card: Card): Card {
  return createCard(card.suit, card.rank);
}

function freezeCards(cards: readonly Card[]): readonly Card[] {
  return Object.freeze(cards.slice());
}

export class RondaGame {
  static readonly PLAYER_COUNT = 2;

  /** The rules of this game (a frozen, complete copy of what was passed in). */
  readonly rules: RulesConfig;

  private readonly rng: RandomSource;
  private readonly hands: [Card[], Card[]] = [[], []];
  private readonly piles: [Card[], Card[]] = [[], []];
  private readonly tableCards: Card[] = [];
  private readonly stock: Card[] = [];
  private readonly scores: [number, number] = [0, 0];
  private readonly announcements: Announcement[] = [];
  private readonly ranksPlayedThisDeal: [Set<Rank>, Set<Rank>] = [new Set(), new Set()];

  private events: GameEvent[] = [];
  private started = false;
  private announceWindowOpen = false;
  private playsThisDeal = 0;
  private lastCapturer: SeatOrNone = -1;
  private hasLastPlay = false;
  private lastPlaySeat: Seat = 0;
  private lastPlayCard: Card | null = null;
  private lastPlayWasDrop = false;
  private lastPlayDeal = 0;
  private tallying = false;
  // H-6: while true, reaching the target is noted and the match ends after the current group of points.
  private deferMatchEnd = false;
  private pendingWinner: SeatOrNone = -1;

  private dealerSeat: Seat = 0;
  private currentSeat: Seat = 0;
  private deckRoundNumber = 0;
  private dealNo = 0;
  private matchOver = false;
  private winnerSeat: SeatOrNone = -1;

  /**
   * @param rules  Rule overrides; missing fields take the defaults (like C# `new RulesConfig { ... }`).
   * @param random A seed for {@link DotNetRandom} (same seed as Unity = same matches), or any RandomSource.
   */
  constructor(rules: Partial<RulesConfig>, random: number | RandomSource) {
    if (rules === null || rules === undefined) throw new InvalidArgumentError("rules is required.");
    if (random === null || random === undefined) throw new InvalidArgumentError("random (a seed or a RandomSource) is required.");
    this.rules = createRules(rules);
    this.rng = typeof random === "number" ? new DotNetRandom(random) : random;
  }

  // ---------- Read-only state ----------

  get dealer(): Seat { return this.dealerSeat; }
  get currentPlayer(): Seat { return this.currentSeat; }
  /** 1-based number of the current pass through the 40 cards. */
  get deckRound(): number { return this.deckRoundNumber; }
  /** 1-based number of the current deal inside the deck round. */
  get dealNumber(): number { return this.dealNo; }
  get isMatchOver(): boolean { return this.matchOver; }
  /** Winning seat, or -1 while the match is running. */
  get winner(): SeatOrNone { return this.winnerSeat; }
  get isAnnounceWindowOpen(): boolean { return this.announceWindowOpen; }
  get isStarted(): boolean { return this.started; }

  /** Cards on the table, in the order they were put there (a copy). */
  get table(): readonly Card[] { return freezeCards(this.tableCards); }
  get stockCount(): number { return this.stock.length; }
  /** The seat's hand (a copy). */
  getHand(seat: number): readonly Card[] { return freezeCards(this.hands[requireSeat(seat)]); }
  getPileCount(seat: number): number { return this.piles[requireSeat(seat)].length; }
  getScore(seat: number): number { return this.scores[requireSeat(seat)]; }

  // ---------- Commands ----------

  /**
   * Starts a match. The first dealer comes from `options.firstDealer`, else
   * RulesConfig.firstDealerSeat, else the random source (H-10).
   * Throws {@link IllegalActionError} if already started, {@link InvalidArgumentError} for a bad
   * deck order, dealer or rule setting.
   */
  startMatch(options: StartMatchOptions = {}): readonly GameEvent[] {
    if (this.started) throw new IllegalActionError("The match has already started.");
    const firstDeckOrder = options.firstDeckOrder ?? null;
    if (firstDeckOrder !== null && !isCompleteDeck(firstDeckOrder)) {
      throw new InvalidArgumentError("A fixed deck order must contain each of the 40 cards exactly once.");
    }
    validateRules(this.rules);
    const firstDealer = options.firstDealer ?? null;
    if (firstDealer !== null && !isSeat(firstDealer)) {
      throw new InvalidArgumentError("firstDealer must be null, 0 or 1.");
    }

    this.started = true;
    this.events = [];
    this.dealerSeat = firstDealer ?? this.rules.firstDealerSeat ?? (this.rng.next(RondaGame.PLAYER_COUNT) as Seat);
    this.startDeckRound(firstDeckOrder);
    return this.flushEvents();
  }

  /** Cards the seat may play right now (empty when it is not its turn). */
  getLegalCards(seat: number): Card[] {
    if (!this.started || this.matchOver || seat !== this.currentSeat) return [];
    const hand = this.hands[this.currentSeat];
    if (this.rules.mustCapture) {
      const capturing = hand.filter((card) => this.previewCaptures(card).length > 0);
      if (capturing.length > 0) return capturing;
    }
    return hand.slice();
  }

  canPlay(seat: number, card: Card): boolean {
    if (card === null || typeof card !== "object") return false;
    return indexOfCard(this.getLegalCards(seat), card) >= 0;
  }

  /**
   * The table cards that playing `card` would capture right now, under this game's rules
   * (including chainWrapsAfterTwelve). Does not change the game.
   */
  previewCaptures(card: Card): Card[] {
    return findCaptures(this.tableCards, card, this.rules.chainWrapsAfterTwelve);
  }

  /**
   * Plays one card (RL-07). The card captures automatically when its rank is on the table
   * (RL-08, RL-09), otherwise it stays on the table (RL-10).
   * Throws {@link IllegalActionError} when the play is not legal (nothing changes).
   */
  playCard(seat: number, card: Card): readonly GameEvent[] {
    if (!this.canPlay(seat, card)) {
      const shown = card !== null && typeof card === "object" ? cardToString(card) : String(card);
      throw new IllegalActionError(`Illegal play: seat ${seat}, ${shown}.`);
    }
    const s = seat as Seat;
    this.events = [];

    const hand = this.hands[s];
    const played = hand[indexOfCard(hand, card)]; // the engine's own card object
    const isDerba = this.wouldBeDerba(s, played);
    hand.splice(indexOfCard(hand, played), 1);
    this.ranksPlayedThisDeal[s].add(played.rank);

    const captured = this.previewCaptures(played);
    this.emit({ type: "cardPlayed", seat: s, card: played, captured: freezeCards(captured), isCapture: captured.length > 0 });

    const isFinalPlayOfDeck = this.stock.length === 0 && this.hands[0].length === 0 && this.hands[1].length === 0;
    if (captured.length > 0) {
      for (const taken of captured) this.tableCards.splice(indexOfCard(this.tableCards, taken), 1);
      this.piles[s].push(played, ...captured);
      this.lastCapturer = s;

      this.deferMatchEnd = this.rules.pointsAfterWinningPointCount;
      if (isDerba) this.award(s, this.rules.derbaPoints, ScoreReason.Derba, false);
      if (this.tableCards.length === 0 && (!isFinalPlayOfDeck || this.rules.missaOnFinalPlay)) {
        this.award(s, this.rules.missaPoints, ScoreReason.Missa, false);
      }
      this.finishDeferredMatchEnd();
    } else {
      this.tableCards.push(played);
    }

    this.hasLastPlay = true;
    this.lastPlaySeat = s;
    this.lastPlayCard = played;
    this.lastPlayWasDrop = captured.length === 0;
    this.lastPlayDeal = this.dealNo;
    if (this.matchOver) return this.flushEvents();

    this.playsThisDeal++;
    if (this.announceWindowOpen && this.playsThisDeal >= this.rules.announceWindowPlays) {
      this.resolveAnnouncements();
      if (this.matchOver) return this.flushEvents();
    }

    if (this.hands[0].length === 0 && this.hands[1].length === 0) {
      if (this.stock.length > 0) {
        this.deal();
      } else {
        this.tallyDeck();
        if (!this.matchOver) this.startDeckRound(null);
      }
    } else {
      this.currentSeat = other(s);
      this.emit({ type: "turnStarted", seat: this.currentSeat });
    }
    return this.flushEvents();
  }

  /**
   * True when playing this card would capture the card the opponent dropped on the immediately
   * preceding play (RL-13; H-5 for a drop in the previous deal).
   */
  wouldBeDerba(seat: number, card: Card): boolean {
    return this.hasLastPlay
      && this.lastPlayWasDrop
      && this.lastPlaySeat !== seat
      && this.lastPlayCard !== null
      && this.lastPlayCard.rank === card.rank
      && (this.rules.derbaAcrossDeals || this.lastPlayDeal === this.dealNo);
  }

  /**
   * Ranks the seat may announce now: it holds two or more, has not played one this deal, has
   * not announced it yet, and the window is still open (RL-14). Empty for an invalid seat.
   */
  getAnnounceableRanks(seat: number): Rank[] {
    if (!this.started || this.matchOver || !this.announceWindowOpen || !isSeat(seat)) return [];
    return RANKS.filter((rank) =>
      this.countInHand(seat, rank) >= 2
      && !this.ranksPlayedThisDeal[seat].has(rank)
      && !this.hasAnnounced(seat, rank));
  }

  /**
   * Declares a ronda or tringla. Announcements stay sealed until the window closes.
   * Returns false (and changes nothing) when the announcement is not allowed.
   */
  announce(seat: number, rank: number): boolean {
    if (!isSeat(seat) || !this.getAnnounceableRanks(seat).includes(rank as Rank)) return false;
    const r = rank as Rank;

    const count = this.countInHand(seat, r);
    const isTringla = count === 3 || (count === 4 && this.rules.quadCountsAsTringla);
    const value = isTringla ? this.rules.tringlaPoints
      : count === 4 ? 2 * this.rules.rondaPoints
        : this.rules.rondaPoints;
    const quadAsTwo = count === 4 && !isTringla && this.rules.quadCountsAsTwoAnnouncements; // H-9
    this.announcements.push(Object.freeze({ seat, rank: r, isTringla, value, count: quadAsTwo ? 2 : 1 }));
    return true;
  }

  // ---------- Test-only factory ----------

  /**
   * Creates a game already in the given state, ready for the next command (port of the
   * test-only C# RondaGame.FromSetup). Nothing is dealt or scored here; from then on the game
   * runs through the normal commands. Throws {@link InvalidArgumentError} when the state is impossible.
   * Intended for tests and scripted scenarios.
   */
  static fromSetup(setup: GameSetup): RondaGame {
    const s = normalizeAndValidateSetup(setup);
    const game = new RondaGame(s.rules, s.seed);
    game.started = true;
    game.dealerSeat = s.dealer;
    game.currentSeat = s.currentPlayer;
    game.deckRoundNumber = s.deckRound;
    game.dealNo = s.dealNumber;
    for (const seat of [0, 1] as const) {
      game.hands[seat].push(...s.hands[seat].map(copyCard));
      game.piles[seat].push(...s.piles[seat].map(copyCard));
      game.scores[seat] = s.scores[seat];
    }
    game.tableCards.push(...s.table.map(copyCard));
    game.stock.push(...s.stock.map(copyCard));
    game.lastCapturer = s.lastCapturer;
    if (s.lastPlay !== null) {
      game.hasLastPlay = true;
      game.lastPlaySeat = s.lastPlay.seat;
      game.lastPlayCard = copyCard(s.lastPlay.card);
      game.lastPlayWasDrop = s.lastPlay.wasDrop;
      const deal = s.lastPlay.deal ?? 0;
      game.lastPlayDeal = deal === 0 ? s.dealNumber : deal;
    }
    game.announceWindowOpen = s.announceWindowOpen;
    game.playsThisDeal = s.playsThisDeal;
    return game;
  }

  // ---------- Internals ----------

  private emit(event: GameEvent): void {
    this.events.push(Object.freeze(event));
  }

  private flushEvents(): readonly GameEvent[] {
    const events = this.events;
    this.events = [];
    return Object.freeze(events);
  }

  private startDeckRound(fixedOrder: readonly Card[] | null): void {
    this.deckRoundNumber++;
    if (this.deckRoundNumber > 1 && this.rules.dealerAlternates) this.dealerSeat = other(this.dealerSeat);

    this.tableCards.length = 0;
    this.piles[0].length = 0;
    this.piles[1].length = 0;
    this.stock.length = 0;
    if (fixedOrder !== null) {
      this.stock.push(...fixedOrder.map(copyCard));
    } else {
      this.stock.push(...createStandardDeck());
      shuffleDeck(this.stock, this.rng);
    }
    this.lastCapturer = -1;
    this.hasLastPlay = false;
    this.dealNo = 0;

    this.emit({ type: "deckStarted", deckRound: this.deckRoundNumber, dealer: this.dealerSeat });
    this.deal();
  }

  private deal(): void {
    if (this.announceWindowOpen) this.resolveAnnouncements();
    if (this.matchOver) return;

    this.dealNo++;
    const first: Seat = this.rules.firstPlayer === FirstPlayer.Dealer ? this.dealerSeat : other(this.dealerSeat); // H-1
    this.drawCards(first);
    this.drawCards(other(first));

    this.playsThisDeal = 0;
    this.announcements.length = 0;
    this.ranksPlayedThisDeal[0].clear();
    this.ranksPlayedThisDeal[1].clear();
    this.announceWindowOpen = true;
    this.currentSeat = first;

    this.emit({
      type: "dealStarted",
      dealNumber: this.dealNo,
      hands: Object.freeze([freezeCards(this.hands[0]), freezeCards(this.hands[1])] as const),
      stockRemaining: this.stock.length,
    });
    this.emit({ type: "turnStarted", seat: this.currentSeat });
  }

  private drawCards(seat: Seat): void {
    for (let i = 0; i < this.rules.cardsPerDeal && this.stock.length > 0; i++) {
      this.hands[seat].push(this.stock.shift() as Card);
    }
  }

  /** Closes the announcement window and scores the contest (RL-16, RL-17). */
  private resolveAnnouncements(): void {
    this.announceWindowOpen = false;
    if (this.announcements.length === 0) return;

    const winner = this.findContestWinner();
    this.emit({ type: "announcementsResolved", announcements: Object.freeze(this.announcements.slice()), winner });
    if (winner < 0) return; // H-2: AnnouncementTie.NobodyScores, the only defined option
    const w = winner as Seat;

    let own = 0;
    let opposing = 0;
    let winnerHasTringla = false;
    for (const a of this.announcements) {
      if (a.seat === w) {
        own += a.value;
        winnerHasTringla = winnerHasTringla || a.isTringla;
      } else {
        opposing += a.count; // H-9: a quad may count as two announcements
      }
    }

    // H-8: TringlaAwardCap.WholeAwardUncapped, the only defined option.
    const capped = this.rules.rondaCannotWin && !winnerHasTringla;
    this.deferMatchEnd = this.rules.pointsAfterWinningPointCount;
    this.award(w, own, ScoreReason.Announcement, capped);
    if (opposing > 0) this.award(w, opposing, ScoreReason.AnnouncementBonus, capped);
    this.finishDeferredMatchEnd();
  }

  private findContestWinner(): SeatOrNone {
    const best0 = this.bestAnnouncement(0);
    const best1 = this.bestAnnouncement(1);
    if (best0 === null) return 1;
    if (best1 === null) return 0;

    const comparison = RondaGame.compareStrength(best0, best1);
    if (comparison === 0) return -1;
    return comparison > 0 ? 0 : 1;
  }

  private bestAnnouncement(seat: Seat): Announcement | null {
    let best: Announcement | null = null;
    for (const a of this.announcements) {
      if (a.seat !== seat) continue;
      if (best === null || RondaGame.compareStrength(a, best) > 0) best = a;
    }
    return best;
  }

  /**
   * Positive when a is stronger: a tringla beats a ronda; between rondas the higher rank wins;
   * between tringlas the lower rank wins (RL-16).
   */
  private static compareStrength(a: Announcement, b: Announcement): number {
    if (a.isTringla !== b.isTringla) return a.isTringla ? 1 : -1;
    const difference = rankIndex(a.rank) - rankIndex(b.rank);
    return a.isTringla ? -difference : difference;
  }

  /** End of a deck: leftover cards, dealer rule, cards over the threshold (RL-19 to RL-23). */
  private tallyDeck(): void {
    this.tallying = true;

    const leftover = this.tableCards.slice();
    this.tableCards.length = 0;
    if (this.lastCapturer >= 0) this.piles[this.lastCapturer as Seat].push(...leftover);

    this.emit({
      type: "deckTallied",
      leftover: freezeCards(leftover),
      leftoverTo: leftover.length > 0 ? this.lastCapturer : -1,
      lastCapturer: this.lastCapturer,
      pileCounts: Object.freeze([this.piles[0].length, this.piles[1].length] as const),
      dealer: this.dealerSeat,
    });

    if (this.lastCapturer >= 0 && this.lastCapturer !== this.dealerSeat) {
      this.award(other(this.dealerSeat), this.rules.dealerPenaltyPoints, ScoreReason.DealerPenalty, false);
    }
    for (const seat of [0, 1] as const) {
      const extra = this.piles[seat].length - this.rules.pileThreshold;
      if (extra > 0) this.award(seat, extra, ScoreReason.CardsOverThreshold, false);
    }

    this.tallying = false;

    // RL-23(b): after the whole tally, one player at or above the target wins.
    const reached0 = this.scores[0] >= this.rules.targetScore;
    const reached1 = this.scores[1] >= this.rules.targetScore;
    if (reached0 && reached1) {
      // H-3: both reached it in the same tally.
      if (this.rules.bothReachTarget === BothReachTarget.HigherScoreWinsTieReplays && this.scores[0] !== this.scores[1]) {
        this.endMatch(this.scores[0] > this.scores[1] ? 0 : 1);
      }
      // Otherwise another deck is played.
    } else if (reached0 || reached1) {
      this.endMatch(reached0 ? 0 : 1);
    }
  }

  private award(seat: Seat, points: number, reason: ScoreReason, cappedBelowTarget: boolean): void {
    if (this.matchOver) return;

    let granted = points;
    if (cappedBelowTarget) {
      const room = Math.max(0, this.rules.targetScore - 1 - this.scores[seat]);
      granted = Math.min(points, room);
    }
    this.scores[seat] += granted;
    this.emit({ type: "scoreAwarded", seat, points: granted, requested: points, reason, newScore: this.scores[seat] });

    // RL-23(a): during play the match ends the moment the target is reached
    // (H-6: or after the rest of this group of points, when pointsAfterWinningPointCount).
    if (!this.tallying && granted > 0 && this.scores[seat] >= this.rules.targetScore) {
      if (!this.deferMatchEnd) this.endMatch(seat);
      else if (this.pendingWinner < 0) this.pendingWinner = seat;
    }
  }

  /** H-6: ends the match noted during a deferred group of points, if any. */
  private finishDeferredMatchEnd(): void {
    this.deferMatchEnd = false;
    if (this.pendingWinner < 0) return;
    const winner = this.pendingWinner as Seat;
    this.pendingWinner = -1;
    this.endMatch(winner);
  }

  private endMatch(winner: Seat): void {
    this.matchOver = true;
    this.winnerSeat = winner;
    this.announceWindowOpen = false;
    this.emit({ type: "matchEnded", winner, scores: Object.freeze([this.scores[0], this.scores[1]] as const) });
  }

  private countInHand(seat: Seat, rank: Rank): number {
    let count = 0;
    for (const card of this.hands[seat]) {
      if (card.rank === rank) count++;
    }
    return count;
  }

  private hasAnnounced(seat: Seat, rank: Rank): boolean {
    return this.announcements.some((a) => a.seat === seat && a.rank === rank);
  }
}

