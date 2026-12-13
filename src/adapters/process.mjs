// 子进程工具：ACP 与 CLI 两种 transport 共用。
// Windows 的 npm 全局命令通常是 .cmd/.bat，需要交给 cmd.exe；POSIX 用独立进程组便于整组清理。

import { spawn, execSync, execFileSync } from 'node:child_process';
import os from 'node:os';
import { buildCmdInvocation } from '../agents.mjs';
import { decodeOutput } from '../decode.mjs';

export function abortedError() {
  const err = new Error('步骤已取消或超时');
  err.code = 'ABORTED';
  return err;
}

/** 内部超时与用户取消分开：云端据此显示「执行超时」而不是「已停止」。 */
export function timedOutError() {
  const err = new Error('步骤执行超时');
  err.code = 'TIMEOUT';
  return err;
}

export function spawnFailureError(cause) {
  const reason = cause?.message || String(cause);
  const err = new Error(`Agent 进程启动失败：${reason}`);
  err.code = 'SPAWN_FAILED';
  return err;
}

/** spawn 失败时 pid 为 undefined；等 'error' 事件拿到原因，成功则立即返回。 */
export function waitForSpawnOutcome(child) {
  if (child.pid !== undefined) return Promise.resolve(null);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), 1000);
    timer.unref?.();
    child.once('error', (err) => {
      clearTimeout(timer);
      resolve(err);
    });
  });
}

/**
 * Windows：父进程先退出后 taskkill /T 找不到子进程，但子进程的 ParentProcessId
 * 仍指向旧 PID。用一次 WMI 快照做 BFS，清理残留的孙进程。
 */
function killWindowsDescendants(rootPid) {
  const pid = Number(rootPid);
  if (!Number.isInteger(pid) || pid <= 0) return;
  const script = [
    '$procs = Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId',
    `$front = @(${pid})`,
    '$all = @()',
    'while ($front.Count -gt 0) {',
    '  $next = @($procs | Where-Object { $front -contains [int]$_.ParentProcessId } | ForEach-Object { [int]$_.ProcessId })',
    '  $all += $next',
    '  $front = $next',
    '}',
    '$all | Sort-Object -Descending | ForEach-Object { Stop-Process -Id $_ -Force -ErrorAction SilentlyContinue }',
  ].join('; ');
  try {
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      stdio: 'ignore', timeout: 8000, windowsHide: true,
    });
  } catch { /* ignore */ }
}

export function killProcessTree(pid) {
  const value = Number(pid);
  if (!Number.isInteger(value) || value <= 0) return;
  if (process.platform === 'win32') {
    let killed = false;
    try {
      execSync(`taskkill /PID ${value} /T /F`, { stdio: 'ignore', timeout: 5000 });
      killed = true;
    } catch { /* parent may already be gone */ }
    // 父进程活着时 taskkill /T 已经清理整棵树；只有父进程先退出、taskkill 找不到时，
    // 才需要 WMI BFS 补杀重挂到旧 ParentProcessId 上的孙进程（PowerShell 启动较慢）。
    if (!killed) killWindowsDescendants(value);
    return;
  }
  try {
    // runAgentTurn/probeAgent 在 POSIX 上用 detached 建立独立进程组。
    process.kill(-value, 'SIGKILL');
  } catch {
    try { process.kill(value, 'SIGKILL'); } catch { /* ignore */ }
  }
}

export function stopTree(child, { graceMs = 3000 } = {}) {
  return new Promise((resolve) => {
    if (!child) return resolve();
    const pid = child.pid;
    let settled = false;
    try { child.stdin.end(); } catch {}

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // 父进程已经自行退出时不再 taskkill（否则会走 WMI BFS 补杀，正常结束会白等几秒）。
      // 只有在停止时父进程仍存活，才需要清理它名下的整棵进程树。
      if (pid && child.exitCode === null && child.signalCode === null) killProcessTree(pid);
      setTimeout(resolve, 250);
    };

    // 自然结束：无需清理进程树。
    if (child.exitCode !== null || child.signalCode !== null) {
      settled = true;
      resolve();
      return;
    }

    const timer = setTimeout(finish, Math.max(0, graceMs));
    child.once('exit', finish);
  });
}

/**
 * 启动一个 Agent 子进程。spec: { command, args, env }。
 * Windows 的 .cmd/.bat 通过 cmd.exe /d /s /c + 双引号包裹执行，与 runCommand 保持一致。
 */
export function spawnAgentProcess(spec, { cwd, detached = process.platform !== 'win32' } = {}) {
  const command = String(spec.command || '');
  const args = Array.isArray(spec.args) ? spec.args.map(String) : [];
  const env = spec.env || process.env;
  const options = {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    detached,
  };

  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(command)) {
    const shell = process.env.ComSpec || 'cmd.exe';
    return spawn(shell, ['/d', '/s', '/c', buildCmdInvocation(command, args)], {
      ...options,
      windowsVerbatimArguments: true,
    });
  }
  return spawn(command, args, options);
}

/** 逐行读取流；兼容 CRLF、半行、最后一行无换行。 */
export function readLines(stream, onLine) {
  let buffer = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    buffer += chunk;
    let index = buffer.indexOf('\n');
    while (index >= 0) {
      const line = buffer.slice(0, index).replace(/\r$/, '');
      buffer = buffer.slice(index + 1);
      if (line.trim()) onLine(line);
      index = buffer.indexOf('\n');
    }
  });
  stream.on('end', () => {
    const line = buffer.replace(/\r$/, '');
    if (line.trim()) onLine(line);
    buffer = '';
  });
}

export function tailText(current, chunk, max = 8000) {
  return (String(current || '') + String(chunk || '')).slice(-max);
}

/** 一次性执行短命令（探活用），不发送 prompt。 */
export function runProcessOnce(spec, { cwd = os.tmpdir(), timeoutMs = 10000 } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnAgentProcess(spec, { cwd, detached: false });
    } catch (err) {
      resolve({ code: null, stdout: '', stderr: '', error: err });
      return;
    }

    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(value);
    };

    child.stdout.on('data', (buf) => { stdout = tailText(stdout, decodeOutput(buf), 16000); });
    child.stderr.on('data', (buf) => { stderr = tailText(stderr, decodeOutput(buf), 8000); });
    child.on('error', (err) => finish({ code: null, stdout, stderr, error: err }));
    child.on('close', (code) => finish({ code, stdout, stderr, error: null }));
    child.stdin.on('error', () => {});
    try { child.stdin.end(); } catch {}
    timer = setTimeout(() => {
      stopTree(child);
      finish({ code: null, stdout, stderr, error: new Error('命令超时') });
    }, timeoutMs);
    timer.unref?.();
  });
}
