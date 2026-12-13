'use strict';

const assert = require('node:assert');
const {
  claimDevice, normalizeServerUrl, errorMessageFor, networkErrorMessage,
} = require('./claim');

async function main() {
  // URL 规范化：只保留 origin，且必须 http/https。
  assert.strictEqual(normalizeServerUrl('https://your-server.example/path?x=1'), 'https://your-server.example');
  assert.strictEqual(normalizeServerUrl('  http://127.0.0.1:3000  '), 'http://127.0.0.1:3000');
  assert.throws(() => normalizeServerUrl('ftp://x'), /http:\/\/ 或 https:\/\//);
  assert.throws(() => normalizeServerUrl('not a url'), /服务器地址无效/);
  assert.throws(() => normalizeServerUrl(''), /请输入服务器地址/);

  // 中文错误映射。
  assert.strictEqual(errorMessageFor(400), '请求参数有误，请检查配对码和设备名称');
  assert.strictEqual(errorMessageFor(404), '配对码不存在，请在网页重新生成');
  assert.strictEqual(errorMessageFor(409), '配对码已被使用，请重新生成');
  assert.strictEqual(errorMessageFor(410), '配对码已过期，请重新生成');
  assert.strictEqual(errorMessageFor(500, { error: 'boom' }), 'boom');
  assert.strictEqual(errorMessageFor(502), '配对失败（HTTP 502）');
  assert.match(networkErrorMessage({ name: 'TimeoutError' }), /超时/);
  assert.match(networkErrorMessage({ name: 'AbortError' }), /超时/);
  assert.match(networkErrorMessage(new Error('ECONNREFUSED')), /无法连接服务器/);

  // 成功：请求路径、body 字段、返回值。
  let captured;
  const ok = await claimDevice({
    serverUrl: 'https://x/path',
    code: ' 123456 ',
    deviceName: 'PC',
    sidecarVersion: '0.1.0',
    fetchImpl: async (url, opts) => {
      captured = { url, opts };
      return { ok: true, status: 201, json: async () => ({ deviceId: 5, token: 't' }) };
    },
  });
  assert.strictEqual(captured.url, 'https://x/api/platform/devices/claim');
  assert.strictEqual(captured.opts.method, 'POST');
  assert.strictEqual(captured.opts.headers['Content-Type'], 'application/json');
  const body = JSON.parse(captured.opts.body);
  assert.strictEqual(body.code, '123456');
  assert.strictEqual(body.name, 'PC');
  assert.strictEqual(body.sidecarVersion, '0.1.0');
  assert.ok(body.platform);
  assert.ok(captured.opts.signal, '请求必须带超时信号');
  assert.strictEqual(ok.deviceId, 5);
  assert.strictEqual(ok.token, 't');
  assert.strictEqual(ok.serverUrl, 'https://x');
  assert.strictEqual(ok.deviceName, 'PC');

  // 设备名缺省值。
  const noName = await claimDevice({
    serverUrl: 'https://x',
    code: '123456',
    fetchImpl: async () => ({ ok: true, status: 201, json: async () => ({ deviceId: 1, token: 't' }) }),
  });
  assert.strictEqual(noName.deviceName, 'Windows PC');

  // HTTP 错误映射：即使响应体为空也给出中文。
  for (const status of [400, 404, 409, 410]) {
    await assert.rejects(
      () => claimDevice({
        serverUrl: 'https://x',
        code: 'bad',
        deviceName: 'PC',
        fetchImpl: async () => ({ ok: false, status, json: async () => ({}) }),
      }),
      (err) => {
        assert.strictEqual(err.status, status);
        assert.strictEqual(err.message, errorMessageFor(status));
        return true;
      },
    );
  }

  // 服务端返回非 JSON 时也能处理。
  await assert.rejects(
    () => claimDevice({
      serverUrl: 'https://x',
      code: 'bad',
      deviceName: 'PC',
      fetchImpl: async () => ({
        ok: false,
        status: 418,
        json: async () => { throw new Error('not json'); },
      }),
    }),
    /配对失败（HTTP 418）/,
  );

  // 成功响应缺字段。
  await assert.rejects(
    () => claimDevice({
      serverUrl: 'https://x',
      code: '123456',
      deviceName: 'PC',
      fetchImpl: async () => ({ ok: true, status: 201, json: async () => ({ deviceId: 5 }) }),
    }),
    /缺少设备信息/,
  );

  // 网络错误 / 超时。
  await assert.rejects(
    () => claimDevice({
      serverUrl: 'https://x',
      code: '123456',
      deviceName: 'PC',
      fetchImpl: async () => { throw Object.assign(new Error('connect failed'), { name: 'TypeError' }); },
    }),
    /无法连接服务器/,
  );
  await assert.rejects(
    () => claimDevice({
      serverUrl: 'https://x',
      code: '123456',
      deviceName: 'PC',
      fetchImpl: async () => { throw Object.assign(new Error('timed out'), { name: 'TimeoutError' }); },
    }),
    /超时/,
  );

  // 空配对码不发起请求。
  let called = false;
  await assert.rejects(
    () => claimDevice({
      serverUrl: 'https://x',
      code: '  ',
      deviceName: 'PC',
      fetchImpl: async () => { called = true; },
    }),
    /请输入配对码/,
  );
  assert.strictEqual(called, false);

  console.log('claim.test ok');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
