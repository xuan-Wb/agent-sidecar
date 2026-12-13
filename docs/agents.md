# Supported Agents

Agent profiles live in `src/adapters/registry.mjs`. The Sidecar does **not** bundle any agent; it
detects and launches the user's own installation.

## Profiles

| agentKey | Agent | Transport | Launch / binary | Auth detection |
|---|---|---|---|---|
| `claude` | Claude Code | ACP | `claude-agent-acp` | Claude CLI login |
| `deepseek` | DeepSeek Harness | ACP | `dsh` | `~/.dsh/.credentials.yaml` |
| `codex` | OpenAI Codex | CLI | `codex exec --json` | `OPENAI_API_KEY` / `CODEX_API_KEY` / `~/.codex/auth.json` |
| `codebuddy` | 腾讯 CodeBuddy / WorkBuddy | CLI | `codebuddy` / WorkBuddy bundled CLI | `CODEBUDDY_API_KEY` / `CODEBUDDY_AUTH_TOKEN` / `~/.codebuddy` |
| `cursor` | Cursor CLI | ACP | `cursor-agent acp` | `CURSOR_API_KEY` / `~/.cursor` |
| `opencode` | opencode | ACP | `opencode acp` | API keys / `~/.local/share/opencode/auth.json` |
| `gemini` | Gemini CLI | ACP | `gemini --acp` | `GEMINI_API_KEY` / `GOOGLE_API_KEY` / `~/.gemini/oauth_creds.json` |
| `qwen` | Qwen Code | ACP | `qwen --acp` | `QWEN_API_KEY` / `DASHSCOPE_API_KEY` / `~/.qwen` |
| `copilot` | GitHub Copilot CLI | CLI | `copilot --output-format=json` | `COPILOT_GITHUB_TOKEN` / `GH_TOKEN` / `GITHUB_TOKEN` / `~/.copilot` |

Detection only checks whether binaries, env vars, or credential files exist. It **never reads secret
values**. The desktop "本机环境" page and the server device page use the same detection logic
(`src/env-check.mjs`).

## ACP vs CLI

- **ACP** (`acp`): an agent exposes an Agent Client Protocol server. The Sidecar launches it, performs
  an explicit `initialize` handshake, then `session/new`. ACP agents can report skills/MCP names.
- **CLI** (`cli`): the Sidecar spawns a headless CLI, writes the prompt to stdin, and parses JSONL.
  CLI agents cannot ask for per-action approval; they run with the agent's own sandbox/auto-approve
  flags. `capabilities.permissionMode = 'auto'` marks this.

## Adding an agent

1. Add a profile to `AGENT_PROFILES` with `agentKey`, `agentType`, `displayName`, `transport`,
   `binaryNames`, launch args, `capabilities`, and `auth`.
2. For ACP, set `acp: { launch: 'binary' | '<package>', args: [...] }`.
3. For CLI, set `cli.parser` (add a parser in `src/adapters/jsonl.mjs`), `args`, and `prompt: 'stdin'`.
4. If the CLI has version-dependent flags, add `argsVariants`. Variants are only tried when the process
   exits before producing any output.
5. Update `src/agents.test.mjs` and `src/adapters/registry.test.mjs` fixtures.
6. Do not add a new transport unless the existing ACP/CLI paths cannot express the agent.

## Session reuse

- ACP: `src/acp/session-pool.mjs` reuses a live ACP session for consecutive steps in the same task,
  workspace, and agent. Failures before output fall back to a fresh session.
- CLI: Codex uses `exec resume <thread_id>`, CodeBuddy uses `--resume <session_id>`. Copilot has no
  verified resume path.
- Reuse is best-effort; correctness must never depend on it.

## Environment passed to agents

The Sidecar inherits the user's environment but strips its own variables:

```text
SIDECAR_*        removed
```

Agents keep their own `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `CODEBUDDY_API_KEY`, etc. The device
token must never be visible to an agent.

## Known limitations

- WorkBuddy's bundled CLI is headless and cannot run `/login`; use the standalone CodeBuddy CLI or set
  `CODEBUDDY_API_KEY`.
- Codex may be blocked by a local provider with no usable model; detection only checks the binary.
- Copilot flag names vary by version; `argsVariants` handles startup-time `unknown option` failures.
- Cursor/opencode/Gemini/Qwen are wired but not all are verified on every OS.
