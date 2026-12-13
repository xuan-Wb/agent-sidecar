import assert from 'node:assert';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MAIN_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'main.mjs');

/** 异步跑子进程：测试内的 mock HTTP server 需要事件循环保持可服务。 */
function runNode(args, env) {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, args, { env, encoding: 'utf8' }, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-sidecar-config-'));
process.env.SIDECAR_HOME = home;

const { loadConfig, configPath, workspacesPath, loadWorkspaces, saveWorkspaces } = await import('./config.mjs');
const { addWorkspace, getWorkspace } = await import('./workspace/refs.mjs');

// 无 env、无文件 → null
delete process.env.SIDECAR_SERVER_URL;
delete process.env.SIDECAR_DEVICE_TOKEN;
delete process.env.SIDECAR_DEVICE_ID;
delete process.env.SIDECAR_DEVICE_NAME;
assert.strictEqual(loadConfig(), null);

// 文件配置
fs.writeFileSync(configPath(), JSON.stringify({
  serverUrl: 'https://file.example', token: 'file-token', deviceId: 3,
}));
assert.strictEqual(loadConfig().serverUrl, 'https://file.example');
// 默认直接在工作区执行（不再建 worktree / 任务分支）
assert.strictEqual(loadConfig().workspaceMode, 'direct');

const fileBefore = fs.readFileSync(configPath(), 'utf8');

// env 优先，且不需要 deviceId
process.env.SIDECAR_SERVER_URL = 'https://env.example';
process.env.SIDECAR_DEVICE_TOKEN = 'env-token';
const fromEnv = loadConfig();
assert.strictEqual(fromEnv.serverUrl, 'https://env.example');
assert.strictEqual(fromEnv.token, 'env-token');
assert.strictEqual(fromEnv.fromEnv, true);
assert.strictEqual(fromEnv.deviceId, undefined);
assert.strictEqual(fromEnv.workspaceMode, 'direct');
process.env.SIDECAR_WORKSPACE_MODE = 'worktree';
assert.strictEqual(loadConfig().workspaceMode, 'worktree');
delete process.env.SIDECAR_WORKSPACE_MODE;
// 环境配置不写盘
assert.strictEqual(fs.readFileSync(configPath(), 'utf8'), fileBefore);

// env serverUrl 归一化为 origin（与 CLI pair 对齐）
process.env.SIDECAR_SERVER_URL = 'https://Env.Example/';
assert.strictEqual(loadConfig().serverUrl, 'https://env.example');
process.env.SIDECAR_SERVER_URL = 'https://env.example/path?token=abc';
assert.strictEqual(loadConfig().serverUrl, 'https://env.example');
process.env.SIDECAR_SERVER_URL = 'https://env.example';

// env 可带可选 deviceId / deviceName
process.env.SIDECAR_DEVICE_ID = '42';
process.env.SIDECAR_DEVICE_NAME = 'my-pc';
const withIds = loadConfig();
assert.strictEqual(withIds.deviceId, 42);
assert.strictEqual(withIds.deviceName, 'my-pc');
assert.strictEqual(fs.readFileSync(configPath(), 'utf8'), fileBefore);
delete process.env.SIDECAR_DEVICE_ID;
delete process.env.SIDECAR_DEVICE_NAME;

// 只有一半 env → 回退文件
delete process.env.SIDECAR_DEVICE_TOKEN;
assert.strictEqual(loadConfig().serverUrl, 'https://file.example');

// 非法 URL → 回退文件
process.env.SIDECAR_SERVER_URL = 'ftp://bad';
process.env.SIDECAR_DEVICE_TOKEN = 'env-token';
assert.strictEqual(loadConfig().serverUrl, 'https://file.example');

// 无法解析的 URL → 回退文件
process.env.SIDECAR_SERVER_URL = 'not a url';
assert.strictEqual(loadConfig().serverUrl, 'https://file.example');

// --- 环境配置 + 独立工作区存储 ---
process.env.SIDECAR_SERVER_URL = 'https://env.example';
process.env.SIDECAR_DEVICE_TOKEN = 'env-token';
process.env.SIDECAR_HOME = home;

assert.ok(!fs.existsSync(workspacesPath()));
assert.deepStrictEqual(loadConfig().workspaces, {});

const wsA = path.join(home, 'project-a');
fs.mkdirSync(wsA);
const envCfg = loadConfig();
const addedA = addWorkspace(envCfg, wsA);
saveWorkspaces(envCfg.workspaces);

assert.ok(fs.existsSync(workspacesPath()));
const rawWorkspaces = fs.readFileSync(workspacesPath(), 'utf8');
assert.ok(!rawWorkspaces.includes('env-token'), 'token 不得写入 workspaces.json');
assert.ok(!rawWorkspaces.includes('https://env.example'), 'serverUrl 不得写入 workspaces.json');
assert.ok(!rawWorkspaces.toLowerCase().includes('token'));
assert.deepStrictEqual(Object.keys(JSON.parse(rawWorkspaces)), ['workspaces']);
// config.json 不创建、不修改
assert.strictEqual(fs.readFileSync(configPath(), 'utf8'), fileBefore);

const envReloaded = loadConfig();
assert.strictEqual(envReloaded.fromEnv, true);
assert.strictEqual(envReloaded.token, 'env-token');
const gotA = getWorkspace(envReloaded, addedA.ref);
assert.ok(gotA, '环境配置应能读到 workspaces.json');
assert.strictEqual(gotA.path, path.resolve(wsA));

// --- legacy config.json.workspaces 兼容 + 首次 add 迁移 ---
const legacyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-sidecar-config-legacy-'));
process.env.SIDECAR_HOME = legacyHome;
const legacyWs = path.join(legacyHome, 'legacy-project');
fs.mkdirSync(legacyWs);
const legacyConfigFile = path.join(legacyHome, 'config.json');
fs.writeFileSync(legacyConfigFile, JSON.stringify({
  serverUrl: 'https://legacy.example',
  token: 'legacy-secret-token',
  deviceId: 9,
  workspaces: {
    ws_legacy: { path: legacyWs, name: 'legacy-project', token: 'nested-secret' },
    bad_entry: { path: 42 },
  },
}));
const legacyRawBefore = fs.readFileSync(legacyConfigFile, 'utf8');
assert.ok(!fs.existsSync(workspacesPath()));

const legacyCfg = loadConfig();
assert.strictEqual(legacyCfg.fromEnv, true);
// 环境配置不得读取 legacy token
assert.strictEqual(legacyCfg.token, 'env-token');
assert.strictEqual(getWorkspace(legacyCfg, 'ws_legacy').path, legacyWs);
assert.strictEqual(getWorkspace(legacyCfg, 'bad_entry'), null);

const wsB = path.join(legacyHome, 'new-project');
fs.mkdirSync(wsB);
const addedB = addWorkspace(legacyCfg, wsB);
saveWorkspaces(legacyCfg.workspaces);

const migratedRaw = fs.readFileSync(workspacesPath(), 'utf8');
const migrated = JSON.parse(migratedRaw).workspaces;
assert.ok(migrated.ws_legacy, 'legacy 工作区应迁移');
assert.ok(migrated[addedB.ref], '新工作区应写入');
assert.ok(!migratedRaw.includes('legacy-secret-token'));
assert.ok(!migratedRaw.includes('nested-secret'));
assert.strictEqual(fs.readFileSync(legacyConfigFile, 'utf8'), legacyRawBefore);
assert.strictEqual(getWorkspace(loadConfig(), addedB.ref).path, path.resolve(wsB));

// --- 重新 pair 不丢 legacy 工作区（覆盖 config.json 前先迁移） ---
const pairHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-sidecar-config-pair-'));
const pairWs = path.join(pairHome, 'legacy-repo');
fs.mkdirSync(pairWs);
fs.writeFileSync(path.join(pairHome, 'config.json'), JSON.stringify({
  serverUrl: 'https://old.example',
  token: 'old-token',
  deviceId: 1,
  workspaces: { ws_keep: { path: pairWs, name: 'legacy-repo' } },
}));
assert.ok(!fs.existsSync(path.join(pairHome, 'workspaces.json')));

const http = await import('node:http');
const mockClaim = http.createServer((req, res) => {
  if (req.method === 'POST' && req.url === '/api/platform/devices/claim') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ deviceId: 77, token: 'new-pair-token' }));
    return;
  }
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end('{}');
});
await new Promise((resolve) => mockClaim.listen(0, '127.0.0.1', resolve));
const claimPort = mockClaim.address().port;

const pairEnv = {
  ...process.env,
  SIDECAR_HOME: pairHome,
  NO_PROXY: '127.0.0.1,localhost',
  no_proxy: '127.0.0.1,localhost',
};
for (const key of ['SIDECAR_SERVER_URL', 'SIDECAR_DEVICE_TOKEN', 'SIDECAR_DEVICE_ID', 'SIDECAR_DEVICE_NAME']) {
  delete pairEnv[key];
}
try {
  await runNode(
    [MAIN_FILE, 'pair', `http://127.0.0.1:${claimPort}/`, 'PAIR-CODE', 'test-device'],
    pairEnv,
  );
} finally {
  mockClaim.close();
  mockClaim.closeAllConnections?.();
}

const pairWorkspacesRaw = fs.readFileSync(path.join(pairHome, 'workspaces.json'), 'utf8');
assert.ok(!pairWorkspacesRaw.includes('new-pair-token'), 'pair 不得把 token 写入 workspaces.json');
assert.ok(JSON.parse(pairWorkspacesRaw).workspaces.ws_keep, 'legacy 工作区应在 pair 前迁移');
const newPairConfig = JSON.parse(fs.readFileSync(path.join(pairHome, 'config.json'), 'utf8'));
assert.strictEqual(newPairConfig.token, 'new-pair-token');
assert.strictEqual(newPairConfig.deviceId, 77);
assert.strictEqual(newPairConfig.workspaces, undefined, 'legacy 字段可随覆盖消失');

process.env.SIDECAR_HOME = pairHome;
for (const key of ['SIDECAR_SERVER_URL', 'SIDECAR_DEVICE_TOKEN', 'SIDECAR_DEVICE_ID', 'SIDECAR_DEVICE_NAME']) {
  delete process.env[key];
}
const pairCfg = loadConfig();
assert.strictEqual(pairCfg.deviceId, 77);
assert.ok(pairCfg.workspaces.ws_keep, '重新 pair 后工作区不丢');
assert.strictEqual(getWorkspace(pairCfg, 'ws_keep').path, pairWs);

// --- 无配置时 workspace add 给出友好错误，且不创建任何文件 ---
const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-sidecar-config-empty-'));
const childEnv = { ...process.env, SIDECAR_HOME: emptyHome };
for (const key of ['SIDECAR_SERVER_URL', 'SIDECAR_DEVICE_TOKEN', 'SIDECAR_DEVICE_ID', 'SIDECAR_DEVICE_NAME']) {
  delete childEnv[key];
}
let spawnError = null;
try {
  execFileSync(process.execPath, [MAIN_FILE, 'workspace', 'add', legacyWs], {
    env: childEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
} catch (err) {
  spawnError = err;
}
assert.ok(spawnError, 'workspace add 应失败');
assert.strictEqual(spawnError.status, 1);
assert.match(String(spawnError.stderr), /未找到有效配置/);
assert.ok(!fs.existsSync(path.join(emptyHome, 'config.json')));
assert.ok(!fs.existsSync(path.join(emptyHome, 'workspaces.json')));

fs.rmSync(home, { recursive: true, force: true });
fs.rmSync(legacyHome, { recursive: true, force: true });
fs.rmSync(pairHome, { recursive: true, force: true });
fs.rmSync(emptyHome, { recursive: true, force: true });
console.log('config.test ok');
