import type { ExternalCliStreamEntry, ExternalCliTaskSummary } from '@shared/desktop';

export type StructuredStreamKind =
  | 'thinking'
  | 'tool'
  | 'tool_result'
  | 'message'
  | 'plain'
  | 'stderr'
  | 'system';

export interface StructuredStreamItem {
  kind: StructuredStreamKind;
  title: string;
  preview: string;
  body: string;
  raw: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function compactText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined || value === null) return '';
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function summarizeLine(text: string): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > 90 ? `${clean.slice(0, 87)}...` : clean;
}

function extractTextFromBlocks(blocks: unknown[]): string {
  const parts: string[] = [];
  for (const raw of blocks) {
    const block = asRecord(raw);
    if (!block) continue;
    if (typeof block.text === 'string' && block.text.trim()) {
      parts.push(block.text);
    } else if (typeof block.content === 'string' && block.content.trim()) {
      parts.push(block.content);
    }
  }
  return parts.join('\n').trim();
}

export function parseStructuredStreamEntry(entry: ExternalCliStreamEntry): StructuredStreamItem {
  if (entry.stream === 'system') {
    return {
      kind: 'system',
      title: 'system',
      preview: summarizeLine(entry.text),
      body: entry.text,
      raw: entry.text,
    };
  }
  if (entry.stream === 'stderr') {
    return {
      kind: 'stderr',
      title: 'stderr',
      preview: summarizeLine(entry.text),
      body: entry.text,
      raw: entry.text,
    };
  }
  const trimmed = entry.text.trim();
  if (!trimmed.startsWith('{')) {
    return {
      kind: 'plain',
      title: 'stdout',
      preview: summarizeLine(entry.text),
      body: entry.text,
      raw: entry.text,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed) as unknown;
  } catch {
    return {
      kind: 'plain',
      title: 'stdout',
      preview: summarizeLine(entry.text),
      body: entry.text,
      raw: entry.text,
    };
  }
  const record = asRecord(parsed);
  if (!record) {
    return {
      kind: 'plain',
      title: 'stdout',
      preview: summarizeLine(entry.text),
      body: entry.text,
      raw: entry.text,
    };
  }

  const eventType = typeof record.type === 'string' ? record.type : '';
  const nestedItem = asRecord(record.item);
  const itemType = typeof nestedItem?.type === 'string' ? nestedItem.type : '';

  if (eventType === 'thinking' || eventType === 'reasoning' || itemType === 'reasoning') {
    const body = compactText(record.thinking ?? record.text ?? nestedItem?.text ?? record.reasoning ?? entry.text);
    return { kind: 'thinking', title: 'thinking', preview: summarizeLine(body), body, raw: entry.text };
  }

  if (
    eventType === 'tool_use' ||
    eventType === 'tool_call' ||
    itemType === 'command_execution' ||
    itemType === 'mcp_tool_call'
  ) {
    const name =
      (typeof record.name === 'string' && record.name) ||
      (typeof nestedItem?.command === 'string' && nestedItem.command) ||
      (typeof nestedItem?.tool === 'string' && nestedItem.tool) ||
      (typeof nestedItem?.name === 'string' && nestedItem.name) ||
      eventType ||
      itemType;
    const payload = record.input ?? record.arguments ?? nestedItem?.aggregated_output ?? nestedItem ?? record;
    const body = compactText(payload);
    return {
      kind: 'tool',
      title: summarizeLine(String(name)),
      preview: summarizeLine(body),
      body,
      raw: entry.text,
    };
  }

  if (eventType === 'tool_result' || itemType === 'tool_result') {
    const body = compactText(record.content ?? record.output ?? nestedItem?.output ?? record);
    return {
      kind: 'tool_result',
      title: typeof record.tool_name === 'string' ? record.tool_name : 'tool_result',
      preview: summarizeLine(body),
      body,
      raw: entry.text,
    };
  }

  const message = asRecord(record.message);
  if (message && Array.isArray(message.content)) {
    const blocks = message.content.map(asRecord).filter((b): b is Record<string, unknown> => b !== null);
    const toolBlock = blocks.find((b) => b.type === 'tool_use' || b.type === 'tool_call');
    if (toolBlock) {
      const toolName = typeof toolBlock.name === 'string' ? toolBlock.name : 'tool';
      const body = compactText(toolBlock.input ?? toolBlock.arguments ?? toolBlock);
      return { kind: 'tool', title: toolName, preview: summarizeLine(body), body, raw: entry.text };
    }
    const thinkingBlock = blocks.find((b) => b.type === 'thinking' || b.type === 'reasoning');
    if (thinkingBlock) {
      const body = compactText(thinkingBlock.thinking ?? thinkingBlock.text ?? thinkingBlock);
      return { kind: 'thinking', title: 'thinking', preview: summarizeLine(body), body, raw: entry.text };
    }
    const resultBlock = blocks.find((b) => b.type === 'tool_result');
    if (resultBlock) {
      const body = compactText(resultBlock.content ?? resultBlock);
      return { kind: 'tool_result', title: 'tool_result', preview: summarizeLine(body), body, raw: entry.text };
    }
    const text = extractTextFromBlocks(blocks);
    if (text) {
      return { kind: 'message', title: 'assistant', preview: summarizeLine(text), body: text, raw: entry.text };
    }
  }

  if (
    eventType === 'assistant' ||
    eventType === 'message' ||
    eventType === 'result' ||
    itemType === 'agent_message'
  ) {
    const text =
      (typeof record.result === 'string' && record.result) ||
      (typeof record.text === 'string' && record.text) ||
      (typeof nestedItem?.text === 'string' && nestedItem.text) ||
      compactText(record.content ?? record.message ?? '');
    if (text.trim()) {
      return { kind: 'message', title: eventType || 'message', preview: summarizeLine(text), body: text, raw: entry.text };
    }
  }

  if (eventType) {
    const body = compactText(record);
    return { kind: 'tool_result', title: eventType, preview: summarizeLine(body), body, raw: entry.text };
  }

  return {
    kind: 'plain',
    title: 'stdout',
    preview: summarizeLine(entry.text),
    body: entry.text,
    raw: entry.text,
  };
}

export function mapKeyboardEventToPtySequence(event: {
  key: string;
  ctrlKey?: boolean;
  altKey?: boolean;
  metaKey?: boolean;
}): string | null {
  if (event.altKey || event.metaKey) return null;
  if (event.ctrlKey) {
    const lower = event.key.toLowerCase();
    if (lower === 'c') return '\x03';
    if (lower === 'd') return '\x04';
    if (lower === 'l') return '\x0c';
    if (lower === 'z') return '\x1a';
    return null;
  }
  switch (event.key) {
    case 'ArrowUp':
      return '\x1b[A';
    case 'ArrowDown':
      return '\x1b[B';
    case 'ArrowRight':
      return '\x1b[C';
    case 'ArrowLeft':
      return '\x1b[D';
    case 'Escape':
      return '\x1b';
    case 'Enter':
      return '\r';
    case 'Backspace':
      return '\x7f';
    case 'Tab':
      return '\t';
    case 'Home':
      return '\x1b[H';
    case 'End':
      return '\x1b[F';
    case 'Delete':
      return '\x1b[3~';
    default:
      return event.key.length === 1 ? event.key : null;
  }
}

export function applyMainShellExternalCliEvent(
  prev: ExternalCliTaskSummary[],
  event: { type: 'task' | 'output' | 'completed'; task: ExternalCliTaskSummary },
): ExternalCliTaskSummary[] {
  if (event.type === 'output') {
    return prev;
  }
  const index = prev.findIndex((item) => item.taskId === event.task.taskId);
  if (index === -1) return [event.task, ...prev];
  const next = prev.slice();
  next[index] = event.task;
  return next;
}

export function selectVisibleMainShellExternalCliTasks(
  tasks: ExternalCliTaskSummary[],
  activeSessionId: string | null,
  dismissedIds: ReadonlySet<string>,
): ExternalCliTaskSummary[] {
  return tasks.filter((task) => {
    if (task.sessionId && activeSessionId && task.sessionId !== activeSessionId) {
      return false;
    }
    if (task.status === 'queued' || task.status === 'running') {
      return true;
    }
    return task.delivery === 'handoff' && !dismissedIds.has(task.taskId);
  });
}
