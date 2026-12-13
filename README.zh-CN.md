<p align="center">
  <img src="docs/banner.svg" alt="Agent Sidecar" width="100%" />
</p>

<p align="center">
  <a href="README.md">English</a> · <strong>简体中文</strong>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/license-MIT-yellow.svg" alt="MIT License" />
  <img src="https://img.shields.io/badge/version-0.1.0-blue.svg" alt="Version 0.1.0" />
  <img src="https://img.shields.io/badge/platform-Windows%20x64-lightgrey.svg" alt="Windows x64" />
  <img src="https://img.shields.io/badge/node-%3E%3D22.12-339933.svg" alt="Node >= 22.12" />
</p>

**Agent Sidecar 是一个本地 AI Agent 执行器。** 它把本机已经安装的 Claude Code、DeepSeek Harness、
Codex、CodeBuddy、Cursor、Gemini CLI 等 Agent 接到兼容的调度服务器，在你的工作区里执行任务，
并把过程实时回传。

代码留在你自己的电脑上，Agent 账号和额度也继续用你已有的。

> **这个仓库只包含客户端。** 云端/服务端不在本仓库中。你需要一个兼容的调度服务器，
> 或者根据 [docs/protocol.md](docs/protocol.md) 自己实现一个。

---

## 为什么用它

- **人在外面也能派活**：电脑开机、Sidecar 在线，就能从网页发起任务，让本机 Agent 干活。
- **继续用你已有的 Agent**：不内置模型、不转卖 API，使用你本机的安装和登录。
- **过程看得见**：计划、步骤、工具调用、输出、审查结论都有记录，可随时停止或补充。
- **上下文接得上**：项目约束、决策、产出整理成本地记忆，下一步不用从头解释。
- **不是靠工具白名单**：ACP 无法可靠限制 Agent 工具，最终改动用工作区快照 + 哈希补丁核对。
- **更新可控**：通过 GitHub Releases 手动下载，不自动更新。

## 它是什么 / 不是什么

| 是 | 不是 |
|---|---|
| Agent 与调度服务器之间的本地桥梁 | 托管的 AI 服务或模型转售 |
| 代码留在本地、远程派活 | 远程桌面 / 屏幕共享 |
| 多 Agent 执行器（ACP + CLI） | Agent 厂商；账号和额度由各自产品提供 |
| 带协议文档的客户端 | 完整的自托管产品（服务端不在本仓库） |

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

安装包**不内置** Agent 本体。检测只检查可执行文件、环境变量和凭据文件，不读取密钥。
详见 [docs/agents.md](docs/agents.md)。

## 快速开始

### A. 安装桌面端（普通用户）

1. 从 [Releases](https://github.com/xuan-Wb/agent-sidecar/releases) 下载最新的
   `Agent-Sidecar-Setup-<version>.exe`。
2. 双击安装。安装包**未签名**，SmartScreen 可能提示“未知发布者”——点「更多信息」→「仍要运行」。
3. 打开托盘应用，填写调度服务器地址和网页上生成的 6 位配对码。
4. 安装并登录至少一个支持的 Agent；Sidecar 会自动发现并上报在线状态。

安装包内置 Electron 的 Node 运行时，**普通用户不需要单独安装 Node.js**。

### B. 从源码运行（开发者）

这就是 README 里说的「开发态」：直接跑代码，不经过安装包。适合开发、测试和本地验证协议。

环境：Node.js 22.12+（DeepSeek Harness 需要 24.9+）；桌面端需要 Windows 10/11 x64。

```bash
npm install
npm install --prefix desktop
```

不开桌面窗口，直接用 CLI 配对并运行：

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

开发态启动桌面托盘：

```bash
npm --prefix desktop start
```

构建 Windows 安装包：

```powershell
powershell -ExecutionPolicy Bypass -File scripts\build-desktop.ps1
```

产物：`desktop/dist/Agent-Sidecar-Setup-<version>.exe`。

## 工作原理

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
3. 服务器派发步骤；Sidecar 准备工作区、注入上下文并运行 Agent。
4. 过程通过事件回传：步骤、工具调用、输出、用量、审查结果。
5. 转录和记忆留在本机；服务器只保留摘要和指针。

消息协议见 [docs/protocol.md](docs/protocol.md)。

## 安全模型

- Agent 在本机使用你自己的登录/API Key 运行；Sidecar 不保存模型密钥。
- 启动 Agent 前剥离 `SIDECAR_*` 环境变量，设备 token 不会传给 Agent。
- 事件和日志会对设备 token、本机绝对路径脱敏。
- 文件读取限制在已登记的工作区，并有大小上限。
- 审查依赖**工作区快照 + 哈希补丁**，不把工具白名单当安全边界。
- `direct` 模式会直接写绑定目录；需要隔离时使用 `worktree` 模式，并保持重要工作已提交或可回滚。

## 常见问题

**需要服务器吗？**
需要。本仓库是客户端，需要配一个兼容的调度服务器；想自己实现可以看协议文档。

**会上传我的代码吗？**
不会。Agent 和工作区在本机运行；服务器接收步骤事件、摘要和元数据，只能按需读取已登记工作区内的
文本文件，且有大小限制。

**免费吗？**
Sidecar 本身是 MIT。你驱动的 Agent 有各自的价格、账号和额度。

**支持 macOS / Linux 吗？**
桌面安装包是 Windows x64；Sidecar CLI 基于 Node，理论可移植，但进程管理和部分检测按 Windows 实现。
欢迎贡献。

**会自动更新吗？**
不会。新版本发布在 GitHub Releases，桌面端的更新按钮会打开该页面。

## 开发

```bash
npm test
```

测试是普通的 Node 脚本，没有测试框架；`scripts/run-tests.mjs` 会依次运行全部测试。测试只使用临时目录，
不会碰你真实的 home 或工作区。

架构、关键不变量和新增 Agent 的方法见 [CLAUDE.md](CLAUDE.md)；提交前请阅读
[CONTRIBUTING.md](CONTRIBUTING.md)。

## 文档

- [docs/protocol.md](docs/protocol.md) — 配对与 WebSocket 消息
- [docs/agents.md](docs/agents.md) — Agent 支持、检测、新增 profile
- [CLAUDE.md](CLAUDE.md) — 贡献者 / Claude Code 指南
- [SECURITY.md](SECURITY.md) — 安全报告

## License

[MIT](LICENSE)。第三方 Agent 和依赖保留各自许可证。
