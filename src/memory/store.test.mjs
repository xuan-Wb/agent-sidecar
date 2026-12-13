import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openStore } from './store.mjs';

const tempDirs = [];

function makeTemp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

try {
  // --- 目录自动创建 + 库路径 ---
  const home = makeTemp('agent-sidecar-mem-');
  const store = openStore({ homeDir: home });
  assert.strictEqual(store.available, true, '空目录应自动创建并成功打开');
  assert.strictEqual(store.dbPath, path.join(home, 'memory', 'memory.db'));
  assert.ok(fs.existsSync(path.dirname(store.dbPath)), 'memory 目录应被创建');
  assert.deepStrictEqual(store.stats(), {
    available: true, transcripts: 0, summaries: 0, items: 0,
  });

  // --- transcript：写入后可读，重复写入按主键覆盖 ---
  assert.strictEqual(store.recordTranscript({
    taskId: 3, stepId: 7, runId: 11, content: '第一次输出',
  }), true);
  let transcript = store.getTranscript(3, 7);
  assert.strictEqual(transcript.content, '第一次输出');
  assert.strictEqual(transcript.runId, 11);

  assert.strictEqual(store.recordTranscript({
    taskId: 3, stepId: 7, runId: 12, content: '第二次输出',
  }), true);
  transcript = store.getTranscript(3, 7);
  assert.strictEqual(transcript.content, '第二次输出', '同 (task, step) 应覆盖');
  assert.strictEqual(transcript.runId, 12);
  assert.strictEqual(store.stats().transcripts, 1, '重复写入不应增加行数');

  // --- summary：同 (task, step, level) 幂等更新 ---
  const id1 = store.recordSummary({
    taskId: 3, stepId: 7, level: 'step', summary: '旧摘要', localRef: 'mem_3_7',
  });
  assert.ok(Number.isInteger(id1) && id1 > 0);
  const id2 = store.recordSummary({
    taskId: 3, stepId: 7, level: 'step', summary: '新摘要', localRef: 'mem_3_7',
  });
  assert.strictEqual(id2, id1, '同键应更新既有的同一行');
  const summaries = store.listSummaries(3);
  assert.strictEqual(summaries.length, 1);
  assert.strictEqual(summaries[0].summary, '新摘要');
  assert.strictEqual(summaries[0].localRef, 'mem_3_7');

  // 任务级摘要 stepId 为 null，也必须幂等
  store.recordSummary({ taskId: 3, level: 'task', summary: '任务摘要', localRef: 'mem_task_3' });
  store.recordSummary({ taskId: 3, level: 'task', summary: '任务摘要 v2', localRef: 'mem_task_3' });
  const taskSummaries = store.listSummaries(3).filter((row) => row.level === 'task');
  assert.strictEqual(taskSummaries.length, 1, '任务级摘要重复写入不应新增');

  // --- item：upsert + getItem ---
  assert.strictEqual(store.upsertItem({
    localRef: 'mem_51',
    projectId: 2,
    kind: 'decision',
    title: '使用 SQLite',
    summary: '本地存原文，云端存摘要',
    rawJson: { evidence: 'src/db.js' },
  }), true);
  let item = store.getItem('mem_51');
  assert.strictEqual(item.projectId, 2);
  assert.strictEqual(item.kind, 'decision');
  assert.deepStrictEqual(JSON.parse(item.rawJson), { evidence: 'src/db.js' });

  store.upsertItem({
    localRef: 'mem_51', projectId: 2, kind: 'fact', title: '更新后的标题', summary: '新摘要', rawJson: '{}',
  });
  item = store.getItem('mem_51');
  assert.strictEqual(item.title, '更新后的标题', '同 local_ref 应覆盖');
  assert.strictEqual(item.kind, 'fact');
  assert.strictEqual(store.stats().items, 1);

  // --- 项目对话本地全量：落盘、lastEventId、按 before 翻页 ---
  assert.strictEqual(store.recordChatMessage({
    eventId: 101, threadTaskId: 55, projectId: 2, role: 'user', content: '第一条',
  }), 101);
  store.recordChatMessage({ eventId: 102, threadTaskId: 55, projectId: 2, role: 'assistant', content: '第二条' });
  store.recordChatMessage({ eventId: 103, threadTaskId: 55, projectId: 2, role: 'user', content: '第三条' });
  assert.strictEqual(store.lastChatEventId(55), 103);

  const page = store.listChatMessages({ threadTaskId: 55, limit: 2 });
  assert.deepStrictEqual(page.messages.map((m) => m.eventId), [102, 103]);
  assert.strictEqual(page.hasMore, true);

  const earlier = store.listChatMessages({ threadTaskId: 55, beforeId: 102, limit: 2 });
  assert.deepStrictEqual(earlier.messages.map((m) => m.eventId), [101]);
  assert.strictEqual(earlier.hasMore, false);
  assert.strictEqual(earlier.messages[0].role, 'user');

  // --- 项目现状历史版本：同版本覆盖，不去重丢历史 ---
  assert.strictEqual(store.recordProjectStateVersion({
    projectId: 2, version: 1, sections: { goal: 'G' }, sourceTaskId: 9,
  }), true);
  assert.strictEqual(store.recordProjectStateVersion({
    projectId: 2, version: 1, sections: { goal: 'G2' }, sourceTaskId: 9,
  }), true);
  store.recordProjectStateVersion({ projectId: 2, version: 2, sections: { goal: 'G3' } });
  const versions = store.listProjectStateVersions(2);
  assert.strictEqual(versions.length, 2);
  assert.strictEqual(versions.find((row) => row.version === 1).sections.goal, 'G2');
  assert.strictEqual(versions.find((row) => row.version === 2).sections.goal, 'G3');

  // --- 删除项目时清本地 ---
  assert.strictEqual(store.purgeProjectChat(55), true);
  assert.strictEqual(store.listChatMessages({ threadTaskId: 55 }).messages.length, 0);
  assert.strictEqual(store.purgeProjectState(2), true);
  assert.strictEqual(store.listProjectStateVersions(2).length, 0);

  // --- 连续 ack：缺口不推进，补齐后一次推进；floor 用于首次基线 ---
  {
    const ackHome = makeTemp('agent-sidecar-ack-');
    const ackStore = openStore({ homeDir: ackHome });
    assert.strictEqual(ackStore.recordChatMessage({
      eventId: 501, floorEventId: 501, threadTaskId: 77,
    }), 501, '首次以 floor-1 为基线，只确认本机已有的连续消息');
    assert.strictEqual(ackStore.recordChatMessage({
      eventId: 503, threadTaskId: 77,
    }), 501, '中间有缺口时不能推进 ack');
    assert.strictEqual(ackStore.recordChatMessage({
      eventId: 502, threadTaskId: 77,
    }), 503, '缺口补齐后一次推进到连续高水位');
    ackStore.close();
  }

  // --- 删除项目：一次性清掉聊天/现状/条目/任务原文与摘要 ---
  {
    const purgeHome = makeTemp('agent-sidecar-purge-');
    const purgeStore = openStore({ homeDir: purgeHome });
    purgeStore.recordTranscript({ taskId: 90, stepId: 1, content: 't' });
    purgeStore.recordSummary({ taskId: 90, level: 'task', summary: 's' });
    purgeStore.upsertItem({
      localRef: 'mem_p', projectId: 9, kind: 'fact', title: 't', summary: 's', rawJson: '{}',
    });
    purgeStore.recordChatMessage({ eventId: 900, threadTaskId: 99, content: 'c' });
    purgeStore.recordProjectStateVersion({ projectId: 9, version: 1, sections: {} });
    assert.strictEqual(purgeStore.purgeProjectData({
      projectId: 9, threadTaskIds: [99], taskIds: [90],
    }), true);
    assert.strictEqual(purgeStore.getTranscript(90, 1), null);
    assert.deepStrictEqual(purgeStore.listSummaries(90), []);
    assert.strictEqual(purgeStore.getItem('mem_p'), null);
    assert.strictEqual(purgeStore.listChatMessages({ threadTaskId: 99 }).messages.length, 0);
    assert.strictEqual(purgeStore.listProjectStateVersions(9).length, 0);
    purgeStore.close();
  }

  // --- 关闭后降级为 no-op ---
  store.close();
  assert.strictEqual(store.recordChatMessage({ eventId: 1, threadTaskId: 1 }), null);
  assert.deepStrictEqual(store.listChatMessages({ threadTaskId: 1 }), { messages: [], hasMore: false });
  assert.strictEqual(store.recordProjectStateVersion({ projectId: 1, version: 1 }), false);
  assert.strictEqual(store.purgeProjectChat(1), false);
  assert.strictEqual(store.recordTranscript({ taskId: 1, stepId: 1, content: 'x' }), false);
  assert.strictEqual(store.recordSummary({ taskId: 1, stepId: 1, level: 'step', summary: 'x' }), null);
  assert.strictEqual(store.upsertItem({
    localRef: 'x', projectId: 1, kind: 'fact', title: 't', summary: 's', rawJson: '{}',
  }), false);
  assert.strictEqual(store.getItem('x'), null);
  assert.strictEqual(store.stats().available, false);

  // --- 数据在 reopen 后仍在 ---
  const reopened = openStore({ homeDir: home });
  assert.strictEqual(reopened.getTranscript(3, 7).content, '第二次输出');
  reopened.close();

  // --- 打不开时整体 no-op，不向调用方抛错 ---
  const blockedHome = path.join(makeTemp('agent-sidecar-mem-blocked-'), 'not-a-dir');
  fs.writeFileSync(blockedHome, 'file');
  const broken = openStore({ homeDir: blockedHome });
  assert.strictEqual(broken.available, false, '路径冲突时应降级');
  assert.strictEqual(broken.recordTranscript({ taskId: 1, stepId: 1, content: 'x' }), false);
  assert.strictEqual(broken.recordSummary({ taskId: 1, stepId: 1, level: 'step', summary: 'x' }), null);
  assert.strictEqual(broken.getTranscript(1, 1), null);
  assert.deepStrictEqual(broken.listSummaries(1), []);
  assert.strictEqual(broken.stats().available, false);
  broken.close();

  console.log('store.test ok');
} finally {
  for (const dir of tempDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* ignore */ }
  }
}
