// ACP transport：Claude Code / DeepSeek Harness / Cursor / opencode 共用。
// 逻辑从原 acp/runner.mjs 抽出，保持原有权限桥、取消与超时行为不变。

import { Readable, Writable } from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { client, methods, ndJsonStream, PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import { findBinary, findDshInstall, dshLaunchSpec, agentEnv } from '../agents.mjs';
import {
  spawnAgentProcess, stopTree, waitForSpawnOutcome, abortedError, timedOutError, spawnFailureError,
} from './process.mjs';

const SIDECAR_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const MAX_TEXT_CHARS = 200_000;

function hasAgentOutput(stats) {
  return Boolean(stats.text || stats.toolCalls.length || stats.usage || stats.stopReason);
}

/**
 * 部分 ACP Agent（如 DSH）用 JSON 数组字符串表示模型，例如
 * `["deepseek-official","deepseek-v4-flash"]`；展示时取最后一段。
 */
function normalizeModelValue(value) {
  const raw = String(value ?? '').trim();
  if (!raw.startsWith('[')) return raw;
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.length) return String(parsed[parsed.length - 1]).trim();
  } catch { /* 不是合法 JSON，按原值处理 */ }
  return raw;
}

function flattenAcpOptions(options) {
  const out = [];
  for (const item of Array.isArray(options) ? options : []) {
    // 分组 select：{ group, name, options: [{ value, name }] }
    if (Array.isArray(item?.options)) {
      for (const leaf of item.options) {
        out.push({
          id: String(leaf?.value ?? ''),
          label: String(leaf?.name || leaf?.value || ''),
          ...(item.group || item.name ? { group: String(item.group || item.name) } : {}),
        });
      }
      continue;
    }
    out.push({
      id: String(item?.value ?? ''),
      label: String(item?.name || item?.value || ''),
    });
  }
  return out.filter((item) => item.id).slice(0, 20);
}

/**
 * 从 ACP `session/new` 的 configOptions 里取当前模型。
 * 只保留模型 id/名称，不上报任何密钥或路径。
 */
export function pickAcpModel(configOptions) {
  if (!Array.isArray(configOptions)) return null;
  const option = configOptions.find((item) => item?.category === 'model' || item?.id === 'model');
  if (!option) return null;
  const modelId = normalizeModelValue(option.currentValue);
  if (!modelId) return null;
  return { modelId, options: flattenAcpOptions(option.options) };
}

export function buildAcpLaunchSpec(profile) {
  if (profile.agentKey === 'claude') {
    const exe = process.env.CLAUDE_CODE_EXECUTABLE || findBinary(['claude']);
    if (!exe) throw new Error('未找到 claude 可执行文件');
    return {
      command: process.execPath,
      args: [path.join(SIDECAR_DIR, 'node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js')],
      env: agentEnv({
        CLAUDE_CODE_EXECUTABLE: exe,
        CLAUDE_AGENT_ACP_PROTOCOL: 'v1',
      }),
    };
  }

  if (profile.agentKey === 'deepseek') {
    // 只使用用户本机安装的 DSH 桌面端，用它自己的运行时启动。
    const install = findDshInstall();
    if (!install) {
      throw new Error('未检测到 DeepSeek Harness 桌面端，请先安装并登录 DSH 后再试');
    }
    return dshLaunchSpec(install);
  }

  const launch = profile.acp || {};
  if (launch.launch === 'binary') {
    const exe = findBinary(profile.binaryNames || []);
    if (!exe) {
      const names = (profile.binaryNames || []).join(' / ') || profile.agentKey;
      throw new Error(`未找到 ${profile.displayName || profile.agentKey} 可执行文件（${names}）`);
    }
    return {
      command: exe,
      args: [...(launch.args || [])].map(String),
      env: agentEnv(),
    };
  }

  throw new Error(`不支持的 Agent：${profile.agentKey}`);
}

export function permissionTitle(params) {
  const toolCall = params?.toolCall || {};
  return String(toolCall.title || toolCall.kind || 'Agent 请求权限').slice(0, 200);
}

// 只挑少量常见字段做预览，绝不把完整 rawInput（可能含大段文件内容/密钥）发到云端。
export function permissionPreview(params) {
  const raw = params?.toolCall?.rawInput;
  if (!raw || typeof raw !== 'object') return '';
  const parts = [];
  for (const key of ['command', 'description', 'file_path', 'path', 'pattern', 'query']) {
    const value = raw[key];
    if (typeof value === 'string' && value.trim()) {
      parts.push(`${key}: ${value.trim().slice(0, 300)}`);
    }
  }
  return parts.join('\n').slice(0, 600);
}

export function selectPermissionOption(params, decision) {
  const options = Array.isArray(params?.options) ? params.options : [];
  if (decision?.optionId) {
    const exact = options.find((option) => option.optionId === decision.optionId);
    if (exact) return exact;
  }
  return options.find((option) => option.kind === 'allow_once')
    || options.find((option) => option.kind === 'allow_always')
    || null;
}

/**
 * 跑一轮 ACP Agent。onUpdate({type:'text'|'tool'|'usage',...})。
 * 未传 onPermissionRequest 时保持旧行为：一律选择 allow_once/allow_always。
 */
export async function runAcpTurn({
  profile, agentKey, cwd, prompt, onUpdate = () => {}, timeoutMs = 900000, signal,
  onPermissionRequest = null,
}) {
  if (signal?.aborted) throw abortedError();
  if (!fs.existsSync(cwd)) throw new Error(`工作区不存在：${cwd}`);
  const spec = buildAcpLaunchSpec(profile || { agentKey });
  const child = spawnAgentProcess(spec, {
    cwd,
    // POSIX 独立进程组，停止时可整组 kill；Windows 用 taskkill /T + 子树清理。
    detached: process.platform !== 'win32',
  });
  let stderr = '';
  let spawnError = null;
  child.stderr.on('data', (buf) => { stderr = (stderr + buf.toString()).slice(-8000); });
  child.on('error', (err) => { spawnError = spawnError || err; });

  const stats = { text: '', toolCalls: [], usage: null, stopReason: null, textTruncated: false };
  let aborted = false;
  let timedOut = false;
  // 结束信号必须能打断「卡在 nextUpdate / connectWith 上」的轮次。
  let rejectAbort = null;
  const abortPromise = new Promise((_, reject) => { rejectAbort = reject; });
  abortPromise.catch(() => {});
  const abort = () => {
    if (aborted) return;
    aborted = true;
    rejectAbort?.(timedOut ? timedOutError() : abortedError());
    stopTree(child);
  };
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  const killer = setTimeout(() => { timedOut = true; abort(); }, timeoutMs);
  killer.unref?.();

  const stream = ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout));
  const autoAllow = (ctx) => {
    const options = ctx.params?.options || [];
    const allow = options.find((o) => o.kind === 'allow_once')
      || options.find((o) => o.kind === 'allow_always')
      || options[0];
    return allow
      ? { outcome: { outcome: 'selected', optionId: allow.optionId } }
      : { outcome: { outcome: 'cancelled' } };
  };

  const app = client({ name: 'agent-sidecar' })
    .onRequest(methods.client.session.requestPermission, async (ctx) => {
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
            if (!signal) return resolve(null);
            if (signal.aborted) return resolve(null);
            signal.addEventListener('abort', () => resolve(null), { once: true });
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
    });

  try {
    // 可执行文件缺失等 spawn 失败不会抛异常，必须显式识别。
    const startError = await waitForSpawnOutcome(child);
    if (startError) throw spawnFailureError(startError);
    if (aborted) throw timedOut ? timedOutError() : abortedError();

    await Promise.race([app.connectWith(stream, async (ctx) => {
      await ctx.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        clientInfo: { name: 'agent-sidecar', version: '0.2.0' },
        clientCapabilities: {},
      });
      const session = await ctx.buildSession({ cwd, mcpServers: [] }).start();
      const promptPromise = session.prompt(prompt);

      for (;;) {
        if (aborted) break;
        const msg = await session.nextUpdate();
        if (msg.kind === 'stop') { stats.stopReason = msg.stopReason; break; }
        const update = msg.update;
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
        } else if (type === 'tool_call' || type === 'tool_call_update') {
          const entry = {
            toolCallId: update.toolCallId,
            title: update.title,
            kind: update.kind,
            status: update.status,
          };
          stats.toolCalls.push(entry);
          onUpdate({ type: 'tool', ...entry });
        } else if (type === 'usage_update') {
          stats.usage = update;
          onUpdate({ type: 'usage', usage: update });
        }
      }

      await promptPromise.catch(() => {});
      session.dispose();
    }), abortPromise]);
  } catch (err) {
    if (!aborted) {
      if (spawnError && !hasAgentOutput(stats)) throw spawnFailureError(spawnError);
      throw err;
    }
  } finally {
    clearTimeout(killer);
    signal?.removeEventListener('abort', abort);
    await stopTree(child);
  }

  if (aborted) throw timedOut ? timedOutError() : abortedError();
  if (spawnError && !hasAgentOutput(stats)) throw spawnFailureError(spawnError);
  return { ...stats, stderrTail: stderr };
}

/**
 * 环境探测：真正建立一次 ACP 连接并完成 initialize + session/new，
 * 不发送 prompt、不调用模型。
 */
export async function probeAcp(profile, { timeoutMs = 20000 } = {}) {
  let child = null;
  let stderr = '';
  let timedOut = false;
  let spawnError = null;
  let model = null;
  try {
    const spec = buildAcpLaunchSpec(profile);
    const cwd = os.tmpdir();
    child = spawnAgentProcess(spec, {
      cwd,
      detached: process.platform !== 'win32',
    });
    // 必须监听 error：可执行文件被卸载/权限变化时 spawn 会异步抛 ENOENT。
    child.on('error', (err) => { spawnError = spawnError || err; });
    child.stderr.on('data', (buf) => { stderr = (stderr + buf.toString()).slice(-4000); });

    const app = client({ name: 'agent-sidecar-probe' })
      .onRequest(methods.client.session.requestPermission, async () => ({
        outcome: { outcome: 'cancelled' },
      }));

    let timer = null;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(new Error('探测超时'));
      }, timeoutMs);
      timer.unref?.();
    });

    try {
      await Promise.race([
        app.connectWith(ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout)), async (ctx) => {
          await ctx.request(methods.agent.initialize, {
            protocolVersion: PROTOCOL_VERSION,
            clientInfo: { name: 'agent-sidecar', version: 'probe' },
            clientCapabilities: {},
          });
          const session = await ctx.buildSession({ cwd, mcpServers: [] }).start();
          model = pickAcpModel(session.newSessionResponse?.configOptions);
          session.dispose();
        }),
        timeout,
      ]);
    } finally {
      clearTimeout(timer);
    }
    return { ok: true, model };
  } catch (err) {
    const detail = stderr.trim().split(/\r?\n/).filter(Boolean).slice(-2).join(' ').slice(0, 240);
    const message = String(spawnError?.message || err?.message || err);
    return {
      ok: false,
      error: `${timedOut ? '探测超时' : message}${detail ? `：${detail}` : ''}`.slice(0, 400),
    };
  } finally {
    if (child) {
      if (timedOut) { try { child.kill(); } catch { /* ignore */ } }
      await stopTree(child);
    }
  }
}
