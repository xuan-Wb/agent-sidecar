import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MAX_BUFFER = 32 * 1024 * 1024;
const MAX_DIFF_CHARS = 200000;
const locks = new Map();

const EXEC_OPTIONS = {
  encoding: 'utf8',
  stdio: ['ignore', 'pipe', 'pipe'],
  maxBuffer: MAX_BUFFER,
};

function execGit(cwd, extraConfig, args) {
  return execFileSync(
    'git',
    ['-C', cwd, '-c', 'core.quotepath=false', '-c', 'color.ui=false', ...extraConfig, ...args],
    EXEC_OPTIONS,
  );
}

function git(cwd, ...args) {
  return execGit(cwd, [], args);
}

/** 自动化提交：不受用户的 gpg / hooks 配置阻断。 */
function gitCommit(cwd, ...args) {
  return execGit(cwd, ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath='], args);
}

function requirePositiveInt(value, label) {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n <= 0) {
    throw new Error(`${label} 必须是正整数`);
  }
  return n;
}

function workspaceError(err, action) {
  if (err && err.code === 'WORKSPACE_ERROR') return err;
  const wrapped = new Error(`${action}失败：${err?.message || err}`);
  wrapped.code = 'WORKSPACE_ERROR';
  return wrapped;
}

function realKey(p) {
  let resolved = p;
  try { resolved = fs.realpathSync.native(p); } catch {}
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function lockKey(workspacePath) {
  return realKey(path.resolve(workspacePath));
}

/** 跨仓库隔离 worktree：同一 taskId/runId 在不同仓库不会复用同一目录。 */
function repoKey(root) {
  return crypto.createHash('sha256').update(realKey(root)).digest('hex').slice(0, 8);
}

export function isGitRepo(dir) {
  try {
    const out = git(dir, 'rev-parse', '--is-inside-work-tree').trim();
    return out === 'true';
  } catch {
    return false;
  }
}

/** 同一工作区串行执行（非 git）。 */
export function withWorkspaceLock(workspacePath, fn) {
  const key = lockKey(workspacePath);
  const previous = locks.get(key) || Promise.resolve();
  const current = previous.catch(() => {}).then(fn);
  const tail = current.finally(() => {
    if (locks.get(key) === tail) locks.delete(key);
  });
  tail.catch(() => {}); // 避免未等待的 tail 产生 unhandled rejection
  locks.set(key, tail);
  return current;
}

function sidecarHome() {
  return process.env.SIDECAR_HOME || path.join(os.homedir(), '.agent-sidecar');
}

export function taskBranchName(taskId) {
  return `agent/task-${requirePositiveInt(taskId, 'taskId')}`;
}

function taskWorktreePath(root, taskId) {
  return path.join(sidecarHome(), 'task-worktrees', repoKey(root), String(taskId));
}

function stepWorktreePath(root, runId) {
  return path.join(sidecarHome(), 'step-worktrees', repoKey(root), String(runId));
}

/** `git worktree prune` 后重试一次，支持用户手工删目录后的自愈。 */
function addWorktree(root, worktreePath, ref, { detach = false } = {}) {
  const attempt = () => {
    const args = ['worktree', 'add'];
    if (detach) args.push('--detach');
    args.push(worktreePath, ref);
    git(root, ...args);
  };
  try { git(root, 'worktree', 'prune'); } catch {}
  try {
    attempt();
  } catch (err) {
    try { git(root, 'worktree', 'prune'); } catch {}
    try {
      attempt();
    } catch {
      throw err;
    }
  }
}

/** 创建/复用任务分支，并把基分支记在 git config 里。 */
export function ensureTaskBranch(root, taskId) {
  const id = requirePositiveInt(taskId, 'taskId');
  const branch = taskBranchName(id);
  let exists = true;
  try {
    git(root, 'rev-parse', '--verify', `refs/heads/${branch}`);
  } catch {
    exists = false;
  }

  let base;
  if (!exists) {
    try {
      git(root, 'rev-parse', '--verify', 'HEAD');
    } catch {
      throw new Error('仓库还没有任何提交，无法创建任务分支（请先完成首次提交）');
    }
    base = git(root, 'rev-parse', '--abbrev-ref', 'HEAD').trim();
    if (!base || base === 'HEAD') throw new Error('当前处于 detached HEAD，无法创建任务分支');
    git(root, 'branch', branch, base);
    git(root, 'config', `branch.${branch}.agentBase`, base);
  } else {
    try {
      base = git(root, 'config', `branch.${branch}.agentBase`).trim();
    } catch {
      base = '';
    }
  }
  return { branch, base };
}

/** 只读读取任务分支；不存在时报错，绝不隐式创建。 */
export function readTaskBranch(root, taskId) {
  const id = requirePositiveInt(taskId, 'taskId');
  const branch = taskBranchName(id);
  try {
    git(root, 'rev-parse', '--verify', `refs/heads/${branch}`);
  } catch {
    throw new Error(`任务分支不存在：${branch}`);
  }
  let base = '';
  try {
    base = git(root, 'config', `branch.${branch}.agentBase`).trim();
  } catch {
    base = '';
  }
  return { branch, base };
}

/**
 * 每一步一个独立 worktree（从任务分支 HEAD 拉出）。
 * 完成后提交并合并到任务分支，不碰用户当前分支。
 */
export async function prepareWorkspace(workspacePath, runId, { taskId, mode = 'worktree' } = {}) {
  const run = requirePositiveInt(runId, 'runId');
  const resolved = path.resolve(workspacePath);
  // direct：直接在用户绑定目录里执行（默认）。worktree：每步独立副本 + 任务分支。
  if (mode !== 'worktree' || !isGitRepo(resolved)) {
    return {
      mode: 'serial',
      cwd: resolved,
      release: async () => {},
      finalize: async () => ({ merged: false }),
    };
  }
  if (taskId === undefined || taskId === null) {
    throw new Error('缺少 taskId，无法创建任务分支');
  }
  const id = requirePositiveInt(taskId, 'taskId');

  try {
    const root = git(resolved, 'rev-parse', '--show-toplevel').trim();
    const { branch, base } = ensureTaskBranch(root, id);

    const taskWt = taskWorktreePath(root, id);
    if (!fs.existsSync(taskWt)) {
      fs.mkdirSync(path.dirname(taskWt), { recursive: true });
      addWorktree(root, taskWt, branch);
    }

    const stepWt = stepWorktreePath(root, run);
    if (fs.existsSync(stepWt)) throw new Error(`step worktree 已存在：${stepWt}`);
    fs.mkdirSync(path.dirname(stepWt), { recursive: true });
    addWorktree(root, stepWt, branch, { detach: true });

    // 子目录工作区：保留相对仓库根的子路径。
    // Windows CI 的 TEMP 可能是 8.3 短路径（RUNNER~1），而 git 返回长路径；
    // 先统一 realpath，避免把同一个目录算成两个不同路径。
    const realPath = (value) => {
      try { return fs.realpathSync.native(value); } catch {
        try { return fs.realpathSync(value); } catch { return value; }
      }
    };
    const relative = path.relative(realPath(root), realPath(resolved));
    const cwd = relative && !relative.startsWith('..') && !path.isAbsolute(relative)
      ? path.join(stepWt, relative)
      : stepWt;

    const startSha = git(stepWt, 'rev-parse', 'HEAD').trim();

    return {
      mode: 'worktree',
      cwd,
      root,
      taskWorktree: taskWt,
      taskBranch: branch,
      baseBranch: base,
      startSha,
      release: async () => {
        try {
          const status = git(stepWt, 'status', '--porcelain');
          if (status.trim()) {
            console.warn(`[sidecar] 保留 step worktree（有未提交改动）：${stepWt}`);
            return;
          }
          const head = git(stepWt, 'rev-parse', 'HEAD').trim();
          if (head !== startSha) {
            const unmerged = Number(git(root, 'rev-list', '--count', `${branch}..${head}`).trim());
            if (unmerged > 0) {
              console.warn(`[sidecar] 保留 step worktree（有未合并提交）：${stepWt}`);
              return;
            }
          }
          git(root, 'worktree', 'remove', '--force', stepWt);
        } catch (err) {
          console.warn(`[sidecar] 清理 step worktree 失败：${stepWt}（${err.message}）`);
        }
      },
      finalize: async () => {
        try {
          const status = git(stepWt, 'status', '--porcelain');
          if (status.trim()) {
            git(stepWt, 'add', '-A');
            gitCommit(stepWt, 'commit', '-m', `agent-sidecar task ${id} step ${run}`);
          }
          // Agent 可能自行 commit：以 HEAD 是否前进为准，而不是 status 是否干净。
          const head = git(stepWt, 'rev-parse', 'HEAD').trim();
          if (head === startSha) return { merged: false };
          try {
            gitCommit(taskWt, 'merge', '--no-ff', '--no-edit', head);
          } catch {
            try { git(taskWt, 'merge', '--abort'); } catch {}
            return { merged: false, conflict: true, worktree: stepWt, taskWorktree: taskWt };
          }
          return { merged: true, worktree: stepWt, taskBranch: branch, sha: head };
        } catch (err) {
          throw workspaceError(err, '提交并合并工作区');
        }
      },
    };
  } catch (err) {
    throw workspaceError(err, '准备隔离工作区');
  }
}

/** 任务分支相对基分支的变更摘要 + 截断 diff。 */
export function taskDiff(workspacePath, taskId) {
  const id = requirePositiveInt(taskId, 'taskId');
  const resolved = path.resolve(workspacePath);
  if (!isGitRepo(resolved)) {
    return {
      notGit: true,
      branch: '',
      base: '',
      stat: '非 git 工作区：改动已直接写入，无需合并',
      diff: '',
    };
  }
  try {
    const root = git(resolved, 'rev-parse', '--show-toplevel').trim();
    const { branch, base } = readTaskBranch(root, id);
    if (!base) throw new Error('找不到任务分支的基分支');
    const range = `${base}...${branch}`;
    const stat = git(root, 'diff', '--stat', '--no-color', '--no-ext-diff', range);
    let diff;
    try {
      diff = git(root, 'diff', '--no-color', '--no-ext-diff', range);
    } catch (err) {
      throw new Error(`生成 diff 失败：${err?.message || err}`);
    }
    let truncated = false;
    if (diff.length > MAX_DIFF_CHARS) {
      diff = diff.slice(0, MAX_DIFF_CHARS) + '\n...（diff 已截断）';
      truncated = true;
    }
    return { branch, base, stat, diff, truncated };
  } catch (err) {
    if (String(err.message || '').startsWith('生成 diff 失败')) throw err;
    throw new Error(`读取任务分支 diff 失败：${err?.message || err}`);
  }
}

/** 用户确认后，把任务分支合并回基分支（必须是当前分支且工作区干净）。 */
export function mergeTaskBranch(workspacePath, taskId) {
  const id = requirePositiveInt(taskId, 'taskId');
  const resolved = path.resolve(workspacePath);
  if (!isGitRepo(resolved)) {
    const err = new Error('非 git 工作区：改动已直接写入，无需合并');
    err.code = 'NOT_GIT';
    throw err;
  }
  const root = git(resolved, 'rev-parse', '--show-toplevel').trim();
  const { branch, base } = readTaskBranch(root, id);
  if (!base) throw new Error('找不到任务分支的基分支');
  const current = git(root, 'rev-parse', '--abbrev-ref', 'HEAD').trim();
  if (current !== base) throw new Error(`当前分支是 ${current}，请切回 ${base} 后再合并`);
  if (git(root, 'status', '--porcelain').trim()) {
    throw new Error('主工作区有未提交改动，请先处理后再合并');
  }
  try {
    gitCommit(root, 'merge', '--no-ff', '--no-edit', branch);
  } catch {
    try { git(root, 'merge', '--abort'); } catch {}
    const err = new Error('合并冲突，已保留任务分支');
    err.code = 'MERGE_CONFLICT';
    throw err;
  }
  return { merged: true, branch, base };
}
