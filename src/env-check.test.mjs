import assert from 'node:assert';
import { checkEnvironment, buildHints } from './env-check.mjs';
import { decodeOutput, oneLine } from './decode.mjs';

const profiles = [
  { agentKey: 'codex', agentType: 'codex-cli', displayName: 'OpenAI Codex', binaryNames: ['codex'] },
  { agentKey: 'codebuddy', agentType: 'codebuddy', displayName: '腾讯 CodeBuddy / WorkBuddy', binaryNames: ['codebuddy'] },
  { agentKey: 'deepseek', agentType: 'deepseek-harness', displayName: 'DeepSeek Harness', binaryNames: [] },
];

const runtime = {
  git: { available: true, version: 'git version 2.43.0', error: '' },
  node: { available: true, version: 'v22.22.2', error: '' },
  npm: { available: false, version: '', error: '未安装', hint: '重装 Node.js' },
};

const result = checkEnvironment({
  profiles,
  runtime,
  detect: () => ([
    {
      agentKey: 'codex',
      agentType: 'codex-cli',
      displayName: 'OpenAI Codex',
      version: '0.171.0',
      auth: {
        mode: 'unknown',
        source: 'auth_file',
        status: 'not_logged_in',
        hint: '在终端运行 codex login',
      },
    },
    {
      agentKey: 'codebuddy',
      agentType: 'codebuddy',
      displayName: '腾讯 CodeBuddy / WorkBuddy',
      version: '2.176.0',
      auth: { mode: 'subscription', source: 'config_dir', status: 'logged_in', hint: '' },
    },
  ]),
});

assert.strictEqual(result.agents.length, 3);
assert.strictEqual(result.agents[0].installed, true);
assert.strictEqual(result.agents[0].authStatus, 'not_logged_in');
assert.strictEqual(result.agents[1].authStatus, 'logged_in');
assert.strictEqual(result.agents[1].docAnchor, 'agent-workbuddy');
assert.strictEqual(result.agents[2].installed, false);
assert.strictEqual(result.agents[2].error, '未检测到 DeepSeek Harness 桌面端');
assert.ok(result.agents[2].installHint.includes('DeepSeek'));

const hints = buildHints(result);
assert.ok(hints.some((hint) => hint.key === 'npm' && hint.level === 'warn'));
assert.ok(hints.some((hint) => hint.key === 'codex' && hint.text.includes('codex login')));
assert.ok(hints.some((hint) => hint.key === 'agents' && hint.text.includes('DeepSeek')));

// 检测崩溃时，所有 Agent 标记为未安装，并给出检测失败提示。
const broken = checkEnvironment({
  profiles,
  runtime,
  detect: () => { throw new Error('boom'); },
});
assert.ok(broken.detectionError.includes('boom'));
assert.ok(broken.agents.every((agent) => agent.installed === false));
assert.ok(buildHints(broken).some((hint) => hint.key === 'detect'));

// GBK 乱码解码与单行化。
assert.strictEqual(decodeOutput(Buffer.from([0xc4, 0xe3, 0xba, 0xc3])), '你好');
assert.strictEqual(oneLine('a\n b\nc'), 'a');
assert.strictEqual(oneLine('  '), '');

console.log('env-check.test ok');
