import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AGENT_PROFILES, defaultCapabilities } from './adapters/registry.mjs';
import { decodeOutput } from './decode.mjs';

const WHICH = process.platform === 'win32' ? 'where' : 'which';

/**
 * 启动 Agent 子进程时的环境变量：继承系统环境，但去掉Sidecar自己的认证与内部配置。
 * Agent（包括审查 Agent）不应该拿到设备 token / Sidecar 控制变量。
 */
export function agentEnv(extra = {}) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^SIDECAR_/i.test(key)) continue;
    env[key] = value;
  }
  return { ...env, ...extra };
}

export function selectBinaryPath(lines) {
  const cleaned = (Array.isArray(lines) ? lines : [])
    .map((line) => String(line).trim())
    .filter(Boolean);
  return (
    cleaned.find((p) => p.toLowerCase().endsWith('.exe')) ||
    cleaned.find((p) => /\.(cmd|bat)$/i.test(p)) ||
    cleaned[0] ||
    null
  );
}

export function buildCmdInvocation(exe, args = []) {
  const quotedArgs = args.map((a) => {
    const s = String(a);
    return /\s/.test(s) ? `"${s}"` : s;
  });
  return `""${exe}" ${quotedArgs.join(' ')}"`;
}

export function runCommand(exe, args, options = {}) {
  const { encoding = 'utf8', ...rest } = options;
  // 先拿原始 Buffer：cmd.exe 在中文 Windows 上按 GBK 输出，直接按 utf8 解会乱码。
  const opts = {
    stdio: ['ignore', 'pipe', 'ignore'],
    ...rest,
    encoding: null,
  };
  let raw;
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(exe)) {
    const shell = process.env.ComSpec || 'cmd.exe';
    raw = execFileSync(shell, ['/d', '/s', '/c', buildCmdInvocation(exe, args)], {
      ...opts,
      windowsVerbatimArguments: true,
    });
  } else {
    raw = execFileSync(exe, args, opts);
  }
  if (encoding === null || encoding === 'buffer') return raw;
  return decodeOutput(raw);
}

export function findBinaries(names) {
  const out = [];
  for (const name of names) {
    try {
      const text = decodeOutput(execFileSync(WHICH, [name], {
        encoding: null,
        timeout: 5000,
        stdio: ['ignore', 'pipe', 'ignore'],
      }));
      for (const line of text.split(/\r?\n/)) {
        const candidate = line.trim();
        if (candidate && !out.includes(candidate)) out.push(candidate);
      }
    } catch {
      // not installed
    }
  }
  return out;
}

export function findBinary(names) {
  if (names.includes('claude') && process.env.CLAUDE_CODE_EXECUTABLE) {
    return process.env.CLAUDE_CODE_EXECUTABLE;
  }
  return selectBinaryPath(findBinaries(names));
}

function parseVersionText(text) {
  const tokens = String(text || '').trim().split(/\s+/).filter(Boolean);
  if (!tokens.length) return '';
  // "codex-cli 0.171.0-alpha.13" -> 0.171.0-alpha.13；"2.1.222 (Claude Code)" -> 2.1.222
  return tokens.find((token) => /\d/.test(token)) || tokens[0];
}

function safeVersion(exe) {
  try {
    return parseVersionText(runCommand(exe, ['--version'], {
      encoding: 'utf8',
      timeout: 10000,
    }));
  } catch {
    return '';
  }
}

const DSH_EXE_NAME = 'DeepSeek Harness.exe';
const DSH_CLI_REL = path.join(
  'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai',
  'dsh-desktop-host', 'lib', 'cli.js'
);
const DSH_DISCOVERY_TTL_MS = 30_000;
let dshInstallCache = { at: 0, dir: null };

// 安装位置以注册表为准（用户可能装在 D:\ 等任意目录），常见路径仅作兜底。
function dshInstallFromRegistry() {
  if (process.platform !== 'win32') return '';
  const command = [
    "$ErrorActionPreference='SilentlyContinue'",
    "$roots=@('HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*')",
    "$app=Get-ItemProperty $roots | Where-Object { $_.DisplayName -like 'DeepSeek Harness*' } | Select-Object -First 1",
    "if ($app -and $app.InstallLocation) { $app.InstallLocation }",
  ].join('; ');
  try {
    const out = decodeOutput(execFileSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command', command,
    ], { encoding: null, timeout: 15000, stdio: ['ignore', 'pipe', 'ignore'] }));
    return String(out || '').trim().replace(/[\\/]+$/, '');
  } catch {
    return '';
  }
}

function dshInstallCandidates() {
  const dirs = [];
  const { LOCALAPPDATA, ProgramFiles } = process.env;
  const programFilesX86 = process.env['ProgramFiles(x86)'];
  if (LOCALAPPDATA) dirs.push(path.join(LOCALAPPDATA, 'Programs', 'DeepSeek Harness'));
  if (ProgramFiles) dirs.push(path.join(ProgramFiles, 'DeepSeek Harness'));
  if (programFilesX86) dirs.push(path.join(programFilesX86, 'DeepSeek Harness'));
  return dirs;
}

// 只使用用户本机安装的 DSH；找不到时返回 null，由调用方给出明确错误。
export function findDshInstall({ refresh = false } = {}) {
  const now = Date.now();
  // 找到后进程内长期复用（避免执行步骤时再跑注册表查询）；连接时会 refresh。
  if (!refresh && dshInstallCache.dir) return dshInstallCache.dir;
  if (!refresh && now - dshInstallCache.at < DSH_DISCOVERY_TTL_MS) {
    return dshInstallCache.dir;
  }
  const candidates = [dshInstallFromRegistry(), ...dshInstallCandidates()].filter(Boolean);
  let found = null;
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, DSH_EXE_NAME))) { found = dir; break; }
  }
  dshInstallCache = { at: now, dir: found };
  return found;
}

export function dshCliPath(installDir) {
  return path.join(installDir, DSH_CLI_REL);
}

// DSH 桌面端自带 Electron 44.7.0（其原生加载器白名单内），必须用它自己的运行时启动；
// 用本应用的 Electron 45.x 会被 DSH 拒绝（ACP connection closed）。
export function dshLaunchSpec(installDir) {
  return {
    command: path.join(installDir, DSH_EXE_NAME),
    args: ['--expose-internals', dshCliPath(installDir), '--profile', 'acp'],
    env: agentEnv({ ELECTRON_RUN_AS_NODE: '1' }),
  };
}

function safeDshVersion(installDir) {
  const spec = dshLaunchSpec(installDir);
  try {
    return execFileSync(spec.command, [...spec.args, '--version'], {
      encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'ignore'], env: spec.env,
    }).trim().split(/\s+/)[0] || '';
  } catch {
    return '';
  }
}

// ---- OpenAI Codex desktop (MSIX) ---------------------------------------
// ChatGPT 桌面版（OpenAI.Codex）内置了 codex.exe（codex-cli），但它不在 PATH 上。
const CODEX_DISCOVERY_TTL_MS = 30_000;
let codexDesktopCache = { at: 0, path: null };

function codexDesktopFromAppx() {
  if (process.platform !== 'win32') return '';
  const command = [
    "$ErrorActionPreference='SilentlyContinue'",
    "$p=Get-AppxPackage -Name 'OpenAI.Codex' | Select-Object -First 1",
    'if ($p) { $p.InstallLocation }',
  ].join('; ');
  try {
    const out = decodeOutput(execFileSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command', command,
    ], { encoding: null, timeout: 15000, stdio: ['ignore', 'pipe', 'ignore'] }));
    return String(out || '').trim();
  } catch {
    return '';
  }
}

function findCodexDesktopCli({ refresh = false } = {}) {
  const now = Date.now();
  if (!refresh && now - codexDesktopCache.at < CODEX_DISCOVERY_TTL_MS) {
    return codexDesktopCache.path;
  }
  const install = codexDesktopFromAppx();
  let found = null;
  for (const rel of [path.join('app', 'resources', 'codex.exe'), path.join('app', 'Codex.exe')]) {
    if (!install) break;
    const candidate = path.join(install, rel);
    if (fs.existsSync(candidate)) { found = candidate; break; }
  }
  codexDesktopCache = { at: now, path: found };
  return found;
}

/** 优先 PATH 上的 codex；没有则用 ChatGPT/Codex 桌面版内置的 codex.exe。 */
export function findCodexExecutable({ refresh = false } = {}) {
  if (process.env.CODEX_EXECUTABLE) return process.env.CODEX_EXECUTABLE;
  return findBinary(['codex']) || findCodexDesktopCli({ refresh });
}

// ---- WorkBuddy desktop (bundled CodeBuddy CLI) -------------------------
// WorkBuddy 桌面版内置 codebuddy CLI：resources/app.asar.unpacked/cli/dist/codebuddy-lite-wb.mjs
// 用 WorkBuddy 自带的 Node 运行；不要直接启动 WorkBuddy.exe（那是 GUI）。
const WORKBUDDY_DISCOVERY_TTL_MS = 30_000;
let workbuddyCache = { at: 0, dir: null };

function workbuddyInstallFromRegistry() {
  if (process.platform !== 'win32') return '';
  const command = [
    "$ErrorActionPreference='SilentlyContinue'",
    "$roots=@('HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*')",
    "$app=Get-ItemProperty $roots | Where-Object { $_.DisplayName -like 'WorkBuddy*' } | Select-Object -First 1",
    "if ($app -and $app.DisplayIcon) { ($app.DisplayIcon -split ',')[0] } elseif ($app -and $app.InstallLocation) { $app.InstallLocation }",
  ].join('; ');
  try {
    const out = decodeOutput(execFileSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command', command,
    ], { encoding: null, timeout: 15000, stdio: ['ignore', 'pipe', 'ignore'] }));
    const value = String(out || '').trim().replace(/^"(.*)"$/, '$1');
    if (!value) return '';
    return fs.existsSync(value) && fs.statSync(value).isFile() ? path.dirname(value) : value;
  } catch {
    return '';
  }
}

function workbuddyInstallCandidates() {
  const dirs = [];
  const { LOCALAPPDATA, ProgramFiles } = process.env;
  if (LOCALAPPDATA) {
    dirs.push(path.join(LOCALAPPDATA, 'Programs', 'WorkBuddy'));
    dirs.push(path.join(LOCALAPPDATA, 'WorkBuddy'));
  }
  if (ProgramFiles) dirs.push(path.join(ProgramFiles, 'WorkBuddy'));
  dirs.push('D:\\WorkBuddy');
  return dirs;
}

export function findWorkBuddyInstall({ refresh = false } = {}) {
  const now = Date.now();
  if (!refresh && now - workbuddyCache.at < WORKBUDDY_DISCOVERY_TTL_MS) {
    return workbuddyCache.dir;
  }
  const candidates = [workbuddyInstallFromRegistry(), ...workbuddyInstallCandidates()].filter(Boolean);
  let found = null;
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'resources', 'app.asar.unpacked', 'cli', 'dist', 'codebuddy-lite-wb.mjs'))) {
      found = dir;
      break;
    }
  }
  workbuddyCache = { at: now, dir: found };
  return found;
}

function findWorkBuddyNode() {
  const versionsDir = path.join(os.homedir(), '.workbuddy', 'binaries', 'node', 'versions');
  const candidates = [];
  try {
    const current = fs.readFileSync(path.join(versionsDir, 'current'), 'utf8').trim();
    if (current) candidates.push(path.join(versionsDir, current, 'node.exe'));
  } catch { /* ignore */ }
  try {
    for (const entry of fs.readdirSync(versionsDir)) {
      if (entry === 'current' || entry === '.locks') continue;
      candidates.push(path.join(versionsDir, entry, 'node.exe'));
    }
  } catch { /* ignore */ }
  return candidates.find((candidate) => fs.existsSync(candidate)) || '';
}

/** CodeBuddy 启动 spec：PATH 上的 codebuddy 优先，否则用 WorkBuddy 内置 CLI。 */
export function codebuddyLaunchSpec({ refresh = false } = {}) {
  const pathBin = findBinary(['codebuddy', 'cbc', 'codebuddy-code']);
  if (pathBin) {
    return { command: pathBin, args: [], env: agentEnv(), source: 'path' };
  }
  const install = findWorkBuddyInstall({ refresh });
  if (!install) return null;
  const script = path.join(install, 'resources', 'app.asar.unpacked', 'cli', 'dist', 'codebuddy-lite-wb.mjs');
  if (!fs.existsSync(script)) return null;
  const node = findWorkBuddyNode();
  if (node) {
    return { command: node, args: [script], env: agentEnv(), source: 'bundled' };
  }
  const exe = path.join(install, 'WorkBuddy.exe');
  if (fs.existsSync(exe)) {
    return {
      command: exe,
      args: ['--disable-warning=ExperimentalWarning', script],
      env: agentEnv({ ELECTRON_RUN_AS_NODE: '1' }),
      source: 'bundled',
    };
  }
  return null;
}

function versionOfLaunchSpec(spec) {
  try {
    return parseVersionText(runCommand(spec.command, [...spec.args, '--version'], {
      encoding: 'utf8',
      timeout: 15000,
    }));
  } catch {
    return '';
  }
}

export function normalizeCapabilityTags(value, max = 20) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const out = [];
  for (const item of value) {
    const tag = String(item ?? '').trim().toLowerCase().slice(0, 32);
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag);
    if (out.length >= max) break;
  }
  return out;
}

export function normalizeCapabilities(agentKey, override = {}) {
  const base = defaultCapabilities(agentKey);
  const patch = override && typeof override === 'object' ? override : {};
  const merged = { ...base, ...patch };
  const maxParallel = Number(merged.limits?.maxParallel);
  // permissionMode 由 profile 决定，不允许本地覆盖；只有 CLI Agent 会带 auto。
  const permissionMode = base.permissionMode === 'auto' ? 'auto' : undefined;
  return {
    chat: merged.chat !== false,
    stream: merged.stream !== false,
    edit: merged.edit !== false,
    ...(permissionMode ? { permissionMode } : {}),
    taskTypes: normalizeCapabilityTags(merged.taskTypes),
    skills: normalizeCapabilityTags(merged.skills),
    tools: normalizeCapabilityTags(merged.tools),
    limits: {
      maxParallel: Number.isInteger(maxParallel) && maxParallel > 0
        ? Math.min(8, maxParallel)
        : 1,
    },
  };
}

const MAX_EXTENSION_NAMES = 20;

function safeSubdirs(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

/** 列出已安装 skill：只认带 SKILL.md 的目录，只取名称。 */
export function listSkillNames(dir) {
  return safeSubdirs(dir)
    .filter((name) => fs.existsSync(path.join(dir, name, 'SKILL.md')))
    .slice(0, MAX_EXTENSION_NAMES);
}

/** 从 config.toml 里取 [mcp_servers.name] 的服务器名称。 */
export function parseMcpServerNames(text) {
  const names = [];
  for (const match of String(text || '').matchAll(/^\s*\[mcp_servers\.([^\].]+)\]/gm)) {
    names.push(match[1].trim());
  }
  return [...new Set(names)].filter(Boolean).slice(0, MAX_EXTENSION_NAMES);
}

function readTextIfExists(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

function claudeMcpNames() {
  try {
    const parsed = JSON.parse(readTextIfExists(path.join(os.homedir(), '.claude.json')));
    return Object.keys(parsed?.mcpServers || {}).slice(0, MAX_EXTENSION_NAMES);
  } catch {
    return [];
  }
}

/**
 * 只读发现本机已安装的 skills / MCP 服务器名称，用于展示。
 * 不读取 skill 内容、不上报密钥；这些名称不参与调度匹配。
 */
export function detectAgentExtensions(agentKey) {
  const home = os.homedir();
  const key = String(agentKey || '');
  let skills = [];
  let mcpServers = [];
  if (key === 'claude') {
    skills = listSkillNames(path.join(home, '.claude', 'skills'));
    mcpServers = claudeMcpNames();
  } else if (key === 'deepseek') {
    skills = listSkillNames(path.join(home, '.dsh', 'skills'));
  } else if (key === 'codex') {
    const dir = process.env.CODEX_HOME || path.join(home, '.codex');
    mcpServers = parseMcpServerNames(readTextIfExists(path.join(dir, 'config.toml')));
  } else if (key === 'codebuddy') {
    skills = listSkillNames(path.join(home, '.codebuddy', 'skills'));
  } else {
    skills = listSkillNames(path.join(home, `.${key}`, 'skills'));
  }
  const out = {};
  if (skills.length) out.skills = normalizeCapabilityTags(skills);
  if (mcpServers.length) out.mcpServers = normalizeCapabilityTags(mcpServers);
  return out;
}

export function buildAgentCard(input) {
  const profile = AGENT_PROFILES[String(input.agentKey)] || null;
  const capabilities = normalizeCapabilities(input.agentKey, input.capabilities);
  const extensions = detectAgentExtensions(input.agentKey);
  if (extensions.skills || extensions.mcpServers) capabilities.extensions = extensions;
  return {
    agentKey: String(input.agentKey),
    agentType: String(input.agentType),
    displayName: String(input.displayName || profile?.displayName || input.agentType || input.agentKey),
    // C5/D4 能力判断需要知道传输类型（acp / cli）。
    transport: String(profile?.transport || ''),
    version: String(input.version || ''),
    status: String(input.status || 'online'),
    capabilities,
    model: input.model || {},
    auth: input.auth || { mode: 'unknown', source: 'unknown' },
    reportedAt: new Date().toISOString(),
  };
}

export function detectClaude(overrides = {}) {
  const exe = findBinary(['claude']);
  if (!exe) return null;

  let auth = { mode: 'unknown', source: 'unknown', status: 'unknown' };
  try {
    const status = JSON.parse(
      runCommand(exe, ['auth', 'status'], {
        encoding: 'utf8',
        timeout: 10000,
      })
    );
    if (status.loggedIn === false) {
      auth = { mode: 'unknown', source: 'cli', status: 'not_logged_in' };
    } else if (status.loggedIn === true || status.authMethod) {
      auth = {
        mode: status.authMethod === 'oauth_token' ? 'subscription' : 'api_key',
        source: 'cli',
        status: 'logged_in',
      };
    } else {
      auth = { mode: 'unknown', source: 'cli', status: 'unknown' };
    }
  } catch {
    // 旧版 CLI 可能没有 auth status；保持未知，不误判为未登录。
    auth = { mode: 'unknown', source: 'cli', status: 'unknown' };
  }
  auth = withAuthHint('claude', auth);

  return buildAgentCard({
    agentKey: 'claude',
    agentType: 'claude-code',
    version: safeVersion(exe),
    auth,
    capabilities: overrides,
  });
}

export function detectDeepSeek(overrides = {}) {
  const install = findDshInstall({ refresh: true });
  if (!install) return null;

  const credentials = path.join(os.homedir(), '.dsh', '.credentials.yaml');
  const hasCredentials = fs.existsSync(credentials);

  return buildAgentCard({
    agentKey: 'deepseek',
    agentType: 'deepseek-harness',
    version: safeDshVersion(install),
    auth: withAuthHint('deepseek', {
      mode: hasCredentials ? 'api_key' : 'unknown',
      source: 'credentials_file',
      status: hasCredentials ? 'logged_in' : 'not_logged_in',
    }),
    capabilities: overrides,
  });
}

// 登录状态只做「凭据是否存在」的判断，绝不读取密钥内容。
// logged_in = 找到环境变量或认证文件；unknown = 只有配置目录（可能只是安装过）；
// not_logged_in = 什么都没找到。
const AUTH_HINTS = {
  claude: '在终端运行 claude，按提示完成登录',
  deepseek: '打开 DeepSeek Harness 桌面版并完成登录',
  codex: '在终端运行 codex login（或确认 ~/.codex/auth.json 有效）',
  codebuddy: '在终端运行 codebuddy，进入后输入 /login；如果只有 WorkBuddy 桌面版，内置 CLI 是 headless 版，不能交互登录，请安装独立 CLI 或设置 CODEBUDDY_API_KEY',
  cursor: '运行 cursor-agent login',
  opencode: '运行 opencode auth login',
  gemini: '运行 gemini 登录，或设置 GEMINI_API_KEY',
  qwen: '运行 qwen 登录，或设置 DASHSCOPE_API_KEY',
  copilot: '运行 copilot 登录，或配置 GitHub 凭据环境变量',
};

function withAuthHint(agentKey, auth, hintOverride = '') {
  const status = auth?.status || 'unknown';
  return {
    ...auth,
    status,
    hint: status === 'logged_in' ? '' : (hintOverride || AUTH_HINTS[agentKey] || ''),
  };
}

/** 只检查环境变量是否存在、认证文件/配置目录是否存在，绝不读取密钥内容。 */
function detectAgentAuth(profile) {
  const auth = profile?.auth || {};
  if ((auth.envKeys || []).some((key) => Boolean(process.env[key]))) {
    return { mode: 'api_key', source: 'env', status: 'logged_in' };
  }
  for (const rel of auth.files || []) {
    if (rel && fs.existsSync(path.join(os.homedir(), rel))) {
      return {
        mode: auth.fileMode || 'unknown',
        source: auth.source || 'auth_file',
        status: 'logged_in',
      };
    }
  }
  for (const rel of auth.dirs || []) {
    if (rel && fs.existsSync(path.join(os.homedir(), rel))) {
      return {
        mode: auth.dirMode || 'unknown',
        source: auth.source || 'config_dir',
        status: 'unknown',
      };
    }
  }
  return { mode: 'unknown', source: 'unknown', status: 'not_logged_in' };
}

/**
 * Codex 的 `login status` 比凭据文件更准确；凭据文件存在但 provider 不可用时，
 * 仍算「已登录」，只额外给一条 provider 提示。
 */
function probeCodexAuth(exe) {
  try {
    const text = String(runCommand(exe, ['login', 'status'], {
      encoding: 'utf8',
      timeout: 8000,
    }) || '').toLowerCase();
    if (/not logged in|logged out|please log ?in|not authenticated|no api key/.test(text)) {
      return { mode: 'unknown', source: 'cli', status: 'not_logged_in' };
    }
    if (/logged in|authenticated|api key|chatgpt/.test(text)) {
      return {
        mode: /api key/.test(text) ? 'api_key' : 'subscription',
        source: 'cli',
        status: 'logged_in',
      };
    }
  } catch {
    // 旧版 Codex 可能没有 login status，回退到凭据文件。
  }
  return null;
}

export function parseCodexProviderHint(text) {
  const match = String(text || '').match(/base_url\s*=\s*["']([^"']+)["']/i);
  if (!match) return '';
  if (/^https?:\/\/(127\.0\.0\.1|localhost)(?::|\/|$)/i.test(match[1])) {
    return 'provider 指向本地代理：任务超时通常是它没有可用模型，请先确认该代理的模型列表，不要反复重启 Sidecar';
  }
  return '';
}

/**
 * 只解析 Codex config.toml 里的 model / model_provider。
 * 该文件可能含明文 token 等敏感字段，绝不能整份上报。
 */
export function parseCodexModelConfig(text) {
  const src = String(text || '');
  const model = src.match(/^\s*model\s*=\s*["']([^"']+)["']/m)?.[1] || '';
  const provider = src.match(/^\s*model_provider\s*=\s*["']([^"']+)["']/m)?.[1] || '';
  return model ? { modelId: model, ...(provider ? { provider } : {}) } : {};
}

function readCodexModel() {
  // 与 codex CLI 一致：设置 CODEX_HOME 时读该目录，便于测试或多配置切换。
  const dir = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const file = path.join(dir, 'config.toml');
  try {
    return parseCodexModelConfig(fs.readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
}

/** 只解析 CodeBuddy `~/.codebuddy/settings.json` 里的 model，不读取其他字段。 */
export function parseCodeBuddyModelConfig(text) {
  try {
    const parsed = JSON.parse(String(text || ''));
    const model = typeof parsed?.model === 'string' ? parsed.model.trim() : '';
    return model ? { modelId: model } : {};
  } catch {
    return {};
  }
}

function readCodeBuddyModel() {
  const file = path.join(os.homedir(), '.codebuddy', 'settings.json');
  try {
    return parseCodeBuddyModelConfig(fs.readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
}

/**
 * CodeBuddy 没有 auth status 子命令，也没有固定的凭据文件；
 * 独立 CLI 登录后会在 local_storage 快照里写入非空 userId。
 * 只判断键是否存在，不读取/上报任何值。
 */
export function parseCodeBuddyLoginState(text) {
  try {
    const parsed = JSON.parse(String(text || ''));
    const userId = parsed?.['0']?.userId;
    return userId != null && String(userId).trim() !== '';
  } catch {
    return false;
  }
}

function probeCodeBuddyLogin() {
  const dir = path.join(os.homedir(), '.codebuddy', 'local_storage');
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.info')) continue;
      try {
        if (parseCodeBuddyLoginState(fs.readFileSync(path.join(dir, name), 'utf8'))) {
          return { mode: 'subscription', source: 'config_dir', status: 'logged_in' };
        }
      } catch { /* 单个文件损坏不影响其他 */ }
    }
  } catch { /* 目录不存在：交给默认检测 */ }
  return null;
}

function codexProviderHint() {
  const file = path.join(os.homedir(), '.codex', 'config.toml');
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
  return parseCodexProviderHint(text);
}

/**
 * 通用二进制 Agent 检测：Codex / CodeBuddy / Cursor / opencode。
 * 依赖可注入，便于在没有安装真实 CLI 的环境做测试。
 */
export function detectBinaryAgent(profile, overrides = {}, deps = {}) {
  if (!profile) return null;
  const findBinaryImpl = deps.findBinary || findBinary;
  const versionImpl = deps.safeVersion || safeVersion;
  const exe = findBinaryImpl(profile.binaryNames || []);
  if (!exe) return null;
  return buildAgentCard({
    agentKey: profile.agentKey,
    agentType: profile.agentType,
    displayName: profile.displayName,
    version: versionImpl(exe),
    auth: withAuthHint(profile.agentKey, detectAgentAuth(profile)),
    capabilities: overrides,
  });
}

export function detectCodex(overrides = {}, deps = {}) {
  const profile = AGENT_PROFILES.codex;
  const findBinaryImpl = deps.findBinary || findBinary;
  // 测试可注入 findBinary；真实环境优先 PATH，其次 ChatGPT/Codex 桌面版内置 CLI。
  const exe = deps.findBinary
    ? findBinaryImpl(['codex'])
    : findCodexExecutable();
  if (!exe) return null;
  const versionImpl = deps.safeVersion || safeVersion;
  const auth = withAuthHint('codex', probeCodexAuth(exe) || detectAgentAuth(profile));
  const providerHint = auth.status === 'logged_in' ? codexProviderHint() : '';
  return buildAgentCard({
    agentKey: profile.agentKey,
    agentType: profile.agentType,
    displayName: profile.displayName,
    version: versionImpl(exe),
    auth: { ...auth, ...(providerHint ? { providerHint } : {}) },
    model: readCodexModel(),
    capabilities: overrides,
  });
}

export function detectCodeBuddy(overrides = {}, deps = {}) {
  const profile = AGENT_PROFILES.codebuddy;
  const spec = deps.launchSpec ? deps.launchSpec() : codebuddyLaunchSpec();
  if (!spec) return null;
  // WorkBuddy 内置的 codebuddy-lite-wb.mjs 是 headless 构建（process.env.HEADLESS=true），
  // 没有 TUI，不能执行 /login；只有独立 CLI 才能交互登录。
  const hint = spec.source === 'bundled'
    ? 'WorkBuddy 内置 CLI 是 headless 版，不能交互登录；请安装独立 CLI（npm install -g @tencent-ai/codebuddy-code）后运行 codebuddy 输入 /login，或设置 CODEBUDDY_API_KEY'
    : '';
  const auth = probeCodeBuddyLogin() || detectAgentAuth(profile);
  return buildAgentCard({
    agentKey: profile.agentKey,
    agentType: profile.agentType,
    displayName: profile.displayName,
    version: deps.version ? deps.version(spec) : versionOfLaunchSpec(spec),
    auth: withAuthHint('codebuddy', auth, hint),
    model: readCodeBuddyModel(),
    capabilities: overrides,
  });
}

export const detectCursor = (overrides = {}, deps = {}) =>
  detectBinaryAgent(AGENT_PROFILES.cursor, overrides, deps);

export const detectOpencode = (overrides = {}, deps = {}) =>
  detectBinaryAgent(AGENT_PROFILES.opencode, overrides, deps);

export const detectGemini = (overrides = {}, deps = {}) =>
  detectBinaryAgent(AGENT_PROFILES.gemini, overrides, deps);

export const detectQwen = (overrides = {}, deps = {}) =>
  detectBinaryAgent(AGENT_PROFILES.qwen, overrides, deps);

/**
 * `copilot` 这个名字可能被 VS Code 的 shim 占用（它只会提示“GitHub Copilot CLI was not found”）。
 * 必须用 --help 中的真实参数验证，避免把 IDE 的 shim 当成 Agent。
 */
function looksLikeCopilotCli(exe) {
  try {
    const help = runCommand(exe, ['--help'], {
      encoding: 'utf8',
      timeout: 10000,
    });
    return /--allow-all|--autopilot|--output-format|--no-ask-user/.test(help);
  } catch {
    return false;
  }
}

export function detectCopilot(overrides = {}, deps = {}) {
  const profile = AGENT_PROFILES.copilot;
  const candidates = deps.findBinaries
    ? deps.findBinaries(['copilot'])
    : (deps.findBinary
      ? [deps.findBinary(['copilot'])].filter(Boolean)
      : findBinaries(['copilot']));
  const validate = deps.validateCopilot || looksLikeCopilotCli;
  const versionImpl = deps.safeVersion || safeVersion;
  for (const exe of candidates) {
    if (!validate(exe)) continue;
    return buildAgentCard({
      agentKey: profile.agentKey,
      agentType: profile.agentType,
      displayName: profile.displayName,
      version: versionImpl(exe),
      auth: withAuthHint('copilot', detectAgentAuth(profile)),
      capabilities: overrides,
    });
  }
  return null;
}

export function detectAgents(capabilityOverrides = {}) {
  const overrides = capabilityOverrides && typeof capabilityOverrides === 'object'
    ? capabilityOverrides
    : {};
  return [
    detectClaude(overrides.claude),
    detectDeepSeek(overrides.deepseek),
    detectCodex(overrides.codex),
    detectCodeBuddy(overrides.codebuddy),
    detectCursor(overrides.cursor),
    detectOpencode(overrides.opencode),
    detectGemini(overrides.gemini),
    detectQwen(overrides.qwen),
    detectCopilot(overrides.copilot),
  ].filter(Boolean);
}
