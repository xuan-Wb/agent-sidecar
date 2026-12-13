// 处理云端 memory.persist 消息：把提炼出的项目记忆条目写入本地 items 表。
// 云端仍保存摘要与 local_ref；本地只补充完整条目详情（evidence 等）。
// 本地库不可用或写入失败时不抛错，统一返回 memory.persisted 供 main.mjs 回传，
// 绝不因为本地落盘失败断开设备连接。

/**
 * 写入一批条目，返回逐条结果。
 * 兼容服务端的 snake_case 字段与本地 JS 的 camelCase 字段。
 * @param {object} store openStore() 返回的记忆库句柄
 * @param {{items?: Array<object>}} payload
 * @returns {Array<{localRef:string, ok:boolean, reason?:string}>}
 */
export function persistItems(store, payload = {}) {
  const items = Array.isArray(payload?.items) ? payload.items : [];
  const storeAvailable = Boolean(store?.available);
  const results = [];

  for (const item of items) {
    const localRef = String(item?.local_ref ?? item?.localRef ?? '').trim();
    if (!localRef) {
      results.push({ localRef: '', ok: false, reason: 'missing_local_ref' });
      continue;
    }
    const projectId = Number(item?.project_id ?? item?.projectId);
    const ok = storeAvailable && store.upsertItem({
      localRef,
      projectId: Number.isSafeInteger(projectId) && projectId > 0 ? projectId : 0,
      kind: String(item?.kind ?? ''),
      title: String(item?.title ?? ''),
      summary: String(item?.summary ?? ''),
      // 原始完整 JSON 留在本地，云端只保存摘要与指针。
      rawJson: item,
    });
    results.push({ localRef, ok: Boolean(ok) });
  }

  return results;
}

/**
 * 处理云端 memory.purge：删除本机对应的记忆明细与（必要时）任务原文/摘要。
 * 任何失败都回执 memory.purged，不抛错、不阻塞连接。
 */
export function handleMemoryPurge(store, payload = {}) {
  const items = Array.isArray(payload?.items) ? payload.items : [];
  const taskIds = Array.isArray(payload?.purgeTaskIds) ? payload.purgeTaskIds : [];
  const storeAvailable = Boolean(store?.available);
  const localRefs = [];
  const purgedTaskIds = [];
  let failed = 0;

  for (const item of items) {
    const localRef = String(item?.localRef ?? item?.local_ref ?? '').trim();
    if (!localRef) continue;
    const ok = storeAvailable && store.purgeItem(localRef);
    if (ok) localRefs.push(localRef);
    else failed += 1;
  }
  for (const value of taskIds) {
    const taskId = Number(value);
    if (!Number.isSafeInteger(taskId) || taskId <= 0) continue;
    const ok = storeAvailable && store.purgeTask(taskId);
    if (ok) purgedTaskIds.push(taskId);
    else failed += 1;
  }

  return {
    type: 'memory.purged',
    payload: {
      ok: failed === 0,
      localRefs,
      taskIds: purgedTaskIds,
      failed,
      reason: storeAvailable ? '' : 'local_store_unavailable',
    },
  };
}

/**
 * 消息处理器：返回 { type:'memory.persisted', payload }，由调用方通过 ws 发回。
 * 无论成功、部分失败还是本地库不可用，都返回同一种消息，避免云端等待/重发。
 */
export function handleMemoryPersist(store, payload = {}) {
  // 回执带上 taskId/round，云端只记任务与数量，不涉及本地路径。
  const taskId = Number.isSafeInteger(Number(payload?.taskId)) ? Number(payload.taskId) : null;
  const round = Number.isSafeInteger(Number(payload?.round)) ? Number(payload.round) : null;
  try {
    const results = persistItems(store, payload);
    const written = results.filter((r) => r.ok).length;
    const failed = results.length - written;
    let reason = '';
    if (failed > 0) {
      reason = store?.available ? 'partial_write_failed' : 'local_store_unavailable';
    }
    return {
      type: 'memory.persisted',
      payload: {
        taskId,
        round,
        ok: failed === 0,
        written,
        failed,
        total: results.length,
        reason,
        localRefs: results.filter((r) => r.ok).map((r) => r.localRef),
      },
    };
  } catch (err) {
    return {
      type: 'memory.persisted',
      payload: {
        taskId,
        round,
        ok: false,
        written: 0,
        failed: 0,
        total: Array.isArray(payload?.items) ? payload.items.length : 0,
        reason: String(err?.message || err),
      },
    };
  }
}
