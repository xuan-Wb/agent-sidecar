import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createExecutor } from './manager.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-sidecar-c5-exec-'));
process.env.SIDECAR_HOME = path.join(root, 'sidecar-home');
const workspace = path.join(root, 'workspace');
fs.mkdirSync(workspace, { recursive: true });

const config = {
  workspaceMode: 'direct',
  workspaces: { ws_c5: { path: workspace, name: 'c5' } },
};

const memoryStore = {
  recordTranscript: () => true,
  recordSummary: () => 1,
  getTranscript: () => null,
  getItem: () => null,
  listChatMessages: () => ({ messages: [] }),
  close: () => {},
};

function makePool() {
  const calls = { closeKey: [], closeTask: [], shutdown: 0 };
  return {
    calls,
    allowsAgent: (agentKey) => String(agentKey) === 'claude',
    keyFor: ({ agentKey, workspaceRef, cwd }) => `${agentKey}|${workspaceRef}|${path.resolve(cwd)}`,
    closeKey: async (key, reason) => { calls.closeKey.push([key, reason]); },
    closeTask: async (taskId, reason) => { calls.closeTask.push([taskId, reason]); },
    shutdown: async () => { calls.shutdown += 1; },
  };
}

function makeExecutor({ pool = null, runTurn }) {
  const events = [];
  const send = (type, payload) => events.push([type, payload]);
  const executor = createExecutor({
    send,
    getConfig: () => config,
    memoryStore,
    sessionPool: pool,
    runTurn,
  });
  return { executor, events };
}

const reuseOn = { enabled: true, metrics: false };

const base = {
  agentKey: 'claude',
  workspaceRef: 'ws_c5',
  goal: 'g',
  timeoutMs: 5000,
  context: '[上下文包]',
};

const okTurn = async (options) => ({
  text: 'done',
  stopReason: 'end_turn',
  sessionRef: 'ref',
  reused: Boolean(options.sessionPool),
  spawned: !options.sessionPool,
  tokenUsage: { inputTokens: 1, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 },
  contextUsage: { used: 1, size: 100 },
});

async function main() {
  // direct + pool + 首次 attempt：必须把 pool/key 传给 runTurn。
  {
    const pool = makePool();
    const calls = [];
    const { executor } = makeExecutor({
      pool,
      runTurn: async (options) => { calls.push(options); return okTurn(options); },
    });
    await executor.execute({
      ...base, runId: 1, stepId: 11, taskId: 5, attempt: 0, sessionReuse: reuseOn,
    });
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].sessionPool, pool);
    assert.ok(String(calls[0].sessionKey).includes('claude|ws_c5|'));
    await executor.shutdown();
  }

  // 平台未开启 sessionReuse：即使本地有 pool 也不复用。
  {
    const calls = [];
    const { executor } = makeExecutor({
      pool: makePool(),
      runTurn: async (options) => { calls.push(options); return okTurn(options); },
    });
    await executor.execute({ ...base, runId: 9, stepId: 19, taskId: 5, attempt: 0 });
    assert.strictEqual(calls[0].sessionPool, undefined);
    await executor.shutdown();
  }

  // attempt > 0：不复用。
  {
    const calls = [];
    const { executor } = makeExecutor({
      pool: makePool(),
      runTurn: async (options) => { calls.push(options); return okTurn(options); },
    });
    await executor.execute({ ...base, runId: 2, stepId: 12, taskId: 5, attempt: 1, sessionReuse: reuseOn });
    assert.strictEqual(calls[0].sessionPool, undefined);
    await executor.shutdown();
  }

  // 终审开启：不复用。
  {
    const calls = [];
    const { executor } = makeExecutor({
      pool: makePool(),
      runTurn: async (options) => { calls.push(options); return okTurn(options); },
    });
    await executor.execute({
      ...base, runId: 3, stepId: 13, taskId: 5, attempt: 0, sessionReuse: reuseOn,
      review: { finalEnabled: true, required: false, supplements: [] },
    });
    assert.strictEqual(calls[0].sessionPool, undefined);
    await executor.shutdown();
  }

  // D4 索引存在：第一版不复用。
  {
    const calls = [];
    const { executor } = makeExecutor({
      pool: makePool(),
      runTurn: async (options) => { calls.push(options); return okTurn(options); },
    });
    await executor.execute({
      ...base, runId: 4, stepId: 14, taskId: 5, attempt: 0, sessionReuse: reuseOn,
      contextIndex: '# index',
      contextMeta: { taskId: 5 },
    });
    assert.strictEqual(calls[0].sessionPool, undefined);
    await executor.shutdown();
  }

  // 未注入 pool：默认路径不变。
  {
    const calls = [];
    const { executor } = makeExecutor({
      runTurn: async (options) => { calls.push(options); return okTurn(options); },
    });
    await executor.execute({ ...base, runId: 5, stepId: 15, taskId: 5, attempt: 0, sessionReuse: reuseOn });
    assert.strictEqual(calls[0].sessionPool, undefined);
    await executor.shutdown();
  }

  // 取消：关闭该 task 的复用会话，并中止当前 run。
  {
    const pool = makePool();
    let entered = null;
    const enteredPromise = new Promise((resolve) => { entered = resolve; });
    const { executor } = makeExecutor({
      pool,
      runTurn: (options) => new Promise((_, reject) => {
        entered();
        options.signal.addEventListener('abort', () => {
          const err = new Error('aborted');
          err.code = 'ABORTED';
          reject(err);
        }, { once: true });
      }),
    });
    const running = executor.execute({ ...base, runId: 6, stepId: 16, taskId: 9, attempt: 0, sessionReuse: reuseOn });
    await enteredPromise;
    executor.cancel(6, 9);
    await running;
    assert.deepStrictEqual(pool.calls.closeTask, [[9, 'task_cancel']]);
    await executor.shutdown();
    assert.strictEqual(pool.calls.shutdown, 1, 'shutdown 必须关闭会话池');
  }

  // C 臂：manager 同时准备完整/增量 prompt；由 pool/runner 在真正复用时选择。
  {
    const calls = [];
    const { executor } = makeExecutor({
      pool: makePool(),
      runTurn: async (options) => { calls.push(options); return okTurn(options); },
    });
    await executor.execute({
      ...base,
      runId: 8,
      stepId: 18,
      taskId: 5,
      attempt: 0,
      sessionReuse: reuseOn,
      context: 'FULL-CONTEXT',
      contextDelta: '[上下文增量] DELTA-ONLY',
    });
    assert.ok(calls[0].prompt.includes('FULL-CONTEXT'));
    assert.ok(calls[0].deltaPrompt.includes('DELTA-ONLY'));
    assert.ok(!calls[0].deltaPrompt.includes('FULL-CONTEXT'));
    await executor.shutdown();
  }

  // PoC 指标：session.reuse + 最终 usage。
  {
    process.env.SIDECAR_POC_METRICS = '1';
    const { executor, events } = makeExecutor({
      pool: makePool(),
      runTurn: okTurn,
    });
    await executor.execute({
      ...base, runId: 7, stepId: 17, taskId: 5, attempt: 0,
      sessionReuse: { enabled: true, metrics: true },
    });
    delete process.env.SIDECAR_POC_METRICS;
    const reuse = events.find(([type, payload]) => (
      type === 'step.event' && payload.eventType === 'session.reuse'
    ));
    assert.ok(reuse, '必须有 session.reuse 指标');
    assert.strictEqual(reuse[1].usage.sessionRef, 'ref');
    const usage = events.find(([type, payload]) => (
      type === 'step.event' && payload.eventType === 'usage'
    ));
    assert.ok(usage, '必须有最终 usage 指标');
    assert.strictEqual(usage[1].usage.inputTokens, 1);
    await executor.shutdown();
  }

  console.log('exec session-reuse.test ok');
}

main()
  .catch((err) => { console.error(err); process.exitCode = 1; })
  .finally(() => {
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* ignore */ }
  });
