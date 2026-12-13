'use strict';

const fs = require('node:fs');
const path = require('node:path');

const DEVICE_VERSION = 1;

/**
 * 设备令牌只以 Electron safeStorage（Windows DPAPI）密文落盘。
 * device.json 永远不包含明文 token；加密不可用时拒绝保存，绝不降级明文。
 */
function saveDevice(paths, safeStorage, record) {
  if (!safeStorage || typeof safeStorage.isEncryptionAvailable !== 'function') {
    throw new Error('系统加密不可用，无法安全保存设备令牌');
  }
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error('系统加密不可用，无法安全保存设备令牌');
  }

  const token = String(record?.token || '');
  const serverUrl = String(record?.serverUrl || '').trim();
  if (!token) throw new Error('设备令牌为空，无法保存');
  if (!serverUrl) throw new Error('服务器地址为空，无法保存');

  const tokenEnc = safeStorage.encryptString(token).toString('base64');
  const payload = {
    version: DEVICE_VERSION,
    serverUrl,
    deviceId: Number(record.deviceId) || null,
    deviceName: String(record.deviceName || ''),
    tokenEnc,
  };

  const temp = `${paths.deviceFile}.tmp-${process.pid}-${Date.now()}`;
  try {
    fs.mkdirSync(paths.root, { recursive: true, mode: 0o700 });
    // Windows 的 chmod 基本无效，这里主要收紧 POSIX 下的数据目录权限。
    try { fs.chmodSync(paths.root, 0o700); } catch {}
    fs.writeFileSync(temp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
    // 原子替换：写完临时文件后再 rename，避免断电留下半个 device.json。
    fs.renameSync(temp, paths.deviceFile);
  } catch (err) {
    try { fs.unlinkSync(temp); } catch {}
    throw new Error(`保存设备信息失败：${err.message}`);
  }
}

function loadDevice(paths, safeStorage) {
  if (!safeStorage || typeof safeStorage.isEncryptionAvailable !== 'function') return null;
  if (!safeStorage.isEncryptionAvailable()) return null;

  try {
    const payload = JSON.parse(fs.readFileSync(paths.deviceFile, 'utf8'));
    if (!payload || typeof payload !== 'object') return null;
    if (typeof payload.tokenEnc !== 'string' || !payload.tokenEnc) return null;
    if (typeof payload.serverUrl !== 'string' || !payload.serverUrl.trim()) return null;

    const parsedUrl = new URL(payload.serverUrl);
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') return null;

    const token = safeStorage.decryptString(Buffer.from(payload.tokenEnc, 'base64'));
    if (typeof token !== 'string' || !token) return null;

    return {
      serverUrl: parsedUrl.origin,
      deviceId: Number(payload.deviceId) || null,
      deviceName: typeof payload.deviceName === 'string' ? payload.deviceName : '',
      token,
    };
  } catch {
    return null;
  }
}

function clearDevice(paths) {
  try { fs.unlinkSync(paths.deviceFile); } catch {}
}

module.exports = { saveDevice, loadDevice, clearDevice, DEVICE_VERSION };
