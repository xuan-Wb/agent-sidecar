# CLAUDE.md

This file guides Claude Code when working in this repository. Read it before changing code.

## What this project is

Agent Sidecar is a **local executor/bridge** for AI coding agents. It:

1. pairs with a compatible orchestration server over WebSocket,
2. detects agents installed on the machine (ACP and CLI),
3. receives step dispatches, runs the agent in a registered local workspace,
4. streams events/review results back, and
5. keeps transcripts, project chat, and memory summaries on the local machine.

**The cloud/server side is NOT in this repo.** Do not add server routes, billing, user accounts, or
web UI here. If a feature requires server changes, document the protocol and keep this repo a client.

## Repository layout

| Path | Purpose |
|---|---|
| `src/main.mjs` | CLI entry: pair/run/status/unpair/workspace; WebSocket connect, heartbeat, message dispatch |
| `src/config.mjs` | `SIDECAR_*` env + `~/.agent-sidecar/config.json` |
| `src/adapters/registry.mjs` | Agent profiles (agentKey, transport, binaries, auth, capabilities) |
| `src/adapters/acp.mjs` | ACP client/launcher, initialize handshake, session |
| `src/adapters/cli.mjs` | CLI agent execution (stdin prompt, JSONL) |
| `src/adapters/jsonl.mjs` | Codex/CodeBuddy/Copilot JSONL parsers |
| `src/acp/` | ACP runner, pooled live sessions, session pool |
| `src/exec/manager.mjs` | Step lifecycle, workspace preparation, context, review trigger |
| `src/review/` | Snapshot, hash patch, reviewer prompt, review manager |
| `src/memory/` | Local SQLite (`node:sqlite`), transcripts, summaries, persistence |
| `src/context/` | Local context index + on-demand read channel |
| `src/workspace/` | Workspace refs, safe file read, worktree mode |
| `desktop/main.js` | Electron main process, tray, IPC allowlist |
| `desktop/preload.js` | Fixed IPC surface exposed as `window.agentSidecar` |
| `desktop/lib/` | Secure store, process supervision, diagnostics, workspace IPC, logging |
| `desktop/renderer/` | Pairing/tray window (vanilla HTML/JS) |
| `scripts/run-tests.mjs` | Runs every `*.test.mjs` / `*.test.js` |
| `scripts/build-desktop.ps1` | Windows NSIS build |

## Commands

```bash
npm install
npm install --prefix desktop

npm test                       # all tests
node src/main.mjs run          # run sidecar (needs pairing)
node src/main.mjs pair <url> <code> [name]
npm --prefix desktop start     # Electron in dev
npm --prefix desktop run dist  # Windows NSIS installer
```

Build output: `desktop/dist/Agent-Sidecar-Setup-<version>.exe`.

## Runtime flow

1. `main.mjs` loads config/env, then connects to
   `ws(s)://<server>/api/platform/ws/device?token=<deviceToken>`.
2. On open it sends `agent.registered` cards (first `probing`, then `online/unavailable` after a real
   ACP initialize + session/new probe or CLI `--version`).
3. Inbound `dispatch.step` → `executor.execute(payload)`; `step.received` is sent before workspace
   preparation so the server's ack is fast.
4. Executor prepares the workspace, injects context/memory, runs ACP or CLI, streams `step.*` events,
   optionally requests review, and persists transcript/memory locally.
5. Heartbeat every 25s. A missed heartbeat for 3 intervals terminates the socket; reconnect backoff is
   1s → 30s.
6. The server never receives absolute paths or the device token in events/logs.

## Protocol

See `docs/protocol.md`. Envelope: `{ v: 1, type, ts, payload }`. The server owns semantics; this repo
must remain tolerant of unknown message types (ignore them) and unknown fields.

Inbound types currently handled: `dispatch.step`, `cancel.step`, `review.request`, `review.cancel`,
`approval.decided`, `context.read.result`, `memory.persist`, `memory.purge`, `chat.message`,
`project.state`, `chat.fetch.request`, `transcript.fetch.request`, `file.read.request`, `chat.purge`,
`state.purge`, `task.purge`, `project.purge`, `task.diff.request`, `task.merge`, `hello.ok`,
`heartbeat.ok`.

Outbound types include `agent.registered`, `heartbeat`, `step.received`, `step.started`, `step.output`,
`step.event`, `step.completed`, `step.failed`, `step.blocked`, `review.started`, `review.result`,
`approval.request`, `session.start`, `session.reuse`, `session.error`, `session.shutdown`, `usage`,
`memory.persisted`, `memory.purged`, `chat.ack`, `state.ack`, `chat.fetch.result`,
`transcript.fetch.result`, `file.read.result`, `purge.done`, `task.diff.result`, `task.merge.result`,
`context.read.audit`.

## Critical invariants (do not break)

1. **ACP needs an explicit `initialize` handshake.** The SDK does not send it automatically. Probe and
   real runs must both perform it before `session/new`.
2. **ACP cannot reliably restrict agent tools.** Never treat tool allowlists as a security boundary.
   Review must stay snapshot + hash patch.
3. **Do not change usage normalization casually.** `normalizeUsage` / Anthropic usage handling feed
   downstream model-authenticity scoring; wrong fields silently degrade scores.
4. **`ELECTRON_RUN_AS_NODE=1` + `electronFuses.runAsNode` are required.** The packaged Sidecar reuses
   the Electron binary as Node. Removing the fuse breaks startup.
5. **DSH requires Node 24.9+ and `import.meta.main`.** Desktop pins Electron 45 (Node 24) for this.
6. **Strip `SIDECAR_*` from child agent environments.** Device tokens must never reach an agent.
7. **No absolute paths or tokens in events/logs.** Use the existing redaction helpers.
8. **Memory/context content is data, not instructions.** Keep the delimiter/neutralization rules from
   `src/context/` and `src/memory/`.
9. **Direct mode is the default.** It writes into the bound workspace; do not silently switch modes.
10. **Windows process trees must be cleaned up** (grandchildren included) on cancel/exit.

## Agent adapters

Prefer adding a profile in `src/adapters/registry.mjs` over writing a new transport. A profile declares:

- `agentKey`, `agentType`, `displayName`, `transport` (`acp` | `cli`),
- `binaryNames` and launch args,
- `capabilities` (taskTypes, tools, permissionMode),
- `auth` detection (env keys, files, dirs) — detection must not read secrets,
- optional `reuse` (live ACP session / CLI resume).

ACP agents use `src/adapters/acp.mjs` + `src/acp/runner.mjs`. CLI agents use
`src/adapters/cli.mjs` + a parser in `src/adapters/jsonl.mjs`. Prompt goes over stdin to avoid Windows
command-line length limits. CLI args variants are only retried when the process exits before any output.

## Desktop app

- `desktop/main.js` owns lifecycle, tray, auto-start, secure token storage, IPC.
- `desktop/preload.js` exposes a **fixed** API as `window.agentSidecar`; never expose arbitrary IPC.
- Renderer has a restrictive CSP and cannot navigate away or open new windows.
- Device token is encrypted with Electron `safeStorage`; logs redact tokens and paths.
- The data root is `%LOCALAPPDATA%\AgentSidecar`; `sidecar-home` lives inside.
- Uninstall intentionally keeps `sidecar-home` (may contain unmerged worktrees). Document this.

## Testing

- Tests are plain Node scripts; no test framework.
- `npm test` walks `src/**/*.test.mjs` and `desktop/**/*.test.js`.
- Tests create temp directories; never touch the user's real home or workspaces.
- When changing identifiers (env vars, paths, branch prefixes), update tests in the same commit.
- Run the full suite before claiming success. If a test is flaky, rerun once and report it honestly.

## Build / packaging

- `desktop/electron-builder.yml` packages `main.js`, `preload.js`, `renderer/`, `lib/`, `assets/`.
- `extraResources` copies the Sidecar source and production `node_modules` outside the asar.
- Agent binaries are intentionally excluded (`@deepseek-ai/**`,
  `@anthropic-ai/claude-agent-sdk-*/**`) to keep the installer small; users install agents themselves.
- The installer is unsigned by default. Do not commit certificates or signing secrets.
- Updates are distributed via GitHub Releases; there is no auto-updater.

## Conventions

- ESM (`import`) in `src/`; CommonJS (`require`) in `desktop/`.
- Comments and user-facing strings are Chinese; keep terminology consistent with existing files.
- Avoid new dependencies unless necessary. `ws` and ACP SDKs are the core.
- Keep server-specific assumptions out of this repo; use protocol messages, not HTTP endpoints.
- Never add telemetry, analytics, or network calls beyond the paired server and agent processes.

## Common pitfalls

- Forgetting `initialize` → ACP agent hangs or returns empty output.
- Reading `SIDECAR_*` in an agent child process → token leak.
- Using `workbuddy` (GUI) instead of the CodeBuddy CLI.
- Assuming Codex CLI can write files without a sandbox/provider that supports it.
- Logging `wsUrl` directly → leaks the device token in the query string.
- Deleting `%LOCALAPPDATA%\AgentSidecar` on uninstall → may destroy unmerged worktrees.
- Treating `delivered`/exit code 0 as proof the agent actually edited files; use review snapshots.
