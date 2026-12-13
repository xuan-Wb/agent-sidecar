import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openStore } from './store.mjs';
import { handleMemoryPersist, persistItems, handleMemoryPurge } from './persist.mjs';

const tempDirs = [];

function makeTemp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function serverItem(id, overrides = {}) {
  return {
    id,
    local_ref: `mem_${id}`,
    project_id: 2,
    kind: 'decision',
    title: `标题 ${id}`,
    summary: `摘要 ${id}`,
    evidence: 'src/a.js',
    updated_at: '2026-11-18 10:00:00',
    ...overrides,
  };
}

try {
  // --- 正常写入：snake_case 条目全部落本地 items 表，返回 memory.persisted ---
  const home = makeTemp('agent-sidecar-persist-');
  const store = openStore({ homeDir: home });
  assert.strictEqual(store.available, true);

  const result = handleMemoryPersist(store, {
    taskId: 3,
    round: 1,
    items: [
      serverItem(1),
      serverItem(2, { kind: 'artifact', title: 'src/app.js', summary: '入口文件' }),
    ],
  });
  assert.strictEqual(result.type, 'memory.persisted');
  assert.strictEqual(result.payload.taskId, 3, '回执应回带 taskId');
  assert.strictEqual(result.payload.round, 1, '回执应回带 round');
  assert.strictEqual(result.payload.ok, true);
  assert.strictEqual(result.payload.written, 2);
  assert.strictEqual(result.payload.failed, 0);
  assert.strictEqual(result.payload.reason, '');
  assert.deepStrictEqual(result.payload.localRefs, ['mem_1', 'mem_2']);

  const first = store.getItem('mem_1');
  assert.strictEqual(first.projectId, 2);
  assert.strictEqual(first.kind, 'decision');
  assert.strictEqual(first.title, '标题 1');
  assert.strictEqual(first.summary, '摘要 1');
  assert.deepStrictEqual(JSON.parse(first.rawJson), serverItem(1));
  assert.strictEqual(store.getItem('mem_2').kind, 'artifact');
  assert.strictEqual(store.stats().items, 2);

  // --- 重复 local_ref：覆盖同一条，不新增行 ---
  const overwrite = handleMemoryPersist(store, {
    items: [serverItem(1, { title: '覆盖后的标题', summary: '覆盖后的摘要', kind: 'fact' })],
  });
  assert.strictEqual(overwrite.payload.written, 1);
  assert.strictEqual(store.getItem('mem_1').title, '覆盖后的标题');
  assert.strictEqual(store.getItem('mem_1').summary, '覆盖后的摘要');
  assert.strictEqual(store.getItem('mem_1').kind, 'fact');
  assert.strictEqual(store.stats().items, 2, '重复 local_ref 不应增加行数');

  // --- camelCase 输入也兼容 ---
  const camel = persistItems(store, {
    items: [{ localRef: 'mem_3', projectId: 9, kind: 'constraint', title: 't', summary: 's' }],
  });
  assert.strictEqual(camel[0].ok, true);
  assert.strictEqual(store.getItem('mem_3').projectId, 9);

  // --- 缺少 local_ref：该条失败，但不抛错 ---
  const missing = handleMemoryPersist(store, {
    items: [serverItem(4), { title: '没有引用', summary: 'x' }],
  });
  assert.strictEqual(missing.payload.ok, false);
  assert.strictEqual(missing.payload.written, 1);
  assert.strictEqual(missing.payload.failed, 1);
  assert.strictEqual(missing.payload.reason, 'partial_write_failed');

  // --- 空 payload：返回 ok，written 0 ---
  const empty = handleMemoryPersist(store, {});
  assert.deepStrictEqual(
    { ok: empty.payload.ok, written: empty.payload.written, total: empty.payload.total },
    { ok: true, written: 0, total: 0 }
  );

  // --- 云端删除：删除本机明细 + 指定任务的原文/摘要，返回 memory.purged ---
  store.recordTranscript({ taskId: 3, stepId: 9, content: '步骤原文' });
  store.recordSummary({ taskId: 3, stepId: 9, summary: '步骤摘要', localRef: 'mem_9' });
  assert.ok(store.getTranscript(3, 9));
  assert.strictEqual(store.listSummaries(3).length, 1);

  const purge = handleMemoryPurge(store, {
    items: [{ localRef: 'mem_1' }],
    purgeTaskIds: [3],
  });
  assert.strictEqual(purge.type, 'memory.purged');
  assert.strictEqual(purge.payload.ok, true);
  assert.deepStrictEqual(purge.payload.localRefs, ['mem_1']);
  assert.deepStrictEqual(purge.payload.taskIds, [3]);
  assert.strictEqual(store.getItem('mem_1'), null);
  assert.strictEqual(store.getTranscript(3, 9), null);
  assert.deepStrictEqual(store.listSummaries(3), []);
  // 幂等：再次删除同一条不抛错
  assert.strictEqual(handleMemoryPurge(store, { items: [{ localRef: 'mem_1' }] }).payload.ok, true);
  store.close();

  // --- 本地库不可用：降级为 memory.persisted(ok=false)，绝不抛错 ---
  const blockedHome = path.join(makeTemp('agent-sidecar-persist-blocked-'), 'not-a-dir');
  fs.writeFileSync(blockedHome, 'file');
  const broken = openStore({ homeDir: blockedHome });
  assert.strictEqual(broken.available, false);
  const degraded = handleMemoryPersist(broken, { taskId: 5, items: [serverItem(5)] });
  assert.strictEqual(degraded.type, 'memory.persisted');
  assert.strictEqual(degraded.payload.taskId, 5);
  assert.strictEqual(degraded.payload.ok, false);
  assert.strictEqual(degraded.payload.written, 0);
  assert.strictEqual(degraded.payload.failed, 1);
  assert.strictEqual(degraded.payload.reason, 'local_store_unavailable');
  broken.close();

  console.log('persist.test ok');
} finally {
  for (const dir of tempDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* ignore */ }
  }
}
