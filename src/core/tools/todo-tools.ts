import type { JsonValue, TodoItem, TodoStatus } from '../../shared/contracts.js';
import { validationError } from '../errors.js';
import type { ToolExecutionContext, ToolRuntimeOptions } from './file-tools.js';

/**
 * 待办工具：让模型自己维护结构化清单，界面从同一份存储读出来渲染。
 *
 * 口径：
 * - `todo_write` 是**整表替换**：模型每次提交完整清单，删除就是不再列出。
 *   这样不需要模型理解"部分更新"的歧义，也不会出现两份真相。
 * - 同一时间最多一条 `in_progress`：多处并行会让"当前在做什么"失去意义。
 * - 写入落在会话存储里（session_todos），重启与回放都能恢复，界面不靠猜文本。
 * - 待办是过程信息，不触发审批：它不读写工作区文件，也不产生外部副作用。
 */

export const TODO_MAX_ITEMS = 50;
export const TODO_CONTENT_MAX_CHARS = 500;

export interface TodoWriteArgs {
  todos: Array<{ id?: string; content: string; status: TodoStatus }>;
}

function validateTodoStatus(raw: unknown, index: number): TodoStatus {
  if (raw === 'pending' || raw === 'in_progress' || raw === 'completed') {
    return raw;
  }
  throw validationError(
    `todo_write 第 ${index + 1} 项 status 只能是 pending / in_progress / completed`,
  );
}

export function validateTodoWriteArgs(raw: unknown): TodoWriteArgs {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw validationError('todo_write 参数必须为对象');
  }
  const obj = raw as Record<string, unknown>;
  const rawTodos = obj.todos;
  if (!Array.isArray(rawTodos)) {
    throw validationError('todo_write 缺少数组参数：todos');
  }
  if (rawTodos.length > TODO_MAX_ITEMS) {
    throw validationError(`待办最多 ${TODO_MAX_ITEMS} 条，当前 ${rawTodos.length} 条`);
  }
  let inProgressCount = 0;
  const todos = rawTodos.map((item, index) => {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw validationError(`todo_write 第 ${index + 1} 项必须是对象`);
    }
    const seg = item as Record<string, unknown>;
    const content = typeof seg.content === 'string' ? seg.content.trim() : '';
    if (!content) {
      throw validationError(`todo_write 第 ${index + 1} 项 content 不能为空`);
    }
    if (content.length > TODO_CONTENT_MAX_CHARS) {
      throw validationError(
        `todo_write 第 ${index + 1} 项内容超过 ${TODO_CONTENT_MAX_CHARS} 字符`,
      );
    }
    const status = validateTodoStatus(seg.status, index);
    if (status === 'in_progress') {
      inProgressCount += 1;
    }
    const id =
      typeof seg.id === 'string' && seg.id.trim().length > 0
        ? seg.id.trim().slice(0, 128)
        : `todo_${index + 1}`;
    return { id, content, status };
  });
  if (inProgressCount > 1) {
    throw validationError('同一时间最多一条待办处于 in_progress');
  }
  return { todos };
}

function todoStore(runtime: ToolRuntimeOptions) {
  const replace = runtime.service.replaceTodos;
  const list = runtime.service.listTodos;
  if (!replace || !list) {
    throw validationError(
      '当前宿主未提供待办存储能力，todo_write 不可用',
    );
  }
  return { replace, list };
}

export async function runTodoWriteTool(
  runtime: ToolRuntimeOptions,
  rawArgs: unknown,
  context: ToolExecutionContext,
): Promise<JsonValue> {
  const args = validateTodoWriteArgs(rawArgs);
  const store = todoStore(runtime);
  const todos: TodoItem[] = args.todos.map((item, index) => ({
    id: item.id ?? `todo_${index + 1}`,
    content: item.content,
    status: item.status,
  }));
  const persisted = store.replace(context.sessionId, todos);
  return {
    ok: true,
    count: persisted.length,
    todos: persisted.map((item) => ({
      id: item.id,
      content: item.content,
      status: item.status,
    })),
  };
}

export async function runTodoReadTool(
  runtime: ToolRuntimeOptions,
  _rawArgs: unknown,
  context: ToolExecutionContext,
): Promise<JsonValue> {
  const store = todoStore(runtime);
  const todos = store.list(context.sessionId);
  return {
    ok: true,
    count: todos.length,
    todos: todos.map((item) => ({
      id: item.id,
      content: item.content,
      status: item.status,
    })),
  };
}
