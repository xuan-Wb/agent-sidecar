'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const {
  app,
  BrowserWindow,
  Tray,
  Menu,
  nativeImage,
  shell,
  Notification,
  ipcMain,
  safeStorage,
  clipboard,
  dialog,
} = require('electron');
const { desktopPaths, sidecarEntry } = require('./lib/paths');
const { createLogger } = require('./lib/logger');
const { createSidecarProcess } = require('./lib/sidecar-process');
const { claimDevice } = require('./lib/claim');
const { saveDevice, loadDevice, clearDevice } = require('./lib/secure-store');
const { collectDiagnostics } = require('./lib/diagnostics');
const {
  readWorkspaces,
  removeWorkspaceEntry,
  validateWorkspacePath,
  parseWorkspaceAddOutput,
  buildWorkspaceAddInvocation,
  WORKSPACE_REF_RE,
} = require('./lib/workspaces');

const APP_ID = 'com.agentsidecar.desktop';
const RELEASES_URL = 'https://github.com/xuan-Wb/agent-sidecar/releases';
const STATUS_POLL_MS = 2000;
// 开机自启会带 --hidden；启动时只影响是否主动弹窗，不改变 Sidecar 运行逻辑。
const LAUNCHED_HIDDEN = process.argv.includes('--hidden');
const RENDERER_FILE = path.join(__dirname, 'renderer', 'index.html');
const RENDERER_URL = pathToFileURL(RENDERER_FILE).toString();
const STATE_LABELS = {
  starting: '启动中',
  connected: '已连接',
  disconnected: '未连接',
  stopped: '已停止',
  error: '异常',
  crashed: '正在重试',
  paused: '已暂停',
  unpaired: '未配对',
};

let tray = null;
let win = null;
let sidecar = null;
let paths = null;
let logger = null;
let device = null;
let pairing = false;
let quitting = false;
let pollTimer = null;
let pruneTimer = null;
let lastNotifiedState = '';
let pendingRepaire = false;
let statusAt = Date.now();
let status = { state: 'starting' };

app.setAppUserModelId(APP_ID);

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!app.isReady()) return;
    focusOrOpenPairing();
  });

  app.whenReady().then(init).catch((err) => {
    try { dialog.showErrorBox('Agent Sidecar 启动失败', String(err?.message || err)); } catch {}
    app.quit();
  });
}

// 托盘常驻：关闭窗口不退出应用。
app.on('window-all-closed', () => {});

app.on('before-quit', (event) => {
  app.isQuitting = true;
  if (quitting) return;
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  if (pruneTimer) { clearInterval(pruneTimer); pruneTimer = null; }
  if (sidecar) {
    // 即使当前没有子进程，也要 stop() 清掉崩溃重启定时器。
    event.preventDefault();
    quitting = true;
    sidecar.stop()
      .catch((err) => { logger?.error(`[desktop] 退出时停止 Sidecar 失败：${err.message}`); })
      .finally(() => { app.quit(); });
  }
});

async function init() {
  paths = desktopPaths(app);
  fs.mkdirSync(paths.logDir, { recursive: true });
  fs.mkdirSync(paths.sidecarHome, { recursive: true });

  try {
    device = loadDevice(paths, safeStorage);
  } catch (err) {
    device = null;
    console.error('[desktop] 读取设备信息失败：', err?.message || err);
  }

  logger = createLogger(paths.logDir, {
    secret: device?.token || '',
    paths: logRedactionPaths(),
  });
  logger.prune();
  logger.info(`[desktop] 启动 v${app.getVersion()}，${device ? `设备 #${device.deviceId}` : '尚未配对'}`);
  logger.info(`[desktop] sidecar 入口：${sidecarEntry(app)}`);
  if (LAUNCHED_HIDDEN) logger.info('[desktop] 以 --hidden 启动（开机自启），不主动弹窗');

  sidecar = createSidecarProcess({
    entry: sidecarEntry(app),
    logger,
    getDevice: () => (device ? { ...device, sidecarHome: paths.sidecarHome } : null),
    onStatus: (next) => setLocalStatus(next),
  });

  registerIpc();
  // 未配对时托盘应显示离线，而不是一直“启动中”。
  setLocalStatus({ state: device ? 'starting' : 'unpaired' });

  tray = new Tray(trayIconFor(status.state));
  tray.setToolTip('Agent Sidecar');
  // 双击托盘直接打开本机页面（配对/状态/环境自检/工作区），不再跳浏览器。
  tray.on('double-click', () => focusOrOpenPairing());
  refreshTray();

  if (device) {
    sidecar.start();
    // 已配对时本来就只在托盘常驻；--hidden 启动同样不弹窗。
  } else {
    // 未配对时仍需要用户输入配对码，即使开机自启也按计划打开配对窗口。
    openPairing();
  }

  pollTimer = setInterval(pollRuntimeStatus, STATUS_POLL_MS);
  // 每天清理一次过期日志（启动时已清理一次）。
  pruneTimer = setInterval(() => logger?.prune(), 24 * 60 * 60 * 1000);

  applyLoginItem();
  // 启动 5 秒后自动检查更新；24 小时内已检查过则不重复请求。
}

/** 日志脱敏路径：数据目录 + Sidecar + 当前 workspaces.json 里的项目路径。 */
function logRedactionPaths() {
  const list = [
    { value: paths.sidecarHome, label: '<sidecar-home>' },
    { value: paths.root, label: '<agent-sidecar-data>' },
    {
      value: app.isPackaged
        ? path.join(process.resourcesPath, 'sidecar')
        : path.resolve(__dirname, '..'),
      label: '<sidecar>',
    },
  ];
  for (const workspace of readWorkspaces(paths.sidecarHome)) {
    list.push({ value: workspace.path, label: '<workspace>' });
  }
  return list;
}

/** 工作区列表只把 name/ref 交给渲染层；绝对路径留在本机。 */
function workspaceSummaries() {
  return readWorkspaces(paths.sidecarHome).map(({ ref, name }) => ({ ref, name }));
}

/** 把 Sidecar CLI 的错误输出压成一行并脱敏，避免把本机路径原样抛给 UI。 */
function sanitizeChildMessage(text) {
  let out = String(text || '');
  if (device?.token) out = out.split(device.token).join('<redacted>');
  for (const item of logRedactionPaths()) {
    if (item.value) out = out.split(item.value).join(item.label);
  }
  const lines = out.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return lines.slice(-3).join('；').slice(0, 500);
}

/**
 * 通过固定参数调用 Sidecar CLI 登记工作区：
 *   <electron> sidecar/src/main.mjs workspace add <absolutePath>
 * 不经过 shell，也不接受渲染层传入的任何命令或参数。
 */
function addWorkspaceViaCli(absolutePath) {
  return new Promise((resolve, reject) => {
    const entry = sidecarEntry(app);
    if (!fs.existsSync(entry)) {
      reject(new Error('Sidecar 入口文件不存在，请重新安装桌面端'));
      return;
    }

    const invocation = buildWorkspaceAddInvocation({
      entry,
      absolutePath,
      device,
      sidecarHome: paths.sidecarHome,
    });

    let child;
    try {
      // token 只通过 env 传递，args 中只有入口与工作区绝对路径。
      child = spawn(process.execPath, invocation.args, {
        env: invocation.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      reject(new Error(`启动 Sidecar 失败：${err.message}`));
      return;
    }

    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      finish(reject, new Error('添加工作区超时，请稍后重试'));
    }, 20_000);

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => {
      if (stdout.length < 64 * 1024) stdout += chunk;
    });
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < 64 * 1024) stderr += chunk;
    });
    child.on('error', (err) => {
      finish(reject, new Error(`启动 Sidecar 失败：${err.message}`));
    });
    child.on('exit', (code) => {
      if (code === 0) {
        const parsed = parseWorkspaceAddOutput(`${stdout}\n${stderr}`);
        if (!parsed) {
          finish(reject, new Error('工作区已添加，但未能读取绑定 ID，请刷新重试'));
          return;
        }
        if (!parsed.name) parsed.name = path.basename(absolutePath);
        finish(resolve, parsed);
        return;
      }
      const detail = sanitizeChildMessage(`${stderr}\n${stdout}`);
      finish(reject, new Error(detail || '添加工作区失败，请检查路径后重试'));
    });
  });
}

function setLocalStatus(next) {
  status = { ...next };
  statusAt = Date.now();
  maybeNotify(next);
  refreshTray();
}

function agentsSignature(agents) {
  if (!Array.isArray(agents) || !agents.length) return '';
  return JSON.stringify(agents.map((agent) => [
    agent?.displayName || agent?.agentType || agent?.agentKey || '',
    agent?.version || '',
  ]));
}

function pollRuntimeStatus() {
  const runtime = freshRuntimeStatus();
  if (!runtime) return;
  const nextAgents = Array.isArray(runtime.agents) ? runtime.agents : [];
  if (runtime.state === status.state) {
    if (runtime.state === 'connected') lastNotifiedState = '';
    // 状态不变但 Agent 列表变化时也要刷新托盘菜单。
    if (agentsSignature(nextAgents) !== agentsSignature(status.agents)) {
      status = { ...status, agents: nextAgents };
      refreshTray();
    }
    return;
  }
  setLocalStatus({ state: runtime.state, agents: nextAgents });
}

/**
 * status.json 可能是 Sidecar 崩溃前的旧状态：只接受比本地状态更新的文件，
 * 避免“进程已崩溃，托盘却显示已连接”。
 */
function freshRuntimeStatus() {
  const runtime = readRuntimeStatus();
  if (!runtime || typeof runtime.state !== 'string') return null;
  const updatedAt = Date.parse(runtime.updatedAt || '');
  if (Number.isFinite(updatedAt) && updatedAt < statusAt) return null;
  return runtime;
}

function readRuntimeStatus() {
  try {
    const value = JSON.parse(fs.readFileSync(path.join(paths.sidecarHome, 'status.json'), 'utf8'));
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

function maybeNotify(next) {
  if (next.state === 'connected') {
    lastNotifiedState = '';
    return;
  }
  const kind = next.state === 'crashed'
    ? 'crashed'
    : (next.state === 'disconnected' ? 'disconnected' : '');
  if (!kind || lastNotifiedState === kind) return;
  lastNotifiedState = kind;
  try {
    new Notification({
      title: 'Agent Sidecar',
      body: kind === 'crashed'
        ? '本机 Sidecar 意外退出，正在自动重试'
        : '与云端连接已断开，正在重连',
    }).show();
  } catch {}
}

function trayIconFor(state) {
  const file = state === 'connected' ? 'tray-online.ico' : 'tray-offline.ico';
  const fullPath = path.join(__dirname, 'assets', file);
  const image = nativeImage.createFromPath(fullPath);
  if (image.isEmpty()) logger?.error(`[desktop] 托盘图标缺失或无法读取：${fullPath}`);
  return image;
}

function refreshTray() {
  if (!tray) return;
  const label = STATE_LABELS[status.state] || status.state;
  tray.setImage(trayIconFor(status.state));
  tray.setToolTip(`Agent Sidecar · ${label}`);
  tray.setContextMenu(buildMenu());
}

function buildMenu() {
  const runtime = freshRuntimeStatus();
  const agents = Array.isArray(runtime?.agents)
    ? runtime.agents
    : (Array.isArray(status.agents) ? status.agents : []);
  const agentText = agents
    .slice(0, 4)
    .map((agent) => `${agent.displayName || agent.agentType || agent.agentKey || 'agent'}${agent.version ? ` v${agent.version}` : ''}`)
    .join('、');

  const running = Boolean(sidecar?.isRunning());
  const stateLabel = STATE_LABELS[status.state] || status.state;
  const autoStart = loginItemEnabled();

  return Menu.buildFromTemplate([
    {
      label: device
        ? `设备 #${device.deviceId}${device.deviceName ? ` · ${device.deviceName}` : ''}`
        : '未配对',
      enabled: false,
    },
    {
      label: status.state === 'connected' && agentText
        ? `已连接 · ${agentText}`
        : `状态：${stateLabel}`,
      enabled: false,
    },
    { type: 'separator' },
    { label: '打开本机页面', click: () => focusOrOpenPairing() },
    { label: '打开网页控制台', click: () => openConsole() },
    { label: '打开接入教程', click: () => openDocs() },
    { label: '查看日志', click: () => openLogs() },
    { type: 'separator' },
    running
      ? {
        label: '暂停本机 Sidecar',
        click: () => { pauseSidecar().catch(() => {}); },
      }
      : {
        label: device ? '恢复本机 Sidecar' : '配对并启动…',
        click: () => { resumeSidecar(); },
      },
    { label: '重新配对…', click: () => openPairing({ repaire: true }) },
    { type: 'separator' },
    {
      label: app.isPackaged ? '开机自启' : '开机自启（打包后生效）',
      type: 'checkbox',
      checked: autoStart,
      click: (item) => toggleAutoStart(item.checked),
    },
    { label: '打开 GitHub Releases…', click: () => { shell.openExternal(RELEASES_URL).catch(() => {}); } },
    { type: 'separator' },
    {
      label: '退出',
      click: () => { app.isQuitting = true; app.quit(); },
    },
  ]);
}

function focusOrOpenPairing() {
  if (win && !win.isDestroyed()) {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    return;
  }
  openPairing();
}

function openConsole() {
  const raw = device?.serverUrl;
  if (!raw) {
    openPairing();
    return;
  }
  try {
    const url = new URL(raw);
    if (url.protocol === 'http:' || url.protocol === 'https:') {
      shell.openExternal(url.origin).catch((err) => {
        logger?.error(`[desktop] 打开控制台失败：${err.message}`);
      });
    }
  } catch (err) {
    logger?.error(`[desktop] 控制台地址无效：${err.message}`);
  }
}

async function openDocs() {
  const base = device?.serverUrl;
  if (!base) return { ok: false, error: '请先完成配对' };
  try {
    const target = new URL('/docs', base).toString();
    await shell.openExternal(target);
    return { ok: true, url: target };
  } catch (err) {
    logger?.error(`[desktop] 打开接入教程失败：${err.message}`);
    return { ok: false, error: '无法打开浏览器' };
  }
}

function openLogs() {
  shell.openPath(paths.logDir).catch((err) => {
    logger?.error(`[desktop] 打开日志目录失败：${err.message}`);
  });
}

async function pauseSidecar() {
  if (!sidecar) return;
  await sidecar.stop();
  setLocalStatus({ state: 'paused' });
}

function resumeSidecar() {
  if (!device) {
    openPairing();
    return;
  }
  const started = sidecar?.start();
  if (!started) openPairing();
  refreshTray();
}

function openPairing({ repaire = false } = {}) {
  if (win && !win.isDestroyed()) {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    if (repaire && !win.webContents.isDestroyed()) {
      if (win.webContents.isLoadingMainFrame()) pendingRepaire = true;
      else win.webContents.send('desktop:repaire');
    }
    return;
  }

  const rendererIndex = path.join(__dirname, 'renderer', 'index.html');
  const rendererUrl = pathToFileURL(rendererIndex).toString();
  pendingRepaire = false;

  win = new BrowserWindow({
    width: 460,
    height: 720,
    resizable: false,
    minimizable: false,
    maximizable: false,
    show: false,
    title: 'Agent Sidecar',
    icon: path.join(__dirname, 'assets', 'icon.ico'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.setMenuBarVisibility(false);

  // 配对页不打开新窗口，也不允许导航到本地文件以外的地址。
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event, target) => {
    const current = win && !win.isDestroyed() ? win.webContents.getURL() : '';
    if (target === current || target === rendererUrl || target.startsWith(`${rendererUrl}?`)) return;
    event.preventDefault();
  });
  win.webContents.on('did-finish-load', () => {
    if (!pendingRepaire) return;
    pendingRepaire = false;
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
      win.webContents.send('desktop:repaire');
    }
  });

  win.once('ready-to-show', () => { win?.show(); });
  win.on('closed', () => { win = null; });
  win.loadFile(rendererIndex, {
    query: { repaire: repaire ? '1' : '0' },
  }).catch((err) => {
    logger?.error(`[desktop] 加载配对页面失败：${err.message}`);
  });
}

/** 只接受本地 renderer/index.html（允许 ?query / #hash），拒绝其它页面调用 IPC。 */
function isTrustedRendererUrl(candidate) {
  let url;
  let expected;
  try {
    url = new URL(String(candidate || ''));
    expected = new URL(RENDERER_URL);
  } catch {
    return false;
  }
  if (url.protocol !== 'file:' || expected.protocol !== 'file:') return false;
  // file URL 的 host 必须为空（或与本地 renderer 完全一致），拒绝 file://host/... 形式。
  if (url.host !== expected.host) return false;

  let actualPath;
  let expectedPath;
  try {
    actualPath = decodeURIComponent(url.pathname).replace(/\\/g, '/');
    expectedPath = decodeURIComponent(expected.pathname).replace(/\\/g, '/');
  } catch {
    return false;
  }
  if (process.platform === 'win32') {
    return actualPath.toLowerCase() === expectedPath.toLowerCase();
  }
  return actualPath === expectedPath;
}

function isTrustedSender(event) {
  try {
    const url = event?.senderFrame?.url || event?.sender?.getURL?.() || '';
    return isTrustedRendererUrl(url);
  } catch {
    return false;
  }
}

/** 所有 IPC 的统一入口：先校验发送方，再交给业务 handler。 */
function handleIpc(channel, listener) {
  ipcMain.handle(channel, (event, ...args) => {
    if (!isTrustedSender(event)) throw new Error('拒绝来自非本地页面的请求');
    return listener(event, ...args);
  });
}

function registerIpc() {
  handleIpc('desktop:state', () => ({
    paired: Boolean(device),
    deviceId: device?.deviceId || null,
    deviceName: device?.deviceName || '',
    serverUrl: device?.serverUrl || '',
    appVersion: app.getVersion(),
    openAtLogin: loginItemEnabled(),
    status: freshRuntimeStatus() || status,
  }));

  // 本机诊断只运行固定命令，渲染层不能传入命令。
  // Agent 检测复用 sidecar/src/env-check.mjs（与设备页同一套发现逻辑）。
  handleIpc('desktop:diagnostics', async () => {
    try {
      const diagnostics = await collectDiagnostics({ environmentDetector: detectEnvironment });
      return { ok: true, diagnostics, checkedAt: new Date().toISOString() };
    } catch (err) {
      logger?.error(`[desktop] 本机诊断失败：${err.message}`);
      return { ok: false, error: '本机诊断失败' };
    }
  });

  handleIpc('desktop:open-docs', async () => openDocs());

  handleIpc('desktop:check-update', () => checkForUpdates(true));

  handleIpc('desktop:set-login-item', (_event, enabled) => {
    const value = enabled === true;
    const ok = toggleAutoStart(value);
    return {
      ok,
      openAtLogin: ok ? value : loginItemEnabled(),
      devMode: !app.isPackaged,
      error: ok ? '' : '设置开机自启失败',
    };
  });

  handleIpc('desktop:pair', async (_event, payload) => {
    if (pairing) return { ok: false, error: '正在配对，请稍候' };

    const input = payload && typeof payload === 'object' ? payload : {};
    const hadDevice = Boolean(device);
    // 用户主动暂停时，重配对失败后不能擅自恢复运行。
    const wasPaused = status.state === 'paused';
    pairing = true;
    try {
      // 重新配对：先停掉旧进程，避免旧 token 继续持有连接。
      if (hadDevice && sidecar) {
        await sidecar.stop().catch((err) => {
          logger?.error(`[desktop] 重新配对前停止 Sidecar 失败：${err.message}`);
        });
        setLocalStatus({ state: 'stopped' });
      }

      const claimed = await claimDevice({
        serverUrl: input.serverUrl,
        code: input.code,
        deviceName: input.deviceName,
        sidecarVersion: app.getVersion(),
      });

      // saveDevice 在 safeStorage 不可用时抛错，绝不写明文 token。
      saveDevice(paths, safeStorage, claimed);

      // 直接使用云端返回并已落盘的设备信息，不再依赖 loadDevice 成功。
      device = {
        serverUrl: claimed.serverUrl,
        deviceId: claimed.deviceId,
        deviceName: claimed.deviceName || '',
        token: claimed.token,
      };

      // 回读只用于一致性校验：失败时必须清空内存与磁盘，不能保留旧设备。
      const verified = loadDevice(paths, safeStorage);
      if (!verified) {
        device = null;
        clearDevice(paths);
        logger?.setSecret('');
        throw new Error('设备信息写入后无法读取，已清除本地设备，请重新生成配对码配对');
      }

      // 必须通过 setSecret 更新日志脱敏密钥，而不是只重新赋值变量。
      logger?.setSecret(device.token);
      logger?.setPaths(logRedactionPaths());
      logger?.info(`[desktop] 配对成功：设备 #${device.deviceId}`);

      setLocalStatus({ state: 'starting' });
      sidecar?.start();
      refreshTray();
      return {
        ok: true,
        deviceId: device.deviceId,
        deviceName: device.deviceName,
        serverUrl: device.serverUrl,
      };
    } catch (err) {
      const message = String(err?.message || err);
      logger?.error(`[desktop] 配对失败：${message}`);
      if (hadDevice && device) {
        // 重新配对失败：旧设备仍然有效；用户之前若主动暂停，保持暂停。
        if (wasPaused) {
          setLocalStatus({ state: 'paused' });
        } else {
          try { sidecar?.start(); } catch {}
        }
      } else {
        device = null;
        setLocalStatus({ state: 'unpaired' });
      }
      refreshTray();
      return { ok: false, error: message };
    } finally {
      pairing = false;
    }
  });

  handleIpc('desktop:workspaces:list', () => ({
    ok: true,
    paired: Boolean(device),
    workspaces: workspaceSummaries(),
  }));

  handleIpc('desktop:workspaces:add', async (_event, input) => {
    if (!device) return { ok: false, error: '请先完成配对，再添加工作区' };

    const validated = validateWorkspacePath(input);
    if (!validated.ok) return { ok: false, error: validated.error };

    try {
      const added = await addWorkspaceViaCli(validated.path);
      logger?.setPaths(logRedactionPaths());
      logger?.info(`[desktop] 已登记工作区 ${added.ref}`);
      return { ok: true, workspace: { ref: added.ref, name: added.name } };
    } catch (err) {
      const message = String(err?.message || err);
      logger?.error(`[desktop] 添加工作区失败：${message}`);
      return { ok: false, error: message };
    }
  });

  handleIpc('desktop:workspaces:remove', async (_event, ref) => {
    const value = String(ref ?? '').trim();
    if (!WORKSPACE_REF_RE.test(value)) return { ok: false, error: '绑定 ID 格式不正确' };
    try {
      const removed = removeWorkspaceEntry(paths.sidecarHome, value);
      // 移除后重新计算日志脱敏路径，避免已移除目录继续参与替换。
      logger?.setPaths(logRedactionPaths());
      logger?.info(`[desktop] 已移除工作区 ${removed.ref}`);
      return { ok: true, workspace: { ref: removed.ref, name: removed.name } };
    } catch (err) {
      const message = String(err?.message || err);
      logger?.error(`[desktop] 移除工作区失败：${message}`);
      return { ok: false, error: message };
    }
  });

  // 渲染层只能复制工作区绑定 ID，不能借剪贴板读写任意内容。
  handleIpc('desktop:copy-text', (_event, text) => {
    const value = String(text ?? '');
    if (!WORKSPACE_REF_RE.test(value)) return false;
    clipboard.writeText(value);
    return true;
  });

  handleIpc('desktop:open-console', () => { openConsole(); return true; });
  handleIpc('desktop:retry', () => {
    if (!device) {
      openPairing();
      return false;
    }
    return Boolean(sidecar?.start());
  });
  handleIpc('desktop:close', () => { win?.close(); return true; });
}

function loadSettings() {
  try {
    const value = JSON.parse(fs.readFileSync(paths.settingsFile, 'utf8'));
    return value && typeof value === 'object' ? value : {};
  } catch {
    return {};
  }
}

function saveSettings(next) {
  try {
    fs.mkdirSync(paths.root, { recursive: true });
    fs.writeFileSync(paths.settingsFile, JSON.stringify(next, null, 2));
  } catch (err) {
    logger?.error(`[desktop] 保存设置失败：${err.message}`);
  }
}

function loginItemEnabled() {
  // 开发态不注册系统自启项，以 settings.json 中的用户选择为准。
  if (!app.isPackaged) return loadSettings().openAtLogin !== false;
  try {
    return Boolean(app.getLoginItemSettings().openAtLogin);
  } catch {
    return loadSettings().openAtLogin !== false;
  }
}

/** 首次启动写入默认值：打包态默认开机自启（用户可在托盘或界面关闭）。 */
function applyLoginItem() {
  const settings = loadSettings();
  const desired = settings.openAtLogin !== false;
  if (app.isPackaged) {
    try {
      app.setLoginItemSettings({ openAtLogin: desired, args: ['--hidden'] });
    } catch (err) {
      logger?.error(`[desktop] 应用开机自启设置失败：${err.message}`);
      return;
    }
  } else {
    // 开发态只记录偏好，绝不把 Electron 开发二进制写入系统自启项。
    logger?.info('[desktop] 开发模式：跳过系统开机自启注册（打包安装后生效）');
  }
  if (settings.openAtLogin !== desired || settings.autoStart !== desired) {
    saveSettings({ ...settings, openAtLogin: desired, autoStart: desired });
  }
  // init 中托盘先于本函数创建；这里同步菜单勾选状态。
  refreshTray();
}

function toggleAutoStart(openAtLogin) {
  const enabled = openAtLogin === true;
  try {
    if (app.isPackaged) {
      app.setLoginItemSettings({ openAtLogin: enabled, args: ['--hidden'] });
    } else {
      logger?.info('[desktop] 开发模式：不写入系统自启项，仅保存设置');
    }
    saveSettings({ ...loadSettings(), openAtLogin: enabled, autoStart: enabled });
    logger?.info(`[desktop] 开机自启：${enabled ? '开' : '关'}${app.isPackaged ? '' : '（开发模式，打包后生效）'}`);
    return true;
  } catch (err) {
    logger?.error(`[desktop] 设置开机自启失败：${err.message}`);
    return false;
  } finally {
    refreshTray();
  }
}

function showMessageBox(options) {
  if (win && !win.isDestroyed()) return dialog.showMessageBox(win, options);
  return dialog.showMessageBox(options);
}

async function checkForUpdates(manual = false) {
  if (!manual) return null;
  shell.openExternal(RELEASES_URL).catch((err) => {
    logger?.error(`[desktop] 打开 Releases 失败：${err.message}`);
  });
  return { ok: true, opened: true, version: app.getVersion() };
}

const ENV_CHECK_TIMEOUT_MS = 45_000;
const ENV_CHECK_MAX_OUTPUT = 2 * 1024 * 1024;

/**
 * 本机环境自检：在独立子进程里调用 sidecar/src/env-check-cli.mjs，
 * 与云端设备页共用同一套「桌面版内置 CLI 发现 + 登录状态」逻辑。
 * 用子进程而不是 worker：env-check 使用同步 execFileSync，且脚本在 asar 外，
 * 不会卡住桌面窗口，也不受 asar 内 Worker 加载限制。
 */
function detectEnvironment() {
  return new Promise((resolve, reject) => {
    const entry = sidecarEntry(app);
    if (!entry || !fs.existsSync(entry)) {
      reject(new Error('找不到 Sidecar 入口文件'));
      return;
    }
    const script = path.join(path.dirname(entry), 'env-check-cli.mjs');
    if (!fs.existsSync(script)) {
      reject(new Error('找不到环境检测脚本'));
      return;
    }

    let settled = false;
    let child = null;
    let stdout = '';
    let stderr = '';
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child?.kill(); } catch { /* ignore */ }
      fn(value);
    };
    const timer = setTimeout(() => {
      finish(reject, new Error('环境检测超时，请稍后重试'));
    }, ENV_CHECK_TIMEOUT_MS);
    timer.unref?.();

    try {
      child = spawn(process.execPath, [script], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      finish(reject, err);
      return;
    }

    child.stdout.on('data', (buf) => {
      stdout = (stdout + buf.toString('utf8')).slice(-ENV_CHECK_MAX_OUTPUT);
    });
    child.stderr.on('data', (buf) => {
      stderr = (stderr + buf.toString('utf8')).slice(-4000);
    });
    child.once('error', (err) => finish(reject, err));
    child.once('close', (code) => {
      let payload = null;
      try {
        payload = JSON.parse(stdout.trim());
      } catch {
        // 解析失败时用 stderr 最后一行作为原因。
      }
      if (payload?.ok) {
        finish(resolve, payload.result);
        return;
      }
      const detail = stderr.trim().split(/\r?\n/).filter(Boolean).pop() || `退出码 ${code}`;
      finish(reject, new Error(payload?.error || detail));
    });
  });
}
