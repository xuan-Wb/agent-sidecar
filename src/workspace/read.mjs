// 只读工作区文件：云端管家按需读取项目绑定目录里的文本文件。
// 安全边界：只能读工作区内的普通文件；拒绝路径穿越、软链逃逸、二进制、敏感文件与超大文件。
import fs from 'node:fs';
import path from 'node:path';
import { resolveInside } from '../review/snapshot.mjs';

const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_CHARS = 6000;
const MAX_MAX_CHARS = 20000;
const MAX_PATH_CHARS = 512;
const BINARY_SNIFF_BYTES = 8192;

// 二进制/压缩/媒体/Office/模型权重：不做文本读取。
const BINARY_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.tif', '.tiff',
  '.zip', '.7z', '.rar', '.gz', '.tgz', '.tar', '.bz2', '.xz', '.zst',
  '.exe', '.dll', '.so', '.dylib', '.bin', '.dat', '.class', '.jar', '.wasm', '.pyc',
  '.db', '.sqlite', '.sqlite3', '.mdb',
  '.mp3', '.wav', '.flac', '.aac', '.ogg', '.mp4', '.avi', '.mkv', '.mov', '.webm',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.pdf', '.docx', '.xlsx', '.pptx', '.odt', '.ods', '.odp',
  '.onnx', '.pt', '.pth', '.ckpt', '.safetensors', '.parquet', '.feather', '.pkl', '.pickle',
]);

// 目录/文件名黑名单：仓库内部数据、Sidecar 自身数据、密钥。
const BLOCKED_DIRS = new Set([
  '.git', '.agent-sidecar', '.agent-sidecar',
  '.ssh', '.aws', '.gnupg',
]);
const BLOCKED_FILE_NAMES = new Set(['.env', '.npmrc', '.netrc']);
const BLOCKED_FILE_PREFIXES = ['.env.'];
const SECRET_FILE_RE = /^(id_(rsa|ed25519|ecdsa|dsa))($|\.)/i;
const SECRET_EXT_RE = /\.(pem|key|p12|pfx)$/i;

function fail(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function normalizeInput(input) {
  const raw = String(input ?? '').trim();
  if (!raw) throw fail('invalid_path', '路径不能为空');
  if (raw.length > MAX_PATH_CHARS) throw fail('invalid_path', '路径过长');
  if (raw.includes('\0')) throw fail('invalid_path', '路径包含非法字符');
  const normalized = raw.replace(/\\/g, '/');
  if (normalized.split('/').some((part) => part === '..')) {
    throw fail('invalid_path', '路径不能包含 ..');
  }
  return { raw, normalized };
}

function isAbsoluteInput(raw) {
  return path.isAbsolute(raw) || /^[A-Za-z]:[\\/]/.test(raw);
}

/** 解析真实路径并确认仍在工作区内（同时挡住软链/junction 逃逸）。 */
function resolveRealTarget(root, input) {
  const { raw, normalized } = normalizeInput(input);
  let candidate;
  if (isAbsoluteInput(raw)) {
    candidate = path.resolve(raw);
  } else {
    candidate = resolveInside(root, normalized);
    if (!candidate) throw fail('invalid_path', '路径不合法');
  }

  let realRoot;
  try {
    realRoot = fs.realpathSync(root);
  } catch {
    throw fail('read_failed', '工作区不可访问');
  }
  let realTarget;
  try {
    realTarget = fs.realpathSync(candidate);
  } catch (err) {
    if (err?.code === 'ENOENT') throw fail('not_found', '文件不存在');
    throw fail('read_failed', '无法读取文件');
  }
  const relative = path.relative(realRoot, realTarget);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw fail('blocked_path', '只能读取工作区内的文件');
  }
  return {
    target: realTarget,
    relative: relative.split(path.sep).join('/'),
  };
}

function isBlockedRelative(relative) {
  const parts = String(relative).split('/');
  const lower = parts.map((part) => part.toLowerCase());
  if (lower.some((part) => BLOCKED_DIRS.has(part))) return true;
  const base = lower[lower.length - 1] || '';
  if (BLOCKED_FILE_NAMES.has(base)) return true;
  if (BLOCKED_FILE_PREFIXES.some((prefix) => base.startsWith(prefix))) return true;
  if (SECRET_FILE_RE.test(base)) return true;
  if (SECRET_EXT_RE.test(base)) return true;
  return false;
}

function looksBinary(buffer) {
  const head = buffer.subarray(0, Math.min(buffer.length, BINARY_SNIFF_BYTES));
  return head.includes(0);
}

function intOption(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.floor(number) : fallback;
}

/**
 * 读取工作区内的文本文件片段。
 * @returns {{path:string,text:string,offset:number,total:number,nextOffset:number|null,truncated:boolean}}
 */
export function readWorkspaceFile(root, input, {
  offset = 0,
  maxChars = DEFAULT_MAX_CHARS,
  maxBytes = DEFAULT_MAX_BYTES,
} = {}) {
  if (!root) throw fail('read_failed', '工作区不可访问');
  const { target, relative } = resolveRealTarget(root, input);

  if (isBlockedRelative(relative)) {
    throw fail('blocked_path', '该路径不允许读取');
  }
  const ext = path.extname(relative).toLowerCase();
  if (BINARY_EXTS.has(ext)) throw fail('binary_file', '该文件类型不支持读取');

  let stat;
  try {
    stat = fs.statSync(target);
  } catch {
    throw fail('not_found', '文件不存在');
  }
  if (!stat.isFile()) throw fail('not_a_file', '路径不是普通文件');
  const byteLimit = intOption(maxBytes, DEFAULT_MAX_BYTES) || DEFAULT_MAX_BYTES;
  if (stat.size > byteLimit) {
    throw fail('file_too_large', `文件过大（${stat.size} 字节）`);
  }

  let buffer;
  try {
    buffer = fs.readFileSync(target);
  } catch {
    throw fail('read_failed', '无法读取文件');
  }
  if (looksBinary(buffer)) throw fail('binary_file', '该文件不是文本文件');

  let text = buffer.toString('utf8');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);

  const total = text.length;
  const start = Math.min(intOption(offset, 0), total);
  const limit = Math.max(1, Math.min(intOption(maxChars, DEFAULT_MAX_CHARS) || DEFAULT_MAX_CHARS, MAX_MAX_CHARS));
  const body = text.slice(start, start + limit);
  const nextOffset = start + body.length < total ? start + body.length : null;

  return {
    path: relative,
    text: body,
    offset: start,
    total,
    nextOffset,
    truncated: nextOffset != null,
  };
}

export {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_CHARS,
  MAX_MAX_CHARS,
  BINARY_EXTS,
  isBlockedRelative,
};
