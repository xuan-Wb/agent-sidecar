import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createContextChannel, cleanupStaleContextDirs, CONTEXT_LIMITS } from './channel.mjs';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-sidecar-ctx-'));
const workspace = path.join(tmpRoot, 'workspace');
fs.mkdirSync(workspace, { recursive: true });
const contextDir = path.join(workspace, '.agent-sidecar', 'context');

const sent = [];
let channel = null;
let cloudHandler = (payload) => ({
  ok: true,
  text: `[Sidecar资料 · 测试 · 来源：云端]\n---\n正文 ${payload.resource}:${payload.id}`,
  meta: { chars: 10, source: 'cloud' },
});

const memoryStore = {
  getTranscript(taskId, stepId) {
    if (Number(stepId) === 11) return { content: '第一步的完整转录内容' };
    return null;
  },
  getItem(localRef) {
    if (localRef === 'mem_12') {
      return { kind: 'constraint', title: '金额按分', summary: '所有金额用整数分' };
    }
    return null;
  },
  listChatMessages({ threadTaskId }) {
    if (Number(threadTaskId) === 2) {
      return {
        messages: [
          { role: 'user', content: '先做优惠券', createdAt: '2026-11-20T10:00:00.000Z' },
          { role: 'assistant', content: '好的', createdAt: '2026-11-20T10:01:00.000Z' },
        ],
      };
    }
    return { messages: [] };
  },
};

const send = (type, payload = {}) => {
  sent.push({ type, payload });
  if (type !== 'context.read.request') return;
  setTimeout(() => {
    const result = cloudHandler(payload) || { ok: false, error: 'stub' };
    channel.handleResult({ requestId: payload.requestId, ...result });
  }, 0);
};

function readCommandUrl() {
  const cmd = fs.readFileSync(path.join(contextDir, 'read-context.cmd'), 'utf8');
  const match = cmd.match(/"(http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]+\/read)"/);
  assert.ok(match, 'read-context.cmd 必须包含本地读取地址');
  return match[1];
}

async function query(base, q) {
  const res = await fetch(`${base}?q=${encodeURIComponent(q)}`);
  assert.strictEqual(res.status, 200);
  return res.text();
}

async function main() {
  channel = createContextChannel({
    cwd: workspace,
    taskId: 1,
    runId: 90,
    stepId: 12,
    indexText: '# 索引\n- doc overview',
    meta: {
      threadTaskId: 2,
      steps: [{ seq: 1, id: 11, name: '第一步', status: 'completed' }],
      memories: [{ id: 12, localRef: 'mem_12' }],
    },
    send,
    memoryStore,
  });
  const ok = await channel.start();
  assert.strictEqual(ok, true, '通道必须成功启动');

  assert.ok(fs.existsSync(path.join(contextDir, 'INDEX.md')));
  assert.ok(fs.existsSync(path.join(contextDir, 'read-context.cmd')));
  assert.ok(fs.existsSync(path.join(contextDir, 'read-context.sh')));
  assert.ok(fs.existsSync(path.join(contextDir, 'context.json')));
  assert.ok(fs.readFileSync(path.join(contextDir, 'INDEX.md'), 'utf8').includes('# 索引'));

  const base = readCommandUrl();

  // 云端档案：转发 context.read.request，返回云端正文。
  {
    const text = await query(base, 'doc overview');
    assert.ok(text.includes('正文 doc:overview'));
    assert.ok(sent.some((m) => m.type === 'context.read.request'
      && m.payload.resource === 'doc' && m.payload.id === 'overview'));
  }

  // 本机步骤转录：不经过云端，只回传留痕。
  {
    sent.length = 0;
    const text = await query(base, 'step 1');
    assert.ok(text.includes('第一步的完整转录内容'));
    assert.ok(text.includes('来源：本机'));
    assert.ok(!sent.some((m) => m.type === 'context.read.request'), '本机转录不应请求云端');
    assert.ok(sent.some((m) => m.type === 'context.read.audit'
      && m.payload.resource === 'step' && m.payload.source === 'local'));
  }

  // 本机对话：优先读本地完整副本。
  {
    sent.length = 0;
    const text = await query(base, 'chat last 5');
    assert.ok(text.includes('先做优惠券'));
    assert.ok(text.includes('管家：好的'));
    assert.ok(!sent.some((m) => m.type === 'context.read.request'));
  }

  // 云端记忆优先；云端失败时回退本机副本并标注可能不是最新。
  {
    cloudHandler = () => ({ ok: false, error: 'cloud_unavailable' });
    const text = await query(base, 'memory 12');
    assert.ok(text.includes('所有金额用整数分'));
    assert.ok(text.includes('本机副本'));
    assert.ok(text.includes('可能不是最新'));
    cloudHandler = (payload) => ({
      ok: true,
      text: `[Sidecar资料 · 测试 · 来源：云端]\n---\n正文 ${payload.resource}:${payload.id}`,
      meta: { chars: 10, source: 'cloud' },
    });
  }

  // 错误命令给出明确用法，不抛异常。
  {
    const text = await query(base, 'nonsense');
    assert.ok(text.includes('[读取失败]'));
  }

  // 累计读取上限：超过 20000 字后拒绝并说明。
  {
    cloudHandler = (payload) => ({
      ok: true,
      text: `[Sidecar资料 · 测试 · 来源：云端]\n---\n${'长'.repeat(4000)}`,
      meta: { chars: 4000, source: 'cloud' },
    });
    let sawLimit = false;
    for (let i = 0; i < 8; i += 1) {
      const text = await query(base, 'doc overview');
      if (text.includes('读取已达上限')) { sawLimit = true; break; }
    }
    assert.ok(sawLimit, '累计读取必须受上限保护');
    assert.ok(CONTEXT_LIMITS.MAX_TOTAL_CHARS >= 20000);
  }

  // 密钥路径之外的请求不可用。
  {
    const url = new URL(base);
    const res = await fetch(`http://127.0.0.1:${url.port}/wrong/read?q=doc%20overview`);
    assert.strictEqual(res.status, 404);
  }

  // run 结束：关闭服务并删除自己写的文件（不动用户其它文件）。
  {
    fs.writeFileSync(path.join(contextDir, 'USER-NOTE.txt'), 'user file');
    channel.close();
    assert.ok(!fs.existsSync(path.join(contextDir, 'INDEX.md')));
    assert.ok(!fs.existsSync(path.join(contextDir, 'read-context.cmd')));
    assert.ok(fs.existsSync(path.join(contextDir, 'USER-NOTE.txt')), '不能删用户自己的文件');
    await assert.rejects(() => fetch(`${base}?q=doc%20overview`), '服务必须关闭');
  }

  // 启动清理：只删带 marker 且超过 24 小时的目录。
  {
    const stale = path.join(tmpRoot, 'stale-ws', '.agent-sidecar', 'context');
    fs.mkdirSync(stale, { recursive: true });
    fs.writeFileSync(path.join(stale, 'INDEX.md'), 'old');
    fs.writeFileSync(path.join(stale, 'context.json'), JSON.stringify({ by: 'agent-sidecar-context' }));
    const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
    fs.utimesSync(path.join(stale, 'context.json'), old, old);
    const removed = cleanupStaleContextDirs({
      ws_stale: { path: path.join(tmpRoot, 'stale-ws') },
    });
    assert.deepStrictEqual(removed, [stale]);
    assert.ok(!fs.existsSync(stale));

    const foreign = path.join(tmpRoot, 'foreign-ws', '.agent-sidecar', 'context');
    fs.mkdirSync(foreign, { recursive: true });
    fs.writeFileSync(path.join(foreign, 'KEEP.txt'), 'keep');
    const removedForeign = cleanupStaleContextDirs({
      ws_foreign: { path: path.join(tmpRoot, 'foreign-ws') },
    });
    assert.deepStrictEqual(removedForeign, []);
    assert.ok(fs.existsSync(path.join(foreign, 'KEEP.txt')), '没有 marker 的目录不能被碰');
  }

  console.log('context channel.test ok');
}

main()
  .catch((err) => { console.error(err); process.exitCode = 1; })
  .finally(() => {
    try { channel?.close(); } catch { /* ignore */ }
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  });
