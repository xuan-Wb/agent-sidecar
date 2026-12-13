'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MAX_BYTES = 5 * 1024 * 1024;
const RETENTION_DAYS = 7;
// 兼容计划中的命名：实际语义是“保留 7 天”（同一天的轮转文件都保留）。
const MAX_FILES = RETENTION_DAYS;
const DAY_MS = 24 * 60 * 60 * 1000;
// 兼容本文件写出的 sidecar-YYYYMMDD.1.log 与计划示例中的 sidecar-YYYYMMDD.log.1
const LOG_NAME_RE = /^sidecar-(\d{8})(?:[.-]\d+)?\.log(?:\.\d+)?$/;

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function dateStamp(date = new Date()) {
  return date.toISOString().slice(0, 10).replace(/-/g, '');
}

function normalizePaths(paths) {
  const list = Array.isArray(paths) ? paths : (paths ? [paths] : []);
  return list
    .map((item) => {
      if (!item) return null;
      if (typeof item === 'string') return { value: item, label: '<path>' };
      return { value: item.value, label: item.label || '<path>' };
    })
    .filter((item) => item && typeof item.value === 'string' && item.value.length >= 3);
}

/** Sidecar 的 workspaces.json 只含绝对路径，读失败时静默跳过。 */
function loadWorkspacePaths(sidecarHome) {
  if (!sidecarHome) return [];
  try {
    const file = path.join(sidecarHome, 'workspaces.json');
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const workspaces = parsed?.workspaces;
    if (!workspaces || typeof workspaces !== 'object' || Array.isArray(workspaces)) return [];
    const out = [];
    for (const value of Object.values(workspaces)) {
      const workspacePath = typeof value === 'string'
        ? value
        : (value && typeof value.path === 'string' ? value.path : '');
      if (workspacePath.length >= 3) out.push({ value: workspacePath, label: '<workspace>' });
    }
    return out;
  } catch {
    return [];
  }
}

function replacePath(text, value, label) {
  const variants = new Set([value, value.replace(/\\/g, '/')]);
  if (process.platform === 'win32') {
    variants.add(value.replace(/\//g, '\\'));
    variants.add(value.replace(/\\/g, '\\\\'));
  }
  let out = text;
  for (const variant of [...variants].sort((a, b) => b.length - a.length)) {
    if (!variant || variant.length < 3) continue;
    out = out.replace(new RegExp(escapeRegExp(variant), 'gi'), label);
  }
  return out;
}

/**
 * 日志脱敏：设备 token、Authorization、URL/表单里的 token 参数，以及
 * Home / Sidecar 等本机绝对路径。普通文本保持原样。
 */
function redact(line, secret = '', paths = []) {
  let out = String(line ?? '');

  const secrets = [];
  if (secret) {
    secrets.push(String(secret));
    try {
      const encoded = encodeURIComponent(String(secret));
      if (encoded && encoded !== secret) secrets.push(encoded);
    } catch {
      // encodeURIComponent 对孤立代理项会抛错，忽略编码变体即可。
    }
  }
  for (const value of secrets) {
    out = out.split(value).join('<redacted>');
  }

  // Authorization: Bearer xxx / Basic xxx
  out = out.replace(
    /\b(authorization\b\s*[:=]\s*)(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]+/gi,
    '$1<redacted>',
  );

  // token=xxx、SIDECAR_DEVICE_TOKEN=xxx、JSON 里的 "token":"xxx"
  out = out.replace(
    /(["']?\b(?:SIDECAR_DEVICE_TOKEN|SIDECAR_DEVICE_TOKEN|SIDECAR_TOKEN|DEVICE_TOKEN|access_token|refresh_token|api[-_]key|x-api-key|secret|token)\b["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;&]+)/gi,
    '$1<redacted>',
  );

  // 裸 Bearer token（例如代理转发的日志）
  out = out.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer <redacted>');

  const configured = normalizePaths(paths).sort((a, b) => b.value.length - a.value.length);
  for (const item of configured) {
    out = replacePath(out, item.value, item.label);
  }

  // 兜底：用户目录（可能包含用户名）
  let home = '';
  try { home = os.homedir(); } catch { home = ''; }
  if (!home && process.env.USERPROFILE) home = process.env.USERPROFILE;
  if (home && home.length >= 3) out = replacePath(out, home, '<home>');

  return out;
}

function prune(logDir, keepDays = RETENTION_DAYS) {
  try {
    const keep = Math.max(1, Math.floor(Number(keepDays)) || RETENTION_DAYS);
    const cutoff = dateStamp(new Date(Date.now() - (keep - 1) * DAY_MS));
    const files = fs.readdirSync(logDir);
    for (const name of files) {
      const match = LOG_NAME_RE.exec(name);
      if (!match) continue;
      if (match[1] >= cutoff) continue;
      try { fs.unlinkSync(path.join(logDir, name)); } catch {}
    }
  } catch {}
}

function nextRotatedName(file) {
  for (let index = 1; index < 1000; index += 1) {
    const candidate = file.replace(/\.log$/, `.${index}.log`);
    if (!fs.existsSync(candidate)) return candidate;
  }
  return `${file}.1`;
}

function createLogger(logDir, {
  secret = '',
  paths = [],
  sidecarHome = '',
  stdout = process.stdout,
  stderr = process.stderr,
} = {}) {
  fs.mkdirSync(logDir, { recursive: true });
  let currentSecret = secret || '';
  const workspacePaths = loadWorkspacePaths(sidecarHome);
  let redactPaths = [...normalizePaths(paths), ...workspacePaths];

  function write(stream, line) {
    const text = redact(line, currentSecret, redactPaths);
    try {
      fs.mkdirSync(logDir, { recursive: true });
      const file = path.join(logDir, `sidecar-${dateStamp()}.log`);
      try {
        if (fs.statSync(file).size >= MAX_BYTES) {
          fs.renameSync(file, nextRotatedName(file));
        }
      } catch {
        // 文件不存在或正被占用时继续追加。
      }
      fs.appendFileSync(file, `[${new Date().toISOString()}] ${text}\n`);
    } catch {
      // 日志写入失败不能影响桌面端运行。
    }
    try {
      stream.write(`${text}\n`);
    } catch {}
  }

  return {
    info: (line) => write(stdout, line),
    error: (line) => write(stderr, line),
    // 配对成功后设备 token 会变化，主进程可更新脱敏密钥。
    setSecret: (next) => { currentSecret = next || ''; },
    setPaths: (next) => {
      redactPaths = [...normalizePaths(next), ...workspacePaths];
    },
    prune: () => prune(logDir),
    close: () => {},
  };
}

module.exports = {
  createLogger,
  redact,
  dateStamp,
  prune,
  loadWorkspacePaths,
  MAX_BYTES,
  MAX_FILES,
  RETENTION_DAYS,
};
