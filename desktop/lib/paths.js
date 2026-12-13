'use strict';

const path = require('node:path');

/**
 * 桌面端数据根目录。Windows 安装态使用 %LOCALAPPDATA%\AgentSidecar；
 * 其它平台或缺少 LOCALAPPDATA 时退回 Electron 的 userData。
 */
function dataRoot(app) {
  const base = process.env.LOCALAPPDATA || app.getPath('userData');
  return path.join(base, 'AgentSidecar');
}

function desktopPaths(app) {
  const root = dataRoot(app);
  return {
    root,
    deviceFile: path.join(root, 'device.json'),
    settingsFile: path.join(root, 'settings.json'),
    logDir: path.join(root, 'logs'),
    sidecarHome: path.join(root, 'sidecar-home'),
  };
}

/**
 * 开发态：sidecar/desktop/lib -> sidecar/src/main.mjs
 * 打包态：resources/sidecar/src/main.mjs（Task 24 打包布局）
 */
function sidecarEntry(app) {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'sidecar', 'src', 'main.mjs')
    : path.join(__dirname, '..', '..', 'src', 'main.mjs');
}

module.exports = { dataRoot, desktopPaths, sidecarEntry };
