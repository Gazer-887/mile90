import type {
  ExternalCliDiffSnapshot,
  ExternalCliDispatchInput,
  ExternalCliRolePreset,
  ExternalCliScanItem,
  ExternalCliTaskSummary,
} from '../../shared/desktop.js';
import { te } from '../../shared/i18n/external-cli.js';
import { validationError } from '../errors.js';

/**
 * 外援工具族（Wave 4 P4-B）。
 *
 * 三个工具刻意只覆盖「派活 / 看活 / 收活」：`external_cli_list`、`external_cli_dispatch`、
 * `external_cli_control`。派发一律非阻塞（宿主侧 <100ms 返回），结果只报任务句柄；
 * 真正的输出留在右工作台「外援侧边对话」里看，不塞进主会话上下文。
 */

export const EXTERNAL_CLI_TOOL_NAMES = [
  'external_cli_list',
  'external_cli_dispatch',
  'external_cli_control',
] as const;

export type ExternalCliToolName = (typeof EXTERNAL_CLI_TOOL_NAMES)[number];

export interface ExternalCliToolSchemaDefinition {
  name: ExternalCliToolName;
  description: string;
  parameters: Record<string, unknown>;
  supported: boolean;
}

export interface ExternalCliToolPorts {
  listProfiles(): ExternalCliScanItem[] | Promise<ExternalCliScanItem[]>;
  listTasks(): ExternalCliTaskSummary[] | Promise<ExternalCliTaskSummary[]>;
  dispatch(input: ExternalCliDispatchInput): Promise<ExternalCliTaskSummary>;
  status(taskId: string): Promise<ExternalCliTaskSummary | null>;
  stop(taskId: string): Promise<{ stopped: boolean }>;
  followUp(input: { taskId: string; prompt: string }): Promise<{ accepted: boolean; task: ExternalCliTaskSummary }>;
  getDiff(taskId: string): Promise<ExternalCliDiffSnapshot>;
}

export type ExternalCliToolResult = Record<string, unknown>;

const CONTROL_ACTIONS = ['status', 'stop', 'follow_up', 'diff'] as const;
export type ExternalCliControlAction = (typeof CONTROL_ACTIONS)[number];

export function normalizeExternalCliControlAction(rawArgs: unknown): ExternalCliControlAction | null {
  const args = asRecord(rawArgs);
  const action = readString(args, 'action');
  if (!action || !(CONTROL_ACTIONS as readonly string[]).includes(action)) {
    return null;
  }
  return action as ExternalCliControlAction;
}

export function isExternalCliToolName(name: string): name is ExternalCliToolName {
  return (EXTERNAL_CLI_TOOL_NAMES as readonly string[]).includes(name);
}

/**
 * 工具描述按当前语言现算。
 *
 * 不写成模块级常量：设置页切语言后，工具清单也应是新语言（与 `t()` 的其它调用点一致）。
 */
export function buildExternalCliToolSchemas(): ExternalCliToolSchemaDefinition[] {
  return [
    {
      name: 'external_cli_list',
      supported: true,
      description: te('toolListDescription'),
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {},
      },
    },
    {
      name: 'external_cli_dispatch',
      supported: true,
      description: te('toolDispatchDescription'),
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['profile', 'prompt'],
        properties: {
          profile: {
            type: 'string',
            minLength: 1,
            maxLength: 64,
            description: te('toolDispatchProfileParam'),
          },
          prompt: {
            type: 'string',
            minLength: 1,
            maxLength: 200_000,
            description: te('toolDispatchPromptParam'),
          },
          mode: {
            type: 'string',
            enum: ['read_only', 'worktree'],
            description: te('toolDispatchModeParam'),
          },
          delivery: {
            type: 'string',
            enum: ['worker', 'handoff'],
            description: te('toolDispatchDeliveryParam'),
          },
          workspace_root: {
            type: 'string',
            maxLength: 1024,
            description: te('toolDispatchWorkspaceParam'),
          },
        },
      },
    },
    {
      name: 'external_cli_control',
      supported: true,
      description: te('toolControlDescription'),
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['action'],
        properties: {
          action: {
            type: 'string',
            enum: [...CONTROL_ACTIONS],
            description: te('toolControlActionParam'),
          },
          task_id: {
            type: 'string',
            minLength: 1,
            maxLength: 128,
            description: te('toolControlTaskParam'),
          },
          prompt: {
            type: 'string',
            maxLength: 200_000,
            description: te('toolControlPromptParam'),
          },
        },
      },
    },
  ];
}

function readString(args: Record<string, unknown>, key: string): string | null {
  const value = args[key];
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function requireTaskId(args: Record<string, unknown>): string {
  const taskId = readString(args, 'task_id');
  if (!taskId) throw validationError(te('toolTaskIdRequired'));
  return taskId;
}

function asRecord(args: unknown): Record<string, unknown> {
  return args && typeof args === 'object' && !Array.isArray(args)
    ? (args as Record<string, unknown>)
    : {};
}

export async function runExternalCliTool(
  name: ExternalCliToolName,
  rawArgs: unknown,
  ports: ExternalCliToolPorts,
  context?: { sessionId?: string | null },
): Promise<ExternalCliToolResult> {
  const args = asRecord(rawArgs);
  switch (name) {
    case 'external_cli_list': {
      const [profiles, tasks] = await Promise.all([
        ports.listProfiles(),
        ports.listTasks(),
      ]);
      return {
        profiles: profiles.map((profile) => ({
          id: profile.id,
          name: profile.name,
          executable: profile.executable,
          detected: profile.detected,
          official: profile.official,
          resolvedPath: profile.resolvedPath,
        })),
        tasks: tasks.map(summarizeTask),
        activeCount: tasks.filter((task) => task.status === 'running' || task.status === 'queued').length,
      };
    }
    case 'external_cli_dispatch': {
      const profile = readString(args, 'profile');
      const prompt = readString(args, 'prompt');
      if (!profile) throw validationError(te('toolProfileRequired'));
      if (!prompt) throw validationError(te('promptRequired'));
      const mode = args.mode === 'worktree' || args.mode === 'read_only' ? args.mode : undefined;
      const delivery = args.delivery === 'handoff' || args.delivery === 'worker' ? args.delivery : undefined;
      const workspaceRoot = readString(args, 'workspace_root');
      const sessionId = typeof context?.sessionId === 'string' && context.sessionId.trim()
        ? context.sessionId.trim()
        : undefined;
      const task = await ports.dispatch({
        profileId: profile,
        prompt,
        ...(mode ? { mode } : {}),
        ...(delivery ? { delivery } : {}),
        ...(workspaceRoot ? { workspaceRoot } : {}),
        ...(sessionId ? { sessionId } : {}),
      });
      return {
        taskId: task.taskId,
        worktreePath: task.worktreePath ?? null,
        status: task.status,
        name: task.name,
        mode: task.mode,
        delivery: task.delivery,
        supportsResume: task.supportsResume,
      };
    }
    case 'external_cli_control': {
      const action = normalizeExternalCliControlAction(args);
      if (!action) {
        throw validationError(te('toolControlActionInvalid'));
      }
      if (action === 'status') {
        const task = await ports.status(requireTaskId(args));
        if (!task) throw validationError(te('toolTaskNotFound'));
        return { task: summarizeTask(task) };
      }
      if (action === 'stop') {
        const taskId = requireTaskId(args);
        const result = await ports.stop(taskId);
        return { taskId, stopped: result.stopped };
      }
      if (action === 'follow_up') {
        const taskId = requireTaskId(args);
        const prompt = readString(args, 'prompt');
        if (!prompt) throw validationError(te('followUpPromptRequired'));
        const result = await ports.followUp({ taskId, prompt });
        return { taskId, accepted: result.accepted, task: summarizeTask(result.task) };
      }
      const snapshot = await ports.getDiff(requireTaskId(args));
      return {
        taskId: snapshot.taskId,
        worktreePath: snapshot.worktreePath,
        truncated: snapshot.truncated,
        files: snapshot.files,
        diffText: snapshot.diffText,
      };
    }
    default:
      throw validationError(te('toolUnknownName'));
  }
}

function summarizeTask(task: ExternalCliTaskSummary): Record<string, unknown> {
  return {
    taskId: task.taskId,
    name: task.name,
    ...(task.rolePreset ? { rolePreset: task.rolePreset as ExternalCliRolePreset } : {}),
    mode: task.mode,
    delivery: task.delivery,
    status: task.status,
    startedAt: task.startedAt,
    finishedAt: task.finishedAt ?? null,
    durationMs: task.durationMs,
    worktreePath: task.worktreePath ?? null,
    ptyId: task.ptyId ?? null,
    supportsResume: task.supportsResume,
    externalSessionId: task.externalSessionId ?? null,
    usage: task.usage ?? null,
    lastLine: task.lastLine ?? null,
    error: task.error ?? null,
    changedFilesCount: task.changedFilesCount ?? 0,
  };
}