#!/usr/bin/env node
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { loadConfig, saveConfig, loadWorkspaces, saveWorkspaces, clearConfig, configPath, sidecarHome } from './config.mjs';
import { detectAgents } from './agents.mjs';
import { probeAgent } from './acp/runner.mjs';
import { writeStatus } from './status.mjs';
import { createExecutor } from './exec/manager.mjs';
import { createReviewManager } from './review/manager.mjs';
import { openStore } from './memory/store.mjs';
import { handleMemoryPersist, handleMemoryPurge } from './memory/persist.mjs';
import {
  addWorkspace, getWorkspace, listWorkspaces, removeWorkspace,
} from './workspace/refs.mjs';
import { readWorkspaceFile } from './workspace/read.mjs';
import { cleanupStaleContextDirs } from './context/channel.mjs';
import { createAcpSessionPool } from './acp/session-pool.mjs';

const SIDECAR_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOME_DIR = os.homedir();

/** 事件里不出现本地绝对路径（Home/Sidecar/工作区）。 */
function redactError(text, workspacePath) {
  let out = String(text ?? '');
  if (SIDECAR_DIR) out = out.split(SIDECAR_DIR).join('<sidecar>');
  if (workspacePath) out = out.split(workspacePath).join('<workspace>');
  const home = sidecarHome();
  if (home) out = out.split(home).join('<sidecar-home>');
  if (HOME_DIR) out = out.split(HOME_DIR).join('<home>');
  return out;
}

/** 云端传来的 ID 必须是安全正整数，禁止拼进路径。 */
function parseTaskId(value) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

const VERSION = '0.1.0';
const HEARTBEAT_MS = 25_000;
const MAX_BACKOFF_MS = 30_000;
const PAIR_TIMEOUT_MS = 15_000;
const HANDSHAKE_TIMEOUT_MS = 15_000;

const CLAIM_ERROR_MESSAGES = {
  400: '请求参数有误',
  404: '配对码不存在',
  409: '配对码已被使用',
  410: '配对码已过期',
};

function usage() {
  console.log(`
Agent Sidecar ${VERSION}

  node src/main.mjs pair <serverUrl> <pairingCode> [deviceName]
  node src/main.mjs run
  node src/main.mjs status
  node src/main.mjs unpair
  node src/main.mjs workspace add <absolutePath>
  node src/main.mjs workspace remove <ws_xxx>
  node src/main.mjs workspace list
`);
}

async function pair(serverUrl, code, deviceName) {
  let url;
  try {
    url = new URL(String(serverUrl).trim());
  } catch {
    console.error('配对失败：服务器地址无效');
    process.exit(1);
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    console.error('配对失败：服务器地址必须以 http:// 或 https:// 开头');
    process.exit(1);
  }

  const base = url.origin;
  const trimmedCode = String(code).trim();

  let res;
  try {
    res = await fetch(`${base}/api/platform/devices/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(PAIR_TIMEOUT_MS),
      body: JSON.stringify({
        code: trimmedCode,
        name: deviceName || os.hostname(),
        platform: process.platform,
        sidecarVersion: VERSION,
      }),
    });
  } catch (err) {
    console.error(`配对请求失败：${err.message}`);
    process.exit(1);
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const reason = CLAIM_ERROR_MESSAGES[res.status] || data.error || `HTTP ${res.status}`;
    console.error(`配对失败：${reason}`);
    process.exit(1);
  }

  try {
    // 覆盖 config.json 前先把 legacy 工作区迁移到独立文件，避免重新配对丢工作区。
    const existing = loadWorkspaces();
    if (Object.keys(existing).length) saveWorkspaces(existing);
    saveConfig({
      serverUrl: base,
      deviceId: data.deviceId,
      token: data.token,
      deviceName: deviceName || os.hostname(),
    });
  } catch (err) {
    console.error(`本地配置保存失败：${err.message}`);
    console.error('该配对码已被使用，请生成新的配对码后重新配对。');
    process.exit(1);
  }

  console.log(`配对成功：设备 #${data.deviceId}，配置写入 ${configPath()}`);
  console.log('下一步：node src/main.mjs run');
}

function run() {
  // 后台常驻进程的最后一道兜底：单个子进程/回调异常不应让整个 Sidecar 退出。
  // 记录完整错误便于排查，连接和后续任务仍可继续。
  process.on('unhandledRejection', (reason) => {
    console.error('[sidecar] unhandledRejection:', reason);
  });
  process.on('uncaughtException', (err) => {
    console.error('[sidecar] uncaughtException:', err);
  });

  const config = loadConfig();
  if (!config) {
    writeStatus({ state: 'error', lastError: '未找到有效配置' });
    console.error(`未找到有效配置（${configPath()}）。请先运行 pair。`);
    process.exit(1);
  }

  writeStatus({
    state: 'starting',
    serverUrl: config.serverUrl,
    deviceId: config.deviceId || null,
    agents: [],
    lastError: '',
  });

  // D4：清理上次异常退出遗留的资料目录（只认本通道写的 marker）。
  try {
    const removed = cleanupStaleContextDirs(loadWorkspaces());
    if (removed.length) console.log(`[sidecar] 已清理 ${removed.length} 个过期资料目录`);
  } catch (err) {
    console.error('[sidecar] 清理过期资料目录失败：', err?.message || err);
  }

  let backoff = 1000;
  let stopped = false;
  let heartbeatTimer = null;
  let reconnectTimer = null;
  let lastHeartbeatOkAt = Date.now();

  let currentWs = null;
  const sendEnvelope = (type, payload = {}) => {
    if (currentWs?.readyState === WebSocket.OPEN) {
      currentWs.send(JSON.stringify({ v: 1, type, ts: Date.now(), payload }));
    }
  };
  // SIDECAR_PERMISSION_MODE=auto 仅用于自动化测试：跳过网页审批、直接允许。
  const permissionMode = process.env.SIDECAR_PERMISSION_MODE === 'auto'
    ? 'auto'
    : (loadConfig()?.permissionMode === 'auto' ? 'auto' : 'ask');
  const reviewManager = createReviewManager();
  // 启动即初始化本地记忆库；打不开时 store 内部降级为 no-op，不影响执行。
  const memoryStore = openStore();
  // C5 会话复用：由平台开关控制（默认 on，仅已验证 Agent）；本地 SIDECAR_SESSION_REUSE=0 可强制关闭。
  const sessionReuseEnv = String(process.env.SIDECAR_SESSION_REUSE || '').trim().toLowerCase();
  const sessionReuseEnabled = sessionReuseEnv !== '0' && sessionReuseEnv !== 'off';
  const sessionPool = sessionReuseEnabled
    ? createAcpSessionPool({
      ttlMs: Number(process.env.SIDECAR_SESSION_REUSE_TTL_MS) || undefined,
      maxSessions: Number(process.env.SIDECAR_SESSION_REUSE_MAX) || undefined,
      allowAgents: String(
        process.env.SIDECAR_SESSION_REUSE_AGENTS
        || 'claude,deepseek,cursor,opencode,gemini,qwen,codex,codebuddy'
      ).split(',').map((item) => item.trim()).filter(Boolean),
    })
    : null;
  if (sessionPool) console.log('[sidecar] C5 会话复用已就绪（由平台开关控制，默认仅已验证 Agent）');
  const executor = createExecutor({
    getConfig: loadConfig,
    send: sendEnvelope,
    permissionMode,
    reviewManager,
    memoryStore,
    sessionPool,
  });

  function scheduleReconnect() {
    if (stopped || reconnectTimer) return;
    console.log(`[sidecar] ${backoff / 1000}s 后重连`);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, backoff);
    backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
  }

  function connect() {
    if (stopped) return;

    const wsUrl = `${config.serverUrl.replace(/^http/, 'ws')}/api/platform/ws/device?token=${encodeURIComponent(config.token)}`;

    let ws;
    try {
      ws = new WebSocket(wsUrl, { handshakeTimeout: HANDSHAKE_TIMEOUT_MS });
    } catch {
      // Never log wsUrl here: it contains the device token.
      writeStatus({ state: 'error', lastError: '无法建立连接，请检查服务器地址或本地配置' });
      console.error('[sidecar] 无法建立连接，请检查服务器地址或本地配置');
      scheduleReconnect();
      return;
    }

    console.log(`[sidecar] 连接 ${config.serverUrl} ...`);

    ws.on('open', () => {
      currentWs = ws;
      console.log('[sidecar] 已连接');
      lastHeartbeatOkAt = Date.now();

      writeStatus({
        state: 'connected',
        serverUrl: config.serverUrl,
        deviceId: config.deviceId || null,
        connectedAt: new Date().toISOString(),
        lastError: '',
      });

      console.log('[sidecar] 正在检测 Agent…');
      const currentConfig = loadConfig() || config;
      const overrides = currentConfig.agentCapabilities || {};
      const cards = detectAgents(overrides);
      // D4：按 Agent 声明读取能力。CLI Agent 的沙箱可能禁止访问本地网络，
      // 先只给 ACP Agent 开 context_read；CLI 仍可正常执行任务，只是不注入索引命令。
      const featuresFor = (card) => (card?.transport === 'acp' ? ['context_read'] : []);
      // 先标记 probing，避免云端的「无 Agent 任务继续」在探测完成前把活派给不可用的 Agent。
      for (const card of cards) {
        if (ws.readyState !== WebSocket.OPEN) break;
        ws.send(JSON.stringify({
          v: 1,
          type: 'agent.registered',
          payload: { ...card, status: 'probing', probeError: '', features: featuresFor(card) },
        }));
      }
      // 真实探测（initialize + session/new，不调用模型）完成后再上报最终可用性。
      void Promise.all(cards.map(async (card) => {
        const probe = await probeAgent(card.agentKey);
        const finalCard = {
          ...card,
          status: probe.ok ? 'online' : 'unavailable',
          transport: probe.transport || '',
          probeError: probe.ok ? '' : redactError(probe.error).slice(0, 400),
          // ACP 探测能拿到 session/new 的当前模型；CLI Agent 用检测阶段读到的配置模型。
          model: probe.model || card.model || {},
          features: featuresFor(card),
        };
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ v: 1, type: 'agent.registered', payload: finalCard }));
        }
        console.log(`[sidecar] Agent ${finalCard.displayName || finalCard.agentType} v${finalCard.version}：${probe.ok ? '可用' : `不可用（${finalCard.probeError}）`}`);
        return finalCard;
      })).then((finalCards) => {
        writeStatus({
          agents: finalCards.map((card) => ({
            agentKey: card.agentKey,
            agentType: card.agentType,
            displayName: card.displayName || card.agentType,
            transport: card.transport || '',
            version: card.version,
            status: card.status,
            error: card.probeError || '',
          })),
        });
      }).catch((err) => {
        console.error(`[sidecar] Agent 探测失败：${err.message}`);
      });

      clearInterval(heartbeatTimer);
      heartbeatTimer = setInterval(() => {
        if (Date.now() - lastHeartbeatOkAt > 3 * HEARTBEAT_MS) {
          console.error('[sidecar] 心跳超时，主动断开连接');
          try {
            ws.terminate();
          } catch {
            // already closing
          }
          return;
        }

        if (ws.readyState === WebSocket.OPEN) {
          try {
            ws.send(JSON.stringify({
              v: 1,
              type: 'heartbeat',
              payload: { runs: executor.activeRunIds(), sidecarVersion: VERSION },
            }));
          } catch (err) {
            console.error(`[sidecar] 心跳发送失败：${err.message}`);
          }
        }
      }, HEARTBEAT_MS);
    });

    ws.on('message', async (raw) => {
      let msg;
      try { msg = JSON.parse(String(raw)); } catch { return; }
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'dispatch.step') {
        // 先回执再准备：云端 ack 只看「是否收到」，不被工作区准备/快照耗时拖成超时。
        if (msg.payload?.runId) {
          sendEnvelope('step.received', {
            runId: msg.payload.runId,
            stepId: msg.payload.stepId,
            taskId: msg.payload.taskId,
          });
        }
        executor.execute(msg.payload).catch((err) => {
          console.error('[sidecar] 执行步骤失败：', err.message);
        });
        return;
      }
      if (msg.type === 'cancel.step') {
        executor.cancel(msg.payload?.runId, msg.payload?.taskId);
        return;
      }
      if (msg.type === 'review.request') {
        executor.startImmediateReview(msg.payload || {}).catch((err) => {
          console.error('[sidecar] 即时审查失败：', err.message);
        });
        return;
      }
      if (msg.type === 'review.cancel') {
        executor.cancelReview(msg.payload || {});
        return;
      }
      if (msg.type === 'approval.decided') {
        executor.resolveApproval(msg.payload || {});
        return;
      }
      if (msg.type === 'context.read.result') {
        // D4：云端返回的档案/记忆/对话正文，交给对应 run 的资料通道。
        executor.handleContextResult(msg.payload || {});
        return;
      }
      if (msg.type === 'memory.persist') {
        // 写本地 items；本地库不可用也返回 memory.persisted，不断开连接。
        let result;
        try {
          result = handleMemoryPersist(memoryStore, msg.payload || {});
        } catch (err) {
          result = {
            type: 'memory.persisted',
            payload: { ok: false, written: 0, reason: err?.message || String(err) },
          };
        }
        sendEnvelope(result.type, result.payload);
        return;
      }
      if (msg.type === 'memory.purge') {
        // 删除本机记忆明细；本地库不可用也回执，不阻塞连接。
        let result;
        try {
          result = handleMemoryPurge(memoryStore, msg.payload || {});
        } catch (err) {
          result = {
            type: 'memory.purged',
            payload: { ok: false, localRefs: [], taskIds: [], reason: err?.message || String(err) },
          };
        }
        sendEnvelope(result.type, result.payload);
        return;
      }
      if (msg.type === 'chat.message') {
        // 项目对话全量落本机；云端只留最近窗口。回执让云端知道可以裁剪到哪里。
        const payload = msg.payload || {};
        const lastEventId = memoryStore.recordChatMessage({
          eventId: payload.eventId,
          floorEventId: payload.floorEventId,
          threadTaskId: payload.threadTaskId,
          projectId: payload.projectId,
          role: payload.role,
          kind: payload.kind,
          content: payload.content,
          meta: payload.meta,
          createdAt: payload.createdAt,
        });
        if (lastEventId) {
          sendEnvelope('chat.ack', {
            threadTaskId: Number(payload.threadTaskId),
            lastEventId,
          });
        }
        return;
      }
      if (msg.type === 'project.state') {
        const payload = msg.payload || {};
        memoryStore.recordProjectStateVersion({
          projectId: payload.projectId,
          version: payload.version,
          sections: payload.sections,
          sourceTaskId: payload.sourceTaskId,
          createdAt: payload.createdAt,
        });
        if (Number(payload.version) > 0) {
          sendEnvelope('state.ack', {
            projectId: Number(payload.projectId),
            version: Number(payload.version),
          });
        }
        return;
      }
      if (msg.type === 'chat.fetch.request') {
        // 云端窗口之外的历史：从本机全量副本取回。
        const payload = msg.payload || {};
        const result = memoryStore.listChatMessages({
          threadTaskId: payload.threadTaskId,
          beforeId: payload.beforeId,
          limit: payload.limit,
        });
        sendEnvelope('chat.fetch.result', {
          requestId: payload.requestId,
          messages: result.messages,
          hasMore: result.hasMore,
        });
        return;
      }
      if (msg.type === 'transcript.fetch.request') {
        // 完整转录只在用户电脑上；按需回传给云端做回答/展示。
        const payload = msg.payload || {};
        const row = memoryStore.getTranscript(Number(payload.taskId), Number(payload.stepId));
        const text = String(row?.content || '');
        const max = Math.max(1000, Math.min(Number(payload.maxChars) || 8000, 20000));
        const offset = Math.max(0, Math.min(Number(payload.offset) || 0, text.length));
        const page = text.slice(offset, offset + max);
        sendEnvelope('transcript.fetch.result', {
          requestId: payload.requestId,
          transcript: page,
          offset,
          total: text.length,
          truncated: offset + page.length < text.length,
        });
        return;
      }
      if (msg.type === 'file.read.request') {
        // 云端管家按需读取工作区文本片段；只读、不写、不执行。
        const payload = msg.payload || {};
        const workspace = getWorkspace(loadConfig(), payload.workspaceRef);
        if (!workspace?.path) {
          sendEnvelope('file.read.result', {
            requestId: payload.requestId,
            ok: false,
            code: 'workspace_not_found',
            error: '工作区引用不存在',
          });
          return;
        }
        try {
          const result = readWorkspaceFile(workspace.path, payload.path, {
            offset: payload.offset,
            maxChars: payload.maxChars,
          });
          sendEnvelope('file.read.result', {
            requestId: payload.requestId,
            ok: true,
            ...result,
          });
        } catch (err) {
          sendEnvelope('file.read.result', {
            requestId: payload.requestId,
            ok: false,
            code: err?.code || 'read_failed',
            error: redactError(err?.message || err, workspace.path),
          });
        }
        return;
      }
      if (msg.type === 'chat.purge') {
        const ok = memoryStore.purgeProjectChat(msg.payload?.threadTaskId);
        sendEnvelope('purge.done', {
          kind: 'chat',
          targetId: Number(msg.payload?.threadTaskId),
          ok: Boolean(ok),
        });
        return;
      }
      if (msg.type === 'state.purge') {
        const ok = memoryStore.purgeProjectState(msg.payload?.projectId);
        sendEnvelope('purge.done', {
          kind: 'state',
          targetId: Number(msg.payload?.projectId),
          ok: Boolean(ok),
        });
        return;
      }
      if (msg.type === 'task.purge') {
        const taskId = Number(msg.payload?.taskId);
        const ok = memoryStore.purgeTask(taskId);
        sendEnvelope('purge.done', { kind: 'task', targetId: taskId, ok: Boolean(ok) });
        return;
      }
      if (msg.type === 'project.purge') {
        const payload = msg.payload || {};
        const ok = memoryStore.purgeProjectData({
          projectId: payload.projectId,
          threadTaskIds: payload.threadTaskIds,
          taskIds: payload.taskIds,
        });
        sendEnvelope('purge.done', {
          kind: 'project',
          targetId: Number(payload.projectId),
          ok: Boolean(ok),
        });
        return;
      }
      if (msg.type === 'task.diff.request') {
        const payload = msg.payload || {};
        const taskId = parseTaskId(payload.taskId);
        if (!taskId) {
          sendEnvelope('task.diff.result', { taskId: payload.taskId, error: 'taskId 必须是正整数' });
          return;
        }
        const config = loadConfig();
        const workspace = getWorkspace(config, payload.workspaceRef);
        if (!workspace) {
          sendEnvelope('task.diff.result', { taskId, error: '工作区引用不存在' });
          return;
        }
        // 直接模式：改动已经在用户目录里，没有任务分支可对比，前端按「无需合并」展示。
        if ((config?.workspaceMode || 'direct') !== 'worktree') {
          sendEnvelope('task.diff.result', {
            taskId, notGit: true, branch: '', base: '', stat: '', diff: '', code: 'direct', error: null,
          });
          return;
        }
        try {
          // worktree 实现在 Task 7 落地；动态导入避免拖垮本文件的其它子命令。
          const { taskDiff } = await import('./workspace/worktree.mjs');
          sendEnvelope('task.diff.result', {
            taskId,
            ...taskDiff(workspace.path, taskId),
          });
        } catch (err) {
          sendEnvelope('task.diff.result', {
            taskId: payload.taskId,
            error: redactError(err.message || err, workspace.path),
          });
        }
        return;
      }
      if (msg.type === 'task.merge') {
        const payload = msg.payload || {};
        const taskId = parseTaskId(payload.taskId);
        if (!taskId) {
          sendEnvelope('task.merge.result', { taskId: payload.taskId, ok: false, error: 'taskId 必须是正整数' });
          return;
        }
        const config = loadConfig();
        const workspace = getWorkspace(config, payload.workspaceRef);
        if (!workspace) {
          sendEnvelope('task.merge.result', { taskId, ok: false, error: '工作区引用不存在' });
          return;
        }
        if ((config?.workspaceMode || 'direct') !== 'worktree') {
          sendEnvelope('task.merge.result', {
            taskId, ok: false, code: 'direct_mode', error: '直接模式无需合并',
          });
          return;
        }
        try {
          // worktree 实现在 Task 7 落地；动态导入避免拖垮本文件的其它子命令。
          const { mergeTaskBranch } = await import('./workspace/worktree.mjs');
          const result = mergeTaskBranch(workspace.path, taskId);
          sendEnvelope('task.merge.result', { taskId, ok: true, ...result });
        } catch (err) {
          sendEnvelope('task.merge.result', {
            taskId: payload.taskId,
            ok: false,
            error: redactError(err.message || err, workspace.path),
            code: err.code || null,
          });
        }
        return;
      }
      if (msg.type === 'hello.ok') {
        console.log(`[sidecar] 握手成功，设备 #${msg.payload?.deviceId ?? '?'}`);
      }
      if (msg.type === 'heartbeat.ok') {
        lastHeartbeatOkAt = Date.now();
        backoff = 1000;
        writeStatus({ state: 'connected', lastHeartbeatAt: new Date().toISOString() });
        console.log('[sidecar] 心跳 ok');
      }
    });

    ws.on('error', (err) => {
      writeStatus({ state: 'error', lastError: redactError(err.message) });
      console.error(`[sidecar] 连接错误：${err.message}`);
      scheduleReconnect();
    });

    ws.on('close', (code, reason) => {
      // 旧连接的迟到 close 不能清理/重连当前连接；
      // 但 currentWs 为 null（open 前失败）时仍需走重连流程。
      if (currentWs !== null && currentWs !== ws) return;
      if (currentWs === ws) currentWs = null;
      clearInterval(heartbeatTimer);
      if (stopped) return;
      writeStatus({ state: 'disconnected', lastError: '' });
      const reasonText = reason && String(reason) ? String(reason) : '无';
      console.log(`[sidecar] 连接断开 (code=${code}, reason=${reasonText})`);
      scheduleReconnect();
    });
  }

  connect();

  async function shutdown() {
    stopped = true;
    clearInterval(heartbeatTimer);
    clearTimeout(reconnectTimer);
    // 先中止活跃 run：ACP 子进程/工具进程在父进程存活时才能被 taskkill /T 带走。
    try { executor.shutdown(); } catch (err) {
      console.error('[sidecar] 停止执行器失败：', err?.message || err);
    }
    const deadline = Date.now() + 4000;
    while (executor.running > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    try { memoryStore.close(); } catch { /* ignore */ }
    writeStatus({ state: 'stopped' });
    console.log('\n[sidecar] 已停止');
    process.exit(0);
  }

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

const [command, ...args] = process.argv.slice(2);

switch (command) {
  case 'pair':
    if (args.length < 2) { usage(); process.exit(2); }
    await pair(args[0], args[1], args[2]);
    break;
  case 'workspace': {
    const [sub, target] = args;
    const config = loadConfig();
    if (!config) {
      console.error('未找到有效配置，请先运行 pair。');
      process.exit(1);
    }
    if (sub === 'add') {
      if (!target) { usage(); process.exit(2); }
      try {
        const added = addWorkspace(config, target);
        // 工作区独立存储，绝不把环境变量里的 token 写进 config.json。
        saveWorkspaces(config.workspaces);
        console.log(`工作区已添加：${added.name}`);
        console.log(`绑定 ID：${added.ref}`);
      } catch (err) {
        console.error(`添加工作区失败：${err.message}`);
        process.exit(1);
      }
    } else if (sub === 'remove') {
      if (!target) { usage(); process.exit(2); }
      try {
        const removed = removeWorkspace(config, target);
        saveWorkspaces(config.workspaces);
        console.log(`工作区已移除：${removed.name || removed.ref}`);
        console.log(`绑定 ID：${removed.ref}`);
        console.log('磁盘目录未删除；网页上已绑定的项目需要重新绑定。');
      } catch (err) {
        console.error(`移除工作区失败：${err.message}`);
        process.exit(1);
      }
    } else if (sub === 'list') {
      const items = listWorkspaces(config);
      if (!items.length) {
        console.log('还没有登记工作区。运行 workspace add <绝对路径> 添加。');
      } else {
        for (const item of items) console.log(`${item.ref}  ${item.name}`);
      }
    } else {
      usage();
      process.exit(2);
    }
    break;
  }
  case 'run':
    run();
    break;
  case 'status': {
    const { readStatus } = await import('./status.mjs');
    const statusInfo = readStatus();
    if (statusInfo) {
      console.log(`状态：${statusInfo.state}，设备 #${statusInfo.deviceId ?? '?'}，服务器 ${statusInfo.serverUrl || '?'}`);
    } else {
      const config = loadConfig();
      if (!config) console.log('未配对');
      else console.log(`已配对：设备 #${config.deviceId ?? '?'} @ ${config.serverUrl}`);
    }
    break;
  }
  case 'unpair':
    clearConfig();
    console.log('已清除本地配对信息');
    break;
  default:
    usage();
    process.exit(2);
}
