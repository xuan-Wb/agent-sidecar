import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createParser, normalizeUsage } from './jsonl.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name) => fs.readFileSync(path.join(here, 'fixtures', name), 'utf8')
  .split(/\r?\n/)
  .filter(Boolean);

{
  const updates = [];
  const parser = createParser('codexExecJsonl', { onUpdate: (update) => updates.push(update) });
  for (const line of fixture('codex-exec.ndjson')) {
    parser.handle(JSON.parse(line));
  }
  const result = parser.finish({ exitCode: 0 });
  assert.strictEqual(result.terminal, 'completed');
  assert.strictEqual(result.text, '完成了');
  assert.ok(result.toolCalls.some((tool) => tool.title === 'npm test'));
  assert.ok(result.toolCalls.some((tool) => tool.title.includes('src/a.js')));
  assert.deepStrictEqual(result.usage, {
    inputTokens: 123, outputTokens: 45, cacheReadTokens: 20, cacheWriteTokens: 0,
  });
  assert.ok(updates.some((update) => update.type === 'text' && update.text === '完成了'));
  assert.ok(updates.some((update) => update.type === 'tool'));
  assert.ok(updates.some((update) => update.type === 'usage'));
}

{
  const updates = [];
  const parser = createParser('codebuddyStreamJson', { onUpdate: (update) => updates.push(update) });
  for (const line of fixture('codebuddy-stream-json.ndjson')) {
    parser.handle(JSON.parse(line));
  }
  const result = parser.finish({ exitCode: 0, requireResult: true });
  assert.strictEqual(result.terminal, 'completed');
  assert.ok(result.text.includes('先看 README'));
  assert.ok(result.text.includes('整理完成'));
  assert.ok(result.toolCalls.some((tool) => tool.title.includes('Read')));
  assert.deepStrictEqual(result.usage, {
    inputTokens: 80, outputTokens: 12, cacheReadTokens: 0, cacheWriteTokens: 0,
  });
  assert.ok(updates.some((update) => update.type === 'text'));
}

{
  const updates = [];
  const parser = createParser('copilotJsonl', { onUpdate: (update) => updates.push(update) });
  for (const line of fixture('copilot-jsonl.ndjson')) {
    parser.handle(JSON.parse(line));
  }
  const result = parser.finish({ exitCode: 0 });
  assert.strictEqual(result.terminal, 'completed');
  assert.ok(result.text.includes('我先看 README'));
  assert.ok(result.text.includes('整理完成'));
  assert.ok(result.toolCalls.some((tool) => tool.title.includes('read_file')));
  assert.deepStrictEqual(result.usage, {
    inputTokens: 50, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0,
  });
  assert.ok(updates.some((update) => update.type === 'text'));
  assert.ok(updates.some((update) => update.type === 'usage'));
}

{
  const parser = createParser('copilotJsonl');
  parser.handle({
    type: 'result',
    data: { success: false, error: { message: '登录已过期' } },
  });
  const result = parser.finish({ exitCode: 0 });
  assert.strictEqual(result.terminal, 'failed');
  assert.ok(result.error.includes('登录已过期'));
}

{
  const parser = createParser('codebuddyStreamJson');
  parser.handle({
    type: 'result',
    is_error: true,
    errors_info: [{ message: '权限不足' }],
  });
  const result = parser.finish({ exitCode: 0, requireResult: true });
  assert.strictEqual(result.terminal, 'failed');
  assert.ok(result.error.includes('权限不足'));
}

{
  // 真实 CodeBuddy 未登录时把原因放在 result.errors 数组里。
  const parser = createParser('codebuddyStreamJson');
  parser.handle({
    type: 'result',
    subtype: 'error_during_execution',
    is_error: true,
    errors: ['Authentication required. Please use /login command to sign in to your account'],
  });
  const result = parser.finish({ exitCode: 0, requireResult: true });
  assert.strictEqual(result.terminal, 'failed');
  assert.ok(result.error.includes('Authentication required'));
}

{
  // 未知事件 / 空对象不能崩。
  const parser = createParser('codexExecJsonl');
  assert.doesNotThrow(() => parser.handle({}));
  assert.doesNotThrow(() => parser.handle({ type: 'unknown.event' }));
  assert.strictEqual(parser.finish({ exitCode: 0 }).terminal, 'completed');
}

{
  // 无 terminal 帧时：requireResult 必须失败；普通模式按退出码处理。
  const required = createParser('codebuddyStreamJson');
  const requiredResult = required.finish({ exitCode: 0, requireResult: true });
  assert.strictEqual(requiredResult.terminal, 'failed');
  assert.ok(requiredResult.error.includes('未返回结果'));

  const optional = createParser('codexExecJsonl');
  assert.strictEqual(optional.finish({ exitCode: 0 }).terminal, 'completed');
  const failed = createParser('codexExecJsonl');
  assert.strictEqual(failed.finish({ exitCode: 2 }).terminal, 'failed');
}

{
  // 文本截断只影响本地累计，不重复上报超出部分。
  let textUpdates = 0;
  const parser = createParser('codebuddyStreamJson', {
    maxTextChars: 5,
    onUpdate: (update) => { if (update.type === 'text') textUpdates += 1; },
  });
  parser.handle({ type: 'assistant', message: { content: [{ type: 'text', text: 'abcdef' }] } });
  const result = parser.finish({ exitCode: 0 });
  assert.strictEqual(result.text, 'abcde');
  assert.strictEqual(result.textTruncated, true);
  assert.strictEqual(textUpdates, 1);
}

assert.strictEqual(normalizeUsage(null), null);
assert.deepStrictEqual(normalizeUsage({ prompt_tokens: 1, completion_tokens: 2 }), {
  inputTokens: 1, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0,
});

// C5：CLI resume 需要从事件里拿到 session id。
{
  const codebuddy = createParser('codebuddyStreamJson');
  codebuddy.handle({ type: 'system', session_id: 'cb-session-1' });
  codebuddy.handle({ type: 'assistant', message: { content: [{ type: 'text', text: 'OK' }] } });
  const result = codebuddy.finish({ exitCode: 0 });
  assert.strictEqual(result.sessionId, 'cb-session-1');

  const copilot = createParser('copilotJsonl');
  copilot.handle({ type: 'session.start', data: { sessionId: 'cp-session-1' } });
  copilot.handle({ type: 'result', data: { success: true } });
  assert.strictEqual(copilot.finish({ exitCode: 0 }).sessionId, 'cp-session-1');

  const codex = createParser('codexExecJsonl');
  codex.handle({ type: 'thread.started', thread_id: 'thread-1' });
  assert.strictEqual(codex.finish({ exitCode: 0 }).sessionId, 'thread-1');
}

console.log('adapters/jsonl.test ok');
