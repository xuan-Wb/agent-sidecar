import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-sidecar-status-'));
process.env.SIDECAR_HOME = home;

const { writeStatus, readStatus, statusPath } = await import('./status.mjs');

writeStatus({ state: 'starting', serverUrl: 'https://your-server.example' });
let status = readStatus();
assert.strictEqual(status.state, 'starting');
assert.strictEqual(status.serverUrl, 'https://your-server.example');
assert.strictEqual(status.version, 1);
assert.ok(fs.existsSync(statusPath()));

writeStatus({ state: 'connected', deviceId: 12 });
status = readStatus();
assert.strictEqual(status.state, 'connected');
assert.strictEqual(status.deviceId, 12);
assert.strictEqual(status.serverUrl, 'https://your-server.example');
assert.ok(status.updatedAt);

// 原子写：不留临时文件
const leftovers = fs.readdirSync(home).filter((name) => name.includes('.tmp-'));
assert.deepStrictEqual(leftovers, []);

// 不写 token
assert.ok(!JSON.stringify(status).toLowerCase().includes('token'));

// 即使调用方误传 token，也不落盘
writeStatus({ token: 'should-not-persist', deviceToken: 'nope', state: 'connected' });
status = readStatus();
assert.strictEqual(status.token, undefined);
assert.strictEqual(status.deviceToken, undefined);
assert.ok(!fs.readFileSync(statusPath(), 'utf8').toLowerCase().includes('should-not-persist'));

// lastError 脱敏：Home 路径 + token
const secret = 'secret-device-token-123';
writeStatus({
  state: 'error',
  lastError: `读取 ${path.join(os.homedir(), 'secret-dir', 'file.txt')} 失败 token=${secret}`,
});
status = readStatus();
assert.strictEqual(status.state, 'error');
assert.ok(!status.lastError.includes(os.homedir()), 'home path leaked');
assert.ok(!status.lastError.includes(secret), 'token leaked');
assert.ok(status.lastError.includes('<home>'), 'home path not redacted');

// lastError 脱敏：deviceToken / device_token / api_key
for (const [label, secret] of [
  ['deviceToken', 'SECRET_DEVICE_CAMEL'],
  ['device_token', 'SECRET_DEVICE_SNAKE'],
  ['api_key', 'SECRET_API_KEY'],
  ['apikey', 'SECRET_API_KEY_FLAT'],
]) {
  writeStatus({ state: 'error', lastError: `失败 ${label}=${secret} 结束` });
  status = readStatus();
  assert.ok(!status.lastError.includes(secret), `${label} leaked`);
  assert.ok(status.lastError.includes('<redacted>'), `${label} not redacted`);
}

// lastError 长度上限
writeStatus({ lastError: 'x'.repeat(5000) });
assert.ok(readStatus().lastError.length <= 1000);

// 坏文件不崩
fs.writeFileSync(statusPath(), '{oops');
assert.strictEqual(readStatus(), null);

fs.rmSync(home, { recursive: true, force: true });
console.log('status.test ok');
