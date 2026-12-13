// Headless CLI 的 JSONL / stream-json 解析。
// 每个 Agent 的 schema 不同，但统一映射到 runTurn 的 text / tool / usage 事件。

const DEFAULT_MAX_TEXT = 200_000;

function appendText(state, value, onUpdate, maxTextChars) {
  const text = String(value ?? '');
  if (!text) return;
  if (state.text.length >= maxTextChars) {
    state.textTruncated = true;
    return;
  }
  const room = maxTextChars - state.text.length;
  state.text += text.slice(0, room);
  if (text.length > room) state.textTruncated = true;
  onUpdate({ type: 'text', text });
}

function toolTitle(input) {
  if (!input || typeof input !== 'object') return '';
  for (const key of ['command', 'description', 'file_path', 'path', 'pattern', 'query']) {
    const value = input[key];
    if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 160);
  }
  return '';
}

function addTool(state, entry, onUpdate) {
  const tool = {
    toolCallId: entry.toolCallId ? String(entry.toolCallId).slice(0, 128) : undefined,
    title: entry.title ? String(entry.title).slice(0, 200) : undefined,
    kind: entry.kind ? String(entry.kind).slice(0, 40) : undefined,
    status: entry.status ? String(entry.status).slice(0, 40) : 'completed',
  };
  state.toolCalls.push(tool);
  onUpdate({ type: 'tool', ...tool });
}

function errorText(value) {
  if (!value) return '';
  if (typeof value === 'string') return value.slice(0, 500);
  if (typeof value.message === 'string') return value.message.slice(0, 500);
  if (typeof value.error?.message === 'string') return value.error.message.slice(0, 500);
  try { return JSON.stringify(value).slice(0, 500); } catch { return 'Agent 执行失败'; }
}

export function normalizeUsage(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const input = usage.input_tokens ?? usage.inputTokens ?? usage.prompt_tokens;
  const output = usage.output_tokens ?? usage.outputTokens ?? usage.completion_tokens;
  const cacheRead = usage.cached_input_tokens
    ?? usage.cache_read_input_tokens
    ?? usage.cacheReadTokens;
  const cacheWrite = usage.cache_creation_input_tokens
    ?? usage.cache_write_input_tokens
    ?? usage.cacheWriteTokens;
  if ([input, output, cacheRead, cacheWrite].every((value) => value === undefined)) return null;
  return {
    inputTokens: Number(input) || 0,
    outputTokens: Number(output) || 0,
    cacheReadTokens: Number(cacheRead) || 0,
    cacheWriteTokens: Number(cacheWrite) || 0,
  };
}

// OpenAI Codex CLI: `codex exec --json`
function codexExecJsonl(event, state, onUpdate, maxTextChars) {
  const type = String(event?.type || '');

  if (type === 'thread.started') {
    state.sessionId = String(event.thread_id || '');
    return;
  }

  if (type === 'item.started' || type === 'item.completed' || type === 'item.updated') {
    const item = event.item || {};
    const status = item.status || (type === 'item.started' ? 'running' : 'completed');
    if (item.type === 'agent_message') {
      // 流式版本可能先在 item.updated 给出片段；只有完成帧才计入正文，避免重复。
      if (type === 'item.completed') {
        const text = item.text
          ?? (Array.isArray(item.content)
            ? item.content.map((block) => block?.text || '').join('')
            : '');
        if (text) appendText(state, text, onUpdate, maxTextChars);
      }
    } else if (item.type === 'command_execution') {
      addTool(state, {
        toolCallId: item.id,
        title: item.command || '运行命令',
        kind: 'execute',
        status,
      }, onUpdate);
    } else if (item.type === 'file_change') {
      const paths = (item.changes || [])
        .map((change) => change?.path)
        .filter(Boolean)
        .slice(0, 6);
      addTool(state, {
        toolCallId: item.id,
        title: paths.length ? `修改 ${paths.join(', ')}` : '修改文件',
        kind: 'edit',
        status,
      }, onUpdate);
    } else if (item.type === 'mcp_tool_call') {
      addTool(state, {
        toolCallId: item.id,
        title: [item.server, item.tool].filter(Boolean).join('/') || 'MCP 工具',
        kind: 'mcp',
        status,
      }, onUpdate);
    } else if (item.type === 'web_search') {
      addTool(state, {
        toolCallId: item.id,
        title: item.query || '网页搜索',
        kind: 'search',
        status,
      }, onUpdate);
    }
    return;
  }

  if (type === 'turn.completed') {
    const usage = normalizeUsage(event.usage);
    state.usage = usage;
    if (usage) onUpdate({ type: 'usage', usage });
    state.stopReason = 'end_turn';
    state.terminal = 'completed';
    return;
  }

  if (type === 'turn.failed') {
    state.error = errorText(event.error || event) || 'Codex 执行失败';
    state.terminal = 'failed';
    return;
  }

  if (type === 'error') {
    state.error = errorText(event) || 'Codex 执行失败';
    state.terminal = 'failed';
  }
}

// CodeBuddy / WorkBuddy: `codebuddy -p -y --output-format stream-json`
// 事件族与 Claude Code stream-json 接近：system / assistant / user / result。
function codebuddyStreamJson(event, state, onUpdate, maxTextChars) {
  const type = String(event?.type || '');

  // C5：CodeBuddy 的 stream-json 首个 system 事件带 session_id，用于 --resume。
  if (type === 'system') {
    const sessionId = event.session_id || event.sessionId || event.data?.session_id;
    if (sessionId) state.sessionId = String(sessionId);
    return;
  }

  if (type === 'assistant') {
    const content = event.message?.content ?? event.content;
    if (typeof content === 'string') {
      appendText(state, content, onUpdate, maxTextChars);
      return;
    }
    for (const block of Array.isArray(content) ? content : []) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'text' && block.text) {
        appendText(state, block.text, onUpdate, maxTextChars);
      } else if (block.type === 'tool_use') {
        addTool(state, {
          toolCallId: block.id,
          title: [block.name, toolTitle(block.input)].filter(Boolean).join(' · ') || '工具调用',
          kind: 'tool',
          status: 'running',
        }, onUpdate);
      }
    }
    return;
  }

  if (type === 'user') {
    const content = event.message?.content ?? event.content;
    for (const block of Array.isArray(content) ? content : []) {
      if (block?.type !== 'tool_result') continue;
      addTool(state, {
        toolCallId: block.tool_use_id,
        title: '工具结果',
        kind: 'tool',
        status: block.is_error ? 'error' : 'completed',
      }, onUpdate);
    }
    return;
  }

  if (type === 'result') {
    const usage = normalizeUsage(event.usage);
    state.usage = usage;
    if (usage) onUpdate({ type: 'usage', usage });
    state.stopReason = String(event.stop_reason || event.stopReason || 'end_turn');
    if (event.is_error) {
      const errors = Array.isArray(event.errors)
        ? event.errors.filter(Boolean).join('; ')
        : '';
      state.error = errors
        || errorText(event.error)
        || errorText(event.errors_info)
        || (typeof event.result === 'string' ? event.result.slice(0, 500) : '')
        || 'CodeBuddy 执行失败';
      state.terminal = 'failed';
    } else {
      // 有些版本只在 result 帧给最终正文；避免与 assistant 文本重复。
      if (!state.text && typeof event.result === 'string' && event.result) {
        appendText(state, event.result, onUpdate, maxTextChars);
      }
      state.terminal = 'completed';
    }
    return;
  }

  if (type === 'error') {
    state.error = errorText(event) || 'CodeBuddy 执行失败';
    state.terminal = 'failed';
  }
}

// GitHub Copilot CLI: `copilot --output-format=json`，事件带 type + data。
// 不同版本的事件名有差异（tool.result / tool.execution_complete 等），解析器保持宽容。
function copilotJsonl(event, state, onUpdate, maxTextChars) {
  const type = String(event?.type || '');
  const data = event?.data && typeof event.data === 'object' ? event.data : {};

  // C5：为将来 resume 预留；当前 Copilot 暂不启用复用。
  if (type === 'session.start') {
    const sessionId = data.sessionId || data.session_id || event.sessionId;
    if (sessionId) state.sessionId = String(sessionId);
    return;
  }

  if (type === 'assistant.message_delta') {
    const text = data.delta ?? data.content ?? event.delta ?? '';
    if (typeof text === 'string' && text) {
      state.copilotSawDelta = true;
      appendText(state, text, onUpdate, maxTextChars);
    }
    return;
  }

  if (type === 'assistant.message') {
    const text = typeof data.content === 'string'
      ? data.content
      : (typeof event.content === 'string' ? event.content : '');
    // 已经用 delta 流过正文时，完整消息不再重复追加。
    if (text && !state.copilotSawDelta) appendText(state, text, onUpdate, maxTextChars);
    state.copilotSawDelta = false;

    const requests = data.toolRequests || data.tool_requests || [];
    for (const request of Array.isArray(requests) ? requests : []) {
      addTool(state, {
        toolCallId: request.toolCallId || request.tool_call_id,
        title: [request.name, toolTitle(request.arguments)].filter(Boolean).join(' · ') || '工具调用',
        kind: 'tool',
        status: 'running',
      }, onUpdate);
    }

    const usage = normalizeUsage(data.usage || event.usage);
    if (usage) {
      state.usage = usage;
      onUpdate({ type: 'usage', usage });
    }
    return;
  }

  if (type === 'assistant.tool_request') {
    addTool(state, {
      toolCallId: data.toolCallId || data.tool_call_id,
      title: [data.toolName || data.name, toolTitle(data.arguments)].filter(Boolean).join(' · ') || '工具调用',
      kind: 'tool',
      status: 'running',
    }, onUpdate);
    return;
  }

  if (type === 'tool.result' || type === 'tool.execution_complete') {
    const failed = data.success === false || Boolean(data.error);
    addTool(state, {
      toolCallId: data.toolCallId || data.tool_call_id,
      title: data.toolName || data.tool || data.name || '工具结果',
      kind: 'tool',
      status: failed ? 'error' : 'completed',
    }, onUpdate);
    return;
  }

  if (type === 'result') {
    const usage = normalizeUsage(data.usage || event.usage);
    if (usage) {
      state.usage = usage;
      onUpdate({ type: 'usage', usage });
    }
    state.stopReason = String(data.stopReason || event.stopReason || 'end_turn');
    if (data.success === false || data.error || event.error) {
      state.error = errorText(data.error || event.error || data) || 'GitHub Copilot 执行失败';
      state.terminal = 'failed';
    } else {
      state.terminal = 'completed';
    }
    return;
  }

  if (type === 'session.shutdown') {
    // session.shutdown.modelMetrics 是 token 用量的权威来源之一。
    if (!state.usage && data.modelMetrics && typeof data.modelMetrics === 'object') {
      let inputTokens = 0;
      let outputTokens = 0;
      let cacheReadTokens = 0;
      let cacheWriteTokens = 0;
      for (const metrics of Object.values(data.modelMetrics)) {
        if (!metrics || typeof metrics !== 'object') continue;
        inputTokens += Number(metrics.inputTokens) || 0;
        outputTokens += Number(metrics.outputTokens) || 0;
        cacheReadTokens += Number(metrics.cacheReadTokens) || 0;
        cacheWriteTokens += Number(metrics.cacheWriteTokens) || 0;
      }
      if (inputTokens || outputTokens || cacheReadTokens || cacheWriteTokens) {
        const usage = { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens };
        state.usage = usage;
        onUpdate({ type: 'usage', usage });
      }
    }
    return;
  }

  if (type === 'session.error' || type === 'error') {
    state.error = errorText(data.error || event.error || data || event) || 'GitHub Copilot 执行失败';
    state.terminal = 'failed';
  }
}

const PARSERS = {
  codexExecJsonl,
  codebuddyStreamJson,
  copilotJsonl,
};

export function createParser(name, { onUpdate = () => {}, maxTextChars = DEFAULT_MAX_TEXT } = {}) {
  const impl = PARSERS[String(name)];
  if (!impl) throw new Error(`未知的 CLI 输出解析器：${name}`);
  const state = {
    text: '',
    toolCalls: [],
    usage: null,
    stopReason: null,
    textTruncated: false,
    terminal: null,
    error: null,
    sessionId: '',
    copilotSawDelta: false,
  };

  return {
    handle(event) {
      if (!event || typeof event !== 'object') return state.terminal;
      impl(event, state, onUpdate, maxTextChars);
      return state.terminal;
    },
    snapshot() {
      return { ...state, toolCalls: state.toolCalls.slice() };
    },
    finish({ exitCode = 0, requireResult = false } = {}) {
      if (!state.terminal) {
        if (state.error) {
          state.terminal = 'failed';
        } else if (requireResult) {
          state.terminal = 'failed';
          state.error = `Agent 未返回结果帧（exit ${exitCode}）`;
        } else if (exitCode !== 0) {
          state.terminal = 'failed';
          state.error = `Agent 退出码 ${exitCode}`;
        } else {
          state.terminal = 'completed';
          state.stopReason = state.stopReason || 'end_turn';
        }
      }
      if (state.terminal === 'failed' && !state.error) state.error = 'Agent 执行失败';
      return {
        text: state.text,
        usage: state.usage,
        stopReason: state.stopReason,
        toolCalls: state.toolCalls,
        textTruncated: state.textTruncated,
        terminal: state.terminal,
        error: state.error,
        sessionId: state.sessionId,
      };
    },
  };
}

export { PARSERS };
