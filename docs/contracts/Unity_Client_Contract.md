# Zellige — Unity Client Contract (online 1v1)

**contractVersion 1.0.0** · Milestone **M2.3** · Machine-readable twin: [`Unity_Client_Contract.json`](Unity_Client_Contract.json) (checked against the server code by `test/contract/unityClientContract.test.ts`).

**Sources (authoritative):** `docs/architecture/M2-A_Multiplayer_Architecture.md` (frozen r7), `docs/decisions/M2.2_Decision_Contract.md` (frozen r5), `docs/decisions/M2.3_Decision_Record.md` (r7), `docs/planning/M2.3_Implementation_Plan.md` (r4).

**Status markers used below:** **live** = implemented by the M2.3 server; **future (M2.x)** = defined by the frozen design but not yet sent or accepted; **provisional** = live now but scheduled to change in the named milestone. A client must not send or rely on anything that is not live.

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
7. **Match start**: each player receives `match_snapshot`, then `match_events` for events `1..N`.
8. **In M2.3 the match cannot progress further** (gameplay commands arrive in M2.4). Any departure after the start aborts the match (§6, provisional).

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
| Exposed methods | `joinOrCreate` (and `reconnect`, which always fails in M2.3 — §7) |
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
  phase          string   "Waiting" | "InProgress"   (no other value is observable in M2.3)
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
| `play_card` | `{seq, cardId: 0..39}` | future (M2.4) — do not send |
| `announce` | `{seq, rank}` | future (M2.4) — do not send |
| `resync` | `{lastEventSeq}` | future (M2.4) — **do not send in M2.3**: an unknown message type closes the connection with `4002` (after the start that aborts the match) |

**Sequencing (`seq`):** per seat, starting at 1, increasing by 1 per new command. A retry of the same command reuses the same `seq` and receives the identical stored result. Keep at most one unacknowledged command. A seat may have at most **2000** accepted commands (`COMMAND_LIMIT`, §8).

### 6.2 Server → client

| Type | Payload | When | Status |
|---|---|---|---|
| `welcome` | `{protocolVersion, rulesetVersion, roomId, yourSeat, seatCount, visibility, phase, yourLastSeq}` | first message after joining | live |
| `presence` | `{seat, status: "connected" \| "left"}` | another player joined or left | live (`"reconnecting"` and `graceRemainingMs` are M2.5) |
| `command_result` | `{seq, ok, code?, expectedSeq?, roster?}` | answer to every command; `roster = {rosterVersion, seats: [{seat, displayName, connected, ready}]}` only with `ROSTER_CHANGED` | live |
| `match_snapshot` | `{eventSeq, yourLastSeq, phase, yourSeat, dealer, currentPlayer, deckRound, dealNumber, scores, pileCounts, stockCount, table, yourHand, handCounts, announceWindowOpen, yourSealedAnnouncements, seats, legalCardIds, announceableRanks, capturePreviews}` | at match start (per player; only your own hand) | live |
| `match_events` | `{fromSeq, toSeq, events: ProjectedEvent[]}` | right after the start snapshot, events `1..N` | live |
| `match_finished` | `{reason, winnerSeat, scores, finalEventSeq}` | match ended | **live, provisional**: in M2.3 only `reason: "abandoned"`, `winnerSeat: -1` (replaced in M2.5) |
| `matchmaking_timeout` | `{}` | public waiting room expired (120 s under capacity) | live |
| `ready_timeout` | `{}` | you were removed because you were not Ready 60 s after the room filled | live |
| `turn_options` | — | — | future (M2.4); **not sent in M2.3** |
| `server_notice` | — | — | future (M2.8) |

**Snapshot and events rule:** the snapshot is the source of truth for the state at its `eventSeq`. Events whose sequence number is ≤ the snapshot's `eventSeq` must not be re-applied to state; at match start they may drive the deal animation only.

**Projected event types:** `deckStarted`, `dealStarted` (your hand plus everyone's counts), `turnStarted`, `cardPlayed`, `announcementsResolved`, `scoreAwarded`, `deckTallied`, `matchEnded` (field lists in `src/protocol/dto.ts`).

**Card ids:** `cardId = suit × 10 + rankIndex`, suits `Oros 0, Copas 1, Espadas 2, Bastos 3`, ranks in index order `1, 2, 3, 4, 5, 6, 7, 10, 11, 12` (ids 0–39).

## 7. Lifecycle rules the client must handle (live)

| Situation | Server behaviour | Client action |
|---|---|---|
| Waiting room under capacity for 120 s | `matchmaking_timeout {}`, then close `4000` | Show "No opponent found"; return to the lobby |
| Room full, a player not Ready after 60 s | That player: `ready_timeout {}`, then close `4000`. Others: `presence {left}`, reset to Not Ready, `rosterVersion` +1 | Removed player: return to the lobby. Remaining: show the new roster; press Ready again |
| A player leaves or drops **before** the start | Seat freed (no reconnection hold); others get `presence {left}`, reset to Not Ready, `rosterVersion` +1 | Remaining player keeps waiting |
| A player leaves or drops **after** the start (**provisional, M2.3 only**) | Remaining player gets `match_finished {abandoned, -1, …}`; everyone closed with `4000`; room closed | Show "Match ended"; record no win/loss |
| Command limit reached before the start | Offender: `command_result {COMMAND_LIMIT}`, then close `4000`; others as for a leave before the start | Client bug; return to the lobby |
| Command limit reached after the start | Offender: `command_result {COMMAND_LIMIT}`; everyone: `match_finished {abandoned, -1, …}`, then close `4000` | Client bug; show "Match ended" |
| Match start fails internally | Every player is closed with `4000` without `match_finished` | Show "Match ended"; return to the lobby |
| Reconnect (`reconnect`) | **Not supported in M2.3**: always fails with `522`, `524`, or `7112` when no reconnection token is sent | Treat any disconnect as the end of that room; reconnection arrives in M2.5 |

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

`command_result.code` values: cached `MATCH_ALREADY_STARTED`, `ROSTER_CHANGED` (carries `roster`), `INTERNAL_ERROR`; uncached `SEQ_GAP` (carries `expectedSeq`), `SEQ_CONFLICT`, `COMMAND_LIMIT`. After `ROSTER_CHANGED`, show the new roster and wait for the player to press Ready again — **never re-send Ready automatically**.

**HTTP status of Colyseus's own codes (520–526) is provisional** (decision R5-4: `standardHttpStatus` stays `false` until the C# SDK and the production proxy are verified). Reading the code from the body makes the client independent of that decision.

**Close codes:** `4000` = server-initiated removal (waiting-TTL expiry, Ready-timeout removal, match abort, command limit, failed match start); `4001` = server shutdown; `4002` = invalid message, unknown message type, or the close that follows a WebSocket join error frame. **Any close code — including unlisted ones — means the room has ended for this client; none of them means "reconnect" in M2.3.**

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

## 11. Known protocol gaps in M2.3 (by design)

- No gameplay commands, `turn_options` or `resync` (M2.4); a started match cannot progress.
- No reconnection holds, grace or forfeits (M2.5); any post-start departure aborts the match (provisional).
- No private rooms (M2.6); `create` and `joinById` are not exposed.
- No `server_notice` (M2.8).
- Production endpoints are not configured (M2.9).
