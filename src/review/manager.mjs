import { createSnapshot } from './snapshot.mjs';
import { scanChanges, applyChanges, buildDiff } from './patch.mjs';
import { buildReviewPrompt } from './prompt.mjs';
import { runAgentTurn } from '../acp/runner.mjs';

const MAX_QUEUE = 3;
const MAX_REPORT_CHARS = 16000;
const MAX_ERROR_CHARS = 1000;

function errorMessage(err) {
  return String(err?.message || err).slice(0, MAX_ERROR_CHARS);
}

function failedResult(extra = {}) {
  return {
    verdict: 'failed',
    report: { text: '', files: [], applied: [], conflicts: [] },
    diff: '',
    usage: null,
    supplementIds: [],
    ...extra,
  };
}

/**
 * 审查管理器：同一 Sidecar 串行执行审查（同设备一次只跑一个），
 * 即时审查与执行者并发，靠快照 + 哈希补丁保证不覆盖执行者的新改动。
 */
export function createReviewManager({
  runTurn = runAgentTurn,
  maxQueued = MAX_QUEUE,
} = {}) {
  let chain = Promise.resolve();
  let queued = 0;

  function enqueue(fn) {
    if (queued >= maxQueued) {
      return Promise.resolve(failedResult({ error: 'review_busy' }));
    }
    queued += 1;
    const run = chain.catch(() => {}).then(fn).finally(() => { queued -= 1; });
    chain = run.catch(() => {});
    return run;
  }

  async function execute(payload = {}) {
    const {
      agentKey, sourceDir, taskGoal = '', stepName = '',
      stepGoal = '', executorOutput = '', supplements = [], isFinal = false,
      background = null, timeoutMs = 300000, signal = null, startedAt = 0,
    } = payload;

    const supplementIds = supplements
      .map((item) => item?.id)
      .filter((id) => id != null);
    // 取消不是审查失败：不带 supplementIds，避免把用户补充误标为 failed；
    // 结果仍显式回传（不静默），补充状态留给重试后的终审更新。
    const cancelled = () => failedResult({
      reviewerAgentKey: agentKey || null,
      error: 'cancelled',
    });

    // 排队期间已被取消：不启动审查子进程。
    if (signal?.aborted) return cancelled();

    let snapshot = null;
    try {
      snapshot = createSnapshot(sourceDir, { startedAt });
      const prompt = buildReviewPrompt({
        taskGoal, stepName, stepGoal, executorOutput, supplements, isFinal, background,
        snapshotNote: snapshot.note,
      });
      const result = await runTurn({
        agentKey,
        cwd: snapshot.workDir,
        prompt,
        timeoutMs,
        signal,
        onUpdate: () => {},
      });

      const reportText = `${String(result?.text || '')}${snapshot.note ? `\n\n[快照说明] ${snapshot.note}` : ''}`
        .slice(0, MAX_REPORT_CHARS);
      // light 模式没有真实工作区副本：审查者即使写了文件也不能回写到用户目录。
      if (snapshot.mode === 'light') {
        return {
          verdict: 'no_change',
          report: { text: reportText, files: [], applied: [], conflicts: [] },
          diff: '',
          usage: result?.usage || null,
          supplementIds,
          reviewerAgentKey: agentKey || null,
        };
      }
      const changes = scanChanges(snapshot.workDir, snapshot.manifest);
      // 取消优先于 no_change：不把中断的审查当成"无需修改"。
      if (signal?.aborted) return cancelled();
      if (!changes.length) {
        return {
          verdict: 'no_change',
          report: { text: reportText, files: [], applied: [], conflicts: [] },
          diff: '',
          usage: result?.usage || null,
          supplementIds,
          reviewerAgentKey: agentKey || null,
        };
      }

      // 已取消则绝不 applyChanges，避免取消后仍写活动工作区。
      if (signal?.aborted) return cancelled();
      const patch = applyChanges(sourceDir, snapshot.workDir, snapshot.manifest, changes);
      // 原文只对成功应用的文件可用；冲突/超限文件会明确标注 diff 不可用。
      const diff = buildDiff(snapshot.workDir, changes, patch.originals);
      const verdict = patch.conflicts.length ? 'conflict' : 'fixed';

      return {
        verdict,
        report: {
          text: reportText,
          files: changes.map((item) => ({ path: item.path, status: item.status })),
          applied: patch.applied,
          conflicts: patch.conflicts,
        },
        diff,
        usage: result?.usage || null,
        supplementIds,
        reviewerAgentKey: agentKey || null,
      };
    } catch (err) {
      // 外部取消（任务停止）≠ 审查自身超时：前者不污染补充，后者要明确暴露
      // review_timeout，避免把「超时」误报成用户取消。
      if (signal?.aborted) return cancelled();
      if (err?.code === 'ABORTED') {
        return failedResult({
          supplementIds,
          reviewerAgentKey: agentKey || null,
          error: 'review_timeout',
        });
      }
      return failedResult({
        supplementIds,
        reviewerAgentKey: agentKey || null,
        error: errorMessage(err),
      });
    } finally {
      try { snapshot?.cleanup?.(); } catch {}
    }
  }

  return {
    reviewImmediate(payload) {
      return enqueue(() => execute({ ...payload, isFinal: false }));
    },
    reviewFinal(payload) {
      return enqueue(() => execute({ ...payload, isFinal: true }));
    },
  };
}
