import assert from 'node:assert';
import {
  AGENT_PROFILES, getAgentProfile, listAgentProfiles, defaultCapabilities,
} from './registry.mjs';

const profiles = listAgentProfiles();
assert.deepStrictEqual(
  profiles.map((profile) => profile.agentKey),
  ['claude', 'deepseek', 'codex', 'codebuddy', 'cursor', 'opencode', 'gemini', 'qwen', 'copilot'],
);

const keys = new Set();
const types = new Set();
for (const profile of profiles) {
  assert.ok(profile.agentKey, 'agentKey 不能为空');
  assert.ok(profile.agentType, `${profile.agentKey} agentType 不能为空`);
  assert.ok(profile.displayName, `${profile.agentKey} displayName 不能为空`);
  assert.ok(!keys.has(profile.agentKey), `agentKey 重复：${profile.agentKey}`);
  assert.ok(!types.has(profile.agentType), `agentType 重复：${profile.agentType}`);
  keys.add(profile.agentKey);
  types.add(profile.agentType);
  assert.ok(['acp', 'cli'].includes(profile.transport));
  if (profile.transport === 'acp') {
    assert.ok(profile.acp, `${profile.agentKey} 缺少 acp 配置`);
  } else {
    assert.ok(profile.cli?.parser, `${profile.agentKey} 缺少 cli.parser`);
    assert.ok(Array.isArray(profile.cli.args), `${profile.agentKey} 缺少 cli.args`);
  }
  const caps = defaultCapabilities(profile.agentKey);
  assert.ok(Array.isArray(caps.taskTypes));
  assert.ok(caps.taskTypes.includes('code'), `${profile.agentKey} 必须能匹配 code 任务`);
}

assert.strictEqual(getAgentProfile('codex').displayName, 'OpenAI Codex');
assert.strictEqual(getAgentProfile('codebuddy').transport, 'cli');
assert.strictEqual(getAgentProfile('cursor').transport, 'acp');
assert.strictEqual(getAgentProfile('opencode').transport, 'acp');
assert.strictEqual(getAgentProfile('gemini').transport, 'acp');
assert.strictEqual(getAgentProfile('qwen').transport, 'acp');
assert.strictEqual(getAgentProfile('copilot').transport, 'cli');
assert.strictEqual(getAgentProfile('gemini').acp.args[0], '--acp');
assert.strictEqual(getAgentProfile('qwen').acp.args[0], '--acp');
assert.ok(getAgentProfile('copilot').cli.argsVariants.length >= 2);
assert.strictEqual(AGENT_PROFILES.codex.capabilities.permissionMode, 'auto');
assert.strictEqual(AGENT_PROFILES.codebuddy.capabilities.permissionMode, 'auto');
assert.strictEqual(AGENT_PROFILES.cursor.capabilities.permissionMode, undefined);

assert.throws(() => getAgentProfile('unknown'), /不支持/);

console.log('adapters/registry.test ok');
