// C5：ACP 会话池。按 agent + workspace + cwd 复用同一 task 的连续步骤。
// 默认不创建；只有 main.mjs 在 SIDECAR_SESSION_REUSE=1 时注入。
import path from 'node:path';
import { openPooledAcpSession } from './pooled-session.mjs';

const DEFAULT_TTL_MS = 5 * 60 * 1000;
const DEFAULT_MAX_SESSIONS = 2;
const DEFAULT_SWEEP_MS = 30 * 1000;
const DEFAULT_MAX_TURNS = 3;
const DEFAULT_MAX_CONTEXT_RATIO = 0.85;

function sessionKey({ agentKey, workspaceRef, cwd }) {
  const root = path.resolve(String(cwd || ''));
  // Windows 路径大小写不敏感，避免同一目录产生两个 key。
  const normalized = process.platform === 'win32' ? root.toLowerCase() : root;
  return `${String(agentKey)}|${String(workspaceRef || '')}|${normalized}`;
}

function contextRatio(usage) {
  if (!usage || typeof usage !== 'object') return 0;
  const used = Number(usage.used ?? usage.usedTokens ?? usage.contextUsed);
  const size = Number(usage.size ?? usage.contextSize ?? usage.contextWindow);
  if (!Number.isFinite(used) || !Number.isFinite(size) || size <= 0) return 0;
  return used / size;
}

export function createAcpSessionPool({
  ttlMs = DEFAULT_TTL_MS,
  maxSessions = DEFAULT_MAX_SESSIONS,
  sweepIntervalMs = DEFAULT_SWEEP_MS,
  maxTurnsPerSession = DEFAULT_MAX_TURNS,
  maxContextRatio = DEFAULT_MAX_CONTEXT_RATIO,
  allowAgents = null,
  createSession = openPooledAcpSession,
  now = () => Date.now(),
  logger = console,
} = {}) {
  const entries = new Map(); // key -> { key, taskId, handle, busy, lastUsedAt, timer, createdAt, turns }
  // CLI resume：只保存 session id，不保留进程；TTL 到期即遗忘。
  const resumeEntries = new Map(); // key -> { key, taskId, sessionId, lastUsedAt, timer }
  const allowed = allowAgents ? new Set(allowAgents.map(String)) : null;
  let closed = false;

  function allowsAgent(agentKey) {
    return !allowed || allowed.has(String(agentKey));
  }

  function keyFor(options) {
    return sessionKey(options);
  }

  function clearTimer(entry) {
    if (entry?.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
  }

  function scheduleTtl(entry) {
    clearTimer(entry);
    entry.timer = setTimeout(() => {
      entry.timer = null;
      if (entry.busy) {
        scheduleTtl(entry);
        return;
      }
      closeEntry(entry, 'ttl').catch(() => {});
    }, Math.max(1000, ttlMs));
    entry.timer.unref?.();
  }

  function clearResumeEntry(entry) {
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    if (resumeEntries.get(entry.key) === entry) resumeEntries.delete(entry.key);
  }

  function scheduleResumeTtl(entry) {
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      entry.timer = null;
      clearResumeEntry(entry);
    }, Math.max(1000, ttlMs));
    entry.timer.unref?.();
  }

  /** CLI resume：取同一 task/workspace 上一轮的 session id；没有则返回空。 */
  function resumeSessionFor(key, taskId) {
    const entry = resumeEntries.get(String(key));
    if (!entry) return '';
    if (Number(entry.taskId) !== Number(taskId)) {
      clearResumeEntry(entry);
      return '';
    }
    if (now() - entry.lastUsedAt > ttlMs) {
      clearResumeEntry(entry);
      return '';
    }
    return entry.sessionId;
  }

  /** CLI resume：记录本轮 session id；非正常结束则清空。 */
  function recordResume({ key, taskId, sessionId, stopReason, maxTurns = maxTurnsPerSession } = {}) {
    const k = String(key);
    const existing = resumeEntries.get(k);
    if (existing) clearResumeEntry(existing);
    if (!sessionId || stopReason !== 'end_turn' || maxTurns <= 0) return;
    const entry = {
      key: k,
      taskId: Number(taskId),
      sessionId: String(sessionId),
      lastUsedAt: now(),
      timer: null,
    };
    resumeEntries.set(k, entry);
    scheduleResumeTtl(entry);
  }

  async function closeEntry(entry, reason) {
    if (!entry) return;
    clearTimer(entry);
    if (entries.get(entry.key) === entry) entries.delete(entry.key);
    const handle = entry.handle;
    entry.handle = null;
    if (handle) {
      try { await handle.close(reason); } catch (err) {
        logger?.warn?.('[sidecar c5] close session failed:', err?.message || err);
      }
    }
  }

  function evictIdleIfNeeded() {
    while (entries.size >= maxSessions) {
      let oldest = null;
      for (const entry of entries.values()) {
        if (entry.busy) continue;
        if (!oldest || entry.lastUsedAt < oldest.lastUsedAt) oldest = entry;
      }
      if (!oldest) return false;
      closeEntry(oldest, 'max_sessions').catch(() => {});
      return true;
    }
    return true;
  }

  async function runTurn(options) {
    if (closed) throw new Error('pool_closed');
    const {
      agentKey, workspaceRef, cwd, taskId, profile,
      prompt, deltaPrompt = null, onUpdate, onPermissionRequest, timeoutMs, signal,
    } = options;
    const key = keyFor({ agentKey, workspaceRef, cwd });
    const nowMs = now();
    let entry = entries.get(key);

    // 不同任务不复用旧会话。
    if (entry && Number(entry.taskId) !== Number(taskId)) {
      await closeEntry(entry, 'task_changed');
      entry = null;
    }
    // 同一 key 正在跑：绝不杀掉它；本轮用一次性会话，结束即关。
    if (entry?.busy) {
      const handle = await createSession({ profile, cwd });
      try {
        const result = await handle.runTurn({
          prompt, onUpdate, onPermissionRequest, timeoutMs, signal,
        });
        return { ...result, reused: false, spawned: true, poolKey: key };
      } finally {
        await handle.close('ephemeral_busy');
      }
    }
    // TTL / 上下文水位 / 轮次上限：不可复用就关闭。
    if (entry) {
      const ratio = contextRatio(entry.lastContextUsage);
      const tooOld = nowMs - entry.lastUsedAt > ttlMs;
      const tooManyTurns = Number(entry.handle?.turns || 0) >= maxTurnsPerSession;
      const tooFull = ratio >= maxContextRatio;
      if (!entry.handle?.alive || tooOld || tooManyTurns || tooFull) {
        await closeEntry(entry, 'stale');
        entry = null;
      }
    }

    let reused = false;
    let handle = entry?.handle || null;
    if (handle) {
      reused = true;
    } else {
      if (!evictIdleIfNeeded()) {
        // 全部 busy：本轮用一次性会话，结束即关，绝不杀掉正在跑的步骤。
        handle = await createSession({ profile, cwd });
        try {
          const result = await handle.runTurn({
            prompt, onUpdate, onPermissionRequest, timeoutMs, signal,
          });
          return { ...result, reused: false, spawned: true, poolKey: key };
        } finally {
          await handle.close('ephemeral');
        }
      }
      handle = await createSession({ profile, cwd });
      entry = {
        key,
        taskId: Number(taskId),
        handle,
        busy: false,
        lastUsedAt: nowMs,
        lastContextUsage: null,
        createdAt: nowMs,
        timer: null,
      };
      entries.set(key, entry);
    }

    entry.busy = true;
    clearTimer(entry);
    // C 臂：只有复用已有会话时才用增量上下文。
    const turnPrompt = reused && deltaPrompt ? deltaPrompt : prompt;
    let result;
    try {
      result = await handle.runTurn({
        prompt: turnPrompt, onUpdate, onPermissionRequest, timeoutMs, signal,
      });
    } catch (err) {
      entry.busy = false;
      await closeEntry(entry, 'turn_error');
      // 复用会话在没有任何输出前失效：允许 runner 自动回退一次新会话。
      if (reused
        && err?.noOutput
        && err?.code !== 'ABORTED'
        && err?.code !== 'TIMEOUT') {
        err.reuseFailed = true;
      }
      throw err;
    }

    entry.busy = false;
    entry.lastUsedAt = now();
    entry.lastContextUsage = result.contextUsage || null;
    const ratio = contextRatio(result.contextUsage);
    const tooManyTurns = Number(result.turns || 0) >= maxTurnsPerSession;
    if (result.stopReason !== 'end_turn' || ratio >= maxContextRatio || tooManyTurns) {
      await closeEntry(entry, result.stopReason !== 'end_turn' ? 'not_end_turn' : 'context_full');
    } else {
      scheduleTtl(entry);
    }
    return {
      ...result,
      reused,
      spawned: !reused,
      deltaUsed: reused && Boolean(deltaPrompt),
      poolKey: key,
      contextRatio: ratio,
    };
  }

  async function closeTask(taskId, reason = 'task_done') {
    const id = Number(taskId);
    if (!Number.isInteger(id) || id <= 0) return 0;
    let count = 0;
    for (const entry of [...entries.values()]) {
      if (Number(entry.taskId) !== id) continue;
      count += 1;
      await closeEntry(entry, reason);
    }
    for (const entry of [...resumeEntries.values()]) {
      if (Number(entry.taskId) !== id) continue;
      count += 1;
      clearResumeEntry(entry);
    }
    return count;
  }

  async function closeKey(key, reason = 'manual') {
    const k = String(key);
    let closedAny = false;
    const entry = entries.get(k);
    if (entry) {
      await closeEntry(entry, reason);
      closedAny = true;
    }
    const resume = resumeEntries.get(k);
    if (resume) {
      clearResumeEntry(resume);
      closedAny = true;
    }
    return closedAny;
  }

  async function closeIdle() {
    for (const entry of [...entries.values()]) {
      if (!entry.busy) await closeEntry(entry, 'idle_sweep');
    }
    for (const entry of [...resumeEntries.values()]) clearResumeEntry(entry);
  }

  async function shutdown() {
    closed = true;
    for (const entry of [...entries.values()]) {
      await closeEntry(entry, 'shutdown');
    }
    for (const entry of [...resumeEntries.values()]) clearResumeEntry(entry);
  }

  const sweep = setInterval(() => {
    if (closed) return;
    for (const entry of [...entries.values()]) {
      if (entry.busy) continue;
      if (now() - entry.lastUsedAt > ttlMs) closeEntry(entry, 'ttl_sweep').catch(() => {});
    }
    for (const entry of [...resumeEntries.values()]) {
      if (now() - entry.lastUsedAt > ttlMs) clearResumeEntry(entry);
    }
  }, Math.max(1000, sweepIntervalMs));
  sweep.unref?.();

  function stats() {
    return {
      size: entries.size,
      resumeSize: resumeEntries.size,
      entries: [...entries.values()].map((entry) => ({
        key: entry.key,
        taskId: entry.taskId,
        busy: entry.busy,
        turns: Number(entry.handle?.turns || 0),
        alive: Boolean(entry.handle?.alive),
        idleMs: now() - entry.lastUsedAt,
      })),
      resumes: [...resumeEntries.values()].map((entry) => ({
        key: entry.key,
        taskId: entry.taskId,
        idleMs: now() - entry.lastUsedAt,
      })),
    };
  }

  return {
    keyFor,
    allowsAgent,
    runTurn,
    resumeSessionFor,
    recordResume,
    closeTask,
    closeKey,
    closeIdle,
    shutdown,
    stats,
    get size() { return entries.size + resumeEntries.size; },
  };
}
