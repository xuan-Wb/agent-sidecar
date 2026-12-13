# Sidecar ↔ Server Protocol

This document describes the messages the Sidecar exchanges with a compatible orchestration server.
The server implementation is **not** part of this repository; this is the client-side contract.

## Pairing

`POST <server>/api/platform/devices/claim`

```json
{
  "code": "123456",
  "name": "My PC",
  "platform": "win32",
  "sidecarVersion": "0.1.0"
}
```

Response:

```json
{ "deviceId": 12, "token": "<device-token>" }
```

The Sidecar stores `serverUrl`, `deviceId`, `token`, `deviceName` in
`~/.agent-sidecar/config.json` (mode `0600`). The desktop app stores the token encrypted with
Electron `safeStorage`.

## WebSocket connection

```text
ws(s)://<server>/api/platform/ws/device?token=<device-token>
```

- The token is part of the query string; **never log the URL**.
- Heartbeat every 25s: `{ v: 1, type: 'heartbeat', payload: { runs, sidecarVersion } }`.
- Missing `heartbeat.ok` for 3 intervals terminates the socket. Reconnect backoff: 1s → 30s.

## Envelope

Outbound:

```json
{ "v": 1, "type": "step.started", "ts": 1760000000000, "payload": { } }
```

Inbound:

```json
{ "v": 1, "type": "dispatch.step", "payload": { } }
```

Unknown `type` or unknown fields must be ignored.

## Inbound messages (server → sidecar)

| Type | Purpose | Key payload fields |
|---|---|---|
| `dispatch.step` | Run a step | `runId`, `stepId`, `taskId`, `workspaceRef`, `goal`, `agentKey`, `attempt`, `context*` |
| `cancel.step` | Cancel a run/step | `runId`, `taskId` |
| `review.request` | Run reviewer | `taskId`, `stepId`, `background`, `supplements` |
| `review.cancel` | Stop reviewer | `taskId`, `stepId` |
| `approval.decided` | Resolve an approval | `approvalId`, `decision` |
| `context.read.result` | Response to a context read | `requestId`, `resource`, `id`, `text`, `error` |
| `memory.persist` | Persist memory batch | `taskId`, `round`, `items`, `summaries` |
| `memory.purge` | Delete local memory | `taskId` / item ids |
| `chat.message` | Project chat message | `eventId`, `threadTaskId`, `projectId`, `role`, `kind`, `content`, `meta` |
| `project.state` | Project state snapshot | `projectId`, `version`, `sections` |
| `chat.fetch.request` | Read earlier chat | `requestId`, `threadTaskId`, `beforeId`, `limit` |
| `transcript.fetch.request` | Read step transcript | `requestId`, `taskId`, `stepId`, `offset`, `maxChars` |
| `file.read.request` | Read a workspace file | `requestId`, `workspaceRef`, `path`, `offset`, `maxChars` |
| `chat.purge` / `state.purge` | Delete local copies | `threadTaskId` / `projectId` |
| `task.purge` / `project.purge` | Delete task/project data | `taskId` / `projectId`, `threadTaskIds`, `taskIds` |
| `task.diff.request` | Return workspace diff | `taskId` |
| `task.merge` | Merge task branch (worktree mode) | `taskId` |
| `hello.ok` / `heartbeat.ok` | Handshake/heartbeat responses | — |

## Outbound messages (sidecar → server)

### Registration and health

- `agent.registered` — one card per detected agent. First `status: 'probing'`, then
  `online` / `unavailable`.
  Fields: `agentKey`, `agentType`, `displayName`, `transport`, `version`, `status`, `probeError`,
  `model`, `capabilities`, `auth`, `features`.
- `heartbeat` — active run IDs and `sidecarVersion`.

### Step lifecycle

- `step.received` — sent immediately after `dispatch.step`, before workspace preparation.
- `step.started` — execution actually began.
- `step.output` — incremental stdout/assistant text.
- `step.event` — structured agent event (tool call, message, usage, etc.).
- `step.completed` / `step.failed` / `step.blocked` — terminal step states.
- `usage` — token usage for the step (when supplied by the agent).

### Review

- `approval.request` — agent asks for a decision.
- `review.started` / `review.result` — reviewer lifecycle and verdict.

### Sessions

- `session.start`, `session.reuse`, `session.error`, `session.shutdown` — ACP live session reuse
  and CLI resume events.

### Local reads / memory

- `chat.ack`, `state.ack` — local mirror acknowledgement.
- `chat.fetch.result`, `transcript.fetch.result`, `file.read.result` — read responses.
- `purge.done` — local purge acknowledgement.
- `task.diff.result`, `task.merge.result` — worktree diff/merge results.
- `memory.persisted`, `memory.purged` — local memory persistence results.
- `context.read.audit` — audit record for an on-demand context read.

## Notes

- The server is the source of truth for task/step state. The Sidecar reports facts; it does not decide
  whether a task is complete.
- The Sidecar never sends absolute local paths or the device token in payloads.
- File reads are restricted to registered workspaces and to text files within size limits.
- Memory/context text is treated as data. Delimiters and instruction markers are neutralized before
  being given to an agent.
