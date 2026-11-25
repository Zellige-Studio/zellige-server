/**
 * Every tunable or not-yet-verified rule (port of Zellige.Core RulesConfig.cs).
 *
 * "Verified" = observed in the reference game; "provisional" = the Unity project's default.
 * Rule ids (RL-xx) and assumption ids (H-x) refer to the Unity project's documentation
 * (docs/phase3/03_rules_and_scoring_spec.md, docs/mvp/06_test_fixture_and_rules_config.md).
 * The defaults below are exactly the C# defaults.
 */
import { InvalidArgumentError } from "./errors.js";

/** A seat at the table: 0 or 1. */
export type Seat = 0 | 1;

/** H-1: who plays first in every deal. */
export const FirstPlayer = {
  /** The player who did not deal (current behaviour). */
  NonDealer: "NonDealer",
  /** The dealer. */
  Dealer: "Dealer",
} as const;
export type FirstPlayer = (typeof FirstPlayer)[keyof typeof FirstPlayer];

/**
 * H-2: equal best announcements. Only option: nobody scores. The tutorial's "later Derbas on
 * that number pay the other side" is not defined precisely enough to implement.
 */
export const AnnouncementTie = {
  NobodyScores: "NobodyScores",
} as const;
export type AnnouncementTie = (typeof AnnouncementTie)[keyof typeof AnnouncementTie];

/** H-3: both players at or above the target after one end-of-deck tally. */
export const BothReachTarget = {
  /** The higher score wins; an exact tie plays another deck (current behaviour). */
  HigherScoreWinsTieReplays: "HigherScoreWinsTieReplays",
  /** Always play another deck. */
  AlwaysPlayAnotherDeck: "AlwaysPlayAnotherDeck",
} as const;
export type BothReachTarget = (typeof BothReachTarget)[keyof typeof BothReachTarget];

/** H-7: sealed announcements when the match ends during play. Only option: discarded. */
export const PendingAnnouncementsAtMatchEnd = {
  Discard: "Discard",
} as const;
export type PendingAnnouncementsAtMatchEnd =
  (typeof PendingAnnouncementsAtMatchEnd)[keyof typeof PendingAnnouncementsAtMatchEnd];

/** H-8: the ronda cap and awards that contain a tringla. Only option: no part of the award is capped. */
export const TringlaAwardCap = {
  WholeAwardUncapped: "WholeAwardUncapped",
} as const;
export type TringlaAwardCap = (typeof TringlaAwardCap)[keyof typeof TringlaAwardCap];

export interface RulesConfig {
  /** Verified (RL-02): first to 41. */
  readonly targetScore: number;
  /** Verified (RL-05): 1v1 deals 4 cards to each player, five times per deck. */
  readonly cardsPerDeal: number;
  /** Provisional (RL-11): when true a player holding a capturing card must play one. Default: free choice. */
  readonly mustCapture: boolean;
  /** Verified (RL-12): clearing the table scores 1. */
  readonly missaPoints: number;
  /** Provisional (RL-12): Missa also counts on the very last play of a deck. */
  readonly missaOnFinalPlay: boolean;
  /** Verified (RL-13): capturing the card the opponent has just dropped scores 1 (no 1/5/10 escalation). */
  readonly derbaPoints: number;
  /** Verified from tutorial text (RL-14): a pair is worth 1. */
  readonly rondaPoints: number;
  /** Verified from tutorial text (RL-14): three of a kind is worth 5. */
  readonly tringlaPoints: number;
  /** Provisional (RL-14): four of a kind is announced as one tringla. */
  readonly quadCountsAsTringla: boolean;
  /**
   * Provisional MVP simplification of RL-15: the announcement window closes after this many
   * plays in the deal (2 = each player must announce before their first card). Announcements
   * stay hidden until the window closes, then are resolved once.
   */
  readonly announceWindowPlays: number;
  /** Verified from tutorial text (RL-17): ronda points cannot lift a score above target - 1. */
  readonly rondaCannotWin: boolean;
  /** Verified (RL-20): +5 to the non-dealer when the dealer did not make the last capture. */
  readonly dealerPenaltyPoints: number;
  /** Verified (RL-21): one point per captured card above this count. */
  readonly pileThreshold: number;
  /** Provisional (RL-04): the dealer alternates after every deck. */
  readonly dealerAlternates: boolean;

  // ----- Unverified assumptions H-1 … H-10 (defaults = behaviour before these settings existed) -----

  /** H-1. Who plays first in every deal. */
  readonly firstPlayer: FirstPlayer;
  /** H-2. Both players' best announcements are equal (same kind and rank). */
  readonly announcementTie: AnnouncementTie;
  /** H-3. Both players at or above the target after one end-of-deck tally. */
  readonly bothReachTarget: BothReachTarget;
  /** H-4. The upward chain continues from 12 to 1. */
  readonly chainWrapsAfterTwelve: boolean;
  /** H-5. A Derba can take the card the opponent dropped on the last play of the previous deal (same deck). Never across decks. */
  readonly derbaAcrossDeals: boolean;
  /**
   * H-6. When a point reaches the target during play, further points from the same play or the same
   * announcement award still count. The winner does not change; the final score can be higher.
   */
  readonly pointsAfterWinningPointCount: boolean;
  /** H-7. Announcements still sealed when the match ends during play. */
  readonly pendingAnnouncementsAtMatchEnd: PendingAnnouncementsAtMatchEnd;
  /** H-8. How the target-1 cap treats an announcement award that contains a tringla. */
  readonly tringlaAwardCap: TringlaAwardCap;
  /**
   * H-9. Only used when quadCountsAsTringla is false: four of a kind counts as two announcements
   * for the opponent's "+1 per announcement" bonus, instead of one announcement worth 2.
   */
  readonly quadCountsAsTwoAnnouncements: boolean;
  /** H-10. The first dealer of a match: null = random (from the match random source), or seat 0 / 1. startMatch's firstDealer overrides it. */
  readonly firstDealerSeat: Seat | null;
}

/** The C# RulesConfig defaults. */
export const DEFAULT_RULES: RulesConfig = Object.freeze({
  targetScore: 41,
  cardsPerDeal: 4,
  mustCapture: false,
  missaPoints: 1,
  missaOnFinalPlay: true,
  derbaPoints: 1,
  rondaPoints: 1,
  tringlaPoints: 5,
  quadCountsAsTringla: true,
  announceWindowPlays: 2,
  rondaCannotWin: true,
  dealerPenaltyPoints: 5,
  pileThreshold: 20,
  dealerAlternates: true,
  firstPlayer: FirstPlayer.NonDealer,
  announcementTie: AnnouncementTie.NobodyScores,
  bothReachTarget: BothReachTarget.HigherScoreWinsTieReplays,
  chainWrapsAfterTwelve: false,
  derbaAcrossDeals: true,
  pointsAfterWinningPointCount: false,
  pendingAnnouncementsAtMatchEnd: PendingAnnouncementsAtMatchEnd.Discard,
  tringlaAwardCap: TringlaAwardCap.WholeAwardUncapped,
  quadCountsAsTwoAnnouncements: false,
  firstDealerSeat: null,
});

/**
 * A complete, frozen rules object: the defaults with the given overrides applied, like C#'s
 * `new RulesConfig { X = ... }`. Overrides whose value is `undefined` are ignored.
 * Does not validate; {@link validateRules} runs when a match starts.
 */
export function createRules(overrides: Partial<RulesConfig> = {}): RulesConfig {
  const rules: Record<string, unknown> = { ...DEFAULT_RULES };
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined) rules[key] = value;
  }
  return Object.freeze(rules as unknown as RulesConfig);
}

/**
 * Throws {@link InvalidArgumentError} when a setting holds a value the engine does not implement,
 * so an unsupported rule can never be switched on by accident (port of RulesConfig.Validate()).
 * Like the C# version, numeric settings are not range-checked.
 */
export function validateRules(rules: RulesConfig): void {
  requireDefined(FirstPlayer, rules.firstPlayer, "firstPlayer");
  requireDefined(AnnouncementTie, rules.announcementTie, "announcementTie");
  requireDefined(BothReachTarget, rules.bothReachTarget, "bothReachTarget");
  requireDefined(PendingAnnouncementsAtMatchEnd, rules.pendingAnnouncementsAtMatchEnd, "pendingAnnouncementsAtMatchEnd");
  requireDefined(TringlaAwardCap, rules.tringlaAwardCap, "tringlaAwardCap");
  const seat: unknown = rules.firstDealerSeat;
  if (seat !== null && seat !== undefined && seat !== 0 && seat !== 1) {
    throw new InvalidArgumentError("RulesConfig.firstDealerSeat must be null, 0 or 1.");
  }
}

function requireDefined(options: Readonly<Record<string, string>>, value: unknown, name: string): void {
  if (!Object.values(options).includes(value as string)) {
    throw new InvalidArgumentError(`RulesConfig.${name} has no implemented option ${String(value)}.`);
  }
}
