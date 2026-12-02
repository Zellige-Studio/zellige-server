# Zellige Server — Project Context

**Entry point for every development session.** Read this first, then the documents it links to.
**Last updated:** 2026-12-02 · **Baseline:** `main` at `f50f945` (M2.3 committed). **M2.4 implementation is in the working tree, not yet committed** (the owner commits). The M2.4 Decision Record (rev 2) and Implementation Plan (rev 1) are untracked until the owner commits them.

---

## 1. What Zellige is

Zellige is a two-player Moroccan card game (**Ronda**, 40-card Spanish deck) built in Unity for Android.

- **Offline "Me vs Computer"** mode already exists in the Unity project and must keep working independently of anything online.
- **Zellige Online** adds server-authoritative online multiplayer: guest identity issued by the server, automatic matchmaking, a Ready system, private rooms with invitation codes (later), and a 60 s reconnection grace (later).
- This repository (`Zellige-server`) is the **authoritative multiplayer server**. The Unity client lives in a separate repository (`Ronda_gamedev_project`), which server work must not modify (rule 5).

## 2. Server architecture and technology stack

| Area | Choice |
|---|---|
| Runtime | Node.js 24.22.3 (npm 11.19.1), ES modules (`"type": "module"`) |
| Language | TypeScript 5.9.3 — `strict: true`, **`strictNullChecks: false`**, `module`/`moduleResolution: NodeNext` |
| Realtime framework | Colyseus 0.18 — `colyseus` 0.18.12, `@colyseus/core` 0.18.30, `@colyseus/ws-transport` 0.18.5, `@colyseus/schema` 5.0.51, `@colyseus/tools` 0.18.12 |
| HTTP | Express 5.3.0 (one shared copy) |
| Tokens | `jsonwebtoken` 9.0.3 (exact pin; imported only by `src/identity/jwt.ts`) |
| Tests | mocha 11 + tsx; `@colyseus/testing` 0.18.6 and `@colyseus/sdk` 0.18.10 for integration tests |
| Process model | **One Node process only** (TR1). All identity, replay-protection, guest-registry, matchmaking and room state is in-process memory. No Redis, database, clustering or horizontal scaling. |

Design: [`docs/architecture/M2-A_Multiplayer_Architecture.md`](docs/architecture/M2-A_Multiplayer_Architecture.md) (frozen revision 7).

## 3. Milestones and status

| Milestone | Content | Status |
|---|---|---|
| **M1** | Pure game engine ported from the C# Unity rules (`src/game/`), golden-master and .NET RNG reference tests | Done |
| **M2-A** | Multiplayer architecture and protocol specification | **Frozen, revision 7** |
| **M2.1** | Pure protocol layer (`src/protocol/` codes, DTOs, hand-written validators, `PROTOCOL_VERSION`), projection (`src/projection/`), `CommandLog` (`src/commands/`), `CryptoRandomSource` (`src/rng/`) | Done — commit `699d56e` |
| **M2.2** | Guest identity and authentication (`src/identity/`, `src/protocol/authErrors.ts`): guest/refresh/session HTTP router, HS256 guest and join tokens, single-use join-token replay store, matchmaking `onAuth` body, display-name sanitiser, rate limiters, strict secret loading | Done — commit `bc0bf86`; contract **frozen revision 5**; independent reviews passed |
| **M2.3** | Colyseus integration: `RondaRoom`, `GuestRegistry`, D15 matchmaking, Ready/TR13, synchronous start, timers, public error sanitisation, single-process config, template removal, Unity Client Contract 1.0.0 | Done — commit `f50f945`; Decision Record rev 7; `docs/reports/M2.3_Implementation_Report.md`; L-1 accepted as a documented deviation, I-1 fixed |
| **M2.4** | Server-authoritative 1v1 gameplay: `play_card`, `announce`, `resync`, per-seat sequencing and cached results, event projection and `turn_options`, final scoring and the `Finished` linger (30 s), temporary 10-minute inactivity abort, per-seat command limiter, test-only seams, exact-pinned Colyseus dependencies, Unity Client Contract **1.1.0** | **Implemented in the working tree (authorised 2026-12-02), following Decision Record rev 2 and Implementation Plan rev 1; see `docs/reports/M2.4_Implementation_Report.md`. Not committed.** |
| M2.5 – M2.9 | Reconnection; private rooms; turn timer / AFK (if approved); operability; deployment | Not started |
| U-1 – U-4 | Unity client milestones (separate approval) | Not started |

Test status (M2.4 working tree): **1165 passing** (`npm test`, incl. unit, integration, contract-drift and dependency-pin suites); `tsc --noEmit` and `npm run build` clean. (M2.3 baseline was 1034; M2.2 was 710.)

## 4. Approved decisions and important deferrals

**Approved (selection — see the linked records for the full text):**
- M2-A: D1 (Ready system), D1-a (roster change resets Ready), D15 (oldest-first matchmaking), D15-a (`creationSeq` ordering), TR13 (`rosterVersion` on `set_ready`).
- M2.2 contract rev 5: join tokens (DC-TR4) with single-use replay protection (DC-IR13); error codes option B (7101–7113); `onAuth` returns exactly `{guestId, displayName}`; no deny list (DC-DENY); required `isDraining`/`isGuestActive` ports (AMB-6).
- M2.3 Decision Record rev 7: no start countdown; no pre-start reconnect hold; public waiting TTL 120 s; Ready timeout 60 s; one complete M2.3 milestone with two internal work stages; temporary abort-on-departure after match start; public error sanitisation (exact mapping); `standardHttpStatus` stays `false`; minimal `DrainState`; public rooms only, with only `joinOrCreate` and `reconnect` exposed; starter-template removal; `instances: 1` with a boot guard; `trustProxy = false`.
- M2.3 plan answers (owner, 2026-12-01; recorded in `docs/planning/M2.3_Implementation_Plan.md` §7.1): `resync` stays in M2.4 (Q-1); `ready_timeout` defined in a new M2.3 file, M2.1 untouched (Q-2); match start sends `match_snapshot` + initial `match_events`, no `turn_options` (Q-3); Schema lists occupied seats with an explicit `seat` field (Q-4); server-initiated close code 4000, verified by integration test (Q-5); `MAX_COMMANDS_PER_SEAT = 2000` with a deterministic fail-closed outcome (Q-6); hold-based tests become "rejoin while seated", holds in M2.5 (Q-7); C# SDK version TBD until U-2 (Q-10); `/api/v1` unknown paths answer `404 {"error":"INVALID_REQUEST"}` (N-1); `.gitattributes` `docs/** -text`. Q-6a (command limit reached before match start): remove only the offending player through the pre-start leave lifecycle; the other player keeps waiting.

- M2.4 Decision Record rev 2 (owner, 2026-12-02): A temporary 10-minute inactivity abort (engine-applied commands only; pending M2.7); B sealed-announcement kind derived in the room; C `turn_options` refresh after a successful announce; D `turn_options` to both seats; E 30 s `Finished` linger then close 4000 with `resync` available; F `resync` ignored in `Waiting`, full snapshot otherwise, `lastEventSeq` advisory; G deterministic per-seat limiter (about 5/s); H `PROTOCOL_VERSION` 1, `contractVersion` 1.1.0; I M2.3 temporary abort/malformed/command-limit behaviour retained; J exact-pinned direct Colyseus dependencies; K the M2.3 milestone process; AM-1…AM-9 resolved (AM-1: only engine-applied commands restart the inactivity timer, which starts at `InProgress`); plan questions PQ-1…PQ-3 approved.

**Deferred:**
| Item | To |
|---|---|
| Private-room TTL, invitation-code format, `create`/`joinById` | M2.6 |
| Reconnection holds, grace, forfeits, D2 (consented leave mid-match) | M2.5 |
| Drain orchestration (D7), structured logging, D8 (privacy of guest ids / IPs), `/healthz`, `/readyz` | M2.8 |
| D9 (proxy facts, trusted ranges, OCI/Cloudflare/Nginx topology), CORS hardening, single-replica Compose | M2.9 |
| R5-4 final `standardHttpStatus` setting | After C# SDK source verification and D9 |
| Colyseus C# SDK version | Verified at source in U-2 — **never assumed** |

## 5. Environments — keep strictly separate

### Windows DEV (this machine)
- Repository: `C:\Users\gi-il\ZelligeRondaGame\Zellige-server`; Unity repository: `C:\Users\gi-il\ZelligeRondaGame\Ronda_gamedev_project`.
- Shells: PowerShell (use `npm.cmd` / `npx.cmd`) or Git Bash.
- Git: `core.autocrlf=true` on this machine. The documents under `docs/` are stored with LF line endings (verified 2026-12-01); `.gitattributes` (`docs/** -text`, owner-approved 2026-12-01) disables line-ending conversion for `docs/`, so every checkout gets the exact committed bytes (see §9).
- Secrets for local runs come **only from files** named by environment variables (M2.2 contract §9); raw secret values in environment variables are refused. Local secret files must be outside the repository or gitignored. **Never commit a secret.**

### OCI PROD (not configured from this repository)
- Intended future endpoints: `https://ronda.tahableu.me` and `wss://ronda.tahableu.me`. **Not configured.** DNS, TLS, reverse proxy, Cloudflare and OCI deployment are separately authorised **M2.9** work.
- Planned shape (M2-A §12): one container, Docker Compose, single replica, behind the existing reverse proxy, which must route `/api/v1/*`, `/matchmake/*` and WebSocket upgrade traffic.
- **Colyseus Cloud is not the deployment target.**
- Never put production credentials, keys, tokens or real production environment values in this repository or its documents. The public hostname above is the only production detail recorded.

## 6. Commands (Windows DEV)

```powershell
npm.cmd test                                # full mocha suite (test/**/*.test.ts)
npx.cmd tsc --noEmit -p tsconfig.json       # type check (src + test)
npm.cmd run build                           # compile src/ to build/ (gitignored)
git diff --check                            # whitespace check before handing over for review
```
`npm start` runs `tsx watch src/index.ts` and needs `GUEST_TOKEN_KID` and `GUEST_TOKEN_SECRET_FILE` (see `README.md`); without them the server refuses to start.

## 7. Important paths

| Path | Content |
|---|---|
| `src/game/` | M1 engine — **frozen baseline**; golden master must stay unchanged |
| `src/protocol/`, `src/projection/`, `src/commands/`, `src/rng/` | M2.1 — **frozen baseline** (`authErrors.ts` belongs to M2.2) |
| `src/identity/` | M2.2 identity and authentication |
| `src/app.config.ts`, `src/index.ts` | Server wiring (`createAppConfig`) and entry point (boot guard, composition, error sanitisation) — M2.3 |
| `src/server/` | M2.3 composition root, boot guard, `DrainState`, `GuestRegistry`, public error sanitisation, diagnostics |
| `src/rooms/` | M2.3 `RondaRoom`, lobby state machine, room config and messages, public Schema; M2.4 `gameplay.ts` (command pipeline), `commandRateLimiter.ts`, `sealedAnnouncements.ts`, `gameplayPorts.ts` |
| `test/` | mocha suites mirroring `src/`; `test/integration/` boots real servers; `test/contract/` is the contract-drift test |
| `ecosystem.config.cjs` | PM2 config: exactly one instance (decision 12) |
| `loadtest/` | Starter load-test example — **known-stale**, deferred (decision 11-c) |
| `docs/architecture/` | `M2-A_Multiplayer_Architecture.md` (frozen r7) |
| `docs/decisions/` | `M2.2_Decision_Contract.md` (frozen r5), `M2.3_Decision_Record.md` (r7, complete), `M2.4_Decision_Record.md` (r2, decisions A–K and AM-1…AM-9 approved) |
| `docs/planning/` | `M2.3_Implementation_Plan.md` (r4, owner-approved; header label unchanged so its hash stays `2afd01a7…c29a`), `M2.4_Implementation_Plan.md` (r1, owner-approved 2026-12-02; header label unchanged) |
| `docs/reports/` | `M2.2_Fresh_Readiness_Assessment.md`, `M2.3_Implementation_Report.md`, `M2.4_Implementation_Report.md` |
| `docs/contracts/` | `Unity_Client_Contract.md` + `Unity_Client_Contract.json` (contractVersion **1.1.0**, checked by the drift test) |

**Document integrity (SHA-256 of the committed bytes, LF line endings):**

| File | SHA-256 |
|---|---|
| `docs/architecture/M2-A_Multiplayer_Architecture.md` | `0372cc5fbd1f83804bc71874a8869b20e85c50f792734e63add8a3510975e123` |
| `docs/decisions/M2.2_Decision_Contract.md` | `8ab3655564e3025d3bf33e9c0d437a5fc506149521881796af03359febe9a5a8` |
| `docs/decisions/M2.3_Decision_Record.md` | `cbf18439417a97deb0e87d4c60c58a09b8eabc42b0a0119d968e49b417ed4696` |
| `docs/decisions/M2.4_Decision_Record.md` (rev 2) | `1edb09eac365f631684b2c8295feb7498618fa0536181fa710771e6a120de23c` |
| `docs/planning/M2.4_Implementation_Plan.md` (rev 1) | `24587378ef30d60ca1c7dd1ec8adc4955d3fc6eb3f247874cc54559bf6130632` |

The frozen documents refer to themselves and each other by their original scratchpad names (for example `M2-A_multiplayer_architecture.md`) and mention the session scratchpad where they were first written. Those references are historical; the files above are the copies of record.

## 8. Rules for every Claude Code session

1. Never commit or push unless explicitly authorised by the repository owner.
2. Never deploy to OCI without separate explicit authorisation.
3. Never modify frozen contracts without a separately approved, versioned amendment.
4. Never overwrite or discard existing user changes.
5. Do not modify the Unity repository while working on the server unless separately authorised.
6. Do not assume that any milestone's implementation has been authorised: each needs the owner's explicit authorisation after its Decision Record and Implementation Plan are approved.
7. Keep Windows DEV and OCI PROD instructions clearly separated.
8. Never include secrets, tokens, credentials, private keys or real production environment values in documentation.

Working practice the owner has established:
- Do not stage changes unless explicitly authorised; the owner performs every commit and push.
- No new or changed dependencies without explicit approval (exact pins only).
- Do not invent or self-approve decisions; distinguish approved, required, unresolved and recommended items. Stop and ask when a requirement conflicts with an approved document.
- Do not claim a test passed unless it was run and observed.
- Never log tokens, secrets, guest ids or URL query values.
- Reviews described as read-only create and edit nothing (inline probes only) and report any generated ignored files such as `build/`.
- When the owner asks for an independent review "in a separate agent", start a fresh agent with the owner's instructions verbatim plus self-contained context.

## 9. Known limitations and technical debt (M2.4 working tree)

- **Temporary behaviour until M2.5/M2.7:** any departure, malformed message (4002) or command limit during a match aborts it (`match_finished {abandoned, -1}`); there is no reconnection. A **temporary** 10-minute inactivity abort (only an engine-applied `play_card`/`announce` restarts it) bounds idle matches; it is not the AFK/turn-timer decision D3 (M2.7).
- A malformed message from either client can end a real match for both players (accepted for the stopgap period; M2.5 must decide the forfeit mapping).
- Rate limiting: per-seat command bucket (5/s, burst 5) and one answered `resync` per 2 s; no transport-level `maxMessagesPerSecond` (M2.8).
- Test seams (`matchStart`, injectable monotonic `now`, seeded `rngFactory`) exist only through `createServerServices` inputs and are absent in the production composition (guarded by `test/contract/regressionGuards.test.ts`).
- The boot guard detects a second PM2 instance but not two separate containers; production must run a single replica (M2.9).
- `loadtest/example.ts` and the `loadtest` script target `my_room` without authentication — known-stale.
- `.env.development` and `.env.production` are tracked despite `.env.*` in `.gitignore` (they contain only a `SAMPLE` key). Never put secrets in them.
- Colyseus reflects any CORS origin with credentials allowed on every response (M2.9 hardening item).
- No room message-rate flood guard (`maxMessagesPerSecond`, TR10, not approved; M2.8).
- Colyseus prints stacks for non-`ServerError` errors through `console` (logging is M2.8).
- Display-name reserved-word matching does not fold confusable characters (for example `ſupport`); contract-level item noted in the M2.2 review.
- The Colyseus C# SDK is unverified (error-code extraction, Schema 5 compatibility).
- **Documents not available as files:** the M2.2 implementation report, the M2.3 readiness assessment and the M2.4 readiness assessment were delivered in Claude Code session messages, not saved as files; they are not in `docs/reports/`. The M2.4 Decision Record restates the facts it relied on.
- **Line endings:** the frozen documents are LF-only and the recorded SHA-256 values are over those bytes. Without a `.gitattributes` rule, a **fresh clone on Windows with `core.autocrlf=true`** converts them to CRLF and the hashes no longer match (verified in a throwaway clone, 2026-12-01); Linux/macOS checkouts match. Fix approved by the owner and added on 2026-12-01: `.gitattributes` with exactly `docs/** -text` (no renormalisation; the committed bytes are unchanged). (A note written on 2026-11-26 wrongly described these files as CRLF; corrected here.)

## 10. Next planned action

1. The owner reviews the M2.4 implementation report (`docs/reports/M2.4_Implementation_Report.md`) and the working-tree changes, then commits and pushes them.
2. Next milestone candidates: M2.5 (reconnection and forfeits, replacing the temporary stopgaps) on the server, and the Unity integration milestones (U-1 session seam, U-2 C# SDK spike) against `docs/contracts/Unity_Client_Contract.md` 1.1.0 — each needs a Decision Record, an approved plan and separate owner authorisation.
3. No deployment: production endpoints remain unconfigured until separately authorised M2.9 work.
