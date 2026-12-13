import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { sidecarHome } from '../config.mjs';

// 本地记忆库：云端只存摘要与指针，原文（transcript）和条目详情留在本机。
// 数据库路径固定为 sidecar-home/memory/memory.db；打不开时整体降级为「不写本地」，
// 所有方法都 no-op，绝不把异常抛给调用方导致步骤失败。
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS transcripts (
    task_id INTEGER NOT NULL,
    step_id INTEGER NOT NULL,
    run_id INTEGER,
    content TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (task_id, step_id)
  );

  CREATE TABLE IF NOT EXISTS summaries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id INTEGER NOT NULL,
    step_id INTEGER,
    level TEXT NOT NULL,
    summary TEXT NOT NULL,
    local_ref TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS items (
    local_ref TEXT PRIMARY KEY,
    project_id INTEGER NOT NULL,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    summary TEXT NOT NULL,
    raw_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  -- 项目对话全量本地副本：云端只保留最近窗口，更早记录从这里按需取回。
  CREATE TABLE IF NOT EXISTS chat_messages (
    event_id INTEGER PRIMARY KEY,
    thread_task_id INTEGER NOT NULL,
    project_id INTEGER,
    role TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'chat',
    content TEXT NOT NULL,
    meta_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_chat_thread_event
    ON chat_messages(thread_task_id, event_id);

  -- 项目对话 ack 高水位：只推进到「本机已连续落盘」的最大 event id。
  -- 补发与实时消息交错时，不能用 MAX(event_id)，否则会跳过中间缺口。
  CREATE TABLE IF NOT EXISTS chat_acks (
    thread_task_id INTEGER PRIMARY KEY,
    last_event_id INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
  );

  -- 项目现状历史版本：云端保留有限条数，这里不裁剪。
  CREATE TABLE IF NOT EXISTS project_state_versions (
    project_id INTEGER NOT NULL,
    version INTEGER NOT NULL,
    sections_json TEXT NOT NULL DEFAULT '{}',
    source_task_id INTEGER,
    created_at TEXT NOT NULL,
    PRIMARY KEY (project_id, version)
  );
`;

const EMPTY_STATS = Object.freeze({
  available: false, transcripts: 0, summaries: 0, items: 0,
});

/**
 * 打开（必要时创建）本地记忆库。
 * @param {{ homeDir?: string }} [options] homeDir 默认取 sidecarHome()
 * @returns 记忆库句柄；即使打开失败也会返回可用的 no-op 句柄。
 */
export function openStore({ homeDir } = {}) {
  const base = homeDir || sidecarHome();
  const dir = path.join(base, 'memory');
  const file = path.join(dir, 'memory.db');
  let db = null;

  try {
    fs.mkdirSync(dir, { recursive: true });
    db = new DatabaseSync(file);
    db.exec(SCHEMA);
  } catch (err) {
    // 实验性 API 在某些环境可能不可用；不写本地即可，不影响执行。
    console.error('[sidecar memory] 本地记忆库不可用，降级为不写入：', err?.message || err);
    try { db?.close(); } catch { /* ignore */ }
    db = null;
  }

  // 所有写入统一用事务，保证一条记录要么完整落盘要么完全不落盘。
  function writeTx(fn) {
    if (!db) return null;
    db.exec('BEGIN');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  function nowIso() {
    return new Date().toISOString();
  }

  function toSummary(row) {
    if (!row) return null;
    return {
      id: Number(row.id),
      taskId: Number(row.task_id),
      stepId: row.step_id == null ? null : Number(row.step_id),
      level: row.level,
      summary: row.summary,
      localRef: row.local_ref,
      createdAt: row.created_at,
    };
  }

  function toItem(row) {
    if (!row) return null;
    return {
      localRef: row.local_ref,
      projectId: Number(row.project_id),
      kind: row.kind,
      title: row.title,
      summary: row.summary,
      rawJson: row.raw_json,
      updatedAt: row.updated_at,
    };
  }

  function findSummary(taskId, stepId, level) {
    if (stepId == null) {
      return db.prepare(
        'SELECT * FROM summaries WHERE task_id = ? AND step_id IS NULL AND level = ?'
      ).get(Number(taskId), String(level));
    }
    return db.prepare(
      'SELECT * FROM summaries WHERE task_id = ? AND step_id = ? AND level = ?'
    ).get(Number(taskId), Number(stepId), String(level));
  }

  /** 写入（覆盖）步骤原文；主键是 (task_id, step_id)。 */
  function recordTranscript({ taskId, stepId, runId = null, content } = {}) {
    if (!db) return false;
    try {
      writeTx(() => {
        db.prepare(`
          INSERT INTO transcripts (task_id, step_id, run_id, content, created_at)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(task_id, step_id) DO UPDATE SET
            run_id = excluded.run_id,
            content = excluded.content,
            created_at = excluded.created_at
        `).run(
          Number(taskId),
          Number(stepId),
          runId == null ? null : Number(runId),
          String(content ?? ''),
          nowIso()
        );
      });
      return true;
    } catch (err) {
      console.error('[sidecar memory] 写入 transcript 失败：', err?.message || err);
      return false;
    }
  }

  /** 写入摘要；同 (task_id, step_id, level) 重复写入视为更新，保持幂等。 */
  function recordSummary({
    taskId, stepId = null, level = 'step', summary, localRef = null,
  } = {}) {
    if (!db) return null;
    try {
      return writeTx(() => {
        const existing = findSummary(taskId, stepId, level);
        const createdAt = nowIso();
        if (existing) {
          db.prepare(
            'UPDATE summaries SET summary = ?, local_ref = ?, created_at = ? WHERE id = ?'
          ).run(String(summary ?? ''), localRef, createdAt, existing.id);
          return Number(existing.id);
        }
        const result = db.prepare(`
          INSERT INTO summaries (task_id, step_id, level, summary, local_ref, created_at)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(
          Number(taskId),
          stepId == null ? null : Number(stepId),
          String(level),
          String(summary ?? ''),
          localRef,
          createdAt
        );
        return Number(result.lastInsertRowid);
      });
    } catch (err) {
      console.error('[sidecar memory] 写入 summary 失败：', err?.message || err);
      return null;
    }
  }

  /** 项目记忆条目详情（云端 local_ref 指向这里）。 */
  function upsertItem({
    localRef, projectId, kind, title, summary, rawJson,
  } = {}) {
    if (!db) return false;
    try {
      const raw = typeof rawJson === 'string' ? rawJson : JSON.stringify(rawJson ?? {});
      writeTx(() => {
        db.prepare(`
          INSERT INTO items (local_ref, project_id, kind, title, summary, raw_json, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(local_ref) DO UPDATE SET
            project_id = excluded.project_id,
            kind = excluded.kind,
            title = excluded.title,
            summary = excluded.summary,
            raw_json = excluded.raw_json,
            updated_at = excluded.updated_at
        `).run(
          String(localRef),
          Number(projectId),
          String(kind),
          String(title),
          String(summary),
          raw,
          nowIso()
        );
      });
      return true;
    } catch (err) {
      console.error('[sidecar memory] 写入 item 失败：', err?.message || err);
      return false;
    }
  }

  /** 删除一条本机记忆明细（不存在也视为成功，幂等）。 */
  function purgeItem(localRef) {
    if (!db) return false;
    try {
      writeTx(() => {
        db.prepare('DELETE FROM items WHERE local_ref = ?').run(String(localRef));
      });
      return true;
    } catch (err) {
      console.error('[sidecar memory] 删除本地条目失败：', err?.message || err);
      return false;
    }
  }

  /** 删除某次执行的全部本地原文与摘要（无其他记忆引用时由云端下发）。 */
  function purgeTask(taskId) {
    if (!db) return false;
    try {
      writeTx(() => {
        db.prepare('DELETE FROM summaries WHERE task_id = ?').run(Number(taskId));
        db.prepare('DELETE FROM transcripts WHERE task_id = ?').run(Number(taskId));
      });
      return true;
    } catch (err) {
      console.error('[sidecar memory] 删除任务本地记录失败：', err?.message || err);
      return false;
    }
  }

  /**
   * 计算可安全回 ack 的连续高水位。
   * 首次（无 ack 行）时：本地已有消息则从本地最早一条推算连续段；
   * 本地为空则用云端下发的 floorEventId - 1 作为基线（更早的消息云端已裁剪）。
   */
  function advanceChatAck(threadTaskId, floorEventId, currentEventId) {
    const thread = Number(threadTaskId);
    let row = db.prepare(
      'SELECT last_event_id FROM chat_acks WHERE thread_task_id = ?'
    ).get(thread);
    if (!row) {
      const ids = db.prepare(`
        SELECT event_id FROM chat_messages
        WHERE thread_task_id = ? ORDER BY event_id ASC
      `).all(thread).map((item) => Number(item.event_id));
      let ack;
      if (ids.length) {
        // 升级迁移：从本地最早一条开始，只认连续段。
        ack = ids[0] - 1;
        for (const id of ids) {
          if (id === ack + 1) ack += 1;
          else if (id > ack + 1) break;
        }
      } else {
        const floor = Number(floorEventId);
        // 新版云端下发 floorEventId（更早消息已裁剪）；旧版云端回退到
        // 「当前消息 id - 1」的旧行为，避免 ack 永远停在 0 导致反复补发。
        ack = Number.isSafeInteger(floor) && floor > 0
          ? floor - 1
          : Math.max(0, Number(currentEventId) - 1);
        if (!Number.isSafeInteger(ack) || ack < 0) ack = 0;
      }
      db.prepare(`
        INSERT INTO chat_acks (thread_task_id, last_event_id, updated_at)
        VALUES (?, ?, ?)
      `).run(thread, ack, nowIso());
      row = { last_event_id: ack };
    }

    let ack = Number(row.last_event_id) || 0;
    // 只推进到本机确实连续拥有的最大 event id；缺口留给下一轮补发。
    for (;;) {
      const next = db.prepare(
        'SELECT 1 AS ok FROM chat_messages WHERE thread_task_id = ? AND event_id = ?'
      ).get(thread, ack + 1);
      if (!next) break;
      ack += 1;
    }
    if (ack !== Number(row.last_event_id)) {
      db.prepare(`
        UPDATE chat_acks SET last_event_id = ?, updated_at = ? WHERE thread_task_id = ?
      `).run(ack, nowIso(), thread);
    }
    return ack;
  }

  /** 保存一条项目对话消息；返回该 thread 可安全确认的连续 event id（用于 ack）。 */
  function recordChatMessage({
    eventId, threadTaskId, projectId = null, role = 'system',
    kind = 'chat', content = '', meta = {}, createdAt = null, floorEventId = null,
  } = {}) {
    if (!db) return null;
    const id = Number(eventId);
    const thread = Number(threadTaskId);
    if (!Number.isSafeInteger(id) || id <= 0) return null;
    if (!Number.isInteger(thread) || thread <= 0) return null;
    try {
      const metaJson = typeof meta === 'string' ? meta : JSON.stringify(meta ?? {});
      writeTx(() => {
        db.prepare(`
          INSERT INTO chat_messages
            (event_id, thread_task_id, project_id, role, kind, content, meta_json, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(event_id) DO UPDATE SET
            content = excluded.content,
            kind = excluded.kind,
            meta_json = excluded.meta_json
        `).run(
          id, thread,
          projectId == null ? null : Number(projectId),
          String(role), String(kind), String(content ?? ''), metaJson,
          createdAt ? String(createdAt) : nowIso()
        );
      });
      return advanceChatAck(thread, floorEventId, id);
    } catch (err) {
      console.error('[sidecar memory] 写入 chat message 失败：', err?.message || err);
      return null;
    }
  }

  function lastChatEventId(threadTaskId) {
    if (!db) return 0;
    try {
      const row = db.prepare(
        'SELECT MAX(event_id) AS id FROM chat_messages WHERE thread_task_id = ?'
      ).get(Number(threadTaskId));
      return Number(row?.id) || 0;
    } catch {
      return 0;
    }
  }

  /** 更早的历史消息（beforeId / beforeTime 之前，按时间正序返回）。 */
  function listChatMessages({
    threadTaskId, beforeId = null, beforeTime = null, limit = 100,
  } = {}) {
    if (!db) return { messages: [], hasMore: false };
    const take = Math.max(1, Math.min(Number(limit) || 100, 500));
    try {
      const params = [Number(threadTaskId)];
      let where = 'thread_task_id = ?';
      if (beforeId != null && Number(beforeId) > 0) {
        where += ' AND event_id < ?';
        params.push(Number(beforeId));
      }
      // D4：按时间回读项目对话。created_at 是 ISO 字符串，可直接按字典序比较。
      if (beforeTime) {
        where += ' AND created_at < ?';
        params.push(String(beforeTime));
      }
      const rows = db.prepare(`
        SELECT * FROM chat_messages
        WHERE ${where}
        ORDER BY event_id DESC LIMIT ?
      `).all(...params, take + 1);
      const hasMore = rows.length > take;
      const page = (hasMore ? rows.slice(0, take) : rows).reverse();
      return {
        messages: page.map((row) => {
          let meta = {};
          try { meta = JSON.parse(row.meta_json || '{}'); } catch { meta = {}; }
          return {
            id: Number(row.event_id),
            eventId: Number(row.event_id),
            threadTaskId: Number(row.thread_task_id),
            projectId: row.project_id == null ? null : Number(row.project_id),
            role: row.role,
            kind: row.kind,
            content: row.content,
            meta,
            ts: row.created_at,
          };
        }),
        hasMore,
      };
    } catch {
      return { messages: [], hasMore: false };
    }
  }

  /** 保存项目现状版本（同版本覆盖）。 */
  function recordProjectStateVersion({
    projectId, version, sections = {}, sourceTaskId = null, createdAt = null,
  } = {}) {
    if (!db) return false;
    const project = Number(projectId);
    const ver = Number(version);
    if (!Number.isInteger(project) || project <= 0) return false;
    if (!Number.isSafeInteger(ver) || ver <= 0) return false;
    try {
      const sectionsJson = typeof sections === 'string' ? sections : JSON.stringify(sections ?? {});
      writeTx(() => {
        db.prepare(`
          INSERT INTO project_state_versions
            (project_id, version, sections_json, source_task_id, created_at)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(project_id, version) DO UPDATE SET
            sections_json = excluded.sections_json,
            source_task_id = excluded.source_task_id
        `).run(
          project, ver, sectionsJson,
          sourceTaskId == null ? null : Number(sourceTaskId),
          createdAt ? String(createdAt) : nowIso()
        );
      });
      return true;
    } catch (err) {
      console.error('[sidecar memory] 写入项目现状版本失败：', err?.message || err);
      return false;
    }
  }

  function listProjectStateVersions(projectId, { limit = 100 } = {}) {
    if (!db) return [];
    try {
      const take = Math.max(1, Math.min(Number(limit) || 100, 1000));
      return db.prepare(`
        SELECT * FROM project_state_versions
        WHERE project_id = ? ORDER BY version DESC LIMIT ?
      `).all(Number(projectId), take).map((row) => ({
        projectId: Number(row.project_id),
        version: Number(row.version),
        sections: JSON.parse(row.sections_json || '{}'),
        sourceTaskId: row.source_task_id == null ? null : Number(row.source_task_id),
        createdAt: row.created_at,
      }));
    } catch {
      return [];
    }
  }

  function purgeProjectChat(threadTaskId) {
    if (!db) return false;
    try {
      writeTx(() => {
        db.prepare('DELETE FROM chat_messages WHERE thread_task_id = ?').run(Number(threadTaskId));
        db.prepare('DELETE FROM chat_acks WHERE thread_task_id = ?').run(Number(threadTaskId));
      });
      return true;
    } catch (err) {
      console.error('[sidecar memory] 清理本地聊天失败：', err?.message || err);
      return false;
    }
  }

  /**
   * 删除项目时一次性清理本机全部相关数据：
   * 项目对话 + ack、现状历史、项目记忆条目、以及该项目的任务原文/摘要。
   */
  function purgeProjectData({ projectId, threadTaskIds = [], taskIds = [] } = {}) {
    if (!db) return false;
    const threads = (Array.isArray(threadTaskIds) ? threadTaskIds : [])
      .map(Number).filter((id) => Number.isInteger(id) && id > 0);
    const tasks = (Array.isArray(taskIds) ? taskIds : [])
      .map(Number).filter((id) => Number.isInteger(id) && id > 0);
    try {
      writeTx(() => {
        for (const threadId of threads) {
          db.prepare('DELETE FROM chat_messages WHERE thread_task_id = ?').run(threadId);
          db.prepare('DELETE FROM chat_acks WHERE thread_task_id = ?').run(threadId);
        }
        for (const taskId of tasks) {
          db.prepare('DELETE FROM summaries WHERE task_id = ?').run(taskId);
          db.prepare('DELETE FROM transcripts WHERE task_id = ?').run(taskId);
        }
        const pid = Number(projectId);
        if (Number.isInteger(pid) && pid > 0) {
          db.prepare('DELETE FROM project_state_versions WHERE project_id = ?').run(pid);
          db.prepare('DELETE FROM items WHERE project_id = ?').run(pid);
        }
      });
      return true;
    } catch (err) {
      console.error('[sidecar memory] 清理项目本地数据失败：', err?.message || err);
      return false;
    }
  }

  function purgeProjectState(projectId) {
    if (!db) return false;
    try {
      writeTx(() => {
        db.prepare('DELETE FROM project_state_versions WHERE project_id = ?').run(Number(projectId));
      });
      return true;
    } catch (err) {
      console.error('[sidecar memory] 清理本地现状版本失败：', err?.message || err);
      return false;
    }
  }

  function getItem(localRef) {
    if (!db) return null;
    try {
      return toItem(db.prepare('SELECT * FROM items WHERE local_ref = ?').get(String(localRef)));
    } catch {
      return null;
    }
  }

  function getTranscript(taskId, stepId) {
    if (!db) return null;
    try {
      const row = db.prepare(
        'SELECT * FROM transcripts WHERE task_id = ? AND step_id = ?'
      ).get(Number(taskId), Number(stepId));
      if (!row) return null;
      return {
        taskId: Number(row.task_id),
        stepId: Number(row.step_id),
        runId: row.run_id == null ? null : Number(row.run_id),
        content: row.content,
        createdAt: row.created_at,
      };
    } catch {
      return null;
    }
  }

  function listSummaries(taskId) {
    if (!db) return [];
    try {
      return db.prepare(
        'SELECT * FROM summaries WHERE task_id = ? ORDER BY id ASC'
      ).all(Number(taskId)).map(toSummary);
    } catch {
      return [];
    }
  }

  function stats() {
    if (!db) return { ...EMPTY_STATS };
    try {
      return {
        available: true,
        transcripts: Number(db.prepare('SELECT COUNT(*) c FROM transcripts').get().c),
        summaries: Number(db.prepare('SELECT COUNT(*) c FROM summaries').get().c),
        items: Number(db.prepare('SELECT COUNT(*) c FROM items').get().c),
      };
    } catch {
      return { ...EMPTY_STATS };
    }
  }

  function close() {
    try { db?.close(); } catch { /* ignore */ }
    db = null;
  }

  return {
    available: Boolean(db),
    dbPath: file,
    recordTranscript,
    recordSummary,
    upsertItem,
    getItem,
    purgeItem,
    purgeTask,
    getTranscript,
    listSummaries,
    recordChatMessage,
    lastChatEventId,
    listChatMessages,
    recordProjectStateVersion,
    listProjectStateVersions,
    purgeProjectChat,
    purgeProjectState,
    purgeProjectData,
    stats,
    close,
  };
}
