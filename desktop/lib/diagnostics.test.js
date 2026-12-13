'use strict';

const assert = require('node:assert');
const {
  runVersion,
  collectDiagnostics,
  buildInvocation,
  sanitizeDetail,
} = require('./diagnostics');

function fakeExecFile({ stdout = '', stderr = '', error = null, inspect } = {}) {
  return (command, args, options, callback) => {
    if (inspect) inspect(command, args, options);
    if (error) callback(error, stdout, stderr);
    else callback(null, stdout, stderr);
  };
}

(async () => {
  // 不存在的命令：降级为 available:false，不抛错。
  const missing = await runVersion('definitely-not-a-real-command-xyz', ['--version'], {
    timeoutMs: 2000,
    platform: 'linux',
  });
  assert.strictEqual(missing.available, false);
  assert.strictEqual(missing.version, '');
  assert.ok(missing.error, '缺少 error 信息');

  // 成功：只取第一行、带上 windowsHide 与超时。
  let observed = null;
  const ok = await runVersion('git', ['--version'], {
    platform: 'linux',
    timeoutMs: 1234,
    execFileImpl: fakeExecFile({
      stdout: 'git version 2.43.0.windows.1\r\nsecond line\n',
      inspect: (command, args, options) => { observed = { command, args, options }; },
    }),
  });
  assert.deepStrictEqual(ok, {
    available: true,
    version: 'git version 2.43.0.windows.1',
    error: '',
  });
  assert.strictEqual(observed.command, 'git');
  assert.deepStrictEqual(observed.args, ['--version']);
  assert.strictEqual(observed.options.timeout, 1234);
  assert.strictEqual(observed.options.windowsHide, true);

  // 自定义 env 会透传给子进程（内置 DSH 需要 ELECTRON_RUN_AS_NODE）。
  let observedEnv = null;
  await runVersion('dsh', ['--version'], {
    platform: 'linux',
    env: { ELECTRON_RUN_AS_NODE: '1' },
    execFileImpl: fakeExecFile({
      stdout: 'dsh 0.2.2',
      inspect: (_command, _args, options) => { observedEnv = options.env; },
    }),
  });
  assert.deepStrictEqual(observedEnv, { ELECTRON_RUN_AS_NODE: '1' });

  // 超时/失败：返回错误信息，且信息经过脱敏。
  const home = 'C:\\Users\\alice';
  const failed = await runVersion('claude', ['--version'], {
    platform: 'linux',
    homeDir: home,
    execFileImpl: fakeExecFile({
      error: new Error('Command failed: claude --version'),
      stderr: `spawn error in ${home}\\AppData\\Local token=super-secret-value\nmore`,
    }),
  });
  assert.strictEqual(failed.available, false);
  assert.ok(failed.error.includes('<home>'), `路径未脱敏：${failed.error}`);
  assert.ok(!failed.error.includes('alice'), `用户名泄漏：${failed.error}`);
  assert.ok(!failed.error.includes('super-secret-value'), `token 泄漏：${failed.error}`);
  assert.ok(!failed.error.includes('\n'), '错误信息应为单行');

  // 超时回调也走同一降级路径。
  const timedOut = await runVersion('dsh', ['--version'], {
    platform: 'linux',
    timeoutMs: 50,
    execFileImpl: (command, args, options, callback) => {
      assert.strictEqual(options.timeout, 50);
      const err = new Error('ETIMEDOUT');
      err.killed = true;
      callback(err, '', '');
    },
  });
  assert.strictEqual(timedOut.available, false);

  // Windows 下非 exe 命令交给 cmd.exe；固定参数才允许走 shell。
  assert.deepStrictEqual(buildInvocation('git', ['--version'], 'win32', 'cmd.exe'), {
    command: 'cmd.exe',
    args: ['/d', '/s', '/c', 'git --version'],
    viaShell: true,
  });
  const unsafe = buildInvocation('git', ['--version && whoami'], 'win32', 'cmd.exe');
  assert.strictEqual(unsafe.viaShell, false);
  assert.strictEqual(unsafe.command, 'git');

  // 输出脱敏函数本身
  assert.strictEqual(
    sanitizeDetail(`x ${home}\\a\napi_key=abcdef123456`, { homeDir: home }),
    'x <home>\\a',
  );

  // collectDiagnostics：没有注入 Agent 检测时，只跑 git / Node.js / npm。
  const runtimeCalls = [];
  const runtimeOnly = await collectDiagnostics({
    runVersionImpl: async (command, args) => {
      runtimeCalls.push([command, ...args]);
      if (command === 'git') return { available: true, version: 'git version 2.43.0', error: '' };
      if (command === 'node') return { available: true, version: 'v22.22.2', error: '' };
      return { available: false, version: '', error: 'not found' };
    },
  });
  assert.deepStrictEqual(
    runtimeCalls.slice().sort(),
    [['git', '--version'], ['node', '--version'], ['npm', '--version']].sort(),
  );
  assert.strictEqual(runtimeOnly.git.available, true);
  assert.strictEqual(runtimeOnly.node.version, 'v22.22.2');
  assert.strictEqual(runtimeOnly.npm.available, false);
  assert.deepStrictEqual(runtimeOnly.agents, []);
  assert.ok(runtimeOnly.hints.some((hint) => hint.key === 'npm'));

  // 注入环境检测：Agent 结果原样规范化，和 Sidecar 设备页保持一致。
  const injected = await collectDiagnostics({
    environmentDetector: async () => ({
      runtime: {
        git: { available: true, version: '2.43.0', error: '' },
        node: { available: true, version: 'v22.22.2', error: '' },
        npm: { available: true, version: '10.9.2', error: '' },
      },
      agents: [
        {
          key: 'codex',
          label: 'OpenAI Codex',
          installed: true,
          version: '0.171.0',
          authStatus: 'not_logged_in',
          authHint: '运行 codex login',
          error: '',
        },
        {
          key: 'codebuddy',
          label: '腾讯 CodeBuddy / WorkBuddy',
          installed: false,
          error: '未检测到 CodeBuddy CLI',
          installHint: 'npm i -g @tencent-ai/codebuddy-code',
          docAnchor: 'agent-workbuddy',
        },
      ],
      hints: [{ level: 'warn', key: 'codex', text: 'Codex 未检测到登录' }],
      checkedAt: '2026-11-22T00:00:00.000Z',
    }),
  });
  assert.strictEqual(injected.git.available, true);
  assert.strictEqual(injected.codex, undefined, '旧字段不应再出现在统一结果里');
  assert.strictEqual(injected.agents.length, 2);
  assert.strictEqual(injected.agents[0].available, true);
  assert.strictEqual(injected.agents[0].authStatus, 'not_logged_in');
  assert.strictEqual(injected.agents[0].hint, '运行 codex login');
  assert.strictEqual(injected.agents[1].available, false);
  assert.strictEqual(injected.agents[1].docAnchor, 'agent-workbuddy');
  assert.deepStrictEqual(injected.hints, [{ level: 'warn', key: 'codex', text: 'Codex 未检测到登录' }]);
  assert.strictEqual(injected.checkedAt, '2026-11-22T00:00:00.000Z');

  // 检测器崩溃时仍返回 runtime，并给出可读提示。
  const crashed = await collectDiagnostics({
    environmentDetector: async () => { throw new Error('boom'); },
    runVersionImpl: async () => ({ available: true, version: 'x', error: '' }),
  });
  assert.deepStrictEqual(crashed.agents, []);
  assert.ok(crashed.hints.some((hint) => hint.key === 'detect' && hint.text.includes('boom')));

  // GBK 乱码：cmd.exe 输出的中文要能正确解码。
  const { decodeOutput } = require('./diagnostics');
  assert.strictEqual(decodeOutput(Buffer.from([0xc4, 0xe3, 0xba, 0xc3])), '你好');

  console.log('diagnostics.test ok');
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
