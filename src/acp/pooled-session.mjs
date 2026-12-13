// C5 Phase 1：可跨 turn 复用的 ACP 会话。
// 只被 session-pool 使用；默认路径仍走 adapters/acp.mjs 的 runAcpTurn。
import crypto from 'node:crypto';
import fs from 'node:fs';
import { Readable, Writable } from 'node:stream';
import {
  client, methods, ndJsonStream, PROTOCOL_VERSION,
} from '@agentclientprotocol/sdk';
import {
  buildAcpLaunchSpec,
  pickAcpModel,
  permissionTitle,
  permissionPreview,
  selectPermissionOption,
} from '../adapters/acp.mjs';
import {
  spawnAgentProcess, stopTree, waitForSpawnOutcome,
  abortedError, timedOutError, spawnFailureError,
} from '../adapters/process.mjs';

const MAX_TEXT_CHARS = 200_000;

function sleep(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

function withTimeout(promise, ms, error) {
  let timer = null;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(error || new Error('timeout')), ms);
      timer.unref?.();
    }),
  ]).finally(() => { if (timer) clearTimeout(timer); });
}

function sessionRefFor(sessionId) {
  return crypto.createHash('sha256').update(String(sessionId)).digest('hex').slice(0, 10);
}

function emptyUsage() {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
}

/**
 * 从 PromptResponse 提取 token。
 * 优先 response.usage；兼容 _meta.quota.token_count。
 * previous 是同一 session 上一轮的累计值；返回 delta 供成本统计使用。
 */
export function extractPromptUsage(response, previous = null) {
  if (!response || typeof response !== 'object') return null;
  let source = null;
  let raw = null;
  if (response.usage && typeof response.usage === 'object') {
    source = 'response.usage';
    raw = response.usage;
  } else if (response._meta?.quota?.token_count && typeof response._meta.quota.token_count === 'object') {
    source = 'meta.quota';
    raw = response._meta.quota.token_count;
  }
  if (!raw) return null;

  const current = {
    inputTokens: Number(raw.inputTokens ?? raw.input_tokens) || 0,
    outputTokens: Number(raw.outputTokens ?? raw.output_tokens) || 0,
    cacheReadTokens: Number(
      raw.cachedReadTokens ?? raw.cachedInputTokens ?? raw.cached_input_tokens ?? raw.cacheReadTokens
    ) || 0,
    cacheWriteTokens: Number(
      raw.cachedWriteTokens ?? raw.cache_creation_input_tokens ?? raw.cacheWriteTokens
    ) || 0,
  };
  const base = previous ? { ...emptyUsage(), ...previous } : emptyUsage();
  // 任一字段变小说明 session 被重建/重置，delta 直接取 current。
  const reset = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']
    .some((key) => current[key] < base[key]);
  const delta = reset
    ? { ...current }
    : {
      inputTokens: current.inputTokens - base.inputTokens,
      outputTokens: current.outputTokens - base.outputTokens,
      cacheReadTokens: current.cacheReadTokens - base.cacheReadTokens,
      cacheWriteTokens: current.cacheWriteTokens - base.cacheWriteTokens,
    };
  return { current, delta, source, reset };
}

function applyUpdate(stats, update, onUpdate) {
  const type = update?.sessionUpdate;
  if (type === 'agent_message_chunk') {
    const text = update.content?.text || '';
    if (stats.text.length < MAX_TEXT_CHARS) {
      const room = MAX_TEXT_CHARS - stats.text.length;
      stats.text += text.slice(0, room);
      if (text.length > room) stats.textTruncated = true;
    } else {
      stats.textTruncated = true;
    }
    onUpdate({ type: 'text', text });
    return;
  }
  if (type === 'tool_call' || type === 'tool_call_update') {
    const entry = {
      toolCallId: update.toolCallId,
      title: update.title,
      kind: update.kind,
      status: update.status,
    };
    stats.toolCalls.push(entry);
    onUpdate({ type: 'tool', ...entry });
    return;
  }
  if (type === 'usage_update') {
    stats.usage = update;
    onUpdate({ type: 'usage', usage: update });
  }
}

/**
 * 打开一个可复用的 ACP 会话（进程 + 连接 + session 常驻）。
 * 失败时清理进程并抛出；调用方负责 close。
 */
export async function openPooledAcpSession({
  profile,
  cwd,
  launchSpec = null,
  initTimeoutMs = 60000,
  cancelGraceMs = 500,
  logger = console,
}) {
  if (!cwd || !fs.existsSync(cwd)) throw new Error(`工作区不存在：${cwd}`);
  const spec = launchSpec || buildAcpLaunchSpec(profile);
  const child = spawnAgentProcess(spec, {
    cwd,
    detached: process.platform !== 'win32',
  });
  let stderr = '';
  let spawnError = null;
  child.stderr.on('data', (buf) => { stderr = (stderr + buf.toString()).slice(-8000); });
  child.on('error', (err) => { spawnError = spawnError || err; });

  let connection = null;
  let session = null;
  let sessionId = null;
  let model = null;
  let alive = false;
  let closed = false;
  let closePromise = null;
  let activeTurn = null;
  let lastUsage = null;
  let turns = 0;

  function autoAllow(ctx) {
    const options = ctx.params?.options || [];
    const allow = options.find((o) => o.kind === 'allow_once')
      || options.find((o) => o.kind === 'allow_always')
      || options[0];
    return allow
      ? { outcome: { outcome: 'selected', optionId: allow.optionId } }
      : { outcome: { outcome: 'cancelled' } };
  }

  async function handlePermission(ctx, turn) {
    const onPermissionRequest = turn.onPermissionRequest;
    if (!onPermissionRequest) return autoAllow(ctx);
    const options = (ctx.params?.options || []).slice(0, 8).map((option) => ({
      optionId: String(option.optionId ?? '').slice(0, 128),
      kind: String(option.kind ?? '').slice(0, 32),
      name: String(option.name ?? '').slice(0, 80),
    }));
    let decision = null;
    try {
      decision = await Promise.race([
        onPermissionRequest({
          requestId: ctx.requestId,
          title: permissionTitle(ctx.params),
          preview: permissionPreview(ctx.params),
          options,
        }),
        new Promise((resolve) => {
          if (!turn.signal) return resolve(null);
          if (turn.signal.aborted) return resolve(null);
          turn.signal.addEventListener('abort', () => resolve(null), { once: true });
        }),
      ]);
    } catch {
      return { outcome: { outcome: 'cancelled' } };
    }
    if (!decision || decision.decision !== 'approve') {
      return { outcome: { outcome: 'cancelled' } };
    }
    const chosen = selectPermissionOption(ctx.params, decision);
    return chosen
      ? { outcome: { outcome: 'selected', optionId: chosen.optionId } }
      : { outcome: { outcome: 'cancelled' } };
  }

  const app = client({ name: 'agent-sidecar-pool' })
    .onRequest(methods.client.session.requestPermission, async (ctx) => {
      const turn = activeTurn;
      if (!turn) return { outcome: { outcome: 'cancelled' } };
      return handlePermission(ctx, turn);
    });

  const startedAt = Date.now();
  try {
    const startError = await waitForSpawnOutcome(child);
    if (startError) throw spawnFailureError(startError);

    connection = app.connect(ndJsonStream(
      Writable.toWeb(child.stdin),
      Readable.toWeb(child.stdout)
    ));
    alive = true;
    connection.closed.then(() => { alive = false; }).catch(() => { alive = false; });
    const ctx = connection.agent;

    await withTimeout(ctx.request(methods.agent.initialize, {
      protocolVersion: PROTOCOL_VERSION,
      clientInfo: { name: 'agent-sidecar-pool', version: '0.1.0' },
      clientCapabilities: {},
    }), initTimeoutMs, new Error('ACP initialize 超时'));

    session = await withTimeout(
      ctx.buildSession({ cwd, mcpServers: [] }).start(),
      initTimeoutMs,
      new Error('ACP session/new 超时')
    );
    sessionId = String(session.sessionId || '');
    if (!sessionId) throw new Error('session/new 未返回 sessionId');
    model = pickAcpModel(session.newSessionResponse?.configOptions);
  } catch (err) {
    try { connection?.close(); } catch { /* ignore */ }
    await stopTree(child);
    alive = false;
    closed = true;
    throw spawnError && !String(err?.message || '').includes('spawn')
      ? spawnFailureError(spawnError)
      : err;
  }

  async function runTurn({
    prompt,
    onUpdate = () => {},
    onPermissionRequest = null,
    timeoutMs = 900000,
    signal,
  } = {}) {
    if (closed || !alive) throw new Error('session_closed');
    if (activeTurn) throw new Error('session_busy');

    const turn = {
      onUpdate,
      onPermissionRequest,
      signal,
      aborted: false,
      timedOut: false,
      rejectAbort: null,
    };
    activeTurn = turn;
    const stats = { text: '', toolCalls: [], usage: null, stopReason: null, textTruncated: false };
    const turnStartedAt = Date.now();
    let firstOutputMs = null;
    const abortPromise = new Promise((_, reject) => { turn.rejectAbort = reject; });
    abortPromise.catch(() => {});
    const abort = () => {
      if (turn.aborted) return;
      turn.aborted = true;
      turn.rejectAbort?.(turn.timedOut ? timedOutError() : abortedError());
    };
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    const killer = setTimeout(() => { turn.timedOut = true; abort(); }, timeoutMs);
    killer.unref?.();

    try {
      if (turn.aborted) throw timedOutError();
      const promptPromise = session.prompt(String(prompt ?? ''));
      promptPromise.catch(() => {});
      let response = null;
      for (;;) {
        if (turn.aborted) break;
        const msg = await Promise.race([session.nextUpdate(), abortPromise]);
        if (msg.kind === 'stop') {
          stats.stopReason = msg.stopReason;
          response = msg.response;
          break;
        }
        if (firstOutputMs == null) firstOutputMs = Date.now() - turnStartedAt;
        applyUpdate(stats, msg.update, onUpdate);
      }

      if (turn.aborted) {
        // 先通知 cancel，再按 grace 等待 prompt settle；随后由 pool 关闭 session。
        try {
          await connection.agent.notify(methods.agent.session.cancel, { sessionId });
        } catch { /* ignore */ }
        try {
          await Promise.race([promptPromise, sleep(cancelGraceMs)]);
        } catch { /* ignore */ }
        throw turn.timedOut ? timedOutError() : abortedError();
      }

      const settled = response || await promptPromise.catch(() => null);
      const usage = extractPromptUsage(settled, lastUsage);
      if (usage) lastUsage = usage.current;
      turns += 1;
      return {
        ...stats,
        sessionId,
        sessionRef: sessionRefFor(sessionId),
        modelId: model?.modelId || '',
        tokenUsage: usage?.delta || null,
        tokenTotal: usage?.current || null,
        tokenSource: usage?.source || null,
        contextUsage: stats.usage,
        stopReason: stats.stopReason || settled?.stopReason || null,
        firstOutputMs,
        turnMs: Date.now() - turnStartedAt,
        turns,
      };
    } catch (err) {
      // 供 session-pool 判断「复用会话在无输出前失效」，以便自动回退新建会话。
      try { err.noOutput = !stats.text && !stats.toolCalls.length && !stats.usage; } catch { /* ignore */ }
      throw err;
    } finally {
      clearTimeout(killer);
      signal?.removeEventListener('abort', abort);
      if (activeTurn === turn) activeTurn = null;
    }
  }

  async function close(reason = 'close') {
    if (closePromise) return closePromise;
    closed = true;
    alive = false;
    closePromise = (async () => {
      if (activeTurn) {
        try { activeTurn.rejectAbort?.(abortedError()); } catch { /* ignore */ }
      }
      try {
        if (session && connection) {
          await Promise.race([
            connection.agent.request(methods.agent.session.close, { sessionId }),
            sleep(1500),
          ]).catch(() => {});
        }
      } catch { /* ignore */ }
      try { session?.dispose(); } catch { /* ignore */ }
      try { connection?.close(); } catch { /* ignore */ }
      await stopTree(child);
      logger?.info?.(`[sidecar c5] session closed (${reason}) ${sessionRefFor(sessionId || '')}`);
    })();
    return closePromise;
  }

  return {
    get alive() { return alive && !closed; },
    get sessionId() { return sessionId; },
    get sessionRef() { return sessionRefFor(sessionId || ''); },
    get modelId() { return model?.modelId || ''; },
    get cwd() { return cwd; },
    get turns() { return turns; },
    get lastUsage() { return lastUsage; },
    get stderrTail() { return stderr; },
    startedAt,
    runTurn,
    close,
  };
}

export { sessionRefFor, applyUpdate, sleep };
