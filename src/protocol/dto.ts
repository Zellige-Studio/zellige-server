/**
 * Wire DTOs for the Zellige online protocol, PROTOCOL_VERSION 1 (M2-A §8.4, §8.5, §9.2).
 *
 * Shared contract (owned by the M2.1 lead): types only, no logic. Every field below is taken
 * from the report; nothing is added. Messages that exist only if an unresolved decision is
 * approved (`ready_timeout` D11, `turn_deadline` D3, the `forfeit_timeout` reason D3) are
 * deliberately absent.
 *
 * Conventions:
 * - Card values on the wire are card ids (0..39, `cardId(card)` from src/game), never Card objects.
 * - Per-seat arrays (`scores`, `pileCounts`, `handCounts`) are indexed by seat. They are plain
 *   arrays, not tuples, so 2v2 can reuse the shapes.
 */
import type { Rank, ScoreReason, Seat, SeatOrNone } from "../game/index.js";
import type { CommandResultCode } from "./codes.js";

/** A card on the wire: `cardId(card)`, an integer 0..39. */
export type CardId = number;

/** Room phases (§3.1). */
export type RoomPhase = "Waiting" | "Starting" | "InProgress" | "Suspended" | "Finished" | "Aborted" | "Closed";

/** Room visibility (§3.2). */
export type Visibility = "public" | "private";

// ---------------------------------------------------------------------------
// Client → server room messages (§8.4). Validated server-side before use.
// ---------------------------------------------------------------------------

/** `set_ready` [APPROVED D1, D1-a, TR13]. `rosterVersion` is required. */
export interface SetReadyMessage {
  readonly seq: number;
  readonly ready: boolean;
  readonly rosterVersion: number;
}

/** `play_card`. */
export interface PlayCardMessage {
  readonly seq: number;
  readonly cardId: CardId;
}

/** `announce`. */
export interface AnnounceMessage {
  readonly seq: number;
  readonly rank: Rank;
}

/** `resync`: a read; not sequenced. */
export interface ResyncMessage {
  readonly lastEventSeq: number;
}

// ---------------------------------------------------------------------------
// Projected engine events (§9.2): what one seat receives. Built field by field.
// ---------------------------------------------------------------------------

export interface ProjectedDeckStarted {
  readonly type: "deckStarted";
  readonly deckRound: number;
  readonly dealer: Seat;
}

/** The only event that differs per seat: the other hands become counts. */
export interface ProjectedDealStarted {
  readonly type: "dealStarted";
  readonly dealNumber: number;
  /** The receiving seat's hand: `hands[seat]` as card ids. */
  readonly yourHand: readonly CardId[];
  /** `hands.map(h => h.length)`, index = seat. */
  readonly handCounts: readonly number[];
  readonly stockRemaining: number;
}

export interface ProjectedTurnStarted {
  readonly type: "turnStarted";
  readonly seat: Seat;
}

export interface ProjectedCardPlayed {
  readonly type: "cardPlayed";
  readonly seat: Seat;
  readonly card: CardId;
  readonly captured: readonly CardId[];
  readonly isCapture: boolean;
}

/** Same fields as the engine's Announcement (public once resolved). */
export interface ProjectedAnnouncement {
  readonly seat: Seat;
  readonly rank: Rank;
  readonly isTringla: boolean;
  readonly value: number;
  readonly count: number;
}

export interface ProjectedAnnouncementsResolved {
  readonly type: "announcementsResolved";
  readonly announcements: readonly ProjectedAnnouncement[];
  readonly winner: SeatOrNone;
}

export interface ProjectedScoreAwarded {
  readonly type: "scoreAwarded";
  readonly seat: Seat;
  readonly points: number;
  readonly requested: number;
  readonly reason: ScoreReason;
  readonly newScore: number;
}

export interface ProjectedDeckTallied {
  readonly type: "deckTallied";
  readonly leftover: readonly CardId[];
  readonly leftoverTo: SeatOrNone;
  readonly lastCapturer: SeatOrNone;
  readonly pileCounts: readonly number[];
  readonly dealer: Seat;
}

export interface ProjectedMatchEnded {
  readonly type: "matchEnded";
  readonly winner: Seat;
  readonly scores: readonly number[];
}

export type ProjectedEvent =
  | ProjectedDeckStarted
  | ProjectedDealStarted
  | ProjectedTurnStarted
  | ProjectedCardPlayed
  | ProjectedAnnouncementsResolved
  | ProjectedScoreAwarded
  | ProjectedDeckTallied
  | ProjectedMatchEnded;

// ---------------------------------------------------------------------------
// Server → client messages (§8.5)
// ---------------------------------------------------------------------------

/** A sealed announcement, visible only to its announcer (§8.4 `announce`, §9.1). */
export interface SealedAnnouncement {
  readonly rank: Rank;
  readonly kind: "ronda" | "tringla";
}

/** One seat in a TR13 roster (R-D1.11). */
export interface RosterSeat {
  readonly seat: number;
  readonly displayName: string;
  readonly connected: boolean;
  readonly ready: boolean;
}

/** The current roster and its version, carried by a `ROSTER_CHANGED` result (R-D1.11). */
export interface RosterSnapshot {
  readonly rosterVersion: number;
  readonly seats: readonly RosterSeat[];
}

/**
 * `command_result` (§8.5): `{seq, ok, code?, expectedSeq?, sealed?, roster?}`.
 * - `expectedSeq` only with `SEQ_GAP`.
 * - `sealed` only on a successful `announce`, sent to the announcer only.
 * - `roster` only with `ROSTER_CHANGED`.
 * For an accepted seq, a retry receives this exact stored object (§8.1).
 */
export interface CommandResult {
  readonly seq: number;
  readonly ok: boolean;
  readonly code?: CommandResultCode;
  readonly expectedSeq?: number;
  readonly sealed?: SealedAnnouncement;
  readonly roster?: RosterSnapshot;
}

/** `match_events` (§8.5). */
export interface MatchEventsMessage {
  readonly fromSeq: number;
  readonly toSeq: number;
  readonly events: readonly ProjectedEvent[];
}

/**
 * `capturePreviews{cardId: cardId[]}`. Keys are the seat's legal card ids (as JSON object
 * keys, i.e. strings); each value is the table cards that card would capture ([] = a drop).
 * Keys = legal cards because previews serve the playable cards (§11.3, TR8).
 */
export type CapturePreviews = { readonly [cardId: string]: readonly CardId[] };

/** `turn_options` (§8.5). */
export interface TurnOptions {
  readonly eventSeq: number;
  readonly legalCardIds: readonly CardId[];
  readonly announceableRanks: readonly Rank[];
  readonly capturePreviews: CapturePreviews;
}

/** A seat as shown in `match_snapshot` (§8.5). */
export interface SnapshotSeat {
  readonly displayName: string;
  readonly connected: boolean;
  /** A duration computed at send time, never an absolute deadline (§6.5). */
  readonly graceRemainingMs?: number;
}

/** `match_finished` (§8.5). The reason `"forfeit_timeout"` exists only if D3 is approved. */
export interface MatchFinishedMessage {
  readonly reason: "normal" | "forfeit_disconnect" | "forfeit_left" | "abandoned" | "server_shutdown";
  /** A seat, or -1 for no winner. */
  readonly winnerSeat: number;
  readonly scores: readonly number[];
  readonly finalEventSeq: number;
}

/** `match_snapshot` (§8.5). */
export interface MatchSnapshot {
  readonly eventSeq: number;
  readonly yourLastSeq: number;
  readonly phase: RoomPhase;
  readonly yourSeat: Seat;
  readonly dealer: Seat;
  readonly currentPlayer: Seat;
  readonly deckRound: number;
  readonly dealNumber: number;
  readonly scores: readonly number[];
  readonly pileCounts: readonly number[];
  readonly stockCount: number;
  readonly table: readonly CardId[];
  readonly yourHand: readonly CardId[];
  readonly handCounts: readonly number[];
  readonly announceWindowOpen: boolean;
  readonly yourSealedAnnouncements: readonly SealedAnnouncement[];
  readonly seats: readonly SnapshotSeat[];
  readonly legalCardIds: readonly CardId[];
  readonly announceableRanks: readonly Rank[];
  readonly capturePreviews: CapturePreviews;
  /** Present once the match has a result. Typed as the `match_finished` payload (interpretation; see M2.1 notes). */
  readonly result?: MatchFinishedMessage;
}

/**
 * Room data that the engine does not hold, supplied by the (future, M2.3/M2.4) room layer
 * to `buildSnapshot` (approved option A: no engine change).
 */
export interface SnapshotContext {
  readonly eventSeq: number;
  readonly yourLastSeq: number;
  readonly phase: RoomPhase;
  readonly seats: readonly SnapshotSeat[];
  /** The receiving seat's own sealed announcements, recorded by the room from successful `announce` commands. */
  readonly yourSealedAnnouncements: readonly SealedAnnouncement[];
  readonly result?: MatchFinishedMessage;
}

/** `welcome` (§8.5). `inviteCode` only for a private room's seated members. */
export interface WelcomeMessage {
  readonly protocolVersion: number;
  readonly rulesetVersion: number;
  readonly roomId: string;
  readonly yourSeat: number;
  readonly seatCount: number;
  readonly visibility: Visibility;
  readonly phase: RoomPhase;
  readonly yourLastSeq: number;
  readonly inviteCode?: string;
}

/** `presence` (§8.5). */
export interface PresenceMessage {
  readonly seat: number;
  readonly status: "connected" | "reconnecting" | "left";
  readonly graceRemainingMs?: number;
}

/** `matchmaking_timeout` (§8.5): an empty payload. */
export type MatchmakingTimeoutMessage = Readonly<Record<string, never>>;

/** `server_notice` (§8.5). */
export interface ServerNoticeMessage {
  readonly code: "DRAINING" | "SHUTDOWN_IMMINENT";
  readonly remainingMs?: number;
}
