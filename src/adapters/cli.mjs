// Headless CLI transport：Codex / CodeBuddy 等没有 ACP 的 Agent。
// 统一：spawn → stdin 写 prompt → 逐行解析 stdout JSONL → 映射 runTurn 事件。

import fs from 'node:fs';
import {
  findBinary, findCodexExecutable, codebuddyLaunchSpec, agentEnv,
} from '../agents.mjs';
import {
  spawnAgentProcess, readLines, stopTree, waitForSpawnOutcome, runProcessOnce,
  abortedError, timedOutError, spawnFailureError, tailText,
} from './process.mjs';
import { createParser } from './jsonl.mjs';

function hasOutput(snapshot) {
  return Boolean(snapshot?.text || snapshot?.toolCalls?.length || snapshot?.usage);
}

export function buildCliLaunchSpec(profile, { binary, args } = {}) {
  let base = null;
  if (binary) {
    base = { command: binary, args: [], env: agentEnv() };
  } else if (profile.agentKey === 'codex') {
    const exe = findCodexExecutable();
    if (!exe) {
      throw new Error('未找到 Codex CLI：请安装 @openai/codex，或安装并登录 ChatGPT/Codex 桌面版');
    }
    base = { command: exe, args: [], env: agentEnv() };
  } else if (profile.agentKey === 'codebuddy') {
    base = codebuddyLaunchSpec();
    if (!base) {
      throw new Error('未找到 CodeBuddy CLI：请安装 WorkBuddy 桌面版并登录，或安装 @tencent-ai/codebuddy-code');
    }
  } else {
    const exe = findBinary(profile.binaryNames || []);
    if (!exe) {
      const names = (profile.binaryNames || []).join(' / ') || profile.agentKey;
      throw new Error(`未找到 ${profile.displayName || profile.agentKey} 可执行文件（${names}）`);
    }
    base = { command: exe, args: [], env: agentEnv() };
  }

  return {
    command: base.command,
    args: [
      ...(base.args || []),
      ...(Array.isArray(args) ? args : (profile.cli?.args || [])),
    ].map(String),
    env: base.env || agentEnv(),
  };
}

/** 只跑 `--version`，不发送 prompt、不消耗模型。 */
export async function probeCli(profile, { timeoutMs = 10000, binary } = {}) {
  let spec;
  try {
    spec = buildCliLaunchSpec(profile, {
      binary,
      args: profile.cli?.probeArgs || ['--version'],
    });
  } catch (err) {
    return { ok: false, error: String(err?.message || err).slice(0, 400) };
  }
  const result = await runProcessOnce(spec, { timeoutMs });
  if (result.error) {
    return { ok: false, error: String(result.error.message || result.error).slice(0, 400) };
  }
  if (result.code !== 0) {
    const detail = String(result.stderr || result.stdout || '').trim().split(/\r?\n/).filter(Boolean).slice(-2).join(' ');
    return {
      ok: false,
      error: `退出码 ${result.code}${detail ? `：${detail}` : ''}`.slice(0, 400),
    };
  }
  return { ok: true };
}

/**
 * 跑一轮 CLI Agent。
 * onUpdate({type:'text'|'tool'|'usage',...})，返回与 ACP 相同的 result 结构。
 */
async function runCliTurnOnce({
  profile, cwd, prompt, onUpdate = () => {}, timeoutMs = 900000, signal,
  // 测试用：直接指定可执行文件（例如 node + fake-cli.mjs）。
  binary,
  // 版本差异兜底：使用 profile.cli.argsVariants 中的某一组参数。
  argsOverride,
}) {
  if (signal?.aborted) throw abortedError();
  if (!fs.existsSync(cwd)) throw new Error(`工作区不存在：${cwd}`);

  // 先创建解析器：解析器名非法时不应留下一个已经启动的子进程。
  const parser = createParser(profile.cli.parser, { onUpdate });
  const spec = buildCliLaunchSpec(profile, { binary, args: argsOverride });
  const useStdin = profile.cli?.prompt !== 'arg';
  if (!useStdin) spec.args.push(String(prompt ?? ''));

  const child = spawnAgentProcess(spec, {
    cwd,
    detached: process.platform !== 'win32',
  });
  let stderr = '';
  let spawnError = null;
  child.stderr.on('data', (buf) => { stderr = tailText(stderr, buf.toString(), 8000); });
  child.on('error', (err) => { spawnError = spawnError || err; });
  child.stdin.on('error', () => {});
  let aborted = false;
  let settled = false;
  let resolveOutcome = null;
  let rejectOutcome = null;
  const outcome = new Promise((resolve, reject) => {
    resolveOutcome = resolve;
    rejectOutcome = reject;
  });
  outcome.catch(() => {});

  const settle = (fn) => {
    if (settled) return;
    settled = true;
    fn();
  };

  // CLI 收到终态帧后通常还会挂住；缩短优雅退出的等待，马上清理进程树。
  // 多次调用共享同一个 cleanup，避免重复 taskkill / PowerShell BFS。
  let cleanupPromise = null;
  const stopCliTree = () => {
    if (!cleanupPromise) cleanupPromise = stopTree(child, { graceMs: 500 });
    return cleanupPromise;
  };

  let timedOut = false;
  const abort = () => {
    if (aborted) return;
    aborted = true;
    settled = true;
    stopCliTree();
    rejectOutcome?.(timedOut ? timedOutError() : abortedError());
  };
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  const killer = setTimeout(() => { timedOut = true; abort(); }, timeoutMs);
  killer.unref?.();

  const settleFromParser = (exitCode) => {
    try {
      const state = parser.finish({
        exitCode,
        requireResult: Boolean(profile.cli?.requireResult),
      });
      settle(() => resolveOutcome?.(state));
    } catch (err) {
      settle(() => rejectOutcome?.(err));
    }
  };

  readLines(child.stdout, (line) => {
    if (aborted || settled) return;
    let event;
    try { event = JSON.parse(line); } catch { return; }
    const terminal = parser.handle(event);
    // 有些 CLI（Cursor 等）在结果帧后仍不退出；收到终态就结束并清理进程树。
    if (terminal && profile.cli?.finishOnTerminal !== false) {
      settleFromParser(0);
      stopCliTree();
    }
  });

  child.on('close', (code) => {
    if (!settled) settleFromParser(typeof code === 'number' ? code : -1);
  });

  try {
    const startError = await waitForSpawnOutcome(child);
    if (startError) throw spawnFailureError(startError);
    if (signal?.aborted) throw abortedError();

    try {
      if (useStdin) {
        child.stdin.write(String(prompt ?? ''));
        child.stdin.end();
      } else {
        child.stdin.end();
      }
    } catch {
      // spawn 失败由 outcome / spawnError 统一处理。
    }

    const state = await outcome;
    if (state.error) {
      const err = new Error(String(state.error).slice(0, 800));
      err.code = 'AGENT_ERROR';
      err.stderrTail = stderr.slice(-2000);
      err.hadOutput = hasOutput(parser.snapshot());
      throw err;
    }
    return { ...state, stderrTail: stderr };
  } catch (err) {
    if (err?.code !== 'ABORTED' && err?.code !== 'TIMEOUT'
      && spawnError && !hasOutput(parser.snapshot())) {
      throw spawnFailureError(spawnError);
    }
    throw err;
  } finally {
    clearTimeout(killer);
    signal?.removeEventListener('abort', abort);
    await stopCliTree();
  }
}

function isCliFlagError(err) {
  if (!err || err.code !== 'AGENT_ERROR' || err.hadOutput) return false;
  const text = String(err.stderrTail || err.message || '').toLowerCase();
  return /unknown option|unknown argument|unrecognized|invalid option|unexpected argument|not a valid option|usage:/.test(text);
}

/** C5：把 profile.reuse 的 resume 参数模板替换成实际 sessionId。 */
export function resumeArgsFor(profile, sessionId) {
  const reuse = profile?.reuse;
  if (!reuse || reuse.mode !== 'resume') return [];
  const variants = Array.isArray(reuse.argsVariants)
    ? reuse.argsVariants
    : (Array.isArray(reuse.args) ? [reuse.args] : []);
  return variants
    .filter((args) => Array.isArray(args) && args.length)
    .map((args) => args.map((item) => String(item).replace(/\{sessionId\}/g, sessionId)));
}

/**
 * 对外入口：如果 profile 配置了 argsVariants，只在“启动阶段因参数不被识别而失败、
 * 且还没有任何输出”时尝试下一组参数；一旦模型已经开始执行就绝不重试。
 * C5：带 resumeSessionId 时优先用 resume 参数；参数不被支持则回退普通一轮。
 */
export async function runCliTurn(options) {
  const resumeSessionId = String(options.resumeSessionId || '');
  if (resumeSessionId && options.profile?.reuse?.mode === 'resume') {
    const variants = resumeArgsFor(options.profile, resumeSessionId);
    let lastError = null;
    for (const args of variants) {
      try {
        return await runCliTurnOnce({ ...options, argsOverride: args });
      } catch (err) {
        lastError = err;
        if (!isCliFlagError(err)) throw err;
      }
    }
    if (lastError) {
      // 该版本不支持 resume 参数：回退普通一轮，避免整个步骤失败。
      return runCliTurnOnce({ ...options, argsOverride: null });
    }
  }

  const variants = options.profile?.cli?.argsVariants;
  if (!Array.isArray(variants) || variants.length === 0) {
    return runCliTurnOnce(options);
  }
  let lastError = null;
  for (const args of variants) {
    try {
      return await runCliTurnOnce({ ...options, argsOverride: args });
    } catch (err) {
      lastError = err;
      if (!isCliFlagError(err)) throw err;
    }
  }
  throw lastError;
}
