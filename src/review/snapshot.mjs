import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const EXCLUDED_NAMES = new Set([
  '.git', 'node_modules', '.venv', 'venv', 'dist', 'build', '.next',
  'target', 'coverage', '.cache', 'cache', '.turbo', '.idea', '.vscode',
  'logs', 'log', 'tmp', 'temp',
  '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.tox',
  '.ipynb_checkpoints', 'htmlcov', '.gradle', '.terraform', '.serverless',
  'datasets', 'checkpoints', 'outputs', 'backtest_results',
  // Sidecar 自身的配置/记忆/快照目录：不能进入审查快照。
  '.agent-sidecar', 'AgentSidecar', 'review-snapshots',
]);
// 大文件/数据/媒体/密钥类文件不进入审查快照（它们不是审查目标，且会撑爆体积）。
const EXCLUDED_EXTS = new Set([
  '.csv', '.tsv', '.parquet', '.feather', '.arrow', '.pkl', '.pickle',
  '.db', '.sqlite', '.sqlite3', '.npy', '.npz', '.h5', '.hdf5',
  '.pt', '.pth', '.ckpt', '.onnx', '.bin', '.safetensors',
  '.zip', '.tar', '.gz', '.tgz', '.bz2', '.xz', '.7z', '.rar',
  '.log', '.out', '.mp4', '.mov', '.mp3', '.wav',
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico',
  '.pdf', '.docx', '.xlsx', '.pptx',
  '.woff', '.woff2', '.ttf', '.otf',
]);
const EXCLUDED_FILE_NAMES = new Set([
  '.env', '.sidecarignore',
]);
const EXCLUDED_FILE_RE = /^(\.env(\..*)?|id_rsa|id_ed25519|.*\.(pem|key|p12|pfx))$/i;

// 源码/文档/配置类扩展名：上下文降级时优先保留。
const CONTEXT_EXTS = new Set([
  '.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.py', '.go', '.java',
  '.rb', '.rs', '.c', '.h', '.cpp', '.hpp', '.cs', '.php', '.sh', '.ps1',
  '.md', '.mdx', '.txt', '.json', '.yml', '.yaml', '.toml', '.ini',
  '.cfg', '.conf', '.sql', '.html', '.css', '.scss', '.less', '.xml',
]);

const MAX_FILES = 20000;
const MAX_TOTAL_BYTES = 100 * 1024 * 1024;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_SCAN_FILES = 50000;
const MAX_CONTEXT_FILES = 3000;
const MAX_CONTEXT_BYTES = 20 * 1024 * 1024;
const MAX_SNAPSHOT_AGE_MS = 24 * 60 * 60 * 1000;

function sidecarHome() {
  return process.env.SIDECAR_HOME || path.join(os.homedir(), '.agent-sidecar');
}

function snapshotError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

export function hashFile(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function newSnapshotId() {
  const random = crypto.randomBytes(6).toString('hex');
  return `${Date.now()}-${random}`;
}

/** 清理崩溃/异常遗留的过期快照目录。 */
export function cleanupStaleSnapshots(maxAgeMs = MAX_SNAPSHOT_AGE_MS) {
  const base = path.join(sidecarHome(), 'review-snapshots');
  let entries;
  try { entries = fs.readdirSync(base, { withFileTypes: true }); } catch { return 0; }
  const now = Date.now();
  let removed = 0;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const target = path.join(base, entry.name);
    try {
      const stat = fs.statSync(target);
      if (now - stat.mtimeMs > maxAgeMs) {
        fs.rmSync(target, { recursive: true, force: true });
        removed += 1;
      }
    } catch { /* ignore */ }
  }
  return removed;
}

function globToRegex(pattern) {
  let out = '';
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        out += '.*';
        i += 1;
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if ('\\^$+?.()|{}[]'.includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  return new RegExp(`(^|/)${out}($|/)`, 'i');
}

function readIgnorePatterns(source) {
  const patterns = [];
  for (const name of ['.sidecarignore', '.gitignore']) {
    let text = '';
    try { text = fs.readFileSync(path.join(source, name), 'utf8'); } catch { continue; }
    for (const line of text.split(/\r?\n/)) {
      const raw = line.trim();
      if (!raw || raw.startsWith('#') || raw.startsWith('!')) continue;
      const pattern = raw.endsWith('/') ? raw.slice(0, -1) : raw;
      if (!pattern) continue;
      patterns.push(globToRegex(pattern.replace(/^\/+/, '')));
    }
  }
  return patterns;
}

function isIgnored(relative, patterns) {
  if (!patterns.length) return false;
  const normalized = relative.split(path.sep).join('/');
  return patterns.some((regex) => regex.test(normalized));
}

function isExcludedFile(name, relative) {
  if (EXCLUDED_FILE_NAMES.has(name)) return true;
  if (EXCLUDED_FILE_RE.test(name)) return true;
  const ext = path.extname(name).toLowerCase();
  if (EXCLUDED_EXTS.has(ext)) return true;
  return false;
}

function scanEligibleFiles(source, { homeDir, workDir, patterns }) {
  const files = [];
  let totalBytes = 0;
  let truncated = false;
  const inside = (parent, target) => (
    target === parent || target.startsWith(`${parent}${path.sep}`)
  );

  const walk = (relative) => {
    if (truncated) return;
    const absolute = relative ? path.join(source, relative) : source;
    const skipHome = homeDir !== source && inside(homeDir, absolute);
    if (skipHome || inside(workDir, absolute)) return;
    let entries;
    try { entries = fs.readdirSync(absolute, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (EXCLUDED_NAMES.has(entry.name)) continue;
      const rel = relative ? path.join(relative, entry.name) : entry.name;
      if (isIgnored(rel, patterns)) continue;
      const src = path.join(source, rel);
      let stat;
      try { stat = fs.lstatSync(src); } catch { continue; }
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        walk(rel);
        if (truncated) return;
        continue;
      }
      if (!stat.isFile()) continue;
      if (isExcludedFile(entry.name, rel)) continue;
      if (stat.size > MAX_FILE_BYTES) continue;
      files.push({ rel, src, size: stat.size, mtimeMs: stat.mtimeMs });
      totalBytes += stat.size;
      if (files.length >= MAX_SCAN_FILES) {
        truncated = true;
        return;
      }
    }
  };
  walk('');
  return { files, totalBytes, truncated };
}

function gitChangedFiles(source) {
  const set = new Set();
  try {
    const top = execFileSync('git', ['-C', source, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (path.resolve(top) !== path.resolve(source)) return set;
    const output = execFileSync('git', [
      '-C', source, 'status', '--porcelain', '-z', '--untracked-files=all',
    ], {
      encoding: 'utf8', timeout: 10000, maxBuffer: 10 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    for (const chunk of String(output).split('\0')) {
      if (!chunk) continue;
      const rel = chunk.slice(3).replace(/\\/g, '/');
      if (rel) set.add(rel);
    }
  } catch { /* 不是 git 仓库或 git 不可用 */ }
  return set;
}

function copyFiles(source, workDir, files) {
  const manifest = Object.create(null);
  let fileCount = 0;
  let totalBytes = 0;
  for (const file of files) {
    fileCount += 1;
    totalBytes += file.size;
    if (fileCount > MAX_FILES || totalBytes > MAX_TOTAL_BYTES) {
      throw snapshotError(
        'SNAPSHOT_TOO_LARGE',
        `工作区过大（>${MAX_FILES} 文件或 >${MAX_TOTAL_BYTES} 字节）`
      );
    }
    const dest = path.join(workDir, file.rel);
    try {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(file.src, dest);
    } catch {
      throw snapshotError('SNAPSHOT_ERROR', `复制文件失败：${file.rel}`);
    }
    const normalized = file.rel.split(path.sep).join('/');
    let copiedSize;
    try { copiedSize = fs.statSync(dest).size; } catch {
      throw snapshotError('SNAPSHOT_ERROR', `读取快照文件失败：${file.rel}`);
    }
    manifest[normalized] = { sha256: hashFile(dest), size: copiedSize };
  }
  return manifest;
}

function pickContextFiles(files) {
  const picked = [];
  let bytes = 0;
  const sorted = [...files].sort((a, b) => {
    const ad = a.rel.split(path.sep).length;
    const bd = b.rel.split(path.sep).length;
    if (ad !== bd) return ad - bd;
    return a.size - b.size;
  });
  for (const file of sorted) {
    const ext = path.extname(file.rel).toLowerCase();
    if (!CONTEXT_EXTS.has(ext)) continue;
    if (picked.length >= MAX_CONTEXT_FILES || bytes + file.size > MAX_CONTEXT_BYTES) break;
    picked.push(file);
    bytes += file.size;
  }
  return picked;
}

/**
 * 复制工作树到临时快照。按默认规则排除数据/日志/缓存/密钥；
 * 工作区过大时优先只复制本次改动文件，再降级为部分上下文，最后降级为只审执行者输出。
 * @param {string} sourceDir
 * @param {{ startedAt?: number }} [options]
 * @returns {{workDir:string, manifest:object, cleanup:Function,
 *            mode:'full'|'changed'|'context'|'light', note:string}}
 */
export function createSnapshot(sourceDir, options = {}) {
  if (typeof sourceDir !== 'string' || !sourceDir.trim()) {
    throw snapshotError('SNAPSHOT_ERROR', '工作区路径无效');
  }
  const source = path.resolve(sourceDir);
  if (!fs.existsSync(source) || !fs.statSync(source).isDirectory()) {
    throw snapshotError('SNAPSHOT_ERROR', `工作区不存在：${source}`);
  }

  try { cleanupStaleSnapshots(); } catch { /* ignore */ }

  const workDir = path.join(sidecarHome(), 'review-snapshots', newSnapshotId());
  fs.mkdirSync(workDir, { recursive: true });
  const cleanup = () => {
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { /* ignore */ }
  };

  const homeDir = path.resolve(sidecarHome());
  const patterns = readIgnorePatterns(source);
  const startedAt = Number(options.startedAt) || 0;
  const resetWorkDir = () => {
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { /* ignore */ }
    fs.mkdirSync(workDir, { recursive: true });
  };
  const scanned = scanEligibleFiles(source, { homeDir, workDir, patterns });
  const overLimit = scanned.truncated
    || scanned.files.length > MAX_FILES
    || scanned.totalBytes > MAX_TOTAL_BYTES;

  if (!overLimit) {
    try {
      const manifest = copyFiles(source, workDir, scanned.files);
      return { workDir, manifest, cleanup, mode: 'full', note: '' };
    } catch (err) {
      if (err?.code !== 'SNAPSHOT_TOO_LARGE') {
        cleanup();
        throw err;
      }
      resetWorkDir();
    }
  }

  // 超限：优先只复制本次执行可能改动的文件。
  const changed = gitChangedFiles(source);
  let changedFiles = scanned.files.filter((file) => {
    const normalized = file.rel.split(path.sep).join('/');
    if (changed.has(normalized) || changed.has(file.rel)) return true;
    return startedAt > 0 && file.mtimeMs >= startedAt - 1000;
  });
  if (!changedFiles.length && changed.size) {
    // git status 命中但不在扫描列表（可能被扩展名/大小过滤）：按路径再 stat 一次。
    for (const rel of changed) {
      const normalized = rel.split(path.sep).join('/');
      if (normalized.split('/').some((part) => EXCLUDED_NAMES.has(part))) continue;
      if (isIgnored(normalized, patterns)) continue;
      const src = path.join(source, rel);
      try {
        const stat = fs.statSync(src);
        if (!stat.isFile() || stat.size > MAX_FILE_BYTES) continue;
        if (isExcludedFile(path.basename(src), rel)) continue;
        changedFiles.push({ rel, src, size: stat.size, mtimeMs: stat.mtimeMs });
      } catch { /* ignore */ }
    }
  }
  if (changedFiles.length) {
    try {
      const manifest = copyFiles(source, workDir, changedFiles);
      return {
        workDir,
        manifest,
        cleanup,
        mode: 'changed',
        note: `工作区较大，快照仅包含本次可能改动的 ${Object.keys(manifest).length} 个文件。`,
      };
    } catch (err) {
      if (err?.code !== 'SNAPSHOT_TOO_LARGE') {
        cleanup();
        throw err;
      }
      resetWorkDir();
    }
  }

  // 没有改动文件或仍超限：复制一部分源码/配置作为上下文。
  const contextFiles = pickContextFiles(scanned.files);
  if (contextFiles.length) {
    try {
      const manifest = copyFiles(source, workDir, contextFiles);
      return {
        workDir,
        manifest,
        cleanup,
        mode: 'context',
        note: `工作区较大，快照仅包含 ${Object.keys(manifest).length} 个源码/配置文件；可在 .sidecarignore 中排除数据目录。`,
      };
    } catch (err) {
      if (err?.code !== 'SNAPSHOT_TOO_LARGE') {
        cleanup();
        throw err;
      }
      resetWorkDir();
    }
  }

  // 最后降级：不复制工作区，只审查执行者输出。
  return {
    workDir,
    manifest: Object.create(null),
    cleanup,
    mode: 'light',
    note: '工作区过大，未复制文件；本次审查仅基于执行者输出，不会修改工作区。',
  };
}

export function isSafeRelativePath(value) {
  const rel = String(value || '').replace(/\\/g, '/');
  if (!rel || rel.length > 512) return false;
  if (rel.includes('\0')) return false;
  if (rel.startsWith('/') || /^[A-Za-z]:/.test(rel)) return false;
  if (rel.split('/').some((part) => part === '..' || part === '')) return false;
  return true;
}

export function resolveInside(root, relative) {
  if (!isSafeRelativePath(relative)) return null;
  const base = path.resolve(root);
  const target = path.resolve(base, relative);
  const diff = path.relative(base, target);
  if (diff === '..' || diff.startsWith(`..${path.sep}`) || path.isAbsolute(diff)) return null;
  return target;
}

export {
  MAX_FILES,
  MAX_TOTAL_BYTES,
  MAX_FILE_BYTES,
  EXCLUDED_NAMES,
  EXCLUDED_EXTS,
  CONTEXT_EXTS,
};
