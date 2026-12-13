// Agent 目录：新增 Agent 时优先只在这里加 profile，执行/探测逻辑由 transport 决定。
// 这里只放纯数据，不 import 其他 sidecar 模块，避免与 agents.mjs 形成循环依赖。

export const AGENT_PROFILES = Object.freeze({
  claude: {
    agentKey: 'claude',
    agentType: 'claude-code',
    displayName: 'Claude Code',
    transport: 'acp',
    // C5：Phase 0 已用真实 Claude 验证同一 session 连续 prompt、cancel、usage。
    reuse: { mode: 'live', verified: true },
    binaryNames: ['claude'],
    acp: { launch: 'claude-agent-acp' },
    capabilities: {
      taskTypes: ['code', 'docs', 'research'],
      skills: [],
      tools: ['read', 'write', 'edit', 'bash', 'glob', 'grep', 'web'],
    },
    auth: { cli: true },
  },

  deepseek: {
    agentKey: 'deepseek',
    agentType: 'deepseek-harness',
    displayName: 'DeepSeek Harness',
    transport: 'acp',
    // 通用 ACP live 复用；尚未真机验证，失败时自动回退每步新会话。
    reuse: { mode: 'live', verified: false },
    binaryNames: [],
    acp: { launch: 'dsh' },
    capabilities: {
      taskTypes: ['code', 'docs'],
      skills: [],
      tools: ['read', 'write', 'edit', 'bash'],
    },
    auth: { files: ['.dsh/.credentials.yaml'], fileMode: 'api_key', source: 'credentials_file' },
  },

  codex: {
    agentKey: 'codex',
    agentType: 'codex-cli',
    displayName: 'OpenAI Codex',
    transport: 'cli',
    // C5：codex exec resume 用 thread_id 继续上一轮对话；版本不支持新参数时回退普通 exec。
    reuse: {
      mode: 'resume',
      verified: true,
      argsVariants: [
        [
          'exec', 'resume', '{sessionId}', '--json', '--color', 'never',
          '--skip-git-repo-check', '-c', 'sandbox_mode="workspace-write"', '-',
        ],
        [
          'exec', 'resume', '{sessionId}', '--json',
          '--skip-git-repo-check', '-c', 'sandbox_mode="workspace-write"', '-',
        ],
      ],
    },
    binaryNames: ['codex'],
    cli: {
      parser: 'codexExecJsonl',
      // `-` 表示从 stdin 读 prompt；sandbox 限制在工作区，非交互模式不需要逐项审批。
      args: [
        'exec', '--json', '--color', 'never', '--skip-git-repo-check',
        '--sandbox', 'workspace-write', '-',
      ],
      // 版本差异兜底：只在启动阶段、还没有任何输出时尝试下一组参数。
      argsVariants: [
        [
          'exec', '--json', '--color', 'never', '--skip-git-repo-check',
          '--sandbox', 'workspace-write', '-',
        ],
        ['exec', '--json', '--skip-git-repo-check', '--sandbox', 'workspace-write', '-'],
        ['exec', '--json', '--skip-git-repo-check', '-'],
      ],
      prompt: 'stdin',
      requireResult: false,
      finishOnTerminal: true,
      probeArgs: ['--version'],
    },
    capabilities: {
      taskTypes: ['code', 'docs', 'research'],
      skills: [],
      tools: ['read', 'write', 'edit', 'bash', 'glob', 'grep', 'web'],
      // CLI 无法逐项弹审批；设备页会显示自动批准提示。
      permissionMode: 'auto',
    },
    auth: {
      envKeys: ['OPENAI_API_KEY', 'CODEX_API_KEY'],
      files: ['.codex/auth.json'],
      fileMode: 'subscription',
      source: 'auth_file',
    },
  },

  codebuddy: {
    agentKey: 'codebuddy',
    agentType: 'codebuddy',
    displayName: '腾讯 CodeBuddy / WorkBuddy',
    transport: 'cli',
    // C5：CodeBuddy 支持 --resume <sessionId>；session id 从 system 事件读取。
    reuse: {
      mode: 'resume',
      verified: true,
      args: ['-p', '-y', '--output-format', 'stream-json', '--resume', '{sessionId}'],
    },
    // 不要用 `workbuddy`：那是桌面 GUI，不是 CLI。桌面版由 agents.mjs 发现内置 codebuddy。
    binaryNames: ['codebuddy', 'cbc', 'codebuddy-code'],
    cli: {
      parser: 'codebuddyStreamJson',
      args: ['-p', '-y', '--output-format', 'stream-json'],
      prompt: 'stdin',
      requireResult: true,
      finishOnTerminal: true,
      probeArgs: ['--version'],
    },
    capabilities: {
      taskTypes: ['code', 'docs', 'research'],
      skills: [],
      tools: ['read', 'write', 'edit', 'bash', 'glob', 'grep', 'web'],
      permissionMode: 'auto',
    },
    auth: {
      envKeys: ['CODEBUDDY_API_KEY', 'CODEBUDDY_AUTH_TOKEN'],
      // 只认 CLI 自己的配置目录。~/.workbuddy 是 WorkBuddy 桌面版目录，
      // 桌面登录不会传给内置 CLI，不能当成已登录凭据。
      dirs: ['.codebuddy'],
      dirMode: 'subscription',
      source: 'config_dir',
    },
  },

  cursor: {
    agentKey: 'cursor',
    agentType: 'cursor-cli',
    displayName: 'Cursor CLI',
    transport: 'acp',
    reuse: { mode: 'live', verified: false },
    binaryNames: ['cursor-agent'],
    acp: { launch: 'binary', args: ['acp'] },
    capabilities: {
      taskTypes: ['code', 'docs', 'research'],
      skills: [],
      tools: ['read', 'write', 'edit', 'bash', 'glob', 'grep', 'web'],
    },
    auth: {
      envKeys: ['CURSOR_API_KEY'],
      dirs: ['.cursor'],
      dirMode: 'subscription',
      source: 'config_dir',
    },
  },

  opencode: {
    agentKey: 'opencode',
    agentType: 'opencode',
    displayName: 'opencode',
    transport: 'acp',
    reuse: { mode: 'live', verified: false },
    binaryNames: ['opencode'],
    acp: { launch: 'binary', args: ['acp'] },
    capabilities: {
      taskTypes: ['code', 'docs', 'research'],
      skills: [],
      tools: ['read', 'write', 'edit', 'bash', 'glob', 'grep', 'web'],
    },
    auth: {
      envKeys: ['OPENCODE_API_KEY', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY'],
      files: ['.local/share/opencode/auth.json'],
      fileMode: 'api_key',
      source: 'auth_file',
    },
  },

  gemini: {
    agentKey: 'gemini',
    agentType: 'gemini-cli',
    displayName: 'Gemini CLI',
    transport: 'acp',
    reuse: { mode: 'live', verified: false },
    binaryNames: ['gemini'],
    // Gemini CLI 内置 ACP 服务端（gemini --acp）。
    acp: { launch: 'binary', args: ['--acp'] },
    capabilities: {
      taskTypes: ['code', 'docs', 'research'],
      skills: [],
      tools: ['read', 'write', 'edit', 'bash', 'glob', 'grep', 'web'],
    },
    auth: {
      envKeys: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
      files: ['.gemini/oauth_creds.json'],
      fileMode: 'subscription',
      source: 'auth_file',
    },
  },

  qwen: {
    agentKey: 'qwen',
    agentType: 'qwen-code',
    displayName: 'Qwen Code',
    transport: 'acp',
    reuse: { mode: 'live', verified: false },
    binaryNames: ['qwen'],
    // Qwen Code 的 ACP 模式（qwen --acp）已稳定，复用现有 ACP 客户端。
    acp: { launch: 'binary', args: ['--acp'] },
    capabilities: {
      taskTypes: ['code', 'docs', 'research'],
      skills: [],
      tools: ['read', 'write', 'edit', 'bash', 'glob', 'grep', 'web'],
    },
    auth: {
      envKeys: ['QWEN_API_KEY', 'DASHSCOPE_API_KEY', 'OPENAI_API_KEY'],
      dirs: ['.qwen'],
      dirMode: 'subscription',
      source: 'config_dir',
    },
  },

  copilot: {
    agentKey: 'copilot',
    agentType: 'copilot-cli',
    displayName: 'GitHub Copilot CLI',
    transport: 'cli',
    // 真 CLI 未安装/resume 参数未验证；先不启用复用。
    reuse: { mode: 'none', verified: false },
    binaryNames: ['copilot'],
    cli: {
      parser: 'copilotJsonl',
      // 不传 -p，prompt 走 stdin，避开 Windows 8K/32K 命令行长度限制。
      args: ['--output-format=json', '--autopilot', '--no-ask-user', '--allow-all'],
      argsVariants: [
        ['--output-format=json', '--autopilot', '--no-ask-user', '--allow-all'],
        ['--output-format=json', '--autopilot', '--no-ask-user', '--allow-all-tools'],
        ['--output-format', 'json', '--autopilot', '--no-ask-user', '--allow-all'],
        ['--output-format=json', '--allow-all'],
        ['--output-format', 'json', '--allow-all'],
      ],
      prompt: 'stdin',
      requireResult: false,
      finishOnTerminal: true,
      probeArgs: ['--version'],
    },
    capabilities: {
      taskTypes: ['code', 'docs', 'research'],
      skills: [],
      tools: ['read', 'write', 'edit', 'bash', 'glob', 'grep', 'web'],
      permissionMode: 'auto',
    },
    auth: {
      envKeys: ['COPILOT_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN'],
      dirs: ['.copilot'],
      dirMode: 'subscription',
      source: 'config_dir',
    },
  },
});

export function getAgentProfile(agentKey) {
  const key = String(agentKey ?? '');
  const profile = AGENT_PROFILES[key];
  if (!profile) throw new Error(`不支持的 Agent：${key}`);
  return profile;
}

export function listAgentProfiles() {
  return Object.values(AGENT_PROFILES);
}

export function defaultCapabilities(agentKey) {
  const profile = AGENT_PROFILES[String(agentKey ?? '')];
  if (!profile) return { taskTypes: ['code'], skills: [], tools: [] };
  return {
    ...profile.capabilities,
    taskTypes: [...(profile.capabilities.taskTypes || [])],
    skills: [...(profile.capabilities.skills || [])],
    tools: [...(profile.capabilities.tools || [])],
  };
}
