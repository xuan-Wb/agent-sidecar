import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getWorkspace } from '../workspace/refs.mjs';
import { prepareWorkspace, withWorkspaceLock } from '../workspace/worktree.mjs';
import { runAgentTurn } from '../acp/runner.mjs';
import { openStore } from '../memory/store.mjs';
import { summarizeStepLocally } from '../memory/summarize.mjs';
import { packContext } from '../memory/pack.mjs';
import { createContextChannel } from '../context/channel.mjs';

const SIDECAR_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const HOME_DIR = os.homedir();
const MAX_MESSAGE_CHARS = 1000;
const MAX_SUMMARY_CHARS = 32000;
// 本地 transcript 上限；超出后只保留前 128KB，避免无限膨胀。
const MAX_TRANSCRIPT_CHARS = 128 * 1024;
const REVIEW_VERDICTS = new Set(['no_change', 'fixed', 'conflict', 'failed']);
const EMPTY_REVIEW_REPORT = () => ({ text: '', files: [], applied: [], conflicts: [] });
const META_WAIT_MS = 15000;
// 同一 run 的连续补充在 8 秒内合并成一次审查；测试可用 payload.debounceMs 覆盖。
const IMMEDIATE_REVIEW_DEBOUNCE_MS = 8000;

function sidecarHomeDir() {
  return process.env.SIDECAR_HOME || path.join(HOME_DIR, '.agent-sidecar');
}

/** 事件里不出现本地绝对路径（Home/Sidecar/工作区），只替换本机路径，不动正常文本。 */
function redact(text, ...workspacePaths) {
  let out = String(text ?? '');
  if (SIDECAR_DIR) out = out.split(SIDECAR_DIR).join('<sidecar>');
  for (const workspacePath of workspacePaths) {
    if (workspacePath) out = out.split(workspacePath).join('<workspace>');
  }
  const home = sidecarHomeDir();
  if (home) out = out.split(home).join('<sidecar-home>');
  if (HOME_DIR) out = out.split(HOME_DIR).join('<home>');
  return out;
}

/** 审查结果回传前脱敏：报告文本/diff/错误里可能带快照或工作区绝对路径。 */
function sanitizeReview(outcome, ...paths) {
  if (!outcome || typeof outcome !== 'object') return outcome;
  const sanitized = { ...outcome };
  if (sanitized.report && typeof sanitized.report === 'object') {
    sanitized.report = {
      ...sanitized.report,
      text: redact(sanitized.report.text || '', ...paths).slice(0, MAX_SUMMARY_CHARS),
    };
  }
  if (sanitized.diff) sanitized.diff = redact(sanitized.diff, ...paths);
  if (sanitized.error) sanitized.error = redact(sanitized.error, ...paths).slice(0, MAX_MESSAGE_CHARS);
  return sanitized;
}

/**
 * Agent 主动举手：最终输出里出现 `NEEDS_INPUT: 问题` 时，本步骤应暂停等用户回答，
 * 而不是当作正常完成。只认独立一行的标记，避免把普通文本误判成阻塞。
 * @returns {string} 问题文本；没有则为空字符串
 */
export function extractNeedsInput(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  for (const line of lines) {
    // 先去掉行首 markdown 列表/引用/标题符号和 ** 强调，模型常把标记写在这些格式里。
    const cleaned = line
      .trim()
      .replace(/^[-*>#\s]+/, '')
      .replace(/\*\*/g, '')
      .trim();
    const match = cleaned.match(/^(NEEDS[ _]INPUT|BLOCKED)\s*[:：]\s*(.+)$/i);
    if (match && match[2].trim()) return match[2].trim().slice(0, 2000);
  }
  return '';
}

/** 审查管理器返回值必须可观测：空值/未知 verdict 一律按 failed，不静默通过。 */
function normalizeReviewOutcome(outcome) {
  const value = outcome && typeof outcome === 'object' ? outcome : {};
  if (REVIEW_VERDICTS.has(value.verdict)) return value;
  return {
    ...value,
    verdict: 'failed',
    report: value.report && typeof value.report === 'object' ? value.report : EMPTY_REVIEW_REPORT(),
    error: value.error || 'invalid_review_result',
  };
}

export function createExecutor({
  send,
  getConfig,
  runTurn = runAgentTurn,
  maxConcurrent = 2,
  permissionMode = 'ask',
  // 必须 ≥ 服务端 platform_approval_timeout_seconds（默认 120s）；150s 是本地兜底，
  // 用于服务端无法应答时避免 Promise 永久悬挂。
  approvalTimeoutMs = 150000,
  reviewManager = null,
  // 本地记忆库可注入（测试用）；默认惰性打开 sidecar-home/memory/memory.db。
  memoryStore = null,
  // C5：会话池只在 main.mjs 显式开启时注入；默认 null，行为完全不变。
  sessionPool = null,
}) {
  const storeInjected = Boolean(memoryStore);
  let localStore = memoryStore;
  let localStoreOpened = Boolean(memoryStore);
  function getMemoryStore() {
    if (!localStoreOpened) {
      localStoreOpened = true;
      try {
        localStore = openStore();
      } catch {
        localStore = null;
      }
    }
    return localStore;
  }

  // 懒加载的本地库在空闲时关闭，释放文件句柄（Windows 上否则会阻止删除目录）。
  // 注入的 store 由调用方负责关闭。
  function releaseStoreIfIdle() {
    if (storeInjected || running !== 0 || !localStore) return;
    try { localStore.close(); } catch { /* ignore */ }
    localStore = null;
    localStoreOpened = false;
  }

  // 把步骤原文与规则摘要写入本地库。任何失败都只记日志，绝不影响步骤完成。
  function persistStepMemory({
    taskId, stepId, runId, goal, stepName, transcript, output,
  }) {
    try {
      const store = getMemoryStore();
      if (!store) return null;
      const taskNumber = Number(taskId);
      const stepNumber = Number(stepId);
      if (!Number.isSafeInteger(taskNumber) || !Number.isSafeInteger(stepNumber)) return null;

      const ok = store.recordTranscript({
        taskId: taskNumber,
        stepId: stepNumber,
        runId: Number.isSafeInteger(Number(runId)) ? Number(runId) : null,
        content: transcript?.text || '',
      });
      if (!ok) return null;

      const localRef = `mem_${taskNumber}_${stepNumber}`;
      store.recordSummary({
        taskId: taskNumber,
        stepId: stepNumber,
        level: 'step',
        summary: summarizeStepLocally({
          goal,
          stepName,
          output,
          toolCount: transcript?.toolCount || 0,
        }),
        localRef,
      });
      return localRef;
    } catch (err) {
      console.error('[sidecar] 本地记忆写入失败：', err?.message || err);
      return null;
    }
  }

  // 派发携带的云端记忆与本地条目详情合并；无记忆或任何失败都原样返回 context。
  function packMemoryContext(context, memory) {
    try {
      const hasItems = Array.isArray(memory?.items) && memory.items.length > 0;
      const hasSummaries = Array.isArray(memory?.summaries) && memory.summaries.length > 0;
      if (!hasItems && !hasSummaries) return context;
      // 只有条目才需要本地详情；摘要不访问本地库，避免无谓打开。
      const store = hasItems ? getMemoryStore() : null;
      return packContext(context, memory, { store });
    } catch (err) {
      console.error('[sidecar] 记忆合并失败，使用原始上下文：', err?.message || err);
      return context;
    }
  }

  const active = new Map();        // runId -> controller
  const activeByStep = new Map();  // stepKey -> { runId, controller }
  let running = 0;
  const pendingApprovals = new Map(); // requestRef -> { resolve, timer, runId }
  let approvalSeq = 0;
  const runReviews = new Map();    // runId -> { supplements: Map, reviewerAgentKey, timeoutMs }
  const runMeta = new Map();       // runId -> { stepId, taskId, agentKey, workspacePath, cwd, ... }
  const pendingImmediate = new Map(); // runId -> { timer, base, latest, controller, deferred }
  // D4：每次 run 的资料阅读通道（索引文件 + 本地 HTTP），run 结束即关闭并清理。
  const contextChannels = new Map(); // runId -> channel

  // 把 ACP 权限请求转到云端，等待 approval.decided；超时/断线/run 结束都会 resolve，绝不悬挂。
  function requestApproval(runId, stepId, taskId, request, workspacePath, runCwd) {
    return new Promise((resolve) => {
      // ACP requestId 在每个会话内独立递增，并发 run 会撞号；拼上 runId 保证唯一。
      const requestRef = `${Number(runId)}:${String(request.requestId ?? `local-${++approvalSeq}`)}`;
      const timer = setTimeout(() => {
        pendingApprovals.delete(requestRef);
        resolve({ decision: 'reject', reason: 'timeout' });
      }, approvalTimeoutMs);
      timer.unref?.();
      pendingApprovals.set(requestRef, { resolve, timer, runId: Number(runId) });

      send('approval.request', {
        runId,
        stepId,
        taskId,
        requestRef,
        title: redact(request.title, workspacePath, runCwd),
        preview: redact(request.preview || '', workspacePath, runCwd),
        options: request.options,
      });
    });
  }

  function resolveApproval(payload = {}) {
    const requestRef = String(payload.requestRef ?? '');
    const entry = pendingApprovals.get(requestRef);
    if (!entry) return false;
    if (payload.runId != null && Number(payload.runId) !== entry.runId) return false;
    clearTimeout(entry.timer);
    pendingApprovals.delete(requestRef);
    entry.resolve({
      decision: payload.decision === 'approve' ? 'approve' : 'reject',
      optionId: payload.optionId,
    });
    return true;
  }

  function cancelApprovalsForRun(runId) {
    for (const [requestRef, entry] of pendingApprovals) {
      if (entry.runId !== Number(runId)) continue;
      clearTimeout(entry.timer);
      pendingApprovals.delete(requestRef);
      entry.resolve({ decision: 'reject', reason: 'run_ended' });
    }
  }

  function ensureReviewState(runId) {
    const key = Number(runId);
    if (!runReviews.has(key)) {
      runReviews.set(key, {
        supplements: new Map(),
        reviewerAgentKey: null,
        timeoutMs: 300000,
      });
    }
    return runReviews.get(key);
  }

  // 补充按 id 去重：派发携带的 + 运行中 review.request 的都要进终审上下文。
  function addReviewSupplements(runId, supplements = [], options = {}) {
    const state = ensureReviewState(runId);
    for (const item of Array.isArray(supplements) ? supplements : []) {
      if (!item || item.id == null) continue;
      state.supplements.set(Number(item.id), {
        id: Number(item.id),
        scope: String(item.scope || 'task'),
        content: String(item.content || '').slice(0, 2000),
      });
    }
    if (options.reviewerAgentKey) state.reviewerAgentKey = String(options.reviewerAgentKey);
    if (Number.isInteger(options.timeoutMs) && options.timeoutMs > 0) {
      state.timeoutMs = options.timeoutMs;
    }
    return [...state.supplements.values()];
  }

  function reviewSupplements(runId) {
    return [...(runReviews.get(Number(runId))?.supplements.values() || [])];
  }

  // prepareWorkspace 还没返回时 runMeta 尚未登记（git worktree 可能要几秒）。
  // 只要 run 仍在 active 中，就等元数据而不是立刻误报 run_not_active。
  async function waitForRunMeta(runKey, timeoutMs = META_WAIT_MS) {
    const startedAt = Date.now();
    while (!runMeta.has(runKey) && active.has(runKey) && Date.now() - startedAt < timeoutMs) {
      await new Promise((resolve) => { setTimeout(resolve, 25); });
    }
    return runMeta.get(runKey) || null;
  }

  // 终审屏障：等当前所有即时审查完成；等待期间新增的也要纳入，直到清空。
  async function drainPendingReviews(meta) {
    while (meta?.pendingReviews?.size) {
      await Promise.allSettled([...meta.pendingReviews]);
    }
  }

  function sendReviewFailure(base, supplements, error, reviewerAgentKey) {
    send('review.result', {
      ...base,
      verdict: 'failed',
      report: EMPTY_REVIEW_REPORT(),
      error,
      supplementIds: supplements.map((item) => item.id),
      reviewerAgentKey: reviewerAgentKey || null,
    });
  }

  // 真正启动一次即时审查：supplements 用 run 级累计集合（已按 id 去重）。
  function launchImmediateReview(runKey, entry) {
    const meta = runMeta.get(runKey);
    const base = entry.base;
    const supplements = reviewSupplements(runKey);
    const reviewerAgentKey = entry.latest?.reviewerAgentKey || meta?.agentKey;
    if (!meta || !active.has(runKey)) {
      if (!active.has(runKey)) runReviews.delete(runKey);
      sendReviewFailure(base, supplements, 'run_not_active', reviewerAgentKey);
      return null;
    }
    if (meta.acceptReviews === false) {
      sendReviewFailure(base, supplements, 'review_finalizing', reviewerAgentKey);
      return null;
    }
    if (!meta.cwd) {
      sendReviewFailure(base, supplements, 'run_not_active', reviewerAgentKey);
      return null;
    }

    const latest = entry.latest || {};
    const paths = [meta.workspacePath, meta.cwd, meta.root];
    // 审查使用独立 AbortController：停止审查只杀审查进程，不打断执行者。
    const reviewController = new AbortController();
    meta.reviewControllers?.add(reviewController);
    const reviewSignal = meta.signal && typeof AbortSignal.any === 'function'
      ? AbortSignal.any([meta.signal, reviewController.signal])
      : (meta.signal || reviewController.signal);
    send('review.started', base);
    const promise = reviewManager.reviewImmediate({
      agentKey: latest.reviewerAgentKey || meta.agentKey,
      sourceDir: meta.cwd,
      taskGoal: latest.taskGoal || meta.taskGoal || '',
      stepName: latest.stepName || '',
      stepGoal: latest.stepGoal || meta.goal || '',
      // 执行者当前输出：取已累积转录的末尾 4000 字（流式过程中也成立）。
      executorOutput: latest.executorOutput
        || String(meta.transcript?.text || '').slice(-4000),
      supplements,
      background: latest.background || meta.reviewBackground || null,
      timeoutMs: latest.timeoutMs || 300000,
      signal: reviewSignal,
      startedAt: meta.startedAt,
    }).then((result) => {
      const outcome = normalizeReviewOutcome(result);
      send('review.result', { ...base, ...sanitizeReview(outcome, ...paths) });
      return outcome;
    }).catch((err) => {
      sendReviewFailure(
        base,
        supplements,
        redact(String(err?.message || err), ...paths).slice(0, MAX_MESSAGE_CHARS),
        latest.reviewerAgentKey || meta.agentKey,
      );
    }).finally(() => {
      meta.reviewControllers?.delete(reviewController);
    });

    // 终审必须等这些审查在 finalize 前完成。
    if (meta.pendingReviews) {
      meta.pendingReviews.add(promise);
      promise.then(
        () => meta.pendingReviews.delete(promise),
        () => meta.pendingReviews.delete(promise),
      );
    }
    return promise;
  }

  // 同一 run 的即时审查做尾部防抖：连续补充合并成一次审查。
  function scheduleImmediateReview(runKey, meta, base, payload) {
    const raw = Number(payload.debounceMs);
    const delay = Number.isFinite(raw) && raw >= 0
      ? raw
      : IMMEDIATE_REVIEW_DEBOUNCE_MS;
    let entry = pendingImmediate.get(runKey);
    if (!entry) {
      entry = { timer: null, base: null, latest: null, controller: meta.controller };
      entry.promise = new Promise((resolve) => { entry.resolve = resolve; });
    }
    if (entry.timer) clearTimeout(entry.timer);
    entry.base = base;
    entry.latest = payload;
    entry.controller = meta.controller;
    entry.timer = setTimeout(() => {
      const current = pendingImmediate.get(runKey);
      if (!current || current !== entry) return;
      pendingImmediate.delete(runKey);
      entry.timer = null;
      const promise = launchImmediateReview(runKey, entry);
      entry.resolve(promise);
    }, delay);
    entry.timer.unref?.();
    pendingImmediate.set(runKey, entry);
    return entry.promise;
  }

  // finalize 前冲刷：把还没到点的合并审查立即跑掉，终审屏障语义不变。
  async function flushPendingImmediate(runKey) {
    const entry = pendingImmediate.get(runKey);
    if (!entry) return null;
    if (entry.timer) clearTimeout(entry.timer);
    pendingImmediate.delete(runKey);
    entry.timer = null;
    const promise = launchImmediateReview(runKey, entry);
    entry.resolve(promise);
    return promise;
  }

  // 云端补充到达（步骤运行中）：用当前工作区快照跑一次独立 ACP 审查。
  async function startImmediateReview(payload = {}) {
    const runKey = Number(payload.runId);
    const base = {
      runId: payload.runId,
      stepId: payload.stepId,
      taskId: payload.taskId,
      kind: 'immediate',
      reviewRef: payload.reviewRef,
    };
    const requested = (Array.isArray(payload.supplements) ? payload.supplements : [])
      .filter((item) => item && item.id != null)
      .map((item) => ({ id: Number(item.id) }));
    let meta = runMeta.get(runKey);

    // finalize 已开始：明确拒绝，不静默丢弃（补充会由服务端按失败落库）。
    if (meta?.acceptReviews === false) {
      sendReviewFailure(base, requested, 'review_finalizing', payload.reviewerAgentKey || meta.agentKey);
      return;
    }

    const supplements = addReviewSupplements(runKey, payload.supplements, {
      reviewerAgentKey: payload.reviewerAgentKey,
      timeoutMs: payload.timeoutMs,
    });

    if (!reviewManager) {
      if (!active.has(runKey)) runReviews.delete(runKey);
      sendReviewFailure(base, supplements, 'run_not_active', payload.reviewerAgentKey);
      return;
    }

    if (!meta) {
      if (!active.has(runKey)) {
        runReviews.delete(runKey);
        sendReviewFailure(base, supplements, 'run_not_active', payload.reviewerAgentKey);
        return;
      }
      meta = await waitForRunMeta(runKey);
      // 等待期间终审可能已经开始/结束，重新判定。
      if (!meta || meta.acceptReviews === false) {
        if (!meta) sendReviewFailure(base, supplements, 'run_not_active', payload.reviewerAgentKey);
        else sendReviewFailure(base, requested, 'review_finalizing', payload.reviewerAgentKey || meta.agentKey);
        return;
      }
    }
    if (!meta.cwd) {
      sendReviewFailure(base, supplements, 'run_not_active', payload.reviewerAgentKey);
      return;
    }

    // 不立即开审查：同一 run 连续到达的补充在防抖窗口内合并成一次。
    return scheduleImmediateReview(runKey, meta, base, payload);
  }

  /**
   * C5 复用门控：默认关闭；只有 pool 显式注入、direct/serial、同一 task、
   * 首次 attempt、无终审/补充、无 D4 索引时才允许复用。
   */
  function reusePlan({ payload, prepared, workspaceMode }) {
    if (!sessionPool) return null;
    // 平台开关（默认 on，仅已验证 Agent 下发 enabled=true）；用户不需要设置环境变量。
    if (payload.sessionReuse?.enabled !== true) return null;
    if (workspaceMode !== 'direct' || prepared?.mode !== 'serial') return null;
    if (Number(payload.attempt || 0) > 0) return null;
    if (payload.contextIndex) return null;
    const review = payload.review;
    if (review && (
      review.finalEnabled === true
      || review.required === true
      || (Array.isArray(review.supplements) && review.supplements.length > 0)
    )) return null;
    if (!sessionPool.allowsAgent(payload.agentKey)) return null;
    return sessionPool.keyFor({
      agentKey: payload.agentKey,
      workspaceRef: payload.workspaceRef,
      cwd: prepared.cwd,
    });
  }

  async function execute(payload = {}) {
    const {
      runId, stepId, taskId, agentKey, workspaceRef,
      goal, stepName = '', taskGoal = '', context = '', timeoutMs = 900000, review = null,
      memory = null,
      // D4：云端生成的资料索引与机器可读元数据（仅新版云端 + 开启通道时下发）。
      contextIndex = null, contextMeta = null,
    } = payload;

    if (!runId || !stepId || !agentKey || !workspaceRef || !goal) {
      send('step.failed', { runId, stepId, taskId, errorCode: 'bad_dispatch', message: '派发参数不完整' });
      return;
    }

    const runKey = Number(runId);
    const stepKey = String(stepId);
    const stepStartedAt = Date.now();
    // 租约到期重派同一 stepId：旧 ACP 进程要停掉；旧 run 的事件带旧 runId，由服务端按 stale 忽略。
    const previous = activeByStep.get(stepKey);

    // direct 模式对同一绑定目录串行执行（写入没有隔离）；
    // 否则云端按 2 并发派发时，第二个步骤会空等甚至租约过期重派。
    const workspaceMode = getConfig()?.workspaceMode || 'direct';
    const concurrencyLimit = workspaceMode === 'worktree' ? maxConcurrent : 1;

    // 重派是替换旧占位，不应被旧 run 尚未释放的并发名额挡住。
    // 先做校验再 abort：避免“中止了旧 run 却启动不了新 run”的空窗。
    const effectiveRunning = previous ? running - 1 : running;
    if (effectiveRunning >= concurrencyLimit) {
      send('step.failed', { runId, stepId, taskId, errorCode: 'device_busy', message: '设备并发已满' });
      return;
    }

    const workspace = getWorkspace(getConfig(), workspaceRef);
    if (!workspace) {
      send('step.failed', {
        runId, stepId, taskId, errorCode: 'workspace_missing',
        message: '工作区引用不存在，请在 Sidecar 重新执行 workspace add',
      });
      return;
    }
    // 提前暴露目录权限问题，避免 Agent 已经开始执行才因不可写失败。
    try {
      fs.accessSync(workspace.path, fs.constants.W_OK);
    } catch {
      send('step.failed', {
        runId, stepId, taskId, errorCode: 'workspace_error',
        message: '工作区不可写，请检查目录权限（或换一个可写目录）',
      });
      return;
    }

    if (previous) previous.controller.abort();

    const controller = new AbortController();
    active.set(runKey, controller);
    activeByStep.set(stepKey, { runId: runKey, controller });
    running += 1;
    let prepared = null;
    let keepWorktree = false;
    let reuseKey = null;

    // 派发时就存在的补充（服务端只放 step/task 作用域）必须参与终审。
    addReviewSupplements(runId, review?.supplements, {
      reviewerAgentKey: review?.reviewerAgentKey,
      timeoutMs: review?.timeoutMs,
    });

    // 本地记忆：累积本次运行的文本与工具调用，上限 128KB。
    const transcript = { text: '', toolCount: 0 };
    const appendTranscript = (chunk) => {
      if (!chunk || transcript.text.length >= MAX_TRANSCRIPT_CHARS) return;
      transcript.text += chunk;
      if (transcript.text.length > MAX_TRANSCRIPT_CHARS) {
        transcript.text = transcript.text.slice(0, MAX_TRANSCRIPT_CHARS);
      }
    };

    try {
      // 先回执，避免非 git 串行锁等待超过云端 ack 超时
      send('step.started', { runId, stepId, taskId, agentKey, workspaceRef, startedAt: Date.now() });
      prepared = await prepareWorkspace(workspace.path, runId, { taskId, mode: workspaceMode });
      // 身份比对：被重派/取消的旧 run 不得覆盖新 run 的元数据。
      if (active.get(runKey) === controller) {
        runMeta.set(runKey, {
          stepId, taskId, agentKey, workspacePath: workspace.path,
          cwd: prepared.cwd, root: prepared.root, workspaceRef, goal, taskGoal,
          startedAt: stepStartedAt,
          controller,
          signal: controller.signal,
          finalizing: false,
          acceptReviews: true,
          pendingReviews: new Set(),
          reviewControllers: new Set(),
          // P3：即时审查需要执行者当前累积输出；background 由云端随派发下发。
          transcript,
          reviewBackground: review?.background || null,
        });
      }
      // D4：把索引写进工作区并起本地读取服务；任何失败都不影响步骤执行。
      if (active.get(runKey) === controller
        && typeof contextIndex === 'string' && contextIndex.trim()) {
        try {
          const channel = createContextChannel({
            cwd: prepared.cwd,
            taskId,
            runId,
            stepId,
            indexText: contextIndex,
            meta: contextMeta && typeof contextMeta === 'object' ? contextMeta : {},
            send,
            memoryStore: getMemoryStore(),
          });
          const ok = await channel.start();
          if (ok) contextChannels.set(runKey, channel);
        } catch (err) {
          console.error('[sidecar] 资料通道启动失败：', err?.message || err);
        }
      }
      // C5：满足门控才把 pool/key 传给 runTurn；默认路径完全不变。
      reuseKey = reusePlan({ payload, prepared, workspaceMode });
      const runOnce = async () => {
        // prepareWorkspace / 串行锁是异步的，等待期间可能已被 abort：
        // 此时不要再启动 Agent（真实 runner 改为 spawn 后立刻注册监听）。
        if (controller.signal.aborted) {
          const err = new Error('步骤已取消或超时');
          err.code = 'ABORTED';
          throw err;
        }
        // 记忆作为数据注入：pack 会替换云端已拼接的记忆块，只保留一份并补本地详情。
        const fullPrompt = [packMemoryContext(context, memory), '', '[本步骤目标]', goal].join('\n');
        // C5 C 臂：只有真正复用会话时才用增量上下文；新建会话仍用完整上下文。
        const deltaPrompt = payload.contextDelta
          ? [String(payload.contextDelta), '', '[本步骤目标]', goal].join('\n')
          : null;
        const rawResult = await runTurn({
          agentKey,
          cwd: prepared.cwd,
          prompt: fullPrompt,
          deltaPrompt,
          timeoutMs,
          signal: controller.signal,
          ...(reuseKey ? { sessionPool, sessionKey: reuseKey } : {}),
          onPermissionRequest: permissionMode === 'auto'
            ? undefined
            : (request) => requestApproval(runId, stepId, taskId, request, workspace.path, prepared?.cwd),
          onUpdate: (update) => {
            if (update.type === 'text') {
              appendTranscript(String(update.text ?? ''));
              send('step.output', {
                runId, stepId, taskId,
                delta: redact(update.text, workspace.path, prepared?.cwd),
              });
            } else if (update.type === 'tool') {
              transcript.toolCount += 1;
              appendTranscript(`\n[tool] ${typeof update.title === 'string' ? update.title : ''} [${update.status || ''}]\n`);
              send('step.event', {
                runId, stepId, taskId, eventType: 'tool.call',
                tool: {
                  toolCallId: update.toolCallId,
                  title: typeof update.title === 'string'
                    ? redact(update.title, workspace.path, prepared?.cwd)
                    : update.title,
                  kind: update.kind,
                  status: update.status,
                },
              });
            } else if (update.type === 'usage') {
              send('step.event', { runId, stepId, taskId, eventType: 'usage', usage: update.usage });
            }
          },
        });
        // runTurn 返回非对象时兜底：step.completed 的 summary/usage/review 都要可读。
        const result = rawResult && typeof rawResult === 'object'
          ? rawResult
          : { text: String(rawResult ?? ''), usage: null, stopReason: null };

        if (controller.signal.aborted) {
          const err = new Error('步骤已取消或超时');
          err.code = 'ABORTED';
          throw err;
        }

        // Agent 主动举手：本步骤要停下来等用户回答，不按完成处理。
        const blockedQuestion = extractNeedsInput(result.text);

        // 终审屏障：finalize 前不允许即时审查跑到工作区释放之后。
        // 身份比对：同 runId 重派时旧 run 不得操纵新 run 的审查状态。
        const ownMeta = runMeta.get(runKey);
        const meta = ownMeta && ownMeta.controller === controller ? ownMeta : null;
        if (meta) {
          // 防抖窗口内还没触发的合并审查立刻跑掉，再进入 finalize 屏障。
          await flushPendingImmediate(runKey);
          meta.finalizing = true;
        }
        await drainPendingReviews(meta);

        // 终审：执行者结束后、合并任务分支前，在快照 + 哈希补丁下检查最终产出。
        // 屏障后重新取补充：终审等待期间到达的 step/task 补充要算进来。
        const supplementList = reviewSupplements(runId)
          .filter((item) => item.scope !== 'project');
        // 终审必须由云端显式开启（platform_supplement_review=on）。
        // 旧版云端没有 finalEnabled 时按 required 兼容；默认关闭时，
        // 即时审查累积的补充不再在步骤结束时重复跑一次终审。
        // 兼容旧云端：没有 finalEnabled 时，仍以派发时携带的补充/required 为准；
        // 新云端显式下发 finalEnabled=false 时，即时审查累积的补充不再触发终审。
        const finalEnabled = review
          ? (review.finalEnabled === true
            || (review.finalEnabled === undefined
              && (review.required === true
                || (Array.isArray(review.supplements) && review.supplements.length > 0))))
          : false;
        let reviewOutcome = null;
        // 阻塞不是完成：不做终审，补充留到真正完成时再检查。
        if (!blockedQuestion && finalEnabled && supplementList.length) {
          if (!reviewManager) {
            const err = new Error('步骤需要终审，但未配置审查管理器');
            err.code = 'REVIEW_FAILED';
            throw err;
          }
          const reviewRef = `final-${runId}`;
          send('review.started', { runId, stepId, taskId, kind: 'final', reviewRef });
          const state = runReviews.get(runKey) || {};
          reviewOutcome = normalizeReviewOutcome(await reviewManager.reviewFinal({
            agentKey: state.reviewerAgentKey || agentKey,
            sourceDir: prepared.cwd,
            taskGoal,
            stepName,
            stepGoal: goal,
            // 终审同样取尾部：结论/最终产出通常在最后，开头多是铺垫。
            executorOutput: String(result.text || '').slice(-4000),
            supplements: supplementList,
            background: review?.background || null,
            timeoutMs: state.timeoutMs || 300000,
            signal: controller.signal,
            startedAt: meta?.startedAt || stepStartedAt,
          }));
        }

        // 终审期间又到达的即时审查也要在 finalize 前跑完。
        await drainPendingReviews(meta);
        // 此后到达的请求可见地失败（review_finalizing），不会写已释放的工作区。
        if (meta) meta.acceptReviews = false;

        // 取消优先于审查结论：不能把取消误报成 review_failed，也不能继续合并。
        if (controller.signal.aborted) {
          const err = new Error('步骤已取消或超时');
          err.code = 'ABORTED';
          throw err;
        }
        if (reviewOutcome
          && (reviewOutcome.verdict === 'failed' || reviewOutcome.verdict === 'conflict')) {
          const err = new Error(
            reviewOutcome.error || `终审未通过（${reviewOutcome.verdict}）`
          );
          err.code = reviewOutcome.verdict === 'conflict' ? 'REVIEW_CONFLICT' : 'REVIEW_FAILED';
          err.review = {
            ...sanitizeReview(reviewOutcome, workspace.path, prepared.cwd, prepared.root),
            isFinal: true,
          };
          throw err;
        }
        result.review = reviewOutcome
          ? {
            ...sanitizeReview(reviewOutcome, workspace.path, prepared.cwd, prepared.root),
            isFinal: true,
          }
          : null;

        const merge = await prepared.finalize();
        if (merge?.conflict) {
          keepWorktree = true;
          const err = new Error('工作区合并冲突，已保留 worktree 供人工处理');
          err.code = 'MERGE_CONFLICT';
          throw err;
        }
        // 工作区已收尾（worktree 模式下把部分改动保留到任务分支），等用户回答后重派。
        if (blockedQuestion) return { ...result, blockedQuestion };
        return result;
      };

      const result = prepared.mode === 'serial'
        ? await withWorkspaceLock(workspace.path, runOnce)
        : await runOnce();

      // C5 指标：平台下发 metrics=true 时发送；本地 SIDECAR_POC_METRICS=1 可强制开启。
      if ((payload.sessionReuse?.metrics === true
        || process.env.SIDECAR_POC_METRICS === '1') && result.sessionRef) {
        send('step.event', {
          runId,
          stepId,
          taskId,
          eventType: 'session.reuse',
          usage: {
            reused: result.reused === true,
            spawned: result.spawned === true,
            delta: result.deltaUsed === true,
            sessionRef: result.sessionRef,
            firstOutputMs: Number(result.firstOutputMs) || 0,
            turnMs: Number(result.turnMs) || 0,
            turns: Number(result.turns) || 0,
            used: result.contextUsage?.used ?? null,
            size: result.contextUsage?.size ?? null,
          },
        });
        if (result.tokenUsage) {
          send('step.event', {
            runId,
            stepId,
            taskId,
            eventType: 'usage',
            usage: {
              ...result.tokenUsage,
              used: result.contextUsage?.used ?? null,
              size: result.contextUsage?.size ?? null,
            },
          });
        }
      }

      // 复用会话遇到阻塞/非正常停止：不保留，下一步重新建会话。
      if (reuseKey && result.blockedQuestion) {
        sessionPool?.closeKey(reuseKey, 'blocked').catch(() => {});
        reuseKey = null;
      }
      if (reuseKey && result.stopReason && result.stopReason !== 'end_turn') {
        sessionPool?.closeKey(reuseKey, 'not_end_turn').catch(() => {});
        reuseKey = null;
      }

      // Agent 举手等回答：上报 blocked，不写 step.completed，任务保持运行。
      if (result.blockedQuestion) {
        send('step.blocked', {
          runId, stepId, taskId,
          question: redact(result.blockedQuestion, workspace.path, prepared?.cwd).slice(0, 2000),
          summary: redact(String(result.text || ''), workspace.path, prepared?.cwd)
            .slice(0, MAX_SUMMARY_CHARS),
          usage: result.usage || null,
        });
        return;
      }

      // 本地先留原文与规则摘要，再把引用随 step.completed 上报；失败不阻塞完成。
      const memoryRef = persistStepMemory({
        taskId, stepId, runId, goal, stepName, transcript, output: result.text,
      });

      send('step.completed', {
        runId, stepId, taskId,
        summary: redact(String(result.text || ''), workspace.path, prepared?.cwd).slice(0, MAX_SUMMARY_CHARS),
        usage: result.usage,
        stopReason: result.stopReason,
        ...(memoryRef ? { memoryRef } : {}),
        ...(result.review ? { review: result.review } : {}),
      });
    } catch (err) {
      // C5：复用会话在任一步失败后不再保留（取消/超时/agent error）。
      if (reuseKey) {
        sessionPool?.closeKey(reuseKey, 'turn_error').catch(() => {});
        reuseKey = null;
      }
      const errorCode = err.code === 'TIMEOUT'
        ? 'step_timeout'
        : err.code === 'ABORTED'
          ? 'cancelled'
          : err.code === 'MERGE_CONFLICT'
          ? 'merge_conflict'
          : err.code === 'REVIEW_CONFLICT'
            ? 'review_conflict'
            : err.code === 'REVIEW_FAILED'
              ? 'review_failed'
              : err.code === 'WORKSPACE_ERROR' ? 'workspace_error' : 'agent_error';
      const message = redact(err.message || err, workspace.path, prepared?.cwd);
      send('step.failed', {
        runId, stepId, taskId,
        errorCode,
        message: message.slice(0, MAX_MESSAGE_CHARS),
        ...(err.review ? { review: err.review } : {}),
      });
    } finally {
      running -= 1;
      releaseStoreIfIdle();
      // run 已结束：清掉它遗留的审批等待，避免 Promise 悬挂到超时。
      cancelApprovalsForRun(runId);
      // 身份比对：旧 run 的 finally 不得删除新 run 登记的条目（step 重派 / runId 复用）。
      if (active.get(runKey) === controller) {
        // 未触发的合并审查随 run 结束一起作废，服务端按 failed 落库。
        const pendingEntry = pendingImmediate.get(runKey);
        if (pendingEntry && pendingEntry.controller === controller) {
          if (pendingEntry.timer) clearTimeout(pendingEntry.timer);
          pendingImmediate.delete(runKey);
          sendReviewFailure(
            pendingEntry.base,
            reviewSupplements(runKey),
            'run_not_active',
            pendingEntry.latest?.reviewerAgentKey,
          );
          pendingEntry.resolve(null);
        }
        active.delete(runKey);
        runMeta.delete(runKey);
        runReviews.delete(runKey);
      }
      const stepEntry = activeByStep.get(stepKey);
      if (stepEntry?.controller === controller) activeByStep.delete(stepKey);
      // D4：run 结束即关闭本地读取服务并删除索引/命令文件。
      const contextChannel = contextChannels.get(runKey);
      if (contextChannel) {
        try { contextChannel.close(); } catch { /* ignore */ }
        contextChannels.delete(runKey);
      }
      if (!keepWorktree) {
        try { await prepared?.release?.(); } catch {}
      }
    }
  }

  function cancel(runId, taskId = null) {
    cancelApprovalsForRun(runId);
    const meta = runMeta.get(Number(runId));
    const id = taskId != null ? Number(taskId) : Number(meta?.taskId);
    if (Number.isInteger(id) && id > 0) {
      sessionPool?.closeTask(id, 'task_cancel').catch(() => {});
    }
    active.get(Number(runId))?.abort();
  }

  /**
   * 只停止审查，不停止执行者：
   * - 已排队未启动的合并审查直接取消；
   * - 正在跑的审查通过独立 AbortController 中止。
   */
  function cancelReview(payload = {}) {
    const runKey = Number(payload.runId);
    if (!runKey) return;
    const meta = runMeta.get(runKey);
    if (payload.stepId != null && meta && Number(meta.stepId) !== Number(payload.stepId)) return;

    const pending = pendingImmediate.get(runKey);
    if (pending) {
      if (pending.timer) clearTimeout(pending.timer);
      pendingImmediate.delete(runKey);
      pending.timer = null;
      pending.resolve?.(null);
      send('review.result', {
        ...(pending.base || {}),
        verdict: 'failed',
        report: EMPTY_REVIEW_REPORT(),
        error: 'cancelled',
        supplementIds: reviewSupplements(runKey).map((item) => item.id),
      });
    }

    for (const controller of meta?.reviewControllers || []) {
      try { controller.abort(); } catch { /* ignore */ }
    }
    meta?.reviewControllers?.clear();
  }

  // D4：云端 context.read.result 回到对应 run 的等待请求。
  function handleContextResult(payload = {}) {
    for (const channel of contextChannels.values()) {
      if (channel.handleResult(payload)) return true;
    }
    return false;
  }

  function activeRunIds() {
    return Array.from(active.keys());
  }

  /** 退出/停止 Sidecar 前调用：中止所有活跃 run，让 ACP 子进程走 stopTree。 */
  function shutdown() {
    for (const controller of active.values()) {
      try { controller.abort(); } catch { /* ignore */ }
    }
    for (const meta of runMeta.values()) {
      for (const controller of meta.reviewControllers || []) {
        try { controller.abort(); } catch { /* ignore */ }
      }
    }
    for (const [requestRef, entry] of pendingApprovals) {
      clearTimeout(entry.timer);
      pendingApprovals.delete(requestRef);
      entry.resolve({ decision: 'reject', reason: 'shutdown' });
    }
    for (const channel of contextChannels.values()) {
      try { channel.close(); } catch { /* ignore */ }
    }
    contextChannels.clear();
    // C5：停止 Sidecar 必须清掉所有复用会话，避免残留 Agent 进程。
    sessionPool?.shutdown?.().catch?.(() => {});
  }

  return {
    execute,
    cancel,
    cancelReview,
    shutdown,
    activeRunIds,
    resolveApproval,
    startImmediateReview,
    addReviewSupplements,
    handleContextResult,
    get running() { return running; },
  };
}
