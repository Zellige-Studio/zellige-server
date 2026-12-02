# Zellige — Unity Client Contract (online 1v1)

**contractVersion 1.1.0** · Milestone **M2.4** · `PROTOCOL_VERSION` stays **1** · Machine-readable twin: [`Unity_Client_Contract.json`](Unity_Client_Contract.json) (checked against the server code by `test/contract/unityClientContract.test.ts`).

**Sources (authoritative):** `docs/architecture/M2-A_Multiplayer_Architecture.md` (frozen r7), `docs/decisions/M2.2_Decision_Contract.md` (frozen r5), `docs/decisions/M2.3_Decision_Record.md` (r7), `docs/decisions/M2.4_Decision_Record.md` (r2), `docs/planning/M2.3_Implementation_Plan.md` (r4), `docs/planning/M2.4_Implementation_Plan.md` (r1).

**What changed in 1.1.0 (M2.4):** gameplay is live (`play_card`, `announce`, `resync`, `turn_options`, `match_finished` with `reason: "normal"`); the room has a new `Finished` phase with a 30 s linger; a per-seat command rate limiter (`RATE_LIMITED`) and a `resync` limit exist; a **temporary** 10-minute inactivity abort exists. `resync` is now accepted (in M2.3 it closed the connection with `4002`). No existing message changed shape.

**Status markers used below:** **live** = implemented by the M2.4 server; **future (M2.x)** = defined by the frozen design but not yet sent or accepted; **provisional / temporary** = live now but scheduled to change or disappear in the named milestone. A client must not send or rely on anything that is not live.

> The Unity client is **not** integrated yet. This document is what a future Unity integration milestone must implement. The Colyseus C# SDK version is **not decided** (§10).

---

## 1. Endpoints

| Environment | HTTP | WebSocket | Status |
|---|---|---|---|
| Local development | `http://localhost:2567` (or the server's `PORT`) | `ws://localhost:2567` | live |
| Production (intended) | `https://ronda.tahableu.me` | `wss://ronda.tahableu.me` | **not configured** — DNS, TLS, proxy and deployment are separately authorised M2.9 work |

The future reverse proxy must route, on the same host: `/api/v1/*`, `/matchmake/*` and WebSocket upgrade traffic. The client must take the base URL from configuration, never hard-code it.

## 2. End-to-end flow (live)

1. **Guest identity** (first launch, or after the guest token is unusable): `POST /api/v1/guest` → store `{guestId, token, expiresAt}` securely (§9).
2. **Refresh** when `expiresAt` is within 7 days: `POST /api/v1/guest/refresh` (Bearer guest token) → replace the stored token. Same `guestId`.
3. **Before every matchmaking call**: `POST /api/v1/session` (Bearer guest token) → `{joinToken, expiresInSeconds: 600}`. Keep the join token **in memory only**; use it for **one** call; discard it after any outcome.
4. **Matchmaking**: set the SDK auth token to the join token, then `joinOrCreate("ronda_1v1", {protocolVersion: 1, displayName, visibility: "public"})`. The server joins the oldest waiting public room with a free seat, or creates one.
5. **Lobby**: receive `welcome`; observe the room Schema (`seats`, `rosterVersion`, `phase`). Every join or leave resets everyone to Not Ready.
6. **Ready**: send `set_ready {seq, ready, rosterVersion}` with the `rosterVersion` of the roster the lobby is displaying. When every seat is Ready, the server starts the match immediately (no countdown).
7. **Match start**: each player receives `match_snapshot` (which already carries your `legalCardIds`, `announceableRanks` and `capturePreviews`), then `match_events` for events `1..N`. No `turn_options` is sent with the start batch.
8. **Play**: on your turn send `play_card {seq, cardId}`; while the announce window is open (either player, turn not required) send `announce {seq, rank}`. Every command gets a `command_result`; an applied play also produces `match_events` and `turn_options` (§6.3). Send one command at a time and wait for its `command_result`.
9. **Recover**: if events or a result are missing, send `resync {lastEventSeq}` and replace your state with the returned `match_snapshot` (§6.1).
10. **End**: the engine ends the match; you receive the final `match_events`, then `match_finished {reason: "normal", winnerSeat, scores, finalEventSeq}`. The room stays open for **30 s** (`resync` still answers; commands get `MATCH_NOT_ACTIVE`), then closes every client with `4000`. Any departure, malformed message or command limit **during play** aborts the match instead (§7, provisional).

## 3. HTTP API (live since M2.2; base path `/api/v1`)

All requests: `Content-Type: application/json`, body ≤ 16 KB, **exact keys only** (an extra or missing key → `400`). Error bodies are `{"error": "<NAME>"}`. Responses carry `Cache-Control: no-store`.

| Method and path | Auth | Request body | `200` response | Errors |
|---|---|---|---|---|
| `POST /api/v1/guest` | none | `{clientVersion, platform}` — `clientVersion` matches `^[0-9A-Za-z._+-]{1,32}$`; `platform` is `"android"` or `"editor"` | `{guestId, token, expiresAt}` (`expiresAt` = epoch seconds) | `400`/`413 INVALID_REQUEST`, `429 RATE_LIMITED` |
| `POST /api/v1/guest/refresh` | `Bearer <guest token>` | `{}` | `{guestId, token, expiresAt}` | `400 INVALID_REQUEST`, `401 AUTH_REQUIRED` / `AUTH_INVALID` / `AUTH_EXPIRED`, `429 RATE_LIMITED` |
| `POST /api/v1/session` | `Bearer <guest token>` | `{}` | `{joinToken, expiresInSeconds}` (`600`) | `400 INVALID_REQUEST`, `401 AUTH_REQUIRED` / `AUTH_INVALID` / `AUTH_EXPIRED`, `429 RATE_LIMITED`, `503 TEMPORARILY_UNAVAILABLE` |
| any other `/api/v1/*` request | — | — | — | `404 {"error":"INVALID_REQUEST"}` (M2.3) |

**Token rules:** guest token lifetime 30 days; refresh accepted up to 7 days after expiry; join token lifetime 600 s, single use. `/session` does **not** accept an expired guest token (refresh first). After `AUTH_EXPIRED` from `/guest/refresh`, create a new guest identity.

**Rate limits (server defaults):** `/guest` 5 per hour per IP; `/guest/refresh` 10 per hour per guest; `/session` 20 per 10 minutes per guest; each endpoint also 50 per second globally.

## 4. Matchmaking (live)

| Item | Value |
|---|---|
| Room name | `ronda_1v1` |
| Exposed methods | `joinOrCreate` (and `reconnect`, which always fails until M2.5 — §7) |
| `room.request()` | not used: no request handlers exist; an unknown request type gets an error reply without a close |
| Not exposed in M2.3 | `create`, `joinById`, `join` → `520 MATCHMAKE_NO_HANDLER` (private rooms are M2.6) |
| Authentication | The join token as the SDK auth token (sent as `Authorization: Bearer` on the matchmaking request) |
| Options | `protocolVersion: 1` (required, exact integer); `displayName` (optional string: present but not a string, or more than 32 raw code points → rejected with `7109 INVALID_OPTIONS`; otherwise sanitised server-side, and missing, empty, disallowed characters, a length outside 2–16 or a reserved name become `"Player"`); `visibility: "public"` (required, the only accepted value) |
| Other option keys | ignored |
| Seat reservation | the WebSocket must connect within 15 s of the matchmaking response |

A rejected matchmaking call has consumed the join token: fetch a new one before retrying (at most 2 automatic retries, back-off 1 s then 3 s — M2-A §4.6.5).

## 5. Room state (Colyseus Schema, public; live)

```text
RondaRoomState
  phase          string   "Waiting" | "InProgress" | "Finished"   (no other value is observable in M2.4)
  visibility     string   "public"
  seatCount      uint8    2
  rosterVersion  uint32   +1 on every join or departure before the start; frozen after it
  rulesetVersion uint16   1
  seats          array<SeatState>   occupied seats only, ordered by seat
SeatState
  seat           uint8    0 or 1
  displayName    string   sanitised
  connected      boolean
  ready          boolean
```

The Schema never contains guest ids, tokens, cards, hands, scores or deadlines.

## 6. Messages

### 6.1 Client → server

| Type | Payload | Status |
|---|---|---|
| `set_ready` | `{seq: int ≥ 1, ready: boolean, rosterVersion: int ≥ 1}` | **live** |
| `play_card` | `{seq: int ≥ 1, cardId: 0..39}` | **live** (M2.4) — only the seat on turn may play |
| `announce` | `{seq: int ≥ 1, rank: 1..7 \| 10..12}` | **live** (M2.4) — either seat while the announce window is open; turn not required |
| `resync` | `{lastEventSeq: int ≥ 0}` | **live** (M2.4) — not sequenced. In `Waiting`: ignored, no reply. In `InProgress` and `Finished`: a full `match_snapshot` to the sender only. `lastEventSeq` is advisory and never used. At most one answered `resync` per **2 s** per seat; extra ones are ignored silently |

**Sequencing (`seq`):** per seat, starting at 1, increasing by 1 per new command (`set_ready`, `play_card`, `announce` share one counter). A retry of the same command reuses the same `seq` and receives the identical stored result. Keep at most one unacknowledged command. A seat may have at most **2000** accepted commands (`COMMAND_LIMIT`, §8).

**Rate limit (M2.4):** each seat may send about **5 commands per second** (burst 5). A command over the limit gets `command_result {seq, ok:false, code:"RATE_LIMITED"}`: it is **not cached** and **does not consume the seq**, so the client may retry the same `seq` a moment later. A human-paced client that sends one command at a time stays far below the limit.

### 6.2 Server → client

| Type | Payload | When | Status |
|---|---|---|---|
| `welcome` | `{protocolVersion, rulesetVersion, roomId, yourSeat, seatCount, visibility, phase, yourLastSeq}` | first message after joining | live |
| `presence` | `{seat, status: "connected" \| "left"}` | another player joined or left | live (`"reconnecting"` and `graceRemainingMs` are M2.5) |
| `command_result` | `{seq, ok, code?, expectedSeq?, sealed?, roster?}` | answer to every command, to the **sender only**; `sealed = {rank, kind: "ronda" \| "tringla"}` only on a successful `announce`; `roster = {rosterVersion, seats: [{seat, displayName, connected, ready}]}` only with `ROSTER_CHANGED` | live |
| `match_snapshot` | `{eventSeq, yourLastSeq, phase, yourSeat, dealer, currentPlayer, deckRound, dealNumber, scores, pileCounts, stockCount, table, yourHand, handCounts, announceWindowOpen, yourSealedAnnouncements, seats, legalCardIds, announceableRanks, capturePreviews, result?}` | at match start and in answer to `resync` (per player; only your own hand and your own sealed announcements); `result` (the `match_finished` payload) is present once the match has ended | live |
| `match_events` | `{fromSeq, toSeq, events: ProjectedEvent[]}` | at the start (events `1..N`) and after every applied play, to each seat, projected for that seat | live |
| `turn_options` | `{eventSeq, legalCardIds, announceableRanks, capturePreviews}` | after every applied play, to **both** seats (the seat not on turn gets empty `legalCardIds`; `announceableRanks` may be non-empty while the window is open); after a successful `announce`, to the **announcer only** (same `eventSeq`); **not** after the batch that contains `matchEnded`; **not** with the match-start batch (the snapshot carries the same fields) | live (M2.4) |
| `match_finished` | `{reason, winnerSeat, scores, finalEventSeq}` | match ended | live. `reason: "normal"` with the engine's winner and scores (final). `reason: "abandoned"`, `winnerSeat: -1` is **provisional** (any departure, malformed message or command limit during play, an engine fault, and the **temporary** inactivity abort; replaced in M2.5/M2.7) |
| `matchmaking_timeout` | `{}` | public waiting room expired (120 s under capacity) | live |
| `ready_timeout` | `{}` | you were removed because you were not Ready 60 s after the room filled | live |
| `server_notice` | — | — | future (M2.8) |

**Snapshot and events rule:** the snapshot is the source of truth for the state at its `eventSeq`. Events whose sequence number is ≤ the snapshot's `eventSeq` must not be re-applied to state; at match start they may drive the deal animation only. After a `resync` snapshot, continue from `eventSeq + 1` and from `yourLastSeq + 1` for commands; discard any pending command with a larger `seq`.

### 6.3 Message order (per recipient)

| Moment | Order |
|---|---|
| Match start | `match_snapshot`, `match_events` (no `turn_options`) |
| An applied `play_card` | `command_result` (sender only) → `match_events` (each seat) → `turn_options` (each seat) |
| A successful `announce` | `command_result` with `sealed` (announcer only) → `turn_options` (announcer only); the other player receives nothing |
| A play that ends the match | `command_result` → final `match_events` → `match_finished` (each seat); **no** `turn_options` |
| A rejected, replayed or rate-limited command | `command_result` only (a replay resends the stored result unchanged and re-sends no events) |

Sealed announcements stay private to the announcer until the public `announcementsResolved` event; the server never tells the opponent about them earlier.

**Projected event types:** `deckStarted`, `dealStarted` (your hand plus everyone's counts), `turnStarted`, `cardPlayed`, `announcementsResolved`, `scoreAwarded`, `deckTallied`, `matchEnded` (field lists in `src/protocol/dto.ts`).

**Card ids:** `cardId = suit × 10 + rankIndex`, suits `Oros 0, Copas 1, Espadas 2, Bastos 3`, ranks in index order `1, 2, 3, 4, 5, 6, 7, 10, 11, 12` (ids 0–39).

## 7. Lifecycle rules the client must handle (live)

*(Rows marked **provisional** or **temporary** change in the named milestone.)*

| Situation | Server behaviour | Client action |
|---|---|---|
| Waiting room under capacity for 120 s | `matchmaking_timeout {}`, then close `4000` | Show "No opponent found"; return to the lobby |
| Room full, a player not Ready after 60 s | That player: `ready_timeout {}`, then close `4000`. Others: `presence {left}`, reset to Not Ready, `rosterVersion` +1 | Removed player: return to the lobby. Remaining: show the new roster; press Ready again |
| A player leaves or drops **before** the start | Seat freed (no reconnection hold); others get `presence {left}`, reset to Not Ready, `rosterVersion` +1 | Remaining player keeps waiting |
| The match ends normally | Final `match_events`, then `match_finished {normal, winnerSeat, scores, finalEventSeq}` to both; phase `Finished`; the server **releases both players' reservations** (they can queue again) and keeps the room for **30 s** | Show the result. `resync` still answers (the snapshot carries `result`); `play_card`/`announce` get `MATCH_NOT_ACTIVE` |
| The 30 s linger ends | Every remaining client is closed with `4000`; room disposed | Return to the lobby |
| A player leaves or drops **during the linger** | The other player gets `presence {seat, "left"}`; no abort, no second `match_finished`; the result is unchanged; if both have left the room closes at once | Keep showing the result |
| A player leaves or drops, sends a malformed message or an unknown type, or reaches the command limit **during play** (**provisional, replaced in M2.5**) | The other player gets `match_finished {abandoned, -1, …}`; everyone closed with `4000`; room closed. (A command-limit offender also gets `COMMAND_LIMIT` first; both seats get `match_finished`.) | Show "Match ended"; record no win/loss |
| No gameplay command is applied for **10 minutes** (**temporary, pending M2.7**) | Both players get `match_finished {abandoned, -1, …}`, then close `4000`. Only a `play_card` or `announce` that the engine applied restarts the 10 minutes; rejected commands, `set_ready`, `resync`, replays and idle connections do not | Show "Match ended" |
| The engine fails unexpectedly while applying a command | The sender gets the cached `INTERNAL_ERROR`; then the same abort as above | Show "Match ended" |
| Command limit reached before the start | Offender: `command_result {COMMAND_LIMIT}`, then close `4000`; others as for a leave before the start | Client bug; return to the lobby |
| Match start fails internally | Every player is closed with `4000` without `match_finished` | Show "Match ended"; return to the lobby |
| Reconnect (`reconnect`) | **Not supported in M2.4**: always fails with `522`, `524`, or `7112` when no reconnection token is sent | Treat any disconnect as the end of that room; reconnection arrives in M2.5 |

## 8. Errors

**Rule:** branch on the **numeric code** read from the response body (HTTP matchmaking: `{code, error}`) or from the WebSocket error frame. Never branch on the HTTP status or the message text.

| Code | Name | When | Client action |
|---|---|---|---|
| 7101 | `AUTH_REQUIRED` | no join token | Get a join token, retry |
| 7102 | `AUTH_INVALID` | bad, wrong-type or old-server join token | Get a new join token, retry once |
| 7103 | `AUTH_EXPIRED` | join token expired | Get a new join token, retry |
| 7104 | `JOIN_TOKEN_CONSUMED` | join token already used | Get a new join token, retry |
| 7105 | `UPDATE_REQUIRED` | `protocolVersion` mismatch | Ask the player to update the app |
| 7106 | `ALREADY_IN_MATCH` | this guest already holds a seat | Wait until that room ends (M2.3 has no way back into an existing seat), then retry with a new join token |
| 7107 | `SERVER_DRAINING` | server shutting down | Retry later |
| 7108 | `RATE_LIMITED` | too many attempts | Back off |
| 7109 | `INVALID_OPTIONS` | bad options (e.g. `visibility`) | Client bug |
| 7110 | `INVITE_INVALID` | — | future (M2.6) |
| 7111 | `ROOM_NOT_JOINABLE` | room started or full (WebSocket only) | Get a new join token, retry matchmaking |
| 7112 | `INTERNAL_ERROR` | anything unexpected (also any unrecognised server error) | Retry once, then show an error |
| 7113 | `TEMPORARILY_UNAVAILABLE` | server at capacity | Back off, retry later |
| 520 | `MATCHMAKE_NO_HANDLER` | unknown room or method | Client bug |
| 521 | `MATCHMAKE_INVALID_CRITERIA` | (not reachable in M2.3) | — |
| 522 | `MATCHMAKE_INVALID_ROOM_ID` | room gone | Return to the lobby |
| 524 | `MATCHMAKE_EXPIRED` | reservation or reconnection expired | Return to the lobby |
| 525 | `AUTH_FAILED` | authentication refused | Get a new join token |
| 526 | `APPLICATION_ERROR` | room-level failure | Retry once |

`command_result.code` values:
- **Cached** (an accepted `seq` with a rule or state rejection; a retry returns the identical result): `NOT_YOUR_TURN`, `CARD_NOT_IN_HAND`, `ILLEGAL_CARD` (defined; unreachable under ruleset 1), `ANNOUNCE_NOT_ALLOWED`, `MATCH_NOT_ACTIVE` (`play_card`/`announce` outside `InProgress`), `MATCH_ALREADY_STARTED` (`set_ready` after the start), `ROSTER_CHANGED` (carries `roster`), `INTERNAL_ERROR`.
- **Uncached** (the `seq` is not consumed): `SEQ_GAP` (carries `expectedSeq`), `SEQ_CONFLICT`, `RATE_LIMITED`, `COMMAND_LIMIT`.
- Defined but never sent: `NOT_WAITING`.

Client actions: `NOT_YOUR_TURN`, `CARD_NOT_IN_HAND`, `ANNOUNCE_NOT_ALLOWED` — refresh from the latest `turn_options` (a client that follows them never sees these). `SEQ_GAP`, `SEQ_CONFLICT`, `COMMAND_LIMIT` — client bug: `resync`, then continue from `yourLastSeq + 1`. `RATE_LIMITED` — wait briefly and retry the same `seq`. After `ROSTER_CHANGED`, show the new roster and wait for the player to press Ready again — **never re-send Ready automatically**.

**HTTP status of Colyseus's own codes (520–526) is provisional** (decision R5-4: `standardHttpStatus` stays `false` until the C# SDK and the production proxy are verified). Reading the code from the body makes the client independent of that decision.

**Close codes:** `4000` = server-initiated removal (waiting-TTL expiry, Ready-timeout removal, match abort — departure, malformed message, command limit, engine fault, inactivity —, end of the `Finished` linger, failed match start); `4001` = server shutdown; `4002` = invalid message, unknown message type, or the close that follows a WebSocket join error frame. **Any close code — including unlisted ones — means the room has ended for this client; none of them means "reconnect" in M2.4.**

## 9. Unity-specific requirements

- **Credential storage:** keep the guest token behind an `ICredentialStore` abstraction. `PlayerPrefs` is acceptable only for development and closed tests; production storage (Android Keystore) is decision D12. Never write tokens to logs, analytics or crash reports.
- **Join token:** fetched immediately before each matchmaking call; memory only; single use; never reused after any outcome.
- **Refresh:** when the stored `expiresAt` is within 7 days (decided by the server; the client clock only decides when to ask).
- **Offline mode:** Me vs Computer must keep working with no network and must not depend on any online code path.
- **Error mapping:** a single table from numeric code to user-facing action (§8).
- **Lobby Ready UI:** always send the `rosterVersion` displayed; apply roster snapshots only if their `rosterVersion` is higher than the one displayed.

## 10. C# SDK compatibility — open questions

The Colyseus C# SDK version is **TBD** and will be verified at source in U-2 (decision Q-10). Questions to answer before any Unity integration:

1. Which C# SDK release speaks the server's Colyseus **0.18.x** protocol and decodes `@colyseus/schema` **5.0.51** state?
2. Does it read the matchmaking error **code from the response body** (as the JS SDK 0.18.10 does), or from the HTTP status? (Decides R5-4.)
3. How does it send the auth token (Bearer header on matchmaking; `_authToken` in the WebSocket URL)?
4. Which close codes trigger automatic reconnection? (Clients must not auto-reconnect on `4000`, `4001` or `4002`.)
5. IL2CPP/ARM64 stripping requirements (`link.xml`), main-thread message dispatch.
6. How are the M2.4 message payloads decoded in C#? In particular `capturePreviews` (a map from card id string to an array of card ids), optional keys that are absent (`sealed`, `result`, `code`), `-1` seat values, and the `events` array of differently shaped objects.

## 11. Known protocol gaps in M2.4 (by design)

- No reconnection holds, grace or forfeits (M2.5); any departure, malformed message or command limit during play aborts the match (provisional).
- No turn timer or automatic play (M2.7): the 10-minute inactivity abort is a **temporary** safety net only.
- No message-rate flood guard at the transport level (`maxMessagesPerSecond`, M2.8); the per-seat command limiter covers sequenced commands only.
- No private rooms (M2.6); `create` and `joinById` are not exposed.
- No `server_notice` (M2.8).
- Production endpoints are not configured (M2.9).
