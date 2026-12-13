# Contributing

Thanks for helping improve Agent Sidecar.

## Development setup

```bash
npm install
npm install --prefix desktop
npm test
```

Requirements: Windows 10/11 x64 for the desktop app; Node.js 22.12+ (24.9+ for DeepSeek Harness).
The packaged app uses Electron 45's built-in Node 24, so end users do not need Node.

## Before opening a PR

- Run `npm test` and make sure every test file passes.
- Keep changes focused. Do not reformat unrelated files.
- If you change an identifier (env var, path, branch prefix, ACP client name), update tests and docs in
  the same change.
- Do not commit `node_modules`, `desktop/dist`, logs, tokens, certificates, or real user data.
- Do not add telemetry or extra network calls. The Sidecar talks only to the paired server and the
  agents it launches.

## Code style

- `src/` uses ESM (`import`); `desktop/` uses CommonJS (`require`). Match the surrounding file.
- Comments and user-facing strings are Chinese; keep terminology consistent.
- Prefer adding an agent profile in `src/adapters/registry.mjs` over a new transport.
- Keep protocol changes backwards-compatible: ignore unknown message types and fields.

## Tests

Tests are plain Node scripts, not a framework:

```bash
node scripts/run-tests.mjs
```

Tests create temporary directories and must not touch `~/.agent-sidecar` or real workspaces. If a test
is flaky, rerun it once and mention it in the PR instead of hiding it.

## Reporting issues

Include:

- OS and version
- Agent(s) involved and their versions
- Sidecar version and whether it is the packaged app
- Relevant log lines **with tokens and absolute paths removed**

Security issues: see [SECURITY.md](SECURITY.md).
