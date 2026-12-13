'use strict';

const CLAIM_TIMEOUT_MS = 15_000;

const ERROR_MESSAGES = {
  400: '请求参数有误，请检查配对码和设备名称',
  404: '配对码不存在，请在网页重新生成',
  409: '配对码已被使用，请重新生成',
  410: '配对码已过期，请重新生成',
};

function normalizeServerUrl(value) {
  const text = String(value || '').trim();
  if (!text) throw new Error('请输入服务器地址');
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new Error('服务器地址无效，请检查格式');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('服务器地址必须以 http:// 或 https:// 开头');
  }
  return url.origin;
}

function errorMessageFor(status, body = {}) {
  return ERROR_MESSAGES[status]
    || (body && typeof body.error === 'string' && body.error)
    || `配对失败（HTTP ${status}）`;
}

function networkErrorMessage(err) {
  const name = err?.name || '';
  if (name === 'TimeoutError' || name === 'AbortError') {
    return '连接服务器超时，请检查服务器地址和网络后重试';
  }
  return '无法连接服务器，请检查服务器地址和网络后重试';
}

/** 调用云端 /api/platform/devices/claim，返回配对结果。异常信息均为中文。 */
async function claimDevice({
  serverUrl,
  code,
  deviceName,
  sidecarVersion,
  fetchImpl = fetch,
  timeoutMs = CLAIM_TIMEOUT_MS,
} = {}) {
  const base = normalizeServerUrl(serverUrl);
  const trimmedCode = String(code || '').trim();
  if (!trimmedCode) throw new Error('请输入配对码');
  const name = String(deviceName || '').trim() || 'Windows PC';

  let response;
  try {
    response = await fetchImpl(`${base}/api/platform/devices/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
      body: JSON.stringify({
        code: trimmedCode,
        name,
        platform: process.platform,
        sidecarVersion: String(sidecarVersion || ''),
      }),
    });
  } catch (err) {
    const wrapped = new Error(networkErrorMessage(err));
    wrapped.cause = err;
    throw wrapped;
  }

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const err = new Error(errorMessageFor(response.status, data));
    err.status = response.status;
    throw err;
  }

  const deviceId = Number(data?.deviceId);
  if (!Number.isSafeInteger(deviceId) || deviceId <= 0 || !data?.token) {
    throw new Error('配对响应缺少设备信息，请稍后重试');
  }

  return {
    serverUrl: base,
    deviceId,
    deviceName: name,
    token: String(data.token),
  };
}

module.exports = {
  claimDevice,
  normalizeServerUrl,
  errorMessageFor,
  networkErrorMessage,
  CLAIM_TIMEOUT_MS,
};
