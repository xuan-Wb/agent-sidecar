import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sidecarHome } from './config.mjs';

const SIDECAR_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOME_DIR = os.homedir();

// 进程内缓存最近一次写出的状态，避免每次补丁都重新读盘。
let cache = null;

export function statusPath() {
  return path.join(sidecarHome(), 'status.json');
}

export function readStatus() {
  try {
    const parsed = JSON.parse(fs.readFileSync(statusPath(), 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function redactPath(text, target, replacement) {
  if (!target) return text;
  // Windows 路径大小写不敏感。
  return text.replace(new RegExp(escapeRegExp(target), 'gi'), replacement);
}

/** lastError 脱敏：token 与 Home/Sidecar/工作区等本地绝对路径。 */
function redact(text) {
  let out = String(text ?? '');
  out = out.replace(/SIDECAR_DEVICE_TOKEN\s*[=:]\s*\S+/gi, '<redacted>');
  out = out.replace(/(device[_-]?token|token|api[_-]?key)\s*[=:]\s*[^\s,;]+/gi, '$1=<redacted>');
  out = out.replace(/([?&](?:token|device_token|access_token)=)[^\s&]+/gi, '$1<redacted>');
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer <redacted>');
  out = redactPath(out, SIDECAR_DIR, '<sidecar>');
  out = redactPath(out, sidecarHome(), '<sidecar-home>');
  out = redactPath(out, HOME_DIR, '<home>');
  // 兜底：用户目录下的 Windows 绝对路径。
  out = out.replace(/[A-Za-z]:\\Users\\[^\\\s]+/g, '<home>');
  return out.slice(0, 1000);
}

export function writeStatus(patch = {}) {
  const next = {
    version: 1,
    ...(cache || readStatus() || {}),
    ...patch,
    updatedAt: new Date().toISOString(),
  };
  // 契约：status.json 绝不写 token（即使调用方误传）。
  delete next.token;
  delete next.deviceToken;
  delete next.device_token;
  delete next.apiKey;
  next.lastError = next.lastError ? redact(next.lastError) : '';
  cache = next;

  const file = statusPath();
  const temp = `${file}.tmp-${process.pid}`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // 原子写：先写临时文件，再 rename 覆盖。
    fs.writeFileSync(temp, JSON.stringify(next, null, 2), { mode: 0o600 });
    fs.renameSync(temp, file);
  } catch (err) {
    try { fs.unlinkSync(temp); } catch {}
    console.error(`[sidecar] 写 status.json 失败：${err.message}`);
  }
  return next;
}

export function updateStatus(patch) {
  return writeStatus(patch);
}
