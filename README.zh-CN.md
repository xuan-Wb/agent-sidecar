<p align="center">
  <img src="docs/banner.svg" alt="Agent Sidecar" width="100%" />
</p>

<p align="center">
  <a href="README.md">English</a> · <strong>简体中文</strong> ·
  <a href="https://yunshuhub.com">官网</a> ·
  <a href="https://github.com/xuan-Wb/agent-sidecar/releases">Releases</a>
</p>

<p align="center">
  <a href="https://yunshuhub.com"><img src="https://img.shields.io/badge/website-yunshuhub.com-0ea5e9.svg" alt="Website" /></a>
  <img src="https://img.shields.io/badge/license-MIT-yellow.svg" alt="MIT License" />
  <img src="https://img.shields.io/badge/version-0.1.0-blue.svg" alt="Version 0.1.0" />
  <img src="https://github.com/xuan-Wb/agent-sidecar/actions/workflows/test.yml/badge.svg" alt="Tests" />
  <img src="https://img.shields.io/badge/platform-Windows%20x64-lightgrey.svg" alt="Windows x64" />
</p>

Agent Sidecar 是一个本地 AI Agent 执行器。它运行在你的电脑上，通过 WebSocket 连接兼容的调度服务器，
用你已经安装好的 Agent 执行任务。代码仓库、Agent 登录、转录和记忆都留在本机。

本仓库只包含客户端：Sidecar 进程和 Electron 托盘应用。服务端不在本仓库中，消息协议见
[docs/protocol.md](docs/protocol.md)。

## 做什么

- 把本机已安装的 ACP 和 CLI Agent 接入调度服务器。
- 在你登记的工作区里执行步骤，支持 `direct` 和 `worktree` 两种模式。
- 把步骤、工具调用、输出、用量和审查事件回传给服务器。
- 用本机 SQLite 保存步骤转录、项目对话和记忆摘要。
- 用工作区快照和哈希补丁核对最终改动。
- 按需读取本机文件、转录和记忆，有固定的大小限制。

## 支持的 Agent

| Agent | 传输 | 运行方式 | 说明 |
|---|---|---|---|
| Claude Code | ACP | `claude-agent-acp` | 用 Claude CLI 安装并登录 |
| DeepSeek Harness | ACP | `dsh` | 使用 DSH 自带运行时 |
| Cursor CLI | ACP | `cursor-agent acp` | |
| opencode | ACP | `opencode acp` | |
| Gemini CLI | ACP | `gemini --acp` | |
| Qwen Code | ACP | `qwen --acp` | |
| OpenAI Codex | CLI | `codex exec --json` | 自动批准，workspace-write 沙箱 |
| 腾讯 CodeBuddy / WorkBuddy | CLI | `codebuddy` 或 WorkBuddy 内置 CLI | 需单独登录 CLI，或设置 `CODEBUDDY_API_KEY` |
| GitHub Copilot CLI | CLI | `copilot --output-format=json` | 自动批准；参数因版本而异 |

安装包不包含 Agent 本体。检测只检查可执行文件、环境变量和凭据文件，不读取密钥。
详见 [docs/agents.md](docs/agents.md)。

## 环境要求

- 桌面端：Windows 10/11 x64
- 开发：Node.js 22.12+（使用 DeepSeek Harness 需要 24.9+）
- 至少一个支持的 Agent，已安装并登录
- 一个兼容的调度服务器

## 安装

### Windows 安装包

1. 从 [Releases](https://github.com/xuan-Wb/agent-sidecar/releases) 下载
   `Agent-Sidecar-Setup-<version>.exe`。
2. 运行安装包。安装包未签名，SmartScreen 可能提示未知发布者，选择「更多信息」→「仍要运行」。
3. 打开托盘应用，填写服务器地址和网页上生成的 6 位配对码。
4. 安装并登录一个 Agent，Sidecar 会自动发现并上报。

安装包内置 Electron 的 Node 运行时，普通用户不需要单独安装 Node.js。

### 从源码运行

这种方式直接运行代码，不经过安装包，适合开发、测试和本地协议验证。

```bash
npm install
npm install --prefix desktop
```

不开桌面窗口，直接用 CLI 配对并运行：

```bash
node src/main.mjs pair https://your-server.example 123456 "My PC"
node src/main.mjs run
```

其他命令：

```bash
node src/main.mjs status
node src/main.mjs workspace add "D:\projects\my-repo"
node src/main.mjs workspace list
node src/main.mjs unpair
```

开发态启动托盘应用：

```bash
npm --prefix desktop start
```

构建 Windows 安装包：

```powershell
powershell -ExecutionPolicy Bypass -File scripts\build-desktop.ps1
```

构建结果未签名，产物在 `desktop/dist/Agent-Sidecar-Setup-<version>.exe`。

## 配置

| 变量 | 说明 |
|---|---|
| `SIDECAR_SERVER_URL` | 调度服务器地址（`pair` 也会写入配置） |
| `SIDECAR_DEVICE_TOKEN` | 配对后获得的设备 token |
| `SIDECAR_DEVICE_ID` | 设备 ID（可选） |
| `SIDECAR_DEVICE_NAME` | 设备名称（可选） |
| `SIDECAR_HOME` | Sidecar 数据目录，默认 `~/.agent-sidecar` |
| `SIDECAR_WORKSPACE_MODE` | `direct`（默认）或 `worktree` |

环境变量优先于 `config.json`。设备 token 通过环境变量传给子进程，不放在命令行参数里。

## 工作方式

```mermaid
flowchart LR
    UI["网页 / 自动化"] --> Server["兼容的调度服务器<br/>（不在本仓库）"]
    Server <-->|"WebSocket · v1 消息"| Sidecar["Agent Sidecar"]
    Sidecar --> Workspace["本机工作区"]
    Sidecar --> Agents["本机已安装 Agent<br/>ACP 或 CLI"]
    Agents --> Workspace
    Sidecar -.-> Memory["本机 SQLite<br/>转录 · 项目记忆"]
```

1. Sidecar 与服务器配对，获得设备 token。
2. 上报本机 Agent，保持心跳。
3. 服务器派发步骤，Sidecar 准备工作区、注入上下文并运行 Agent。
4. 步骤、工具调用、输出、用量和审查事件回传给服务器。
5. 转录和记忆留在本机，服务器只保留摘要和指针。

消息类型见 [docs/protocol.md](docs/protocol.md)。

## 安全

- Agent 使用你本机已有的登录或 API Key，Sidecar 不保存模型凭据。
- 启动 Agent 前删除 `SIDECAR_*` 环境变量，设备 token 不会传给 Agent。
- 事件和日志会移除设备 token 和本机绝对路径。
- 文件读取限制在已登记的工作区，并且只读文本文件、有大小限制。
- 最终改动通过工作区快照和哈希补丁核对，不把 Agent 的工具白名单当作安全边界。
- `direct` 模式会直接修改绑定目录。请保持重要工作已提交，或改用 `worktree` 模式。

## 限制

- 这是客户端。没有兼容的服务器时只能配对和检测 Agent，不能执行任务。
- Windows 安装包未签名；从源码构建的安装包默认也未签名，除非你自己配置证书。
- 桌面端目前是 Windows x64。Sidecar CLI 基于 Node，理论上可移植，但进程管理和部分检测逻辑以 Windows 为主。
- 没有自动更新，新版本发布在 GitHub Releases。
- Agent 的账号、额度和许可证归各自厂商所有。

## 验证安装包

- 从 [Releases](https://github.com/xuan-Wb/agent-sidecar/releases) 下载，发布说明中会给出安装包的 SHA-256。
- 本地校验：

```powershell
Get-FileHash .\Agent-Sidecar-Setup-0.1.0.exe -Algorithm SHA256
```

- 也可以切到对应 tag，用 `scripts\build-desktop.ps1` 自行构建。安装包由本仓库源码构建，服务端不参与。

安全问题请按 [SECURITY.md](SECURITY.md) 报告。

## 开发

```bash
npm test
```

测试是普通的 Node 脚本（`node *.test.mjs` / `node *.test.js`），`scripts/run-tests.mjs` 会依次运行全部测试。
测试只使用临时目录，不会碰你的 home 目录或工作区。CI 会在 Windows 上对 push 和 PR 运行同一套测试。

架构和贡献说明见 [CLAUDE.md](CLAUDE.md)，提交前请阅读 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 文档

- [docs/protocol.md](docs/protocol.md) — 配对与 WebSocket 消息
- [docs/agents.md](docs/agents.md) — Agent 支持和新增 profile
- [CLAUDE.md](CLAUDE.md) — 贡献者指南
- [CHANGELOG.md](CHANGELOG.md) — 版本记录
- [SECURITY.md](SECURITY.md) — 安全报告

## 链接

- 官网（云枢）：<https://yunshuhub.com> —— 本客户端连接的托管服务；服务端不在本仓库。
- Releases：<https://github.com/xuan-Wb/agent-sidecar/releases>
- 协议：[docs/protocol.md](docs/protocol.md)

## License

[MIT](LICENSE)。第三方 Agent 和依赖保留各自许可证。
