import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import {
  FakeBrowserEnv,
  activeUnmounts,
  browserFixture,
  extractNodeText,
  findElements,
  mountReactTree,
} from './plan18-stage2-ui-harness';
import {
  ExternalCliPane,
  type ExternalCliBridgeLike,
} from '../../src/renderer/src/components/workbench/ExternalCliPane';
import {
  applyMainShellExternalCliEvent,
  selectVisibleMainShellExternalCliTasks,
} from '../../src/renderer/src/components/workbench/external-cli-stream';
import { setActiveLocale } from '../../src/shared/i18n/index.js';
import type {
  ExternalCliDiffSnapshot,
  ExternalCliDispatchInput,
  ExternalCliScanItem,
  ExternalCliStreamEntry,
  ExternalCliTaskSummary,
} from '../../src/shared/desktop.js';

afterEach(() => {
  while (activeUnmounts.length > 0) {
    activeUnmounts.pop()?.();
  }
  browserFixture.activeEnv = null;
  setActiveLocale('zh-CN');
});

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
    durationMs: 12_000,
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

const entries: ExternalCliStreamEntry[] = [
  { id: 'e1', ts: '2026-01-01T00:00:01.000Z', stream: 'system', text: '外援 Claude Code 已启动。' },
  { id: 'e2', ts: '2026-01-01T00:00:02.000Z', stream: 'stdout', text: 'hello from claude' },
];

const profiles: ExternalCliScanItem[] = [
  { id: 'claude', name: 'Claude Code', executable: 'claude', resolvedPath: 'C:/bin/claude.exe', detected: true, official: true },
  { id: 'codex', name: 'Codex CLI', executable: 'codex', resolvedPath: null, detected: false, official: true },
];

const diff: ExternalCliDiffSnapshot = {
  taskId: 'ext_2',
  snapshotId: 'snap_ext2_1',
  worktreePath: 'C:/wt/ext_2',
  files: [{ path: 'src/a.ts', status: 'modified', additions: 3, deletions: 1 }],
  diffText: 'diff --git a/src/a.ts b/src/a.ts',
  truncated: false,
};

interface FakeBridge extends ExternalCliBridgeLike {
  emit(event: {
    type: 'task' | 'output' | 'completed';
    task: ExternalCliTaskSummary;
    entry?: ExternalCliStreamEntry;
    ptyData?: string;
    internalSummary?: string;
  }): void;
}

function makeBridge(overrides: Partial<ExternalCliBridgeLike> = {}): {
  bridge: FakeBridge;
  mocks: Record<string, ReturnType<typeof vi.fn>>;
} {
  let listener: ((event: {
    type: 'task' | 'output' | 'completed';
    task: ExternalCliTaskSummary;
    entry?: ExternalCliStreamEntry;
    ptyData?: string;
    internalSummary?: string;
  }) => void) | null = null;
  const mocks = {
    externalCliListTasks: vi.fn(async () => [task(), task({ taskId: 'ext_2', name: 'Codex CLI', status: 'completed', mode: 'worktree', worktreePath: 'C:/wt/ext_2' })]),
    externalCliGetTaskOutput: vi.fn(async () => entries),
    externalCliScanInstalled: vi.fn(async () => profiles),
    externalCliDispatch: vi.fn(async (input: ExternalCliDispatchInput) => task({
      taskId: 'ext_new',
      name: 'Claude Code',
      mode: input.mode ?? 'read_only',
      delivery: input.delivery ?? 'worker',
      status: 'queued',
    })),
    externalCliStop: vi.fn(async () => ({ stopped: true })),
    externalCliFollowUp: vi.fn(async () => ({ accepted: true, task: task({ taskId: 'ext_resume' }) })),
    externalCliGetDiff: vi.fn(async () => diff),
    externalCliApplyDiff: vi.fn(async () => ({ applied: true, message: '已应用 1 个文件。', appliedFiles: ['src/a.ts'] })),
    externalCliTogglePty: vi.fn(async () => ({ ptyId: 'extpty_ext_1' })),
    externalCliWritePty: vi.fn(async () => ({ written: true })),
    externalCliResizePty: vi.fn(async () => ({ resized: true })),
  };
  const bridge: FakeBridge = {
    ...mocks,
    ...overrides,
    onExternalCliEvent: (next) => {
      listener = next;
      return () => {
        listener = null;
      };
    },
    emit: (event) => listener?.(event),
  };
  return { bridge, mocks };
}

function clickByText(tree: React.ReactNode, label: string): void {
  const button = findElements(
    tree,
    (element) => element.type === 'button' && extractNodeText(element).trim() === label,
  )[0];
  expect(button, `button ${label}`).toBeTruthy();
  (button!.props.onClick as () => void)();
}

describe('外援侧边对话面板', () => {
  beforeEach(() => {
    setActiveLocale('zh-CN');
  });

  it('渲染多任务页签、聚合条、外援徽标与结构化实时流', async () => {
    const env = new FakeBrowserEnv({});
    browserFixture.activeEnv = env;
    const { bridge, mocks } = makeBridge();
    const mounted = mountReactTree(<ExternalCliPane sessionId="s" workspaceRoot="C:/ws" bridge={bridge} />);
    activeUnmounts.push(mounted.unmount);
    await mounted.settle(env);

    const text = extractNodeText(mounted.tree);
    expect(text).toContain('外援进程');
    expect(text).toContain('Claude Code');
    expect(text).toContain('1/2 个在跑');
    expect(text).toContain('hello from claude');
    expect(mocks.externalCliListTasks).toHaveBeenCalledTimes(1);
    expect(mocks.externalCliGetTaskOutput).toHaveBeenCalledWith('ext_1');
  });

  it('顶部双层信息条不截断，底部使用一体化输入台与共享分段器', async () => {
    const env = new FakeBrowserEnv({});
    browserFixture.activeEnv = env;
    const { bridge } = makeBridge();
    const mounted = mountReactTree(<ExternalCliPane bridge={bridge} />);
    activeUnmounts.push(mounted.unmount);
    await mounted.settle(env);

    const header = findElements(mounted.tree, (element) => element.type === 'header')[0];
    expect(header).toBeTruthy();
    const hint = findElements(header!, (element) => element.type === 'p')[0];
    expect(hint?.props.className).not.toContain('truncate');
    const stats = findElements(header!, (element) => element.type === 'span'
      && String(element.props.className ?? '').includes('tabular-nums'));
    expect(stats).toHaveLength(3);

    const composer = findElements(
      mounted.tree,
      (element) => element.props['data-external-cli-composer'] === '',
    )[0];
    expect(composer?.props.className).toContain('composer-surface');
    const profileTrigger = findElements(
      mounted.tree,
      (element) => element.type === 'button' && element.props['aria-label'] === '外援 CLI',
    );
    expect(profileTrigger).toHaveLength(1);
    const modeGroup = findElements(
      mounted.tree,
      (element) => element.props.role === 'radiogroup' && element.props['aria-label'] === '运行方式',
    );
    expect(modeGroup).toHaveLength(1);
    expect(modeGroup[0]?.props.className).toContain('w-fit');
    expect(findElements(composer, (element) => String(element.props.className ?? '')
      .includes('@min-[32rem]/external-cli:grid-cols-'))).toHaveLength(1);
    const textarea = findElements(mounted.tree, (element) => element.type === 'textarea')[0];
    expect(textarea?.props.className).toContain('bg-transparent');

    clickByText(mounted.tree, '隔离工作树');
    await mounted.settle(env);
    expect(extractNodeText(mounted.tree)).toContain('隔离工作树：每个外援各占一棵 git worktree');
  });

  it('空态只展示已检测官方 CLI 卡片，点击后选中该 CLI', async () => {
    const env = new FakeBrowserEnv({});
    browserFixture.activeEnv = env;
    const { bridge } = makeBridge({
      externalCliListTasks: vi.fn(async () => []),
      externalCliScanInstalled: vi.fn(async () => [
        profiles[0]!,
        { ...profiles[1]!, detected: true, resolvedPath: 'C:/bin/codex.exe' },
      ]),
    });
    const mounted = mountReactTree(<ExternalCliPane bridge={bridge} />);
    activeUnmounts.push(mounted.unmount);
    await mounted.settle(env);

    const cards = findElements(
      mounted.tree,
      (element) => element.type === 'button' && element.props['data-external-cli-profile'] !== undefined,
    );
    expect(cards.map((card) => card.props['data-external-cli-profile'])).toEqual(['claude', 'codex']);
    expect(cards[0]?.props.className).toContain('border-b');
    expect(cards[0]?.props.className).not.toContain('rounded-[var(--radius-control)]');
    expect(findElements(mounted.tree, (el) => String(el.props.className ?? '').includes('overflow-y-auto')
      && findElements(el, (child) => child.props['data-external-cli-profile'] === 'codex').length === 1)).toHaveLength(1);
    expect(cards[0]?.props['aria-pressed']).toBe(true);
    expect(cards[1]?.props['aria-pressed']).toBe(false);
    (cards[1]!.props.onClick as () => void)();
    await mounted.settle(env);

    const selected = findElements(
      mounted.tree,
      (element) => element.type === 'button' && element.props['data-external-cli-profile'] === 'codex',
    )[0];
    const previous = findElements(
      mounted.tree,
      (element) => element.type === 'button' && element.props['data-external-cli-profile'] === 'claude',
    )[0];
    expect(selected?.props['aria-pressed']).toBe(true);
    expect(previous?.props['aria-pressed']).toBe(false);
  });

  it('推送输出事件只进当前任务流；停用按钮调用停止', async () => {
    const env = new FakeBrowserEnv({});
    browserFixture.activeEnv = env;
    const { bridge, mocks } = makeBridge();
    const mounted = mountReactTree(<ExternalCliPane bridge={bridge} />);
    activeUnmounts.push(mounted.unmount);
    await mounted.settle(env);

    bridge.emit({
      type: 'output',
      task: task(),
      entry: { id: 'e9', ts: '', stream: 'stdout', text: 'streaming now' },
    });
    await mounted.settle(env);
    expect(extractNodeText(mounted.tree)).toContain('streaming now');

    // 别的任务的事件不能串进当前流。
    bridge.emit({
      type: 'output',
      task: task({ taskId: 'ext_2', name: 'Codex CLI' }),
      entry: { id: 'e10', ts: '', stream: 'stdout', text: 'wrong task output' },
    });
    await mounted.settle(env);
    expect(extractNodeText(mounted.tree)).not.toContain('wrong task output');

    clickByText(mounted.tree, '停');
    await mounted.settle(env);
    expect(mocks.externalCliStop).toHaveBeenCalledWith('ext_1');
  });

  it('追问走官方 resume 接口，不改当前任务', async () => {
    const env = new FakeBrowserEnv({});
    browserFixture.activeEnv = env;
    const { bridge, mocks } = makeBridge();
    mocks.externalCliListTasks.mockResolvedValue([
      task({ status: 'completed', externalSessionId: 'sess_9' }),
    ]);
    const mounted = mountReactTree(<ExternalCliPane bridge={bridge} />);
    activeUnmounts.push(mounted.unmount);
    await mounted.settle(env);

    const input = findElements(
      mounted.tree,
      (element) => element.type === 'input'
        && typeof element.props.placeholder === 'string'
        && String(element.props.placeholder).includes('追问'),
    )[0];
    expect(input, 'follow-up input').toBeTruthy();
    (input!.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: '继续' } });
    await mounted.settle(env);
    const updated = findElements(
      mounted.tree,
      (element) => element.type === 'input'
        && typeof element.props.placeholder === 'string'
        && String(element.props.placeholder).includes('追问'),
    )[0];
    (updated!.props.onKeyDown as (event: { key: string }) => void)({ key: 'Enter' });
    await mounted.settle(env);
    expect(mocks.externalCliFollowUp).toHaveBeenCalledWith({ taskId: 'ext_1', prompt: '继续' });
  });

  it('Worktree Diff 查看与手动应用（二次确认后才写回）', async () => {
    const env = new FakeBrowserEnv({});
    browserFixture.activeEnv = env;
    const { bridge, mocks } = makeBridge();
    mocks.externalCliListTasks.mockResolvedValue([
      task({ taskId: 'ext_2', name: 'Codex CLI', status: 'completed', mode: 'worktree', worktreePath: 'C:/wt/ext_2' }),
    ]);
    const mounted = mountReactTree(<ExternalCliPane bridge={bridge} />);
    activeUnmounts.push(mounted.unmount);
    await mounted.settle(env);

    clickByText(mounted.tree, 'Worktree Diff');
    await mounted.settle(env);
    expect(mocks.externalCliGetDiff).toHaveBeenCalledWith('ext_2');
    expect(extractNodeText(mounted.tree)).toContain('src/a.ts');
    expect(extractNodeText(mounted.tree)).toContain('变更文件（1）');

    clickByText(mounted.tree, '应用变更');
    await mounted.settle(env);
    expect(extractNodeText(mounted.tree)).toContain('把变更应用回工作区？');

    clickByText(mounted.tree, '确认应用');
    await mounted.settle(env);
    expect(mocks.externalCliApplyDiff).toHaveBeenCalledWith({ taskId: 'ext_2', snapshotId: 'snap_ext2_1' });
    expect(extractNodeText(mounted.tree)).toContain('已应用 1 个文件。');
  });

  it('底部派发：提交提示词与默认只读方式，新任务成为当前页签', async () => {
    const env = new FakeBrowserEnv({});
    browserFixture.activeEnv = env;
    const { bridge, mocks } = makeBridge();
    const mounted = mountReactTree(<ExternalCliPane bridge={bridge} workspaceRoot="C:/ws" />);
    activeUnmounts.push(mounted.unmount);
    await mounted.settle(env);

    const textarea = findElements(mounted.tree, (element) => element.type === 'textarea')[0];
    expect(textarea, 'composer textarea').toBeTruthy();
    (textarea!.props.onChange as (event: { target: { value: string } }) => void)({
      target: { value: '审一下鉴权边界' },
    });
    await mounted.settle(env);

    clickByText(mounted.tree, '派发');
    await mounted.settle(env);
    expect(mocks.externalCliDispatch).toHaveBeenCalledWith(expect.objectContaining({
      profileId: 'claude',
      prompt: '审一下鉴权边界',
      mode: 'read_only',
      workspaceRoot: 'C:/ws',
    }));
  });

  it('宿主没提供桥时如实说明不可用，而不是假装能派发', async () => {
    const env = new FakeBrowserEnv({});
    browserFixture.activeEnv = env;
    const mounted = mountReactTree(<ExternalCliPane bridge={null} />);
    activeUnmounts.push(mounted.unmount);
    await mounted.settle(env);
    expect(extractNodeText(mounted.tree)).toContain('当前宿主没有提供外援桥');
  });

  it('同目录换会话后按当前会话派发，并保留等待回执期间新写的草稿', async () => {
    const env = new FakeBrowserEnv({});
    browserFixture.activeEnv = env;
    let accept!: (task: ExternalCliTaskSummary) => void;
    const dispatch = vi.fn(() => new Promise<ExternalCliTaskSummary>((resolve) => { accept = resolve; }));
    const { bridge } = makeBridge({ externalCliDispatch: dispatch });
    const pane = (sessionId: string) => <ExternalCliPane bridge={bridge} sessionId={sessionId} workspaceRoot="C:/ws" />;
    const mounted = mountReactTree(pane('old'));
    activeUnmounts.push(mounted.unmount);
    await mounted.settle(env);
    mounted.update(pane('current'));
    await mounted.settle(env);

    const textarea = () => findElements(mounted.tree, (el) => el.type === 'textarea')[0]!;
    const enter = (value: string) => (textarea().props.onChange as (event: { target: { value: string } }) => void)({ target: { value } });
    enter('  本轮任务  ');
    await mounted.settle(env);
    clickByText(mounted.tree, '派发');
    await mounted.settle(env);
    expect.soft(dispatch).toHaveBeenCalledExactlyOnceWith({ sessionId: 'current', workspaceRoot: 'C:/ws', profileId: 'claude', mode: 'read_only', prompt: '本轮任务' });
    enter('下一轮草稿');
    await mounted.settle(env);
    accept(task({ taskId: 'new-task' }));
    await mounted.settle(env);
    expect(textarea().props.value).toBe('下一轮草稿');
  });

  it('F13: 结构化流默认折叠思考与工具调用，点击查看原文切换回原始 JSON 日志', async () => {
    const env = new FakeBrowserEnv({});
    browserFixture.activeEnv = env;
    const jsonEntries: ExternalCliStreamEntry[] = [
      { id: 'j1', ts: '', stream: 'stdout', text: '{"type":"thinking","thinking":"inspecting auth boundary"}' },
      { id: 'j2', ts: '', stream: 'stdout', text: '{"type":"tool_use","name":"Read","input":{"path":"src/auth.ts"}}' },
      { id: 'j3', ts: '', stream: 'stdout', text: '{"type":"result","result":"LGTM cleanly separated"}' },
    ];
    const { bridge } = makeBridge({
      externalCliGetTaskOutput: vi.fn(async () => jsonEntries),
    });
    const mounted = mountReactTree(<ExternalCliPane bridge={bridge} />);
    activeUnmounts.push(mounted.unmount);
    await mounted.settle(env);

    const details = findElements(mounted.tree, (el) => el.type === 'details');
    expect(details).toHaveLength(2);
    expect(details.map((el) => el.props['data-stream-kind'])).toEqual(['thinking', 'tool']);
    const structuredText = extractNodeText(mounted.tree);
    expect(structuredText).toContain('思考过程');
    expect(structuredText).toContain('工具调用 · Read');
    expect(structuredText).toContain('LGTM cleanly separated');
    expect(structuredText).not.toContain('"type":"tool_use"');

    const rawToggle = findElements(
      mounted.tree,
      (el) => el.type === 'button' && el.props['data-testid'] === 'external-cli-raw-toggle',
    )[0]!;
    (rawToggle.props.onClick as () => void)();
    await mounted.settle(env);

    const rawText = extractNodeText(mounted.tree);
    expect(rawText).toContain('"type":"tool_use"');
    expect(rawText).toContain('"type":"thinking"');
  });

  it('F02 + F08: 排队或无 worktree 时禁用切到真实终端；PTY 下透传方向键与 Ctrl+C', async () => {
    const env = new FakeBrowserEnv({});
    browserFixture.activeEnv = env;
    const { bridge, mocks } = makeBridge({
      externalCliListTasks: vi.fn(async () => [
        task({ taskId: 'ext_q', name: 'Queued Worktree', mode: 'worktree', status: 'queued', worktreePath: null }),
        task({ taskId: 'ext_run', name: 'Active PTY Run', mode: 'read_only', status: 'running', ptyId: 'extpty_ext_run' }),
      ]),
    });
    const mounted = mountReactTree(<ExternalCliPane bridge={bridge} />);
    activeUnmounts.push(mounted.unmount);
    await mounted.settle(env);

    const ptyBtnQueued = findElements(
      mounted.tree,
      (el) => el.type === 'button' && extractNodeText(el).includes('切到真实终端'),
    )[0]!;
    expect(ptyBtnQueued.props.disabled).toBe(true);

    // 切到运行中并已开启 PTY 的任务，触发方向上键与 Ctrl+C
    const runTab = findElements(
      mounted.tree,
      (el) => el.type === 'button' && extractNodeText(el).includes('Active PTY Run'),
    )[0]!;
    (runTab.props.onClick as () => void)();
    await mounted.settle(env);

    const terminal = findElements(
      mounted.tree,
      (el) => el.type === 'div' && el.props['data-testid'] === 'external-cli-pty-terminal',
    )[0]!;
    const preventDefault = vi.fn();
    (terminal.props.onKeyDown as (e: { key: string; ctrlKey?: boolean; preventDefault: () => void }) => void)({
      key: 'ArrowUp',
      preventDefault,
    });
    (terminal.props.onKeyDown as (e: { key: string; ctrlKey?: boolean; preventDefault: () => void }) => void)({
      key: 'c',
      ctrlKey: true,
      preventDefault,
    });
    await mounted.settle(env);

    expect(mocks.externalCliWritePty).toHaveBeenNthCalledWith(1, { taskId: 'ext_run', data: '\x1b[A' });
    expect(mocks.externalCliWritePty).toHaveBeenNthCalledWith(2, { taskId: 'ext_run', data: '\x03' });
  });

  it('真实终端开启后，结构化流和终端分段各自显示对应内容，浏览不关闭终端', async () => {
    const env = new FakeBrowserEnv({});
    browserFixture.activeEnv = env;
    const { bridge, mocks } = makeBridge();
    const mounted = mountReactTree(<ExternalCliPane bridge={bridge} />);
    activeUnmounts.push(mounted.unmount);
    await mounted.settle(env);

    clickByText(mounted.tree, '切到真实终端');
    await mounted.settle(env);
    const terminalHost = () => findElements(mounted.tree, (el) => typeof el.props.hidden === 'boolean'
      && findElements(el, (child) => child.props['data-testid'] === 'external-cli-pty-terminal').length === 1)[0];
    expect(terminalHost()?.props.hidden).toBe(false);
    expect(mocks.externalCliTogglePty).toHaveBeenCalledExactlyOnceWith({ taskId: 'ext_1', enablePty: true });

    clickByText(mounted.tree, '结构化流');
    await mounted.settle(env);
    expect(terminalHost()?.props.hidden).toBe(true);
    expect(extractNodeText(mounted.tree)).toContain('hello from claude');

    clickByText(mounted.tree, '真实终端');
    await mounted.settle(env);
    expect(terminalHost()?.props.hidden).toBe(false);
    expect(mocks.externalCliTogglePty).toHaveBeenCalledTimes(1);
  });

  it('F09 + F14: 主窗口忽略逐行 output 事件零重渲染，handoff 完成态保留可见直到关闭', () => {
    const prev = [task({ taskId: 'ext_h', sessionId: 's1', delivery: 'handoff', status: 'running' })];
    const afterOutput = applyMainShellExternalCliEvent(prev, {
      type: 'output',
      task: { ...prev[0]!, lastLine: 'noisy line' },
    });
    expect(afterOutput).toBe(prev);

    const afterCompleted = applyMainShellExternalCliEvent(prev, {
      type: 'completed',
      task: { ...prev[0]!, status: 'completed', changedFilesCount: 2 },
    });
    expect(afterCompleted).not.toBe(prev);
    expect(afterCompleted[0]!.status).toBe('completed');

    const visibleBeforeDismiss = selectVisibleMainShellExternalCliTasks(afterCompleted, 's1', new Set());
    expect(visibleBeforeDismiss).toHaveLength(1);
    const visibleAfterDismiss = selectVisibleMainShellExternalCliTasks(afterCompleted, 's1', new Set(['ext_h']));
    expect(visibleAfterDismiss).toHaveLength(0);
  });

  it('F03 + F04 + F08 (R3 闭环): 非约束只读 PTY 警告、刷新清理旧确认绑定、超过 401 块仍持续写入新 PTY 块', async () => {
    const env = new FakeBrowserEnv({});
    browserFixture.activeEnv = env;
    let callIdx = 0;
    const { bridge, mocks } = makeBridge({
      externalCliListTasks: vi.fn(async () => [
        task({
          taskId: 'ext_pty',
          name: 'Gemini Unconstrained',
          mode: 'read_only',
          readOnlyEnforcement: 'unconstrained_pty',
          status: 'running',
          ptyId: 'extpty_ext_pty',
        }),
        task({
          taskId: 'ext_wt',
          name: 'Codex WT',
          mode: 'worktree',
          status: 'completed',
          worktreePath: 'C:/wt/ext_wt',
        }),
      ]),
      externalCliGetDiff: vi.fn(async () => {
        callIdx += 1;
        return {
          taskId: 'ext_wt',
          snapshotId: `snap_round_${callIdx}`,
          worktreePath: 'C:/wt/ext_wt',
          files: [{ path: 'renamed.ts', oldPath: 'old.ts', status: 'renamed', additions: 1, deletions: 1 }],
          diffText: 'diff',
          truncated: false,
        };
      }),
    });
    const mounted = mountReactTree(<ExternalCliPane bridge={bridge} />);
    activeUnmounts.push(mounted.unmount);
    await mounted.settle(env);

    // F03: unconstrained_pty 显示真实风险警告条
    const warn = findElements(
      mounted.tree,
      (el) => el.props['data-testid'] === 'external-cli-unconstrained-pty-warning',
    );
    expect(warn).toHaveLength(1);

    // F08: 超过 401 块上限后继续发出第 405..419 块，fallbackText 仍持续包含最新块
    for (let i = 0; i < 420; i += 1) {
      bridge.emit({
        type: 'output',
        task: task({ taskId: 'ext_pty', ptyId: 'extpty_ext_pty' }),
        ptyData: `chunk_${i};`,
      });
    }
    await mounted.settle(env);
    const termText = extractNodeText(
      findElements(mounted.tree, (el) => el.props['data-testid'] === 'external-cli-pty-terminal')[0]!,
    );
    expect(termText).toContain('chunk_419;');
    expect(termText).not.toContain('chunk_0;');

    // F04: 切换任务至 Worktree，打开 Diff -> 点应用变更 -> 点刷新 -> 旧确认弹窗自动关闭，再次确认带新 snapshotId
    const wtTab = findElements(
      mounted.tree,
      (el) => el.type === 'button' && extractNodeText(el).includes('Codex WT'),
    )[0]!;
    (wtTab.props.onClick as () => void)();
    await mounted.settle(env);

    clickByText(mounted.tree, 'Worktree Diff');
    await mounted.settle(env);
    expect(extractNodeText(mounted.tree)).toContain('old.ts -> renamed.ts');

    clickByText(mounted.tree, '应用变更');
    await mounted.settle(env);
    expect(extractNodeText(mounted.tree)).toContain('把变更应用回工作区？');

    clickByText(mounted.tree, '刷新');
    await mounted.settle(env);
    expect(extractNodeText(mounted.tree)).not.toContain('把变更应用回工作区？');

    clickByText(mounted.tree, '应用变更');
    await mounted.settle(env);
    clickByText(mounted.tree, '确认应用');
    await mounted.settle(env);
    expect(mocks.externalCliApplyDiff).toHaveBeenCalledWith({
      taskId: 'ext_wt',
      snapshotId: 'snap_round_2',
    });
  });
});
