import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function sidecarHome() {
  return process.env.SIDECAR_HOME || path.join(os.homedir(), '.agent-sidecar');
}

export function configPath() {
  return path.join(sidecarHome(), 'config.json');
}

export function workspacesPath() {
  return path.join(sidecarHome(), 'workspaces.json');
}

/** 只保留工作区所需的 path/name，确保落盘内容永远不会带上 token/serverUrl。 */
function sanitizeWorkspaces(input) {
  const out = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return out;
  for (const [ref, value] of Object.entries(input)) {
    if (!value || typeof value !== 'object') continue;
    const workspacePath = typeof value.path === 'string' ? value.path : '';
    if (!workspacePath) continue;
    out[ref] = {
      path: workspacePath,
      name: typeof value.name === 'string' && value.name ? value.name : path.basename(workspacePath),
    };
  }
  return out;
}

function readWorkspacesFile(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return sanitizeWorkspaces(parsed?.workspaces);
  } catch {
    return null;
  }
}

/**
 * 工作区优先从独立的 workspaces.json 读取；不存在（或损坏）时回退读
 * config.json 的 workspaces 字段以兼容旧用户。绝不使用 config.json 的 token。
 */
export function loadWorkspaces() {
  const file = workspacesPath();
  if (fs.existsSync(file)) {
    const fromFile = readWorkspacesFile(file);
    if (fromFile) return fromFile;
  }

  const legacyFile = configPath();
  if (!fs.existsSync(legacyFile)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(legacyFile, 'utf8'));
    return sanitizeWorkspaces(parsed?.workspaces);
  } catch {
    return {};
  }
}

/** 原子写 workspaces.json；只写 { workspaces }，不写任何认证信息。 */
export function saveWorkspaces(workspaces) {
  const payload = { workspaces: sanitizeWorkspaces(workspaces) };
  const file = workspacesPath();
  const temp = `${file}.tmp-${process.pid}`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(temp, JSON.stringify(payload, null, 2), { mode: 0o600 });
    fs.renameSync(temp, file);
  } catch (err) {
    try { fs.unlinkSync(temp); } catch {}
    throw err;
  }
}

/**
 * 桌面端拉起 Sidecar 时通过环境变量传入配对信息。
 * 只有 serverUrl + token 两者齐全且 URL 合法才采用；不写盘。
 */
// 工作区执行方式：direct = 直接在绑定目录里干活（默认，和手动用 Agent 一样）；
// worktree = 每步独立 worktree + 任务分支 + 用户确认合并（P2 的隔离模式）。
function resolveWorkspaceMode(value) {
  return value === 'worktree' ? 'worktree' : 'direct';
}

function envConfig() {
  const serverUrl = String(process.env.SIDECAR_SERVER_URL || '').trim();
  const token = String(process.env.SIDECAR_DEVICE_TOKEN || '').trim();
  if (!serverUrl || !token) return null;
  let parsedUrl;
  try {
    parsedUrl = new URL(serverUrl);
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') return null;
  } catch {
    return null;
  }
  return {
    serverUrl: parsedUrl.origin,
    token,
    deviceId: process.env.SIDECAR_DEVICE_ID ? Number(process.env.SIDECAR_DEVICE_ID) : undefined,
    deviceName: process.env.SIDECAR_DEVICE_NAME || '',
    workspaceMode: resolveWorkspaceMode(process.env.SIDECAR_WORKSPACE_MODE),
    fromEnv: true,
  };
}

export function loadConfig() {
  const fromEnv = envConfig();
  if (fromEnv) {
    // 环境配置只挂工作区；不读取、不返回 config.json 里的 token。
    fromEnv.workspaces = loadWorkspaces();
    return fromEnv;
  }

  const file = configPath();
  if (!fs.existsSync(file)) return null;
  try {
    const config = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!config || typeof config !== 'object') return null;
    if (typeof config.serverUrl !== 'string' || !config.serverUrl.trim()) return null;
    if (typeof config.token !== 'string' || !config.token.trim()) return null;
    config.workspaces = loadWorkspaces();
    config.workspaceMode = resolveWorkspaceMode(config.workspaceMode || process.env.SIDECAR_WORKSPACE_MODE);
    return config;
  } catch {
    // Corrupted/unreadable config: behave as if not paired so callers
    // print a helpful "re-pair" message instead of crashing on SyntaxError.
    return null;
  }
}

export function saveConfig(config) {
  fs.mkdirSync(sidecarHome(), { recursive: true });
  fs.writeFileSync(configPath(), JSON.stringify(config, null, 2), { mode: 0o600 });
}

export function clearConfig() {
  const file = configPath();
  if (fs.existsSync(file)) fs.unlinkSync(file);
}
