import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createReviewManager } from './manager.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-sidecar-review-'));
process.env.SIDECAR_HOME = path.join(root, 'sidecar-home');

function makeActive(name) {
  const dir = path.join(root, name);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'a.js'), 'hello\n');
  fs.writeFileSync(path.join(dir, 'README.md'), '# demo\n');
  return dir;
}

function readActive(dir, rel) {
  return fs.readFileSync(path.join(dir, rel), 'utf8');
}

const watchdog = setTimeout(() => {
  console.error('review manager.test 超时');
  process.exit(1);
}, 25000);

try {
  // 1) 审查者不改文件 → no_change，活动工作区不变
  {
    const active = makeActive('active-nochange');
    const manager = createReviewManager({
      runTurn: async ({ cwd, prompt }) => {
        assert.ok(cwd !== active, '审查必须在快照目录中运行');
        assert.ok(prompt.includes('[审查任务]'));
        assert.ok(prompt.includes('用户补充信息：'));
        return { text: '已满足要求', usage: { inputTokens: 3 }, stopReason: 'end_turn' };
      },
    });

    const result = await manager.reviewFinal({
      agentKey: 'claude',
      sourceDir: active,
      supplements: [{ id: 9, scope: 'step', content: '标题改成Sidecar' }],
    });

    assert.strictEqual(result.verdict, 'no_change');
    assert.strictEqual(result.report.text, '已满足要求');
    assert.deepStrictEqual(result.supplementIds, [9]);
    assert.strictEqual(result.reviewerAgentKey, 'claude');
    assert.strictEqual(result.diff, '');
    assert.strictEqual(readActive(active, 'src/a.js'), 'hello\n');
  }

  // 2) 审查者改快照 → 安全应用到活动工作区，verdict fixed
  {
    const active = makeActive('active-fixed');
    const manager = createReviewManager({
      runTurn: async ({ cwd }) => {
        fs.writeFileSync(path.join(cwd, 'src', 'a.js'), 'hello\n// fixed\n');
        fs.writeFileSync(path.join(cwd, 'src', 'new.js'), 'new\n');
        return { text: '已修改 a.js 并新增 new.js', usage: null, stopReason: 'end_turn' };
      },
    });

    const result = await manager.reviewImmediate({ agentKey: 'claude', sourceDir: active });

    assert.strictEqual(result.verdict, 'fixed');
    assert.strictEqual(readActive(active, 'src/a.js'), 'hello\n// fixed\n');
    assert.strictEqual(readActive(active, 'src/new.js'), 'new\n');
    assert.deepStrictEqual(result.report.files, [
      { path: 'src/a.js', status: 'modified' },
      { path: 'src/new.js', status: 'added' },
    ]);
    assert.deepStrictEqual(result.report.applied, ['src/a.js', 'src/new.js']);
    assert.deepStrictEqual(result.report.conflicts, []);
    assert.ok(result.diff.includes('src/a.js'));
    assert.ok(result.diff.includes('+// fixed'));
  }

  // 3) 执行者在快照后改了同一文件 → 冲突，不覆盖活动文件
  {
    const active = makeActive('active-conflict');
    const manager = createReviewManager({
      runTurn: async ({ cwd }) => {
        // 快照已创建，模拟执行者随后写入活动工作区。
        fs.writeFileSync(path.join(active, 'src', 'a.js'), 'executor\n');
        fs.writeFileSync(path.join(cwd, 'src', 'a.js'), 'reviewer\n');
        return { text: '改了 a.js', usage: null, stopReason: 'end_turn' };
      },
    });

    const result = await manager.reviewFinal({ agentKey: 'claude', sourceDir: active });

    assert.strictEqual(result.verdict, 'conflict');
    assert.strictEqual(readActive(active, 'src/a.js'), 'executor\n', '冲突时不得覆盖执行者写入');
    assert.deepStrictEqual(result.report.applied, []);
    assert.strictEqual(result.report.conflicts[0].path, 'src/a.js');
    assert.strictEqual(result.report.conflicts[0].reason, 'hash_changed');
    assert.ok(result.diff.includes('diff 不可用'), '没有原文时不能拿活动文件与快照自比');
    assert.ok(!result.diff.includes('+reviewer'));
  }

  // 4) 审查进程报错 → failed，不抛出
  {
    const active = makeActive('active-failed');
    const manager = createReviewManager({
      runTurn: async () => { throw new Error('审查器崩了'); },
    });

    const result = await manager.reviewImmediate({ agentKey: 'claude', sourceDir: active });
    assert.strictEqual(result.verdict, 'failed');
    assert.strictEqual(result.error, '审查器崩了');
    assert.deepStrictEqual(result.report.conflicts, []);
  }

  // 5) 队列串行：两个审查不会同时跑
  {
    const active = makeActive('active-queue');
    const order = [];
    let concurrent = 0;
    let maxConcurrent = 0;
    const manager = createReviewManager({
      runTurn: async ({ prompt }) => {
        concurrent += 1;
        maxConcurrent = Math.max(maxConcurrent, concurrent);
        order.push(prompt.includes('即时') ? 'start:immediate' : 'start:final');
        await new Promise((resolve) => { setTimeout(resolve, 20); });
        concurrent -= 1;
        order.push('end');
        return { text: '', usage: null, stopReason: 'end_turn' };
      },
    });

    const first = manager.reviewImmediate({ agentKey: 'claude', sourceDir: active });
    const second = manager.reviewFinal({ agentKey: 'claude', sourceDir: active });
    await Promise.all([first, second]);

    assert.strictEqual(maxConcurrent, 1, '同一侧车只能串行跑审查');
    assert.deepStrictEqual(order, ['start:immediate', 'end', 'start:final', 'end']);
  }

  // 6) 队列满 → 立即 failed(review_busy)
  {
    const active = makeActive('active-busy');
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const manager = createReviewManager({
      maxQueued: 1,
      runTurn: async () => {
        await gate;
        return { text: '', usage: null, stopReason: 'end_turn' };
      },
    });

    const first = manager.reviewImmediate({ agentKey: 'claude', sourceDir: active });
    const second = await manager.reviewFinal({ agentKey: 'claude', sourceDir: active });
    assert.strictEqual(second.verdict, 'failed');
    assert.strictEqual(second.error, 'review_busy');
    release();
    await first;
  }

  // 7) 排队前已取消：不启动审查子进程，不应用任何改动
  {
    const active = makeActive('active-cancelled-before');
    const controller = new AbortController();
    controller.abort();
    let calls = 0;
    const manager = createReviewManager({
      runTurn: async () => {
        calls += 1;
        return { text: '', usage: null, stopReason: 'end_turn' };
      },
    });

    const result = await manager.reviewFinal({
      agentKey: 'claude',
      sourceDir: active,
      signal: controller.signal,
      supplements: [{ id: 21, scope: 'step', content: 'x' }],
    });

    assert.strictEqual(calls, 0, '已取消的审查不得启动 Agent');
    assert.strictEqual(result.verdict, 'failed');
    assert.strictEqual(result.error, 'cancelled');
    assert.deepStrictEqual(result.supplementIds, [], '取消不污染补充状态');
    assert.strictEqual(readActive(active, 'src/a.js'), 'hello\n');
  }

  // 8) 审查者改了快照但随后取消：不把补丁写回活动工作区
  {
    const active = makeActive('active-cancelled-during');
    const controller = new AbortController();
    const manager = createReviewManager({
      runTurn: async ({ cwd }) => {
        fs.writeFileSync(path.join(cwd, 'src', 'a.js'), 'reviewer\n');
        controller.abort();
        return { text: '改完了', usage: null, stopReason: 'end_turn' };
      },
    });

    const result = await manager.reviewImmediate({
      agentKey: 'claude',
      sourceDir: active,
      signal: controller.signal,
    });

    assert.strictEqual(result.verdict, 'failed');
    assert.strictEqual(result.error, 'cancelled');
    assert.strictEqual(readActive(active, 'src/a.js'), 'hello\n', '取消后不得 applyChanges');
  }

  // 9) 审查自身超时（runTurn 抛 ABORTED，但外部 signal 未取消）→ review_timeout
  {
    const active = makeActive('active-review-timeout');
    const manager = createReviewManager({
      runTurn: async () => {
        const err = new Error('aborted');
        err.code = 'ABORTED';
        throw err;
      },
    });

    const result = await manager.reviewFinal({
      agentKey: 'claude',
      sourceDir: active,
      supplements: [{ id: 22, scope: 'step', content: 'x' }],
    });

    assert.strictEqual(result.verdict, 'failed');
    assert.strictEqual(result.error, 'review_timeout');
    assert.deepStrictEqual(result.supplementIds, [22]);
    assert.strictEqual(readActive(active, 'src/a.js'), 'hello\n');
  }

  console.log('review manager.test ok');
} finally {
  clearTimeout(watchdog);
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
