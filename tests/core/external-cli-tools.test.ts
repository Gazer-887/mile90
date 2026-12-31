import { describe, expect, it, vi } from 'vitest';
import {
  EXTERNAL_CLI_TOOL_NAMES,
  buildExternalCliToolSchemas,
  isExternalCliToolName,
  runExternalCliTool,
  type ExternalCliToolPorts,
} from '../../src/core/tools/external-cli-tools.js';
import type {
  ExternalCliDiffSnapshot,
  ExternalCliDispatchInput,
  ExternalCliScanItem,
  ExternalCliTaskSummary,
} from '../../src/shared/desktop.js';
import { setActiveLocale } from '../../src/shared/i18n/index.js';

function task(overrides: Partial<ExternalCliTaskSummary> = {}): ExternalCliTaskSummary {
  return {
    taskId: 'ext_1',
    profileId: 'claude',
    name: 'Claude Code',
    rolePreset: 'reviewer',
    mode: 'read_only',
    delivery: 'worker',
    status: 'queued',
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

const profile: ExternalCliScanItem = {
  id: 'claude',
  name: 'Claude Code',
  executable: 'claude',
  resolvedPath: 'C:/bin/claude.exe',
  detected: true,
  official: true,
};

const diff: ExternalCliDiffSnapshot = {
  taskId: 'ext_1',
  worktreePath: 'C:/wt/ext_1',
  files: [{ path: 'src/a.ts', status: 'modified', additions: 2, deletions: 1 }],
  diffText: 'diff --git a/src/a.ts b/src/a.ts',
  truncated: false,
};

function ports(overrides: Partial<ExternalCliToolPorts> = {}): ExternalCliToolPorts {
  return {
    listProfiles: () => [profile],
    listTasks: () => [task({ status: 'completed' }), task({ taskId: 'ext_2', status: 'running' })],
    dispatch: vi.fn(async (input: ExternalCliDispatchInput) => task({
      taskId: 'ext_new',
      mode: input.mode ?? 'read_only',
      delivery: input.delivery ?? 'worker',
    })),
    status: vi.fn(async (taskId: string) => (taskId === 'ext_1' ? task() : null)),
    stop: vi.fn(async () => ({ stopped: true })),
    followUp: vi.fn(async () => ({ accepted: true, task: task({ taskId: 'ext_resume' }) })),
    getDiff: vi.fn(async () => diff),
    ...overrides,
  };
}

describe('外援工具族', () => {
  it('工具名封闭且能被识别', () => {
    expect([...EXTERNAL_CLI_TOOL_NAMES]).toEqual([
      'external_cli_list',
      'external_cli_dispatch',
      'external_cli_control',
    ]);
    expect(isExternalCliToolName('external_cli_list')).toBe(true);
    expect(isExternalCliToolName('team')).toBe(false);
  });

  it('schema 必填项与 3 个工具一一对应', () => {
    const schemas = buildExternalCliToolSchemas();
    expect(schemas.map((schema) => schema.name)).toEqual([...EXTERNAL_CLI_TOOL_NAMES]);
    const dispatchSchema = schemas[1]!.parameters as {
      required: string[];
      properties: Record<string, unknown>;
    };
    expect(dispatchSchema.required).toEqual(['profile', 'prompt']);
    expect(Object.keys(dispatchSchema.properties)).toContain('workspace_root');
    const controlSchema = schemas[2]!.parameters as {
      required: string[];
      properties: { action: { enum: string[] } };
    };
    expect(controlSchema.required).toEqual(['action']);
    expect(controlSchema.properties.action.enum).toEqual(['status', 'stop', 'follow_up', 'diff']);
  });

  it('list 汇总档案、任务与活跃数', async () => {
    const result = await runExternalCliTool('external_cli_list', {}, ports());
    expect(result.activeCount).toBe(1);
    expect((result.profiles as unknown[])[0]).toMatchObject({ id: 'claude', detected: true, official: true });
    expect((result.tasks as unknown[]).length).toBe(2);
    expect(JSON.stringify(result)).not.toMatch(/balance|quota|credit|billing/i);
  });

  it('dispatch 只回任务句柄，不把输出塞进主会话', async () => {
    const dispatch = vi.fn(async (input: ExternalCliDispatchInput) => task({
      taskId: 'ext_new',
      status: 'queued',
      worktreePath: '/tmp/wt/ext_new',
      mode: input.mode ?? 'read_only',
      delivery: input.delivery ?? 'worker',
    }));
    const result = await runExternalCliTool(
      'external_cli_dispatch',
      { profile: 'claude', prompt: 'review it', mode: 'worktree', delivery: 'handoff' },
      ports({ dispatch }),
    );
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({
      profileId: 'claude',
      prompt: 'review it',
      mode: 'worktree',
      delivery: 'handoff',
    }));
    expect(result).toMatchObject({
      taskId: 'ext_new',
      worktreePath: '/tmp/wt/ext_new',
      status: 'queued',
      mode: 'worktree',
      delivery: 'handoff',
    });
    expect(Object.keys(result).sort()).toEqual([
      'delivery', 'mode', 'name', 'status', 'supportsResume', 'taskId', 'worktreePath',
    ]);
  });

  it('dispatch 拒绝空 profile / 空 prompt', async () => {
    await expect(runExternalCliTool('external_cli_dispatch', { prompt: 'x' }, ports())).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
    await expect(runExternalCliTool('external_cli_dispatch', { profile: 'claude' }, ports())).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
  });

  it('control 支持 status / stop / follow_up / diff', async () => {
    const status = await runExternalCliTool('external_cli_control', { action: 'status', task_id: 'ext_1' }, ports());
    expect((status.task as Record<string, unknown>).taskId).toBe('ext_1');

    const stopped = await runExternalCliTool('external_cli_control', { action: 'stop', task_id: 'ext_1' }, ports());
    expect(stopped).toEqual({ taskId: 'ext_1', stopped: true });

    const followUp = await runExternalCliTool(
      'external_cli_control',
      { action: 'follow_up', task_id: 'ext_1', prompt: 'continue' },
      ports(),
    );
    expect(followUp.accepted).toBe(true);

    const snapshot = await runExternalCliTool('external_cli_control', { action: 'diff', task_id: 'ext_1' }, ports());
    expect(snapshot.files).toEqual(diff.files);
  });

  it('control 拒绝未知动作、缺任务 id、查不到的任务', async () => {
    await expect(runExternalCliTool('external_cli_control', { action: 'apply' }, ports())).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
    await expect(runExternalCliTool('external_cli_control', { action: 'status' }, ports())).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
    await expect(runExternalCliTool('external_cli_control', { action: 'status', task_id: 'nope' }, ports())).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
  });

  it('英文界面下工具描述不留中文', () => {
    setActiveLocale('en-US');
    try {
      for (const schema of buildExternalCliToolSchemas()) {
        expect(schema.description).not.toMatch(/[\u4e00-\u9fff]/);
      }
    } finally {
      setActiveLocale('zh-CN');
    }
  });
});