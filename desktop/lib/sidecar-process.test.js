'use strict';

const assert = require('node:assert');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  buildSidecarEnv, buildSidecarArgs, backoffDelay, createSidecarProcess,
} = require('./sidecar-process');

// 环境契约
const env = buildSidecarEnv({
  serverUrl: 'https://x',
  token: 't',
  deviceId: 12,
  deviceName: '我的笔记本',
  sidecarHome: 'C:/data',
  baseEnv: { A: '1' },
});
assert.strictEqual(env.A, '1');
assert.strictEqual(env.ELECTRON_RUN_AS_NODE, '1');
assert.strictEqual(env.SIDECAR_SERVER_URL, 'https://x');
assert.strictEqual(env.SIDECAR_DEVICE_TOKEN, 't');
assert.strictEqual(env.SIDECAR_DEVICE_ID, '12');
assert.strictEqual(env.SIDECAR_DEVICE_NAME, '我的笔记本');
assert.strictEqual(env.SIDECAR_HOME, 'C:/data');
assert.strictEqual(env.SIDECAR_PERMISSION_MODE, 'ask');

// 拉起 Sidecar 必须显式带 run；否则 main.mjs 会 usage + exit 2。
assert.deepStrictEqual(
  buildSidecarArgs('C:/app/resources/sidecar/src/main.mjs'),
  ['C:/app/resources/sidecar/src/main.mjs', 'run'],
);

// 未配对时可选项不写入环境变量。
const minimalEnv = buildSidecarEnv({
  serverUrl: 'https://x', token: 't', sidecarHome: 'C:/data', baseEnv: {},
});
assert.ok(!('SIDECAR_DEVICE_ID' in minimalEnv));
assert.ok(!('SIDECAR_DEVICE_NAME' in minimalEnv));

// 1s → 30s 指数退避
assert.strictEqual(backoffDelay(0), 1000);
assert.strictEqual(backoffDelay(1), 2000);
assert.strictEqual(backoffDelay(2), 4000);
assert.strictEqual(backoffDelay(4), 16000);
assert.strictEqual(backoffDelay(5), 30000);
assert.strictEqual(backoffDelay(99), 30000);

function fakeLogger() {
  const lines = { info: [], error: [] };
  return {
    lines,
    info: (line) => lines.info.push(String(line)),
    error: (line) => lines.error.push(String(line)),
  };
}

async function waitFor(predicate, timeout = 8000, interval = 25) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeout) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  throw new Error('等待条件超时');
}

function isPidAlive(pid) {
  try {
    const out = execFileSync(
      'tasklist',
      ['/FI', `PID eq ${pid}`, '/NH', '/FO', 'CSV'],
      { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    return new RegExp(`(^|,)"${pid}"(,|$)`).test(out);
  } catch {
    return false;
  }
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-sidecar-process-'));
const device = { serverUrl: 'https://x', token: 'token-not-in-argv', sidecarHome: dir };
const active = new Set();
const spawnedPids = new Set();

(async () => {
  try {
    // 未配对时不启动
    {
      const statuses = [];
      const proc = createSidecarProcess({
        entry: path.join(dir, 'missing.js'),
        logger: fakeLogger(),
        getDevice: () => null,
        onStatus: (status) => statuses.push(status),
      });
      assert.strictEqual(proc.start(), false);
      assert.strictEqual(statuses.at(-1).state, 'unpaired');
      assert.strictEqual(proc.isRunning(), false);
    }

    // 崩溃后按退避重启；用户 stop 后不再重启
    {
      const entry = path.join(dir, 'crash.js');
      fs.writeFileSync(entry, "console.log('fixture crash'); process.exit(7);\n");
      const statuses = [];
      const logger = fakeLogger();
      const proc = createSidecarProcess({
        entry,
        logger,
        getDevice: () => device,
        onStatus: (status) => statuses.push(status),
      });
      active.add(proc);

      assert.strictEqual(proc.start(), true);
      await waitFor(() => statuses.filter((status) => status.state === 'starting').length >= 2);

      const crashed = statuses.find((status) => status.state === 'crashed');
      assert.ok(crashed, '应上报 crashed');
      assert.strictEqual(crashed.code, 7);
      assert.strictEqual(crashed.retryInMs, 1000, '第一次崩溃应 1s 后重试');
      assert.ok(logger.lines.error.some((line) => line.includes('1000ms 后重启')));

      await proc.stop();
      assert.strictEqual(statuses.at(-1).state, 'stopped');
      assert.strictEqual(proc.isRunning(), false);

      const count = statuses.length;
      await new Promise((resolve) => setTimeout(resolve, 1300));
      assert.strictEqual(statuses.length, count, '主动停止后不应再重启');
    }

    // 正常进程可停止，且 stop 在 3s 宽限内完成
    {
      const entry = path.join(dir, 'alive.js');
      fs.writeFileSync(entry, 'setInterval(() => {}, 1000);\n');
      const statuses = [];
      const logger = fakeLogger();
      const proc = createSidecarProcess({
        entry,
        logger,
        getDevice: () => device,
        onStatus: (status) => statuses.push(status),
      });
      active.add(proc);

      assert.strictEqual(proc.start(), true);
      await waitFor(() => proc.isRunning() && proc.pid);
      assert.ok(proc.pid > 0);

      const startedAt = Date.now();
      await proc.stop();
      assert.ok(Date.now() - startedAt < 4500, 'stop 不应卡住');
      assert.strictEqual(proc.isRunning(), false);
      assert.strictEqual(statuses.at(-1).state, 'stopped');
    }

    // Windows: stop() 必须在父进程存活时 taskkill /T，带走 detached 孙进程
    // 和 cmd.exe /c node 孙进程。
    if (process.platform === 'win32' && process.env.CI === 'true') {
      console.log('sidecar-process.test: CI 环境跳过 Windows 进程树断言（请本地运行）');
    }
    if (process.platform === 'win32' && process.env.CI !== 'true') {
      const keepAlive = path.join(dir, 'keep-alive.js');
      fs.writeFileSync(keepAlive, [
        "'use strict';",
        "const fs = require('node:fs');",
        'const out = process.argv[2];',
        'if (out) fs.writeFileSync(out, String(process.pid));',
        'setInterval(() => {}, 1000);',
      ].join('\n'));

      const detachedPidFile = path.join(dir, 'detached.pid');
      const cmdPidFile = path.join(dir, 'cmd.pid');
      const cmdNodePidFile = path.join(dir, 'cmd-node.pid');
      const treeEntry = path.join(dir, 'tree-parent.js');
      fs.writeFileSync(treeEntry, `
'use strict';
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const keep = ${JSON.stringify(keepAlive)};
const detachedPidFile = ${JSON.stringify(detachedPidFile)};
const cmdPidFile = ${JSON.stringify(cmdPidFile)};
const cmdNodePidFile = ${JSON.stringify(cmdNodePidFile)};
const detached = spawn(process.execPath, [keep, detachedPidFile], { detached: true, stdio: 'ignore' });
detached.unref();
const command = '""' + process.execPath + '" "' + keep + '" "' + cmdNodePidFile + '""';
const cmd = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', command], {
  stdio: 'ignore',
  windowsHide: true,
  windowsVerbatimArguments: true,
});
fs.writeFileSync(cmdPidFile, String(cmd.pid));
setInterval(() => {}, 1000);
`);

      const statuses = [];
      const proc = createSidecarProcess({
        entry: treeEntry,
        logger: fakeLogger(),
        getDevice: () => device,
        onStatus: (status) => statuses.push(status),
      });
      active.add(proc);

      assert.strictEqual(proc.start(), true);
      await waitFor(() => proc.isRunning() && proc.pid);
      await waitFor(
        () => fs.existsSync(detachedPidFile)
          && fs.existsSync(cmdPidFile)
          && fs.existsSync(cmdNodePidFile),
        8000,
      );

      const pids = [
        Number(fs.readFileSync(detachedPidFile, 'utf8')),
        Number(fs.readFileSync(cmdPidFile, 'utf8')),
        Number(fs.readFileSync(cmdNodePidFile, 'utf8')),
      ];
      assert.ok(pids.every((pid) => Number.isInteger(pid) && pid > 0), `孙进程 PID 无效：${pids}`);
      pids.forEach((pid) => spawnedPids.add(pid));
      // 中间 cmd.exe 可能在启动 node 后很快退出；只要还有孙进程存活，
      // 后面的“停止后全部清理”断言仍然有意义。
      assert.ok(pids.some((pid) => isPidAlive(pid)), `至少应有一个孙进程存活：${pids}`);

      await proc.stop();
      await waitFor(() => pids.every((pid) => !isPidAlive(pid)), 6000);
      for (const pid of pids) assert.ok(!isPidAlive(pid), `进程树残留 PID：${pid}`);
      console.log('win32 tree kill ok');
    }
  } finally {
    for (const proc of active) {
      await proc.stop().catch(() => {});
    }
    if (process.platform === 'win32') {
      for (const pid of spawnedPids) {
        if (!isPidAlive(pid)) continue;
        try {
          execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
            stdio: 'ignore',
            windowsHide: true,
            timeout: 5000,
          });
        } catch {}
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log('sidecar-process.test ok');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
