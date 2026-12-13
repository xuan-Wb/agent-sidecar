'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  readWorkspaces, removeWorkspaceEntry, validateWorkspacePath,
  parseWorkspaceAddOutput, buildWorkspaceAddInvocation,
} = require('./workspaces');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-sidecar-workspaces-'));
const home = path.join(root, 'sidecar-home');
const projectDir = path.join(root, 'my-project');
fs.mkdirSync(home, { recursive: true });
fs.mkdirSync(projectDir, { recursive: true });
const file = path.join(home, 'workspaces.json');

try {
  // 文件不存在时返回空数组。
  assert.deepStrictEqual(readWorkspaces(home), []);
  assert.deepStrictEqual(readWorkspaces(''), []);

  // 正常读取：只返回合法的 ws_ 引用，name 缺失时用 basename。
  fs.writeFileSync(file, JSON.stringify({
    workspaces: {
      ws_0123456789abcdef: { path: projectDir, name: 'my-project' },
      ws_fedcba9876543210: { path: projectDir },
      not_a_ref: { path: projectDir, name: 'ignored' },
      ws_aaaaaaaaaaaaaaaa: { name: 'no-path' },
    },
  }));
  const items = readWorkspaces(home);
  assert.strictEqual(items.length, 2);
  assert.deepStrictEqual(items.map((item) => item.ref).sort(), [
    'ws_0123456789abcdef',
    'ws_fedcba9876543210',
  ]);
  const withDefaultName = items.find((item) => item.ref === 'ws_fedcba9876543210');
  assert.strictEqual(withDefaultName.name, 'my-project');
  assert.strictEqual(withDefaultName.path, projectDir);

  // 损坏 / 结构错误时返回空数组，不抛错。
  fs.writeFileSync(file, '{broken');
  assert.deepStrictEqual(readWorkspaces(home), []);
  fs.writeFileSync(file, JSON.stringify({ workspaces: [] }));
  assert.deepStrictEqual(readWorkspaces(home), []);

  // 路径校验：绝对路径 + 存在目录。
  assert.strictEqual(validateWorkspacePath('').ok, false);
  assert.strictEqual(validateWorkspacePath('relative/path').ok, false);
  assert.strictEqual(validateWorkspacePath(path.join(root, 'missing')).ok, false);
  const filePath = path.join(root, 'a-file.txt');
  fs.writeFileSync(filePath, 'x');
  assert.strictEqual(validateWorkspacePath(filePath).ok, false);
  const valid = validateWorkspacePath(projectDir);
  assert.strictEqual(valid.ok, true);
  assert.strictEqual(valid.path, path.resolve(projectDir));

  // CLI 输出解析（兼容中文/英文冒号、CRLF）。
  const parsed = parseWorkspaceAddOutput(
    '工作区已添加：my-project\r\n绑定 ID：ws_0123456789abcdef\r\n',
  );
  assert.deepStrictEqual(parsed, { ref: 'ws_0123456789abcdef', name: 'my-project' });
  assert.deepStrictEqual(
    parseWorkspaceAddOutput('工作区已添加: demo\n绑定 ID: ws_fedcba9876543210'),
    { ref: 'ws_fedcba9876543210', name: 'demo' },
  );
  assert.strictEqual(parseWorkspaceAddOutput('添加工作区失败：目录不存在'), null);

  // workspace add 调用拼装：token 只在 env，argv 中绝不出现。
  const invocation = buildWorkspaceAddInvocation({
    entry: 'C:/app/sidecar/src/main.mjs',
    absolutePath: 'D:\\projects\\my-repo',
    device: {
      serverUrl: 'http://127.0.0.1:3000',
      deviceId: 12,
      deviceName: '我的笔记本',
      token: 'device-secret-token',
    },
    sidecarHome: 'C:/Users/me/AppData/Local/AgentSidecar/sidecar-home',
    baseEnv: { PATH: 'x' },
  });
  assert.deepStrictEqual(invocation.args, [
    'C:/app/sidecar/src/main.mjs', 'workspace', 'add', 'D:\\projects\\my-repo',
  ]);
  assert.ok(!invocation.args.join(' ').includes('device-secret-token'), 'argv 不能包含 token');
  assert.strictEqual(invocation.env.SIDECAR_DEVICE_TOKEN, 'device-secret-token');
  assert.strictEqual(invocation.env.SIDECAR_SERVER_URL, 'http://127.0.0.1:3000');
  assert.strictEqual(invocation.env.SIDECAR_DEVICE_ID, '12');
  assert.strictEqual(invocation.env.SIDECAR_DEVICE_NAME, '我的笔记本');
  assert.strictEqual(invocation.env.ELECTRON_RUN_AS_NODE, '1');
  assert.strictEqual(invocation.env.SIDECAR_HOME, 'C:/Users/me/AppData/Local/AgentSidecar/sidecar-home');
  assert.strictEqual(invocation.env.PATH, 'x');

  // 移除登记：只删 workspaces.json 条目，不动磁盘目录。
  fs.writeFileSync(file, JSON.stringify({
    workspaces: {
      ws_0123456789abcdef: { path: projectDir, name: 'my-project' },
      ws_fedcba9876543210: { path: projectDir, name: 'other' },
    },
    other: { keep: true },
  }));
  const removed = removeWorkspaceEntry(home, 'ws_0123456789abcdef');
  assert.strictEqual(removed.ref, 'ws_0123456789abcdef');
  assert.strictEqual(removed.name, 'my-project');
  const afterRemove = readWorkspaces(home);
  assert.deepStrictEqual(afterRemove.map((item) => item.ref), ['ws_fedcba9876543210']);
  assert.ok(fs.existsSync(projectDir), '不能删除磁盘目录');
  const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepStrictEqual(stored.other, { keep: true }, '不能丢其它配置');
  assert.throws(() => removeWorkspaceEntry(home, 'ws_0123456789abcdef'), /工作区不存在/);
  assert.throws(() => removeWorkspaceEntry(home, 'bad-ref'), /绑定 ID 格式不正确/);
  assert.throws(() => removeWorkspaceEntry('', 'ws_0123456789abcdef'), /本地数据目录不可用/);

  console.log('workspaces.test ok');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
