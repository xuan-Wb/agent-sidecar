import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createExecutor } from './manager.mjs';

// D4：执行器收到 contextIndex 后必须写索引/命令、起本地读取服务，run 结束清理。
const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-sidecar-ctx-exec-'));
process.env.SIDECAR_HOME = path.join(workspaceDir, 'sidecar-home');

const config = {
  workspaceMode: 'direct',
  workspaces: { ws_ctx: { path: workspaceDir, name: 'ctx' } },
};

const events = [];
const send = (type, payload) => {
  events.push([type, payload]);
  if (type !== 'context.read.request') return;
  setTimeout(() => {
    executor.handleContextResult({
      requestId: payload.requestId,
      ok: true,
      text: '[Sidecar资料 · 测试 · 来源：云端]\n---\n云端档案正文',
      meta: { chars: 8, source: 'cloud' },
    });
  }, 0);
};

const memoryStore = {
  recordTranscript: () => true,
  recordSummary: () => 1,
  getTranscript: () => null,
  getItem: () => null,
  listChatMessages: () => ({ messages: [] }),
  close: () => {},
};

let executor = null;
const contextDir = path.join(workspaceDir, '.agent-sidecar', 'context');
let sawIndex = false;
let sawCommand = false;
let readResult = '';

executor = createExecutor({
  send,
  getConfig: () => config,
  memoryStore,
  runTurn: async ({ cwd }) => {
    sawIndex = fs.existsSync(path.join(cwd, '.agent-sidecar', 'context', 'INDEX.md'));
    const cmdPath = path.join(cwd, '.agent-sidecar', 'context', 'read-context.cmd');
    sawCommand = fs.existsSync(cmdPath);
    const cmd = fs.readFileSync(cmdPath, 'utf8');
    const base = cmd.match(/"(http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]+\/read)"/)?.[1];
    assert.ok(base, '命令脚本必须包含本地读取地址');
    const res = await fetch(`${base}?q=${encodeURIComponent('doc overview')}`);
    readResult = await res.text();
    return { text: 'done', usage: null, stopReason: 'end_turn' };
  },
});

await executor.execute({
  runId: 201,
  stepId: 31,
  taskId: 41,
  agentKey: 'claude',
  workspaceRef: 'ws_ctx',
  goal: 'g',
  context: '[上下文包]',
  contextIndex: '# Sidecar项目资料索引\n## 读取方式\n- doc <section>',
  contextMeta: { taskId: 41, steps: [], memories: [] },
  timeoutMs: 10000,
});

assert.strictEqual(sawIndex, true, '执行前必须写好索引文件');
assert.strictEqual(sawCommand, true, '执行前必须写好读取命令');
assert.ok(readResult.includes('云端档案正文'), 'Agent 能通过本地命令读到云端资料');
assert.ok(events.some(([type, payload]) => (
  type === 'context.read.request' && payload.resource === 'doc'
)), '读取必须走 context.read.request');
assert.ok(events.some(([type]) => type === 'step.completed'), '步骤正常完成');
assert.ok(!fs.existsSync(path.join(contextDir, 'INDEX.md')), 'run 结束必须删除索引');
assert.ok(!fs.existsSync(path.join(contextDir, 'read-context.cmd')), 'run 结束必须删除命令');

console.log('context exec integration.test ok');
fs.rmSync(workspaceDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
