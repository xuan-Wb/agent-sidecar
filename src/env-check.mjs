// 本机环境自检：git / Node.js / npm + 全部 Agent 的安装与登录状态。
// 桌面端「本机环境」、云端设备页、scripts/verify-agent-clis.mjs 共用这一份结果，
// 避免再出现「网页显示在线、Sidecar 显示不可用」。

import { findBinary, detectAgents, runCommand } from './agents.mjs';
import { listAgentProfiles } from './adapters/registry.mjs';
import { decodeOutput, oneLine } from './decode.mjs';

const RUNTIME_ORDER = ['git', 'node', 'npm'];

const RUNTIME_LABELS = { git: 'Git', node: 'Node.js', npm: 'npm' };

const RUNTIME_HINTS = {
  git: '安装 Git for Windows（https://git-scm.com/download/win），装完重启 Sidecar',
  node: '安装 Node.js LTS（https://nodejs.org/zh-cn），装完重启 Sidecar',
  npm: 'npm 随 Node.js 一起安装；缺失时重装 Node.js LTS',
};

const INSTALL_HINTS = {
  claude: 'npm install -g @anthropic-ai/claude-code',
  deepseek: '安装 DeepSeek Harness 桌面版并完成登录',
  codex: '安装 ChatGPT/Codex 桌面版，或 npm install -g @openai/codex',
  codebuddy: '安装 WorkBuddy 桌面版，或 npm install -g @tencent-ai/codebuddy-code',
  cursor: "PowerShell: irm 'https://cursor.com/install?win32=true' | iex",
  opencode: 'npm install -g opencode-ai',
  gemini: 'npm install -g @google/gemini-cli',
  qwen: 'npm install -g @qwen-code/qwen-code',
  copilot: 'npm install -g @github/copilot',
};

// 文档里 Agent 的锚点用 docs 自己的 id（CodeBuddy 展示为 WorkBuddy）。
const DOC_ANCHORS = {
  codebuddy: 'agent-workbuddy',
};

const MISSING_REASONS = {
  deepseek: '未检测到 DeepSeek Harness 桌面端',
  codex: '未检测到 Codex CLI（PATH 与 ChatGPT 桌面版都没有找到）',
  codebuddy: '未检测到 CodeBuddy CLI（PATH 与 WorkBuddy 桌面版都没有找到）',
};

function runtimeCheck(command, args) {
  const exe = findBinary([command]);
  if (!exe) {
    return { available: false, version: '', error: '未安装或不在 PATH', hint: RUNTIME_HINTS[command] || '' };
  }
  try {
    const text = runCommand(exe, args, { encoding: 'utf8', timeout: 8000 });
    return { available: true, version: oneLine(text, 80), error: '', hint: '' };
  } catch (err) {
    const detail = oneLine(decodeOutput(err?.stderr || err?.message || err), 160);
    return { available: false, version: '', error: detail || '无法执行', hint: RUNTIME_HINTS[command] || '' };
  }
}

function missingReason(profile) {
  if (MISSING_REASONS[profile.agentKey]) return MISSING_REASONS[profile.agentKey];
  const names = (profile.binaryNames || []).join(' / ') || profile.agentKey;
  return `未找到命令 ${names}`;
}

function toAgentEntry(profile, card) {
  const docAnchor = DOC_ANCHORS[profile.agentKey] || `agent-${profile.agentKey}`;
  if (!card) {
    return {
      key: profile.agentKey,
      label: profile.displayName,
      agentType: profile.agentType,
      installed: false,
      version: '',
      authStatus: 'unknown',
      authMode: 'unknown',
      authHint: '',
      providerHint: '',
      error: missingReason(profile),
      installHint: INSTALL_HINTS[profile.agentKey] || '',
      docAnchor,
    };
  }
  const auth = card.auth || {};
  return {
    key: profile.agentKey,
    label: profile.displayName,
    agentType: profile.agentType,
    installed: true,
    version: String(card.version || ''),
    authStatus: auth.status || 'unknown',
    authMode: auth.mode || 'unknown',
    authHint: auth.hint || '',
    providerHint: auth.providerHint || '',
    error: '',
    installHint: '',
    docAnchor,
  };
}

/**
 * @param {object} deps 测试注入：detect / profiles / runtime
 */
export function checkEnvironment(deps = {}) {
  const detect = typeof deps.detect === 'function' ? deps.detect : detectAgents;
  const profiles = Array.isArray(deps.profiles) ? deps.profiles : listAgentProfiles();

  let cards = [];
  let detectionError = '';
  try {
    cards = detect() || [];
  } catch (err) {
    detectionError = oneLine(err?.message || err, 200) || 'Agent 检测失败';
  }

  const byKey = new Map(cards.map((card) => [card.agentKey, card]));
  const agents = profiles.map((profile) => toAgentEntry(profile, byKey.get(profile.agentKey)));

  const runtime = deps.runtime || {};
  for (const key of RUNTIME_ORDER) {
    if (!runtime[key]) runtime[key] = runtimeCheck(key, ['--version']);
  }

  return {
    runtime,
    agents,
    detectionError,
    checkedAt: new Date().toISOString(),
  };
}

/** 把结果整理成「下一步该做什么」，供 Sidecar 窗口和验证脚本直接展示。 */
export function buildHints(result) {
  const hints = [];
  if (!result) return hints;

  for (const key of RUNTIME_ORDER) {
    const item = result.runtime?.[key];
    if (!item || item.available) continue;
    hints.push({
      level: 'warn',
      key,
      text: `${RUNTIME_LABELS[key] || key} 不可用：${item.hint || item.error}`,
    });
  }

  const missing = (result.agents || []).filter((agent) => !agent.installed);
  if (missing.length) {
    hints.push({
      level: 'info',
      key: 'agents',
      text: `未安装的 Agent：${missing.map((agent) => agent.label).join('、')}。按文档安装后点「刷新」即可。`,
    });
  }

  for (const agent of result.agents || []) {
    if (!agent.installed) continue;
    if (agent.authStatus === 'not_logged_in') {
      hints.push({
        level: 'warn',
        key: agent.key,
        text: `${agent.label} 未检测到登录：${agent.authHint || '请在该 CLI 中完成登录'}`,
      });
    }
    if (agent.providerHint) {
      hints.push({ level: 'warn', key: agent.key, text: `${agent.label}：${agent.providerHint}` });
    }
  }

  if (result.detectionError) {
    hints.push({ level: 'warn', key: 'detect', text: `Agent 检测失败：${result.detectionError}` });
  }
  return hints;
}

export const ENV_RUNTIME_ORDER = RUNTIME_ORDER;
export const ENV_AGENT_INSTALL_HINTS = INSTALL_HINTS;
