# M2-A — Zellige Online: Authoritative Multiplayer Architecture and Protocol Specification

**Status:** Revision 7 (2026-11-25). A design and specification document only. **Nothing described here is implemented.**

**Revision 6 security clarification:** single-use join tokens, consumed atomically on the server (§4.6). They are mandatory for any implementation of the join token (TR4), which itself remains an unapproved recommendation. No decision changed.

**Decision status at a glance** (full register in §15):
- **Approved:**
  - **D1**, the Ready system, including **D1-a**: any roster change resets all remaining players to Not Ready (§3.4);
  - **D15**, automatic matchmaking into the oldest eligible waiting room (§5.1);
  - **D15-a**: "oldest" means original room creation time, so a room keeps its priority across occupancy changes, with an explicit, deterministic order (§5.1);
  - **TR13**: a server-authoritative `rosterVersion`, which outdated Ready commands are rejected against (§3.4).
- **Unresolved:** D1-b, D1-c and D2–D14. That includes the turn timeout (D3), which remains a **proposal**.
- The architecture review corrections are incorporated as **implementation requirements**:
  - atomic guest reservation (§3.5);
  - command idempotency (§8.1);
  - server-judged reconnection grace (§6.5);
  - credential storage (§4.5);
  - credential logging (§4.4).

**Scope and baselines**
- Date: 2026-11-25. Scope: online 1v1 (first release), designed to accommodate 2v2.
- Inspection was read-only. Neither repository was modified, staged, committed or reset. Revision 2 re-read the installed Colyseus code (§0.2) and did not touch either repository.
- Inspected baselines:
  - `Zellige-server` at `b06995d`, with the M1 engine present as uncommitted, untracked files;
  - `Ronda_gamedev_project` at `9c3335e`, clean.

### Labels

| Label | Meaning |
|---|---|
| **[FACT]** | Verified in this session, either in the installed packages (`node_modules`, with versions) or in the repositories (file:line). |
| **[APPROVED]** | A decision the owner has approved. Only **D1** (with **D1-a**), **D15** (with **D15-a**) and **TR13** have this status. |
| **[REQUIRED]** | An implementation requirement. It follows from an approved decision, a verified fact, or a correction the owner asked for in the architecture review. The mechanism described is the recommended one; the requirement is the guarantee it must provide. |
| **[PROPOSED]** | A technical recommendation or a design choice. Not implemented and not approved. |
| **[OWNER]** | An unresolved decision the product owner must take. |
| **[ASSUMPTION]** | A deployment or environment assumption that was not verified. Listed in §12.0. |
| **[VERIFY]** | A plausible claim that has not been checked yet. Each says how to check it. |

---

## 0. What was inspected, and findings that shape the design

### 0.1 Server repository (`Zellige-server`)

| Finding | Label | Evidence |
|---|---|---|
| The server is still the `create-colyseus-app` template: one `my_room` (a toy turn counter), a 30 s reconnection hold, `/hi`, `/api/hello`, and the monitor and playground mounted when `NODE_ENV !== "production"`. **No `ronda_1v1` room exists yet.** The concept comes from the Unity repo's M3-A audit (`docs/phase3/08_multiplayer_architecture_audit.md`). | [FACT] | `src/app.config.ts`, `src/rooms/MyRoom.ts` |
| Installed versions: `colyseus` 0.18.12, `@colyseus/core` 0.18.30, `@colyseus/schema` 5.0.51, `@colyseus/ws-transport` 0.18.5, `@colyseus/auth` 0.18.4, `@colyseus/testing` 0.18.6, `@colyseus/sdk` 0.18.10. `package.json` uses caret ranges (`^0.18.2`), and **`package-lock.json` is untracked**, so builds are not reproducible yet. | [FACT] | `node_modules/*/package.json`, `git status` |
| **`npm start` runs `tsx watch`**, a development watcher. Production must run `node build/index.js`. | [FACT] | `package.json` scripts |
| `ecosystem.config.cjs` is pm2 for Colyseus Cloud, with `instances: os.cpus().length`. **Several processes without Redis would split matchmaking**, so this file must not be used on OCI. | [FACT] | `ecosystem.config.cjs`; `@colyseus/tools/build/index.mjs:117` (Redis only under `COLYSEUS_CLOUD`) |
| **The M1 engine** (`src/game/`) is pure TypeScript and imports no Colyseus or networking code. It takes an injectable `RandomSource` and returns frozen events. `DealStartedEvent.hands` holds **both** hands. `RondaGame.fromSetup` **cannot** restore every in-progress state: it has no pending announcements, no ranks already played this deal, no delayed-win state and no finished match. | [FACT] | `src/game/rondaGame.ts`, `src/game/gameSetup.ts`, M1 audit (M3) |
| The engine's `DotNetRandom(seed)` is predictable. Someone who sees one dealt hand could recover a 32-bit seed by brute force. | [FACT] (algorithm) | `src/game/random.ts` |
| `RulesConfig` accepts unknown keys and wrong types (M1 audit M1). Seat and card checks in `wouldBeDerba` and `previewCaptures` are weak (M1 audit L1/L2). | [FACT] | M1 audit |

### 0.2 Colyseus 0.18 behaviour relied on (checked in the installed code)

| Behaviour | Evidence |
|---|---|
| `static onAuth(token, options, ctx)` runs during matchmaking (`joinOrCreate`, `create`, `join`, `joinById`). **`reconnect()` does not call `onAuth`**: it is authenticated by the reconnection token alone. | `@colyseus/core/build/MatchMaker.mjs:92-161, 130-153, 535-549` |
| An instance-level `onAuth` is **ignored** when a static one exists. | `MatchMaker.mjs:209-212`; `Room.mjs:1168` |
| `allowReconnection(client, seconds)` reserves the seat. The reconnected client keeps its `sessionId`, `auth`, `userData` and `view`. A new `reconnectionToken` is generated on every (re)join. | `Room.mjs:1103, 1245-1290` |
| A full room **unlocks automatically when a client leaves, unless `lock()` was called explicitly.** | `Room.d.ts:172-173`; `Room.mjs:1599` |
| `maxMessagesPerSecond` defaults to **`Infinity`**. | `Room.mjs:81` |
| WebSocket transport defaults: `maxPayload` 4 KB, `perMessageDeflate` off, ping every 3 s with 2 retries before an unresponsive socket is terminated. | `@colyseus/ws-transport/build/WebSocketTransport.mjs:47-54` |
| Payload validation: `validate(standardSchema, handler)` and `onMessage(type, schema, cb)` (zod 4 implements Standard Schema). | `Room.d.ts:102, 823` |
| Per-client state visibility: `StateView` with `.view(tag)` fields. | `@colyseus/schema/build/encoder/StateView.d.ts`, `types/builder.d.ts:91` |
| Graceful shutdown: SIGTERM → `gracefullyShutdown` → each room's `onBeforeShutdown()`, whose default disconnects clients with 4001 `SERVER_SHUTDOWN`. | `Server.mjs:51-52, 174-180`; `MatchMaker.mjs:417-448`; `Room.mjs:446-449` |
| Close codes: 4000 consented, 4001 server shutdown, 4002 with error, 4003 failed to reconnect, 4010 may try to reconnect. | `@colyseus/shared-types/build/Protocol.d.ts:257-267` |
| **The JS SDK puts the auth token and the reconnection token in the WebSocket URL's query string** (`_authToken=…`, `reconnectionToken=…`). The HTTP matchmaking request uses `Authorization: Bearer`. | `@colyseus/sdk/build/Client.mjs:259-285`, `Room.mjs:705-725`, `HTTP.mjs:144-146` |
| `zod` 4.6.7 and `jsonwebtoken` 9.0.3 are installed **only as transitive dependencies**. M2 must declare them directly (needs approval). | `node_modules`, `package.json` |
| **Seat reservations have no room hook.** A matchmaking seat reservation lasts `seatReservationTimeout` (default 15 s, or `COLYSEUS_SEAT_RESERVATION_TIME`). If the client never opens the WebSocket, the reservation is silently deleted, and no room method is called. | `Room.mjs:45, 1396-1416` |
| **The client is added to `this.clients` before `onJoin` runs.** If `onJoin` throws, Colyseus calls `_onLeave(client, 4002)`. That calls **`onDrop`** (or `onLeave` if there is no `onDrop`), and after the drop path **`onLeave` as well**, for a client the room never seated. Room handlers must therefore treat a client with no seat as a no-op. | `Room.mjs:1185-1205, 1543-1576` |
| `onDrop` handles non-consented closes. `onLeave` handles consented leaves, and runs after a rejected or expired reconnection hold. | `Room.mjs:1544, 1565-1576` |
| **Stale-connection reconnect.** If a reconnect arrives while the server still considers the old socket open, Colyseus waits up to `seatReservationTimeout` for the old socket to drop, and then for `allowReconnection` to be called. Otherwise it fails with `MATCHMAKE_EXPIRED`. | `Room.mjs:1113-1127, 1291-1293` |
| **Manual `client.reconnect(token)`** first sends an HTTP `POST /matchmake/reconnect/<roomId>` with the token in the **JSON body**. It then opens the WebSocket with `reconnectionToken` in the **URL query**. The SDK's automatic retry reconnects over the WebSocket only, with the token in the query. | SDK `Client.mjs:127-135, 228-239`; SDK `Room.mjs:715-720` |
| **Reconnect failures are decided by the server:**<ul><li>room gone (disposed, or the process restarted) → `MATCHMAKE_INVALID_ROOM_ID`;</li><li>token unknown or hold expired → `MATCHMAKE_EXPIRED`;</li><li>a failed WebSocket reconnect closes with 4003 in production.</li></ul>The SDK applies no clock check of its own. | `MatchMaker.mjs:130-152`; `WebSocketTransport.mjs:187-199` |
| **Exceeding `maxMessagesPerSecond` forcibly closes the client with 4002.** It is not a soft rejection, and the close goes through `onDrop`, so the client may reconnect. | `Room.mjs:1494-1500` |
| `lock()` sets the in-memory locked flag synchronously, before its asynchronous driver update. | `Room.mjs:797-806` |
| The SDK appends option values to the WebSocket URL without URL-encoding them. | SDK `Client.mjs:259-285` |
| **How `joinOrCreate` picks a room.** `findOneRoomAvailable` queries the listing for `{locked:false, name, private:false, …filterBy}`, sorted by the handler's `sortBy` options, and takes the **first** result. Private rooms are therefore never candidates. | `MatchMaker.mjs:93, 173-185`; `LocalDriver/Query.mjs:79-84` |
| **Default order is insertion order.** The in-memory driver keeps rooms in an array, appended on create. With no `sortBy`, the first match is the earliest-created room still listed. Each listing carries `createdAt` (a `Date`). `sortBy({createdAt: 1})` would make "oldest first" explicit, but it follows the wall clock. Since revision 5 the design sorts by `creationSeq` instead (§5.1 MM2). The sort is a stable `Array.sort`, so ties fall back to insertion order. | `LocalDriver/LocalDriver.mjs:26-31, 68-76`; `LocalDriver/Query.mjs:7-35`; `matchmaker/driver.mjs:12`; `RegisteredHandler.mjs:80` |
| **Claiming the final seat is atomic within the process.** `_reserveSeat` checks `hasReachedMaxClients()` (seated clients **plus pending reservations**) and records the reservation **synchronously, before its first `await`**. Of two concurrent requests for the last seat, one gets it; the other gets `false`. | `Room.mjs:457-458, 1396-1407` |
| **A lost seat race is retried.** `reserveSeatFor` turns `false` into a `SeatReservationError`. `joinOrCreate` wraps search + reserve in `retry(…, 5, [SeatReservationError])`, so the loser searches again (the next eligible room, or a new one). That is the initial attempt plus up to 5 retries (6 attempts), with randomised exponential back-off; *revision 6 corrects the earlier "5 attempts"*. After that, the error reaches the client. | `MatchMaker.mjs:90-114, 473-485`; `utils/Utils.mjs:31-43` |
| **One auth context per matchmaking request, reused across retries.** The `/matchmake/:method/:roomName` route builds one context with `createAuthContext` (token = the `Authorization` Bearer value) and passes it to the method. **`joinOrCreate` and `join` call `callOnAuth` inside their retry callback**, so static `onAuth` runs again on every retry, with the same token and **the same context object**. `create` and `joinById` call it once. | `router/default_routes.mjs:7-21`; `Transport.mjs:36-46`; `matchmaker/controller.mjs:65-70`; `MatchMaker.mjs:90-93, 115-129, 154-162, 535-549` |
| **Static authentication is final.** When static `onAuth` returned auth data, the room skips instance auth when the WebSocket connects. The `_authToken` copy in the WebSocket URL is not evaluated by the server. | `Room.mjs:1166-1168` |
| **Matchmaking error codes must be numeric.** The controller replaces any non-numeric `ServerError` code with `MATCHMAKE_UNHANDLED` (523). The HTTP response body is `{code, error: message}`. Its HTTP status is the code when it lies between 400 and 599, otherwise 500. | `matchmaker/controller.mjs:43-45, 72-73`; `router/default_routes.mjs:40-41` |
| **Concurrent creates are coalesced.** When no room is found, `joinOrCreate` takes a per-filter concurrency lock: the first request creates the room and publishes its id, and concurrent requests reuse it rather than creating rooms of their own. | `MatchMaker.mjs:94-111, 649-680` |
| **`createdAt` is set once and never rewritten.** It is assigned when the listing is created, before `onCreate` runs. No code in `@colyseus/core` updates it afterwards. | `MatchMaker.mjs:291-295`; `matchmaker/driver.mjs:12` (the only assignment in `@colyseus/core`) |
| **Multi-key sort, and metadata keys.** `sortBy` compares its keys in order and moves to the next key only on a tie. A key that isn't a top-level listing field is read from `metadata`. **A room missing that metadata key isn't compared on it: the comparator treats it as a tie.** Filters (`filterBy`) also match on `metadata`, and a room **without** the field is excluded. `setMetadata(meta)` **replaces** the whole metadata object; when called in `onCreate`, it takes effect before the room is listed. | `LocalDriver/Query.mjs:15-50` (sort) and `applyFilter`; `Room.mjs:688-694`; `MatchMaker.mjs:299-315` |
| A room leaves the candidate set when it is full (auto-lock, pending reservations included) or explicitly locked. It returns to the set when a seat is vacated, unless it was locked explicitly. | `Room.mjs:1583-1602` (with `lock()` at 797-806) |

### 0.3 Unity repository (read-only)

| Finding | Label | Evidence |
|---|---|---|
| No networking package. `Packages/manifest.json` has no Colyseus SDK. There is no `Assets/link.xml`. | [FACT] | `ronda_game/Packages/manifest.json` |
| Assemblies: `Zellige.Core` (`noEngineReferences`), `Zellige.AI`, `Zellige.Game` (root namespace `Zellige`; references Core, AI, TMP, UI) and test assemblies. | [FACT] | `*.asmdef` |
| `GameController` builds `RondaGame` + `SimpleAi` directly and drives `GameScreen` from engine events. It calls `game.CanPlay`, `PreviewCaptures` and `GetAnnounceableRanks` directly. | [FACT] | `Scripts/Game/GameController.cs:125-260` |
| `GameScreen` hard-codes `HumanSeat = 0`, `OpponentSeat = 1` and `PlayerNames = {"You","Nadia"}`. **`PlayDeal` creates a card view for every card of both hands, keyed by the real `Card`, and `PlayCardPlayed` looks views up with `views[e.Card]`.** | [FACT] | `Scripts/UI/GameScreen.cs:21-23, 331-392` |
| `MatchMode.Online1v1 = 2` and `Online2v2 = 3` exist, but `IsPlayable` returns true only for `VsComputer`. | [FACT] | `Scripts/App/MatchMode.cs` |
| Local data is JSON under `Application.persistentDataPath/save`, with no secrets. | [FACT] | `Scripts/App/AppData.cs`, `LocalDataStore.cs` |
| Android build: IL2CPP, ARM64, min SDK 26, .NET Standard 2.1, `stripEngineCode: 1`, **no Android entry in `managedStrippingLevel`** (Unity's default applies), `ForceInternetPermission: 0`, package `com.pyramidStudio.Zellige`. | [FACT] | `ProjectSettings/ProjectSettings.asset:165-182, 267, 806-822, 909` |
| The planned client seam is `IMatchSession` / `LocalMatchSession` / `OnlineMatchSession`. | [FACT] | `docs/product/03_lobby_implementation_plan.md` §2.5; `docs/phase3/08_…audit.md` §5 |
| Previously recorded online positions: 60 s grace (D-S-09, D-O-08), invite codes through the share sheet (D-O-06), casual only (D-O-03), labelled autopilot with no bot-fill (D-O-02, unresolved), turn timer (D-O-09, unresolved). | [FACT] | `docs/product/01_product_decisions.md:94-185` |
| **No infrastructure facts are recorded** about the OCI VM: reverse proxy, Compose network, Cloudflare or Tunnel. The M3-A audit listed them as missing (§10.4). | [FACT] | grep of `docs/` |

### 0.4 Where this design differs from the earlier M3-A audit

| M3-A proposal | This design | Why |
|---|---|---|
| Private hand delivered through `StateView` in the Schema | **The Schema holds only public room and presence data. Game data, public and private, goes through per-seat messages** (snapshot + event stream). | One audited redaction function. "Anything in the Schema is public" can be checked mechanically. It also avoids ordering problems between patches and messages (§7.4). StateView remains an option for later. |
| Domain at `src/domain/ronda/`, decks supplied as vectors | The domain already lives in `src/game/` (M1). Production injects a **CSPRNG `RandomSource`**; tests inject `DotNetRandom` or fixed decks. | M1 exists and is verified; no engine move is needed. |
| Cloudflare Tunnel preferred | **Proxy-agnostic.** Join the existing Docker Compose reverse proxy network. A Tunnel is one supported option. | The owner says the production entry point is the existing Compose stack, and the proxy type is unknown. |
| Private codes deferred | Private rooms with codes are in M2 | A confirmed product decision. |
| *(Revision 1 of this report)* Auto-start when both seats fill | **Both players press Ready; the server starts the match** (§3.4) | **D1, approved by the owner** in revision 2. The roster-change reset (D1-a) was approved in revision 3. |
| *(Revisions 1–2)* Room choice left to Colyseus's default listing order | **The oldest eligible waiting room by original creation time, with an explicit, deterministic order: `sortBy({creationSeq: 1})`. `creationSeq` is the canonical key; `createdAt` is informational only** (§5.1) | **D15, approved by the owner** in revision 3; **D15-a** in revision 4; ordering key clarified in revision 5. |

---

## 1. System architecture

```mermaid
flowchart LR
  subgraph Phone["Android phone: Unity 2022.3, IL2CPP ARM64"]
    Lobby["Lobby: Me vs Computer, Quick match 1v1, Private room"]
    Local["LocalMatchSession: RondaGame + SimpleAi (unchanged)"]
    Online["OnlineMatchSession (Zellige.Online)"]
    Cred["ICredentialStore: guest token, reconnection token"]
    SDK["Colyseus C# SDK (pinned)"]
    Screen["GameController / GameScreen: seat-relative view events"]
    Lobby --> Local --> Screen
    Lobby --> Online --> Screen
    Online --> SDK
    Online --> Cred
  end

  SDK -- "HTTPS: /api/v1/* and matchmaking" --> Edge
  SDK -- "WSS: room socket" --> Edge
  Edge["TLS edge: existing reverse proxy, or Cloudflare then proxy, for ronda.tahableu.me"]

  subgraph VM["OCI Ubuntu VM, ARM64, Docker Compose"]
    Proxy["Existing reverse proxy container (TLS, WebSocket upgrade)"]
    subgraph Svc["zellige-server container: Node 24, one process"]
      Http["HTTP routes: guest identity, invite resolve, healthz/readyz"]
      Auth["identity/: HS256 guest tokens, static onAuth"]
      MM["Colyseus matchmaker (in-memory driver and presence)"]
      Reg["In-process registries: GuestRegistry (atomic guest reservations), invite code to room"]
      Room["RondaRoom 'ronda_1v1' x N: seats, ready check, command log, timers, projection"]
      Proj["projection/: per-seat snapshot and events (sole redaction point)"]
      Eng["src/game: RondaGame (M1, pure TS)"]
      Rng["CryptoRandomSource (node:crypto)"]
    end
    Proxy -- "http://zellige-server:2567 on the internal Compose network" --> Svc
  end
  Edge --> Proxy
  Room --> Proj --> Eng
  Room --> Eng
  Eng --> Rng
  Room --> Reg
  Http --> Auth
  MM --> Auth
```

**[PROPOSED] Why one process with no database and no Redis.**
- A turn-based 1v1 game is tiny: about 200 commands per match and at most 40 card ids per room.
- The confirmed product decision is "no database or Redis initially".
- Colyseus needs Redis only when there are several processes. A single process keeps matchmaking, the invite registry and the duplicate-seat guard in memory and consistent.

**Alternatives considered:**
- pm2 or several replicas: rejected; it would need Redis presence and driver.
- Colyseus Cloud: rejected; the owner self-hosts.

---

## 2. Component responsibilities

| Component | Responsibility | Must never |
|---|---|---|
| `src/game/` (M1, exists) | Rules, legality, scoring, events | Know about seats → identities, networking or timers |
| `src/game/random` + **new** `CryptoRandomSource` [PROPOSED] | Unpredictable dealer choice and shuffles, using `crypto.randomInt` | Be seeded from time or from client input |
| `src/protocol/` [PROPOSED] | Message names, zod schemas, error codes, `PROTOCOL_VERSION`, DTO types | Contain logic |
| `src/projection/` [PROPOSED] | `projectEvent(seat, event)` and `buildSnapshot(seat, game, roomState)`: **the only place** where engine data becomes client data | Pass an engine object through unchanged |
| `src/identity/` [PROPOSED] | Issue, refresh and verify guest tokens; static `onAuth`; display-name sanitising; the only holder of the signing secret | Log tokens |
| `src/rooms/RondaRoom.ts` [PROPOSED] | Seat allocation, ready check and start (§3.4), room phase machine, command handling (sequence gate → validate → authorise → engine → project → send → cache the result; §8.1), presence, reconnection, forfeits, timers | Send raw engine events; trust any client value except intents; `await` inside a check-then-act section (§3.5, §8.1) |
| `src/matchmaking/` [PROPOSED] | Invite-code generation and registry; **`GuestRegistry`**, the process-wide atomic guest reservation (§3.5) | Expose room ids without a valid code; release an entry it does not own |
| `src/ops/` [PROPOSED] | `/healthz`, `/readyz`, structured logger with a redaction list, error-report scrubbing, config validation at boot, drain-on-shutdown | Print request URLs, query strings, headers or join options (§4.4) |
| Unity `Zellige.Session` [PROPOSED, new asmdef, no networking] | The `IMatchSession` contract and seat-relative view events | Reference the SDK |
| Unity `Zellige.Online` [PROPOSED, new asmdef] | SDK integration, DTO mapping, reconnection, credential storage | Be referenced by `Zellige.Core` or `Zellige.AI` |

---

## 3. Room lifecycle state machine

### 3.1 States

```mermaid
stateDiagram-v2
  [*] --> Waiting: onCreate(visibility, mode=1v1)
  Waiting --> Waiting: join or leave (roster change resets every seat to Not Ready), set_ready
  Waiting --> Closed: last player leaves, private host leaves, or wait TTL expires
  Waiting --> Starting: every seat filled, connected and Ready (checked by the server)
  Starting --> InProgress: lock(), engine startMatch(), snapshots sent
  InProgress --> InProgress: play_card / announce / reconnect
  InProgress --> Suspended: a seat drops (onDrop, allowReconnection 60 s)
  Suspended --> InProgress: every dropped seat back (onReconnect)
  Suspended --> Finished: grace expires for one seat (forfeit_disconnect)
  Suspended --> Aborted: grace expires for all seats (abandoned)
  InProgress --> Finished: engine matchEnded (normal)
  InProgress --> Finished: consented leave (forfeit_left)
  InProgress --> Aborted: server shutdown deadline (server_shutdown)
  Suspended --> Aborted: server shutdown deadline
  Finished --> Closed: result linger 30 s, or every client left
  Aborted --> Closed
  Closed --> [*]: disconnect and dispose
```

- `Waiting` covers the whole pre-match lobby: seats partly or fully filled, each seat Ready or Not Ready.
- Only a public room in `Waiting` with a free seat is a candidate for automatic matchmaking (D15, §5.1).
- From `Starting` on, the room is explicitly locked and is never joinable again.
- `Starting` is a transient step that runs inside a single synchronous handler (§3.4). No message is processed while the room is in it.
- `Suspended` is a sub-state of an active match: the connected player can still play their own turns (§6.2).

### 3.2 Transition rules

| Step | Rule | Status | Why |
|---|---|---|---|
| Creation | `ronda_1v1` is the only room name. `maxClients = seatCount = 2`. `onCreate` reads **only** `visibility ∈ {public, private}` (validated); other options are ignored. Private rooms call `setPrivate(true)` and get an invite code (§5.2). | [PROPOSED] | Keeps the M3-A `ronda_1v1` concept. Private rooms are excluded from `joinOrCreate` and from listings, but stay reachable with `joinById`. |
| Room selection (automatic matchmaking) | `joinOrCreate` joins the **oldest eligible waiting room** with a free seat; if there is none, it creates a new waiting room and joins the player there. It never joins a started room. Vacated seats in waiting rooms become available again. The final seat is claimed atomically (§5.1). | **[APPROVED] D15** | — |
| Seat allocation | The **server** assigns the lowest free seat index, inside the same synchronous block as the guest reservation (§3.5). Each seat holds `{guestId, sessionId, reservationId, displayName, connected, ready: false, lastSeq: 0, results}`. The client never names a seat. | [REQUIRED] (seat from the server); [PROPOSED] (lowest free index) | Seat 0 gives no advantage because the first dealer is random. |
| Duplicate guard | **Atomic guest reservation** before a seat is accepted (§3.5). One guestId holds at most one seat in the whole process. That rules out a self-match with two sockets, and being in two matches at once. | [REQUIRED] | Owner's architecture review, point 1. |
| Ready | Joining sets the seat **Not Ready**. Each seated player toggles Ready / Not Ready with `set_ready` while the room is `Waiting`. **Any roster change (join or leave) resets every remaining seat to Not Ready** (§3.4). | **[APPROVED] D1, D1-a** | — |
| Start | The server starts the match **only** when every seat is filled, connected and Ready (§3.4). It then builds `new RondaGame(RULESET_V1, new CryptoRandomSource())`, calls `startMatch()` (random dealer), and sends `welcome` + `match_snapshot` + the first `match_events` to each seat. | **[APPROVED] D1** (condition); [PROPOSED] (mechanics) | — |
| Leave before start | The seat is freed and its guest reservation released. The remaining player returns to the waiting state with **Ready reset to Not Ready**. A public room is open to a new opponent again. A private host leaving closes the room (§5.2). | **[APPROVED] D1, D1-a, D15** (vacated seat available again); [PROPOSED] (host rule) | — |
| Lock | `lock()` is called **explicitly at match start** (`Starting`) and never undone. **Before** the start, the room is not locked explicitly, so Colyseus auto-locks it when full and auto-unlocks it when someone leaves. That is exactly the wanted behaviour for a waiting room. | [REQUIRED] (D15: "never join a room after its match has started") | Colyseus unlocks a full room when a client drops unless it was locked explicitly (§0.2). Without the explicit lock, matchmaking could send a stranger into a suspended match. |
| Completion | Engine `matchEnded` → `match_finished{reason:"normal"}`. Forfeit and abort reasons are **room-level outcomes**: the engine is never told a player left. On entering `Finished` or `Aborted`, every seat's guest reservation is released (§3.5), so players can queue again while the result is shown. | [PROPOSED] | The engine stays pure and identical to C#. |
| Cleanup | `Closed`: send any final message, `disconnect()`, and in `onDispose` (**which runs on every path**) remove the invite code and release any remaining guest reservations owned by this room. | [REQUIRED] | No stale codes or "already in match" ghosts. |

### 3.3 Timers

All timers run on the server, on `this.clock`, except the Colyseus reconnection hold. No timer depends on a client clock (§6.5).

| Timer | Value | Status |
|---|---|---|
| Public waiting TTL | 120 s while the room has fewer than `seatCount` players. It restarts when the room drops back below full. On expiry: `matchmaking_timeout`, then close. | [OWNER] D4 |
| Private waiting TTL | 10 min from creation | [OWNER] D4 |
| **Ready timeout** (room full, not everyone Ready) | **Undecided.** Without one, a player who never presses Ready can hold a full public room until the waiting TTL. Recommendation: 60 s after the room fills; on expiry, Not Ready seats are removed with `READY_TIMEOUT`, and the other seats stay in `Waiting`. Under D1-a, that removal is a roster change, so they are reset to Not Ready. | [OWNER] D11 |
| Reconnection grace | **60 s**, set by `RECONNECT_GRACE_SECONDS` (tests use 1–2 s). Judged by the server only (§6.5). | Confirmed product decision |
| Result linger | 30 s | [PROPOSED] |
| Turn timeout / AFK | **A proposal, not approved:** 30 s per turn, two consecutive automatic legal moves, forfeit on the third consecutive timeout (§6.6). | [OWNER] D3 |
| Seat reservation | Colyseus default 15 s | [FACT] `Room.mjs:45` |

### 3.4 Ready check and match startup — **[APPROVED] D1 and D1-a**

**The approved decision D1** (revision 2), as given by the owner:
- Both players must explicitly press Ready before the server starts a 1v1 match.
- Joining a room sets the player to Not Ready.
- Each player can independently toggle Ready/Not Ready before the match starts.
- The server starts the match only when both players are connected and Ready.
- If a player leaves before startup, the remaining player returns to the waiting state.
- Ready state and match startup are server-authoritative.
- The design must accommodate four players in future 2v2 matches.

**Confirmed and extended in revision 3**, as given by the owner (the Ready system):
- Joining a room does not automatically mark a player Ready.
- Every required player must be connected and explicitly Ready before the match starts.
- Ready status can be cancelled before the match starts.
- **Any roster change (join or leave) resets all remaining players' Ready statuses to Not Ready.** This approves **D1-a**.
- The server authoritatively controls readiness and match startup.

**Implementation requirements derived from D1 [REQUIRED]**

| # | Requirement |
|---|---|
| R-D1.1 | `seat.ready` exists only on the server. It is mirrored to clients through the public Schema (`seats[].ready`), which is read-only for them. A client can change **only its own** flag, and only through `set_ready{seq, ready, rosterVersion}` (§8.4; `rosterVersion` per R-D1.10, **[APPROVED] TR13**). |
| R-D1.2 | A seat is created with `ready = false` in `onJoin`, and creating it resets every other seat (R-D1.8). A reconnecting client does not create a seat, so neither rule applies to it. Whether a drop before the start keeps the seat briefly is the unresolved **D1-c** (proposal: no hold, R-D1.6). |
| R-D1.3 | `set_ready` is accepted only from a seated, connected client while `phase = Waiting`. After the start it is rejected with `MATCH_ALREADY_STARTED`. Like every command, the result is cached under its `seq` (§8.1). Setting the flag to its current value is accepted and changes nothing. |
| R-D1.4 | The start condition is a **pure predicate over server state**, independent of the seat count: `canStart = seats.length === seatCount && seats.every(s => s.connected && s.ready) && !draining`. |
| R-D1.5 | **No race between the last Ready and a join, a leave or an un-ready.** The `set_ready` handler and the start are **synchronous, with no `await`**, up to the phase change: set the flag → evaluate `canStart` → if true, set `phase = Starting`, call `lock()` (its flag is set synchronously [FACT]), unregister the invite code, mark the guest reservations `inMatch`, build the engine and send the snapshots. Node runs room handlers one at a time on one thread. So a `set_ready(false)` or a leave from the other player runs either entirely **before** (and the start doesn't happen) or entirely **after** (and gets `MATCH_ALREADY_STARTED`, or becomes a forfeit). |
| R-D1.6 | **Leave before the start.** It is consented, or a drop: whether a drop briefly keeps the seat is the unresolved D1-c, and the current proposal is no hold.<ul><li>The seat is removed and its guest reservation released.</li><li>The remaining seats are reset to Not Ready (R-D1.8).</li><li>Public room: Colyseus auto-unlocks it, so matchmaking can fill the vacated seat again (D15).</li><li>Private room: the invite code stays valid while the room is `Waiting` with a free seat (§5.2).</li><li>The remaining players are told by a `presence{status:"left"}` message and by the Schema.</li></ul> |
| R-D1.7 | **2v2:** `seatCount = 4` and the same predicate. Teams are `seat % 2`, so partners sit opposite. A leave puts the remaining three back into waiting, all reset to Not Ready, under the same rules. |
| R-D1.8 | **Roster-change reset [APPROVED D1-a].** Whenever a seat is **added** (successful `onJoin`) or **removed** (any leave before the start, including a removal by a ready timeout if D11 adopts one), the server sets `ready = false` on **every** seat, in the same synchronous block that changes the roster. It then sends the Schema update and `presence`.<ul><li>A reconnect is **not** a roster change: the seat is unchanged (§6). It can only happen after the start anyway.</li><li>A rejected join (`ALREADY_IN_MATCH`, or an `onJoin` rollback) never created a seat, so it changes nothing.</li><li>A pending Colyseus seat reservation is not yet a seat, so it doesn't trigger the reset. The reset happens when its `onJoin` succeeds.</li></ul> |
| R-D1.9 | **Consequence for R-D1.5:** every join resets the earlier Ready flags, and the newcomer starts Not Ready. So the start needs a Ready from every seat **processed after the last roster change**. |
| R-D1.10 | **Outdated Ready commands — [APPROVED] TR13** (revision 4). A `set_ready` can be *sent* before a roster change but *processed* after it. Without protection, it would mark Ready a player who hasn't seen the new roster.<br>**The approved decision**, as given by the owner:<ul><li>Maintain a server-authoritative `rosterVersion` for each waiting room.</li><li>Increment `rosterVersion` whenever the room roster changes, including successful joins and departures.</li><li>Every `set_ready` command must include the `rosterVersion` known by the client.</li><li>The server must reject a Ready command if its supplied version differs from the current server version.</li><li>Return an appropriate structured error indicating that the roster changed.</li><li>Send or expose the updated roster and version, so the client can refresh its view and submit a new Ready command.</li><li>Never allow an outdated Ready command to mark a player Ready for a roster they have not confirmed.</li></ul>See R-D1.11 for how it is implemented. |
| R-D1.11 | **TR13 mechanics [REQUIRED].**<ul><li>**State.** `room.rosterVersion` is an integer: 0 at `onCreate`, incremented by 1 inside the same synchronous block as every roster change (each successful `onJoin`; each departure before the start, consented or a drop). That is the same block as the D1-a reset (R-D1.8).</li><li>**What doesn't change it.** Ready toggles don't change the roster, so they don't change the version. A rejected join or rollback never created a seat (R-D1.8), and a pending seat reservation is not a seat. After the start, the version is frozen (leaves become forfeits).</li><li>**Check order** in the `set_ready` handler, all synchronous:<ol><li>the sequence gate (§8.1);</li><li>phase (`MATCH_ALREADY_STARTED` / `NOT_WAITING`);</li><li>**`rosterVersion !== room.rosterVersion` → reject `ROSTER_CHANGED`**: any difference, older or (a client bug) newer;</li><li>only then set the flag and evaluate `canStart`.</li></ol>The comparison and the flag change happen in one synchronous block, so no roster change can slip between them.</li><li>**A rejection changes nothing.** No seat's `ready` flag changes, `canStart` is not evaluated, and the version doesn't change. The rejection is an accepted-seq rule rejection, so it is **cached under its seq** (§8.1). A retry gets the identical `ROSTER_CHANGED`, and a new attempt needs a new seq.</li><li>**Structured error:** `command_result{seq, ok:false, code:"ROSTER_CHANGED", roster:{rosterVersion, seats:[{seat, displayName, connected, ready}]}}`. It carries the current roster and version together, in one message.</li><li>**Exposure.** The same roster and version are always public in the Schema (`rosterVersion`, `seats[]`). They are mutated in the same synchronous block, so they reach clients in the same patch [VERIFY in an M2.3 integration test].</li><li>**Client rules [REQUIRED].**<ul><li>The version sent is **the one belonging to the roster the lobby is displaying**, never a version taken from anywhere else.</li><li>A roster snapshot (from the Schema or from a `ROSTER_CHANGED` result) is applied only if its version is **higher** than the one displayed. A replayed cached result never rolls the view back.</li><li>After `ROSTER_CHANGED`, the lobby shows the new roster and waits for the player to press Ready again. **It never re-sends Ready automatically**, since that would mark the player Ready for a roster they have not confirmed.</li></ul></li><li>**Cancel (`ready:false`).** Per the approved text, it also carries `rosterVersion`, and a mismatch is also rejected with `ROSTER_CHANGED`. This replaces revision 3's proposal that a cancel was always accepted (see Appendix C). It is safe: after any roster change, D1-a has already reset that seat to Not Ready.</li></ul> |

**Open points D1 does not settle** (they are part of D1's scope but are **not** approved; see §15.2):
- **D1-b:** should there be a start countdown, during which Not Ready can still cancel? Recommendation: **no countdown**. Start immediately, which keeps the race analysis in R-D1.5 trivial.
- **D1-c:** should a dropped player keep the seat briefly before the start? Recommendation: **no pre-start hold**; a drop is a leave.
- **The ready timeout** for a full room is D11 (§3.3).

```mermaid
sequenceDiagram
  participant A as Player A (seat 0)
  participant B as Player B (seat 1)
  participant R as RondaRoom (Waiting)
  A->>R: joins, seat 0 created Not Ready (rosterVersion 1)
  A->>R: set_ready {seq:1, ready:true, rosterVersion:1}
  R-->>A: command_result {seq:1, ok:true}
  B->>R: joins, seat 1 created Not Ready (room full, auto-locked by Colyseus)
  R->>R: roster change: rosterVersion 2, every seat reset to Not Ready (D1-a)
  R-->>A: Schema seats[] (A Not Ready again) + presence {seat:1, status:"connected"}
  A->>R: set_ready {seq:2, ready:true, rosterVersion:2}
  R-->>A: command_result {seq:2, ok:true}
  Note over R: canStart false, since B is Not Ready
  B->>R: set_ready {seq:1, ready:true, rosterVersion:2}
  R->>R: same handler: canStart true, phase Starting, lock(), startMatch()
  R-->>B: command_result {seq:1, ok:true}
  R-->>A: match_snapshot (A's view) + match_events
  R-->>B: match_snapshot (B's view) + match_events
  Note over A,R: If A had sent set_ready false or left first, canStart is false and nothing starts. A leave also resets B to Not Ready
```

### 3.5 Duplicate-guest protection: atomic guest reservation — **[REQUIRED]**

**Guarantee:** at any instant, one `guestId` holds **at most one seat in the whole process**, whether that seat is joining, seated, disconnected in a hold, or in a match. Every path that ends a seat releases its reservation exactly once, and a release can never remove a reservation it doesn't own.

**Registry** (`GuestRegistry`, process-wide, in memory) [PROPOSED shape]:

```ts
// illustrative, not code to commit
type Entry = { reservationId: string; roomId: string; sessionId: string; state: "seated" | "inMatch" };
tryReserve(guestId, roomId, sessionId): Entry | null      // synchronous check-and-set
markInMatch(guestId, reservationId): void                 // only if the entry is still this reservation
release(guestId, reservationId): boolean                  // compare-and-delete; idempotent
releaseRoom(roomId): void                                 // onDispose sweep; deletes only entries with this roomId
```

**Where the reservation happens, and why there**
- **Binding reservation: the first synchronous block of `onJoin`.** That block does the room checks (phase `Waiting`, a seat free, invite code for private rooms), then `tryReserve`, then the seat assignment, with no `await` between them. Two `onJoin` calls for the same guest cannot interleave inside it, so exactly one wins.
- **Static `onAuth` does only a non-binding pre-check.** If an entry exists, it fails fast with `ALREADY_IN_MATCH`, before Colyseus reserves a seat. This check is racy by design: two concurrent `onAuth` calls can both pass, and `onJoin` then settles it.
- **Why not reserve in `onAuth`?** Colyseus has no hook when an unused seat reservation expires [FACT, §0.2], and for `joinOrCreate` the room isn't chosen yet. An `onAuth` reservation would therefore need its own TTL. A player who abandons matchmaking would then be blocked for 15 s or more, and the TTL would race with a late WebSocket connect.
  - *Alternative considered:* a two-phase reservation (pending in `onAuth` with a TTL, confirmed in `onJoin`). It fails earlier, but has more states and a TTL race. Not chosen.

**Lifecycle (every path)**

| Event | Registry action | Notes |
|---|---|---|
| `onAuth` | Read only. If an entry exists, reject with `ALREADY_IN_MATCH`. | No room id or seat is revealed. |
| `onJoin`, guest already holds an entry | `tryReserve` fails. Throw `ALREADY_IN_MATCH`. | Colyseus then calls `onDrop` and `onLeave` for this seatless client [FACT]. **Both must be no-ops when `sessionId` has no seat.** |
| `onJoin` fails **after** `tryReserve` (any exception) | `catch` → `release(guestId, reservationId)` and remove the seat, then rethrow. | Rollback. Colyseus's `onDrop`/`onLeave` then find no seat. |
| `onJoin` succeeds | The entry stays `seated`; `seat.reservationId` remembers it. | In the same block: every seat is reset to Not Ready (D1-a), and `rosterVersion` is incremented. |
| Leave or drop **before the start** | Remove the seat, then `release(guestId, seat.reservationId)`. | In the same block: the remaining seats are reset to Not Ready (D1-a). Whether a drop gets a pre-start hold is D1-c, unresolved (proposal: no hold). |
| Match start | `markInMatch` for every seat. | Diagnostic only; same exclusivity. |
| Drop **during the match** | No change. The seat is kept in the Colyseus hold. | A new join by this guest gets `ALREADY_IN_MATCH` until the hold ends. Reclaiming the seat by guest token is deferred (§6.4). |
| Reconnect | No change. Assert `client.auth.sub === seat.guestId`; Colyseus preserves `auth` across a reconnect [FACT]. | A mismatch is impossible by construction. If it happens, the reconnect is rejected and logged. |
| Hold expires, or consented leave in a match | Forfeit (§6.2). The match enters `Finished`, and **all** seats' reservations are released. | Players can queue again during the result linger. |
| `Finished` / `Aborted` (any reason) | Release every seat's reservation. | — |
| `onDispose` | `releaseRoom(roomId)`. | Catches every path the earlier rows missed. Compare-and-delete makes it safe to run twice. |
| Process restart | The registry and all rooms are lost together. | Consistent: nothing survives a restart in v1 (§7.2). |

**Races, and why each one is safe**

| Race | Outcome |
|---|---|
| Two sockets with the same guest join concurrently (same room or different rooms) | The first `onJoin` to run its synchronous block wins. The other gets `ALREADY_IN_MATCH`, and its Colyseus reservation is removed. An empty room that was created for it disposes itself. |
| A join arrives while the same guest's earlier seat is leaving | The order of the two handlers decides it. If the leave runs first, the join succeeds. If not, the join gets `ALREADY_IN_MATCH`, and the client may retry. Both outcomes are correct. |
| A late release from a disposed room, after the guest reserved somewhere else | `release` compares the `reservationId`, so the newer entry is untouched. |
| A duplicate briefly occupies the room's second seat (between its Colyseus reservation and `onJoin`) | A real opponent may be matched into another room during that window, which lasts at most `seatReservationTimeout`. Accepted, and documented. |
| `onJoin` awaits something (for example a future async check) | Allowed only **after** the reservation and seat assignment, inside the rollback `try`. The check-and-set itself is never split by an `await`. |

**Tests [REQUIRED]**
- Two clients with one token race into `joinOrCreate`, and also `joinOrCreate` + `create`: exactly one seat exists.
- `onJoin` throwing after the reservation leaves no entry behind.
- Leave then rejoin.
- Rejoin while in a hold → `ALREADY_IN_MATCH`; then, after the hold expires, the rejoin succeeds.
- A dispose sweep with a newer entry present doesn't remove it.
- An invariant check after every integration test: every registry entry points at a live room seat, and every live seat has its entry.

---

## 4. Guest authentication

### 4.1 Token design [PROPOSED]

| Aspect | Design | Why / alternatives |
|---|---|---|
| Identity | `guestId` = a UUIDv4 from `crypto.randomUUID()` (122 random bits), created **by the server** on `POST /api/v1/guest`. | Device-generated ids are spoofable (M3-A §9). |
| Format | JWT **HS256**, signed with `GUEST_TOKEN_SECRET` (≥ 32 random bytes). Claims: `sub` = guestId, `iat`, `exp`, `jti`, `iss` = `zellige`, `aud` = `zellige-online`, `kid`. Verification **pins `algorithms: ["HS256"]`**, `iss`, `aud` and the clock tolerance. | Standard and supported by `jsonwebtoken` (already in the tree; it must become a direct dependency). The alternative, a custom HMAC string, would avoid the dependency but is easy to get subtly wrong. |
| Lifetime | 30 days; `POST /api/v1/guest/refresh` with a valid token returns a fresh 30-day token for the **same** guestId. | Guests hold no assets in casual play, so a long-lived bearer token is acceptable. Short access tokens plus refresh tokens were considered but give no gain without a database to revoke refresh tokens. |
| **Join token** (what the SDK holds) [PROPOSED, technical recommendation] | The SDK copies its auth token into the WebSocket URL query (`_authToken`) [FACT, §0.2]. So the 30-day guest token should **never** be the SDK's token. Instead, `POST /api/v1/session` (with the guest token as a Bearer header) returns a **join token**. It is a JWT HS256 with the same `sub`, `aud = zellige-join`, and a 10-minute lifetime. Unity gives the SDK only the join token, and static `onAuth` accepts only `aud = zellige-join`. **If implemented, it is single use, consumed atomically in `onAuth`, and signed with a per-process key (§4.6, IR13).** **`jti` generation:**<ul><li>Every newly issued join token gets a fresh, cryptographically random UUID as its `jti`, generated with Node.js `crypto.randomUUID()`.</li><li>A `jti` is never reused: not across guests, and not across issuance attempts.</li><li>A retry that issues a new token always generates a new `jti`.</li></ul> | Anything that logs a URL then leaks a credential that is valid for minutes and only for matchmaking, not a 30-day identity. Reconnects don't call `onAuth` [FACT], so a join token expiring mid-match is harmless. **Alternative:** use one token and rely on log hygiene alone (§4.4); simpler, but a single logged URL exposes the identity for 30 days. |
| Revocation (no DB) | (1) **Rotate the key**: `kid` selects the secret; dropping an old `kid` invalidates every token signed with it. (2) `TOKENS_NOT_BEFORE` (epoch seconds) rejects every token issued earlier. (3) An in-memory deny list of `guestId`s/`jti`s for urgent bans, **lost on restart** (stated as a limitation). | Durable per-guest revocation needs storage, which is out of scope for v1. |
| Issuance abuse | In-memory token bucket per client IP (for example 5 per hour) and a global cap. Trust `X-Forwarded-For` **only** from the proxy (`app.set("trust proxy", …)`). | Unlimited guests can't be prevented (Sybil); rate limits reduce churn. |
| Display name | Sent in **join options**. The server sanitises it: NFC, length 2–16, letters/digits/space/`_-.`, **no `<` or `>`** (stops TextMeshPro rich-text injection), and a small block list. An invalid name is replaced by "Player". It is never part of identity. | The local profile is untrusted cosmetic data (M3-A, D-O-04). |

### 4.2 Flow

```mermaid
sequenceDiagram
  participant U as Unity (Zellige.Online)
  participant S as CredentialStore
  participant H as Server HTTP /api/v1
  participant M as Matchmaker + static onAuth
  U->>S: load guest token
  alt none, expired, or within 7 days of expiry
    U->>H: POST /guest {clientVersion} (or /guest/refresh with Bearer)
    H->>H: rate limit, new guestId, sign JWT
    H-->>U: {guestId, token, expiresAt}
    U->>S: save token
  end
  U->>H: POST /session with Bearer guest token (header only), before every matchmaking call
  H-->>U: {joinToken, expiresInSeconds: 600}, single use, held in memory only and set on the SDK
  U->>M: joinOrCreate("ronda_1v1", {protocolVersion, displayName}) with Authorization: Bearer joinToken
  M->>M: static onAuth: well-formed, verify HS256 with the per-process key, iss, aud=zellige-join, exp, deny list, request checks, then consume jti atomically (§4.6)
  M-->>U: seat reservation, or AUTH_REQUIRED / AUTH_INVALID / AUTH_EXPIRED / JOIN_TOKEN_CONSUMED / ALREADY_IN_MATCH
  Note over U: After any failure the join token is discarded, and a fresh one is fetched with the guest token (§4.6.5)
  Note over M: client.auth = {guestId, displayName}, never the raw token. The room reserves the guest atomically in onJoin (§3.5)
```

### 4.3 How impersonation and seat theft are blocked [PROPOSED]

- **The seat comes from the server.** The seat is derived from `client.sessionId` → seat, and the seat is bound to `client.auth.guestId`. Payloads never carry a seat, guestId, score, turn or deck.
- **Taking over a seat needs that seat's reconnection token.** Colyseus generates it on the server, scopes it to one room and one session, and rotates it on every reconnect. It is sent only to its owner over WSS. A guest token alone **cannot** take over a seat in v1 (see §6.4).
- **A second socket with the same guestId is refused**, through the atomic guest reservation (§3.5).

### 4.4 Keeping credentials out of state, logs and diagnostics — **[REQUIRED]**

**Credential inventory: what must never be recorded**

| Credential | Lifetime | Where it travels [FACT unless marked] |
|---|---|---|
| Guest token (30 days) | Long | `Authorization` header to `/api/v1/*`. **If it were also the SDK token (no join token)**, it would also be in the matchmaking `Authorization` header and in the WebSocket URL query (`_authToken`). |
| Join token [PROPOSED, §4.1] | 10 min, **single use** (§4.6) | The matchmaking `Authorization` header, where it is consumed; then the WebSocket URL query (`_authToken`). **The URL copy is always already consumed**, and the server doesn't evaluate it [FACT]. |
| Reconnection token | Until the next (re)join, or until the hold ends or the room is disposed | Server → client in the `JOIN_ROOM` frame; the manual reconnect's HTTP **body**; the WebSocket URL query (`reconnectionToken`); the property `client.reconnectionToken` on the server's Colyseus `Client` object (`Room.mjs:1103`) |
| Invite code | ≤ 10 min | The resolve request body, and the `joinById` HTTP matchmaking body. **Not** in the WebSocket URL: the SDK only puts `sessionId`, `reconnectionToken` and `_authToken` there (SDK `Client.mjs:139-146, 259-266`). |
| `GUEST_TOKEN_SECRET`, `LOG_HASH_SECRET` | Until rotated | Compose secret files only |
| Raw `guestId` | 30 days | It isn't a credential, but it is a stable identifier. Logged only as a keyed hash. |

**Every place a credential could be recorded, and what is required there**

| # | Sink | Risk | Requirement |
|---|---|---|---|
| L1 | **WebSocket URL query parameters** | `_authToken`, `reconnectionToken` and `sessionId` are in the URL of every room connection [FACT]. Anything that logs URLs records them. | Rows L2–L4 must hold at every hop. Limit the damage:<ul><li>the short-lived join token (§4.1);</li><li>reconnection tokens are room-scoped and rotate on every (re)join [FACT];</li><li>they die with the hold or the room.</li></ul>**Not chosen for v1:** moving the tokens out of the URL. That needs a forked SDK and transport, because the server reads them from the query (`WebSocketTransport.mjs:178-189`). |
| L2 | **Cloudflare**, *if* it is in front. That is unknown: [ASSUMPTION A3, §12.0]. | Cloudflare terminates TLS, so it sees full URLs, query strings included. Its request logs, security and WAF event views, and any Logpush or Instant Logs jobs can contain them. | <ul><li>Don't export URL or query fields in any Logpush, Instant Logs or Logpull job, or exclude the WebSocket path from them.</li><li>Write no custom rule whose log or alert includes the full URI.</li><li>Restrict dashboard roles that can view request details.</li><li>Run `cloudflared` (if a Tunnel is used) at log level `info` or lower, never `debug`.</li><li>**[VERIFY]** which fields the account's plan actually records, and their retention, before go-live.</li></ul> |
| L3 | **Reverse proxy**. Its type is unknown: [ASSUMPTION A4]. | Access logs usually record the request line or URI, query included. **nginx error-log entries include the full request line** (`request: "GET /…?_authToken=…"`) whenever an upstream error occurs, and that format can't be customised. | <ul><li>**Access log:** path without the query, e.g. nginx `$uri`, never `$request`, `$request_uri` or `$args`. For other proxies, use their query-dropping log filter [VERIFY that the real proxy has one]. If no filter exists, turn access logging off for the room-socket path.</li><li>**Error log:** treat it as sensitive. Keep it in a root-only file with short retention, or raise its level for this server block, which trades away diagnostics [OWNER/VERIFY against the real proxy].</li><li>Never log request bodies or `Authorization` headers.</li></ul> |
| L4 | **Application logs** (our logger, plus Colyseus and Express output) | <ul><li>Logging `req.url`, headers, join `options` or `client.auth` would record tokens.</li><li>**Logging a Colyseus `Client` object** prints `client.reconnectionToken` [FACT].</li><li>Colyseus `DEBUG=colyseus:*` debug output prints matchmaking details and errors.</li><li>Express's default error handler prints stack traces.</li></ul> | <ul><li>Use the structured logger only, with an **allow-list of fields** (§12.7) plus a redaction list (`token`, `authorization`, `reconnectionToken`, `_authToken`, `options`, `url`, `headers`, `auth`, `hand`, `cards`).</li><li>`onAuth` returns `{guestId, displayName}`, never the raw token.</li><li>Never log `Client`, `Room`, `req` or error objects that wrap a request.</li><li>`DEBUG` is unset in production, and the boot check refuses `colyseus:*`.</li><li>Use a custom Express error handler that returns generic codes.</li></ul> |
| L5 | **Error reporting** (server and Unity). No service has been chosen: [OWNER] D13. | SDKs such as crash or exception reporters attach request URLs, headers, bodies, breadcrumbs (including HTTP URLs and log lines), local variables and device logs. | <ul><li>A mandatory `beforeSend` or equivalent scrubber: drop query strings from every URL; drop `authorization` and `cookie` headers; drop `/api/v1/*` bodies; scrub breadcrumbs with the same rules as L4.</li><li>Local-variable capture off.</li><li>Unity: exception messages and custom keys never contain tokens, URLs or join options.</li><li>The scrubber has unit tests (§14).</li></ul> |
| L6 | **Diagnostics** | <ul><li>Heap snapshots and core dumps contain every token, secret and hand in memory.</li><li>`docker inspect` shows environment variables.</li><li>Node `--inspect` exposes live memory.</li><li>`@colyseus/monitor` exposes room and client internals.</li><li>Support bundles and copies of `docker logs` spread logs further.</li></ul> | <ul><li>No automatic heap snapshots or core dumps in production. A manual one is a sensitive artefact: root-only, deleted after use.</li><li>Secrets are files, not environment variables (§12.5).</li><li>No `--inspect`.</li><li>Monitor and playground off in production (today's `NODE_ENV` check); readiness fails if `/monitor` answers.</li><li>`/healthz` and `/readyz` carry counts only, never identifiers.</li><li>Log retention is bounded (§12.2).</li></ul> |
| L7 | **Unity client logs** (Android logcat, OEM bug reports, the Editor log) | logcat is readable over `adb`, and appears in bug reports. The JS SDK prints `sessionId` and `roomId` on reconnection [FACT for JS; [VERIFY] the C# SDK's logging]. | <ul><li>Release builds never `Debug.Log` tokens, URLs or join options.</li><li>The `ICredentialStore` implementation never logs values.</li><li>Verbose SDK logging is off in release.</li><li>A release-build check greps a device logcat captured during a match for token patterns (U-3 acceptance).</li></ul> |
| L8 | **Public room state and messages** | — | No tokens, guestIds or reconnection tokens in the Schema, or in any message to another seat (§8.5; the Schema guard test in §9.4). |

- Logs carry a **truncated keyed hash** of the guestId, for example the first 12 hex characters of an HMAC with `LOG_HASH_SECRET`, never the raw id.
- IP addresses are kept only in the rate limiter's memory and never logged, pending the privacy decision (D8 / D-O-14).

### 4.5 Unity credential storage

**[REQUIRED] Keep a credential-storage abstraction.** Nothing outside it touches the storage medium.

```csharp
// Zellige.Online (PROPOSED; illustrative)
public interface ICredentialStore {
    bool TryGetGuestToken(out string token);
    void SetGuestToken(string token);
    bool TryGetReconnection(out StoredReconnection value);   // {roomId:reconnectionToken} only; no timestamps used for decisions (§6.5)
    void SetReconnection(StoredReconnection value);
    void ClearReconnection();
    void ClearAll();
}
```

The join token is held **in memory only** and never stored.

**[FACT, platform] `PlayerPrefs` is not encrypted.**
- On Android, Unity stores `PlayerPrefs` as plain XML in the app's SharedPreferences, under the app-private `shared_prefs/` directory. Values are obfuscated at most, never encrypted. [VERIFY the exact file name and encoding on a device.]
- Other apps can't read it without root. It **is** readable:
  - on rooted devices;
  - through `run-as` on debuggable builds;
  - from device backups, if backup includes it.
- Android Auto Backup includes SharedPreferences by default unless excluded [VERIFY against the project's merged manifest: `allowBackup` and `fullBackupContent` / `dataExtractionRules`].

| Option | Assessment | Status |
|---|---|---|
| **A. `PlayerPrefs`** behind `ICredentialStore` | Simple. App-private but **unencrypted**. Acceptable for development, internal testing and closed tests. Exclude it from backup, or accept that a restored phone keeps the guest identity [OWNER] D5. | [PROPOSED] for v1 development |
| B. A file in `Application.persistentDataPath` | **Not recommended.** On Android this path is often *external* app-specific storage [VERIFY on a device by logging the path], which other apps with storage permission could read on Android 8–10 (min SDK 26). It also mixes secrets into the existing `save/` JSON. | Rejected |
| **C. Android Keystore**: a non-exportable AES-GCM key in the Keystore wraps the token, and the ciphertext sits in `PlayerPrefs` or a private file. Needs a small Java/Kotlin plugin through JNI. | The strongest option available without accounts. The key can't be extracted, even with backups or root file access, and a restored backup can't decrypt the token. | **[REQUIRED] Evaluate before production** (release gate) |

**[REQUIRED] Android Keystore evaluation, before production.** It must answer:
1. Does an IL2CPP ARM64 build reach a Keystore plugin reliably on min SDK 26 and on current Android?
2. How does it behave after an app update, an OS upgrade, a lock-screen change and a backup restore? (A key that can't decrypt must lead to "issue a new guest", never a crash.)
3. Is any Jetpack wrapper still maintained? `androidx.security:security-crypto` has been deprecated [VERIFY its current status], which favours a small direct Keystore plugin.
4. What does the device matrix and the test cost look like?

The outcome is recorded as decision **D12**. Until then, `PlayerPrefs` (option A) is **not approved for production**.

**Also:**
- The guest token is never written to `save/*.json`.
- The stored reconnection value is cleared when the match ends or a reconnect fails (§6.5).
- Uninstalling the app or clearing its data removes every credential. The player then gets a new guest identity, which is acceptable for casual play.

### 4.6 Join-token replay protection: single use, consumed atomically — **[REQUIRED for any implementation of TR4]**

**Status.** The join token itself (TR4, §4.1) is still a **technical recommendation, not approved**. This section doesn't approve it. It defines the protection that is **mandatory if TR4 is implemented**: a join token without it is not acceptable (IR13). If TR4 were rejected and the 30-day guest token were used as the SDK token, single use would be impossible, since that token must be reused. That alternative would then also carry the replay risk T26 (§4.6.8).

**Gap closed.** In revisions 1–5 a join token stayed valid for its whole 10-minute lifetime and could be presented any number of times. Anyone who obtained one could start matchmaking as that guest until it expired, for example from a WebSocket URL in a proxy or Cloudflare log (§4.4 L1–L3).

#### 4.6.1 Token separation [REQUIRED]

| | Guest token | Join token |
|---|---|---|
| Purpose | Identity; obtains join tokens | One matchmaking call |
| Lifetime | 30 days (D5, unresolved) | ≤ 10 min (TR4), **single use** |
| Signing key | `GUEST_TOKEN_SECRET` (persisted Compose secret, `kid` rotation) | **`JOIN_TOKEN_KEY`: 32 random bytes generated at process start, held only in memory, never configured, persisted or logged.** `kid` = a random per-process boot id. |
| `aud` | `zellige-online` | `zellige-join` |
| Accepted by | `/api/v1/session`, `/guest/refresh`, `/private-rooms/resolve` | Static `onAuth` only (`joinOrCreate`, `create`, `joinById`) |
| Travels in | The HTTPS `Authorization` header only | The matchmaking `Authorization` header, then (already consumed) the WebSocket URL |
| Stored on the client | `ICredentialStore` (§4.5) | Memory only; discarded after one matchmaking call |

- A token presented where the other type is expected fails both the key and the `aud` check → `AUTH_INVALID`.
- Using separate keys means that leaking one secret can't forge the other token type.

#### 4.6.2 Facts the mechanism relies on [FACT, §0.2]

- Each HTTP matchmaking request creates **one** auth-context object and passes it down to `onAuth`.
- `create` and `joinById` call `onAuth` once.
- **`joinOrCreate` (and `join`) call `onAuth` again on every internal `SeatReservationError` retry, with the same token and the same context object.** A naive "consume on first sight" would make D15's own retry fail with "consumed".
- `reconnect()` never calls `onAuth`, so consumption cannot affect reconnection (§6.5).
- Once `onAuth` has returned auth data, the room skips any further auth when the WebSocket connects. The `_authToken` copy in the WebSocket URL is **never evaluated by the server.**
- `jsonwebtoken`'s `verify` without a callback is synchronous.

#### 4.6.3 Consumption store and the atomic check-and-set [REQUIRED]

```ts
// illustrative, not code to commit
consumed: Map<jti, expSeconds>                  // process-wide, in memory
consumedByRequest: WeakMap<AuthContext, jti>    // which request consumed it; freed with the request

consume(jti, exp, ctx):                         // synchronous, no await
  if (consumed.has(jti))
    return consumedByRequest.get(ctx) === jti   // same request re-entering (joinOrCreate retry) → OK
         ? OK : JOIN_TOKEN_CONSUMED
  consumed.set(jti, exp); consumedByRequest.set(ctx, jti); return OK
```

**Static `onAuth` order.** Every step up to the consumption is synchronous, with **no `await` between verification and consumption**:

| Step | Check | Failure | Is the token consumed? |
|---|---|---|---|
| 1 | Bearer token present | `AUTH_REQUIRED` | No |
| 2 | **Well-formed:** ≤ 2 KB; three base64url segments; header `{alg:"HS256", kid}`; JSON claims with typed `sub`, `jti` (UUID), `iat`, `exp` | `AUTH_INVALID` | No |
| 3 | **Valid:** `kid` equals this process's boot id; HMAC signature with `JOIN_TOKEN_KEY`; `algorithms:["HS256"]` pinned; `iss = zellige`; `aud = zellige-join`; `exp − iat ≤ 600 s`; guest not on the deny list; `TOKENS_NOT_BEFORE` | `AUTH_INVALID` | No |
| 4 | **Not expired:** `exp` (clock tolerance 30 s) | `AUTH_EXPIRED` | No (checked before consumption, so an expired token is never stored) |
| 5 | Request checks: `protocolVersion` (`UPDATE_REQUIRED`); draining (`SERVER_DRAINING`); guest-registry pre-check (`ALREADY_IN_MATCH`, §3.5); option schema | As listed | No |
| 6 | **`consume(jti, exp, ctx)`** | `JOIN_TOKEN_CONSUMED` | — |
| 7 | Return `{guestId, displayName, jti}`, a non-empty object, so the room treats the client as statically authenticated | — | **Yes, from step 6 on** |

**Definition.** A join token is **consumed** when one matchmaking request passes step 6. That request and its own internal retries may use it. **No other request ever can**, whether it comes concurrently, later, or from the WebSocket URL copy.

**Concurrent use [REQUIRED].**
- Node runs one handler at a time. Step 6 is a synchronous check-and-set on one in-process `Map`.
- So among any number of concurrent requests presenting the same token, **exactly one** passes step 6. Every other request gets `JOIN_TOKEN_CONSUMED`, whatever the interleaving of their earlier (asynchronous) matchmaking steps.
- The losers never reach room search, room creation or seat reservation, so a replay can't occupy a seat or create a room.

**Same-request re-entry.** A `joinOrCreate` retry re-enters step 6 with the same context object, and it is accepted without a second consumption. A different request can never present that object. The `WeakMap` entry disappears when the request ends, so later requests see only "consumed".

#### 4.6.4 Outcomes for every token state [REQUIRED]

| Token state | Result to the client | Stored? | Client action |
|---|---|---|---|
| Missing | `AUTH_REQUIRED` | No | Fetch a join token, then retry |
| **Malformed** (structure, size, encoding, missing or ill-typed claims, wrong `alg` header) | `AUTH_INVALID` | No | Fetch a fresh join token once. If that also fails: a client bug; show an error. |
| **Invalid** (signature, `kid` from an earlier process, `iss`/`aud`, lifetime > 600 s, deny list, a guest token presented as a join token) | `AUTH_INVALID` | No | Same as malformed. A `kid` from an earlier process is the normal case after a restart (§4.6.7). |
| **Expired** | `AUTH_EXPIRED` (it takes precedence over "consumed") | No | Fetch a fresh join token, then retry |
| **Consumed** by another request | `JOIN_TOKEN_CONSUMED` | Already stored | Fetch a fresh join token, then retry. Repeated consumed errors on **fresh** tokens are logged as suspicious (a hashed `jti` and guest). |
| Valid and unconsumed | Accepted and consumed | Yes, until `exp` + tolerance | — |

- Every error is a `ServerError` with a **numeric** code and the symbolic name as its message (IR14, §8.3).
- No error message contains token content. Logs carry only a keyed hash of the `jti` (§4.4 L4).

#### 4.6.5 Recovery when a token is consumed but matchmaking fails [REQUIRED]

**Client rule:** **one join token per matchmaking call.**
- The client fetches a fresh join token (`POST /api/v1/session`, guest token in the header) immediately before each `joinOrCreate` / `create` / `joinById`.
- It never reuses a join token after the call returns, fails or times out.

After consumption, matchmaking can still fail in these ways:
- the internal retries are exhausted;
- `onJoin` rejects (`ROOM_NOT_JOINABLE`, `INVITE_INVALID`, `ALREADY_IN_MATCH`, rollback);
- the WebSocket never opens, so the seat reservation expires after 15 s [FACT];
- the HTTP response is lost, so the client doesn't know whether the token was consumed.

The recovery is the same in every case:
1. Discard the join token.
2. Obtain a new one with the guest credential.
3. Retry matchmaking.

| Detail | Rule |
|---|---|
| Retry bound | At most 2 automatic attempts, with back-off (1 s, 3 s); after that, a user-visible "Couldn't find a match. Try again" [PROPOSED values] |
| Guest token expired | `/session` → `401 AUTH_EXPIRED` → `/guest/refresh` (§4.1), then `/session` again |
| Server state after a failed attempt | Nothing to clean up. An unused seat reservation expires by itself [FACT]. No guest reservation exists unless `onJoin` succeeded (§3.5). The consumed entry simply ages out. |
| `/session` rate limit | Per guest, generous enough for retries (for example 20 per 10 min) [PROPOSED value]. Exceeding it → `429 RATE_LIMITED`. |

```mermaid
sequenceDiagram
  participant U as Unity client
  participant H as HTTP /api/v1/session
  participant M as Matchmaker + static onAuth
  participant R as RondaRoom
  U->>H: POST /session (Bearer guest token)
  H-->>U: joinToken J1 (single use, at most 10 min)
  U->>M: joinOrCreate with Bearer J1
  M->>M: verify J1, then consume(jti1, ctx) synchronously, accepted
  M->>M: internal retry after SeatReservationError: same ctx, accepted again, no second consumption
  M-->>U: seat reservation
  U--xR: WebSocket never opens (network lost), reservation expires after 15 s
  Note over U: J1 is discarded, never reused
  U->>H: POST /session (Bearer guest token)
  H-->>U: joinToken J2
  U->>M: joinOrCreate with Bearer J2
  M-->>U: seat reservation, then welcome
  Note over M: Any later request presenting J1 (a replay, or the WebSocket URL copy) gets JOIN_TOKEN_CONSUMED
```

#### 4.6.6 Memory bounds and pruning [REQUIRED]

- **Prune** every 60 s: remove entries whose `exp + tolerance < now`, using **the same clock as verification**.
  - After pruning, the token is rejected as expired anyway, so no replay window opens.
  - A backward clock step makes entries live longer, exactly as long as their tokens stay acceptable.
  - A forward step expires both together.
- **Retention bound.** An entry is removed by the first pruning run after `exp + tolerance`. With the maximum lifetime of 10 min, the 30 s clock tolerance and up to 60 s until the next pruning run, an entry can therefore remain for up to about **11 min 30 s after issuance** (10 min + 30 s + 60 s). It can never remain for less than its token's acceptance window.
- **Bounded size.** The store therefore holds at most the join tokens issued in the last ~11 min 30 s (for example, at a global issuance limit of 50 per second, at most about 34,500 entries). Issuance is limited per guest and globally (for example 50 per second) [PROPOSED values], so a hard cap `MAX_CONSUMED_JOIN_TOKENS` (for example 100,000 entries, about 10 MB) can't be reached in normal use.
- **At the cap, the server refuses to issue** new join tokens (`503 TEMPORARILY_UNAVAILABLE`, `/readyz` degraded). It **never evicts a live entry**, because eviction would reopen replay.
- The store holds only `jti → exp`, never the token or the guest id.

#### 4.6.7 Server restarts and other limitations of in-memory consumption

| # | Limitation | Resulting behaviour |
|---|---|---|
| LIM-1 | **The consumption store is lost on restart.** | Closed by the **per-process `JOIN_TOKEN_KEY`**. Every join token issued by an earlier process fails at step 3 (unknown `kid`, bad signature) → `AUTH_INVALID`. The client fetches a fresh token with its guest credential. A token consumed before the restart therefore can't be replayed after it, and no persistence or Redis is needed. Running matches are lost on restart anyway (§7.2); a planned restart drains first (§12.6). |
| LIM-2 | **Join tokens outstanding at a restart become invalid**, including ones issued but not yet used. | Harmless: tokens are fetched immediately before use, so at most one extra `/session` round trip per affected client. |
| LIM-3 | **Single process only** (TR1). Several processes would need a shared consumption store and a shared join key. | The atomicity argument (Node's single thread plus one `Map`) holds only in one process, like MM7. Scaling out requires redesigning this section together with §5.1. |
| LIM-4 | **The first use wins.** Single use stops **replay**, not a thief who uses a stolen, still-unused token before its owner. | The token travels in the HTTPS `Authorization` header to the matchmaker, and is consumed there. The URL copy that log sinks can record appears only **after** consumption. Theft before first use needs TLS interception or a compromised device. The owner's next attempt gets `JOIN_TOKEN_CONSUMED` and recovers (§4.6.5); the thief has spent the token, but holds no guest token. Binding the token to the client (proof of possession) is out of scope for v1. |
| LIM-5 | **The same-request re-entry depends on Colyseus internals**: one auth context per request, reused across `joinOrCreate` retries [FACT, 0.18.30]. | If a future Colyseus version changed that, D15's retry would fail with `JOIN_TOKEN_CONSUMED` rather than open a replay hole: the failure is safe. Covered by test JI-3 and risk R19; re-verified on every upgrade. |
| LIM-6 | **Expiry uses the wall clock** (JWT `exp`). | A clock step changes the effective lifetime by the size of the step. Consumption stays correct, because pruning uses the same clock (§4.6.6). |
| LIM-7 | **The store cap** can make issuance unavailable under an extreme flood. | It is a deliberate fail-closed choice. Issuance rate limits and the proxy's limits (T10) bound it. |

#### 4.6.8 Threats addressed

T26 (join-token replay) and T27 (consumption-store exhaustion) are in §10; T7 is updated.

---

## 5. Matchmaking and private rooms

### 5.1 Automatic matchmaking — **[APPROVED] D15**; the Ready step is **[APPROVED] D1 / D1-a**

**The approved decision D15** (revision 3), as given by the owner:
- When a player requests online matchmaking, the backend searches for the **oldest eligible waiting room with an available seat**.
- If one exists, the player joins that room.
- Otherwise, the backend creates a new waiting room and joins the player.
- A room is never joined after its match has started.
- Vacated seats in waiting rooms become available again.
- Seat allocation must be atomic, so concurrent requests can't claim the same final seat.

**How each requirement is met [REQUIRED]** (Colyseus 0.18.30 behaviour, [FACT] §0.2, plus the room code)

| # | D15 requirement | Mechanism |
|---|---|---|
| MM1 | **Eligible** room | It must pass the Colyseus listing filter: room name `ronda_1v1`, `private: false`, `locked: false` (not full, not started), and `visibility: "public"` through `filterBy`. The room code adds a check of its own in `onJoin`: phase `Waiting`, a free seat, and not draining (MM4). Rooms with a pending reservation on their last seat count as full [FACT]. |
| MM2 | **Oldest first — [APPROVED] D15-a**; ordering key clarified in revision 5 | <ul><li>**Canonical and only ordering key: `metadata.creationSeq`.** It is a process-wide integer counter, incremented by 1 and assigned **exactly once**, as the first synchronous statement of `onCreate`. It is **never modified** afterwards. Each room's value is unique and strictly increasing in creation order, so "created earliest" (D15-a) equals "lowest `creationSeq`", **whatever the system clock does**.</li><li>`defineRoom(RondaRoom).filterBy(["visibility"]).sortBy({ creationSeq: 1 })`.</li><li>**`createdAt`** (the Colyseus listing timestamp, set once [FACT]) stays as informational metadata for logs and diagnostics. It is **not a sort key**, and must never override or precede `creationSeq`.</li><li>**Every listed room must carry `creationSeq`.** The comparator skips a missing key as a tie [FACT], so a missing value would silently fall back to insertion order. Since `onCreate` sets it before the room is listed [FACT], every room has it.</li><li>**`onCreate` must merge, not replace, the metadata:** `setMetadata({ ...this.listing.metadata, creationSeq })`. Replacing it would drop the `visibility` filter value and exclude the room from matchmaking [FACT].</li><li>The counter is a plain safe integer, held in memory, and it restarts at 1 with the process. That is consistent: all rooms die with the process (§7.2). It is per process; it would need redesigning together with MM7 if the single-process rule (TR1) ever changed.</li><li>The result is an explicit, total, deterministic order. It doesn't depend on the wall clock or on the in-memory driver's insertion order.</li><li>**Priority never changes with occupancy:** `creationSeq` is never updated, and no key depends on `clients`.</li></ul> |
| MM3 | **Create if none** | That is `joinOrCreate`'s own behaviour. Concurrent requests that all find nothing are coalesced into one new room by Colyseus's per-filter creation lock [FACT], so they don't each create a separate room. |
| MM4 | **Never join a started room** | <ul><li>(a) `lock()` is called explicitly at the start (R-D1.5), and an explicit lock is never undone by a leave [FACT], so started rooms leave the listing for good.</li><li>(b) The start needs every seat filled, so no reservation can be pending in a started room.</li><li>(c) Defence in depth: `onJoin` rejects with `ROOM_NOT_JOINABLE` unless `phase = Waiting`. Through `joinOrCreate`, that rejection reaches the client, and the client retries matchmaking once.</li></ul> |
| MM5 | **Vacated seats become available again** | A leave before the start removes the seat and releases the reservation (§3.5), and resets the remaining seats (D1-a). Colyseus decrements the count and auto-unlocks the room, because it was never locked explicitly [FACT]. The room is a candidate again, **with its original queue priority** (`creationSeq` unchanged; D15-a). It does not move to the back of the queue. An unused seat reservation that expires (15 s) frees its seat the same way [FACT]. |
| MM6 | **Atomic final seat** | <ul><li>**Capacity:** `_reserveSeat` checks capacity (seated + pending) and records the reservation synchronously [FACT]. Of two concurrent requests for the last seat, exactly one succeeds. The loser's `SeatReservationError` makes `joinOrCreate` search again, with up to 5 retries after the first attempt [FACT], and the loser lands in the next eligible room or a new one. Each retry re-runs `onAuth` within the same request, and the single-use join token is accepted again as the same request's consumption (§4.6.3).</li><li>**Seat index and guest:** assigned in `onJoin`'s single synchronous block (§3.5), which also re-checks `seats.length < seatCount`.</li><li>If all attempts fail, which is only plausible under heavy contention, the client gets a matchmaking error. It retries with back-off, using a **fresh join token** (§4.6.5) [PROPOSED].</li></ul> |
| MM7 | **One process** | All of the above holds because matchmaking and rooms live in one process with the in-memory driver (TR1). Several processes would need Redis presence and driver, and the atomicity argument would have to be redone. |

**D15-a — definition of the oldest waiting room: [APPROVED]** (revision 4), as given by the owner:
- The oldest eligible waiting room is determined by its original room creation time.
- A room retains its original queue priority when a player leaves and makes a seat available again.
- A room does not move to the back of the matchmaking queue merely because its occupancy changes.
- Matchmaking continues to exclude private rooms and rooms whose matches have started.
- The implementation must make the ordering explicit and deterministic.

Implemented by MM2 (the order), MM4 and MM1 (exclusions), and MM5 (priority kept). Tests: §14, D15-a items.

```mermaid
sequenceDiagram
  participant A as Player A
  participant B as Player B
  participant C as Player C
  participant M as Matchmaker
  participant R1 as Room R1 (oldest waiting)
  participant R2 as Room R2 (newer waiting)
  A->>M: joinOrCreate("ronda_1v1", {protocolVersion, displayName, visibility:"public"})
  M->>M: find public, unlocked rooms sorted by creationSeq ascending (D15-a), take the first
  M->>R1: _reserveSeat (capacity check and record, synchronous)
  R1->>R1: onJoin: reserve guest A atomically, seat added Not Ready, all seats reset (D1-a)
  R1-->>A: welcome {yourSeat, phase:Waiting, yourLastSeq:0}
  par B and C race for R2's last seat
    B->>M: joinOrCreate(same)
    C->>M: joinOrCreate(same)
  end
  M->>R2: _reserveSeat for B succeeds
  M->>R2: _reserveSeat for C fails (full), SeatReservationError
  M->>M: retry for C: next eligible room, else create a new room
  Note over M: Started rooms are explicitly locked, so they are never candidates. R1 keeps its place in the queue even after a seat is vacated (D15-a)
  Note over R1,R2: Then the D1 Ready flow (§3.4): explicit Ready from every seat, then the server starts and locks
```

- Public and private rooms never mix: private rooms are excluded from the listing by `private: false` [FACT], and by `filterBy(["visibility"])` [PROPOSED].
- A `protocolVersion` mismatch is refused in `onAuth` with `UPDATE_REQUIRED`, which also prevents mixed-version matches.
- There is no bot fill (D-O-02).
- **Quick-match UX:** after the opponent appears, both players see each other's name and Ready state and press Ready. A join or leave resets everyone to Not Ready (D1-a). That is the cost of D1, accepted by the owner.
- Waiting TTL (D4) and ready timeout (D11) are unchanged and unresolved. A TTL that closes an old room removes it from the candidate set.

### 5.2 Private rooms with invitation codes [PROPOSED; the Ready step is APPROVED D1]

```mermaid
sequenceDiagram
  participant H as Host
  participant G as Guest
  participant API as HTTP /api/v1/private-rooms/resolve
  participant M as Matchmaker
  participant R as RondaRoom (private)
  H->>M: create("ronda_1v1", {visibility:"private", protocolVersion, displayName})
  R->>R: setPrivate(true), code = 6 chars from a 32-symbol alphabet (crypto.randomInt), register code→roomId
  R-->>H: welcome {yourSeat:0, inviteCode:"K7M2QX"}
  H->>G: share sheet "Join my Ronda table: K7M2QX"
  G->>API: POST {code} with Bearer guest token
  API->>API: rate limit (10 per min per guest, 30 per min per IP), normalise to upper case
  API-->>G: {roomId} or 404 INVITE_INVALID (the same response for every failure, including a full room)
  G->>M: joinById(roomId, {inviteCode, protocolVersion, displayName})
  R->>R: onJoin: code matches, phase Waiting, seat free, guest reserved atomically, seat 1 Not Ready
  H->>R: set_ready {seq, ready:true}
  G->>R: set_ready {seq, ready:true}
  R->>R: canStart true: lock(), unregister the code, start the match
```

| Aspect | Design | Why / alternatives |
|---|---|---|
| Code | 6 characters from `23456789ABCDEFGHJKLMNPQRSTUVWXYZ` (32 symbols, no `0 1 I O`: 32⁶ ≈ 1.07 × 10⁹ codes). Unique among live codes. | Easy to read aloud and type. With the resolve rate limit, enumeration would take on the order of years. |
| Lifetime | Registered while the room is `Waiting`, for at most the private TTL (10 min, D4). It resolves only while a seat is free. **It is unregistered at match start** (not when the seat fills). It is also invalidated on dispose. | Because of D1, a guest can leave before starting; the code must then still work for a replacement or a rejoin. A stale code can't reach a match. |
| Resolve + `joinById` | The HTTP resolve returns the `roomId`. `onJoin` checks the **code again**, together with the phase, inside the atomic reservation block (§3.5). | Defence in depth: a leaked roomId alone is useless for a private room. **Alternative:** a custom matchmaking route that reserves the seat server-side (`matchMaker.reserveSeatFor`) and returns the reservation, hiding the roomId. Better hiding, but more custom code. Keep it as an upgrade. |
| Guest leaves before start | Seat and reservation freed. The host returns to waiting **and is reset to Not Ready** (D1, D1-a), and the code works again while the TTL lasts. A guest joining also resets the host to Not Ready. | D1, D1-a |
| Automatic matchmaking | Private rooms are **never** candidates for D15 matchmaking: `private: true` is excluded from the listing [FACT]. They are reachable only through the code. | D15 scope ("online matchmaking") |
| Host leaves before start | The room closes and the code dies. The guest gets `presence{left}`, then the room closes; a later resolve gets `INVITE_INVALID`. | The product doc's recommended default (`product/04` §7). Not separately approved [PROPOSED]. |
| 2v2 later | `maxClients = 4`; the D1 start predicate and the D1-a reset over four seats; team = `seat % 2` (partners opposite). | Accommodation only (§11.8). |

---

## 6. Reconnection and disconnection

### 6.1 Three distinct things

| Concept | Identifies | Lives |
|---|---|---|
| Guest identity (`guestId`, inside the guest token) | **The person/device** across matches | 30 days, on the device |
| Room seat (`seat`, bound to `guestId` and `sessionId`, and holding the command log of §8.1) | **The place in this match** | The room's memory |
| Transport (the WebSocket, plus Colyseus `sessionId` and the rotating `reconnectionToken`) | **The current connection to that seat** | Seconds to minutes |

**A reconnect restores the transport to the same seat and session. It never creates a new identity, and a new identity can never claim a seat.**

### 6.2 Flow and rules [PROPOSED; grace judged by the server is REQUIRED, §6.5]

```mermaid
sequenceDiagram
  participant A as Player A (dropped)
  participant R as RondaRoom
  participant B as Player B
  Note over A,R: socket lost (WS ping 3 s x 2 retries, or the OS kills the app)
  R->>R: onDrop: seat.connected=false, allowReconnection(A, 60) starts the server-side hold
  R-->>B: presence {seat:A, status:"reconnecting", graceRemainingMs} (Schema has connected=false)
  alt A's SDK auto-retries, or the app restarts and tries its stored token once
    A->>R: reconnect(roomId:reconnectionToken)
    R->>R: Colyseus accepts only while the hold is pending. onReconnect: same seat, same sessionId, auth copied, new token
    R-->>A: welcome {yourLastSeq} + match_snapshot (A's view, eventSeq)
    R-->>B: presence {seat:A, status:"connected"}
  else the hold is rejected by the server (60 s passed)
    R->>R: onLeave(A): phase InProgress or Suspended, so the match is forfeited
    R-->>B: match_finished {reason:"forfeit_disconnect", winnerSeat:B}
    A->>R: (any later attempt) reconnect
    R-->>A: MATCHMAKE_EXPIRED, or MATCHMAKE_INVALID_ROOM_ID once the room is gone
  end
```

| Situation | Behaviour |
|---|---|
| **Drop during the opponent's turn** | The opponent keeps playing. Events for A are recorded and delivered in the snapshot or event replay on return. |
| **Drop during A's own turn** | Play waits for A until A reconnects or the grace ends. No turn timer runs while a seat is reconnecting. Whether a turn timer exists at all is still a proposal (D3, §6.6); pausing it during grace is D10. |
| **Announcement window** | Play-count based (`announceWindowPlays = 2`), so time doesn't matter. A cannot announce while disconnected; nothing is sealed on A's behalf. |
| **Grace expires** | The disconnected seat forfeits. `match_finished{reason:"forfeit_disconnect", winnerSeat}`, with the scores as they stand. The engine is not consulted, because it has no forfeit concept. |
| **Both disconnect** | Each seat has its own 60 s hold. If one returns, the match continues and that player waits. If **both** holds expire, `Aborted (abandoned)` with no winner. Because each hold is a separate deferred, there is no shared timer to get wrong. |
| **Reconnect just before expiry** | **The Colyseus reconnection deferred on the server is the only judge** (§6.5). The room decides the forfeit **only in `onLeave`**, which Colyseus calls after the hold is rejected, and never on a separate room timer. Node runs one event loop, so "reconnected" and "expired" can't both happen. A handshake that arrives after the hold is rejected gets `MATCHMAKE_EXPIRED` [FACT, `MatchMaker.mjs:151`], and the client shows the result screen. Tests cover reconnecting at grace − 0.5 s and at grace + 0.5 s. |
| **The server hasn't noticed the drop yet** (half-open socket) | Colyseus waits up to `seatReservationTimeout` for the stale socket to close and the hold to begin, then completes the reconnect [FACT, `Room.mjs:1113-1127`]. The WebSocket ping (3 s × 2 retries) detects the dead socket well within those 15 s. |
| **Consented leave mid-match** (Back → "Leave the match?") | Immediate forfeit (`forfeit_left`), no grace [OWNER D2: D-O-02 suggests autopilot instead]. |
| **Drop while Waiting (before start)** | No hold, as proposed (D1-c is unresolved). The seat is freed and the guest reservation released (§3.5). The remaining player returns to waiting, reset to Not Ready (D1, D1-a), and a public room's vacated seat is matchable again (D15). A private host's drop closes the room. |
| **App killed / phone restarted** | On the next launch, if a reconnection value is stored, the client **tries it once, whatever time has passed** (§6.5). The server answers. Success → "Return to your match". `MATCHMAKE_EXPIRED` or `MATCHMAKE_INVALID_ROOM_ID` → clear it, and show "Your last match has ended". |
| **New `reconnectionToken`** | Rotated on every (re)join [FACT]. The client stores the latest after each `OnJoin`/`OnReconnect`. |

### 6.3 Resuming the game

- Every engine event gets a per-room `eventSeq`, and each seat's projection keeps the same numbers.
- The client stores the last applied `eventSeq`.
- **On `onReconnect` the server sends `welcome` (with `yourLastSeq`, §8.1) and a full `match_snapshot`** with `eventSeq`. The client rebuilds the table from the snapshot and drops any queued animations older than it.
- The client then **synchronises its commands** (§8.1, "Reconnect synchronisation"):
  - pending commands with `seq ≤ yourLastSeq` are resent unchanged, to get their cached results;
  - pending commands with `seq > yourLastSeq` were never processed and are discarded.
- If the client sees a gap in `eventSeq` at any time, it sends `resync`, and the server answers with a snapshot.
- The snapshot is the source of truth; events exist to drive animation (M3-A rationale).

### 6.4 Not in v1: reclaiming a seat with the guest token alone [PROPOSED deferral]

- Reinstalling the app or clearing its data loses **both** tokens, so letting the guest token reclaim a seat would rarely help in v1.
- It would also require rejecting the pending Colyseus hold and admitting a new session to a locked room. That needs custom matchmaking code (`reserveSeatFor`) and is the riskiest part.
- Consequence for §3.5: while a seat is in its hold, the same guest's new join gets `ALREADY_IN_MATCH`. It succeeds once the hold has ended (at most 60 s).
- It **becomes necessary** for durable restore (§7.2), because reconnection tokens don't survive a restart.

### 6.5 Grace is judged by the server; the client never consults its clock — **[REQUIRED]**

**Server [REQUIRED]**
- The grace period exists only as the Colyseus hold, `allowReconnection(client, RECONNECT_GRACE_SECONDS)`. It is armed in `onDrop`, on the server's own timer (`Room.mjs:1265-1270`).
- Whether a reconnect is still valid is decided **only** by that hold: accepted while it is pending, otherwise `MATCHMAKE_EXPIRED` or `MATCHMAKE_INVALID_ROOM_ID` [FACT, §0.2].
- No room code compares client-supplied times. No message carries a client timestamp.
- Every time the server shows to clients is a **duration**, `graceRemainingMs`, computed when the message is sent. It is never an absolute deadline: that would need the two clocks to agree. The Schema holds only `connected: boolean`, not the deadline.

**Client [REQUIRED]**
- **Store** `{roomId:reconnectionToken}` after every join or reconnect. Store **no timestamp** used for decisions.
- **Attempt** a reconnect whenever a stored value exists and the app is (re)started or resumed, without first checking any clock. One attempt per launch or resume, plus the SDK's own automatic retries while the process lives.
- **Outcome comes from the server:**
  - success → resume (§6.3);
  - `MATCHMAKE_EXPIRED` / `MATCHMAKE_INVALID_ROOM_ID` / close 4003 → clear the stored value and leave the match UI;
  - a network error (no response) → keep the value and retry with back-off while the app is in the foreground. Stop after 3 minutes of failures, measured on the monotonic clock (see the next bullet). That stops the retrying only; the server still decides whether the match is gone.
- **Display only:** the "Reconnecting… 0:42" banner counts down from the last received `graceRemainingMs`, using a monotonic clock (`Time.realtimeSinceStartupAsDouble`, never wall-clock time). If the banner reaches 0, it shows "waiting for the server" and keeps trying until the server answers. The countdown never decides anything.

**Why:** a client clock can be wrong, changed by the user, or frozen while the app is suspended. A clock check on the client would wrongly skip a valid reconnect, or retry a long-dead one. The server's answer is cheap and authoritative.

**Tests [REQUIRED]**
- A reconnect at grace − 0.5 s succeeds, and at grace + 0.5 s gets `MATCHMAKE_EXPIRED`.
- A reconnect after dispose gets `MATCHMAKE_INVALID_ROOM_ID`.
- Unity EditMode: with the wall clock moved forward or back by hours, the client still attempts exactly once and acts on the server's answer.

### 6.6 Turn timeout / AFK — **PROPOSAL, not approved** ([OWNER] D3)

**The proposal**
- 30 s per turn.
- On the **first and second consecutive** timeouts, the server plays an automatic legal move for the idle seat.
- On the **third consecutive** timeout, the idle seat forfeits (`match_finished{reason:"forfeit_timeout"}`).
- The counter resets as soon as the player makes a move themselves.

**How it would work, if approved**
- The timer runs on the server's `this.clock`, armed on each `turnStarted`. Clients receive `turn_deadline{seat, remainingMs}`, a duration (§6.5).
- An automatic move goes through the same engine path as a command: a legal card chosen by a documented simple policy [OWNER: first legal card, or a `SimpleAi` port moved from `test/` into `src/`]. It is marked `auto: true` in the projected `cardPlayed`.
- It never announces on the player's behalf, and it consumes none of that seat's `seq` numbers.
- **Race:** if the player's `play_card` and the timeout fall in the same instant, whichever handler runs first wins. The loser gets `NOT_YOUR_TURN`, cached under its `seq` (§8.1).
- Interaction with reconnection (pause during grace, or keep running) is **D10**, also unresolved.
- `forfeit_timeout` and `turn_deadline` exist in the protocol only if D3 is approved (§8.5).

---

## 7. Match state, persistence and server restarts

### 7.1 Reconnecting while the process is alive (v1, supported)

The engine instance, room state and event log stay in memory. A reconnect is §6, and it is complete.

### 7.2 Restoring after a server restart (v1: **not supported**)

**The existing engine cannot fully restore an in-progress match** [FACT]. `fromSetup` lacks:
- pending sealed announcements;
- `ranksPlayedThisDeal`;
- the delayed-win (H-6) state;
- finished matches.

Restore would also need:
- room data: seats, guestIds, `eventSeq`, codes;
- the reconnection path (§6.4), because Colyseus reconnection tokens and room ids don't survive a restart.

**[PROPOSED] Minimal first-release policy**

1. **Planned restarts drain** (§12.6): readiness turns false, new matches are refused, running matches may finish within `SHUTDOWN_DRAIN_SECONDS` (proposed 15 min), and any left over are aborted with `server_shutdown`.
2. **Crashes or forced kills lose the running matches.**
   - Clients get close code 1006 or 4001 and try to reconnect.
   - The new process answers `MATCHMAKE_INVALID_ROOM_ID`, because the room is gone (§6.5). The decision comes from the server, not from a client timer.
   - Clients then show "The match was interrupted (server restarted). No result was recorded."
3. Nothing is persisted, and no result is recorded server-side (there's no database). The client may record "interrupted" locally [OWNER: D-O-13].

**What durable snapshots would need later**

| Need | Work |
|---|---|
| Engine | `toSnapshot()` / `fromSnapshot()` covering **every** private field. That includes announcements, `ranksPlayedThisDeal`, the last-play fields, `playsThisDeal`, the window state and `lastCapturer`. The H-6 deferral fields are only meaningful inside one command, so they're always clear at rest. Test it by snapshotting and restoring at **every** step of the golden-master matches and checking the fingerprint is unchanged. With a CSPRNG there is no RNG state to save; future decks are shuffled freshly after a restore. |
| Room | Seats (guestId, display name), phase, `eventSeq`, the event log tail, invite code, timer deadlines (re-armed with the **remaining** time, never extended; phase3/07 §8). |
| Storage | Write after each accepted command. The simplest option is an atomic file per room on a Docker volume (write to a temp file, then rename). Redis or Postgres come later. **The file holds hidden information** (hands, deck), so it must be protected (permissions, encryption at rest [OWNER]). |
| Identity on restore | Reclaim the seat with the guest token (§6.4), because old reconnection tokens are gone. |
| Alternative: replay a command log | Needs every deck's order recorded, because the engine can only inject the *first* deck order today. That means more engine change than a snapshot. |

### 7.3 Server-authoritative values

| Value | Derived by | Client may send? |
|---|---|---|
| Deck contents and order, first dealer | Engine with `CryptoRandomSource` | **Never** |
| Hands, table, captures, piles | Engine | Never |
| Scores, Missa/Derba/announcement points, tally, winner | Engine (`scoreAwarded`, `matchEnded`) | Never |
| Turn ownership | Engine `currentPlayer` | Never |
| Seat | Room (join order) | Never |
| Match result incl. forfeits | Room | Never |
| Rules (`RulesConfig`) | Server constant `RULESET_V1 = DEFAULT_RULES` (frozen), id `rulesetVersion: 1` | Never (client options are ignored) |
| Intents: card id, announced rank, leave | — | **Yes** (validated) |

### 7.4 Why game data is not in the Schema [PROPOSED]

- Colyseus sends state patches on the `patchRate` tick and messages straight away. Splitting one game step across both channels lets a client receive "card played" before the hand-size patch, or the reverse.
- Keeping **all game data in one ordered message stream** (snapshot + events) removes that ordering problem.
- It also leaves a single redaction point.
- The Schema keeps the room-level public data that suits automatic sync: phase, seat display names, connection status and deadlines.
- **Alternative:** StateView for the private hand (M3-A). It works, but it adds a second channel to keep consistent and must be leak-audited.

---

## 8. Complete message protocol

`PROTOCOL_VERSION = 1`. Every room message handler is registered with `validate(zodSchema, handler)` (or `onMessage(type, schema, cb)`). **Sender identity always comes from the server's `client` object.**

**Common authorisation for room commands:**
- the sender holds a seat, looked up by `sessionId`;
- the sender's seat is connected;
- the phase allows that command:
  - `set_ready`: `Waiting`;
  - `play_card` / `announce`: `InProgress` or `Suspended`.

**Room limits:**
- `maxMessagesPerSecond = 15`. The default is Infinity. **Exceeding it disconnects the client with 4002** [FACT, §0.2], so it is set well above any legitimate rate as a flood guard only.
- A softer in-room token bucket (for example 5 commands per second) answers `RATE_LIMITED` instead.
- `maxPayload` is 4 KB (the WebSocket default).

### 8.1 Command sequencing and idempotency — **[REQUIRED]**

**Scope**
- Every client → server **command** carries `seq`: `set_ready`, `play_card` and `announce`.
- `resync` is a read and is not sequenced.
- The counter belongs to the **seat**, not to the transport. It runs from 1 when the seat is created in `onJoin` and survives reconnects, because the seat survives them. A new seat (after a leave and a fresh join) starts again at 1.

**Server state per seat:**
- `lastSeq`: the highest **accepted** sequence number, starting at 0;
- `results: Map<seq, {fingerprint, result}>`.

**Definition.** A sequence number is **accepted** when it passes the sequence gate (step 3 below). The command is then evaluated exactly once, and **whatever the outcome — success or a rule rejection — that outcome is the seq's result, cached for good.** Because only `lastSeq + 1` can be accepted, the accepted numbers are always exactly 1…`lastSeq`, and each has one cached result.

**Processing order**, inside **one synchronous handler with no `await`**:

| Step | Check | Outcome | Cached? Consumes the seq? |
|---|---|---|---|
| 0 | Colyseus decodes, then `validate(zod)` | Malformed → Colyseus closes with 4002 ([VERIFY] the close code against 0.18.30 in an integration test) | No / No |
| 1 | Seat lookup by `sessionId` | No seat → ignore and log (there is nowhere to cache) | No / No |
| 2 | In-room rate limiter | `command_result{seq, ok:false, code:"RATE_LIMITED"}` | **No / No**: the client may retry the same seq |
| 3a | **`seq ≤ lastSeq`** (a retry) | Look up `results[seq]`. **If the fingerprint matches, resend the stored `command_result` object unchanged, byte for byte.** That includes a rejection: a retried `NOT_YOUR_TURN` is answered `NOT_YOUR_TURN` again, even if it has since become that player's turn. Nothing is re-executed, and no `match_events` are re-sent: lost events are recovered by the `eventSeq` gap rule (§6.3). | Already cached / — |
| 3b | `seq ≤ lastSeq` but the **fingerprint differs** (the same seq reused for another command) | `command_result{seq, ok:false, code:"SEQ_CONFLICT"}`. The original result stays authoritative. Logged as a client bug. | No / No |
| 3c | **`seq > lastSeq + 1`** (a gap) | `command_result{seq, ok:false, code:"SEQ_GAP", expectedSeq: lastSeq + 1}` | No / No |
| 3d | `seq === lastSeq + 1` | **Accept:** `lastSeq = seq` | — / **Yes** |
| 4 | Phase, authorisation, engine pre-validation (`canPlay`, `getAnnounceableRanks`), engine call | Success, or a rule rejection: `NOT_YOUR_TURN`, `CARD_NOT_IN_HAND`, `ILLEGAL_CARD`, `ANNOUNCE_NOT_ALLOWED`, `MATCH_NOT_ACTIVE`, `MATCH_ALREADY_STARTED`, `NOT_WAITING`. An unexpected engine exception becomes `INTERNAL_ERROR`, is logged, and the room aborts the match if its state can't be trusted [PROPOSED]. | **Yes**, the exact result object / Yes |
| 5 | Send | `command_result` to the sender, then `match_events` to every seat (projected), then `turn_options` to each seat | — |

**Rules for the cache**
- **Fingerprint** = `type + "|" + canonical JSON of the validated payload without seq`. For example, `play_card|{"cardId":17}`.
- **Retention:** every result for the seat's lifetime. A match is a few hundred commands per seat, at roughly 100 bytes each.
- **Hard cap:** `MAX_COMMANDS_PER_SEAT` [PROPOSED 2,000; VERIFY against the longest simulated match, × 2, in M2.1]. Beyond it, commands get `COMMAND_LIMIT`, which is neither cached nor consumed.
- The cache is in memory and dies with the room. That's consistent, since nothing survives a restart in v1 (§7.2).
- **The stored result is immutable**: a frozen object, serialised once and resent as is.

**Client rules [PROPOSED]**
- At most **one unacknowledged command** at a time. This keeps the synchronisation below trivial and matches turn-based play.
- On a timeout with no `command_result` (for example 5 s on the monotonic clock), **resend the identical command with the same seq**. The cache makes this safe.
- **`SEQ_GAP`:** a client bug or a lost connection. Send `resync`, take `yourLastSeq` from the snapshot, discard every pending command with `seq > yourLastSeq`, and continue from `yourLastSeq + 1`.
- `SEQ_CONFLICT` and `COMMAND_LIMIT` are client bugs: log them (without tokens), then `resync`.

**Reconnect synchronisation [REQUIRED]**
1. After `onReconnect`, the server sends `welcome{…, yourLastSeq}` and `match_snapshot{…, yourLastSeq}`. They are sent in that order on the new socket, before any other game message.
2. The client applies the snapshot. Then:
   - each pending command with **`seq ≤ yourLastSeq`** is resent unchanged, and receives its original cached result;
   - each pending command with **`seq > yourLastSeq`** was never processed. It is **discarded, not resent.** The player acts again from the fresh snapshot, and the next seq is `yourLastSeq + 1`.
3. Why discard rather than replay unprocessed commands: the intent was formed against an older view. Applying it silently after a reconnect could play a card the player no longer means. Resending a processed command, on the other hand, is free and exact.

**Why these guarantees hold**
- One WebSocket delivers messages in order, and Colyseus processes one client's messages in arrival order. Gaps therefore come only from a lost connection or a client bug.
- The handler is synchronous, so a gate check and its acceptance can't interleave with another message.

### 8.2 HTTP (client → server)

| Name | Method / path | Payload schema | Validation | Authorisation | Response |
|---|---|---|---|---|---|
| Issue guest | `POST /api/v1/guest` | `{clientVersion: string ≤ 32, platform: "android" \| "editor"}` | zod; rate limit per IP | none | `200 {guestId, token, expiresAt}`; `429 RATE_LIMITED` |
| Refresh guest | `POST /api/v1/guest/refresh` | `{}` | token valid (not revoked; expired up to 7 days ago is allowed) | Bearer guest token | `200 {guestId, token, expiresAt}`; `401 AUTH_INVALID` |
| Join token [PROPOSED, §4.1; single use, §4.6] | `POST /api/v1/session` | `{}` | guest token valid (a join token here → `AUTH_INVALID`); rate limit per guest and global | Bearer **guest** token | `200 {joinToken, expiresInSeconds}` (signed with the per-process key); `401 AUTH_INVALID` / `AUTH_EXPIRED`; `429 RATE_LIMITED`; `503 TEMPORARILY_UNAVAILABLE` when the consumption store is at its cap (§4.6.6) |
| Resolve invite | `POST /api/v1/private-rooms/resolve` | `{code: /^[2-9A-HJ-NP-Z]{6}$/i}` | zod; rate limit per guest and per IP | Bearer guest token | `200 {roomId}`; `404 INVITE_INVALID` (identical for unknown, expired, used or full) |
| Liveness | `GET /healthz` | — | — | none | `200 {ok:true}` |
| Readiness | `GET /readyz` | — | — | none (internal; the proxy may block it externally) | `200 {ready, rooms, draining, version}`; `503` while draining or misconfigured |

The template routes `/hi`, `/api/hello` and the `my_room` room are removed in M2 [PROPOSED].

### 8.3 Matchmaking calls (client → server, via the SDK)

| Call | Options payload (zod) | Validation in `onAuth` / `onCreate` / `onJoin` | Authorisation | Response / event |
|---|---|---|---|---|
| `joinOrCreate("ronda_1v1", …)` | `{protocolVersion: int, displayName: string ≤ 32, visibility: "public"}` | protocol version equal, else `UPDATE_REQUIRED`; name sanitised; not draining, else `SERVER_DRAINING` | valid, **unconsumed** join token, consumed atomically in `onAuth` (§4.6); atomic guest reservation (§3.5) | **D15:** joins the oldest eligible public waiting room with a free seat (created earliest, by `creationSeq`; D15-a); if there is none, it creates one. The final seat is atomic, and a lost race retries (§5.1). Seat reservation → `welcome` (seat Not Ready; existing seats reset, D1-a) |
| `create("ronda_1v1", …)` | `{protocolVersion, displayName, visibility: "private"}` | as above; private-room creation rate limit per guest (for example 5 per 10 min) | as above (join token consumed once; `create` has no internal retry) | `welcome{inviteCode}` |
| `joinById(roomId, …)` | `{protocolVersion, displayName, inviteCode: string}` | the room is private and `Waiting`; code matches; a seat is free | as above (join token consumed once) | `welcome`. The match starts when every seat is Ready (D1). |
| `reconnect(roomId:reconnectionToken)` | — | Colyseus checks the room-scoped token against the pending hold (§6.5) | possession of the reconnection token | `onReconnect` → `welcome{yourLastSeq}` + `match_snapshot`; or `MATCHMAKE_EXPIRED` / `MATCHMAKE_INVALID_ROOM_ID` |
| `room.leave()` (consented) | — | — | seated | Waiting: seat and reservation freed; the others return to waiting, reset to Not Ready (D1, D1-a); a public room becomes matchable again (D15). Match: forfeit (`match_finished` to the other seat) |

**Join error codes** (`ServerError` code + text key): `AUTH_REQUIRED`, `AUTH_INVALID`, `AUTH_EXPIRED`, **`JOIN_TOKEN_CONSUMED`** (§4.6.4), `UPDATE_REQUIRED`, `ALREADY_IN_MATCH` (no room id), `INVITE_INVALID`, `ROOM_NOT_JOINABLE`, `SERVER_DRAINING`, `RATE_LIMITED`.

**[REQUIRED] Numeric codes (IR14).** Colyseus replaces a non-numeric matchmaking error code with 523 `MATCHMAKE_UNHANDLED` [FACT, §0.2]. So each code above is thrown as `ServerError(<numeric code>, "<SYMBOLIC_NAME>")`, and clients match on the number.
- Proposed range: 450–469, inside 400–599, so the HTTP status is a 4xx rather than 500, and it collides with no Colyseus matchmaking code (520–526) [PROPOSED values].
- [VERIFY] how the C# SDK surfaces `code` and `error`.
- *This also applies to every join error code above; revisions 1–5 did not specify it.*

### 8.4 Room messages, client → server

| Name | Payload schema | Validation | Authorisation | Server effect | Response / event |
|---|---|---|---|---|---|
| `set_ready` **[APPROVED D1, D1-a, TR13]** | `{seq: int ≥ 1, ready: boolean, rosterVersion: int ≥ 1}`: `rosterVersion` is **required** (TR13) | zod; sequence gate (§8.1); phase; **`rosterVersion` different from the room's current version → `ROSTER_CHANGED`, nothing changed** (R-D1.11) | common + `phase = Waiting` (else `MATCH_ALREADY_STARTED` / `NOT_WAITING`) | Sets the sender's own `seat.ready` (Ready or cancel), then evaluates `canStart` in the same handler (§3.4). Roster changes reset every seat to Not Ready (D1-a); they are not caused by `set_ready`. | sender: `command_result{seq, ok}`, or `command_result{seq, ok:false, code:"ROSTER_CHANGED", roster:{rosterVersion, seats[]}}`; everyone: Schema `seats[].ready` and `rosterVersion`; if it starts: `match_snapshot` + `match_events` to each seat |
| `play_card` | `{seq: int ≥ 1, cardId: int 0..39}` | zod; sequence gate; `cardFromId(cardId)`; `game.canPlay(seat, card)` (turn, card held, must-capture). **Pre-validate; never pass untyped data to the engine**; catch any `IllegalActionError`. | common + the sender's seat is `currentPlayer` | `game.playCard` → engine events | sender: `command_result{seq, ok}`; every seat: `match_events` (projected); then `turn_options` to each seat |
| `announce` | `{seq, rank: 1..7 \| 10..12}` | zod; sequence gate; `rank ∈ game.getAnnounceableRanks(seat)` | common (turn not required: the window is open to both, matching C#) | `game.announce` → sealed | **sender only**: `command_result{seq, ok, sealed:{rank, kind:"ronda"\|"tringla"}}`. The other seat gets nothing until `announcementsResolved`. |
| `resync` | `{lastEventSeq: int ≥ 0}` | zod; at most 1 per 2 s (extra ones are ignored) | seated (connected) | none (not sequenced) | `match_snapshot` (sender), including `yourLastSeq` |

Commands are **not** accepted for: score, deck, hand, seat, turn, capture list, result, timestamps, rules, or another seat's ready flag.

**`command_result` codes:**

| Code | Kind | Cached under its seq? |
|---|---|---|
| `NOT_YOUR_TURN`, `CARD_NOT_IN_HAND`, `ILLEGAL_CARD` (must-capture), `ANNOUNCE_NOT_ALLOWED`, `MATCH_NOT_ACTIVE`, `MATCH_ALREADY_STARTED`, `NOT_WAITING`, `ROSTER_CHANGED` (TR13; carries `roster`), `INTERNAL_ERROR` | Rule or state rejection of an accepted seq | **Yes** |
| `SEQ_GAP` (with `expectedSeq`), `SEQ_CONFLICT`, `RATE_LIMITED`, `COMMAND_LIMIT` | The sequence gate or a limiter; the seq is not accepted | No |

`STALE_SEQ` from revision 1 is removed: every `seq ≤ lastSeq` now has a cached result to return (§8.1).

A malformed payload fails `validate()`. Colyseus then disconnects the client with 4002, which is acceptable: a real client never sends one. That behaviour is the M3-A [FACT]; [VERIFY] the close code against 0.18.30 in an integration test.

### 8.5 Room messages, server → client

| Name | Recipient | Payload | Sent when |
|---|---|---|---|
| `welcome` | joining seat | `{protocolVersion, rulesetVersion, roomId, yourSeat, seatCount, visibility, phase, yourLastSeq, inviteCode?}`. `inviteCode` goes only to the private room's seated members. | after join or reconnect, first message on the socket |
| `match_snapshot` | one seat | `{eventSeq, yourLastSeq, phase, yourSeat, dealer, currentPlayer, deckRound, dealNumber, scores[], pileCounts[], stockCount, table[cardId], yourHand[cardId], handCounts[], announceWindowOpen, yourSealedAnnouncements[{rank, kind}], seats[{displayName, connected, graceRemainingMs?}], legalCardIds[], announceableRanks[], capturePreviews{cardId: cardId[]}, result?}` | match start, reconnect, `resync` |
| `match_events` | one seat | `{fromSeq, toSeq, events: ProjectedEvent[]}` (§9.2) | after every command or room action that produced engine events |
| `turn_options` | one seat | `{eventSeq, legalCardIds[], announceableRanks[], capturePreviews{}}` (server-computed, so the client needs no rules) | after every `match_events` batch |
| `command_result` | sender | `{seq, ok, code?, expectedSeq?, sealed?, roster?}`. `roster` = `{rosterVersion, seats[]}`, only with `ROSTER_CHANGED`. **For an accepted seq, a retry receives this exact stored object** (§8.1). | every command |
| `presence` | all seats | `{seat, status: "connected" \| "reconnecting" \| "left", graceRemainingMs?}`. A **duration** computed at send time, never an absolute deadline (§6.5). | join, drop, reconnect, leave |
| `match_finished` | all seats | `{reason: "normal" \| "forfeit_disconnect" \| "forfeit_left" \| "abandoned" \| "server_shutdown", winnerSeat: int \| -1, scores[], finalEventSeq}`. `"forfeit_timeout"` is added only if D3 is approved. | end of match (any path) |
| `matchmaking_timeout` | waiting seats | `{}` | waiting TTL expired |
| `ready_timeout` | removed seats | `{}`. Only if D11 adopts a ready timeout. | ready timeout expired |
| `turn_deadline` | all seats | `{seat, remainingMs}`. **Only if D3 is approved** (§6.6). | each `turnStarted` |
| `server_notice` | all | `{code: "DRAINING" \| "SHUTDOWN_IMMINENT", remainingMs?}` | drain / shutdown |

`capturePreviews` exists because `GameController` today calls `PreviewCaptures` locally. Online, the server computes the previews, so the client needs no rules engine, configuration or wrap setting.

**Public Schema state (`RondaRoomState`)**, all fields public by definition:
- `phase`
- `visibility`
- `seatCount`
- `seats: ArraySchema<{displayName, connected, ready}>`
- `rosterVersion` (server-authoritative; incremented on every join or departure before the start; **[APPROVED] TR13**, R-D1.11)
- `rulesetVersion`

**No card, hand, deck, score, guestId, token or deadline fields.** A unit test enforces this (§14). `ready` is public by nature: every player must see who is Ready (D1).

---

## 9. Public / private data classification

### 9.1 Classification

| Data | Class | Delivered via |
|---|---|---|
| Phase, visibility, seat count, seat display names, connection status, **Ready flags (D1)**, remaining grace (as a duration) | **Public** | Schema (no durations) + `presence` |
| Dealer, current player, deck round, deal number, scores, pile counts, stock count, hand counts, table cards, played cards, captured cards, resolved announcements, tally leftovers, result | **Public game data** | `match_events` / `match_snapshot` (each seat's copy contains the same public data) |
| Own hand; own sealed announcements; own legal cards, announceable ranks and capture previews; **own cached command results** (they can contain `sealed`) and own `yourLastSeq` | **Private to that seat** | `match_snapshot` / `turn_options` / `command_result` via `client.send`. Cached results are looked up by the **sender's** seat, so a replay can only reach their owner. |
| Invite code | Private to the room's seated members | `welcome` |
| Opponent hand; stock order; RNG state; sealed opponent announcements; guestIds; guest tokens; reconnection tokens; IPs; raw engine events | **Server-only** | never sent |

### 9.2 Event projection (`projectEvent(seat, e)`) [PROPOSED]

| Engine event | Projection for `seat` |
|---|---|
| `deckStarted` | unchanged |
| `dealStarted{dealNumber, hands[2], stockRemaining}` | **`{type:"dealStarted", dealNumber, yourHand: hands[seat] (ids), handCounts: hands.map(h => h.length), stockRemaining}`**. The other hand **never** leaves this function. |
| `turnStarted`, `cardPlayed`, `announcementsResolved`, `scoreAwarded`, `deckTallied`, `matchEnded` | unchanged except Card → `cardId` (all data is public once it happens) |
| *(no engine event)* `announce` accepted | private `command_result.sealed` to the announcer only |

- The projection is written as an **exhaustive `switch` on `event.type`**, so TypeScript fails the build if a new engine event type is added without a projection rule.
- Each output is built field by field. Nothing is spread (`{...e}` is forbidden), so new engine fields can't leak silently.

### 9.3 How Colyseus delivers private messages

- `client.send(type, payload)` writes **only to that client's WebSocket** [FACT: `Room.send(client, …)` / `Client.send`].
- `broadcast(…)` is **never** used for game data. It's allowed only for `presence`, `match_finished` and `server_notice`, and a lint rule or code review checks this.
- The room sends per seat in a loop: `for each seated client → client.send("match_events", projectBatch(seat.index, batch))`.
- A disconnected seat gets nothing; it catches up through the snapshot on reconnect.
- On reconnect, Colyseus reuses the same `client` identity (`sessionId`, `userData`), and the room looks up the seat by `sessionId`, never by anything in the payload.

### 9.4 Tests that prove player A cannot obtain player B's hand

These are planned; §14 lists them with the rest.

1. **Projection unit tests.**
   - For every event type, `projectEvent(1, e)` contains none of seat 0's private card ids.
   - `dealStarted` exposes `handCounts` only for the other seat.
   - A generic walker asserts that every key of every projected object is on an allow-list per event type.
2. **Exhaustiveness.** A type-level test (`never` default) plus a runtime test that runs every `GameEvent["type"]` through the projection.
3. **Reveal-order property test.** Over 40 full engine matches (seeds 1–40, SimpleAi players), each seat's received stream is checked: every card id that appears for seat B **in any field** must be in B's own hand at that point, or have been publicly revealed already (played, on the table, captured, a tally leftover, or in a resolved announcement's rank only). The deck order and A's unplayed cards must never appear.
4. **Integration (`@colyseus/testing`, two real SDK clients).**
   - Both clients record **every raw message and every decoded state patch**.
   - At each step, the server-side truth (`room.game.getHand(0)`, available only in tests) is compared to everything client B has received.
   - It repeats after reconnecting, after `resync`, after command retries (cached-result replays), during `Suspended`, during the Ready phase, at the match end, and with `match_snapshot` built for seat B.
5. **Schema guard.** A reflection test fails if any field in `RondaRoomState` is card-, hand-, deck-, score-, token- or guestId-typed or named.
6. **Log guard.** Run a full match, including a drop, a reconnect, a rejected join and a failed reconnect. Capture the logger output, the Colyseus/Express console output and the error-report scrubber's output. Assert that none of the following appears (§4.4):
   - a JWT pattern (`eyJ`);
   - a reconnection token or `_authToken`;
   - a raw guestId;
   - a URL with a query string;
   - a card id list.

---

## 10. Security threat analysis

| # | Threat | Likelihood / impact | Mitigation [PROPOSED] | Residual risk |
|---|---|---|---|---|
| T1 | Reading the opponent's hand | M / H | Projection-only delivery; Schema has no game data; tests §9.4 | A projection bug: covered by exhaustive and property tests |
| T2 | **Predicting the deck from the RNG** | M / H | `CryptoRandomSource` (`crypto.randomInt`) in production. `DotNetRandom` and `firstDeckOrder` only in tests or behind a test-only flag that is never read from client input. A startup assertion: `NODE_ENV=production` ⇒ CSPRNG. | — |
| T3 | Forged commands, playing another seat | M / H | Seat from `sessionId`; seat ↔ guestId binding; payloads carry no identity | — |
| T4 | Out-of-turn, illegal or duplicate plays | H / M | `canPlay` before `playCard`; sequence gate with cached results, so a retry is never re-executed (§8.1); rejections logged with codes | — |
| T5 | Self-match (one guest, two sockets), or two matches at once | M / M | Atomic process-wide guest reservation in `onJoin` (§3.5) | Two *different* guests on one device (Sybil): unavoidable in casual play |
| T6 | JWT forgery or algorithm confusion | L / H | HS256 pinned; `iss`/`aud`/`exp`/`kid` checks; secret ≥ 32 bytes from secrets; key rotation | Secret leak → rotate `kid` |
| T7 | **Tokens in URLs logged** (Cloudflare, proxy access and error logs, app logs) | H / M | The sink-by-sink requirements in §4.4 (L1–L4); a short-lived join token instead of the guest token in the URL [PROPOSED]. **If adopted, it is single use: the logged URL copy is always already consumed (§4.6)**; log guard test | nginx-style error logs can't drop the query, so they must be treated as sensitive. A C# SDK difference [VERIFY]. |
| T8 | Reconnection token theft | L / H | WSS only; never logged; stored only through `ICredentialStore`; room-scoped; rotated; dies with the hold | A rooted device, or `PlayerPrefs` read from a backup until the Keystore evaluation is done (§4.5, D12) |
| T9 | Invite code enumeration | L / M | 1.07 × 10⁹ space; per-guest and per-IP rate limits; one response for every failure; single use; 10 min TTL | — |
| T10 | Room or guest flooding (DoS) | M / M | Rate limits on `/guest`, `create` and resolve; cap on rooms per process (for example 500); waiting TTLs; `maxMessagesPerSecond = 10`; `maxPayload` 4 KB; proxy connection limits | A volumetric DDoS needs the edge (Cloudflare) [OWNER] |
| T11 | Monitor or playground exposed | M / H | Off unless `NODE_ENV !== "production"`; container forces production; readiness check | — |
| T12 | Spoofed `X-Forwarded-For` | M / L | `trust proxy` limited to the proxy's network | — |
| T13 | **Display-name injection** (TMP rich text `<color>`, `<sprite>`, very long names) | M / L | Server-side allow-list and no `<`/`>`; Unity name labels with `richText = false` | — |
| T14 | Version skew | M / M | `protocolVersion` checked in `onAuth`; `UPDATE_REQUIRED` | — |
| T15 | Stack traces in error replies | L / L | Production mode; `onUncaughtException` maps to generic codes | — |
| T16 | Supply chain | L / H | Exact version pins and a committed lockfile; `npm ci`; a pinned Unity SDK commit; licence check of the SDK's bundled libraries (M3-A §12) | — |
| T17 | Timing side channels (sealed announcements) | L / L | The opponent receives nothing on announce; no observable change in shared state | — |
| T18 | Server restart loses matches | M / M | Drain on planned restarts; clear client messaging | Crashes remain (§7.2) |
| T19 | **Join race:** the same guest seated twice through concurrent joins | M / M | Synchronous check-and-set reservation; compare-and-delete release; rollback on any `onJoin` failure; seatless `onDrop`/`onLeave` are no-ops (§3.5) | — |
| T20 | **Retry changes the outcome**: a resent command is re-executed against newer state | M / M | Exact cached result per accepted seq, rejections included; `SEQ_CONFLICT` when a seq is reused for another command (§8.1) | — |
| T21 | **Client clock manipulation**, to extend the grace or skip a valid reconnect | M / L | Grace judged only by the server's hold; durations instead of deadlines; the client always asks the server (§6.5) | — |
| T22 | **Credential leak via error reporting or diagnostics** (crash reports, breadcrumbs, heap snapshots, `docker inspect`, logcat) | M / H | §4.4 rows L5–L7: scrubber with tests; no automatic dumps; secrets as files; no token logging in Unity | Third-party processors [OWNER] D13 |
| T23 | **A ready-check stall**: a player who never readies holds a full public room | M / L | Waiting TTL; ready timeout [OWNER] D11 | Until D11 is decided |
| T24 | **Outdated Ready**: a Ready issued for an earlier roster marks a player Ready against an opponent they haven't confirmed, whether through a network delay, a retry or a buggy client | M / M | `rosterVersion` check with no state change on rejection; cached `ROSTER_CHANGED`; no automatic re-send by the client (TR13, R-D1.11) | — |
| T26 | **Join-token replay**: a join token reused from a log, a URL, a captured request or a duplicate client call | H / M | **Single use (§4.6):**<ul><li>atomic `jti` consumption in `onAuth`, so exactly one request wins;</li><li>a per-process signing key, so earlier processes' tokens are invalid after a restart;</li><li>a lifetime of at most 10 min;</li><li>the client fetches one token per call.</li></ul> | First-use theft before the owner uses it (LIM-4). Single process only (LIM-3). |
| T27 | **Consumption-store exhaustion**: flooding `/session` to grow the store or force eviction | M / L | Per-guest and global issuance limits; a hard cap that refuses issuance instead of evicting (fail closed); pruning at expiry (§4.6.6) | Issuance may be unavailable under an extreme flood (LIM-7) |
| T25 | **Queue-order manipulation**: a client trying to jump the queue or starve old rooms | L / L | The order uses one server-assigned key only (`creationSeq`), never client options or the wall clock; occupancy doesn't affect priority (D15-a) | — |

---

## 11. Unity integration design (no Unity changes in M2-A)

### 11.1 Assembly layout [PROPOSED]

```
Zellige.Core      (unchanged; noEngineReferences)  ← no networking, ever
Zellige.AI        (unchanged)
Zellige.Session   NEW, noEngineReferences: IMatchSession, view events, SeatMap
Zellige.Online    NEW: references Zellige.Session + Colyseus SDK; OnlineMatchSession,
                  ColyseusConnection, ProtocolDto, CommandSequencer (§8.1),
                  ICredentialStore (PlayerPrefs for development; Keystore evaluation, §4.5 / D12)
Zellige.Game      references Zellige.Session (+ Core, AI). It references Zellige.Online only
                  through a factory in the composition root (or Online is created by the Lobby).
```

- `Zellige.Core` and `Zellige.AI` gain no references.
- If the Online assembly is missing or disabled by a feature flag, Me vs Computer works the same.

### 11.2 Client networking abstraction

```csharp
// Zellige.Session (PROPOSED; illustrative, not code to commit)
public interface IMatchSession {
    event Action<IReadOnlyList<ViewEvent>> EventsReceived;   // seat-relative, already redacted
    event Action<MatchView> SnapshotReceived;
    event Action<SessionStatus> StatusChanged;               // Connecting, Lobby, Playing, Reconnecting, Finished, Failed
    event Action<LobbyView> LobbyChanged;                    // seats: name, connected, ready (D1); online only
    TurnOptions CurrentOptions { get; }                      // legal cards, announceable ranks, previews
    void SetReady(bool ready);                               // online: set_ready; LocalMatchSession: starts at once
    void PlayCard(int cardId);
    void AnnounceAll();
    void Leave();
}
```

| Implementation | Source of events |
|---|---|
| `LocalMatchSession` | Wraps today's `RondaGame` + `SimpleAi` and projects engine events into the **same** `ViewEvent`s, with the opponent's hand shown as a count. Offline behaviour and the golden master stay unchanged, because the engine and AI don't change. |
| `OnlineMatchSession` | Maps server `match_events` / `match_snapshot` / `turn_options` into `ViewEvent`s |

### 11.3 Presentation mapping

- **Seat-relative view.** `SeatMap { localSeat }` turns server seats into Me / Opponent. This replaces `GameScreen.HumanSeat` / `OpponentSeat` as constants, and the names come from `seats[].displayName`.
- **Hidden cards (required `GameScreen` change).**
  - `PlayDeal` currently creates views for both hands keyed by `Card` (`GameScreen.cs:331-350`).
  - Online, the opponent's cards are unknown. The screen must create **anonymous face-down slots** from `handCounts` and, on an opponent `cardPlayed`, **take one slot and assign the revealed card** before animating.
  - Offline uses the same path, which removes the only place where the UI holds opponent card identities.
- **Input gating.** Cards are clickable only if `cardId ∈ CurrentOptions.legalCardIds`, and the preview comes from `capturePreviews`. `GameController` stops calling `RondaGame` directly and calls `IMatchSession`.
- **Pacing.** The server doesn't wait for animations. The client queues `ViewEvent`s and animates them in order, and accepts input only once the queue is empty **and** `turn_options` says it is the local player's turn.
- **Results.** Online history entries are written **only** from `match_finished` [OWNER: D-O-13]. A forfeit or interrupted match is shown with its reason.
- **Pre-match lobby (D1, D1-a).**
  - It shows each seat's name and Ready state from the Schema, and a Ready / Not Ready toggle that calls `SetReady` (with the `rosterVersion` of the roster it is showing; TR13). Ready can be cancelled until the match starts.
  - On `ROSTER_CHANGED`, the lobby applies the attached roster if it is newer, shows "The players changed: check and press Ready again", and **never re-sends Ready by itself** (R-D1.11).
  - When an opponent joins or leaves, the server resets everyone to Not Ready. The lobby shows that explicitly, for example "Opponent changed: press Ready again".
  - The toggle is disabled outside `Waiting`.
  - The UI never starts the match itself. It switches to the table **only** on `match_snapshot`.
  - Offline, `LocalMatchSession.SetReady` starts at once, so Me vs Computer gains no extra step.

### 11.4 Online session lifecycle (client)

```mermaid
stateDiagram-v2
  [*] --> EnsureIdentity
  EnsureIdentity --> Matchmaking: token ok
  EnsureIdentity --> Failed: offline or 429 (offer "Play Nadia")
  EnsureIdentity --> Reconnecting: stored reconnection value (tried once, no clock check)
  Matchmaking --> Lobby: joined (welcome, seat Not Ready)
  Lobby --> Lobby: SetReady toggles, opponent joins or leaves (Schema seats[])
  Lobby --> Playing: match_snapshot (server started the match, all Ready)
  Lobby --> Ended: cancel, matchmaking_timeout or ready_timeout
  Playing --> Reconnecting: SDK OnDrop
  Reconnecting --> Playing: OnReconnect, then snapshot
  Reconnecting --> Ended: server answers MATCHMAKE_EXPIRED or MATCHMAKE_INVALID_ROOM_ID
  Playing --> Ended: match_finished
  Ended --> [*]
```

- **Join tokens in the lifecycle (§4.6.5):** `Matchmaking` always starts by fetching a fresh, single-use join token with the guest credential. Any `Matchmaking` failure discards it.
- `JOIN_TOKEN_CONSUMED`, `AUTH_EXPIRED` and `AUTH_INVALID` all lead to one new token and a bounded retry.
- `Reconnecting` needs no join token, because `reconnect()` doesn't call `onAuth` [FACT].

### 11.5 Reconnection handling (client)

This follows the requirements in §6.5; the server decides, and the client never consults its clock.

- Use the SDK's automatic reconnection (documented defaults: `MaxRetries` 15, `MaxDelay` 5000 ms; M3-A [FACT]).
- Show a "Reconnecting… 0:42" banner counted down on the **monotonic** clock from the last `graceRemainingMs`. It is for display only.
- Persist `room.ReconnectionToken` through `ICredentialStore` after every join or reconnect, with **no timestamp**.
- **Resume after an app restart:** if a stored value exists, call `client.Reconnect(token)` once, **whatever the elapsed time**, and act on the server's answer.
  - Clear the value on `match_finished`, `MATCHMAKE_EXPIRED`, `MATCHMAKE_INVALID_ROOM_ID` or close 4003.
  - Keep it on a plain network error, and retry (§6.5).
- After a successful reconnect, run the command synchronisation in §8.1 (resend `seq ≤ yourLastSeq`, discard the rest).
- Treat Android `OnApplicationPause(true)` as a likely drop. On resume, wait briefly for the SDK, then fall back to the manual reconnect.

### 11.6 Android IL2CPP and stripping

| Concern | Plan |
|---|---|
| The SDK's reflection-based serializers (Schema decoding, message deserialization) | Generate the Schema C# classes with `schema-codegen`; add `Assets/link.xml` preserving the Colyseus SDK assemblies and `Zellige.Online`; add `[Preserve]` on DTOs. **Receive messages as dictionaries and map them by hand**, avoiding generic `OnMessage<T>` with value-type generics that IL2CPP may not have compiled ahead of time [VERIFY in a device spike]. |
| Stripping level | No Android entry exists, so Unity's default applies. Test the release build at the shipping level; don't lower it as a workaround without approval. |
| Internet permission | `ForceInternetPermission: 0` today. Set "Internet Access = Require" (a project-setting change, needs approval) [VERIFY that the SDK's socket stack triggers Unity's automatic permission]. |
| Cleartext | Production is WSS only. LAN development over `ws://` may need an Android network-security config. Keep it development-only. |
| Main thread | SDK callbacks are expected on the main thread via `SynchronizationContext` [VERIFY]. The session layer enqueues into an inbox that `Update()` drains anyway. |
| Version pin | `io.colyseus.sdk` pinned to a **commit hash** of the `upm` branch matching server 0.18.x. Regenerate the Schema classes on every Schema change. |
| C# SDK token in the URL | [VERIFY] whether it appends `_authToken` to the WebSocket URL (as the JS SDK does). That affects logging only. |

### 11.7 Offline gameplay

- No network call at startup.
- Online code runs only behind the 1 vs 1 / Private room entry points, behind a feature flag.
- Me vs Computer must pass in airplane mode in every Unity milestone.
- The golden master and all existing EditMode/PlayMode tests must stay green.

### 11.8 2v2 accommodation

| Area | How it stays open for 2v2 |
|---|---|
| Room | `RondaRoom` is parameterised by `{mode, seatCount, teamOf(seat)}` |
| Ready check (D1, D1-a) | `canStart` and the roster-change reset are defined over `seatCount` seats, so four seats need no new logic. A leave puts the remaining three back to waiting, all Not Ready. |
| Matchmaking (D15) | The same oldest-first rule and atomic final seat apply with `maxClients = 4`. A room stays a candidate until all four seats are filled. |
| Guest reservation and seq | Both are per seat and per guest, so they are independent of the seat count. |
| Protocol | Uses `seatCount`, `handCounts[]`, `seats[]` and `yourSeat`, never a singular "opponent" |
| Unity | `SeatMap` supports four relative positions |
| Not done | The **engine is 2-seat** (`PLAYER_COUNT = 2`). 2v2 needs the D-O-10 rules decisions, a 4-seat engine in **both** C# and TS, and a protocol bump to v2 (team scores). |

---

## 12. Deployment design (OCI, Docker Compose)

Docker is **not** assumed on the Windows development machine. Images are built on the ARM64 VM or in CI.

### 12.0 Deployment facts and unresolved assumptions

**Nothing about the OCI VM, its network or its proxy was inspected** in this session; neither repository records it (§0.3). The design below is written to work under any of the possibilities listed. Each [ASSUMPTION] must be confirmed by the owner before M2.9 (decision D9).

| # | Item | Status | Source / how to confirm | What depends on it |
|---|---|---|---|---|
| F1 | Production runs on an Oracle Cloud **Ubuntu VM, ARM64**, with **Docker Compose** | **Stated by the owner** (M2-A brief); not inspected | `uname -m`, `lsb_release -a`, `docker compose version` on the VM | Image architecture (`linux/arm64`), §12.1 |
| F2 | Domain `ronda.tahableu.me`; Node.js 24; Colyseus 0.18.x | **Stated by the owner**; Colyseus versions also [FACT] in `node_modules` (§0.1) | — | §12.3–12.4 |
| F3 | Production goes through the **existing** OCI Docker Compose infrastructure | **Stated by the owner** | — | §12.2 |
| A1 | An existing reverse-proxy container terminates TLS for the stack, and new services join its Compose network | [ASSUMPTION] | `docker ps`, `docker network ls`, the existing `compose.yaml` | `networks: [proxy]`, `expose` instead of `ports` |
| A2 | The proxy's Compose network name (written as `proxy` here) | [ASSUMPTION], placeholder | `docker network inspect` | §12.2 |
| A3 | Whether **Cloudflare** proxies `tahableu.me`, and whether a **Cloudflare Tunnel** is used | [ASSUMPTION], unknown either way | DNS records (orange-cloud or not), `cloudflared` on the VM | TLS mode (§12.4), log sinks (§4.4 L2), `trust proxy` CIDR, the real client IP header |
| A4 | The proxy software (nginx, Caddy, Traefik or other) and its log configuration | [ASSUMPTION], unknown | The proxy's image and config | Access/error-log redaction (§4.4 L3), WebSocket timeouts |
| A5 | The VM has headroom for one more Node process (CPU, RAM) | [ASSUMPTION] | `free -m`, `nproc`, current load | `mem_limit`, room cap |
| A6 | How the proxy obtains certificates (Let's Encrypt, a Cloudflare origin certificate, or other) | [ASSUMPTION] | The proxy config | §12.4 |
| A7 | An image registry and a CI provider exist, or the image is built on the VM | [ASSUMPTION], unknown | Owner | §12.1 |
| A8 | Ports 80/443 are the only published ports, and the OCI security list / firewall allows them | [ASSUMPTION] | OCI console, `ss -tlnp` | §12.3 |
| A9 | Where logs go beyond `docker logs` (any shipping or aggregation), and who can read them | [ASSUMPTION], unknown | Owner | §4.4 L3–L4, retention |
| A10 | Whether any error-reporting or monitoring service is in use | [ASSUMPTION], unknown (D13) | Owner | §4.4 L5 |

### 12.1 Image [PROPOSED; illustrative, no file created]

```dockerfile
# multi-arch base; the VM is ARM64
FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig*.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:24-bookworm-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/build ./build
COPY package.json ./
USER node
EXPOSE 2567
CMD ["node", "build/index.js"]
```

- Never `npm start`: it runs `tsx watch`.
- `node` runs as PID 1, and Colyseus registers its own SIGTERM handler. Compose `init: true` adds signal forwarding and zombie reaping.
- Build either:
  - (a) on the VM, with `docker compose build`; or
  - (b) in CI, with `docker buildx --platform linux/arm64`, pushing to a registry. **[OWNER]**: CI provider and registry.

### 12.2 Compose service [PROPOSED; adapt to the existing stack]

```yaml
services:
  zellige-server:
    image: <registry>/zellige-server:<git-sha>     # or build: .
    restart: unless-stopped
    init: true
    environment:
      NODE_ENV: production
      PORT: "2567"
      RECONNECT_GRACE_SECONDS: "60"
      PROTOCOL_VERSION: "1"
      SHUTDOWN_DRAIN_SECONDS: "900"
      TRUST_PROXY: "<proxy network CIDR>"
      LOG_LEVEL: info
    secrets: [guest_token_secret, log_hash_secret]
    expose: ["2567"]                 # internal only: NOT "ports:"
    networks: [proxy]                # the existing reverse proxy's network
    stop_grace_period: 16m           # > SHUTDOWN_DRAIN_SECONDS (Compose default is only 10 s)
    healthcheck:
      test: ["CMD", "node", "-e", "fetch('http://127.0.0.1:2567/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
      interval: 15s
      timeout: 3s
      retries: 3
      start_period: 10s
    read_only: true
    tmpfs: ["/tmp"]
    mem_limit: 512m                  # adjust after measurement
    logging:
      driver: json-file
      options: { max-size: "10m", max-file: "5" }
secrets:
  guest_token_secret: { file: ./secrets/guest_token_secret }   # chmod 600, never committed
  log_hash_secret:    { file: ./secrets/log_hash_secret }
networks:
  proxy: { external: true }
```

**Only one replica.** Never `docker compose up --scale` this service: matchmaking, invite codes and the duplicate guard are per process.

### 12.3 Ports and the reverse proxy

| Requirement | Detail |
|---|---|
| Exposure | Only the proxy is published (80/443). Port 2567 is internal to the Compose network. If it must be published for debugging, bind it to `127.0.0.1:2567`. |
| Routing | `ronda.tahableu.me` → `http://zellige-server:2567` (both HTTP API and WebSocket on the same origin) |
| WebSocket | HTTP/1.1 upstream; `Upgrade` and `Connection: upgrade` forwarded; read/send timeout ≥ 1 h (server pings every 3 s, so idle sockets are rare) |
| Headers | `X-Forwarded-For`, `X-Forwarded-Proto` set by the proxy; the client's values are overwritten |
| **Access logs** | **Exclude query strings** (§4.4 L3). For nginx: `log_format zellige '$remote_addr [$time_local] "$request_method $uri" $status …'` |
| **Error logs** | They may contain the full request line with tokens (nginx does this for upstream errors). Root-only, short retention, never shipped unredacted (§4.4 L3) |
| Body size | ≤ 16 KB for `/api/v1/*` |
| Rate limits | A per-IP connection limit at the proxy as a first line; the app limits stay |

nginx example (only if the existing proxy is nginx) [VERIFY against the real proxy]:

```nginx
location / {
  proxy_pass http://zellige-server:2567;
  proxy_http_version 1.1;
  proxy_set_header Upgrade $http_upgrade;
  proxy_set_header Connection "upgrade";
  proxy_set_header Host $host;
  proxy_set_header X-Forwarded-For $remote_addr;
  proxy_set_header X-Forwarded-Proto $scheme;
  proxy_read_timeout 3600s;
  proxy_send_timeout 3600s;
  access_log /var/log/nginx/zellige.log zellige;
}
```

The equivalents are standard in Caddy (`reverse_proxy zellige-server:2567`, which handles WebSockets automatically) and in Traefik (labels on the service). **Which proxy exists is unknown [OWNER/VERIFY].**

### 12.4 TLS and WSS

- TLS 1.2+ terminates at the existing proxy (Let's Encrypt or a Cloudflare origin certificate), or at Cloudflare if `tahableu.me` is proxied there. With Cloudflare, use **Full (strict)** to the origin.
- Clients use **only** `wss://ronda.tahableu.me` and `https://ronda.tahableu.me/api/v1`. No `ws://` in release builds.
- HSTS on the hostname once it's stable.

### 12.5 Environment and secrets

| Variable | Secret? | Validated at boot |
|---|---|---|
| `GUEST_TOKEN_SECRET` (+ optional `GUEST_TOKEN_SECRET_PREVIOUS` for rotation) | **yes** (Compose secret file) | ≥ 32 bytes, else exit |
| *(no variable)* `JOIN_TOKEN_KEY` | yes, but **never configured**: generated at boot with `crypto.randomBytes(32)`, held in memory only (§4.6.1) | The boot check fails if a join key is supplied through the environment or a file. It must never be persisted or logged. |
| `LOG_HASH_SECRET` | yes | ≥ 16 bytes |
| `NODE_ENV=production` | no | must be set |
| `PORT`, `RECONNECT_GRACE_SECONDS`, `PROTOCOL_VERSION`, `SHUTDOWN_DRAIN_SECONDS`, `TRUST_PROXY`, `TOKENS_NOT_BEFORE`, `LOG_LEVEL` | no | type and range |

- `.env.*` files are already git-ignored (`.gitignore`) and today contain only a `SAMPLE` key.
- **Never** bake secrets into the image.

### 12.6 Graceful shutdown with drain [PROPOSED]

1. Docker sends SIGTERM. Colyseus `gracefullyShutdown` sets `/readyz` to 503 (`draining`) and `onAuth` rejects new joins with `SERVER_DRAINING`.
2. `RondaRoom.onBeforeShutdown()` is overridden:
   - `Waiting` rooms close immediately;
   - active matches get `server_notice{DRAINING, deadline}` and **continue**;
   - each room disposes when its match finishes.
3. At `SHUTDOWN_DRAIN_SECONDS`, the remaining rooms get `match_finished{reason:"server_shutdown", winnerSeat:-1}` and disconnect with 4001.
4. The process exits when the room count reaches 0. Compose `stop_grace_period` must be greater than the drain time, or Docker kills the process first.
5. [VERIFY] Whether the 0.18.30 matchmaker already refuses room creation while shutting down (`MatchMaker.mjs:236, 418-422` suggests creation may still be routed locally). The room-level drain check covers it either way.

### 12.7 Logging and basic observability

- **Logs:** structured JSON lines to stdout (Docker json-file rotation).
  - Fields: `ts`, `level`, `event`, `roomId`, `matchId`, `seat`, `guest` (hashed), `code`, `durationMs`.
  - Only those **allow-listed fields** are written, and a **redaction list** is enforced on top: `token`, `authorization`, `reconnectionToken`, `_authToken`, `options`, `url`, `headers`, `auth`, `hand`, `cards` (§4.4 L4).
  - `DEBUG` must be unset in production.
- **Events logged:** room created/disposed; join, leave and drop with close code; reconnect success or fail; match start/end with reason; command rejections with code; rate-limit hits; drain start/end.
- **Health:** `/healthz` for liveness; `/readyz` for readiness and counts (rooms, clients, matches in progress, draining). An external uptime check on `https://ronda.tahableu.me/healthz`.
- **Metrics (v1):** a periodic (60 s) log line with counts plus the event-loop delay p99 (`perf_hooks.monitorEventLoopDelay`). Prometheus later.

---

## 13. Ordered M2 implementation plan (small milestones)

Each milestone ends with:
- `npm.cmd test`, `npx.cmd tsc --noEmit -p tsconfig.json` and `npm.cmd run build`;
- the M1 golden master unchanged;
- no Unity changes unless stated.

| # | Milestone | Content | Acceptance |
|---|---|---|---|
| **M2.0** | Prerequisites | The owner commits M1 and the lockfile. Decisions needed before M2.3: D1-b, D1-c, D4 and D11, plus D14 (direct dependencies `zod` and `jsonwebtoken` with exact pins). D1, D1-a, D15, D15-a and TR13 are already approved. | Decisions recorded |
| **M2.1** | Protocol + projection (pure) | `src/protocol` (zod schemas, codes, `PROTOCOL_VERSION`); `src/projection` (`projectEvent`, `buildSnapshot`, `turnOptions`); `CryptoRandomSource`; **the `CommandLog` sequence gate and result cache as a pure module** (§8.1); measure the longest simulated match to size `MAX_COMMANDS_PER_SEAT` | Projection unit, exhaustiveness and reveal-order property tests (§9.4 items 1–3) pass on 40 seeded matches. `CommandLog` unit tests: retry returns the identical object, rejections included; gap; conflict; cap. |
| **M2.2** | Identity | `/api/v1/guest`, `/refresh`, `/session` (join token, if TR4 is adopted, **with single-use consumption, the per-process key, pruning and the store cap, §4.6**), static `onAuth` in the §4.6.3 order, numeric error codes (IR14), token rotation (`kid`), `TOKENS_NOT_BEFORE`, IP rate limiter, display-name sanitiser | Token tests (valid, expired, wrong alg/aud/iss/kid, a guest token used as a join token, revoked, rate-limited); **join-token identity tests JT-1 to JT-8 (§14)**; names with `<sprite>` rejected |
| **M2.3** | Room skeleton + matchmaking (D15, D15-a) + Ready (D1, D1-a, TR13) | `RondaRoom` registered as `ronda_1v1` with `filterBy(["visibility"]).sortBy({creationSeq: 1})` and a merged, assign-once `creationSeq` metadata; template `my_room` and routes removed; **`GuestRegistry` with atomic reservation** (§3.5); seats; **roster-change reset** and `rosterVersion`; **`set_ready` and the `canStart` start** (§3.4); explicit `lock()` at start; `onJoin` phase re-check; `welcome`/`snapshot`; Schema with public fields only | Integration tests:<ul><li>**join-token integration tests JI-1 to JI-8 (§14)**, if TR4 is adopted;</li><li>two clients → one room, seats 0/1, both Not Ready;</li><li>no start until both are Ready;</li><li>un-ready before the second Ready prevents the start;</li><li>a leave before the start returns the other player to waiting, and the room is matchable again;</li><li>**D1-a:** a join or a leave resets every remaining seat to Not Ready;</li><li>**TR13:** the tests T13-1 to T13-4 in §14;</li><li>**D15-a:** the tests Q-1 to Q-4 in §14;</li><li>**D15:** with three waiting rooms, a request joins the oldest; with none, one is created; a started room is never joined; a vacated seat is filled again;</li><li>**D15:** N concurrent requests for one final seat → exactly one gets it, and the others land elsewhere (retry);</li><li>concurrent requests with no room → one shared new room, not N rooms;</li><li>Ready after the start → `MATCH_ALREADY_STARTED`;</li><li>both snapshots differ only in the private fields;</li><li>same guest twice, concurrently → exactly one seat;</li><li>`onJoin` failure rollback;</li><li>registry invariant after every test;</li><li>Schema guard test.</li></ul> |
| **M2.4** | Gameplay commands | `play_card`, `announce`, `resync`; the sequence gate wired into the room; `command_result`, `turn_options`, event stream | <ul><li>A full match by two SDK bots ends with identical `match_finished` on both.</li><li>Illegal / out-of-turn cases.</li><li>**A retry of an accepted seq returns the stored result byte for byte**, including a rejected one after the state changed.</li><li>`SEQ_GAP`, `SEQ_CONFLICT`.</li><li>The **leak integration test** (§9.4 item 4).</li></ul> |
| **M2.5** | Disconnect / reconnect | `onDrop`/`allowReconnection(grace)`, presence with `graceRemainingMs`, forfeit in `onLeave`, both-disconnect abort, resume snapshot with `yourLastSeq`; seatless `onDrop`/`onLeave` no-ops | <ul><li>Reconnect at grace − 0.5 s and at + 0.5 s (with grace = 2 s in tests).</li><li>Reconnect after dispose → `MATCHMAKE_INVALID_ROOM_ID`.</li><li>A half-open old socket.</li><li>Both disconnect.</li><li>Drop during own and opponent turn.</li><li>Same seat, hand and `lastSeq` after reconnect.</li><li>Reconnect synchronisation (pending ≤ / > `yourLastSeq`).</li><li>Rejoin during a hold → `ALREADY_IN_MATCH`.</li></ul> |
| **M2.6** | Private rooms | `create` private, code registry, resolve endpoint, `joinById` with code re-check, TTL, unregistered at start | <ul><li>Code happy path.</li><li>A guest who leaves before the start, then a second guest joins with the same code.</li><li>Wrong / expired / started / full code → identical 404.</li><li>Public `joinOrCreate` never lands in a private room.</li><li>Enumeration rate limit.</li></ul> |
| **M2.7** | Turn timeout / AFK (**only if D3 is approved**) | Per the decision (§6.6) | Per the decision |
| **M2.8** | Operability | `/healthz`, `/readyz`, logger with allow-list and redaction, error-report scrubber (if D13 chooses a service), config validation (including `DEBUG` unset), drain shutdown, room cap, `maxMessagesPerSecond` | <ul><li>Log guard test (§9.4 item 6).</li><li>Scrubber tests.</li><li>SIGTERM drain test: a match finishes, a waiting room closes, the deadline aborts.</li></ul> |
| **M2.9** | Deployment | Deployment facts confirmed (§12.0, D9). Dockerfile, Compose snippet, proxy config for the real proxy (access **and** error logs, §4.4 L3), Cloudflare log settings if Cloudflare is used (L2), an arm64 image, staging smoke test with a Node bot client over `wss://` | <ul><li>Two bots finish a match through the production path.</li><li>`/healthz` monitored.</li><li>Proxy access and error logs, and Cloudflare logs if present, checked to hold no query strings or tokens.</li></ul> |
| **U-1** (Unity, separate approval) | Session seam | `Zellige.Session`, `LocalMatchSession`, seat-relative `GameScreen` with anonymous opponent slots | Me vs Computer identical (golden master, EditMode, PlayMode, manual); airplane-mode pass |
| **U-2** | SDK device spike | Pinned SDK, `link.xml`, Internet permission; an IL2CPP ARM64 APK joins a LAN or staging server, decodes state, receives messages on the main thread; **Keystore plugin spike** (§4.5) | Passes on a real phone; no stripping errors; Keystore evaluation recorded (D12) |
| **U-3** | Online 1v1 | `OnlineMatchSession`, guest identity, `ICredentialStore`, `CommandSequencer`, lobby with Ready, quick match UI, result | Two phones finish five matches on different networks. A logcat capture during a match holds no tokens. |
| **U-4** | Reconnection + private rooms UI | Banner (monotonic countdown), clock-free resume after app kill, share sheet, join by code | Device checklist: background 10 s / 90 s; airplane toggle; server drain; **device clock changed by ± 2 h** while disconnected |

---

## 14. Test strategy and acceptance criteria

| Layer | Tests | Tools |
|---|---|---|
| Engine (exists) | M1 suite: 234 tests including golden masters, .NET RNG references, immutability | mocha + tsx |
| Projection / protocol (pure) | <ul><li>Every event type; exhaustiveness; allow-listed keys.</li><li>Reveal-order property over 40 matches.</li><li>Snapshot = replayed events: applying a seat's events from the start gives the same view as its snapshot.</li><li>**`CommandLog`**: contiguous acceptance; identical replay object; gap; conflict; rate-limit not consumed; cap.</li></ul> | mocha |
| Identity | Signature, alg, aud (guest vs join), iss, exp, kid, not-before, deny list, refresh, rate limit, name sanitiser.<br>**Join-token replay protection (§4.6), unit level**, with a fake clock:<ol><li>**JT-1 replay:** a token accepted by one request is rejected with `JOIN_TOKEN_CONSUMED` when presented by any other request (a different context), and also after the first request has finished.</li><li>**JT-2 concurrent consumption:** N (for example 50) concurrent `onAuth` calls with one token and different contexts → exactly 1 success and N − 1 `JOIN_TOKEN_CONSUMED`; exactly one store entry.</li><li>**JT-3 same-request re-entry:** the same context presents the token twice (a `joinOrCreate` retry) → both accepted, still one entry.</li><li>**JT-4 expiration:** past `exp` + tolerance → `AUTH_EXPIRED`, nothing stored; a consumed token that later expires → `AUTH_EXPIRED`; the entry is pruned after expiry; a stubbed clock stepping back or forward keeps "rejected" and "stored" consistent.</li><li>**JT-5 malformed:** empty, non-JWT, 2 or 4 segments, bad base64url, over 2 KB, missing or ill-typed `sub`/`jti`/`exp`, `alg:"none"` → `AUTH_INVALID`; missing → `AUTH_REQUIRED`; nothing stored.</li><li>**JT-6 invalid:** wrong signature; RS256; wrong `iss`/`aud`; lifetime > 600 s; a deny-listed guest; **a guest token presented as a join token**; **a join token presented to `/session`, `/refresh` and `/resolve`**; **a token signed by a previous process key** → `AUTH_INVALID`; nothing stored.</li><li>**JT-7 rejection before consumption:** `UPDATE_REQUIRED`, `SERVER_DRAINING` and the `ALREADY_IN_MATCH` pre-check leave the token unconsumed.</li><li>**JT-8 store bounds:** at the cap, `/session` returns 503 and no live entry is evicted; the store holds no token or guest id.</li></ol> | mocha + `@colyseus/testing` HTTP |
| Identity + matchmaking integration (join token, if TR4 is adopted) | Real `@colyseus/sdk` clients over HTTP and WebSocket:<ol><li>**JI-1 replay:** after a successful `joinOrCreate`, the same token in a second `joinOrCreate`, `create` or `joinById` → `JOIN_TOKEN_CONSUMED`, with its numeric code; no room is created and no seat reserved.</li><li>**JI-2 concurrent consumption:** two or more SDK clients race `joinOrCreate` with one token → exactly one seat reservation; the others get `JOIN_TOKEN_CONSUMED`.</li><li>**JI-3 retry inside one request:** the oldest room's last seat is taken concurrently, forcing a `SeatReservationError` retry → the retrying request still succeeds with its single token.</li><li>**JI-4 expiration:** with a short lifetime configured for tests, an expired token → `AUTH_EXPIRED` → the client fetches a fresh token and succeeds.</li><li>**JI-5 failed-matchmaking recovery:** after consumption, (a) `onJoin` rejects (`ROOM_NOT_JOINABLE` / `INVITE_INVALID`), (b) the WebSocket is never opened (the reservation expires), (c) the HTTP response is aborted → in each case the client gets a fresh join token with its guest credential and the next attempt succeeds; no `ALREADY_IN_MATCH` ghost; registry invariant holds.</li><li>**JI-6 restart:** a token issued by a previous server instance → `AUTH_INVALID` → a fresh token succeeds.</li><li>**JI-7 URL copy:** the `_authToken` captured from the WebSocket URL of a successful join is rejected as `JOIN_TOKEN_CONSUMED` for any matchmaking call.</li><li>**JI-8 error codes:** every matchmaking rejection reaches the SDK with its numeric code and symbolic name, never 523 `MATCHMAKE_UNHANDLED`.</li></ol> | `@colyseus/testing` with real SDK clients |
| Room integration | <ul><li>Join and seating.</li><li>**Ready check:** start only when all are Ready and connected; un-ready race; leave-before-start; Ready after start; **roster-change reset (D1-a)**.</li><li>**Outdated Ready (TR13)**, the required tests:<ol><li>**T13-1:** a Ready using the previous `rosterVersion` is rejected with `ROSTER_CHANGED` after a **join**.</li><li>**T13-2:** a Ready using the previous `rosterVersion` is rejected with `ROSTER_CHANGED` after a **departure**.</li><li>**T13-3:** a valid Ready using the current `rosterVersion` succeeds (and starts the match when it is the last one needed).</li><li>**T13-4:** a rejected stale Ready changes **no** player's Ready status (all `seats[].ready` and `rosterVersion` are identical before and after), and doesn't start the match.</li></ol>Also: the rejection carries the current roster and version; a retry of the same seq returns the identical cached result; a newer-than-current version is rejected; a cancel with a stale version is rejected with no state change.</li><li>**Matchmaking (D15):** oldest-first selection; create when none; never a started room; vacated seats reusable; atomic final seat under concurrency; creation coalescing; private rooms never matched.</li><li>**Queue order (D15-a)**, the required tests:<ol><li>**Q-1:** rooms R1 (older) and R2 (newer) are waiting. R1 fills, then a player leaves R1, so a seat is available again. The next request joins **R1**: it kept its original priority.</li><li>**Q-2:** with R1 (older) and R2 (newer) both eligible, any number of requests always fill R1 before R2. A newer room never overtakes an older one, including after R2's occupancy changes.</li><li>**Q-3 (clock moves backwards):** with the clock stubbed in a test, room R2 is created after R1 but receives an **earlier** `createdAt`. Requests still fill **R1** first. The order follows `creationSeq`, and `createdAt` has no influence.</li><li>**Q-4 (assign once):** every listed room carries a unique `creationSeq`, strictly increasing in creation order. It is unchanged after joins, leaves, Ready toggles and vacated seats. The registered `sortBy` options contain `creationSeq` only (no `createdAt`).</li></ol>Also: rooms created in the same millisecond are ordered by `creationSeq`; the `visibility` filter still matches after `creationSeq` is added (the metadata merge); private and started rooms are never chosen.</li><li>**Atomic guest reservation:** concurrent same-guest joins; rollback; dispose sweep; registry invariant.</li><li>Lock across a drop: a stranger never enters a started room.</li><li>Commands, `seq` replay, rejections, full scripted match.</li><li>Leak test with raw-message capture.</li><li>Reconnect timing and errors; both-disconnect.</li><li>Private codes; waiting TTLs; drain shutdown.</li><li>Malformed payload → 4002; flood → 4002; `UPDATE_REQUIRED`.</li></ul> | `@colyseus/testing` with real `@colyseus/sdk` clients; grace and TTLs set by environment variables for speed |
| Determinism in rooms | A test-only room factory injects `DotNetRandom(seed)`, so that a room-driven match reproduces the engine's canonical event log (golden-master style) through the network layer | mocha |
| Security regressions | <ul><li>Schema guard.</li><li>Log guard (app, Colyseus and Express output, error scrubber).</li><li>Production-mode assertion: CSPRNG required, monitor off, `DEBUG` unset.</li><li>No `broadcast` of game data (code-search test).</li><li>No `await` inside the reservation and sequence-gate blocks (code review + a test that injects an async delay after them).</li></ul> | mocha |
| Load / capacity | N concurrent bot matches on the VM: RSS per room (including the command caches), CPU, event-loop p99 (no numbers assumed) | `@colyseus/loadtest` |
| Unity | <ul><li>EditMode: `SeatMap`, `ViewEvent` mapping, anonymous slots, `ICredentialStore`, **join-token handling (one fresh token per matchmaking call, never reused, bounded recovery, §4.6.5)**, **`CommandSequencer` (retry same seq; reconnect synchronisation)**, **clock-independent reconnect decision**.</li><li>PlayMode vs a local server.</li><li>Device checklist.</li></ul> | Unity Test Framework |

**M2 server acceptance (release gate):**
1. Every test layer above passes in CI.
2. Leak tests pass for both seats in every phase, the Ready phase included.
3. Two bots complete 100 matches through `wss://ronda.tahableu.me` staging with no errors.
4. Grace and forfeit behaviour matches §6, with the grace judged by the server only.
5. A SIGTERM during a match drains as specified.
6. No credential appears in any sink in §4.4 that was checked: the app, the proxy access and error logs, Cloudflare if present, and error reports if any.
7. The golden master is unchanged.
8. **Client production gate:** the Android Keystore evaluation is complete and D12 is decided (§4.5).

---

## 15. Decision register, recommendations, requirements and risks

### 15.1 Approved decisions

| ID | Decision | Approved | Where |
|---|---|---|---|
| **D1** | **Ready system / match startup.**<ul><li>Both players must explicitly press Ready before the server starts a 1v1 match.</li><li>Joining does not mark a player Ready.</li><li>Every required player must be connected and explicitly Ready before the start.</li><li>Ready can be cancelled before the start.</li><li>A leave before the start returns the remaining player to waiting.</li><li>The server authoritatively controls readiness and startup.</li><li>It must accommodate four players for 2v2.</li></ul> | **Yes, by the owner** (revision 2; confirmed in revision 3) | §3.4, §5, §8.4, §11.3 |
| **D1-a** | **Any roster change (join or leave) resets all remaining players' Ready statuses to Not Ready.** | **Yes, by the owner** (revision 3) | §3.4 (R-D1.8), §3.5, §5, §8.3–8.4 |
| **D15** | **Automatic matchmaking (1v1).**<ul><li>Search for the oldest eligible waiting room with an available seat; join it if one exists.</li><li>Otherwise create a new waiting room and join the player.</li><li>Never join a room after its match has started.</li><li>Vacated seats in waiting rooms become available again.</li><li>Seat allocation is atomic, so concurrent requests can't claim the same final seat.</li></ul> | **Yes, by the owner** (revision 3) | §5.1 (MM1–MM7), §3.2, §8.3 |
| **D15-a** | **Definition of the oldest waiting room.**<ul><li>It is determined by original room creation time.</li><li>A room keeps its original queue priority when a seat becomes available again.</li><li>It doesn't move to the back merely because occupancy changes.</li><li>Private and started rooms stay excluded.</li><li>The ordering is explicit and deterministic.</li></ul> | **Yes, by the owner** (revision 4) | §5.1 (MM2, MM5) |
| **TR13** | **Protection against outdated Ready commands.**<ul><li>A server-authoritative `rosterVersion` per waiting room, incremented on every roster change (joins and departures).</li><li>Every `set_ready` includes the client's version.</li><li>A differing version is rejected with a structured roster-changed error.</li><li>The updated roster and version are sent or exposed.</li><li>An outdated Ready never marks a player Ready for an unconfirmed roster.</li></ul> | **Yes, by the owner** (revision 4) | §3.4 (R-D1.10, R-D1.11), §8.4–8.5, §11.3 |

The confirmed product decisions from the M2-A brief also stand: 1v1 first with 2v2 accommodated; guest identity issued by the server; automatic matchmaking; private rooms with codes; 60 s reconnection grace; offline Me vs Computer independent; server authoritative; no DB or Redis initially; the existing OCI Docker Compose infrastructure.

### 15.2 Unresolved decisions [OWNER]

**None of these is approved.** The recommendation column is the architect's suggestion only.

| ID | Decision | Recommendation | Blocks |
|---|---|---|---|
| D1-b | Within D1: a start countdown during which Not Ready can cancel? | No countdown; start immediately | M2.3 |
| D1-c | Within D1: does a drop before the start keep the seat briefly? | No pre-start hold; a drop is a leave | M2.3 |
| D2 | Consented leave mid-match | Immediate forfeit (the alternative is autopilot, D-O-02) | M2.5 |
| **D3** | **Turn timer / AFK** (D-O-09). Without one, a connected idle player stalls the match forever. | **PROPOSAL only:** 30 s per turn; two consecutive automatic legal moves; forfeit on the third consecutive timeout; the counter resets on a manual move (§6.6). Open sub-points: the auto-move policy; D10. | M2.7 (the release needs *some* limit) |
| D4 | Waiting TTLs (public 120 s, private 10 min) and private room code length (6) | As proposed | M2.3 / M2.6 |
| D5 | Guest token lifetime (30 days, sliding) and the backup behaviour of the stored token | As proposed; exclude from backup | M2.2 / U-3 |
| D6 | Where results live (no DB): local client history only, from `match_finished`; are forfeits recorded? | Local only; record forfeits with their reason | U-3 |
| D7 | Restart policy: drain length (15 min) vs immediate | Drain | M2.8 |
| D8 | Privacy: logging hashed guest ids and IPs (D-O-14, GDPR / Law 09-08) | Hash ids; IPs not logged | M2.8 |
| D9 | Deployment facts: reverse proxy type, Compose network name, Cloudflare and/or Tunnel, certificates, image registry and CI, log destinations (§12.0, A1–A10) | Owner supplies the facts (M3-A §10.4 command list) | M2.9 |
| D10 | Reconnection while a turn timer is pending: pause vs keep running. Only relevant if D3 is approved. | Pause during grace | M2.5 / M2.7 |
| D11 | **Ready timeout** for a full room where a player never presses Ready | 60 s after the room fills; remove Not Ready seats (`ready_timeout`) | M2.3 |
| D12 | **Production credential storage on Android**, after the Keystore evaluation (§4.5) | Keystore-wrapped token if the evaluation passes; `PlayerPrefs` is not approved for production until then | U-3 release |
| D13 | Whether to use an error-reporting service (server and/or Unity), and which | Optional for v1; if one is used, the scrubber requirements in §4.4 L5 apply | M2.8 / U-3 |
| D14 | Approve `zod` and `jsonwebtoken` as direct dependencies with exact pins (today only transitive, §0.2) | Approve | M2.1 / M2.2 |

### 15.3 Technical recommendations (not approved; the architect's proposals)

These are design choices that the owner may accept or replace without changing any approved decision.

| # | Recommendation | Section |
|---|---|---|
| TR1 | One Node process, in-memory matchmaker and presence; never scaled out. D15's atomicity argument (MM7) relies on it. | §1, §12.2, §5.1 |
| TR2 | Public-only Schema; all game data through per-seat messages, with one projection function | §7.4, §9 |
| TR3 | HS256 guest JWT, 30 days, with `kid` rotation and `TOKENS_NOT_BEFORE` | §4.1 |
| TR4 | **A separate short-lived join token** for the SDK, so the long-lived guest token never enters a WebSocket URL. *Still not approved.* If adopted, the single-use replay protection IR13 is mandatory (§4.6). | §4.1, §4.4, §4.6 |
| TR5 | `CryptoRandomSource` in production; `DotNetRandom` only in tests | §2, T2 |
| TR6 | HTTP invite resolve + `joinById` with a code re-check (upgrade path: `reserveSeatFor`) | §5.2 |
| TR7 | No persistence in v1; drain on planned restarts | §7.2, §12.6 |
| TR8 | Server-computed `turn_options` and capture previews, so the client needs no rules engine | §8.5 |
| TR9 | One unacknowledged command at a time on the client; discard unprocessed commands after a reconnect | §8.1 |
| TR10 | `maxMessagesPerSecond = 15` as a flood guard, plus a softer in-room limiter | §8 |
| TR11 | `PlayerPrefs` behind `ICredentialStore` for development and closed tests | §4.5 |
| TR12 | The Unity `IMatchSession` seam, seat-relative view events and anonymous opponent slots | §11 |
| TR13 | *Approved in revision 4; now recorded in §15.1 and IR12.* `rosterVersion` on `set_ready` (`ROSTER_CHANGED`) | §3.4 R-D1.10, R-D1.11 |
| TR15 | A join-token lifetime shorter than 10 min (for example 120 s), since each token is fetched immediately before use. It narrows the first-use window of LIM-4. *Not adopted; TR4's 10 min stands.* | §4.6.7 |
| TR14 | After a matchmaking error (`ROOM_NOT_JOINABLE`, or retries exhausted), the client retries once with back-off. *The explicit ordering this row used to propose is now required by the approved D15-a (MM2, IR11).* | §5.1 MM4, MM6 |

### 15.4 Implementation requirements [REQUIRED]

These follow from D1, D1-a, D15, D15-a and TR13, from verified facts, or from the owner's architecture-review corrections. They define what M2 must guarantee. The mechanisms described are the recommended ones.

| # | Requirement | Origin | Section |
|---|---|---|---|
| IR1 | Ready state and match start are server-authoritative; the roster-change reset; R-D1.1 to R-D1.9 | D1, D1-a | §3.4 |
| IR11 | **Matchmaking:**<ul><li>the oldest eligible public waiting room first, created earliest first, with the explicit deterministic order given by the canonical key `creationSeq` (assigned once at creation, never modified, independent of the wall clock); `createdAt` is informational only and never overrides it;</li><li>priority unchanged by occupancy;</li><li>otherwise create;</li><li>never a private or started room;</li><li>vacated seats reusable;</li><li>atomic final seat (MM1–MM7).</li></ul> | D15, D15-a; Colyseus facts §0.2 | §5.1 |
| IR13 | **Join-token replay protection (if TR4 is implemented):**<ul><li>single use, with atomic synchronous `jti` consumption in static `onAuth`, so exactly one request consumes a token (its own `joinOrCreate` retries excepted);</li><li>the §4.6.3 check order;</li><li>the outcomes for missing, malformed, invalid, expired and consumed tokens;</li><li>recovery with a fresh token through the guest credential;</li><li>separate guest and join tokens (key, `aud`, endpoints);</li><li>a per-process ephemeral join key, which makes restarts safe;</li><li>pruning with the verification clock;</li><li>a fail-closed store cap;</li><li>in memory, with no Redis or database.</li></ul> | Owner's revision-6 security clarification; Colyseus facts §0.2 | §4.6 |
| IR14 | **Numeric matchmaking error codes**, with symbolic names as messages | Colyseus fact §0.2 | §8.3 |
| IR12 | **Outdated Ready protection:**<ul><li>server `rosterVersion`, incremented on every join or departure;</li><li>required in every `set_ready`;</li><li>any mismatch → `ROSTER_CHANGED` with the current roster and no state change;</li><li>cached under its seq;</li><li>the client never re-sends Ready automatically (R-D1.11).</li></ul> | TR13 | §3.4, §8.4 |
| IR2 | **Atomic guest reservation** before a seat is accepted:<ul><li>a synchronous check-and-set in `onJoin`;</li><li>compare-and-delete release;</li><li>rollback on `onJoin` failure;</li><li>seatless `onDrop`/`onLeave` are no-ops;</li><li>release on every end path and in `onDispose`.</li></ul> | Review point 1; Colyseus facts §0.2 | §3.5 |
| IR3 | **Command idempotency:**<ul><li>one cached result per accepted seq, rejections included, replayed byte for byte;</li><li>`SEQ_GAP` / `SEQ_CONFLICT` rules;</li><li>reconnect synchronisation through `yourLastSeq`.</li></ul> | Review point 2 | §8.1 |
| IR4 | **The grace period is judged only by the server's Colyseus hold.** Durations, never absolute deadlines, are sent to clients. The client attempts a reconnect with its stored token without consulting its clock. | Review point 3 | §6.5 |
| IR5 | **An `ICredentialStore` abstraction in Unity.** It is documented that `PlayerPrefs` is unencrypted. The Android Keystore protection is evaluated before production. | Review point 4 | §4.5 |
| IR6 | **No credential in any log or diagnostic sink:** Cloudflare, the reverse proxy (access and error logs), application logs, error reporting, diagnostics, Unity logs and WebSocket URL query parameters | Review point 6; SDK facts §0.2 | §4.4 |
| IR7 | `lock()` explicitly at match start | Colyseus fact §0.2 | §3.2 |
| IR8 | Never broadcast raw engine events; the projection is the only redaction point; the opponent's hand never leaves the server | M2-A brief | §9 |
| IR9 | Clients never submit deck, scores, turn ownership, arbitrary state, results or seats | M2-A brief | §7.3, §8.4 |
| IR10 | Tokens never in public state or messages to another seat | M2-A brief | §4.4 L8 |

The turn timeout (D3) is **not** a requirement. It is implemented only if it is approved.

### 15.5 Unresolved deployment assumptions

See §12.0 (F1–F3 stated by the owner and not inspected; A1–A10 unverified). D9 collects them.

### 15.6 Technical risks

| # | Risk | L / I | Mitigation |
|---|---|---|---|
| R1 | C# SDK on IL2CPP ARM64 (stripping, AOT generics, threading) | M / H | Early device spike U-2; manual DTO mapping; `link.xml`; pinned commit |
| R2 | A projection bug leaks a hand | L / H | One function, exhaustive switch, property and integration leak tests |
| R3 | A production misconfiguration uses `DotNetRandom` | L / H | Boot assertion; no seed configuration in production |
| R4 | Tokens in proxy or Cloudflare logs (URL query), especially proxy **error** logs | H / M | §4.4; join token (TR4); log guard; [VERIFY] the C# SDK |
| R5 | A crash or redeploy loses matches | M / M | Drain; clear UX; durable snapshots later (§7.2) |
| R6 | A single process is a single point of failure | M / M | `restart: unless-stopped`, health check; acceptable for v1 |
| R7 | The `GameScreen` refactor breaks offline play | M / H | U-1 seam first, with no online code; golden master + PlayMode + manual |
| R8 | Colyseus 0.18.x patch churn (frequent releases; caret ranges today) | M / M | Exact pins + lockfile; upgrade server and SDK together behind `PROTOCOL_VERSION`. **Re-verify the §0.2 facts** (failed `onJoin` → `onDrop`/`onLeave`; reconnect error codes; message-rate close) on every upgrade, since IR2–IR4 depend on them. |
| R9 | A reconnection hold of 60 s plus SDK retries (15 × ≤ 5 s) don't line up with Android background kills | M / M | Clock-free manual reconnect from the stored token on resume (§6.5); device tests |
| R10 | The matchmaker may accept new rooms during shutdown | L / L | A room-level drain check in `onAuth` and in `canStart` |
| R11 | Unknown VM headroom and an unknown proxy | M / M | Measure before go-live; `mem_limit`; owner facts (D9) |
| R12 | Engine input hardening gaps (M1 audit: `rules` accepts junk; preview/derba accept null) | L / M | The room never forwards client data except a validated `cardId` / `rank`; rules are a server constant |
| R13 | A future `await` inserted into a check-then-act block breaks atomicity (reservation, sequence gate, `canStart`) | M / H | Code-review rule; tests that inject an async delay; keep those blocks in small synchronous functions |
| R14 | Ready adds friction to quick match (D1) and a stall risk | M / L | Clear lobby UI; D11 ready timeout |
| R15 | The Keystore evaluation fails or is costly, leaving only unencrypted storage | M / M | Decide D12 explicitly. A guest token only reaches casual play, but it should still not be in backups (D5). |
| R16 | D15's oldest-first order and atomic final seat depend on Colyseus internals (listing sort, synchronous `_reserveSeat`, the `SeatReservationError` retry) and on a single process | L / H | Re-verify the §0.2 matchmaking facts on every Colyseus upgrade, with the M2.3 concurrency tests. Never run several processes without redoing MM7. |
| R17 | The D1-a reset adds friction: in a busy queue, players may have to re-press Ready several times. TR13 adds a `ROSTER_CHANGED` round trip when a Ready crosses a roster change. | M / L | Clear lobby messaging (§11.3); measure in staging |
| R19 | Join-token re-entry during `joinOrCreate` retries depends on Colyseus reusing one auth context per request (LIM-5) | L / M | The failure is safe (a retry fails rather than a replay succeeding); test JI-3; re-verify on every Colyseus upgrade (with R8, R16) |
| R20 | First-use theft of an unused join token (LIM-4), and the in-memory store limits (LIM-3, LIM-7) | L / M | TLS; header-borne consumption; one token per call; issuance limits; optional shorter lifetime (TR15) |
| R18 | *(Mitigated in revision 5.)* `createdAt` is wall-clock time. If the server clock steps backwards (an NTP correction), a room created later can carry an earlier `createdAt`. | L / L | **Ordering uses `creationSeq` only** (MM2). It is assigned once, in creation order, from an in-process counter, so a clock step can't reorder the queue. Residual effect: `createdAt` values in logs and diagnostics may look out of order. Test Q-3 covers it. |

---

## Appendix A — Decision log (what was chosen and why, with alternatives)

Status column: **APPROVED** = owner decision; everything else is a recommendation or requirement as marked.

| Topic | Chosen | Status | Alternatives considered |
|---|---|---|---|
| Match start | Both players press Ready; the server starts when all seats are filled, connected and Ready; any roster change resets Ready | **APPROVED (D1, D1-a)** | Auto-start when full (revision 1's recommendation, superseded); a host-only start button; keeping Ready flags across roster changes (not chosen: D1-a) |
| Matchmaking room choice | The oldest eligible public waiting room, otherwise create; never a started room; atomic final seat | **APPROVED (D15, D15-a)**; canonical key `creationSeq` (revision 5) | Colyseus default order left implicit (revisions 1–2); `createdAt` as primary key with `creationSeq` as tie-breaker (revision 4; replaced because it follows the wall clock); the time the room last became joinable (`waitingSince`; not chosen: D15-a); fullest room first (`sortBy({clients: -1})`); newest first; skill or region filters (out of scope) |
| Outdated Ready | Server `rosterVersion`; reject any mismatch with `ROSTER_CHANGED`; no automatic re-send | **APPROVED (TR13)** | Accept late Readys (weakens D1-a); reject only `ready:true` (revision 3's proposal; superseded by the approved wording) |
| Process model | One Node process, in-memory matchmaker | PROPOSED (TR1) | pm2 cluster or replicas + Redis (rejected: no Redis in v1) |
| Hidden information | Per-seat messages; public-only Schema | PROPOSED (TR2) | StateView private fields (viable, deferred); Schema for everything (rejected: leak risk) |
| Identity | Server-issued HS256 guest JWT, 30-day sliding; a short-lived join token for the SDK; **if adopted, single use with atomic in-memory consumption and a per-process key (revision 6)** | PROPOSED (TR3, TR4); replay protection REQUIRED for TR4 (IR13) | Device id (spoofable); accounts/OAuth (out of scope); short access + refresh tokens (no revocable store); one token everywhere (simpler; a logged URL leaks 30 days); for replay protection: a persisted consumption store (needs storage; rejected), Redis (rejected: no Redis in v1), a boot-time `iat` cutoff instead of a per-process key (depends on the clock; not chosen) |
| Duplicate guest | Atomic check-and-set reservation in `onJoin`; non-binding pre-check in `onAuth` | REQUIRED (IR2) | Reservation in `onAuth` with a TTL (no expiry hook, TTL races); a two-phase pending/confirmed reservation (more states) |
| Command retries | Cached exact result per accepted seq; gap and conflict codes; reconnect sync through `yourLastSeq` | REQUIRED (IR3) | Duplicate flag with no stored result (revision 1: a retry could not learn a rejection); re-executing retries (outcome could change) |
| Reconnection proof | Colyseus room-scoped rotating reconnection token; grace judged by the server's hold only | REQUIRED (IR4) | Re-verifying the guest JWT on reconnect (the SDK reconnect doesn't call `onAuth`); a client-side "less than 60 s old" check (revision 1, removed: depends on the client clock); seat reclaim by guest token (deferred, §6.4) |
| Credential storage | `ICredentialStore`; `PlayerPrefs` for development; Keystore evaluated before production | REQUIRED (IR5) / D12 | A file in `persistentDataPath` (rejected) |
| Private join | HTTP resolve code → roomId → `joinById` + code re-check; code unregistered at match start | PROPOSED (TR6) | Server-side `reserveSeatFor` (hides roomId; more custom code); roomId as the invite (rejected: long, not typeable) |
| Randomness | `crypto.randomInt` RandomSource | PROPOSED (TR5) | `DotNetRandom` with a secret seed (rejected: 32-bit, brute-forceable) |
| Persistence | None in v1; drain on deploy | PROPOSED (TR7) | Snapshot file per room (needs engine snapshot work); command log replay (needs per-deck order injection) |
| Rate limiting | Small in-process token buckets, plus Colyseus `maxMessagesPerSecond` as a flood guard | PROPOSED (TR10) | `express-rate-limit` (an extra dependency) |
| Timers | `this.clock` for room timers; the Colyseus hold for grace | PROPOSED | A room timer for grace (rejected: would race with the reconnection deferred) |
| Turn timeout | 30 s, two automatic moves, forfeit on the third consecutive timeout | **PROPOSAL, unresolved (D3)** | No timer (stall risk); a longer timer; autopilot instead of a forfeit (D-O-02) |
| Client rules | Server sends legal cards and capture previews | PROPOSED (TR8) | The client computing previews with `CaptureRules` (works, but couples the client to the ruleset) |

## Appendix B — Verification of read-only inspection

- **Revision 1:** the `git status --porcelain=v2 --branch --untracked-files=all`, the staged diff, `HEAD` and the stash list of both repositories were recorded before the inspection and compared afterwards. The result is in the chat report.
- **Revision 2:**
  - Documentation-only; this file lives in the session scratchpad, outside both repositories.
  - The only repository reads were the installed Colyseus packages under `Zellige-server/node_modules` (§0.2) and the session transcript.
  - A hash of `git status --porcelain=v1 -uall` for both repositories was recorded before and after the revision, and compared. The result is in the chat report.
- **Revision 3:**
  - Documentation-only, in the same scratchpad file.
  - The only repository reads were the installed Colyseus matchmaker files under `Zellige-server/node_modules/@colyseus/core` (§0.2).
  - Both repositories' status hash, staged diff and `HEAD` were compared before and after. The result is in the chat report.
- **Revision 4:**
  - Documentation-only, in the same scratchpad file.
  - The only repository reads were the installed Colyseus files `MatchMaker.mjs`, `Room.mjs`, `matchmaker/driver.mjs` and `matchmaker/LocalDriver/Query.mjs` (§0.2).
  - Branch, `HEAD`, `git status --porcelain=v2 --branch -uall` hash, staged files and stash count were recorded for both repositories before the revision and compared afterwards. The result is in the chat report.
- **Revision 5:**
  - Documentation-only, in the same scratchpad file.
  - No repository files were read beyond those already cited.
  - The same before/after comparison as revision 4 was made. The result is in the chat report.
- **Revision 6:**
  - Documentation-only, in the same scratchpad file.
  - Repository reads were limited to the installed Colyseus files `router/default_routes.mjs`, `Transport.mjs`, `matchmaker/controller.mjs`, `MatchMaker.mjs`, `utils/Utils.mjs` and `Room.mjs` (§0.2).
  - The same before/after comparison was made. The result is in the chat report.

## Appendix C — Revision history

| Revision | Date | Changes |
|---|---|---|
| 1 | 2026-11-25 | Initial architecture and protocol specification |
| 2 | 2026-11-25 | <ul><li>**D1 approved** and incorporated: Ready check, start predicate, leave before start, 2v2 (§3.4, §5, §8.4, §11).</li><li>Architecture-review corrections incorporated as requirements:</li></ul><ol><li>Atomic guest reservation (§3.5).</li><li>Command idempotency with exact cached results, gap rules and reconnect synchronisation (§8.1). `STALE_SEQ` and `duplicate` were removed.</li><li>Grace judged by the server; clock-free client reconnect; durations instead of deadlines (§6.5). `reconnectDeadline` was removed from the Schema.</li><li>`ICredentialStore`; `PlayerPrefs` documented as unencrypted; Keystore evaluation before production (§4.5).</li><li>The turn timeout kept as a proposal only (§6.6, D3).</li><li>Credential logging across Cloudflare, proxy, application, error reporting, diagnostics, Unity logs and URL query parameters (§4.4).</li></ol><ul><li>New Colyseus facts verified (§0.2).</li><li>Explicit `lock()` moved to match start.</li><li>Invite code unregistered at start rather than when the seat fills.</li><li>Join token (TR4) proposed.</li><li>Deployment assumptions made explicit (§12.0).</li><li>Decision register split into approved, unresolved, recommendations and requirements (§15).</li><li>New threats T19–T23; risks R13–R15.</li><li>`maxMessagesPerSecond` raised from 10 to 15, because exceeding it disconnects.</li></ul> |
| 3 | 2026-11-25 | <ul><li>**D1-a approved**: any roster change resets every remaining seat to Not Ready (§3.1, §3.2, §3.4 R-D1.8 to R-D1.10, §3.5, §5.2, §6.2, §8.3–8.5, §11.3, §11.8).</li><li>The D1 text was updated with the owner's revision-3 wording (§3.4, §15.1).</li><li>**D15 approved**: automatic matchmaking into the oldest eligible waiting room, with an atomic final seat (§5.1 MM1–MM7, §3.1–3.2, §8.3, §11.8).</li><li>New Colyseus matchmaking facts (§0.2).</li><li>New open point D15-a.</li><li>New recommendations TR13 (`rosterVersion` / `ROSTER_CHANGED`) and TR14; new requirement IR11; new risks R16 and R17.</li><li>Milestones M2.0 and M2.3 and the tests in §14 updated.</li><li>All other decisions are unchanged.</li></ul> |
| 4 | 2026-11-25 | <ul><li>**D15-a approved**: oldest = original creation time; priority kept across occupancy changes; explicit, deterministic order `createdAt`, then `creationSeq` (§5.1 MM2, MM5, diagram; §0.2; §0.4; §8.3).</li><li>**TR13 approved**: `rosterVersion` required on every `set_ready`; any mismatch rejected with `ROSTER_CHANGED` carrying the current roster; no state change; cached; no automatic client re-send (§3.4 R-D1.10, R-D1.11; §8.4–8.5; §11.3).</li><li>Threats T24 and T25; requirements IR11 (updated) and IR12; risk R18.</li><li>Milestones M2.0 and M2.3; tests Q-1, Q-2 and T13-1 to T13-4 (§14).</li><li>Decision register (§15.1–15.4) and Appendix A.</li><li>No other decision changed.</li></ul>**Points to note:**<ol><li>Revision 3's R-D1.10 accepted a stale cancel (`ready:false`). The approved TR13 requires a version on every `set_ready` and rejects any mismatch, so a stale cancel is now rejected too. There is no state effect, because D1-a has already reset the seat.</li><li>"Original room creation time" is wall-clock `createdAt`. The order is deterministic for the recorded values, but a backward clock step could order a later room first (R18). Ordering by `creationSeq` alone would follow creation order exactly. That choice is left as it stands, because the approved text names creation time.</li><li>The roster/version atomicity of Schema patches is marked [VERIFY]. The `ROSTER_CHANGED` result carries roster and version together, so the guarantee doesn't depend on it.</li></ol> |
| 5 | 2026-11-25 | <ul><li>**Technical clarification of D15-a**; the product decision is unchanged (oldest = created earliest).</li><li>`creationSeq` is now the **canonical and only** matchmaking ordering key: assigned once at creation, never modified, independent of the wall clock.</li><li>`createdAt` stays as informational metadata and never overrides it.</li><li>Sections updated: §0.2, §0.4, §5.1 MM2, MM5 and the diagram, §8.3, T25, M2.3, §14 (new tests Q-3 and Q-4), IR11, R18 (now mitigated), Appendix A and Appendix B.</li><li>This resolves revision 4's point to note 2.</li><li>No approved or unresolved decision changed.</li></ul> |
| 6 | 2026-11-25 | <ul><li>**Security clarification: join-token replay protection** (§4.6, new). It covers:<ul><li>single use with atomic synchronous `jti` consumption in `onAuth`;</li><li>concurrency (exactly one request wins);</li><li>same-request re-entry for `joinOrCreate` retries;</li><li>outcomes for missing, malformed, invalid, expired and consumed tokens;</li><li>recovery through a fresh token from the guest credential;</li><li>guest and join token separation;</li><li>a per-process ephemeral join key (restart-safe without storage);</li><li>pruning, a fail-closed cap, and limitations LIM-1 to LIM-7.</li></ul></li><li>Other updates: §0.2 (new facts; the retry count corrected to 1 + 5); §4.1; §4.2 diagram; §4.4 inventory; §5.1 MM6; §8.2; §8.3 (with `JOIN_TOKEN_CONSUMED` and numeric codes, IR14); §10 (T7, T26, T27); §11.4; §12.5; §13 (M2.2, M2.3); §14 (JT-1 to JT-8, JI-1 to JI-8, Unity); §15.3 (TR4 note, TR15); §15.4 (IR13, IR14); §15.6 (R19, R20); Appendices A and B.</li><li>TR4 remains **unapproved**.</li><li>No product decision changed.</li></ul> |
| 7 | 2026-11-25 | Final documentation pass, with two clarifications and no design change:<ol><li>§4.1, join-token row: each join token's `jti` is a fresh `crypto.randomUUID()`, never reused across guests or issuance attempts; a retry that issues a new token gets a new `jti`.</li><li>§4.6.6: the retention bound is corrected from "the last 10 min" to about 11 min 30 s after issuance (10 min lifetime + 30 s tolerance + up to 60 s until the next pruning run). The pruning policy is unchanged.</li></ol> |
