import assert from 'node:assert';
import { resumeArgsFor } from './cli.mjs';
import { getAgentProfile } from './registry.mjs';

// Codex：exec resume <thread-id>，保留 JSON/工作区参数。
{
  const profile = getAgentProfile('codex');
  const variants = resumeArgsFor(profile, 'thread-123');
  assert.ok(variants.length >= 2, 'Codex resume 需要参数兜底');
  assert.deepStrictEqual(variants[0].slice(0, 4), ['exec', 'resume', 'thread-123', '--json']);
  assert.ok(variants[0].includes('-c'));
  assert.ok(variants[0].some((arg) => arg.startsWith('sandbox_mode=')));
  assert.ok(variants[0].includes('-'), 'prompt 必须走 stdin');
  assert.ok(!variants.flat().join(' ').includes('{sessionId}'), '占位符必须替换');
}

// CodeBuddy：--resume <session-id> + stream-json。
{
  const profile = getAgentProfile('codebuddy');
  const [args] = resumeArgsFor(profile, 'session-abc');
  assert.ok(args.includes('--resume'));
  assert.ok(args.includes('session-abc'));
  assert.ok(args.includes('stream-json'));
  assert.ok(args.includes('-p'));
}

// 不支持 resume 的 Agent 返回空模板。
{
  assert.deepStrictEqual(resumeArgsFor(getAgentProfile('copilot'), 'x'), []);
  assert.deepStrictEqual(resumeArgsFor(getAgentProfile('claude'), 'x'), []);
  assert.deepStrictEqual(resumeArgsFor(null, 'x'), []);
}

// profile 能力声明齐全：ACP live、CLI resume、Copilot none。
{
  assert.strictEqual(getAgentProfile('claude').reuse.mode, 'live');
  assert.strictEqual(getAgentProfile('deepseek').reuse.mode, 'live');
  assert.strictEqual(getAgentProfile('codex').reuse.mode, 'resume');
  assert.strictEqual(getAgentProfile('codebuddy').reuse.mode, 'resume');
  assert.strictEqual(getAgentProfile('copilot').reuse.mode, 'none');
}

console.log('cli-resume.test ok');
