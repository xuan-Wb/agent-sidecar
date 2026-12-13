import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  prepareWorkspace, isGitRepo, withWorkspaceLock,
  taskDiff, mergeTaskBranch, taskBranchName,
} from './worktree.mjs';

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
}

function initRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  // CI 的 git 可能把 init.defaultBranch 设为 main；显式固定 master，避免环境差异。
  git(dir, 'init', '-b', 'master');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test');
}

function taskWorktreeFor(taskId) {
  const base = path.join(process.env.SIDECAR_HOME, 'task-worktrees');
  const [key] = fs.readdirSync(base);
  return path.join(base, key, String(taskId));
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-sidecar-wt-'));

async function main() {
  // 安全修正：worktree 一律落到临时目录，绝不写进真实用户 home。
  const previousHome = process.env.SIDECAR_HOME;
  process.env.SIDECAR_HOME = path.join(root, 'sidecar-home');
  try {
    // ---- 非 git → 原地执行 + 串行锁 ----
    const plain = path.join(root, 'plain');
    fs.mkdirSync(plain);
    assert.strictEqual(isGitRepo(plain), false);
    const plainHandle = await prepareWorkspace(plain, 101);
    assert.strictEqual(plainHandle.cwd, plain);
    assert.strictEqual(plainHandle.mode, 'serial');
    await plainHandle.finalize();
    await plainHandle.release();

    // 非 git：diff 直接返回 notGit，merge 抛 NOT_GIT（不执行 git 合并）
    assert.deepStrictEqual(taskDiff(plain, 1), {
      notGit: true,
      branch: '',
      base: '',
      stat: '非 git 工作区：改动已直接写入，无需合并',
      diff: '',
    });
    assert.throws(
      () => mergeTaskBranch(plain, 1),
      (err) => err.code === 'NOT_GIT' && /非 git 工作区/.test(err.message),
    );

    const order = [];
    await Promise.all([
      withWorkspaceLock(plain, async () => {
        order.push('a-start');
        await new Promise((r) => setTimeout(r, 80));
        order.push('a-end');
      }),
      withWorkspaceLock(plain, async () => {
        order.push('b-start');
        order.push('b-end');
      }),
    ]);
    assert.deepStrictEqual(order, ['a-start', 'a-end', 'b-start', 'b-end']);

    // ---- 参数校验：路径只允许安全正整数 ----
    assert.throws(() => taskBranchName('../evil'), /taskId/);
    assert.throws(() => taskBranchName(0), /taskId/);
    assert.throws(() => taskBranchName(1.5), /taskId/);

    const repo = path.join(root, 'repo');
    initRepo(repo);
    fs.mkdirSync(path.join(repo, 'sub'));
    fs.writeFileSync(path.join(repo, 'README.md'), '# demo\n');
    fs.writeFileSync(path.join(repo, 'sub', 'keep.txt'), 'keep\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-m', 'init');
    const baseBranch = git(repo, 'rev-parse', '--abbrev-ref', 'HEAD');

    assert.strictEqual(isGitRepo(repo), true);
    await assert.rejects(prepareWorkspace(repo, 'run-1', { taskId: 9 }), /runId/);
    await assert.rejects(prepareWorkspace(repo, 1.5, { taskId: 9 }), /runId/);
    await assert.rejects(prepareWorkspace(repo, 1, { taskId: '9;touch pwned' }), /taskId/);
    await assert.rejects(prepareWorkspace(repo, 1, { taskId: 0 }), /taskId/);

    // 空仓库（unborn HEAD）→ 明确中文错误
    const emptyRepo = path.join(root, 'empty-repo');
    initRepo(emptyRepo);
    await assert.rejects(
      prepareWorkspace(emptyRepo, 1, { taskId: 1 }),
      /没有任何提交/,
    );

    // ---- direct 模式：git 仓库也原地执行，不建 worktree / 任务分支 ----
    const directRepo = path.join(root, 'direct-repo');
    initRepo(directRepo);
    fs.writeFileSync(path.join(directRepo, 'README.md'), '# direct\n');
    git(directRepo, 'add', '-A');
    git(directRepo, 'commit', '-m', 'init');
    const direct = await prepareWorkspace(directRepo, 1, { taskId: 9, mode: 'direct' });
    assert.strictEqual(direct.mode, 'serial');
    assert.strictEqual(direct.cwd, directRepo);
    fs.writeFileSync(path.join(directRepo, 'direct.txt'), 'ok\n');
    await direct.finalize();
    await direct.release();
    assert.strictEqual(fs.existsSync(path.join(directRepo, 'direct.txt')), true);
    assert.strictEqual(git(directRepo, 'rev-parse', '--abbrev-ref', 'HEAD'), 'master');
    assert.throws(
      () => git(directRepo, 'rev-parse', '--verify', taskBranchName(9)),
      /unknown revision|ambiguous argument|Needed a single revision/,
    );

    // ---- git → 每步 worktree，先合并到任务分支；用户确认后才进主分支 ----
    const handle = await prepareWorkspace(repo, 102, { taskId: 9 });
    assert.strictEqual(handle.mode, 'worktree');
    assert.strictEqual(handle.taskBranch, taskBranchName(9));
    assert.ok(path.isAbsolute(handle.cwd));
    fs.writeFileSync(path.join(handle.cwd, 'added.txt'), 'hello\n');
    const merged = await handle.finalize();
    assert.strictEqual(merged.merged, true);

    // 改动只在任务分支，主工作区还没变
    assert.strictEqual(fs.existsSync(path.join(repo, 'added.txt')), false);
    assert.strictEqual(git(repo, 'show', `${taskBranchName(9)}:added.txt`), 'hello');
    await handle.release();
    assert.strictEqual(fs.existsSync(handle.cwd), false, '干净且已合并的 worktree 应被释放');

    // 同一 runId 的 worktree 已存在 → 报错，不允许复用
    const hold = await prepareWorkspace(repo, 103, { taskId: 9 });
    await assert.rejects(prepareWorkspace(repo, 103, { taskId: 9 }), /step worktree 已存在/);
    await hold.release();

    // ---- Agent 自行 commit：HEAD 前进即应合并，不能因 status 干净而丢产出 ----
    const selfHandle = await prepareWorkspace(repo, 104, { taskId: 9 });
    fs.writeFileSync(path.join(selfHandle.cwd, 'self.txt'), 'self\n');
    git(selfHandle.cwd, 'add', '-A');
    git(selfHandle.cwd, 'commit', '-m', 'agent self commit');
    const selfMerged = await selfHandle.finalize();
    assert.strictEqual(selfMerged.merged, true, 'Agent 自行 commit 的产出必须合并');
    assert.strictEqual(git(repo, 'show', `${taskBranchName(9)}:self.txt`), 'self');
    await selfHandle.release();
    assert.strictEqual(fs.existsSync(selfHandle.cwd), false);

    // ---- 中文文件名 + 大 diff ----
    const zhHandle = await prepareWorkspace(repo, 105, { taskId: 9 });
    fs.writeFileSync(path.join(zhHandle.cwd, '中文名.txt'), '内容\n');
    fs.writeFileSync(path.join(zhHandle.cwd, 'big.txt'), 'x'.repeat(210000) + '\n');
    assert.strictEqual((await zhHandle.finalize()).merged, true);
    await zhHandle.release();

    const diff = taskDiff(repo, 9);
    assert.match(diff.stat, /added\.txt/);
    assert.match(diff.stat, /中文名\.txt/);
    assert.match(diff.diff, /hello/);
    assert.strictEqual(diff.truncated, true, '超过 200k 的 diff 应标记截断');
    assert.match(diff.diff, /diff 已截断/);

    // ---- 用户确认合并后才进主分支 ----
    const confirmMerge = mergeTaskBranch(repo, 9);
    assert.strictEqual(confirmMerge.merged, true);
    assert.strictEqual(fs.existsSync(path.join(repo, 'added.txt')), true);

    // 主工作区脏 → 拒绝
    fs.writeFileSync(path.join(repo, 'dirty.txt'), 'dirty\n');
    assert.throws(() => mergeTaskBranch(repo, 9), /未提交改动/);
    fs.unlinkSync(path.join(repo, 'dirty.txt'));

    // 当前分支不是基分支 → 拒绝
    git(repo, 'checkout', '-b', 'side-branch');
    assert.throws(() => mergeTaskBranch(repo, 9), /请切回/);
    git(repo, 'checkout', baseBranch);

    // 只读：不存在的任务分支不会被隐式创建
    assert.throws(() => taskDiff(repo, 77), /任务分支不存在/);
    assert.throws(() => mergeTaskBranch(repo, 77), /任务分支不存在/);
    assert.throws(
      () => git(repo, 'rev-parse', '--verify', 'refs/heads/agent/task-77'),
      '只读操作不应创建任务分支',
    );

    // ---- 子目录工作区：worktree cwd 保留相对 root 的子路径 ----
    const subHandle = await prepareWorkspace(path.join(repo, 'sub'), 106, { taskId: 11 });
    assert.strictEqual(subHandle.mode, 'worktree');
    assert.strictEqual(path.basename(subHandle.cwd), 'sub');
    fs.writeFileSync(path.join(subHandle.cwd, 'from-sub.txt'), 'sub\n');
    assert.strictEqual((await subHandle.finalize()).merged, true);
    assert.strictEqual(git(repo, 'show', `${taskBranchName(11)}:sub/from-sub.txt`), 'sub');
    await subHandle.release();

    // ---- 合并冲突：保留 worktree，不释放 ----
    const conflictHandle = await prepareWorkspace(repo, 107, { taskId: 10 });
    const taskWt = taskWorktreeFor(10);
    fs.writeFileSync(path.join(conflictHandle.cwd, 'conflict.txt'), 'step\n');
    fs.writeFileSync(path.join(taskWt, 'conflict.txt'), 'task\n');
    git(taskWt, 'add', '-A');
    git(taskWt, 'commit', '-m', 'task side change');
    const conflict = await conflictHandle.finalize();
    assert.strictEqual(conflict.merged, false);
    assert.strictEqual(conflict.conflict, true);
    await conflictHandle.release();
    assert.strictEqual(fs.existsSync(conflictHandle.cwd), true, '冲突时 worktree 必须保留');
  } finally {
    if (previousHome === undefined) delete process.env.SIDECAR_HOME;
    else process.env.SIDECAR_HOME = previousHome;
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }

  console.log('worktree.test ok');
}

main().catch((err) => { console.error(err); process.exit(1); });
