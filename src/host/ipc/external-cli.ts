import { z } from 'zod';
import { unsupported } from '../../core/errors.js';
import { te } from '../../shared/i18n/external-cli.js';
import type {
  ExternalCliDiffSnapshot,
  ExternalCliDispatchInput,
  ExternalCliScanItem,
  ExternalCliSettings,
  ExternalCliStreamEntry,
  ExternalCliTaskSummary,
} from '../../shared/desktop.js';
import type { IpcHandlerRegistrar, IpcInputParser, IpcTargetWebContents } from './registration.js';

/**
 * 外援 IPC 通道。
 *
 * 通道常量放在本模块而不是 `ipc-channels.ts`：P4-B 与并行批次共享写域的隔离要求，
 * 路由层（`ipc-router.ts`）只做装配。渲染层的 `preload` 用同一组常量名转发。
 */
export const EXTERNAL_CLI_CHANNELS = {
  SCAN_INSTALLED: 'jiushililu:externalCli:scanInstalled',
  LIST_TASKS: 'jiushililu:externalCli:listTasks',
  GET_TASK_OUTPUT: 'jiushililu:externalCli:getTaskOutput',
  DISPATCH: 'jiushililu:externalCli:dispatch',
  STOP: 'jiushililu:externalCli:stop',
  FOLLOW_UP: 'jiushililu:externalCli:followUp',
  GET_DIFF: 'jiushililu:externalCli:getDiff',
  APPLY_DIFF: 'jiushililu:externalCli:applyDiff',
  TOGGLE_PTY: 'jiushililu:externalCli:togglePty',
  WRITE_PTY: 'jiushililu:externalCli:writePty',
  RESIZE_PTY: 'jiushililu:externalCli:resizePty',
  EVENT: 'jiushililu:externalCli:event',
} as const;

const taskIdSchema = z.string().trim().min(1).max(128);

const dispatchInputSchema = z
  .object({
    profileId: z.string().trim().min(1).max(64),
    prompt: z.string().trim().min(1).max(200_000),
    mode: z.enum(['read_only', 'worktree']).optional(),
    delivery: z.enum(['worker', 'handoff']).optional(),
    workspaceRoot: z.string().trim().min(1).max(1024).nullable().optional(),
    sessionId: z.string().trim().min(1).max(128).nullable().optional(),
    model: z.string().trim().max(128).nullable().optional(),
    reasoningEffort: z.string().trim().max(64).nullable().optional(),
  })
  .strict();

const followUpInputSchema = z
  .object({
    taskId: taskIdSchema,
    prompt: z.string().trim().min(1).max(200_000),
  })
  .strict();

const applyDiffInputSchema = z
  .object({
    taskId: taskIdSchema,
    snapshotId: z.string().trim().min(1).max(128),
    paths: z.array(z.string().trim().min(1).max(1024)).max(500).optional(),
  })
  .strict();

const togglePtyInputSchema = z
  .object({
    taskId: taskIdSchema,
    enablePty: z.boolean(),
    cols: z.number().int().min(20).max(400).optional(),
    rows: z.number().int().min(5).max(200).optional(),
  })
  .strict();

const writePtyInputSchema = z
  .object({
    taskId: taskIdSchema,
    data: z.string().max(64 * 1024),
  })
  .strict();

const resizePtyInputSchema = z
  .object({
    taskId: taskIdSchema,
    cols: z.number().int().min(20).max(400),
    rows: z.number().int().min(5).max(200),
  })
  .strict();

const taskIdOnlySchema = z.union([taskIdSchema, z.object({ taskId: taskIdSchema }).strict()]);

export interface ExternalCliEventPayload {
  type: 'task' | 'output' | 'completed';
  task: ExternalCliTaskSummary;
  entry?: ExternalCliStreamEntry;
  ptyData?: string;
  internalSummary?: string;
  visibility?: 'internal';
  diffManifest?: Array<{ path: string; oldPath?: string; status: string; additions: number; deletions: number }>;
}

export interface DesktopExternalCliActions {
  scanInstalled?(): Promise<ExternalCliScanItem[]>;
  listTasks?(): Promise<ExternalCliTaskSummary[]>;
  getTaskOutput?(taskId: string): Promise<ExternalCliStreamEntry[]>;
  dispatch?(input: ExternalCliDispatchInput): Promise<ExternalCliTaskSummary>;
  stop?(taskId: string): Promise<{ stopped: boolean }>;
  followUp?(input: { taskId: string; prompt: string }): Promise<{ accepted: boolean; task: ExternalCliTaskSummary }>;
  getDiff?(taskId: string): Promise<ExternalCliDiffSnapshot>;
  applyDiff?(input: { taskId: string; snapshotId?: string; paths?: string[] }): Promise<{
    applied: boolean;
    message: string;
    appliedFiles: string[];
  }>;
  togglePty?(input: {
    taskId: string;
    enablePty: boolean;
    cols?: number;
    rows?: number;
  }): Promise<{ ptyId: string | null }>;
  writePty?(input: { taskId: string; data: string }): Promise<{ written: boolean }>;
  resizePty?(input: { taskId: string; cols: number; rows: number }): Promise<{ resized: boolean }>;
  subscribe?(listener: (event: ExternalCliEventPayload) => void): () => void;
}

export interface RegisterExternalCliHandlersResult {
  dispose(): void;
}

function requireAction<K extends keyof DesktopExternalCliActions>(
  actions: DesktopExternalCliActions,
  key: K,
): NonNullable<DesktopExternalCliActions[K]> {
  const fn = actions[key];
  if (typeof fn !== 'function') {
    throw unsupported(te('bridgeUnavailable'));
  }
  return fn as NonNullable<DesktopExternalCliActions[K]>;
}

function readTaskId(raw: unknown, parseWithSchema: IpcInputParser): string {
  const parsed = parseWithSchema(taskIdOnlySchema, raw);
  return typeof parsed === 'string' ? parsed : parsed.taskId;
}

export function registerExternalCliHandlers(
  registerHandler: IpcHandlerRegistrar<IpcTargetWebContents>,
  parseWithSchema: IpcInputParser,
  actions: DesktopExternalCliActions,
  getWindowWebContents?: () => IpcTargetWebContents | IpcTargetWebContents[] | null,
): RegisterExternalCliHandlersResult {
  const broadcast = (payload: ExternalCliEventPayload): void => {
    if (!getWindowWebContents) return;
    const targets = getWindowWebContents();
    if (!targets) return;
    const list = Array.isArray(targets) ? targets : [targets];
    for (const target of list) {
      if (!target || target.isDestroyed?.()) continue;
      try {
        target.send(EXTERNAL_CLI_CHANNELS.EVENT, payload);
      } catch {
        // 关窗与事件投递交错时静默跳过
      }
    }
  };

  const unsubscribe = actions.subscribe?.(broadcast) ?? null;

  registerHandler(EXTERNAL_CLI_CHANNELS.SCAN_INSTALLED, () => {
    return requireAction(actions, 'scanInstalled')();
  });
  registerHandler(EXTERNAL_CLI_CHANNELS.LIST_TASKS, () => {
    return requireAction(actions, 'listTasks')();
  });
  registerHandler(EXTERNAL_CLI_CHANNELS.GET_TASK_OUTPUT, (_wc, raw) => {
    const taskId = readTaskId(raw, parseWithSchema);
    return requireAction(actions, 'getTaskOutput')(taskId);
  });
  registerHandler(EXTERNAL_CLI_CHANNELS.DISPATCH, (_wc, raw) => {
    const input = parseWithSchema(dispatchInputSchema, raw);
    return requireAction(actions, 'dispatch')(input);
  });
  registerHandler(EXTERNAL_CLI_CHANNELS.STOP, (_wc, raw) => {
    const taskId = readTaskId(raw, parseWithSchema);
    return requireAction(actions, 'stop')(taskId);
  });
  registerHandler(EXTERNAL_CLI_CHANNELS.FOLLOW_UP, (_wc, raw) => {
    const input = parseWithSchema(followUpInputSchema, raw);
    return requireAction(actions, 'followUp')(input);
  });
  registerHandler(EXTERNAL_CLI_CHANNELS.GET_DIFF, (_wc, raw) => {
    const taskId = readTaskId(raw, parseWithSchema);
    return requireAction(actions, 'getDiff')(taskId);
  });
  registerHandler(EXTERNAL_CLI_CHANNELS.APPLY_DIFF, (_wc, raw) => {
    const input = parseWithSchema(applyDiffInputSchema, raw);
    return requireAction(actions, 'applyDiff')(input);
  });
  registerHandler(EXTERNAL_CLI_CHANNELS.TOGGLE_PTY, (_wc, raw) => {
    const input = parseWithSchema(togglePtyInputSchema, raw);
    return requireAction(actions, 'togglePty')(input);
  });
  registerHandler(EXTERNAL_CLI_CHANNELS.WRITE_PTY, (_wc, raw) => {
    const input = parseWithSchema(writePtyInputSchema, raw);
    return requireAction(actions, 'writePty')(input);
  });
  registerHandler(EXTERNAL_CLI_CHANNELS.RESIZE_PTY, (_wc, raw) => {
    const input = parseWithSchema(resizePtyInputSchema, raw);
    return requireAction(actions, 'resizePty')(input);
  });

  return {
    dispose() {
      unsubscribe?.();
    },
  };
}

/** 设置页读取外援配置时的窄接口（只读快照即可）。 */
export type ExternalCliSettingsSnapshot = Pick<
  ExternalCliSettings,
  'enabled' | 'defaultMode' | 'maxConcurrentTasks' | 'outboundRedaction' | 'stripHostCredentials'
>;