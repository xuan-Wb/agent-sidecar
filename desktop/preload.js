'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('agentSidecar', {
  getState: () => ipcRenderer.invoke('desktop:state'),
  pair: (payload) => ipcRenderer.invoke('desktop:pair', payload),
  // 固定通道：渲染层不能借此调用任意 IPC 或执行命令。
  getDiagnostics: () => ipcRenderer.invoke('desktop:diagnostics'),
  openDocs: () => ipcRenderer.invoke('desktop:open-docs'),
  checkUpdate: () => ipcRenderer.invoke('desktop:check-update'),
  setLoginItem: (enabled) => ipcRenderer.invoke('desktop:set-login-item', enabled === true),
  listWorkspaces: () => ipcRenderer.invoke('desktop:workspaces:list'),
  addWorkspace: (workspacePath) => ipcRenderer.invoke('desktop:workspaces:add', workspacePath),
  removeWorkspace: (ref) => ipcRenderer.invoke('desktop:workspaces:remove', ref),
  copyText: (text) => ipcRenderer.invoke('desktop:copy-text', text),
  openConsole: () => ipcRenderer.invoke('desktop:open-console'),
  retry: () => ipcRenderer.invoke('desktop:retry'),
  close: () => ipcRenderer.invoke('desktop:close'),
  onRepaire: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = () => callback();
    ipcRenderer.on('desktop:repaire', listener);
    return () => ipcRenderer.removeListener('desktop:repaire', listener);
  },
});
