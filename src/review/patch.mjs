import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EXCLUDED_NAMES, hashFile, isSafeRelativePath, resolveInside } from './snapshot.mjs';

const MAX_PATCH_FILES = 100;
const MAX_PATCH_BYTES = 5 * 1024 * 1024;
const MAX_DIFF_CHARS = 200000;

function normalizeRel(value) {
  return String(value || '').split(path.sep).join('/');
}

function walkFiles(root) {
  const out = Object.create(null);
  const walk = (relative) => {
    const absolute = relative ? path.join(root, relative) : root;
    let entries;
    try { entries = fs.readdirSync(absolute, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (EXCLUDED_NAMES.has(entry.name)) continue;
      const rel = relative ? path.join(relative, entry.name) : entry.name;
      const abs = path.join(root, rel);
      let stat;
      try { stat = fs.lstatSync(abs); } catch { continue; }
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) { walk(rel); continue; }
      if (!stat.isFile()) continue;
      out[normalizeRel(rel)] = { size: stat.size, sha256: hashFile(abs) };
    }
  };
  walk('');
  return out;
}

/** 快照相对 manifest 的变化：modified/added/deleted。 */
export function scanChanges(workDir, manifest) {
  const current = walkFiles(workDir);
  const changes = [];
  for (const [rel, meta] of Object.entries(current)) {
    const base = manifest[rel];
    if (!base) {
      changes.push({ path: rel, status: 'added', size: meta.size });
    } else if (base.sha256 !== meta.sha256) {
      changes.push({ path: rel, status: 'modified', size: meta.size });
    }
  }
  for (const rel of Object.keys(manifest)) {
    if (!current[rel]) changes.push({ path: rel, status: 'deleted', size: 0 });
  }
  return changes.sort((a, b) => a.path.localeCompare(b.path));
}

function copyInto(workDir, rel, target) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(path.join(workDir, rel), target);
}

/** 从目标父目录一路走到工作区根，任何一级是符号链接都拒绝。 */
function isParentChainSafe(root, target) {
  const rootResolved = path.resolve(root);
  let current = path.dirname(target);
  while (true) {
    let stat = null;
    try { stat = fs.lstatSync(current); } catch {}
    if (stat?.isSymbolicLink()) return false;
    const rel = path.relative(rootResolved, current);
    if (rel === '') return Boolean(stat?.isDirectory());
    if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return false;
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

/**
 * 只在源文件哈希与 manifest 一致时应用。返回 { applied, conflicts, originals }。
 * originals 是 Object.create(null) 的 rel -> Buffer，仅缓存实际覆盖/删除前的原文，
 * 供 apply 之后 buildDiff 生成真实补丁；超出补丁预算时不缓存。
 * conflicts 每项 { path, reason }。
 */
export function applyChanges(activeDir, workDir, manifest, changes) {
  const applied = [];
  const conflicts = [];
  const originals = Object.create(null);
  let totalBytes = 0;
  let originalBytes = 0;

  if (!Array.isArray(changes) || changes.length > MAX_PATCH_FILES) {
    return {
      applied,
      conflicts: [{ path: '*', reason: changes?.length > MAX_PATCH_FILES ? 'too_many_files' : 'invalid_changes' }],
      originals,
    };
  }

  const markSkippedAfterLimit = (fromIndex) => {
    for (let j = fromIndex + 1; j < changes.length; j += 1) {
      const rest = normalizeRel(changes[j]?.path);
      conflicts.push({ path: rest || '*', reason: 'skipped_after_limit' });
    }
  };

  const cacheOriginal = (rel, buffer) => {
    if (!buffer) return;
    if (totalBytes + originalBytes + buffer.length > MAX_PATCH_BYTES) return;
    originals[rel] = buffer;
    originalBytes += buffer.length;
  };

  for (let i = 0; i < changes.length; i += 1) {
    const change = changes[i];
    const rel = normalizeRel(change?.path);
    if (!isSafeRelativePath(rel)) {
      conflicts.push({ path: rel || '*', reason: 'unsafe_path' });
      continue;
    }
    const target = resolveInside(activeDir, rel);
    if (!target) {
      conflicts.push({ path: rel, reason: 'unsafe_path' });
      continue;
    }

    const base = manifest[rel];
    const source = path.join(workDir, rel);

    // 目标本身是符号链接，或父目录链上有符号链接 → 拒绝（防止写到工作区外）。
    let lstat = null;
    let lstatError = null;
    try { lstat = fs.lstatSync(target); } catch (err) { lstatError = err; }
    if (lstat?.isSymbolicLink() || !isParentChainSafe(activeDir, target)) {
      conflicts.push({ path: rel, reason: 'unsafe_symlink' });
      continue;
    }

    const exists = Boolean(lstat?.isFile());
    const currentHash = exists ? hashFile(target) : null;

    if (change.status === 'added') {
      if (exists) { conflicts.push({ path: rel, reason: 'already_exists' }); continue; }
      let size = 0;
      try { size = fs.statSync(source).size; } catch {
        conflicts.push({ path: rel, reason: 'missing_source' });
        continue;
      }
      totalBytes += size;
      if (totalBytes > MAX_PATCH_BYTES) {
        conflicts.push({ path: rel, reason: 'too_large' });
        markSkippedAfterLimit(i);
        break;
      }
      try {
        copyInto(workDir, rel, target);
      } catch {
        conflicts.push({ path: rel, reason: 'copy_failed' });
        continue;
      }
      applied.push(rel);
      continue;
    }

    if (change.status === 'modified') {
      if (!base) { conflicts.push({ path: rel, reason: 'not_in_manifest' }); continue; }
      if (!exists) { conflicts.push({ path: rel, reason: 'missing_target' }); continue; }
      if (currentHash !== base.sha256) { conflicts.push({ path: rel, reason: 'hash_changed' }); continue; }
      let size = 0;
      try { size = fs.statSync(source).size; } catch {
        conflicts.push({ path: rel, reason: 'missing_source' });
        continue;
      }
      totalBytes += size;
      if (totalBytes > MAX_PATCH_BYTES) {
        conflicts.push({ path: rel, reason: 'too_large' });
        markSkippedAfterLimit(i);
        break;
      }
      // 覆盖前读入内存；只有成功应用后才缓存，避免把未应用的改动展示成补丁。
      let original = null;
      try { original = fs.readFileSync(target); } catch {}
      try {
        copyInto(workDir, rel, target);
      } catch {
        conflicts.push({ path: rel, reason: 'copy_failed' });
        continue;
      }
      cacheOriginal(rel, original);
      applied.push(rel);
      continue;
    }

    if (change.status === 'deleted') {
      if (!base) { conflicts.push({ path: rel, reason: 'not_in_manifest' }); continue; }
      if (!exists) {
        if (lstatError && lstatError.code !== 'ENOENT') {
          conflicts.push({ path: rel, reason: 'stat_failed' });
          continue;
        }
        if (lstat) { conflicts.push({ path: rel, reason: 'not_a_file' }); continue; }
        applied.push(rel);
        continue;
      }
      if (currentHash !== base.sha256) { conflicts.push({ path: rel, reason: 'hash_changed' }); continue; }
      let original = null;
      try { original = fs.readFileSync(target); } catch {}
      try {
        fs.rmSync(target);
      } catch {
        conflicts.push({ path: rel, reason: 'delete_failed' });
        continue;
      }
      cacheOriginal(rel, original);
      applied.push(rel);
      continue;
    }

    conflicts.push({ path: rel, reason: 'unknown_status' });
  }

  return { applied, conflicts, originals };
}

function readText(file, max = 60000) {
  try {
    const buf = fs.readFileSync(file);
    return buf.slice(0, max).toString('utf8');
  } catch {
    return '';
  }
}

/** git 输出里可能用正斜杠或带引号，统一把绝对路径换掉。 */
function relabelPaths(out, left, right, label) {
  // Windows 上 git 会把含反斜杠的路径加引号并转义（"a/C:\\Users\\..."），
  // 因此除原样/正斜杠外，还要匹配「双反斜杠转义」形式，否则 diff 里会残留临时目录绝对路径。
  const escaped = (value) => value.replace(/\\/g, '\\\\');
  const variants = (value) => [
    value,
    value.replace(/\\/g, '/'),
    value.replace(/\//g, '\\'),
    escaped(value),
    escaped(value).replace(/\//g, '\\\\'),
    JSON.stringify(value),
    JSON.stringify(value.replace(/\\/g, '/')),
  ];
  let text = out;
  // git 输出自身带 a/ b/ 前缀，这里只替换绝对路径本体。
  for (const variant of variants(left)) text = text.split(variant).join(label);
  for (const variant of variants(right)) text = text.split(variant).join(label);
  return text;
}

function gitNoIndexDiff(left, right, label) {
  try {
    const out = execFileSync(
      'git',
      ['diff', '--no-index', '--no-color', '--no-ext-diff', '--', left, right],
      { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] }
    );
    return relabelPaths(out, left, right, label);
  } catch (err) {
    // git diff 在有差异时退出码为 1，仍然带输出
    const out = typeof err?.stdout === 'string' ? err.stdout : '';
    return relabelPaths(out, left, right, label);
  }
}

/**
 * 原文只在内存里，git diff 需要一个旧文件：写入本次调用独享的临时目录，
 * 用完立即删除。临时目录由系统 mkdtemp 创建，不接受外部路径。
 */
function gitNoIndexDiffBuffer(original, right, label) {
  let tempDir = null;
  try {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-sidecar-diff-'));
    const left = path.join(tempDir, 'original');
    fs.writeFileSync(left, original);
    return gitNoIndexDiff(left, right, label);
  } catch {
    return '';
  } finally {
    if (tempDir) {
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
    }
  }
}

function unavailableDiff(rel, status) {
  const right = status === 'deleted' ? '/dev/null' : `b/${rel}`;
  const content = status === 'deleted' ? '（diff 不可用：未缓存原文）' : '（diff 不可用）';
  return `--- a/${rel}\n+++ ${right}\n${content}\n`;
}

/**
 * 生成可读 diff（best-effort）；超出上限截断。
 * originals 来自 applyChanges 的返回值；没有原文的 modified/deleted 会明确标注不可用，
 * 绝不拿 apply 后的活动文件与快照自身比较。
 */
export function buildDiff(workDir, changes, originals) {
  const parts = [];
  const originalMap = originals && typeof originals === 'object' ? originals : null;
  const hasOriginal = (rel) => Boolean(
    originalMap && Object.prototype.hasOwnProperty.call(originalMap, rel) && Buffer.isBuffer(originalMap[rel])
  );

  for (const change of changes) {
    const rel = normalizeRel(change?.path);
    if (!isSafeRelativePath(rel)) {
      parts.push(`--- ${rel}\n（路径不安全，已跳过）\n`);
      continue;
    }
    const snapshot = resolveInside(workDir, rel);

    if (change.status === 'added') {
      if (!snapshot) continue;
      parts.push(`--- /dev/null\n+++ b/${rel}\n${readText(snapshot).slice(0, 2000)}\n`);
    } else if (change.status === 'deleted') {
      if (hasOriginal(rel)) {
        parts.push(`--- a/${rel}\n+++ /dev/null\n${originalMap[rel].toString('utf8').slice(0, 2000)}\n`);
      } else {
        parts.push(unavailableDiff(rel, change.status));
      }
    } else if (change.status === 'modified') {
      if (!snapshot || !hasOriginal(rel) || !fs.existsSync(snapshot)) {
        parts.push(unavailableDiff(rel, change.status));
      } else {
        const diff = gitNoIndexDiffBuffer(originalMap[rel], snapshot, rel);
        parts.push(diff || unavailableDiff(rel, change.status));
      }
    } else if (snapshot) {
      parts.push(unavailableDiff(rel, change.status));
    }
    if (parts.join('').length > MAX_DIFF_CHARS) break;
  }
  let diff = parts.join('\n');
  if (diff.length > MAX_DIFF_CHARS) diff = `${diff.slice(0, MAX_DIFF_CHARS)}\n...（diff 已截断）`;
  return diff;
}

export { MAX_PATCH_FILES, MAX_PATCH_BYTES, MAX_DIFF_CHARS };
