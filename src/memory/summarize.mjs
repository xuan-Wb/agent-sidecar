// Sidecar 本地规则摘要：不依赖模型，作为云端摘要之外的本地兜底记录。
// 内容 = 步骤名 + 目标 + 工具调用次数 + 最终输出前 N 字，总长不超过 800 字。
export const MAX_SUMMARY_CHARS = 800;
const OUTPUT_PREVIEW_CHARS = 400;

function truncate(text, max) {
  const value = String(text ?? '');
  if (value.length <= max) return value;
  return `${value.slice(0, max - 1)}…`;
}

/**
 * @param {{ stepName?: string, goal?: string, output?: string, toolCount?: number }} input
 * @returns {string} 不超过 800 字的本地摘要
 */
export function summarizeStepLocally({
  stepName = '', goal = '', output = '', toolCount = 0,
} = {}) {
  const lines = [];
  if (stepName) lines.push(`步骤：${String(stepName).trim()}`);
  if (goal) lines.push(`目标：${String(goal).trim()}`);
  lines.push(`工具调用：${Number(toolCount) || 0} 次`);

  const text = String(output ?? '').trim();
  if (text) lines.push(`产出：${truncate(text, OUTPUT_PREVIEW_CHARS)}`);

  return truncate(lines.join('\n'), MAX_SUMMARY_CHARS);
}
