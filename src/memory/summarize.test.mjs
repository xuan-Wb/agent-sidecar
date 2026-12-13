import assert from 'node:assert';
import { MAX_SUMMARY_CHARS, summarizeStepLocally } from './summarize.mjs';

// 基本结构：步骤名 + 目标 + 工具调用次数 + 产出
{
  const text = summarizeStepLocally({
    stepName: '写登录页',
    goal: '实现表单与校验',
    output: '已完成表单和错误提示',
    toolCount: 3,
  });
  assert.ok(text.includes('写登录页'));
  assert.ok(text.includes('实现表单与校验'));
  assert.ok(text.includes('工具调用：3 次'));
  assert.ok(text.includes('已完成表单和错误提示'));
}

// 无产出/无目标也不应崩，仍输出工具次数
{
  const text = summarizeStepLocally({ toolCount: 0 });
  assert.ok(text.includes('工具调用：0 次'));
}

// 超长输出被截断，总长不超过 800
{
  const text = summarizeStepLocally({
    stepName: '长步骤',
    goal: 'g',
    output: 'x'.repeat(5000),
    toolCount: 12,
  });
  assert.ok(text.length <= MAX_SUMMARY_CHARS, `摘要应不超过 ${MAX_SUMMARY_CHARS} 字，实际 ${text.length}`);
  assert.ok(text.includes('工具调用：12 次'));
  assert.ok(text.includes('xxxxx'), '应保留输出前缀');
}

// 工具次数非法值按 0 处理
{
  const text = summarizeStepLocally({ goal: 'g', toolCount: 'abc' });
  assert.ok(text.includes('工具调用：0 次'));
}

console.log('summarize.test ok');
