import { describe, expect, it, vi } from 'vitest';
import type { z } from 'zod';
import {
  EXTERNAL_CLI_CHANNELS,
  registerExternalCliHandlers,
  type DesktopExternalCliActions,
  type ExternalCliEventPayload,
} from '../../src/host/ipc/external-cli.js';
import type { IpcTargetWebContents } from '../../src/host/ipc/registration.js';
import type { ExternalCliTaskSummary } from '../../src/shared/desktop.js';

type Handler = (sender: IpcTargetWebContents, raw: unknown) => Promise<unknown> | unknown;

function makeRegistrar(): {
  handlers: Map<string, Handler>;
  register: (channel: string, handler: Handler) => void;
} {
  const handlers = new Map<string, Handler>();
  return {
    handlers,
    register: (channel, handler) => {
      handlers.set(channel, handler);
    },
  };
}

const parseWithSchema = <T>(schema: z.ZodType<T>, raw: unknown): T => schema.parse(raw);

function task(overrides: Partial<ExternalCliTaskSummary> = {}): ExternalCliTaskSummary {
  return {
    taskId: 'ext_1',
    profileId: 'claude',
    name: 'Claude Code',
    rolePreset: 'reviewer',
    mode: 'read_only',
    delivery: 'worker',
    status: 'running',
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: null,
    durationMs: 0,
    worktreePath: null,
    branchName: null,
    externalSessionId: null,
    supportsResume: true,
    ptyId: null,
    usage: null,
    lastLine: null,
    error: null,
    changedFilesCount: 0,
    ...overrides,
  };
}

const sender = { id: 1, send: () => undefined, isDestroyed: () => false } as unknown as IpcTargetWebContents;

describe('外援 IPC 通道', () => {
  it('注册全部 9 个通道，并走 Zod 校验', async () => {
    const registrar = makeRegistrar();
    const dispatch = vi.fn(async () => task());
    const writePty = vi.fn(async () => ({ written: true }));
    const resizePty = vi.fn(async () => ({ resized: true }));
    const actions: DesktopExternalCliActions = {
      scanInstalled: async () => [],
      listTasks: async () => [],
      getTaskOutput: async () => [],
      dispatch,
      stop: async () => ({ stopped: true }),
      followUp: async () => ({ accepted: false, task: task() }),
      getDiff: async () => ({ taskId: 'ext_1', worktreePath: null, files: [], diffText: '', truncated: false }),
      applyDiff: async () => ({ applied: false, message: 'noop', appliedFiles: [] }),
      togglePty: async () => ({ ptyId: null }),
      writePty,
      resizePty,
    };
    registerExternalCliHandlers(registrar.register, parseWithSchema, actions);

    for (const channel of Object.values(EXTERNAL_CLI_CHANNELS)) {
      if (channel === EXTERNAL_CLI_CHANNELS.EVENT) continue;
      expect(registrar.handlers.has(channel)).toBe(true);
    }

    const writeHandler = registrar.handlers.get(EXTERNAL_CLI_CHANNELS.WRITE_PTY)!;
    await writeHandler(sender, { taskId: 'ext_1', data: '\x1b[A' });
    expect(writePty).toHaveBeenCalledWith({ taskId: 'ext_1', data: '\x1b[A' });

    const resizeHandler = registrar.handlers.get(EXTERNAL_CLI_CHANNELS.RESIZE_PTY)!;
    await resizeHandler(sender, { taskId: 'ext_1', cols: 120, rows: 40 });
    expect(resizePty).toHaveBeenCalledWith({ taskId: 'ext_1', cols: 120, rows: 40 });
    await expect((async () => resizeHandler(sender, { taskId: 'ext_1', cols: 5, rows: 40 }))()).rejects.toThrow();

    const handler = registrar.handlers.get(EXTERNAL_CLI_CHANNELS.DISPATCH)!;
    // IPC 处理器的校验失败是同步抛出；包成 async 才能用 rejects 断言。
    const invoke = async (raw: unknown) => handler(sender, raw);
    await invoke({ profileId: 'claude', prompt: 'review this' });
    expect(dispatch).toHaveBeenCalledWith({ profileId: 'claude', prompt: 'review this' });

    await expect(invoke({ profileId: 'claude' })).rejects.toThrow();
    await expect(invoke({ profileId: 'claude', prompt: 'x', unexpected: true })).rejects.toThrow();
    await expect(invoke({ profileId: 'claude', prompt: 'x', mode: 'mesh' })).rejects.toThrow();

    const applyHandler = registrar.handlers.get(EXTERNAL_CLI_CHANNELS.APPLY_DIFF)!;
    await expect((async () => applyHandler(sender, { taskId: 'ext_1' }))()).rejects.toThrow();
    await expect((async () => applyHandler(sender, { taskId: 'ext_1', snapshotId: '' }))()).rejects.toThrow();
    await applyHandler(sender, { taskId: 'ext_1', snapshotId: 'diff_123456', paths: ['src/a.ts'] });
  });

  it('任务 id 接受裸字符串和 { taskId } 两种形状', async () => {
    const registrar = makeRegistrar();
    const stop = vi.fn(async () => ({ stopped: true }));
    registerExternalCliHandlers(registrar.register, parseWithSchema, {
      stop,
    });
    const handler = registrar.handlers.get(EXTERNAL_CLI_CHANNELS.STOP)!;
    const invoke = async (raw: unknown) => handler(sender, raw);
    await invoke('ext_1');
    await invoke({ taskId: 'ext_2' });
    expect(stop).toHaveBeenNthCalledWith(1, 'ext_1');
    expect(stop).toHaveBeenNthCalledWith(2, 'ext_2');
    await expect(invoke(42)).rejects.toThrow();
  });

  it('事件广播到所有存活窗口，销毁的窗口被跳过；dispose 退订', () => {
    const registrar = makeRegistrar();
    let listener: ((event: ExternalCliEventPayload) => void) | null = null;
    const unsubscribe = vi.fn();
    const actions: DesktopExternalCliActions = {
      subscribe: (next) => {
        listener = next;
        return unsubscribe;
      },
    };
    const alive = { id: 1, send: vi.fn(), isDestroyed: () => false };
    const dead = { id: 2, send: vi.fn(), isDestroyed: () => true };
    const registered = registerExternalCliHandlers(
      registrar.register,
      parseWithSchema,
      actions,
      () => [alive as unknown as IpcTargetWebContents, dead as unknown as IpcTargetWebContents],
    );

    const payload: ExternalCliEventPayload = {
      type: 'completed',
      task: task({ status: 'completed' }),
      internalSummary: 'done',
      visibility: 'internal',
    };
    expect(typeof listener).toBe('function');
    listener!(payload);
    expect(alive.send).toHaveBeenCalledWith(EXTERNAL_CLI_CHANNELS.EVENT, payload);
    expect(dead.send).not.toHaveBeenCalled();

    registered.dispose();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('宿主没接线时如实报 UNSUPPORTED，而不是假装成功', async () => {
    const registrar = makeRegistrar();
    registerExternalCliHandlers(registrar.register, parseWithSchema, {});
    const handler = registrar.handlers.get(EXTERNAL_CLI_CHANNELS.LIST_TASKS)!;
    await expect((async () => handler(sender, undefined))()).rejects.toMatchObject({
      code: 'UNSUPPORTED',
    });
  });
});