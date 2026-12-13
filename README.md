# Agent Sidecar

> A local executor that connects AI coding agents already installed on your machine to a compatible orchestration server.

Agent Sidecar 是一个**本机执行器**：它不内置模型，也不替用户登录任何 Agent，而是把本机已安装的
Claude Code、DeepSeek Harness、Codex、CodeBuddy 等 Agent 接入一个兼容的调度服务器，接收任务、
在本机工作区执行、回传过程和结果。

**这个仓库只包含客户端（Sidecar + 桌面托盘应用），不包含云端调度服务器。**
Sidecar 通过 WebSocket 与服务器通信，协议见 [docs/protocol.md](docs/protocol.md)。没有兼容的服务器时，
它可以完成配对、环境检测和工作区管理，但无法接收任务。

## 它能做什么

- **远程派活**：电脑开机、Sidecar 在线时，从服务器网页派发任务，本机 Agent 执行。
- **本地执行**：代码、工作区和 Agent 登录状态都留在本机，不需要把仓库上传到云端。
- **多 Agent**：统一驱动 ACP 和 CLI 两类 Agent，按能力与在线状态派活。
- **过程可见**：步骤、工具调用、输出、审查结果实时回传；支持随时补充、停止。
- **本地记忆**：步骤转录、项目对话、项目现状保存在本机 SQLite，云端只保存摘要与指针。
- **审查兜底**：执行前后对工作区做快照，用哈希补丁核对改动，而不是依赖 Agent 的工具白名单。

## 支持的 Agent

| Agent | 传输 | 启动方式 | 备注 |
|---|---|---|---|
| Claude Code | ACP | `claude-agent-acp` | 需本机安装并登录 Claude Code |
| DeepSeek Harness | ACP | `dsh` | 使用 DSH 自带运行时 |
| Cursor CLI | ACP | `cursor-agent acp` | 需安装 Cursor CLI |
| opencode | ACP | `opencode acp` | |
| Gemini CLI | ACP | `gemini --acp` | |
| Qwen Code | ACP | `qwen --acp` | |
| OpenAI Codex | CLI | `codex exec --json` | 自动批准，workspace-write 沙箱 |
| 腾讯 CodeBuddy / WorkBuddy | CLI | `codebuddy` 或 WorkBuddy 内置 CLI | 需单独登录 CLI 或设置 `CODEBUDDY_API_KEY` |
| GitHub Copilot CLI | CLI | `copilot --output-format=json` | 自动批准；参数因版本而异 |

Agent 本体不随安装包分发。详细检测、登录和排错见 [docs/agents.md](docs/agents.md)。

## 环境要求

- Windows 10/11 x64（桌面安装包）
- 开发：Node.js **22.12+**（DSH 需要 **24.9+**，桌面端内置 Electron 45 的 Node 24）
- 本机已安装至少一个支持的 Agent，并能从其官方方式登录
- 一个兼容的调度服务器（用于配对和派发任务）

## 快速开始（开发态）

```bash
npm install
npm install --prefix desktop
```

配对并运行（无桌面窗口）：

```bash
node src/main.mjs pair https://your-server.example 123456 "My PC"
node src/main.mjs run
```

常用命令：

```bash
node src/main.mjs status
node src/main.mjs workspace add "D:\projects\my-repo"
node src/main.mjs workspace list
node src/main.mjs unpair
```

启动桌面托盘应用：

```bash
npm --prefix desktop start
```

## 构建 Windows 安装包

```powershell
powershell -ExecutionPolicy Bypass -File scripts/build-desktop.ps1
```

等价命令：

```powershell
npm install
npm install --prefix desktop
npm --prefix desktop run dist
```

产物：`desktop/dist/Agent-Sidecar-Setup-<version>.exe`。

- 安装包**未签名**，Windows SmartScreen 可能提示「已保护你的电脑」。
- 构建保留 `electronFuses.runAsNode = true`，Sidecar 通过 `ELECTRON_RUN_AS_NODE=1` 复用 Electron 作为 Node 运行时。
- 安装包只带薄适配层，不包含 Agent 本体（Claude 平台二进制、DSH 依赖树等）。

## 配置

| 变量 | 说明 |
|---|---|
| `SIDECAR_SERVER_URL` | 调度服务器地址（也可通过 `pair` 写入 `config.json`） |
| `SIDECAR_DEVICE_TOKEN` | 配对后获得的设备 token |
| `SIDECAR_DEVICE_ID` | 设备 ID（可选） |
| `SIDECAR_DEVICE_NAME` | 设备名称（可选） |
| `SIDECAR_HOME` | Sidecar 数据目录，默认 `~/.agent-sidecar` |
| `SIDECAR_WORKSPACE_MODE` | `direct`（默认，直接写工作区）或 `worktree`（每步独立 worktree） |

环境变量优先于 `config.json`。设备 token 只通过环境变量传给子进程，不写入命令行参数。

## 架构

```text
┌──────────────────────────┐        WebSocket         ┌──────────────────────────┐
│  Orchestration server    │  <───────────────────>   │        Agent Sidecar     │
│  (not in this repo)      │   dispatch / events      │  pairing, heartbeat,     │
└──────────────────────────┘                          │  workspace, memory       │
                                                      ├───────────┬──────────────┤
                                                      │ ACP client│ CLI adapters │
                                                      └─────┬─────┴──────┬───────┘
                                                            │            │
                                              Claude Code / DSH    Codex / CodeBuddy
                                              Cursor / Gemini ...  Copilot
                                                            │
                                                     local workspace
```

- `src/main.mjs`：配对、WebSocket 连接、心跳、消息分发。
- `src/adapters/`：Agent 目录（`registry.mjs`）、ACP 与 CLI 适配器、JSONL 解析。
- `src/exec/`：步骤执行、工作区、上下文注入、审查触发、转录。
- `src/review/`：工作区快照、哈希补丁、审查提示词。
- `src/memory/`：本机 SQLite 记忆与转录。
- `src/workspace/`：工作区登记、文件读取、worktree。
- `desktop/`：Electron 托盘应用（主进程、preload、渲染层、IPC 白名单）。

## 安全模型

- Agent 在本机运行，使用本机已有的登录/API Key；Sidecar 不保存模型密钥。
- 启动 Agent 子进程时剥离 `SIDECAR_*` 环境变量，避免设备 token 泄露给 Agent。
- 事件和日志会对设备 token、本机绝对路径做脱敏。
- 审查使用工作区快照 + 哈希补丁；ACP 层无法可靠限制 Agent 工具，不能把工具白名单当安全边界。
- `direct` 模式会直接修改绑定目录，请确保目录已提交或可回滚；需要隔离时使用 `worktree` 模式。
- 桌面端设备 token 使用 Windows `safeStorage` 加密保存。

## 已知限制

- 只开源客户端，**必须配合兼容服务器**使用；服务器实现不在本仓库。
- 安装包未签名；公开分发需要自行准备代码签名证书。
- 更新通过 GitHub Releases 手动下载，不自动更新。
- CLI Agent 无法逐项弹审批，默认自动批准；沙箱能力取决于 Agent 本身。
- 桌面端以 Windows 为主；Sidecar CLI 理论上可跨平台，但进程清理和部分检测逻辑按 Windows 实现。
- 第三方 Agent 的许可证、账号和额度由各自厂商决定，本项目不包含它们。

## 开发

```bash
npm test
```

测试是普通的 `node *.test.mjs` / `node *.test.js`，没有测试框架。`scripts/run-tests.mjs` 会依次运行
`src/**/*.test.mjs` 和 `desktop/**/*.test.js`。

贡献前请阅读 [CONTRIBUTING.md](CONTRIBUTING.md)；安全相关问题见 [SECURITY.md](SECURITY.md)。

## License

[MIT](LICENSE)。第三方 Agent 和依赖保留各自许可证。
