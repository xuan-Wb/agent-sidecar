import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const WORKSPACE_REF_RE = /^ws_[a-f0-9]{16}$/i;

/** 由绝对路径派生稳定、不可逆的引用 ID。绝对路径只存本机。 */
export function workspaceRef(absPath) {
  return 'ws_' + crypto.createHash('sha256').update(path.resolve(absPath)).digest('hex').slice(0, 16);
}

/** 把目录登记进 Sidecar 配置，返回 { ref, name }。 */
export function addWorkspace(config, absPath) {
  const raw = String(absPath ?? '').trim();
  if (!raw) throw new Error('目录不能为空');
  const resolved = path.resolve(raw);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new Error(`目录不存在：${resolved}`);
  }
  const ref = workspaceRef(resolved);
  const name = path.basename(resolved) || resolved;
  config.workspaces = { ...(config.workspaces || {}), [ref]: { path: resolved, name } };
  return { ref, name };
}

export function getWorkspace(config, ref) {
  return config?.workspaces?.[ref] || null;
}

/**
 * 移除工作区登记（只删本机登记表，不碰磁盘目录）。
 * 已绑定的网页项目不会自动解绑，后续任务会提示工作区不存在，需要重新添加/绑定。
 */
export function removeWorkspace(config, ref) {
  const key = String(ref ?? '').trim();
  if (!WORKSPACE_REF_RE.test(key)) throw new Error('绑定 ID 格式不正确');
  const existing = config?.workspaces?.[key];
  if (!existing) throw new Error('工作区不存在');
  delete config.workspaces[key];
  return { ref: key, name: existing.name || '' };
}

export function listWorkspaces(config) {
  return Object.entries(config?.workspaces || {}).map(([ref, value]) => ({ ref, name: value.name }));
}
