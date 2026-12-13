'use strict';

const { spawn, execFile, execFileSync } = require('node:child_process');
const { EventEmitter } = require('node:events');

const MAX_BACKOFF_MS = 30_000;
const STOP_GRACE_MS = 3_000;
// 连续运行 30 秒后认为进程已稳定，下次崩溃重新从 1s 退避开始。
const STABLE_MS = 30_000;
const MAX_LINE_BUFFER = 64 * 1024;

/** 指数退避：1s、2s、4s、8s、16s、30s（上限）。 */
function backoffDelay(attempt) {
  const n = Math.max(0, Math.floor(Number(attempt) || 0));
  return Math.min(MAX_BACKOFF_MS, 1000 * 2 ** Math.min(5, n));
}

/**
 * Sidecar 环境契约（见 P3.5 计划「关键约定」）。
 * token 只通过环境变量传给子进程，不进入命令行参数。
 */
function buildSidecarEnv({
  serverUrl,
  token,
  deviceId,
  deviceName,
  sidecarHome,
  baseEnv = process.env,
  permissionMode = 'ask',
} = {}) {
  const env = {
    ...baseEnv,
    ELECTRON_RUN_AS_NODE: '1',
    SIDECAR_SERVER_URL: serverUrl,
    SIDECAR_DEVICE_TOKEN: token,
    SIDECAR_HOME: sidecarHome,
    SIDECAR_PERMISSION_MODE: permissionMode || 'ask',
  };
  // 设备 ID/名称是可选项：配对成功后由桌面端一并传入。
  if (deviceId !== undefined && deviceId !== null && String(deviceId) !== '') {
    env.SIDECAR_DEVICE_ID = String(deviceId);
  }
  if (deviceName) env.SIDECAR_DEVICE_NAME = String(deviceName);
  return env;
}

/**
 * Sidecar 必须显式带 `run` 子命令。
 * 不带子命令时 main.mjs 会打印 usage 并以 code=2 退出，桌面端会误判为崩溃并无限重试。
 */
function buildSidecarArgs(entry) {
  return [entry, 'run'];
}

/** Windows 用 taskkill /T 带走 ACP 子进程；POSIX 尝试进程组。 */
function killTree(pid) {
  const value = Number(pid);
  if (!Number.isInteger(value) || value <= 0) return;
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/PID', String(value), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 5000,
      });
      return;
    }
    process.kill(-value, 'SIGKILL');
  } catch {
    try { process.kill(value, 'SIGKILL'); } catch {}
  }
}

/**
 * 异步结束进程树。Windows 上必须在父进程仍存活时执行 taskkill /T，
 * 否则父进程先退出后，ACP 等孙进程会残留。
 */
function killTreeAsync(pid) {
  const value = Number(pid);
  if (!Number.isInteger(value) || value <= 0) return Promise.resolve(false);
  return new Promise((resolve) => {
    if (process.platform === 'win32') {
      execFile(
        'taskkill',
        ['/PID', String(value), '/T', '/F'],
        { stdio: 'ignore', windowsHide: true, timeout: 5000 },
        (err) => resolve(!err),
      );
      return;
    }
    try {
      process.kill(-value, 'SIGKILL');
      resolve(true);
    } catch {
      try {
        process.kill(value, 'SIGKILL');
        resolve(true);
      } catch {
        resolve(false);
      }
    }
  });
}

function createSidecarProcess({ entry, logger, getDevice, onStatus } = {}) {
  const emitter = new EventEmitter();
  let child = null;
  let stopped = true;
  let attempt = 0;
  let restartTimer = null;
  let stableTimer = null;
  let lastExit = null;

  function log(level, text) {
    try { logger?.[level]?.(text); } catch {}
  }

  function setStatus(state, extra = {}) {
    const payload = { state, ...extra };
    try { emitter.emit('status', payload); } catch (err) {
      log('error', `状态事件处理失败：${err.message}`);
    }
    try { onStatus?.(payload); } catch (err) {
      log('error', `状态回调失败：${err.message}`);
    }
  }

  function clearRestart() {
    clearTimeout(restartTimer);
    restartTimer = null;
  }

  function clearStable() {
    clearTimeout(stableTimer);
    stableTimer = null;
  }

  function readDevice() {
    let device;
    try {
      device = typeof getDevice === 'function' ? getDevice() : null;
    } catch (err) {
      log('error', `读取设备信息失败：${err.message}`);
      return null;
    }
    if (!device || typeof device !== 'object') return null;
    if (typeof device.serverUrl !== 'string' || !device.serverUrl.trim()) return null;
    if (typeof device.token !== 'string' || !device.token.trim()) return null;
    if (typeof device.sidecarHome !== 'string' || !device.sidecarHome.trim()) return null;
    return device;
  }

  function scheduleRestart(delay) {
    if (stopped) return;
    clearRestart();
    restartTimer = setTimeout(() => {
      restartTimer = null;
      if (stopped) return;
      const device = readDevice();
      if (!device) {
        setStatus('unpaired');
        return;
      }
      spawnChild(device);
    }, delay);
  }

  function attachPipe(stream, level) {
    if (!stream) return;
    stream.setEncoding('utf8');
    let buffer = '';
    const flush = (line) => {
      if (line.trim()) log(level, line.replace(/\r$/, ''));
    };
    stream.on('data', (chunk) => {
      buffer += chunk;
      let index = buffer.indexOf('\n');
      while (index >= 0) {
        flush(buffer.slice(0, index));
        buffer = buffer.slice(index + 1);
        index = buffer.indexOf('\n');
      }
      // 防止上游输出没有换行时无限占用内存。
      if (buffer.length > MAX_LINE_BUFFER) {
        flush(`${buffer.slice(0, MAX_LINE_BUFFER)}…`);
        buffer = '';
      }
    });
    stream.on('end', () => {
      if (buffer) flush(buffer);
      buffer = '';
    });
  }

  function spawnChild(device) {
    if (stopped) return false;
    if (!entry) {
      setStatus('error', { error: 'Sidecar 入口文件不存在' });
      log('error', 'Sidecar 入口文件未配置');
      return false;
    }

    setStatus('starting');
    let env;
    try {
      env = buildSidecarEnv({
        serverUrl: device.serverUrl,
        token: device.token,
        deviceId: device.deviceId,
        deviceName: device.deviceName,
        sidecarHome: device.sidecarHome,
        permissionMode: device.permissionMode,
      });
    } catch (err) {
      setStatus('error', { error: err.message });
      log('error', `构造 Sidecar 环境失败：${err.message}`);
      return false;
    }

    let childProc;
    try {
      childProc = spawn(process.execPath, buildSidecarArgs(entry), {
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      setStatus('error', { error: err.message });
      log('error', `Sidecar 启动失败：${err.message}`);
      const delay = backoffDelay(attempt);
      attempt += 1;
      scheduleRestart(delay);
      return false;
    }

    child = childProc;
    let finished = false;

    function finish(code, signal, error) {
      if (finished) return;
      finished = true;
      clearStable();
      if (child === childProc) child = null;

      lastExit = {
        code: code ?? null,
        signal: signal ?? null,
        error: error?.message || '',
      };

      if (stopped) {
        setStatus('stopped', { code: lastExit.code, signal: lastExit.signal });
        return;
      }

      // 第一次退出等待 1s，之后 2s、4s…最长 30s。
      const delay = backoffDelay(attempt);
      attempt += 1;
      setStatus('crashed', {
        code: lastExit.code,
        signal: lastExit.signal,
        error: lastExit.error,
        retryInMs: delay,
      });
      log(
        'error',
        `Sidecar 退出 code=${lastExit.code ?? 'null'} signal=${lastExit.signal ?? 'null'}`
        + `${lastExit.error ? ` error=${lastExit.error}` : ''}，${delay}ms 后重启`,
      );
      scheduleRestart(delay);
    }

    childProc.on('error', (err) => {
      log('error', `Sidecar 进程错误：${err.message}`);
      if (childProc.pid) {
        setStatus('error', { error: err.message });
        return;
      }
      finish(null, null, err);
    });
    childProc.on('exit', (code, signal) => finish(code, signal));

    attachPipe(childProc.stdout, 'info');
    attachPipe(childProc.stderr, 'error');

    stableTimer = setTimeout(() => {
      stableTimer = null;
      if (child === childProc && !stopped) attempt = 0;
    }, STABLE_MS);

    return true;
  }

  function start() {
    if (child) return true;
    const device = readDevice();
    if (!device) {
      setStatus('unpaired');
      return false;
    }
    stopped = false;
    attempt = 0;
    clearRestart();
    return spawnChild(device);
  }

  function stop() {
    stopped = true;
    attempt = 0;
    clearRestart();
    clearStable();

    if (!child) {
      setStatus('stopped');
      return Promise.resolve();
    }

    const target = child;
    const pid = target.pid;

    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(forceTimer);
        if (child === target) child = null;
        resolve();
      };

      const forceTimer = setTimeout(() => {
        log('error', `Sidecar 未在 ${STOP_GRACE_MS}ms 内退出，强制结束进程树 pid=${pid}`);
        killTree(pid);
        // taskkill 也失败时至少结束父进程，避免 stop() 后仍在运行。
        try { target.kill(); } catch {}
        setStatus('stopped', { forced: true });
        finish();
      }, STOP_GRACE_MS);

      target.once('exit', finish);

      if (process.platform === 'win32') {
        // Windows 的 child.kill() 是立即 TerminateProcess，父进程一退出就
        // 无法再枚举孙进程。必须在父进程存活时先异步 taskkill /T /F。
        // 失败时不立刻 child.kill，留给 3 秒 forceTimer 在父进程存活时重试。
        killTreeAsync(pid).then((ok) => {
          if (done || ok) return;
          log('error', `taskkill 失败，将在 ${STOP_GRACE_MS}ms 兜底重试 pid=${pid}`);
        });
      } else {
        try {
          target.kill();
        } catch (err) {
          log('error', `结束 Sidecar 失败：${err.message}`);
          killTree(pid);
          setStatus('stopped', { forced: true });
          finish();
        }
      }
    });
  }

  return {
    start,
    stop,
    isRunning: () => Boolean(child),
    get pid() { return child?.pid || null; },
    get lastExit() { return lastExit; },
    on: (event, fn) => {
      emitter.on(event, fn);
      return () => emitter.off(event, fn);
    },
  };
}

module.exports = {
  createSidecarProcess,
  buildSidecarEnv,
  buildSidecarArgs,
  backoffDelay,
  killTree,
  killTreeAsync,
  MAX_BACKOFF_MS,
  STOP_GRACE_MS,
};
