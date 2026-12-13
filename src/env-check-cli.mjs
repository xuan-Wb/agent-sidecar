// 桌面端环境自检子进程：把 checkEnvironment() 的结果写成 JSON。
// 在独立 Node/Electron(--run-as-node) 进程里跑，避免同步命令卡住桌面窗口。

import { checkEnvironment, buildHints } from './env-check.mjs';

try {
  const result = checkEnvironment();
  process.stdout.write(JSON.stringify({
    ok: true,
    result: { ...result, hints: buildHints(result) },
  }));
} catch (err) {
  process.stdout.write(JSON.stringify({
    ok: false,
    error: String(err?.message || err).slice(0, 500),
  }));
  process.exitCode = 1;
}
