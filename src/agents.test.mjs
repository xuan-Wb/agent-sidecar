import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildAgentCard,
  buildCmdInvocation,
  detectAgents,
  detectCodex,
  detectCopilot,
  detectCursor,
  detectGemini,
  detectQwen,
  dshCliPath,
  dshLaunchSpec,
  listSkillNames,
  normalizeCapabilities,
  parseCodeBuddyLoginState,
  parseCodeBuddyModelConfig,
  parseCodexModelConfig,
  parseMcpServerNames,
  runCommand,
  agentEnv,
  selectBinaryPath,
} from './agents.mjs';

const card = buildAgentCard({
  agentKey: 'claude',
  agentType: 'claude-code',
  version: '2.1.222',
  auth: { mode: 'subscription', source: 'cli' },
  model: { modelId: 'deepseek-v4-flash' },
});

assert.strictEqual(card.agentKey, 'claude');
assert.strictEqual(card.status, 'online');
assert.strictEqual(card.capabilities.chat, true);
assert.ok(!JSON.stringify(card).toLowerCase().includes('token'));

// buildAgentCard defaults
const defaults = buildAgentCard({ agentKey: 'demo', agentType: 'demo-agent' });
assert.deepStrictEqual(defaults.auth, { mode: 'unknown', source: 'unknown' });
assert.deepStrictEqual(defaults.model, {});
assert.strictEqual(defaults.version, '');
assert.ok(!Number.isNaN(Date.parse(defaults.reportedAt)));
assert.ok(!Number.isNaN(new Date(defaults.reportedAt).getTime()));

// capabilities overrides merge with defaults
const merged = buildAgentCard({
  agentKey: 'demo',
  agentType: 'demo-agent',
  capabilities: { chat: false, extra: true },
});
assert.strictEqual(merged.capabilities.chat, false);
assert.strictEqual(merged.capabilities.stream, true);
assert.strictEqual(merged.capabilities.edit, true);
// capabilities 统一走 normalizeCapabilities，未知字段不再透传
assert.strictEqual(merged.capabilities.extra, undefined);

// selectBinaryPath: Windows `where` ordering (shim -> .cmd -> .exe)
assert.strictEqual(
  selectBinaryPath(['C:\\tools\\claude', 'C:\\tools\\claude.cmd', 'C:\\tools\\claude.exe']),
  'C:\\tools\\claude.exe'
);
assert.strictEqual(
  selectBinaryPath(['C:\\tools\\claude', 'C:\\tools\\claude.cmd']),
  'C:\\tools\\claude.cmd'
);
assert.strictEqual(
  selectBinaryPath(['C:\\tools\\claude', 'C:\\tools\\claude.BAT']),
  'C:\\tools\\claude.BAT'
);
assert.strictEqual(
  selectBinaryPath(['  C:\\tools\\claude  ', '', '   ']),
  'C:\\tools\\claude'
);
assert.strictEqual(selectBinaryPath([]), null);
assert.strictEqual(selectBinaryPath(['', '  ']), null);

// buildCmdInvocation: double-outer-quote pattern for cmd /s /c
assert.strictEqual(
  buildCmdInvocation('C:\\fake npm bin\\claude.cmd', ['--version']),
  '""C:\\fake npm bin\\claude.cmd" --version"'
);
assert.strictEqual(
  buildCmdInvocation('C:\\fake bin\\tool.cmd', ['auth', 'status', '--name', 'a b']),
  '""C:\\fake bin\\tool.cmd" auth status --name "a b""'
);

// runCommand executes .cmd wrappers whose path contains spaces
if (process.platform === 'win32') {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sidecar test '));
  try {
    const cmdPath = path.join(tmpDir, 'claude.cmd');
    fs.writeFileSync(cmdPath, '@echo off\r\necho 3.4.5\r\n', 'utf8');
    const output = runCommand(cmdPath, ['--version'], { encoding: 'utf8', timeout: 15000 });
    assert.ok(output.includes('3.4.5'), `expected 3.4.5 in output, got: ${output}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

const detected = detectAgents();
assert.ok(Array.isArray(detected));
for (const agent of detected) {
  assert.ok(agent.agentKey);
  assert.ok(agent.agentType);
}

// Privacy invariant on the real detection result
assert.ok(!JSON.stringify(detected).toLowerCase().includes('token'));

{
  const caps = normalizeCapabilities('claude', {});
  assert.ok(caps.taskTypes.includes('research'));
  assert.ok(caps.tools.includes('bash'));
  assert.strictEqual(caps.limits.maxParallel, 1);
  assert.strictEqual(caps.permissionMode, undefined);
}

// 新 Agent：CLI 自动批准标记、ACP Agent 不标记；displayName 来自 profile。
{
  assert.strictEqual(normalizeCapabilities('codex', {}).permissionMode, 'auto');
  assert.strictEqual(normalizeCapabilities('codebuddy', {}).permissionMode, 'auto');
  assert.strictEqual(normalizeCapabilities('cursor', {}).permissionMode, undefined);
  assert.strictEqual(normalizeCapabilities('opencode', {}).permissionMode, undefined);
  assert.strictEqual(normalizeCapabilities('gemini', {}).permissionMode, undefined);
  assert.strictEqual(normalizeCapabilities('qwen', {}).permissionMode, undefined);
  assert.strictEqual(normalizeCapabilities('copilot', {}).permissionMode, 'auto');
  const codexCard = buildAgentCard({ agentKey: 'codex', agentType: 'codex-cli' });
  assert.strictEqual(codexCard.displayName, 'OpenAI Codex');
  assert.ok(!JSON.stringify(codexCard).toLowerCase().includes('token'));
}

// 二进制检测依赖可注入，未安装真实 CLI 时也能验证卡片字段。
{
  const codex = detectCodex({}, {
    findBinary: () => 'C:\\fake\\codex.exe',
    safeVersion: () => '0.170.0',
  });
  assert.strictEqual(codex.agentKey, 'codex');
  assert.strictEqual(codex.agentType, 'codex-cli');
  assert.strictEqual(codex.displayName, 'OpenAI Codex');
  assert.strictEqual(codex.version, '0.170.0');
  assert.strictEqual(codex.capabilities.permissionMode, 'auto');

  const cursor = detectCursor({}, {
    findBinary: () => 'C:\\fake\\cursor-agent.exe',
    safeVersion: () => '2026.10.22',
  });
  assert.strictEqual(cursor.agentType, 'cursor-cli');
  assert.strictEqual(cursor.capabilities.permissionMode, undefined);

  const gemini = detectGemini({}, {
    findBinary: () => 'C:\\fake\\gemini.exe',
    safeVersion: () => '0.70.0',
  });
  assert.strictEqual(gemini.agentType, 'gemini-cli');
  assert.strictEqual(gemini.displayName, 'Gemini CLI');

  const qwen = detectQwen({}, {
    findBinary: () => 'C:\\fake\\qwen.exe',
    safeVersion: () => '0.28.3',
  });
  assert.strictEqual(qwen.agentType, 'qwen-code');

  const copilot = detectCopilot({}, {
    findBinaries: () => ['C:\\fake\\copilot.exe'],
    validateCopilot: () => true,
    safeVersion: () => '1.0.114',
  });
  assert.strictEqual(copilot.agentType, 'copilot-cli');
  assert.strictEqual(copilot.capabilities.permissionMode, 'auto');

  assert.strictEqual(detectCodex({}, { findBinary: () => null }), null);
}

{
  const caps = normalizeCapabilities('deepseek', {
    taskTypes: [' Research ', 'research', 'DATA', ''],
    skills: ['react', 'React', 'node'],
    limits: { maxParallel: 99 },
  });
  assert.deepStrictEqual(caps.taskTypes, ['research', 'data']);
  assert.deepStrictEqual(caps.skills, ['react', 'node']);
  assert.strictEqual(caps.limits.maxParallel, 8);
}

// DSH 必须用用户安装的桌面端 + 它自己的运行时启动（本应用 Electron 不在白名单内）。
{
  const install = path.join(os.tmpdir(), 'DeepSeek Harness');
  const spec = dshLaunchSpec(install);
  assert.strictEqual(spec.command, path.join(install, 'DeepSeek Harness.exe'));
  assert.deepStrictEqual(spec.args, ['--expose-internals', dshCliPath(install), '--profile', 'acp']);
  assert.strictEqual(spec.env.ELECTRON_RUN_AS_NODE, '1');
  assert.ok(dshCliPath(install).includes(path.join('resources', 'app.asar')));
}

// Agent 子进程环境不能带设备 token / Sidecar 控制变量。
{
  process.env.SIDECAR_DEVICE_TOKEN = 'secret-token';
  process.env.SIDECAR_HOME = 'C:/secret-home';
  process.env.SIDECAR_PERMISSION_MODE = 'auto';
  process.env.KEEP_ME = 'keep';
  try {
    const env = agentEnv({ CLAUDE_AGENT_ACP_PROTOCOL: 'v1' });
    assert.strictEqual(env.SIDECAR_DEVICE_TOKEN, undefined);
    assert.strictEqual(env.SIDECAR_HOME, undefined);
    assert.strictEqual(env.SIDECAR_PERMISSION_MODE, undefined);
    assert.strictEqual(env.KEEP_ME, 'keep', '普通环境变量必须保留');
    assert.strictEqual(env.CLAUDE_AGENT_ACP_PROTOCOL, 'v1');
  } finally {
    delete process.env.SIDECAR_DEVICE_TOKEN;
    delete process.env.SIDECAR_HOME;
    delete process.env.SIDECAR_PERMISSION_MODE;
    delete process.env.KEEP_ME;
  }
}

// Codex 模型只从 config.toml 读取 model / model_provider，不读取其他字段。
assert.deepStrictEqual(
  parseCodexModelConfig('model = "gpt-5.6-terra"\nmodel_provider = "custom"\n'),
  { modelId: 'gpt-5.6-terra', provider: 'custom' },
);
assert.deepStrictEqual(parseCodexModelConfig('model = "gpt-5.6-terra"\n'), { modelId: 'gpt-5.6-terra' });
assert.deepStrictEqual(parseCodexModelConfig(''), {});
assert.deepStrictEqual(parseCodexModelConfig(null), {});

// CodeBuddy 模型来自 settings.json；登录标记只判断 localStorage 里的 userId 是否存在。
assert.deepStrictEqual(parseCodeBuddyModelConfig('{"model":"hy4flash-free","reasoningEffort":"high"}'), { modelId: 'hy4flash-free' });
assert.deepStrictEqual(parseCodeBuddyModelConfig('{"model":""}'), {});
assert.deepStrictEqual(parseCodeBuddyModelConfig('not json'), {});
assert.strictEqual(parseCodeBuddyLoginState('{"0":{"userId":"abc"}}'), true);
assert.strictEqual(parseCodeBuddyLoginState('{"0":{"userId":""}}'), false);
assert.strictEqual(parseCodeBuddyLoginState('{"0":{}}'), false);
assert.strictEqual(parseCodeBuddyLoginState('not json'), false);

// 插件/skill 只读发现：只认带 SKILL.md 的目录；MCP 只取服务器名。
assert.deepStrictEqual(
  parseMcpServerNames('[mcp_servers.node_repl]\n[mcp_servers.node_repl.env]\nkey = "x"\n'),
  ['node_repl'],
);
assert.deepStrictEqual(parseMcpServerNames(''), []);
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skills-'));
  try {
    fs.mkdirSync(path.join(dir, 'alpha'));
    fs.writeFileSync(path.join(dir, 'alpha', 'SKILL.md'), 'x', 'utf8');
    fs.mkdirSync(path.join(dir, 'beta'));
    assert.deepStrictEqual(listSkillNames(dir), ['alpha']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
assert.deepStrictEqual(listSkillNames(path.join(os.tmpdir(), 'missing-skills-dir')), []);

console.log(`agents.test ok (detected: ${detected.map((a) => a.agentKey).join(', ') || 'none'})`);
