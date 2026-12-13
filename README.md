<p align="center">
  <img src="docs/banner.svg" alt="Agent Sidecar" width="100%" />
</p>

<p align="center">
  <strong>English</strong> · <a href="README.zh-CN.md">简体中文</a> ·
  <a href="https://yunshuhub.com">Website</a> ·
  <a href="https://github.com/xuan-Wb/agent-sidecar/releases">Releases</a>
</p>

<p align="center">
  <a href="https://yunshuhub.com"><img src="https://img.shields.io/badge/website-yunshuhub.com-0ea5e9.svg" alt="Website" /></a>
  <img src="https://img.shields.io/badge/license-MIT-yellow.svg" alt="MIT License" />
  <img src="https://img.shields.io/badge/version-0.1.0-blue.svg" alt="Version 0.1.0" />
  <img src="https://github.com/xuan-Wb/agent-sidecar/actions/workflows/test.yml/badge.svg" alt="Tests" />
  <img src="https://img.shields.io/badge/platform-Windows%20x64-lightgrey.svg" alt="Windows x64" />
</p>

Agent Sidecar is a local executor for AI coding agents. It runs on your computer, connects to a
compatible orchestration server over WebSocket, and executes tasks with the agents you already have
installed. Your repository, agent logins, transcripts, and memory stay local.

This repository contains the client only: the Sidecar process and the Electron tray app. The server is
not included. The message contract is documented in [docs/protocol.md](docs/protocol.md).

## What it does

- Connects ACP and CLI agents installed on the machine to a server.
- Runs each step inside a workspace you register, in `direct` or `worktree` mode.
- Sends step, tool, output, usage, and review events back to the server.
- Stores transcripts, project chat, and memory summaries in a local SQLite database.
- Reviews final changes with workspace snapshots and hash patches.
- Reads local files, transcripts, and memory on request, within fixed limits.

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

Agent binaries are not bundled. Detection checks executables, environment variables, and credential
files without reading secret values. See [docs/agents.md](docs/agents.md).

## Requirements

- Windows 10/11 x64 for the desktop app
- Node.js 22.12+ for development (24.9+ if you use DeepSeek Harness)
- At least one supported agent, installed and logged in
- A compatible orchestration server

## Install

### Windows

1. Download `Agent-Sidecar-Setup-<version>.exe` from
   [Releases](https://github.com/xuan-Wb/agent-sidecar/releases).
2. Run the installer. It is unsigned, so SmartScreen may show an unknown publisher; choose
   **More info → Run anyway**.
3. Open the tray app and enter the server URL and the 6-digit pairing code from your server.
4. Install and log in to an agent. The Sidecar detects it and reports it to the server.

The packaged app includes Electron's Node runtime. You do not need to install Node.js to use it.

### From source

This runs the code directly instead of installing the packaged app. Use it for development, testing, or
local protocol work.

```bash
npm install
npm install --prefix desktop
```

Pair and run without the desktop window:

```bash
node src/main.mjs pair https://your-server.example 123456 "My PC"
node src/main.mjs run
```

Other CLI commands:

```bash
node src/main.mjs status
node src/main.mjs workspace add "D:\projects\my-repo"
node src/main.mjs workspace list
node src/main.mjs unpair
```

Start the tray app in development:

```bash
npm --prefix desktop start
```

Build the Windows installer:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\build-desktop.ps1
```

The build is unsigned. Output: `desktop/dist/Agent-Sidecar-Setup-<version>.exe`.

## Configuration

| Variable | Description |
|---|---|
| `SIDECAR_SERVER_URL` | Orchestration server URL (also written by `pair`) |
| `SIDECAR_DEVICE_TOKEN` | Device token returned by pairing |
| `SIDECAR_DEVICE_ID` | Device ID (optional) |
| `SIDECAR_DEVICE_NAME` | Device name (optional) |
| `SIDECAR_HOME` | Sidecar data directory, default `~/.agent-sidecar` |
| `SIDECAR_WORKSPACE_MODE` | `direct` (default) or `worktree` |

Environment variables take precedence over `config.json`. The device token is passed to child
processes through the environment, never through command-line arguments.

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
3. The server dispatches a step. The Sidecar prepares the workspace, injects context, and runs the agent.
4. Step, tool, output, usage, and review events stream back to the server.
5. Transcripts and memory stay local. The server keeps summaries and pointers.

The message types are listed in [docs/protocol.md](docs/protocol.md).

## Security

- Agents use your existing login or API key. The Sidecar does not store model credentials.
- `SIDECAR_*` environment variables are removed before an agent starts, so the device token is not
  exposed to it.
- Events and logs remove the device token and absolute local paths.
- File reads are limited to registered workspaces and to text files within size limits.
- Final changes are checked with workspace snapshots and hash patches. Agent tool allowlists are not
  treated as a security boundary.
- `direct` mode writes into the bound workspace. Keep important work committed or use `worktree` mode.

## Limitations

- This is a client. Without a compatible server it can pair and detect agents, but it cannot run tasks.
- The Windows installer is unsigned. Builds from source are also unsigned unless you add your own
  certificate.
- The desktop app is Windows x64. The Sidecar CLI is Node-based and mostly portable, but process
  management and some detection logic are Windows-first.
- There is no auto-update. New versions are published on GitHub Releases.
- Agent accounts, quotas, and licenses belong to their vendors.

## Verify a release

- Download from [Releases](https://github.com/xuan-Wb/agent-sidecar/releases). Each release lists the
  SHA-256 of the installer.
- Compare it locally:

```powershell
Get-FileHash .\Agent-Sidecar-Setup-0.1.0.exe -Algorithm SHA256
```

- Or build from the same tag with `scripts\build-desktop.ps1`. The installer is built from this
  repository's source; the server is not part of the build.

Security issues: see [SECURITY.md](SECURITY.md).

## Development

```bash
npm test
```

Tests are plain Node scripts (`node *.test.mjs` / `node *.test.js`); `scripts/run-tests.mjs` runs all of
them. They use temporary directories and do not touch your home directory or workspaces. CI runs the
same suite on Windows for pushes and pull requests.

See [CLAUDE.md](CLAUDE.md) for the architecture and contributor notes, and
[CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request.

## Documentation

- [docs/protocol.md](docs/protocol.md) — pairing and WebSocket messages
- [docs/agents.md](docs/agents.md) — supported agents and adding a profile
- [CLAUDE.md](CLAUDE.md) — contributor guide
- [CHANGELOG.md](CHANGELOG.md) — release notes
- [SECURITY.md](SECURITY.md) — vulnerability reporting

## Links

- Website (云枢): <https://yunshuhub.com> — the hosted service this client connects to; the server is
  not part of this repository.
- Releases: <https://github.com/xuan-Wb/agent-sidecar/releases>
- Protocol: [docs/protocol.md](docs/protocol.md)

## License

[MIT](LICENSE). Third-party agents and dependencies keep their own licenses.
