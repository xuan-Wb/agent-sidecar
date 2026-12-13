import assert from 'node:assert';
import { createAcpSessionPool } from './session-pool.mjs';

function makeHandle(id = 's1') {
  return {
    sessionId: id,
    alive: true,
    closed: false,
    closeReason: '',
    turns: 0,
    prompts: [],
    lastUsage: null,
    async runTurn(options) {
      if (this.closed) throw new Error('session_closed');
      this.prompts.push(options.prompt);
      this.turns += 1;
      return {
        text: `reply:${options.prompt}`,
        stopReason: 'end_turn',
        sessionRef: `ref-${id}`,
        turns: this.turns,
        contextUsage: { used: 10, size: 100 },
        tokenUsage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
      };
    },
    async close(reason = '') {
      this.closed = true;
      this.alive = false;
      this.closeReason = reason;
    },
  };
}

function makePool(options = {}) {
  const created = [];
  const pool = createAcpSessionPool({
    ttlMs: 60_000,
    maxSessions: 2,
    maxTurnsPerSession: 10,
    createSession: async () => {
      const handle = makeHandle(`s${created.length + 1}`);
      created.push(handle);
      return handle;
    },
    ...options,
  });
  return { pool, created };
}

async function main() {
  // 同一 task 连续两步：只创建一个 handle，第二步复用。
  {
    const { pool, created } = makePool();
    const first = await pool.runTurn({
      agentKey: 'claude', workspaceRef: 'ws', cwd: process.cwd(), taskId: 7,
      prompt: 'one', timeoutMs: 1000,
    });
    const second = await pool.runTurn({
      agentKey: 'claude', workspaceRef: 'ws', cwd: process.cwd(), taskId: 7,
      prompt: 'two', timeoutMs: 1000,
    });
    assert.strictEqual(created.length, 1, '同一任务两步只能创建一个会话');
    assert.strictEqual(first.reused, false);
    assert.strictEqual(first.spawned, true);
    assert.strictEqual(second.reused, true);
    assert.strictEqual(second.spawned, false);
    assert.deepStrictEqual(created[0].prompts, ['one', 'two']);
    await pool.shutdown();
  }

  // C 臂：首次用完整 prompt，复用后只用增量 prompt。
  {
    const { pool, created } = makePool();
    await pool.runTurn({
      agentKey: 'claude', workspaceRef: 'ws', cwd: process.cwd(), taskId: 7,
      prompt: 'full-1', deltaPrompt: 'delta-1', timeoutMs: 1000,
    });
    const second = await pool.runTurn({
      agentKey: 'claude', workspaceRef: 'ws', cwd: process.cwd(), taskId: 7,
      prompt: 'full-2', deltaPrompt: 'delta-2', timeoutMs: 1000,
    });
    assert.deepStrictEqual(created[0].prompts, ['full-1', 'delta-2']);
    assert.strictEqual(second.deltaUsed, true);
    await pool.shutdown();
  }

  // 不同 task 不复用，旧会话被关闭。
  {
    const { pool, created } = makePool();
    await pool.runTurn({
      agentKey: 'claude', workspaceRef: 'ws', cwd: process.cwd(), taskId: 1,
      prompt: 'a', timeoutMs: 1000,
    });
    await pool.runTurn({
      agentKey: 'claude', workspaceRef: 'ws', cwd: process.cwd(), taskId: 2,
      prompt: 'b', timeoutMs: 1000,
    });
    assert.strictEqual(created.length, 2);
    assert.strictEqual(created[0].closed, true);
    assert.strictEqual(created[0].closeReason, 'task_changed');
    await pool.shutdown();
  }

  // 上下文水位过高：关闭，下一轮新建。
  {
    const { pool, created } = makePool();
    await pool.runTurn({
      agentKey: 'claude', workspaceRef: 'ws', cwd: process.cwd(), taskId: 1,
      prompt: 'a', timeoutMs: 1000,
    });
    // 手动把 handle 的上一轮上下文标记为 95%。
    created[0].turns = 1;
    const entry = pool.stats().entries[0];
    assert.ok(entry);
    // 通过一次返回高水位的 turn 触发关闭。
    const handle = created[0];
    const originalRunTurn = handle.runTurn;
    handle.runTurn = async function runHigh(options) {
      const result = await originalRunTurn.call(this, options);
      return { ...result, contextUsage: { used: 95, size: 100 } };
    };
    await pool.runTurn({
      agentKey: 'claude', workspaceRef: 'ws', cwd: process.cwd(), taskId: 1,
      prompt: 'b', timeoutMs: 1000,
    });
    assert.strictEqual(handle.closed, true, '高水位会话必须关闭');
    await pool.shutdown();
  }

  // 轮次上限：达到上限后关闭。
  {
    const { pool, created } = makePool({ maxTurnsPerSession: 1 });
    await pool.runTurn({
      agentKey: 'claude', workspaceRef: 'ws', cwd: process.cwd(), taskId: 1,
      prompt: 'a', timeoutMs: 1000,
    });
    assert.strictEqual(created[0].closed, true, '达到 maxTurns 必须关闭');
    await pool.shutdown();
  }

  // 错误：关闭并抛出。
  {
    const { pool, created } = makePool();
    const first = await pool.runTurn({
      agentKey: 'claude', workspaceRef: 'ws', cwd: process.cwd(), taskId: 1,
      prompt: 'a', timeoutMs: 1000,
    });
    assert.ok(first);
    created[0].runTurn = async () => { throw new Error('boom'); };
    await assert.rejects(() => pool.runTurn({
      agentKey: 'claude', workspaceRef: 'ws', cwd: process.cwd(), taskId: 1,
      prompt: 'b', timeoutMs: 1000,
    }), /boom/);
    assert.strictEqual(created[0].closed, true);
    assert.strictEqual(created[0].closeReason, 'turn_error');
    await pool.shutdown();
  }

  // 复用会话在无输出前失效：标记 reuseFailed，供 runner 自动回退新会话。
  {
    const { pool, created } = makePool();
    await pool.runTurn({
      agentKey: 'claude', workspaceRef: 'ws', cwd: process.cwd(), taskId: 1,
      prompt: 'a', timeoutMs: 1000,
    });
    created[0].runTurn = async () => {
      const err = new Error('session_closed');
      err.noOutput = true;
      throw err;
    };
    await assert.rejects(
      () => pool.runTurn({
        agentKey: 'claude', workspaceRef: 'ws', cwd: process.cwd(), taskId: 1,
        prompt: 'b', timeoutMs: 1000,
      }),
      (err) => err.reuseFailed === true
    );
    await pool.shutdown();
  }

  // CLI resume：记录/命中/TTL/任务切换/关闭。
  {
    const { pool } = makePool({ ttlMs: 20 });
    const key = pool.keyFor({ agentKey: 'codex', workspaceRef: 'ws', cwd: process.cwd() });
    assert.strictEqual(pool.resumeSessionFor(key, 5), '');
    pool.recordResume({ key, taskId: 5, sessionId: 'thread-1', stopReason: 'end_turn' });
    assert.strictEqual(pool.resumeSessionFor(key, 5), 'thread-1');
    assert.strictEqual(pool.resumeSessionFor(key, 6), '', '不同任务不能 resume');
    pool.recordResume({ key, taskId: 5, sessionId: 'thread-2', stopReason: 'cancelled' });
    assert.strictEqual(pool.resumeSessionFor(key, 5), '', '非正常结束不能 resume');
    pool.recordResume({ key, taskId: 5, sessionId: 'thread-3', stopReason: 'end_turn' });
    await pool.closeTask(5, 'cancel');
    assert.strictEqual(pool.resumeSessionFor(key, 5), '');
    await pool.shutdown();
  }

  // 关闭池后拒绝新 turn。
  {
    const { pool } = makePool();
    await pool.shutdown();
    await assert.rejects(() => pool.runTurn({
      agentKey: 'claude', workspaceRef: 'ws', cwd: process.cwd(), taskId: 1,
      prompt: 'x', timeoutMs: 1000,
    }), /pool_closed/);
  }

  console.log('session-pool.test ok');
}

main().catch((err) => { console.error(err); process.exit(1); });
