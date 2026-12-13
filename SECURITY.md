# Security Policy

## Reporting a vulnerability

Please do not open a public issue for security problems. Report privately to the repository owner
(GitHub: `xuan-Wb`) with:

- a description and impact,
- reproduction steps,
- affected version,
- logs with tokens and absolute paths removed.

## What to protect

- **Device token** — sent in the WebSocket query string and stored in `config.json` / Electron
  `safeStorage`. Never log it or include it in events.
- **Agent credentials** — the Sidecar does not store model API keys or logins. It must not read their
  values during detection.
- **Workspace contents** — file reads are restricted to registered workspaces and size limits. Review
  snapshots exclude `.git`, dependencies, data, logs, and secrets.

## Trust boundaries

- The paired orchestration server is trusted to dispatch tasks and request reads within registered
  workspaces.
- Agents are trusted to use their own tools; ACP cannot reliably restrict them. Use review snapshots
  and hash patches as the final check.
- CLI agents run with their own auto-approval/sandbox flags. Only bind workspaces you are willing to
  let an agent modify.

## Supported versions

Security fixes target the latest release. Older versions may not receive patches.
