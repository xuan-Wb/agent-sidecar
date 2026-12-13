import assert from 'node:assert';
import { extractPromptUsage, applyUpdate, sessionRefFor } from './pooled-session.mjs';

// 无响应/无 usage。
assert.strictEqual(extractPromptUsage(null), null);
assert.strictEqual(extractPromptUsage({}), null);
assert.strictEqual(extractPromptUsage({ usage: null }), null);

// response.usage：首轮 delta = current。
{
  const usage = extractPromptUsage({
    usage: { inputTokens: 100, outputTokens: 20, cachedReadTokens: 900, cachedWriteTokens: 0 },
  });
  assert.strictEqual(usage.source, 'response.usage');
  assert.deepStrictEqual(usage.current, {
    inputTokens: 100, outputTokens: 20, cacheReadTokens: 900, cacheWriteTokens: 0,
  });
  assert.deepStrictEqual(usage.delta, usage.current);
}

// 第二轮累计值 → delta。
{
  const previous = { inputTokens: 100, outputTokens: 20, cacheReadTokens: 900, cacheWriteTokens: 0 };
  const usage = extractPromptUsage({
    usage: { inputTokens: 150, outputTokens: 35, cachedReadTokens: 1200, cachedWriteTokens: 10 },
  }, previous);
  assert.deepStrictEqual(usage.delta, {
    inputTokens: 50, outputTokens: 15, cacheReadTokens: 300, cacheWriteTokens: 10,
  });
  assert.strictEqual(usage.reset, false);
}

// 累计值变小 → 视为 session 重置，delta 取 current。
{
  const previous = { inputTokens: 500, outputTokens: 50, cacheReadTokens: 1000, cacheWriteTokens: 0 };
  const usage = extractPromptUsage({
    usage: { inputTokens: 100, outputTokens: 10, cachedReadTokens: 0, cacheWriteTokens: 0 },
  }, previous);
  assert.strictEqual(usage.reset, true);
  assert.deepStrictEqual(usage.delta, usage.current);
}

// _meta.quota 兼容。
{
  const usage = extractPromptUsage({
    _meta: { quota: { token_count: { inputTokens: 7, outputTokens: 3, cachedInputTokens: 11 } } },
  });
  assert.strictEqual(usage.source, 'meta.quota');
  assert.strictEqual(usage.current.cacheReadTokens, 11);
}

// 更新映射。
{
  const stats = { text: '', toolCalls: [], usage: null, stopReason: null, textTruncated: false };
  const updates = [];
  const onUpdate = (update) => updates.push(update);
  applyUpdate(stats, {
    sessionUpdate: 'agent_message_chunk',
    content: { text: 'hello' },
  }, onUpdate);
  applyUpdate(stats, {
    sessionUpdate: 'tool_call',
    toolCallId: 't1',
    title: '读取文件',
    kind: 'read',
    status: 'running',
  }, onUpdate);
  applyUpdate(stats, { sessionUpdate: 'usage_update', used: 10, size: 100 }, onUpdate);
  assert.strictEqual(stats.text, 'hello');
  assert.strictEqual(stats.toolCalls.length, 1);
  assert.deepStrictEqual(stats.usage, { sessionUpdate: 'usage_update', used: 10, size: 100 });
  assert.strictEqual(updates.length, 3);
  assert.deepStrictEqual(updates.map((u) => u.type), ['text', 'tool', 'usage']);
}

assert.strictEqual(sessionRefFor('abc').length, 10);
assert.strictEqual(sessionRefFor('abc'), sessionRefFor('abc'));
assert.notStrictEqual(sessionRefFor('abc'), sessionRefFor('abd'));

console.log('pooled-session.test ok');
