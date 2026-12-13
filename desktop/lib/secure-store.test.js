'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { saveDevice, loadDevice, clearDevice } = require('./secure-store');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-sidecar-secure-'));
const paths = { root, deviceFile: path.join(root, 'device.json') };
const fake = {
  isEncryptionAvailable: () => true,
  encryptString: (text) => Buffer.from(`enc:${text}`),
  decryptString: (buf) => buf.toString().replace(/^enc:/, ''),
};

try {
  // 正常保存：密文落盘，明文 token 不出现在 device.json。
  saveDevice(paths, fake, {
    serverUrl: 'https://x',
    deviceId: 3,
    deviceName: 'PC',
    token: 'secret-token-value',
  });
  const raw = fs.readFileSync(paths.deviceFile, 'utf8');
  assert.ok(!raw.includes('secret-token-value'), 'device.json 不能包含明文 token');
  assert.ok(raw.includes('tokenEnc'), 'device.json 应保存 tokenEnc 字段');
  const payload = JSON.parse(raw);
  assert.strictEqual(payload.version, 1);
  assert.strictEqual(payload.serverUrl, 'https://x');
  assert.strictEqual(payload.deviceId, 3);
  assert.strictEqual(payload.deviceName, 'PC');
  // 原子写不留下临时文件。
  assert.deepStrictEqual(
    fs.readdirSync(root).filter((name) => name.includes('.tmp-')),
    [],
    '不应残留临时文件',
  );

  const loaded = loadDevice(paths, fake);
  assert.strictEqual(loaded.token, 'secret-token-value');
  assert.strictEqual(loaded.deviceId, 3);
  assert.strictEqual(loaded.deviceName, 'PC');
  assert.strictEqual(loaded.serverUrl, 'https://x');

  // 重新配对：覆盖已有 device.json（Windows 上 rename 覆盖也能工作）。
  saveDevice(paths, fake, {
    serverUrl: 'https://y',
    deviceId: 6,
    deviceName: 'PC-2',
    token: 'second-secret',
  });
  const raw2 = fs.readFileSync(paths.deviceFile, 'utf8');
  assert.ok(!raw2.includes('second-secret'), '覆盖后也不能出现明文 token');
  assert.ok(!raw2.includes('secret-token-value'), '覆盖后不能残留旧密文明文');
  const reloaded = loadDevice(paths, fake);
  assert.strictEqual(reloaded.token, 'second-secret');
  assert.strictEqual(reloaded.deviceId, 6);
  assert.strictEqual(reloaded.serverUrl, 'https://y');
  assert.deepStrictEqual(
    fs.readdirSync(root).filter((name) => name.includes('.tmp-')),
    [],
    '覆盖写也不应残留临时文件',
  );

  // 加密不可用：拒绝保存并给出明确错误，绝不降级明文。
  clearDevice(paths);
  const unavailable = {
    isEncryptionAvailable: () => false,
    encryptString: () => { throw new Error('should not be called'); },
    decryptString: () => { throw new Error('should not be called'); },
  };
  assert.throws(
    () => saveDevice(paths, unavailable, {
      serverUrl: 'https://x', deviceId: 4, deviceName: 'PC', token: 't',
    }),
    /系统加密不可用/,
  );
  assert.ok(!fs.existsSync(paths.deviceFile), '加密不可用时不能创建 device.json');

  // 加密不可用时也不能读取旧设备（不能把 token 解密到不可信状态）。
  saveDevice(paths, fake, {
    serverUrl: 'https://x', deviceId: 5, deviceName: 'PC', token: 'old',
  });
  assert.strictEqual(loadDevice(paths, unavailable), null);

  // 文件损坏、无 tokenEnc、协议非 http(s) 时返回 null。
  fs.writeFileSync(paths.deviceFile, '{not json');
  assert.strictEqual(loadDevice(paths, fake), null);
  fs.writeFileSync(paths.deviceFile, JSON.stringify({ serverUrl: 'https://x', tokenEnc: '' }));
  assert.strictEqual(loadDevice(paths, fake), null);
  fs.writeFileSync(paths.deviceFile, JSON.stringify({
    serverUrl: 'ftp://x', tokenEnc: Buffer.from('enc:t').toString('base64'),
  }));
  assert.strictEqual(loadDevice(paths, fake), null);

  clearDevice(paths);
  assert.strictEqual(loadDevice(paths, fake), null);
  clearDevice(paths); // 重复清理不抛错

  console.log('secure-store.test ok');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
