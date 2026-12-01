# Zellige Server

The authoritative multiplayer server for **Zellige**, a two-player Moroccan card game (Ronda) built in Unity for Android. It runs on [Colyseus](https://docs.colyseus.io/) 0.18 (Node.js, TypeScript).

What the server does today (milestone M2.3):

- **Guest identity** over HTTP: `POST /api/v1/guest`, `/api/v1/guest/refresh`, `/api/v1/session` (single-use join tokens).
- **Automatic 1v1 matchmaking** into the room `ronda_1v1`: the oldest waiting public room with a free seat, or a new one.
- **Lobby and Ready system**: seats, roster versioning, Ready timeout, public waiting timeout, synchronous match start with per-player snapshots.
- **Public error sanitisation**: clients only ever see fixed numeric codes and names.

Gameplay commands (M2.4), reconnection (M2.5) and private rooms (M2.6) are not implemented yet. The client-facing protocol is documented in [`docs/contracts/Unity_Client_Contract.md`](docs/contracts/Unity_Client_Contract.md).

## Requirements

- Node.js 24 and npm (Windows: use `npm.cmd` / `npx.cmd` in PowerShell).
- A guest-token secret file (below). The server refuses to start without one.

## Secrets and configuration

Secrets are read **only from files**; the server refuses raw secret values in environment variables (`GUEST_TOKEN_SECRET` is rejected) and refuses any configured join key (the join key is generated per process).

| Variable | Required | Meaning |
|---|---|---|
| `GUEST_TOKEN_KID` | yes | Key id of the active guest-token key, `^[A-Za-z0-9._-]{1,32}$` |
| `GUEST_TOKEN_SECRET_FILE` | yes | Path to a file holding the key as canonical base64 of at least 32 random bytes (one optional trailing newline, no BOM) |
| `GUEST_TOKEN_KID_PREVIOUS` + `GUEST_TOKEN_SECRET_PREVIOUS_FILE` | optional, together | The previous key during a rotation |
| `TOKENS_NOT_BEFORE` | optional | Epoch seconds; tokens issued earlier are rejected (must not be in the future) |
| `PORT` | optional | Listening port (default 2567) |

Create a local development secret file **outside the repository** (never commit secrets):

```powershell
node -e "require('fs').writeFileSync(process.argv[1], require('crypto').randomBytes(32).toString('base64') + '\n')" "$env:USERPROFILE\zellige-dev-guest-secret"
```

(Let Node write the file: PowerShell's `>` redirection writes UTF-16 with a byte-order mark, which the server's strict secret loader rejects.)

## Run (local development, Windows)

```powershell
$env:GUEST_TOKEN_KID = "dev-1"
$env:GUEST_TOKEN_SECRET_FILE = "$env:USERPROFILE\zellige-dev-guest-secret"
npm.cmd start
```

`npm start` runs `tsx watch src/index.ts`. A missing or invalid secret configuration stops the server with a message that names only the setting.

## Tests and checks

```powershell
npm.cmd test                               # full mocha suite (unit, integration and contract-drift tests)
npx.cmd tsc --noEmit -p tsconfig.json      # type check
npm.cmd run build                          # compile to build/ (gitignored)
```

Integration tests boot real Colyseus servers in-process with injected test secrets; they need no environment variables.

## Single-process requirement

All identity, join-token replay protection, guest reservations, matchmaking and room state live in **one Node.js process**. Running several processes would break authentication and matchmaking.

- `ecosystem.config.cjs` runs exactly one PM2 instance.
- The server refuses to start when `NODE_APP_INSTANCE` is set to anything other than `"0"` (a second PM2 instance).
- Production must run a **single replica** (Docker Compose, M2.9). The boot guard cannot detect two separate containers.
- **Colyseus Cloud is not the deployment target.**

## Production (not configured)

The intended future endpoints are `https://ronda.tahableu.me` and `wss://ronda.tahableu.me`. The reverse proxy will have to route `/api/v1/*`, `/matchmake/*` and WebSocket upgrade traffic on the same host. **DNS, TLS, proxy configuration and deployment are not configured**; they are separately authorised M2.9 work. The server trusts no proxy headers (`trustProxy` is off).

## Repository layout

- `src/game/` — the Ronda rules engine (M1).
- `src/protocol/`, `src/projection/`, `src/commands/`, `src/rng/` — protocol, per-player projection, command log, CSPRNG (M2.1).
- `src/identity/` — guest identity and authentication (M2.2).
- `src/server/` — composition root, boot guard, drain state, guest registry, public error sanitisation, diagnostics (M2.3).
- `src/rooms/` — `RondaRoom`, the lobby state machine, the public Schema (M2.3).
- `src/app.config.ts`, `src/index.ts` — server wiring and entry point.
- `test/` — mocha suites (`test/integration/` boots real servers; `test/contract/` is the contract-drift test).
- `loadtest/` — the Colyseus starter load-test example; **known-stale** (it targets the removed demo room) until load testing is scheduled.

## Documentation

Project documentation lives in this repository:

- [`PROJECT_CONTEXT.md`](PROJECT_CONTEXT.md) - start here: project status, rules, environments and commands
- [Architecture](docs/architecture/) - M2-A multiplayer architecture (frozen revision 7)
- [Decision records](docs/decisions/) - M2.2 Decision Contract (frozen revision 5), M2.3 Decision Record
- [Implementation plans](docs/planning/) - M2.3 implementation plan (revision 4, owner-approved)
- [Reports](docs/reports/) - readiness assessments and implementation reports
- [Client contracts](docs/contracts/) - Unity Client Contract (Markdown and machine-readable JSON)
