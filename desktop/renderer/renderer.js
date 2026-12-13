'use strict';

const STATE_LABELS = {
  starting: '启动中',
  connected: '已连接',
  disconnected: '未连接',
  stopped: '已停止',
  error: '异常',
  crashed: '意外退出，正在重试',
  paused: '已暂停',
  unpaired: '未配对',
};

const api = window.agentSidecar;
const $ = (id) => document.getElementById(id);

const pairedSection = $('paired');
const pairForm = $('pairForm');
const deviceLabel = $('deviceLabel');
const statusLabel = $('statusLabel');
const agentsLabel = $('agentsLabel');
const versionLabel = $('versionLabel');
const serverInput = $('serverUrl');
const codeInput = $('code');
const deviceNameInput = $('deviceName');
const errorLabel = $('error');
const successLabel = $('success');
const submitButton = $('submit');

const workspaceList = $('workspaceList');
const workspaceEmpty = $('workspaceEmpty');
const workspaceForm = $('workspaceForm');
const workspacePathInput = $('workspacePath');
const workspaceError = $('workspaceError');
const workspaceSuccess = $('workspaceSuccess');
const workspaceHint = $('workspaceHint');
const workspaceSubmit = $('workspaceSubmit');

const autoStartToggle = $('autoStartToggle');
const checkUpdateButton = $('checkUpdate');
const prefHint = $('prefHint');
const refreshDiagnosticsButton = $('refreshDiagnostics');
const openDocsButton = $('openDocs');
const diagRuntime = $('diagRuntime');
const diagAgents = $('diagAgents');
const diagHint = $('diagHint');

const wantsPairing = new URLSearchParams(window.location.search).get('repaire') === '1';
let paired = false;
let showPairForm = wantsPairing;
let busy = false;
let workspaceBusy = false;
let formPrefilled = false;
let lastPaired = null;
let successTimer = null;
let workspaceSuccessTimer = null;
let workspaceRequestId = 0;
let autoStartBusy = false;
let updateBusy = false;
let diagnosticsBusy = false;
let prefHintTimer = null;

function setError(text) {
  errorLabel.textContent = text || '';
}

function setSuccess(text) {
  clearTimeout(successTimer);
  successLabel.textContent = text || '';
  successLabel.hidden = !text;
  if (text) {
    successTimer = setTimeout(() => {
      successLabel.textContent = '';
      successLabel.hidden = true;
    }, 4000);
  }
}

function setWorkspaceError(text) {
  workspaceError.textContent = text || '';
}

function setWorkspaceSuccess(text) {
  clearTimeout(workspaceSuccessTimer);
  workspaceSuccess.textContent = text || '';
  workspaceSuccess.hidden = !text;
  if (text) {
    workspaceSuccessTimer = setTimeout(() => {
      workspaceSuccess.textContent = '';
      workspaceSuccess.hidden = true;
    }, 4000);
  }
}

function setPrefHint(text) {
  clearTimeout(prefHintTimer);
  prefHint.textContent = text || '';
  prefHint.hidden = !text;
  if (text) {
    prefHintTimer = setTimeout(() => {
      prefHint.textContent = '';
      prefHint.hidden = true;
    }, 6000);
  }
}

function renderAutoStart(state) {
  if (!autoStartToggle || autoStartBusy) return;
  autoStartToggle.checked = Boolean(state?.openAtLogin);
}

const DIAG_RUNTIME = [
  ['git', 'Git'],
  ['node', 'Node.js'],
  ['npm', 'npm'],
];

function diagState(item) {
  if (!item) return 'unknown';
  if (item.pending) return 'pending';
  if (!item.available) return 'false';
  if (item.authStatus === 'not_logged_in') return 'warn';
  return 'true';
}

function diagText(item) {
  if (item?.pending) return '检测中…';
  if (!item) return '未知';
  if (!item.available) {
    const error = String(item.error || '').trim();
    return error ? `不可用 · ${error.slice(0, 60)}` : '不可用';
  }
  const parts = ['可用'];
  const version = String(item.version || '').trim();
  if (version) parts.push(version);
  if (item.authStatus === 'logged_in') parts.push('已登录');
  else if (item.authStatus === 'not_logged_in') parts.push('未登录');
  else if (item.authStatus === 'unknown') parts.push('登录状态未知');
  return parts.join(' · ');
}

function renderDiagRow(container, label, item) {
  if (!container) return;
  const row = document.createElement('div');
  row.className = 'row';
  const name = document.createElement('span');
  name.textContent = label;
  const value = document.createElement('strong');
  value.className = 'diag';
  value.dataset.available = diagState(item);
  value.textContent = diagText(item);
  const title = [item?.error, item?.hint, item?.installHint].filter(Boolean).join('\n');
  if (title) value.title = title;
  row.appendChild(name);
  row.appendChild(value);
  container.appendChild(row);
}

function resetDiagContainers() {
  if (diagRuntime) {
    diagRuntime.innerHTML = '';
    renderDiagRow(diagRuntime, '环境', { pending: true });
  }
  if (diagAgents) {
    diagAgents.innerHTML = '';
    renderDiagRow(diagAgents, 'Agent', { pending: true });
  }
}

function renderRuntime(runtime) {
  if (!diagRuntime) return;
  diagRuntime.innerHTML = '';
  for (const [key, fallback] of DIAG_RUNTIME) {
    const item = runtime?.[key];
    renderDiagRow(diagRuntime, item?.label || fallback, item);
  }
}

function renderAgentDiagnostics(agents) {
  if (!diagAgents) return;
  diagAgents.innerHTML = '';
  if (!agents.length) {
    renderDiagRow(diagAgents, 'Agent', {
      available: false,
      error: '没有上报（通常是旧版 Sidecar，请升级）',
    });
    return;
  }
  for (const agent of agents) {
    renderDiagRow(diagAgents, String(agent.label || agent.key || 'Agent'), agent);
  }
}

function renderHints(hints) {
  const lines = (Array.isArray(hints) ? hints : [])
    .map((hint) => String(hint?.text || hint || '').trim())
    .filter(Boolean);
  diagHint.textContent = lines.join('\n');
  diagHint.hidden = lines.length === 0;
}

function renderDiagnostics(payload) {
  if (!payload?.ok || !payload.diagnostics) {
    resetDiagContainers();
    diagHint.textContent = payload?.error || '本机诊断失败';
    diagHint.hidden = false;
    return;
  }

  const diagnostics = payload.diagnostics;
  renderRuntime(diagnostics);
  renderAgentDiagnostics(Array.isArray(diagnostics.agents) ? diagnostics.agents : []);
  renderHints(diagnostics.hints);
}

async function refreshDiagnostics() {
  if (!api?.getDiagnostics || diagnosticsBusy) return;
  diagnosticsBusy = true;
  refreshDiagnosticsButton.disabled = true;
  refreshDiagnosticsButton.textContent = '检测中…';
  resetDiagContainers();
  diagHint.hidden = true;
  try {
    const payload = await api.getDiagnostics();
    renderDiagnostics(payload);
  } catch (err) {
    renderDiagnostics({ ok: false, error: `本机诊断失败：${err?.message || err}` });
  } finally {
    diagnosticsBusy = false;
    refreshDiagnosticsButton.disabled = false;
    refreshDiagnosticsButton.textContent = '刷新';
  }
}

function renderVisibility() {
  pairedSection.hidden = showPairForm;
  pairForm.hidden = !showPairForm;
  renderWorkspaceAvailability();
}

function renderWorkspaceAvailability() {
  const disabled = !paired || workspaceBusy;
  workspacePathInput.disabled = disabled;
  workspaceSubmit.disabled = disabled;
  // 未配对时总是提示先配对（配对表单打开也一样）。
  workspaceHint.hidden = paired;
}

function prefillFromState(state) {
  if (!state) return;
  // 本地用户（如 http://127.0.0.1:3000）不能用默认的线上地址覆盖。
  if (state.serverUrl) serverInput.value = state.serverUrl;
  if (state.deviceName) deviceNameInput.value = state.deviceName;
}

async function showRepairForm() {
  showPairForm = true;
  formPrefilled = false;
  renderVisibility();
  setError('');
  setSuccess('');
  codeInput.value = '';
  try {
    const state = await api?.getState?.();
    if (state) {
      prefillFromState(state);
      formPrefilled = true;
    }
  } catch {
    // 读状态失败时保留用户当前输入。
  }
  codeInput.focus();
}

function formatAgents(agents) {
  if (!Array.isArray(agents) || !agents.length) return '—';
  return agents
    .map((agent) => {
      const type = agent.agentType || agent.agentKey || 'agent';
      return agent.version ? `${type} v${agent.version}` : type;
    })
    .join('、');
}

function renderState(state) {
  paired = Boolean(state?.paired);
  const runtime = state?.status && typeof state.status === 'object' ? state.status : {};
  const runtimeState = runtime.state || 'starting';

  deviceLabel.textContent = paired
    ? `#${state.deviceId ?? '?'}${state.deviceName ? ` · ${state.deviceName}` : ''}`
    : '—';
  statusLabel.textContent = STATE_LABELS[runtimeState] || runtimeState;
  statusLabel.dataset.state = runtimeState;
  agentsLabel.textContent = formatAgents(runtime.agents);
  versionLabel.textContent = state?.appVersion ? `v${state.appVersion}` : '—';
  renderAutoStart(state);

  if (!paired) showPairForm = true;
  if (showPairForm && !formPrefilled) {
    // 首次进入配对/重新配对时使用当前设备信息预填，之后不覆盖用户输入。
    prefillFromState(state);
    formPrefilled = true;
  }
  renderVisibility();

  if (lastPaired !== paired) {
    lastPaired = paired;
    refreshWorkspaces().catch(() => {});
  }
}

async function refresh() {
  if (!api) {
    setError('桌面端桥接未加载，请重新打开应用');
    return;
  }
  try {
    const state = await api.getState();
    renderState(state);
  } catch (err) {
    setError(`读取状态失败：${err?.message || err}`);
  }
}

function renderWorkspaceList(items) {
  workspaceList.replaceChildren();
  const list = Array.isArray(items) ? items : [];
  workspaceEmpty.hidden = list.length > 0;

  for (const item of list) {
    const li = document.createElement('li');
    li.className = 'workspace-item';

    const meta = document.createElement('div');
    meta.className = 'meta';
    const name = document.createElement('div');
    name.className = 'name';
    name.textContent = item.name || '未命名工作区';
    const code = document.createElement('code');
    code.textContent = item.ref || '';
    meta.append(name, code);

    const copyButton = document.createElement('button');
    copyButton.type = 'button';
    copyButton.className = 'ghost small';
    copyButton.textContent = '复制 ID';
    copyButton.addEventListener('click', async () => {
      try {
        const ok = await api.copyText(item.ref);
        setWorkspaceSuccess(ok ? `已复制 ${item.ref}` : '复制失败，请手动选择绑定 ID');
        if (!ok) {
          // 兜底：选中文本便于手动复制。
          const range = document.createRange();
          range.selectNodeContents(code);
          const selection = window.getSelection();
          selection.removeAllRanges();
          selection.addRange(range);
        }
      } catch (err) {
        setWorkspaceError(`复制失败：${err?.message || err}`);
      }
    });

    const removeButton = document.createElement('button');
    removeButton.type = 'button';
    removeButton.className = 'ghost small danger';
    removeButton.textContent = '删除';
    removeButton.addEventListener('click', async () => {
      const label = item.name || item.ref || '该工作区';
      if (!window.confirm(
        `从本机移除工作区「${label}」？\n\n`
        + '只移除本机登记，不会删除磁盘文件。\n'
        + '网页上已绑定的项目需要重新添加并绑定。'
      )) return;
      removeButton.disabled = true;
      try {
        const result = await api.removeWorkspace(item.ref);
        if (!result?.ok) {
          setWorkspaceError(result?.error || '移除工作区失败');
          return;
        }
        setWorkspaceSuccess(`已移除 ${result.workspace?.name || item.ref}`);
        await refreshWorkspaces();
      } catch (err) {
        setWorkspaceError(`移除工作区失败：${err?.message || err}`);
      } finally {
        removeButton.disabled = false;
      }
    });

    li.append(meta, copyButton, removeButton);
    workspaceList.append(li);
  }
}

async function refreshWorkspaces() {
  if (!api) return;
  const requestId = ++workspaceRequestId;
  try {
    const result = await api.listWorkspaces();
    if (requestId !== workspaceRequestId) return;
    if (result?.ok) {
      renderWorkspaceList(result.workspaces);
    } else {
      setWorkspaceError(result?.error || '读取工作区失败');
    }
  } catch (err) {
    if (requestId !== workspaceRequestId) return;
    setWorkspaceError(`读取工作区失败：${err?.message || err}`);
  }
}

pairForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (busy || !api) return;

  const payload = {
    serverUrl: serverInput.value.trim(),
    code: codeInput.value.trim(),
    deviceName: deviceNameInput.value.trim(),
  };
  if (!payload.serverUrl || !payload.code || !payload.deviceName) {
    setError('请填写服务器地址、配对码和设备名称');
    return;
  }

  busy = true;
  setError('');
  setSuccess('');
  submitButton.disabled = true;
  submitButton.textContent = '配对中…';
  try {
    const result = await api.pair(payload);
    if (result?.ok) {
      showPairForm = false;
      formPrefilled = false;
      codeInput.value = '';
      renderVisibility();
      setSuccess(`配对成功：设备 #${result.deviceId ?? '?'}${result.deviceName ? ` · ${result.deviceName}` : ''}`);
      await refresh();
      await refreshWorkspaces();
    } else {
      setError(result?.error || '配对失败');
    }
  } catch (err) {
    setError(`配对失败：${err?.message || err}`);
  } finally {
    busy = false;
    submitButton.disabled = false;
    submitButton.textContent = '配对';
  }
});

workspaceForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (workspaceBusy || !api) return;
  if (!paired) {
    setWorkspaceError('请先完成配对，再添加工作区');
    return;
  }

  const workspacePath = workspacePathInput.value.trim();
  if (!workspacePath) {
    setWorkspaceError('请输入工作区绝对路径');
    return;
  }

  workspaceBusy = true;
  setWorkspaceError('');
  setWorkspaceSuccess('');
  renderWorkspaceAvailability();
  workspaceSubmit.textContent = '添加中…';
  try {
    const result = await api.addWorkspace(workspacePath);
    if (!result?.ok) throw new Error(result?.error || '添加工作区失败');
    workspacePathInput.value = '';
    const added = result.workspace || {};
    setWorkspaceSuccess(`已添加：${added.name || '工作区'}（${added.ref || ''}）`);
    await refreshWorkspaces();
  } catch (err) {
    setWorkspaceError(err?.message || '添加工作区失败');
  } finally {
    workspaceBusy = false;
    workspaceSubmit.textContent = '添加工作区';
    renderWorkspaceAvailability();
  }
});

autoStartToggle.addEventListener('change', async () => {
  if (autoStartBusy || !api?.setLoginItem) return;
  const desired = autoStartToggle.checked;
  autoStartBusy = true;
  autoStartToggle.disabled = true;
  try {
    const result = await api.setLoginItem(desired);
    if (!result?.ok) throw new Error(result?.error || '设置失败');
    autoStartToggle.checked = Boolean(result.openAtLogin);
    if (result.devMode) {
      setPrefHint('开发模式：仅保存设置，打包安装后生效');
    } else {
      setPrefHint(result.openAtLogin ? '已开启开机自启' : '已关闭开机自启');
    }
  } catch (err) {
    autoStartToggle.checked = !desired;
    setPrefHint(`设置开机自启失败：${err?.message || err}`);
  } finally {
    autoStartBusy = false;
    autoStartToggle.disabled = false;
  }
});

checkUpdateButton.addEventListener('click', async () => {
  if (updateBusy || !api?.checkUpdate) return;
  updateBusy = true;
  checkUpdateButton.disabled = true;
  checkUpdateButton.textContent = '打开中…';
  try {
    const result = await api.checkUpdate();
    if (result?.opened) {
      setPrefHint('已打开 GitHub Releases 页面');
    } else {
      setPrefHint(result?.error || '无法打开 GitHub Releases 页面');
    }
  } catch (err) {
    setPrefHint(`检查更新失败：${err?.message || err}`);
  } finally {
    updateBusy = false;
    checkUpdateButton.disabled = false;
    checkUpdateButton.textContent = '打开 GitHub Releases';
  }
});

refreshDiagnosticsButton.addEventListener('click', () => {
  refreshDiagnostics().catch(() => {});
});

openDocsButton?.addEventListener('click', () => {
  api?.openDocs?.().catch(() => {});
});

$('openConsole').addEventListener('click', () => {
  api?.openConsole().catch(() => {});
});

$('retrySidecar').addEventListener('click', async () => {
  try {
    await api?.retry();
    setTimeout(() => { refresh().catch(() => {}); }, 600);
  } catch (err) {
    setError(`重试失败：${err?.message || err}`);
  }
});

$('rePair').addEventListener('click', showRepairForm);
api?.onRepaire?.(showRepairForm);

$('closeWindow').addEventListener('click', () => {
  api?.close().catch(() => {});
});

refresh()
  .then(() => {
    refreshWorkspaces().catch(() => {});
    refreshDiagnostics().catch(() => {});
  })
  .catch(() => {});
setInterval(() => {
  if (!document.hidden) refresh().catch(() => {});
}, 2000);
