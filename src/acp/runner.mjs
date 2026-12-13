// 兼容 facade：exec/review 仍然 import 这里的 runAgentTurn / probeAgent / launchSpec。
// 真正的传输实现已拆到 adapters/{acp,cli,process}.mjs，按 registry 里的 profile 分发。

import { getAgentProfile } from '../adapters/registry.mjs';
import {
  buildAcpLaunchSpec,
  runAcpTurn,
  probeAcp,
  permissionTitle,
  permissionPreview,
  selectPermissionOption,
} from '../adapters/acp.mjs';
import { buildCliLaunchSpec, runCliTurn, probeCli } from '../adapters/cli.mjs';
import { killProcessTree } from '../adapters/process.mjs';
import { sessionRefFor } from './pooled-session.mjs';

export {
  permissionTitle,
  permissionPreview,
  selectPermissionOption,
  killProcessTree,
};

/** 启动 spec：ACP 返回 stdio 子进程参数；CLI 返回 headless 命令参数。 */
export function launchSpec(agentKey) {
  const profile = getAgentProfile(agentKey);
  return profile.transport === 'cli'
    ? buildCliLaunchSpec(profile)
    : buildAcpLaunchSpec(profile);
}

/**
 * 跑一轮 Agent。onUpdate({type:'text'|'tool'|'usage',...})。
 * 未传 onPermissionRequest 时保持旧行为（ACP 自动允许；CLI 本身自动批准）。
 */
export async function runAgentTurn(options) {
  const profile = getAgentProfile(options.agentKey);
  // C5：只有显式传入 sessionPool 且 profile 声明 live 复用时才走池；
  // 默认路径（executor 未注入 pool、审查、worktree）完全不变。
  if (options.sessionPool
    && options.sessionKey
    && profile.reuse?.mode === 'live'
    && options.sessionPool.allowsAgent(options.agentKey)) {
    try {
      return await options.sessionPool.runTurn({ ...options, profile });
    } catch (err) {
      // 未验证的 ACP Agent 可能不支持同一 session 多 prompt：
      // 在没有任何输出前失效时，自动回退到每步新会话（完整上下文一次）。
      if (err?.reuseFailed) {
        return runAcpTurn({ ...options, profile, prompt: options.prompt });
      }
      throw err;
    }
  }
  if (options.sessionPool
    && options.sessionKey
    && profile.reuse?.mode === 'resume'
    && options.sessionPool.allowsAgent(options.agentKey)) {
    const resumeSessionId = options.sessionPool.resumeSessionFor(
      options.sessionKey, options.taskId
    );
    // C 臂：CLI 真正 resume 成功时才用增量上下文。
    const turnPrompt = resumeSessionId && options.deltaPrompt
      ? options.deltaPrompt
      : options.prompt;
    let usedResume = Boolean(resumeSessionId);
    let result;
    try {
      result = await runCliTurn({
        ...options, profile, resumeSessionId, prompt: turnPrompt,
      });
    } catch (err) {
      // resume 失效且没有任何输出：回退普通一轮（完整上下文），避免步骤失败。
      if (usedResume && err?.hadOutput === false) {
        usedResume = false;
        result = await runCliTurn({
          ...options, profile, resumeSessionId: '', prompt: options.prompt,
        });
      } else {
        throw err;
      }
    }
    options.sessionPool.recordResume({
      key: options.sessionKey,
      taskId: options.taskId,
      sessionId: result.sessionId,
      stopReason: result.stopReason,
    });
    return {
      ...result,
      reused: usedResume,
      spawned: true,
      deltaUsed: Boolean(usedResume && options.deltaPrompt),
      sessionRef: result.sessionId ? sessionRefFor(result.sessionId) : '',
      turns: usedResume ? 2 : 1,
    };
  }
  if (profile.transport === 'cli') {
    return runCliTurn({ ...options, profile });
  }
  return runAcpTurn({ ...options, profile });
}

/**
 * 环境探测：ACP 走 initialize + session/new；CLI 只跑 --version。
 * 不发送 prompt、不调用模型。
 */
export async function probeAgent(agentKey, options = {}) {
  const profile = getAgentProfile(agentKey);
  if (profile.transport === 'cli') {
    const result = await probeCli(profile, options);
    return { ...result, transport: 'cli' };
  }
  const result = await probeAcp(profile, options);
  return { ...result, transport: 'acp' };
}
