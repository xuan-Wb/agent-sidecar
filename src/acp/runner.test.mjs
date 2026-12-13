import assert from 'node:assert';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  launchSpec, permissionTitle, permissionPreview, selectPermissionOption, killProcessTree,
} from './runner.mjs';

// 本机没有 claude 时跳过 Claude 断言（其他机器有则必须通过）
try {
  const claude = launchSpec('claude');
  assert.ok(claude.args[0].includes('claude-agent-acp'));
  assert.strictEqual(claude.env.CLAUDE_AGENT_ACP_PROTOCOL, 'v1');
  assert.ok(claude.env.CLAUDE_CODE_EXECUTABLE);
} catch (err) {
  if (!/未找到 claude/.test(err.message)) throw err;
  console.log('runner.test: 本机没有 claude，跳过 Claude 启动断言');
}

// 本机没有 DSH 时跳过 DeepSeek 断言（CI 通常没有安装 DSH）。
try {
  const deepseek = launchSpec('deepseek');
  assert.ok(deepseek.args.includes('--profile'));
  assert.ok(deepseek.args.includes('acp'));
} catch (err) {
  if (!/未检测到 DeepSeek Harness/.test(err.message)) throw err;
  console.log('runner.test: 本机没有 DSH，跳过 DeepSeek 启动断言');
}

assert.throws(() => launchSpec('unknown'), /不支持/);

{
  const params = {
    toolCall: {
      title: 'Run command',
      rawInput: { command: 'npm test', file_path: 'D:/secret/a.js', extra: 'x' },
    },
    options: [
      { optionId: 'a', kind: 'allow_once', name: '允许一次' },
      { optionId: 'b', kind: 'reject_once', name: '拒绝' },
    ],
  };
  assert.strictEqual(permissionTitle(params), 'Run command');
  const preview = permissionPreview(params);
  assert.ok(preview.includes('command: npm test'));
  assert.ok(preview.includes('file_path: D:/secret/a.js'));
  assert.ok(!preview.includes('extra'));

  assert.strictEqual(selectPermissionOption(params, { optionId: 'b' }).optionId, 'b');
  assert.strictEqual(selectPermissionOption(params, { optionId: 'nope' }).optionId, 'a');
  assert.strictEqual(selectPermissionOption({ options: [] }, {}), null);
}

// Windows 进程树：父进程存活时 taskkill /T；父进程已退出时按 ParentProcessId 清理孙进程。
if (process.platform === 'win32' && process.env.CI !== 'true') {
  const parent = spawn(process.execPath, ['-e', `
    const { spawn } = require('child_process');
    const c = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
    console.log(c.pid);
    setInterval(()=>{},1000);
  `], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  let grandPid = 0;
  try {
    grandPid = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('等待孙进程超时')), 5000);
      parent.stdout.once('data', (data) => {
        clearTimeout(timer);
        resolve(Number(String(data).trim()));
      });
    });
    assert.ok(grandPid > 0);
    killProcessTree(parent.pid);
    // taskkill/WMI 在慢机器上可能需要几秒；轮询等待，避免固定 1.5s 的偶发失败。
    let grandAlive = true;
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline) {
      try { process.kill(grandPid, 0); } catch { grandAlive = false; break; }
      await sleep(200);
    }
    assert.strictEqual(grandAlive, false, '孙进程必须被清理');
  } finally {
    try { parent.kill(); } catch { /* ignore */ }
    if (grandPid) { try { process.kill(grandPid); } catch { /* ignore */ } }
  }
} else if (process.platform === 'win32' && process.env.CI === 'true') {
  console.log('runner.test: CI 环境跳过 Windows 进程树断言（请本地运行）');
}

console.log('runner.test ok');
