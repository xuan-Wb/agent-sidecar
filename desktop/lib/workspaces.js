'use strict';

const fs = require('node:fs');
const path = require('node:path');

// 与 sidecar/src/workspace/refs.mjs 的 workspaceRef 保持一致：ws_ + 16 位 hex。
const WORKSPACE_REF_RE = /^ws_[a-f0-9]{16}$/i;

function workspacesFile(sidecarHome) {
  return path.join(sidecarHome, 'workspaces.json');
}

/**
 * 读取 <SIDECAR_HOME>/workspaces.json。
 * 只接受 { workspaces: { ws_xxx: { path, name } } }，损坏或不存在时返回空数组。
 */
function readWorkspaces(sidecarHome) {
  if (!sidecarHome) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(workspacesFile(sidecarHome), 'utf8'));
    const map = parsed?.workspaces;
    if (!map || typeof map !== 'object' || Array.isArray(map)) return [];
    const out = [];
    for (const [ref, value] of Object.entries(map)) {
      if (!WORKSPACE_REF_RE.test(ref)) continue;
      if (!value || typeof value !== 'object') continue;
      const workspacePath = typeof value.path === 'string' ? value.path : '';
      if (!workspacePath) continue;
      out.push({
        ref,
        path: workspacePath,
        name: typeof value.name === 'string' && value.name
          ? value.name
          : path.basename(workspacePath),
      });
    }
    out.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
    return out;
  } catch {
    return [];
  }
}

/**
 * 从本机登记表移除一个工作区（不删除磁盘目录）。
 * 原子写入：先写 .tmp 再 rename，避免中途失败留下半个 JSON。
 */
function removeWorkspaceEntry(sidecarHome, ref) {
  if (!sidecarHome) throw new Error('本地数据目录不可用');
  const key = String(ref ?? '').trim();
  if (!WORKSPACE_REF_RE.test(key)) throw new Error('绑定 ID 格式不正确');

  const file = workspacesFile(sidecarHome);
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    throw new Error('工作区列表不存在或已损坏');
  }
  const map = parsed?.workspaces;
  if (!map || typeof map !== 'object' || Array.isArray(map)) {
    throw new Error('工作区列表格式不正确');
  }
  const existing = map[key];
  if (!existing || typeof existing !== 'object') throw new Error('工作区不存在');

  delete map[key];
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
  return {
    ref: key,
    name: typeof existing.name === 'string' ? existing.name : '',
    path: typeof existing.path === 'string' ? existing.path : '',
  };
}

/** 校验用户输入：必须是存在目录的本机绝对路径。 */
function validateWorkspacePath(value) {
  const text = String(value ?? '').trim();
  if (!text) return { ok: false, error: '请输入工作区绝对路径' };
  if (!path.isAbsolute(text)) {
    return { ok: false, error: '请输入绝对路径（例如 D:\\projects\\my-repo）' };
  }
  let stat;
  try {
    stat = fs.statSync(text);
  } catch {
    return { ok: false, error: '目录不存在或无法访问' };
  }
  if (!stat.isDirectory()) return { ok: false, error: '该路径不是文件夹' };
  return { ok: true, path: path.resolve(text) };
}

/**
 * 解析 `sidecar workspace add` 的输出：
 *   工作区已添加：<name>
 *   绑定 ID：ws_xxxxxxxxxxxxxxxx
 */
function parseWorkspaceAddOutput(output) {
  const text = String(output ?? '');
  const refMatch = text.match(/绑定\s*ID\s*[：:]\s*(ws_[a-f0-9]{16})/i);
  if (!refMatch) return null;
  const nameMatch = text.match(/工作区已添加\s*[：:]\s*([^\r\n]+)/);
  return {
    ref: refMatch[1],
    name: nameMatch ? nameMatch[1].trim() : '',
  };
}

/**
 * 拼装 `workspace add` 子进程的 argv/env。
 * 设备 token 只能出现在 env（环境变量契约），绝不能出现在 argv（命令行）。
 */
function buildWorkspaceAddInvocation({
  entry,
  absolutePath,
  device,
  sidecarHome,
  baseEnv = process.env,
} = {}) {
  const env = {
    ...baseEnv,
    ELECTRON_RUN_AS_NODE: '1',
    SIDECAR_SERVER_URL: String(device?.serverUrl || ''),
    SIDECAR_DEVICE_TOKEN: String(device?.token || ''),
    SIDECAR_HOME: String(sidecarHome || ''),
  };
  if (device?.deviceId !== undefined && device?.deviceId !== null && String(device.deviceId) !== '') {
    env.SIDECAR_DEVICE_ID = String(device.deviceId);
  }
  if (device?.deviceName) env.SIDECAR_DEVICE_NAME = String(device.deviceName);

  return {
    args: [String(entry || ''), 'workspace', 'add', String(absolutePath || '')],
    env,
  };
}

module.exports = {
  readWorkspaces,
  removeWorkspaceEntry,
  validateWorkspacePath,
  parseWorkspaceAddOutput,
  buildWorkspaceAddInvocation,
  workspacesFile,
  WORKSPACE_REF_RE,
};
