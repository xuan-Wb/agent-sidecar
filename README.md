<p align="center">
  <img src="docs/banner.svg" alt="Agent Sidecar" width="100%" />
</p>

<p align="center">
  <strong>English</strong> · <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/license-MIT-yellow.svg" alt="MIT License" />
  <img src="https://img.shields.io/badge/version-0.1.0-blue.svg" alt="Version 0.1.0" />
  <img src="https://img.shields.io/badge/platform-Windows%20x64-lightgrey.svg" alt="Windows x64" />
  <img src="https://img.shields.io/badge/node-%3E%3D22.12-339933.svg" alt="Node >= 22.12" />
</p>

**Agent Sidecar is a local executor for AI coding agents.** It connects the agents already installed on
your computer — Claude Code, DeepSeek Harness, Codex, CodeBuddy, Cursor, Gemini CLI, and more — to a
compatible orchestration server, runs them inside your own workspace, and streams the process back.

Your code stays on your machine. You keep using the agent subscriptions you already pay for.

> **This repository is the client only.** The cloud/server side is not included. You need a compatible
> orchestration server (or build one from [docs/protocol.md](docs/protocol.md)) to dispatch tasks.

---

## Why Agent Sidecar?

- **Work from anywhere.** Leave the computer on, start a task from the server's web UI, and let the local
  agent work. No remote desktop, no moving your repository to the cloud.
- **Bring your own agents.** Use the installed agents and logins you already have. This project does not
  bundle models or resell API access.
- **Stay in control.** Plans and steps are visible; you can stop, correct, or add instructions while the
  agent runs.
- **Understand what happened.** Tool calls, output, usage, review verdicts, and transcripts are recorded.
- **Keep context.** Project decisions, constraints, and outputs are summarized into local memory so the
  next step does not start from zero.
- **Review, don't trust.** ACP cannot reliably restrict an agent's tools. Final changes are checked with
  workspace snapshots and hash patches instead of a tool allowlist.

## What it is — and what it isn't

| It is | It is not |
|---|---|
| A local bridge between agents and a server | A hosted AI service or model reseller |
| A way to drive agents remotely while code stays local | A remote desktop / screen-sharing tool |
| A multi-agent runner (ACP + CLI) | An agent vendor; agent accounts and billing are separate |
| A client with a documented WebSocket protocol | A complete self-hosted product (the server is not here) |

## Supported agents

| Agent | Transport | How it runs | Notes |
|---|---|---|---|
| Claude Code | ACP | `claude-agent-acp` | Install and log in with the Claude CLI |
| DeepSeek Harness | ACP | `dsh` | Uses DSH's bundled runtime |
| Cursor CLI | ACP | `cursor-agent acp` | |
| opencode | ACP | `opencode acp` | |
| Gemini CLI | ACP | `gemini --acp` | |
| Qwen Code | ACP | `qwen --acp` | |
| OpenAI Codex | CLI | `codex exec --json` | Auto-approve, workspace-write sandbox |
| Tencent CodeBuddy / WorkBuddy | CLI | `codebuddy` or WorkBuddy's bundled CLI | Log in to the CLI separately, or set `CODEBUDDY_API_KEY` |
| GitHub Copilot CLI | CLI | `copilot --output-format=json` | Auto-approve; flags vary by version |

Agent binaries are **not** bundled in the installer. Detection checks binaries, environment variables,
and credential files without reading secret values. See [docs/agents.md](docs/agents.md).

## Quick start

### A. Install the app (Windows users)

1. Download the latest `Agent-Sidecar-Setup-<version>.exe` from
   [Releases](https://github.com/xuan-Wb/agent-sidecar/releases).
2. Run it. The installer is **unsigned**, so SmartScreen may say "unknown publisher" — choose
   **More info → Run anyway**.
3. Open the tray app, enter the server URL and the 6-digit pairing code from your orchestration server.
4. Install and log in to at least one supported agent. The Sidecar detects it and reports it online.

The packaged app includes Electron's Node runtime. **End users do not need to install Node.js.**

### B. Run from source (contributors)

This is the "开发态" path: it runs the code directly, not the installed app. Use it to develop, test, or
try the protocol locally.

Requirements: Node.js 22.12+ (24.9+ for DeepSeek Harness), Windows 10/11 x64 for the desktop app.

```bash
npm install
npm install --prefix desktop
```

Pair and run without a desktop window:

```bash
node src/main.mjs pair https://your-server.example 123456 "My PC"
node src/main.mjs run
```

Useful CLI commands:

```bash
node src/main.mjs status
node src/main.mjs workspace add "D:\projects\my-repo"
node src/main.mjs workspace list
node src/main.mjs unpair
```

Start the desktop tray app in development:

```bash
npm --prefix desktop start
```

Build the Windows installer:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\build-desktop.ps1
```

Output: `desktop/dist/Agent-Sidecar-Setup-<version>.exe`.

## How it works

```mermaid
flowchart LR
    UI["Web UI / automation"] --> Server["Compatible orchestration server<br/>(not in this repo)"]
    Server <-->|"WebSocket · v1 envelopes"| Sidecar["Agent Sidecar"]
    Sidecar --> Workspace["Your local workspace"]
    Sidecar --> Agents["Installed agents<br/>ACP or CLI"]
    Agents --> Workspace
    Sidecar -.-> Memory["Local SQLite<br/>transcripts · project memory"]
```

1. The Sidecar pairs with the server and receives a device token.
2. It reports installed agents and keeps a heartbeat.
3. The server dispatches a step; the Sidecar prepares the workspace, injects context, and runs the agent.
4. Events stream back: steps, tool calls, output, usage, review results.
5. Transcripts and memory stay local; the server keeps summaries and pointers.

The message contract is documented in [docs/protocol.md](docs/protocol.md).

## Security model

- Agents run locally with **your** existing login or API key. The Sidecar does not store model keys.
- `SIDECAR_*` environment variables are stripped before launching an agent, so the device token never
  reaches it.
- Events and logs redact the device token and absolute local paths.
- File reads are restricted to registered workspaces and to text files within size limits.
- Review uses **workspace snapshots + hash patches**. Tool allowlists are not treated as a security
  boundary.
- `direct` mode writes into the bound workspace. Use `worktree` mode if you want isolation, and keep
  important work committed or backed up.

## FAQ

**Do I need a server?**
Yes. This repo is the client. Pair it with a compatible orchestration server; the protocol doc describes
the contract if you want to build one.

**Does it upload my code?**
No. The agent and workspace stay local. The server receives step events, summaries, and metadata; it can
request specific file reads within registered workspaces, bounded by size limits.

**Is it free?**
The Sidecar is MIT-licensed. The agents you drive have their own licenses, accounts, and quotas.

**Does it work on macOS/Linux?**
The desktop installer is Windows x64. The Sidecar CLI is Node-based and mostly portable, but process
management and some detection logic are Windows-first. Contributions welcome.

**Does it auto-update?**
No. New versions are published on GitHub Releases; the desktop app's update button opens that page.

## Development

```bash
npm test
```

Tests are plain Node scripts (`node *.test.mjs` / `node *.test.js`); `scripts/run-tests.mjs` runs them all.
They create temporary directories and never touch your real home or workspaces.

See [CLAUDE.md](CLAUDE.md) for architecture, invariants, and how to add an agent. See
[CONTRIBUTING.md](CONTRIBUTING.md) before opening a PR.

## Documentation

- [docs/protocol.md](docs/protocol.md) — pairing and WebSocket messages
- [docs/agents.md](docs/agents.md) — supported agents, detection, adding a profile
- [CLAUDE.md](CLAUDE.md) — contributor/Claude Code guide
- [SECURITY.md](SECURITY.md) — reporting vulnerabilities

## License

[MIT](LICENSE). Third-party agents and dependencies keep their own licenses.
