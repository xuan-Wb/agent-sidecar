import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { runCliTurn, probeCli } from './cli.mjs';
import { readLines } from './process.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const fakeCli = path.join(here, 'fixtures', 'fake-cli.mjs');
const codexFixture = path.join(here, 'fixtures', 'codex-exec.ndjson');
const codebuddyFixture = path.join(here, 'fixtures', 'codebuddy-stream-json.ndjson');
const copilotFixture = path.join(here, 'fixtures', 'copilot-jsonl.ndjson');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-sidecar-cli-test-'));

function fakeProfile(args, cli = {}) {
  return {
    agentKey: 'fake',
    agentType: 'fake-cli',
    displayName: 'Fake CLI',
    transport: 'cli',
    binaryNames: ['node'],
    cli: {
      parser: 'codexExecJsonl',
      args,
      prompt: 'stdin',
      finishOnTerminal: true,
      requireResult: false,
      probeArgs: ['--version'],
      ...cli,
    },
  };
}

try {
  // 正常成功流：文本、工具、usage 都要回传。
  {
    const updates = [];
    const result = await runCliTurn({
      profile: fakeProfile([fakeCli, codexFixture]),
      cwd: tmpDir,
      prompt: 'hello',
      binary: process.execPath,
      onUpdate: (update) => updates.push(update),
      timeoutMs: 10000,
    });
    assert.strictEqual(result.text, '完成了');
    assert.strictEqual(result.usage.inputTokens, 123);
    assert.ok(result.toolCalls.some((tool) => tool.title === 'npm test'));
    assert.ok(updates.some((update) => update.type === 'text'));
  }

  // 终态帧之后进程不退出：finishOnTerminal 必须立即结束并清理进程。
  {
    const startedAt = Date.now();
    const result = await runCliTurn({
      profile: fakeProfile([fakeCli, codexFixture, 'hang']),
      cwd: tmpDir,
      prompt: 'hello',
      binary: process.execPath,
      timeoutMs: 10000,
    });
    assert.strictEqual(result.text, '完成了');
    assert.ok(Date.now() - startedAt < 5000, '收到终态帧后不应等待进程自行退出');
  }

  // CodeBuddy 成功流（requireResult=true）。
  {
    const result = await runCliTurn({
      profile: fakeProfile([fakeCli, codebuddyFixture], {
        parser: 'codebuddyStreamJson',
        requireResult: true,
      }),
      cwd: tmpDir,
      prompt: 'hello',
      binary: process.execPath,
      timeoutMs: 10000,
    });
    assert.ok(result.text.includes('整理完成'));
    assert.strictEqual(result.usage.inputTokens, 80);
  }

  // GitHub Copilot JSONL 成功流。
  {
    const result = await runCliTurn({
      profile: fakeProfile([fakeCli, copilotFixture], { parser: 'copilotJsonl' }),
      cwd: tmpDir,
      prompt: 'hello',
      binary: process.execPath,
      timeoutMs: 10000,
    });
    assert.ok(result.text.includes('整理完成'));
    assert.strictEqual(result.usage.inputTokens, 50);
    assert.ok(result.toolCalls.some((tool) => tool.title.includes('read_file')));
  }

  // argsVariants：第一组参数被 CLI 拒绝（unknown option）且无输出时，自动尝试下一组。
  {
    const result = await runCliTurn({
      profile: fakeProfile([fakeCli, '-', 'flagfail'], {
        argsVariants: [
          [fakeCli, '-', 'flagfail'],
          [fakeCli, codexFixture, 'success'],
        ],
      }),
      cwd: tmpDir,
      prompt: 'hello',
      binary: process.execPath,
      timeoutMs: 10000,
    });
    assert.strictEqual(result.text, '完成了');
  }

  // 非零退出且没有终态帧：报错并带 stderr 尾。
  await assert.rejects(
    runCliTurn({
      profile: fakeProfile([fakeCli, '-', 'error']),
      cwd: tmpDir,
      prompt: 'hello',
      binary: process.execPath,
      timeoutMs: 10000,
    }),
    /退出码 3|Agent 退出码/,
  );

  // 超时：没有终态帧的挂起进程必须被取消，并与用户取消区分。
  await assert.rejects(
    runCliTurn({
      profile: fakeProfile([fakeCli, '-', 'hang']),
      cwd: tmpDir,
      prompt: 'hello',
      binary: process.execPath,
      timeoutMs: 600,
    }),
    (err) => err.code === 'TIMEOUT',
  );

  // AbortSignal：外部取消同样返回 ABORTED。
  {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 200);
    await assert.rejects(
      runCliTurn({
        profile: fakeProfile([fakeCli, '-', 'hang']),
        cwd: tmpDir,
        prompt: 'hello',
        binary: process.execPath,
        signal: controller.signal,
        timeoutMs: 10000,
      }),
      (err) => err.code === 'ABORTED',
    );
  }

  // 找不到可执行文件：launch 阶段明确报错。
  await assert.rejects(
    runCliTurn({
      profile: {
        ...fakeProfile([]),
        binaryNames: ['definitely-not-installed-agent-sidecar-agent'],
      },
      cwd: tmpDir,
      prompt: 'hello',
      timeoutMs: 10000,
    }),
    /未找到/,
  );

  // probeCli 只跑 --version。
  {
    const ok = await probeCli(fakeProfile([]), { binary: process.execPath, timeoutMs: 10000 });
    assert.strictEqual(ok.ok, true);
    const missing = await probeCli(
      { ...fakeProfile([]), binaryNames: ['definitely-not-installed-agent-sidecar-agent'] },
      { timeoutMs: 10000 },
    );
    assert.strictEqual(missing.ok, false);
  }

  // Windows .cmd 包装脚本（npm 全局命令的常见形态）。
  // 用 %~dp0 在运行时展开路径，避免 .cmd 里写死含中文的仓库绝对路径。
  if (process.platform === 'win32') {
    fs.copyFileSync(fakeCli, path.join(tmpDir, 'fake-cli.mjs'));
    fs.copyFileSync(codexFixture, path.join(tmpDir, 'codex.ndjson'));
    const cmdPath = path.join(tmpDir, 'fake-cli.cmd');
    fs.writeFileSync(
      cmdPath,
      '@echo off\r\nnode "%~dp0fake-cli.mjs" "%~dp0codex.ndjson" success\r\n',
      'utf8',
    );
    const result = await runCliTurn({
      profile: fakeProfile(['ignored']),
      cwd: tmpDir,
      prompt: 'hello',
      binary: cmdPath,
      timeoutMs: 15000,
    });
    assert.strictEqual(result.text, '完成了');
  }

  // readLines：半行、CRLF、最后一行无换行。
  {
    const stream = new PassThrough();
    const lines = [];
    readLines(stream, (line) => lines.push(line));
    stream.write('{"a":1}\r\n{"b":');
    stream.write('2}\nlast');
    stream.end();
    await new Promise((resolve) => stream.on('end', resolve));
    assert.deepStrictEqual(lines, ['{"a":1}', '{"b":2}', 'last']);
  }

  console.log('adapters/cli.test ok');
} finally {
  // Windows 上子进程可能短暂占用临时目录；清理失败不应让测试失败。
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch {}
}

// 测试通过后强制退出，避免残留的 .cmd 包装进程让脚本进程无法结束。
process.exit(0);
