'use strict';

const os = require('node:os');
const { execFile } = require('node:child_process');

const DEFAULT_TIMEOUT_MS = 8_000;
const MAX_DETAIL = 200;
// 只允许固定命令名和固定参数；渲染层无法传入任意命令。
const SAFE_COMMAND_RE = /^[A-Za-z0-9_.-]+$/;
const SAFE_ARG_RE = /^[A-Za-z0-9_.=/-]+$/;

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Windows cmd.exe / 部分 CLI 按系统代码页输出（中文 Windows 为 GBK）。
 * 先按 UTF-8 解，出现替换字符再按 GBK 重解；TextDecoder 不可用时退回 UTF-8。
 */
function decodeOutput(input) {
  if (input == null) return '';
  if (typeof input === 'string') return input;
  const buffer = Buffer.isBuffer(input) ? input : Buffer.from(input);
  const utf8 = buffer.toString('utf8');
  if (!utf8.includes('�')) return utf8;
  try {
    const gbk = new TextDecoder('gbk').decode(buffer);
    return gbk.includes('�') ? utf8.replaceAll('�', '') : gbk;
  } catch {
    return utf8.replaceAll('�', '');
  }
}

/** 输出只保留第一行，去换行/多余空白，并脱敏 Home 路径与 token。 */
function sanitizeDetail(text, { homeDir = '', max = MAX_DETAIL } = {}) {
  let out = decodeOutput(text).replace(/\r\n?/g, '\n');
  out = out.split('\n').map((line) => line.trim()).find(Boolean) || '';

  if (homeDir && homeDir.length >= 3) {
    const variants = new Set([
      homeDir,
      homeDir.replace(/\\/g, '/'),
      homeDir.replace(/\//g, '\\'),
    ]);
    for (const variant of variants) {
      if (!variant || variant.length < 3) continue;
      out = out.replace(new RegExp(escapeRegExp(variant), 'gi'), '<home>');
    }
  }

  out = out.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer <redacted>');
  out = out.replace(
    /((?:token|api[-_]?key|secret|password)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|\S+)/gi,
    '$1<redacted>',
  );

  return out.slice(0, Math.max(0, Number(max) || MAX_DETAIL));
}

/**
 * Windows 上 npm 全局命令通常是 .cmd/.bat，execFile 无法直接执行，
 * 需要交给 cmd.exe。只对符合固定格式的命令/参数走 shell。
 */
function buildInvocation(command, args = [], platform = process.platform, shell = process.env.ComSpec || 'cmd.exe') {
  const cmd = String(command ?? '');
  const list = (Array.isArray(args) ? args : []).map(String);
  const safe = SAFE_COMMAND_RE.test(cmd) && list.every((arg) => SAFE_ARG_RE.test(arg));
  if (platform === 'win32' && safe && !/\.(exe|com)$/i.test(cmd)) {
    return {
      command: shell,
      args: ['/d', '/s', '/c', [cmd, ...list].join(' ')],
      viaShell: true,
    };
  }
  return { command: cmd, args: list, viaShell: false };
}

function normalizeResult(value) {
  const item = value && typeof value === 'object' ? value : {};
  return {
    available: item.available === true,
    version: typeof item.version === 'string' ? item.version : '',
    error: typeof item.error === 'string' ? item.error : '',
  };
}

/**
 * 执行固定命令的 --version，永不抛错。
 * 返回 { available, version, error }；超时/缺失命令都会降级为 available:false。
 */
function runVersion(command, args = ['--version'], options = {}) {
  const {
    timeoutMs = DEFAULT_TIMEOUT_MS,
    execFileImpl = execFile,
    platform = process.platform,
    homeDir = os.homedir(),
    shell,
    env,
  } = options;

  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(normalizeResult(value));
    };

    let invocation;
    try {
      invocation = buildInvocation(command, args, platform, shell);
    } catch (err) {
      finish({ available: false, version: '', error: sanitizeDetail(err?.message || err, { homeDir }) });
      return;
    }

    try {
      execFileImpl(
        invocation.command,
        invocation.args,
        {
          timeout: timeoutMs,
          windowsHide: true,
          // 先拿 Buffer，交给 decodeOutput 处理 GBK 乱码。
          encoding: null,
          maxBuffer: 1024 * 1024,
          ...(env ? { env } : {}),
        },
        (err, stdout, stderr) => {
          if (err) {
            const detail = sanitizeDetail(
              [stderr, stdout, err?.message || err].filter(Boolean).join(' '),
              { homeDir },
            );
            finish({ available: false, version: '', error: detail || '命令不可用' });
            return;
          }
          finish({
            available: true,
            version: sanitizeDetail(stdout, { homeDir }),
            error: '',
          });
        },
      );
    } catch (err) {
      finish({ available: false, version: '', error: sanitizeDetail(err?.message || err, { homeDir }) });
    }
  });
}

async function safeRun(runVersionImpl, command, args, options) {
  try {
    return normalizeResult(await runVersionImpl(command, args, options));
  } catch (err) {
    return {
      available: false,
      version: '',
      error: sanitizeDetail(err?.message || err, { homeDir: options?.homeDir }),
    };
  }
}

// 固定环境检查列表：只检查运行环境，Agent 交给 sidecar/src/env-check.mjs 统一检测。
const RUNTIME_CHECKS = [
  {
    key: 'git',
    label: 'Git',
    command: 'git',
    installHint: '安装 Git for Windows（https://git-scm.com/download/win），装完重启 Sidecar',
  },
  {
    key: 'node',
    label: 'Node.js',
    command: 'node',
    installHint: '安装 Node.js LTS（https://nodejs.org/zh-cn），装完重启 Sidecar',
  },
  {
    key: 'npm',
    label: 'npm',
    command: 'npm',
    installHint: 'npm 随 Node.js 一起安装；缺失时重装 Node.js LTS',
  },
];

async function runRuntimeChecks(options = {}) {
  const { runVersionImpl = runVersion, ...runOptions } = options;
  const entries = await Promise.all(RUNTIME_CHECKS.map(async (check) => {
    const result = await safeRun(runVersionImpl, check.command, ['--version'], runOptions);
    return [check.key, { ...result, label: check.label, installHint: check.installHint }];
  }));
  return Object.fromEntries(entries);
}

function runtimeHints(runtime = {}) {
  const hints = [];
  for (const check of RUNTIME_CHECKS) {
    const item = runtime[check.key];
    if (!item || item.available) continue;
    hints.push({ level: 'warn', key: check.key, text: `${check.label} 不可用：${check.installHint}` });
  }
  return hints;
}

function nowIso() {
  return new Date().toISOString();
}

/**
 * 统一结果形状，兼容旧页面字段：
 * { git, node, npm, agents: [{key,label,available,installed,version,authStatus,error,hint,installHint,docAnchor}], hints }
 */
function normalizeEnvironment(raw = {}) {
  const sourceRuntime = raw.runtime && typeof raw.runtime === 'object' ? raw.runtime : raw;
  const runtime = {};
  for (const check of RUNTIME_CHECKS) {
    runtime[check.key] = {
      label: check.label,
      ...normalizeResult(sourceRuntime?.[check.key]),
      installHint: check.installHint,
    };
  }

  const agents = (Array.isArray(raw.agents) ? raw.agents : []).map((agent) => {
    const installed = agent.installed !== false && agent.available !== false;
    return {
      key: String(agent.key || 'agent'),
      label: String(agent.label || agent.key || 'Agent'),
      available: installed,
      installed,
      version: String(agent.version || ''),
      authStatus: String(agent.authStatus || 'unknown'),
      error: String(agent.error || ''),
      hint: String(agent.hint || agent.authHint || agent.providerHint || ''),
      installHint: String(agent.installHint || ''),
      docAnchor: String(agent.docAnchor || ''),
    };
  });

  return {
    ...runtime,
    git: runtime.git,
    node: runtime.node,
    npm: runtime.npm,
    agents,
    hints: Array.isArray(raw.hints) ? raw.hints : runtimeHints(runtime),
    checkedAt: raw.checkedAt || nowIso(),
  };
}

/**
 * 本机诊断：
 * - 传 environmentDetector 时，用它返回的完整结果（Sidecar 桌面端走这条）；
 * - 否则只跑 git / Node.js / npm，不再用 PATH 猜测 Agent（避免与设备页分叉）。
 */
async function collectDiagnostics(options = {}) {
  const { environmentDetector, ...runOptions } = options;

  if (typeof environmentDetector === 'function') {
    try {
      const raw = await environmentDetector();
      return normalizeEnvironment(raw);
    } catch (err) {
      const runtime = await runRuntimeChecks(runOptions);
      return normalizeEnvironment({
        runtime,
        agents: [],
        hints: [
          ...runtimeHints(runtime),
          { level: 'warn', key: 'detect', text: `Agent 检测失败：${sanitizeDetail(err?.message || err)}` },
        ],
      });
    }
  }

  const runtime = await runRuntimeChecks(runOptions);
  return normalizeEnvironment({ runtime, agents: [], hints: runtimeHints(runtime) });
}

module.exports = {
  runVersion,
  collectDiagnostics,
  normalizeEnvironment,
  buildInvocation,
  sanitizeDetail,
  decodeOutput,
  RUNTIME_CHECKS,
  DEFAULT_TIMEOUT_MS,
  MAX_DETAIL,
};
