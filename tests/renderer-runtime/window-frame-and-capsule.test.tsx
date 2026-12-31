import React from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { Session, SubagentPendingApproval, SubagentRunRecord, Turn } from '@shared/contracts';
import { readPendingDraftFromStorage } from '../../src/renderer/src/components/common/ErrorBoundary';
import { NEW_SESSION_DRAFT_STORAGE_KEY } from '../../src/renderer/src/types/bridge';

async function loadFreshDraftModules() {
  vi.resetModules();
  const [appMod, bridgeMod] = await Promise.all([
    import('../../src/renderer/src/App'),
    import('../../src/renderer/src/services/host-bridge'),
  ]);
  return { appMod, bridgeMod };
}
import { computeSelectionPopoverPosition } from '../../src/renderer/src/components/chat/MessageSelectionPopover';
import {
  getComposerSendErrorAcceptance,
  markComposerSendErrorAcceptance,
} from '../../src/renderer/src/components/chat/Composer';
import { WindowFrame } from '../../src/renderer/src/components/common/WindowFrame';
import {
  computeExplorerContextMenuPosition,
  isEventInsideContextMenu,
} from '../../src/renderer/src/components/workbench/ExplorerPane';
import {
  resolveCapsuleVisualState,
  resolveTeamCapsuleDotClass,
  summarizeLiveSubagentRuns,
} from '../../src/renderer/src/components/chat/WorkspacePanel';
import { ComposerTwinRail } from '../../src/renderer/src/components/chat/ComposerTwinRail';
import { resolveTitleBarOverlayColors } from '../../src/renderer/src/utils/titlebar-color';

function makeSession(status: Session['status']): Session {
  return {
    id: 'sess-frame-capsule',
    projectId: null,
    title: '顶框与状态胶囊回归样本',
    workspaceRoot: 'C:\\workspace\\mile90',
    status,
    permissionMode: 'full',
    activeTurnId: null,
    draftText: '',
    draftUpdatedAt: null,
    kind: 'main',
    parentSessionId: null,
    providerId: null,
    modelId: null,
    workMode: 'chat',
    archivedAt: null,
    pinnedAt: null,
    starredAt: null,
    sectionId: null,
    deletedAt: null,
    createdAt: '2026-11-28T00:00:00.000Z',
    updatedAt: '2026-11-28T00:00:00.000Z',
  };
}

function makeTurn(overrides: Partial<Turn> = {}): Turn {
  return {
    id: 'turn-1',
    sessionId: 'sess-frame-capsule',
    seq: 1,
    status: 'completed',
    providerId: null,
    modelId: null,
    startedAt: '2026-11-28T00:00:00.000Z',
    endedAt: '2026-11-28T00:01:00.000Z',
    error: null,
    ...overrides,
  };
}

function makeSubagentRun(overrides: Partial<SubagentRunRecord> = {}): SubagentRunRecord {
  return {
    id: 'run-sub-1',
    parentSessionId: 'sess-frame-capsule',
    childSessionId: 'sess-child-1',
    tier: 'ephemeral',
    agentSlug: null,
    agentName: '只读核验员',
    taskSummary: '核查窗口状态',
    status: 'done',
    suggestPromote: false,
    promotedSlug: null,
    errorMessage: null,
    createdAt: '2026-11-28T00:00:00.000Z',
    updatedAt: '2026-11-28T00:01:00.000Z',
    ...overrides,
  };
}

function makeSubagentApproval(
  overrides: Partial<SubagentPendingApproval> = {},
): SubagentPendingApproval {
  return {
    runId: 'run-sub-1',
    parentSessionId: 'sess-frame-capsule',
    agentName: '只读核验员',
    sessionId: 'sess-child-1',
    approvalId: 'appr-sub-1',
    toolName: 'run_command',
    actionType: 'exec',
    summary: '执行检查命令',
    consequence: '会在工作区运行只读检查脚本',
    isProtectedPath: false,
    isCrossWorkspace: false,
    sendsToModel: false,
    requestedAt: '2026-11-28T00:00:30.000Z',
    expiresAt: '2099-01-01T00:00:00.000Z',
    state: 'pending',
    decision: null,
    ...overrides,
  };
}

describe('单层顶栏、原生三键取色与顶栏状态胶囊分态呼吸灯回归', () => {
  it('待办不再进顶栏摘要，且输入台上栏在三种模式下都把它固定在右轨首位', () => {
    const session = makeSession('idle');
    const objective = {
      objective: '便签转入的目标', status: 'active' as const, continuation: false,
      createdAt: session.createdAt, updatedAt: session.updatedAt,
    };
    const todos = [{ id: 'todo-1', content: '核对材料', status: 'in_progress' as const }];
    /**
     * 语义断言（不削弱守护）：三模式待办一律固定上栏右轨首位。
     * 旧门禁只验证「计划/目标态把待办移走」，那正是双分数与待办消失的根因。
     */
    const railTodos = (workMode: Session['workMode'], continuation: boolean) => renderToString(
      React.createElement(ComposerTwinRail, {
        workMode,
        goal: { ...objective, continuation, maxRounds: 20 },
        goalContinuationEnabled: continuation,
        todos,
        controller: { isOpen: () => false, onOpenChange: () => () => undefined },
      }),
    ).replace(/<!-- -->/g, '');
    for (const [mode, continuation] of [
      ['chat', false], ['plan', false], ['goal', true],
    ] as const) {
      const html = railTodos(mode, continuation);
      expect(html, `${mode} 模式待办必须永固上栏`).toContain('data-twin-rail-item="todos"');
      expect(html, `${mode} 模式待办必须带明确中文标签与分数`).toContain('待办 0/1');
    }
    // 纯轻聊全空严格 0px：没有目标/待办/变更/团队时不渲染任何轨道内容。
    const emptyRail = renderToString(
      React.createElement(ComposerTwinRail, {
        controller: { isOpen: () => false, onOpenChange: () => () => undefined },
      }),
    );
    expect(emptyRail).toContain('data-empty="1"');
    expect(emptyRail).not.toContain('data-twin-rail-item');
  });
  it('WindowFrame 以单层标题栏容纳工作区操作并给三键留位', () => {
    const html = renderToString(React.createElement(WindowFrame, { label: '九十里路', reserveControls: true }, React.createElement('button', { type: 'button' }, '展开左侧栏'))).replace(
      /<!-- -->/g,
      '',
    );
    expect(html).toContain('data-window-controls=""');
    expect(html).toContain('window-topbar');
    expect(html).toContain('<button type="button">展开左侧栏</button>');
    expect(html).not.toContain('<a ');
    expect(html).not.toContain('role="tab"');
  });

  it('自定义黑色承载面透到主窗三键，按钮采用浅色符号', () => {
    const canvas = {};
    const surface = {};
    const frame = { closest: (selector: string) => selector === '.workspace-canvas' ? canvas : surface };
    vi.stubGlobal('document', {
      documentElement: canvas,
      querySelector: (selector: string) => selector.startsWith('.settings-enter') ? null :
        selector.startsWith('.window-topbar') ? frame : canvas,
    });
    vi.stubGlobal('window', {
      getComputedStyle: (node: object) => ({
        backgroundColor: node === surface ? 'rgb(0, 0, 0)' : 'transparent',
        getPropertyValue: () => '#f3efed',
      }),
    });
    try {
      expect(resolveTitleBarOverlayColors({ resolvedBaseTheme: 'light' })).toEqual({ color: '#00000000', symbolColor: '#f2eeee' });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('resolveTitleBarOverlayColors 优先采样设置页或右边缘顶栏的底色', () => {
    const prevDocument = (globalThis as { document?: unknown }).document;
    const prevWindow = (globalThis as { window?: unknown }).window;
    try {
      const fakeCanvas = { kind: 'canvas' };
      const fakeFrame = { kind: 'frame' };
      const fakeTopbar = { kind: 'topbar' };

      const mountFakeDom = (hasFrame: boolean, dark: boolean) => {
        (globalThis as { document?: unknown }).document = {
          documentElement: fakeCanvas,
          querySelector: (selector: string) => {
            if (selector === '.workspace-canvas') return fakeCanvas;
            if (selector === '.settings-enter[aria-modal="true"] .window-topbar[data-window-controls]') return hasFrame ? fakeFrame : null;
            if (selector === '.window-topbar[data-window-controls]') return fakeTopbar;
            return null;
          },
        };
        (globalThis as { window?: unknown }).window = {
          getComputedStyle: (el: unknown) => ({
            backgroundColor:
              el === fakeFrame
                ? dark
                  ? 'rgb(20, 19, 23)'
                  : 'rgb(244, 240, 238)'
                : el === fakeTopbar
                  ? 'rgb(252, 251, 250)'
                  : 'rgb(243, 239, 237)',
            getPropertyValue: (prop: string) => {
              if (prop === '--bg-canvas') return dark ? '#111013' : '#f3efed';
              return '';
            },
          }),
        };
      };

      mountFakeDom(true, false);
      expect(resolveTitleBarOverlayColors({ resolvedBaseTheme: 'light' })).toEqual({
        color: '#f4f0ee',
        symbolColor: '#1f1c1e',
      });

      mountFakeDom(true, true);
      expect(resolveTitleBarOverlayColors({ resolvedBaseTheme: 'dark' })).toEqual({
        color: '#141317',
        symbolColor: '#f2eeee',
      });

      mountFakeDom(false, false);
      expect(resolveTitleBarOverlayColors({ resolvedBaseTheme: 'light' })).toEqual({
        color: '#fcfbfa',
        symbolColor: '#1f1c1e',
      });
    } finally {
      (globalThis as { document?: unknown }).document = prevDocument;
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  });

  it('resolveCapsuleVisualState 逐条独立命中各条件分支且无互相遮蔽', () => {
    expect(resolveCapsuleVisualState({ sessionStatus: 'idle' })).toBe('idle');
    expect(resolveCapsuleVisualState({ sessionStatus: 'completed' })).toBe('idle');

    // attention 四条条件各自独立触发
    expect(
      resolveCapsuleVisualState({ sessionStatus: 'completed', teamUrgent: 'needs-you' }),
    ).toBe('attention');
    expect(resolveCapsuleVisualState({ sessionStatus: 'completed', pendingCount: 1 })).toBe(
      'attention',
    );
    expect(
      resolveCapsuleVisualState({ sessionStatus: 'completed', subagentNeedsYou: true }),
    ).toBe('attention');
    expect(resolveCapsuleVisualState({ sessionStatus: 'waitingApproval' })).toBe('attention');

    // danger 三条条件各自独立触发，用户拒绝独立降级为 idle
    expect(resolveCapsuleVisualState({ sessionStatus: 'completed', teamUrgent: 'failed' })).toBe(
      'danger',
    );
    expect(
      resolveCapsuleVisualState({ sessionStatus: 'completed', failedSubagentCount: 1 }),
    ).toBe('danger');
    expect(resolveCapsuleVisualState({ sessionStatus: 'failed', isDeniedStatus: false })).toBe(
      'danger',
    );
    expect(resolveCapsuleVisualState({ sessionStatus: 'failed', isDeniedStatus: true })).toBe(
      'idle',
    );

    // running 三条条件各自独立触发，且优先于历史/并发失败的告警态避免红环配绿运行文案矛盾
    expect(resolveCapsuleVisualState({ sessionStatus: 'completed', teamUrgent: 'working' })).toBe(
      'running',
    );
    expect(resolveCapsuleVisualState({ sessionStatus: 'running' })).toBe('running');
    expect(
      resolveCapsuleVisualState({ sessionStatus: 'completed', runningSubagentCount: 1 }),
    ).toBe('running');
    expect(
      resolveCapsuleVisualState({
        sessionStatus: 'completed',
        runningSubagentCount: 1,
        failedSubagentCount: 1,
      }),
    ).toBe('running');
    expect(
      resolveCapsuleVisualState({
        sessionStatus: 'running',
        failedSubagentCount: 1,
      }),
    ).toBe('running');
  });

  it('computeExplorerContextMenuPosition 在 320px 最小副窗内将右键菜单限位在 34px 顶框之下并给出滚动上限', () => {
    const narrowFile = computeExplorerContextMenuPosition({
      clientX: 120,
      clientY: 100,
      viewportWidth: 420,
      viewportHeight: 320,
      frameHeight: 34,
      nodeKind: 'file',
    });
    expect(narrowFile.y).toBe(42);
    expect(narrowFile.maxHeight).toBe(270);
    expect(narrowFile.x).toBe(120);

    const narrowDir = computeExplorerContextMenuPosition({
      clientX: 120,
      clientY: 20,
      viewportWidth: 420,
      viewportHeight: 320,
      frameHeight: 34,
      nodeKind: 'directory',
    });
    expect(narrowDir.y).toBe(42);
    expect(narrowDir.maxHeight).toBe(270);

    const wideFile = computeExplorerContextMenuPosition({
      clientX: 120,
      clientY: 160,
      viewportWidth: 800,
      viewportHeight: 600,
      frameHeight: 34,
      nodeKind: 'file',
    });
    expect(wideFile.y).toBe(160);
    expect(wideFile.maxHeight).toBe(432);

    const largeFontZip = computeExplorerContextMenuPosition({
      clientX: 40,
      clientY: 500,
      viewportWidth: 480,
      viewportHeight: 600,
      frameHeight: 34,
      nodeKind: 'file',
      menuWidth: 260,
      menuHeight: 443,
    });
    expect(largeFontZip.y).toBe(149);
    expect(largeFontZip.maxHeight).toBe(443);
    expect(largeFontZip.y + largeFontZip.maxHeight).toBe(592);

    const hugeMenu = computeExplorerContextMenuPosition({
      clientX: 40,
      clientY: 500,
      viewportWidth: 480,
      viewportHeight: 600,
      frameHeight: 34,
      nodeKind: 'file',
      menuWidth: 260,
      menuHeight: 620,
    });
    expect(hugeMenu.y).toBe(42);
    expect(hugeMenu.maxHeight).toBe(550);
    expect(hugeMenu.y + hugeMenu.maxHeight).toBe(592);

    const rightEdge = computeExplorerContextMenuPosition({
      clientX: 380,
      clientY: 120,
      viewportWidth: 420,
      viewportHeight: 320,
      frameHeight: 34,
      nodeKind: 'file',
    });
    expect(rightEdge.x).toBe(196);
  });

  it('summarizeLiveSubagentRuns 与胶囊优先级消除历史失败滞留、运行/失败配色冲突与 aria-label 脱节', () => {
    const latestTurn = makeTurn({
      id: 'turn-2',
      seq: 2,
      status: 'completed',
      startedAt: '2026-11-28T00:02:00.000Z',
      endedAt: '2026-11-28T00:03:00.000Z',
    });

    // 同子智能体旧失败 + 重试进行中：只按同一身份最新运行计 1 个 running
    const retryRunningRuns = [
      makeSubagentRun({
        id: 'run-p-old-fail',
        childSessionId: 'sess-p',
        tier: 'persistent',
        agentSlug: 'inspector',
        status: 'failed',
        errorMessage: '同轮首次调用超时',
        createdAt: '2026-11-28T00:02:02.000Z',
        updatedAt: '2026-11-28T00:02:05.000Z',
      }),
      makeSubagentRun({
        id: 'run-p-retry-running',
        childSessionId: 'sess-p',
        tier: 'persistent',
        agentSlug: 'inspector',
        status: 'running',
        errorMessage: null,
        createdAt: '2026-11-28T00:02:10.000Z',
        updatedAt: '2026-11-28T00:02:10.000Z',
      }),
    ];
    expect(summarizeLiveSubagentRuns(retryRunningRuns, latestTurn)).toEqual({
      runningCount: 1,
      failedCount: 0,
    });

    // 同子智能体旧失败 + 重试已完成：彻底恢复 idle
    const retryDoneRuns = [
      retryRunningRuns[0]!,
      makeSubagentRun({
        id: 'run-p-retry-done',
        childSessionId: 'sess-p',
        tier: 'persistent',
        agentSlug: 'inspector',
        status: 'done',
        errorMessage: null,
        createdAt: '2026-11-28T00:02:10.000Z',
        updatedAt: '2026-11-28T00:02:40.000Z',
      }),
    ];
    expect(summarizeLiveSubagentRuns(retryDoneRuns, latestTurn)).toEqual({
      runningCount: 0,
      failedCount: 0,
    });

    // 早前轮次的临时子智能体失败，在主会话后续新轮次启动后不永久绑死胶囊告警
    const staleEphemeralRuns = [
      makeSubagentRun({
        id: 'run-old-ephemeral',
        childSessionId: 'sess-ephemeral-1',
        tier: 'ephemeral',
        agentSlug: null,
        status: 'failed',
        errorMessage: '历史临时子智能体失败',
        createdAt: '2026-11-28T00:00:10.000Z',
        updatedAt: '2026-11-28T00:00:30.000Z',
      }),
    ];
    expect(summarizeLiveSubagentRuns(staleEphemeralRuns, latestTurn)).toEqual({
      runningCount: 0,
      failedCount: 0,
    });

    const renderCapsule = (options: {
      status: Session['status'];
      turns?: Turn[];
      subagentRuns?: SubagentRunRecord[];
      subagentApprovals?: SubagentPendingApproval[];
    }) =>
      renderToString(
        React.createElement(ComposerTwinRail, {
          sessionStatus: options.status,
          latestTurn: options.turns?.at(-1),
          railSubagentRuns: options.subagentRuns,
          subagentRuns: options.subagentRuns?.length,
          pendingApprovals: options.subagentApprovals?.length,
          controller: { isOpen: () => false, onOpenChange: () => () => undefined },
        }),
      ).replace(/<!-- -->/g, '');

    const retryRunningHtml = renderCapsule({
      status: 'completed',
      turns: [latestTurn],
      subagentRuns: retryRunningRuns,
    });
    expect(retryRunningHtml).toContain('data-twin-rail-status="running"');
    expect(retryRunningHtml).toContain('子智能体 · 1 运行');
    expect(retryRunningHtml).toContain('aria-label="团队与子代理 · 子智能体 · 1 运行"');

    const retryDoneHtml = renderCapsule({
      status: 'completed',
      turns: [latestTurn],
      subagentRuns: retryDoneRuns,
    });
    expect(retryDoneHtml).toContain('data-twin-rail-status="idle"');
    expect(retryDoneHtml).not.toContain('失败');

    const staleTurnHtml = renderCapsule({
      status: 'completed',
      turns: [latestTurn],
      subagentRuns: staleEphemeralRuns,
    });
    expect(staleTurnHtml).toContain('data-twin-rail-status="idle"');
    expect(staleTurnHtml).not.toContain('失败');

    // 同轮并发：1 running + 1 failed 时外环/圆点/文案保持一致，且无障碍名称同步体现
    const concurrentHtml = renderCapsule({
      status: 'completed',
      turns: [latestTurn],
      subagentRuns: [
        makeSubagentRun({
          id: 'run-c1',
          childSessionId: 'sess-c1',
          status: 'running',
          createdAt: '2026-11-28T00:02:10.000Z',
          updatedAt: '2026-11-28T00:02:20.000Z',
        }),
        makeSubagentRun({
          id: 'run-c2',
          childSessionId: 'sess-c2',
          status: 'failed',
          errorMessage: '子任务异常',
          createdAt: '2026-11-28T00:02:15.000Z',
          updatedAt: '2026-11-28T00:02:25.000Z',
        }),
      ],
    });
    expect(concurrentHtml).toContain('data-twin-rail-status="running"');
    expect(concurrentHtml).toContain('子智能体 · 1 运行 · 1 失败');
    expect(concurrentHtml).toContain('aria-label="团队与子代理 · 子智能体 · 1 运行 · 1 失败"');

    // 独立子智能体活跃失败时，可见文案与 aria-label 同步报告失败
    const activeFailedHtml = renderCapsule({
      status: 'completed',
      turns: [latestTurn],
      subagentRuns: [
        makeSubagentRun({
          id: 'run-f1',
          childSessionId: 'sess-f1',
          status: 'failed',
          errorMessage: '子智能体执行异常',
          createdAt: '2026-11-28T00:02:10.000Z',
          updatedAt: '2026-11-28T00:02:30.000Z',
        }),
      ],
    });
    expect(activeFailedHtml).toContain('data-twin-rail-status="danger"');
    expect(activeFailedHtml).toContain('子智能体 · 1 失败');
    expect(activeFailedHtml).toContain('aria-label="团队与子代理 · 子智能体 · 1 失败"');
  });

  it('输入台上栏组件接线准确传递主会话、拒绝降级与独立子智能体分态', () => {
    const renderCapsule = (options: {
      status: Session['status'];
      turns?: Turn[];
      subagentRuns?: SubagentRunRecord[];
      subagentApprovals?: SubagentPendingApproval[];
    }) =>
      renderToString(
        React.createElement(ComposerTwinRail, {
          sessionStatus: options.status,
          latestTurn: options.turns?.at(-1),
          railSubagentRuns: options.subagentRuns,
          subagentRuns: options.subagentRuns?.length,
          pendingApprovals: options.subagentApprovals?.length,
          controller: { isOpen: () => false, onOpenChange: () => () => undefined },
        }),
      ).replace(/<!-- -->/g, '');

    const idleHtml = renderCapsule({ status: 'completed' });
    expect(idleHtml).toContain('data-empty="1"');

    const runningHtml = renderCapsule({ status: 'running' });
    expect(runningHtml).toContain('data-twin-rail-status="running"');

    const askHtml = renderCapsule({ status: 'waitingApproval' });
    expect(askHtml).toContain('data-twin-rail-status="attention"');

    const dangerHtml = renderCapsule({
      status: 'failed',
      turns: [makeTurn({ status: 'failed' })],
    });
    expect(dangerHtml).toContain('data-twin-rail-status="danger"');

    const deniedHtml = renderCapsule({
      status: 'failed',
      turns: [
        makeTurn({
          status: 'failed',
          error: {
            code: 'APPROVAL_DENIED',
            message: '用户已拒绝授权',
            recoverable: true,
            detail: null,
          },
        }),
      ],
    });
    expect(deniedHtml).toContain('data-twin-rail-status="idle"');

    const subagentFailedHtml = renderCapsule({
      status: 'completed',
      subagentRuns: [makeSubagentRun({ status: 'failed', errorMessage: '子智能体执行异常' })],
    });
    expect(subagentFailedHtml).toContain('data-twin-rail-status="danger"');
    expect(subagentFailedHtml).toContain('子智能体 · 1 失败');

    const subagentRunningHtml = renderCapsule({
      status: 'completed',
      subagentRuns: [makeSubagentRun({ status: 'running' })],
    });
    expect(subagentRunningHtml).toContain('data-twin-rail-status="running"');

    const subagentApprovalHtml = renderCapsule({
      status: 'completed',
      subagentApprovals: [makeSubagentApproval()],
    });
    expect(subagentApprovalHtml).toContain('data-twin-rail-status="attention"');

    // 同名子智能体（相同 agentSlug）不同档案（不同 childSessionId）并发与部分失败相互隔离
    const concurrentSameSlugRuns = [
      makeSubagentRun({
        id: 'run-same-slug-1',
        childSessionId: 'sess-p1',
        tier: 'persistent',
        agentSlug: 'inspector',
        agentName: '专项核验员A',
        status: 'running',
        createdAt: '2026-11-28T00:02:10.000Z',
        updatedAt: '2026-11-28T00:02:10.000Z',
      }),
      makeSubagentRun({
        id: 'run-same-slug-2',
        childSessionId: 'sess-p2',
        tier: 'persistent',
        agentSlug: 'inspector',
        agentName: '专项核验员B',
        status: 'running',
        createdAt: '2026-11-28T00:02:12.000Z',
        updatedAt: '2026-11-28T00:02:12.000Z',
      }),
    ];
    expect(summarizeLiveSubagentRuns(concurrentSameSlugRuns)).toEqual({
      runningCount: 2,
      failedCount: 0,
    });
    const sameSlugBothRunningHtml = renderCapsule({
      status: 'completed',
      subagentRuns: concurrentSameSlugRuns,
    });
    expect(sameSlugBothRunningHtml).toContain('子智能体 · 2 运行');

    const sameSlugPartialFailRuns = [
      concurrentSameSlugRuns[0]!,
      {
        ...concurrentSameSlugRuns[1]!,
        status: 'failed' as const,
        errorMessage: '分身B执行失败',
        updatedAt: '2026-11-28T00:02:30.000Z',
      },
    ];
    expect(summarizeLiveSubagentRuns(sameSlugPartialFailRuns)).toEqual({
      runningCount: 1,
      failedCount: 1,
    });
    const sameSlugPartialFailHtml = renderCapsule({
      status: 'completed',
      subagentRuns: sameSlugPartialFailRuns,
    });
    expect(sameSlugPartialFailHtml).toContain('data-twin-rail-status="running"');
    expect(sameSlugPartialFailHtml).toContain('子智能体 · 1 运行 · 1 失败');
    expect(sameSlugPartialFailHtml).toContain('aria-label="团队与子代理 · 子智能体 · 1 运行 · 1 失败"');
  });

  it('isEventInsideContextMenu 区分菜单内部滚动节点与外部滚动事件', () => {
    const insideChild = { nodeType: 1 };
    const outsideNode = { nodeType: 1 };
    const menuEl = {
      contains: (node: Node | null) => node === (insideChild as unknown as Node),
    };
    expect(isEventInsideContextMenu(menuEl as unknown as EventTarget, menuEl)).toBe(true);
    expect(isEventInsideContextMenu(insideChild as unknown as EventTarget, menuEl)).toBe(true);
    expect(isEventInsideContextMenu(outsideNode as unknown as EventTarget, menuEl)).toBe(false);
    expect(isEventInsideContextMenu(outsideNode as unknown as EventTarget, null)).toBe(false);
  });

  it('computeSelectionPopoverPosition 在选区贴近顶框时避开 34px 顶框并向下翻转', () => {
    const flipped = computeSelectionPopoverPosition(
      { left: 300, right: 420, top: 74, bottom: 98, width: 120, height: 24 },
      { width: 1280, height: 822 },
      undefined,
      34,
    );
    expect(flipped.top).toBe(106);

    const tightClamped = computeSelectionPopoverPosition(
      { left: 100, right: 200, top: 20, bottom: 30, width: 100, height: 10 },
      { width: 640, height: 320 },
      undefined,
      34,
    );
    expect(tightClamped.top).toBe(42);
  });

  it('loadInitialActiveSessionId 与 persistActiveSessionId 在会话存储内双向同步供根边界重试恢复', async () => {
    const prevWindow = (globalThis as { window?: unknown }).window;
    const sessionMap = new Map<string, string>();
    const localMap = new Map<string, string>();
    (globalThis as { window?: unknown }).window = {
      sessionStorage: {
        getItem: (k: string) => sessionMap.get(k) ?? null,
        setItem: (k: string, v: string) => {
          sessionMap.set(k, v);
        },
        removeItem: (k: string) => {
          sessionMap.delete(k);
        },
      },
      localStorage: {
        getItem: (k: string) => localMap.get(k) ?? null,
        setItem: (k: string, v: string) => {
          localMap.set(k, v);
        },
        removeItem: (k: string) => {
          localMap.delete(k);
        },
      },
    };
    try {
      const {
        appMod: {
          getLivePendingDraftSnapshot,
          loadInitialActiveSessionId,
          persistActiveSessionId,
          setLiveSessionDraftSnapshot,
        },
        bridgeMod: { setLiveNewSessionDraftSnapshot },
      } = await loadFreshDraftModules();
      persistActiveSessionId(null);
      setLiveNewSessionDraftSnapshot('');
      expect(loadInitialActiveSessionId()).toBeNull();
      expect(readPendingDraftFromStorage(getLivePendingDraftSnapshot)).toBeNull();

      setLiveNewSessionDraftSnapshot('new-session-live-draft');
      expect(readPendingDraftFromStorage(getLivePendingDraftSnapshot)).toBe('new-session-live-draft');

      persistActiveSessionId('sess-root-retry');
      expect(loadInitialActiveSessionId()).toBe('sess-root-retry');
      setLiveSessionDraftSnapshot('sess-root-retry', 'active-session-live-draft');
      expect(readPendingDraftFromStorage(getLivePendingDraftSnapshot)).toBe('active-session-live-draft');

      // 当前会话草稿为空时，绝不回落漏出另一份遗留的新建会话草稿
      setLiveSessionDraftSnapshot('sess-root-retry', '');
      localMap.set('jiushililu.ui-prefs/new-session-draft', '遗留的新建会话旧草稿');
      expect(readPendingDraftFromStorage(getLivePendingDraftSnapshot)).toBeNull();

      setLiveSessionDraftSnapshot('sess-root-retry', '');
      persistActiveSessionId(null);
      setLiveNewSessionDraftSnapshot('');
      localMap.clear();
      expect(loadInitialActiveSessionId()).toBeNull();
      expect(readPendingDraftFromStorage(getLivePendingDraftSnapshot)).toBeNull();

      // 副窗隔离：独立工作台窗口与主窗共用同一份 localStorage，崩溃页若直接读主窗草稿快照，
      // 会把主窗未发送的内容显示在副窗里（跨窗泄漏）。resolveRootPendingDraftProvider(true)
      // 必须返回空提供者，且主窗侧同一时刻仍能拿到自己的草稿（成对断言）。
      const { appMod: appForDetached } = await loadFreshDraftModules();
      appForDetached.persistActiveSessionId('sess-main-only');
      appForDetached.setLiveSessionDraftSnapshot('sess-main-only', '主窗未发送的私密草稿');
      expect(
        readPendingDraftFromStorage(appForDetached.resolveRootPendingDraftProvider(false)),
        '前提校准：主窗侧此刻必须真的能读到草稿，否则副窗断言恒真',
      ).toBe('主窗未发送的私密草稿');
      expect(
        readPendingDraftFromStorage(appForDetached.resolveRootPendingDraftProvider(true)),
        '副窗崩溃页不得读到主窗草稿',
      ).toBeNull();
      appForDetached.setLiveSessionDraftSnapshot('sess-main-only', '');
      appForDetached.persistActiveSessionId(null);
    } finally {
      vi.resetModules();
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  });

  it('双项目新建会话经根崩溃重试保留所选项目，21k 超长草稿不截断且无 sessionStorage 时仍一致', async () => {
    const prevWindow = (globalThis as { window?: unknown }).window;
    const sessionMap = new Map<string, string>();
    const localMap = new Map<string, string>();
    (globalThis as { window?: unknown }).window = {
      sessionStorage: {
        getItem: (k: string) => sessionMap.get(k) ?? null,
        setItem: (k: string, v: string) => {
          sessionMap.set(k, v);
        },
        removeItem: (k: string) => {
          sessionMap.delete(k);
        },
      },
      localStorage: {
        getItem: (k: string) => localMap.get(k) ?? null,
        setItem: (k: string, v: string) => {
          localMap.set(k, v);
        },
        removeItem: (k: string) => {
          localMap.delete(k);
        },
      },
    };
    try {
      const {
        appMod: {
          getLivePendingDraftSnapshot,
          hasPersistedActiveProjectSelection,
          loadInitialActiveProjectId,
          loadInitialActiveSessionId,
          loadInitialNewSessionDraft,
          persistActiveProjectId,
          persistActiveSessionId,
          resolveInitActiveProjectId,
          setLiveFullNewSessionDraftSnapshot,
          setLiveSessionDraftSnapshot,
        },
        bridgeMod: { setLiveNewSessionDraftSnapshot },
      } = await loadFreshDraftModules();
      // 1. 宿主当前活跃为 proj-a；用户点击 proj-b 行内「新建会话」并发生根崩溃重试
      expect(
        resolveInitActiveProjectId(
          loadInitialActiveProjectId(),
          [{ id: 'proj-a' }, { id: 'proj-b' }],
          'proj-a',
          hasPersistedActiveProjectSelection(),
        ),
      ).toBe('proj-a');

      persistActiveProjectId('proj-b');
      expect(loadInitialActiveProjectId()).toBe('proj-b');
      expect(
        resolveInitActiveProjectId(
          loadInitialActiveProjectId(),
          [{ id: 'proj-a' }, { id: 'proj-b' }],
          'proj-a',
          hasPersistedActiveProjectSelection(),
        ),
      ).toBe('proj-b');

      // 2. 21,050 字符超长新会话草稿与 20k 持久化上限解耦：重试与降级复制入口均保留完整末尾
      const longDraft = `${'A'.repeat(21_037)}-TAIL-21K-END`;
      expect(longDraft.length).toBe(21_050);
      setLiveNewSessionDraftSnapshot(longDraft);
      setLiveFullNewSessionDraftSnapshot(longDraft);
      expect(loadInitialNewSessionDraft()).toBe(longDraft);
      expect(readPendingDraftFromStorage(getLivePendingDraftSnapshot)).toBe(longDraft);

      // 3. 当 sessionStorage 不可读/抛错时，重试初始化与降级页仍同源读取内存快照
      (globalThis as { window?: unknown }).window = {
        sessionStorage: {
          getItem: () => {
            throw new Error('SecurityError: sessionStorage blocked');
          },
          setItem: () => {
            throw new Error('SecurityError: sessionStorage blocked');
          },
          removeItem: () => {
            throw new Error('SecurityError: sessionStorage blocked');
          },
        },
        localStorage: {
          getItem: (k: string) => localMap.get(k) ?? null,
          setItem: (k: string, v: string) => {
            localMap.set(k, v);
          },
          removeItem: (k: string) => {
            localMap.delete(k);
          },
        },
      };
      persistActiveSessionId('sess-no-storage');
      setLiveSessionDraftSnapshot('sess-no-storage', 'in-memory-only-draft');
      expect(loadInitialActiveSessionId()).toBe('sess-no-storage');
      expect(readPendingDraftFromStorage(getLivePendingDraftSnapshot)).toBe('in-memory-only-draft');

      // 4. 先于 480x600 在 y=160 打开右键菜单、再缩窗至 480x320 时重新夹紧顶部与滚动高度
      const opened = computeExplorerContextMenuPosition({
        clientX: 40,
        clientY: 160,
        viewportWidth: 480,
        viewportHeight: 600,
        frameHeight: 34,
        nodeKind: 'file',
      });
      expect(opened.y).toBe(160);
      expect(opened.maxHeight).toBe(432);
      const reclamped = computeExplorerContextMenuPosition({
        clientX: opened.x,
        clientY: opened.y,
        viewportWidth: 480,
        viewportHeight: 320,
        frameHeight: 34,
        nodeKind: 'file',
      });
      expect(reclamped.y).toBe(42);
      expect(reclamped.maxHeight).toBe(270);
    } finally {
      vi.resetModules();
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  });

  it('团队 failed 与主会话 running 并存时状态胶囊外环优先切为 danger 红环与红点同向', () => {
    expect(
      resolveCapsuleVisualState({
        sessionStatus: 'running',
        teamUrgent: 'failed',
      }),
    ).toBe('danger');
    expect(
      resolveCapsuleVisualState({
        sessionStatus: 'running',
        teamUrgent: 'failed',
        runningSubagentCount: 1,
      }),
    ).toBe('danger');
    expect(
      resolveCapsuleVisualState({
        sessionStatus: 'running',
        teamUrgent: 'working',
      }),
    ).toBe('running');
  });

  it('从会话 A 同步切到项目 B 新建会话时，持久化快照立即切至 B 且不泄漏 A 的旧草稿', async () => {
    const prevWindow = (globalThis as { window?: unknown }).window;
    const sessionMap = new Map<string, string>();
    const localMap = new Map<string, string>();
    (globalThis as { window?: unknown }).window = {
      sessionStorage: {
        getItem: (k: string) => sessionMap.get(k) ?? null,
        setItem: (k: string, v: string) => {
          sessionMap.set(k, v);
        },
        removeItem: (k: string) => {
          sessionMap.delete(k);
        },
      },
      localStorage: {
        getItem: (k: string) => localMap.get(k) ?? null,
        setItem: (k: string, v: string) => {
          localMap.set(k, v);
        },
        removeItem: (k: string) => {
          localMap.delete(k);
        },
      },
    };
    try {
      const {
        appMod: {
          getLivePendingDraftSnapshot,
          loadInitialActiveProjectId,
          loadInitialActiveSessionId,
          persistActiveProjectId,
          persistActiveSessionId,
          setLiveSessionDraftSnapshot,
        },
      } = await loadFreshDraftModules();
      persistActiveProjectId('proj-a');
      persistActiveSessionId('sess-a');
      setLiveSessionDraftSnapshot('sess-a', 'draft-a');

      // 模拟 handleNewSession('proj-b') 在首次渲染提交前同步写两枚快照
      persistActiveProjectId('proj-b');
      persistActiveSessionId(null);

      expect(loadInitialActiveProjectId()).toBe('proj-b');
      expect(loadInitialActiveSessionId()).toBeNull();
      expect(readPendingDraftFromStorage(getLivePendingDraftSnapshot)).toBeNull();
    } finally {
      vi.resetModules();
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  });

  it('resolveTeamCapsuleDotClass 与外环严格同优先级（待审批琥珀/失败红/运行绿）', () => {
    expect(resolveTeamCapsuleDotClass('attention', 'working')).toContain('bg-[var(--status-ask)]');
    expect(resolveTeamCapsuleDotClass('attention', 'working')).not.toContain('bg-[var(--status-success)]');
    expect(resolveTeamCapsuleDotClass('danger', 'working')).toContain('bg-[var(--status-danger)]');
    expect(resolveTeamCapsuleDotClass('running', 'working')).toContain('bg-[var(--status-success)]');
    expect(resolveTeamCapsuleDotClass('idle', 'waiting-peer')).toContain('bg-[var(--status-readonly)]');
  });

  it('hasLiveFullNewSessionDraftSnapshot 在冷启动空态保持 false，显式清空后置 true 并拦截旧草稿回填', async () => {
    const prevWindow = (globalThis as { window?: unknown }).window;
    const localMap = new Map<string, string>();
    (globalThis as { window?: unknown }).window = {
      sessionStorage: {
        getItem: () => null,
        setItem: () => undefined,
        removeItem: () => undefined,
      },
      localStorage: {
        getItem: (k: string) => localMap.get(k) ?? null,
        setItem: (k: string, v: string) => {
          localMap.set(k, v);
        },
        removeItem: (k: string) => {
          localMap.delete(k);
        },
      },
    };
    try {
      const {
        appMod: {
          hasLiveFullNewSessionDraftSnapshot,
          loadInitialNewSessionDraft,
          setLiveFullNewSessionDraftSnapshot,
        },
        bridgeMod: { setLiveNewSessionDraftSnapshot },
      } = await loadFreshDraftModules();
      expect(hasLiveFullNewSessionDraftSnapshot()).toBe(false);

      localMap.set('jiushililu.ui-prefs/new-session-draft', '旧的遗留新建草稿');
      setLiveFullNewSessionDraftSnapshot('');
      setLiveNewSessionDraftSnapshot('');
      expect(hasLiveFullNewSessionDraftSnapshot()).toBe(true);
      expect(loadInitialNewSessionDraft()).toBe('');
    } finally {
      vi.resetModules();
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  });

  it('hydrateNewSessionDraftFromHost 仅做纯净宿主读取，晚到返回既不污染 localStorage 也不覆盖显式清空', async () => {
    const prevWindow = (globalThis as { window?: unknown }).window;
    const localMap = new Map<string, string>();
    let resolveHostDraft!: (value: string) => void;
    const deferredHostPromise = new Promise<string>((resolve) => {
      resolveHostDraft = resolve;
    });
    (globalThis as { window?: unknown }).window = {
      sessionStorage: {
        getItem: () => null,
        setItem: () => undefined,
        removeItem: () => undefined,
      },
      localStorage: {
        getItem: (k: string) => localMap.get(k) ?? null,
        setItem: (k: string, v: string) => {
          localMap.set(k, v);
        },
        removeItem: (k: string) => {
          localMap.delete(k);
        },
      },
      jiushililu: {
        getNewSessionDraft: () => deferredHostPromise,
        saveNewSessionDraft: async () => ({ saved: true }),
      },
    };
    vi.useFakeTimers();
    try {
      // Case 1：冷启动异步读取在途 → 用户显式清空 → 晚到的旧宿主草稿返回 → localStorage 与内存均不得复活旧稿
      const { bridgeMod: b1 } = await loadFreshDraftModules();
      const pendingHydration = b1.hydrateNewSessionDraftFromHost();
      b1.saveNewSessionDraft('');
      resolveHostDraft('stale-host-draft');
      const raceResult = await pendingHydration;
      expect(raceResult).toBe('');
      expect(localMap.get(NEW_SESSION_DRAFT_STORAGE_KEY) ?? null).toBeNull();
      expect(b1.loadNewSessionDraft()).toBe('');

      // Case 2：纯读取与显式缓存分离 — hydrateNewSessionDraftFromHost 返回结果前不写 localStorage，
      // 只有确认仍有效后调用 cacheHydratedNewSessionDraft 才写入本地热缓存
      vi.clearAllTimers();
      const { bridgeMod: b2 } = await loadFreshDraftModules();
      localMap.clear();
      (globalThis as { window: { jiushililu: unknown } }).window.jiushililu = {
        getNewSessionDraft: async () => 'fresh-host-draft',
        saveNewSessionDraft: async () => ({ saved: true }),
      };
      const freshResult = await b2.hydrateNewSessionDraftFromHost();
      expect(freshResult).toBe('fresh-host-draft');
      expect(localMap.get(NEW_SESSION_DRAFT_STORAGE_KEY) ?? null).toBeNull();

      b2.cacheHydratedNewSessionDraft(freshResult);
      expect(localMap.get(NEW_SESSION_DRAFT_STORAGE_KEY)).toBe('fresh-host-draft');
      expect(b2.loadNewSessionDraft()).toBe('fresh-host-draft');
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
      vi.resetModules();
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  });

  it('清空会话 A 后切去编辑会话 B 在 300ms 防抖内触发卸载刷新，宿主收到 A 空串与 B 新草稿且重开 A 不复活旧稿', async () => {
    const prevWindow = (globalThis as { window?: unknown }).window;
    const sessionMap = new Map<string, string>();
    const localMap = new Map<string, string>();
    (globalThis as { window?: unknown }).window = {
      sessionStorage: {
        getItem: (k: string) => sessionMap.get(k) ?? null,
        setItem: (k: string, v: string) => {
          sessionMap.set(k, v);
        },
        removeItem: (k: string) => {
          sessionMap.delete(k);
        },
      },
      localStorage: {
        getItem: (k: string) => localMap.get(k) ?? null,
        setItem: (k: string, v: string) => {
          localMap.set(k, v);
        },
        removeItem: (k: string) => {
          localMap.delete(k);
        },
      },
    };
    vi.useFakeTimers();
    try {
      const {
        appMod: {
          createSessionDraftFlushCoordinator,
          getLivePendingDraftSnapshot,
          loadInitialSessionDrafts,
          persistActiveSessionId,
          setLiveSessionDraftSnapshot,
        },
      } = await loadFreshDraftModules();
      const draftsState: Record<string, string> = { 'sess-a': 'host-old-draft-a' };
      const hostSavedCalls: Array<{ sessionId: string; text: string }> = [];
      const saveDraft = async (input: { sessionId: string; text: string }) => {
        hostSavedCalls.push(input);
        return { saved: true };
      };
      const coordinator = createSessionDraftFlushCoordinator(300);

      // 1. 会话 A 清空并进入 300ms 防抖队列
      persistActiveSessionId('sess-a');
      setLiveSessionDraftSnapshot('sess-a', 'host-old-draft-a');
      draftsState['sess-a'] = '';
      setLiveSessionDraftSnapshot('sess-a', '');
      coordinator.scheduleSave('sess-a', '', () => saveDraft, (sid) => draftsState[sid] ?? '');
      expect(coordinator.getPendingCount()).toBe(1);
      expect(hostSavedCalls).toHaveLength(0);

      // 2. 100ms 后切去编辑会话 B 并入队（不取消或覆盖 A 的待刷盘记录）
      vi.advanceTimersByTime(100);
      persistActiveSessionId('sess-b');
      draftsState['sess-b'] = 'edited-draft-b';
      setLiveSessionDraftSnapshot('sess-b', 'edited-draft-b');
      coordinator.scheduleSave(
        'sess-b',
        'edited-draft-b',
        () => saveDraft,
        (sid) => draftsState[sid] ?? '',
      );
      expect(coordinator.getPendingCount()).toBe(2);
      expect(hostSavedCalls).toHaveLength(0);

      // 3. 300ms 防抖前根组件卸载重挂，真实 flush 必须把 A 空串与 B 新草稿一并落盘
      const flushed = coordinator.flushPendingOnUnmount(
        () => saveDraft,
        (sid) => draftsState[sid] ?? '',
      );
      expect(flushed).toBe(2);
      expect(coordinator.getPendingCount()).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      expect(hostSavedCalls).toEqual([
        { sessionId: 'sess-a', text: '' },
        { sessionId: 'sess-b', text: 'edited-draft-b' },
      ]);

      const restoredDrafts = loadInitialSessionDrafts();
      expect(Object.prototype.hasOwnProperty.call(restoredDrafts, 'sess-a')).toBe(true);
      expect(restoredDrafts['sess-a']).toBe('');
      expect(restoredDrafts['sess-b']).toBe('edited-draft-b');

      expect(getLivePendingDraftSnapshot()).toBe('edited-draft-b');
      persistActiveSessionId('sess-a');
      expect(getLivePendingDraftSnapshot()).toBe('');
      expect(readPendingDraftFromStorage(getLivePendingDraftSnapshot)).toBeNull();
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
      vi.resetModules();
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  });

  it('新建会话首发种子跨根重挂后在宿主受理时清除，不干扰用户等待期间新输入的新草稿', async () => {
    try {
      const {
        appMod: {
          bumpLiveSessionDraftRevision,
          claimLivePendingNewSessionDraftAttachments,
          claimPendingInitialSendFailureRecovery,
          claimPendingNewSessionSendFailureRecovery,
          clearLivePendingInitialDraftSeed,
          completeLivePendingNewSessionDraftAttachments,
          completePendingInitialSendFailureRecovery,
          completePendingNewSessionSendFailureRecovery,
          consumePendingInitialSendFailureRecovery,
          consumePendingNewSessionSendFailureRecovery,
          getLiveSessionDraftRevision,
          getLiveSessionDraftSnapshot,
          getPendingInitialDraftRequestId,
          hasAcceptedInitialTurnInDetail,
          isLivePendingInitialDraftAccepted,
          isLivePendingInitialDraftSeedOwned,
          loadInitialSessionDrafts,
          markLivePendingInitialDraftAccepted,
          markPendingInitialRecoveryErrorDismissed,
          markPendingNewSessionRecoveryErrorDismissed,
          peekPendingInitialSendFailureErrorEntry,
          peekPendingNewSessionSendFailureError,
          queuePendingInitialSendFailureRecovery,
          queuePendingNewSessionSendFailureRecovery,
          reconcilePendingInitialDraft,
          releaseLivePendingNewSessionDraftAttachmentsClaim,
          releasePendingInitialSendFailureRecoveryClaim,
          releasePendingNewSessionSendFailureRecoveryClaim,
          setLiveFullNewSessionDraftSnapshot,
          setLivePendingInitialDraftSeed,
          setLivePendingNewSessionDraftAttachments,
          setLiveSessionDraftSnapshot,
          subscribePendingInitialDraftReconcile,
          syncClaimedLivePendingNewSessionDraftAttachments,
          syncClaimedLivePendingNewSessionDraftText,
          syncClaimedPendingInitialSendFailureRecoveryDraft,
          syncClaimedPendingInitialSendFailureRecoveryPaths,
          syncClaimedPendingNewSessionSendFailureRecoveryDraft,
          syncClaimedPendingNewSessionSendFailureRecoveryPaths,
        },
      } = await loadFreshDraftModules();

      // Case 1：App#1 发起发送后因根错误边界卸载、App#2 先于宿主落库完成重挂（早期 getSession 未见轮次且错过 turn.started），
      //         随后 App#1 旧 send 回执到达调用 markLivePendingInitialDraftAccepted → App#2 实态草稿即时清空且消费种子，
      //         且即使 turn.started 先消费了种子，isLivePendingInitialDraftAccepted 仍保持 true（防止受理后模型失败误恢复附件）
      const app2Drafts: Record<string, string> = {};
      const mountSimulatedApp = () => {
        Object.assign(app2Drafts, loadInitialSessionDrafts());
        const unsub = subscribePendingInitialDraftReconcile((sid) => {
          const cur = app2Drafts[sid] ?? getLiveSessionDraftSnapshot(sid);
          const res = reconcilePendingInitialDraft(sid, cur, false);
          if (res.cleared) {
            app2Drafts[sid] = '';
          }
        });
        return unsub;
      };

      setLivePendingInitialDraftSeed('sess-init-1', '首条消息正文');
      setLiveSessionDraftSnapshot('sess-init-1', '首条消息正文');
      // 模拟 App#1 卸载后 App#2 重挂，首次 getSession 尚未看到 turns
      const unsubApp2 = mountSimulatedApp();
      expect(app2Drafts['sess-init-1']).toBe('首条消息正文');
      expect(
        reconcilePendingInitialDraft('sess-init-1', app2Drafts['sess-init-1'], false),
      ).toEqual({
        cleared: false,
        nextDraft: '首条消息正文',
      });
      // 旧 App#1 收到 send 回执并标记宿主已受理，即使 App#1 自身已卸载也应驱动 App#2 清空
      expect(markLivePendingInitialDraftAccepted('sess-init-1')).toBe(true);
      expect(app2Drafts['sess-init-1']).toBe('');
      expect(loadInitialSessionDrafts()['sess-init-1']).toBe('');
      // 关键：种子消费后已受理会话标记仍持久化，后续即使模型报错也不能误入未受理附件恢复
      expect(isLivePendingInitialDraftAccepted('sess-init-1')).toBe(true);
      clearLivePendingInitialDraftSeed('sess-init-1');
      expect(isLivePendingInitialDraftAccepted('sess-init-1')).toBe(true);
      const lateErr = new Error('model failed after accept');
      queuePendingInitialSendFailureRecovery('sess-init-1', ['/ws/accepted-file.txt'], lateErr);
      expect(consumePendingInitialSendFailureRecovery('sess-init-1', true)).toBeNull();
      unsubApp2();

      // Case 1b：turn.started 先于模型失败触发 reconcilePendingInitialDraft，后续 isLivePendingInitialDraftAccepted 仍为 true
      setLivePendingInitialDraftSeed('sess-init-turn-first', '首发正文');
      expect(reconcilePendingInitialDraft('sess-init-turn-first', '用户又写了新草稿', true)).toEqual({
        cleared: false,
        nextDraft: '用户又写了新草稿',
      });
      expect(isLivePendingInitialDraftAccepted('sess-init-turn-first')).toBe(true);
      queuePendingInitialSendFailureRecovery('sess-init-turn-first', ['/ws/sent.txt'], lateErr);
      expect(consumePendingInitialSendFailureRecovery('sess-init-turn-first', true)).toBeNull();

      // Case 2：宿主在 Fallback 错误页仍显示（无活跃订阅者）时完成受理，标记必须保留到新 App 挂载再对账消费
      setLivePendingInitialDraftSeed('sess-init-fallback', '待消费首发');
      setLiveSessionDraftSnapshot('sess-init-fallback', '待消费首发');
      expect(markLivePendingInitialDraftAccepted('sess-init-fallback')).toBe(true);
      expect(loadInitialSessionDrafts()['sess-init-fallback']).toBe('');
      expect(isLivePendingInitialDraftAccepted('sess-init-fallback')).toBe(true);
      const unsubFallbackApp = subscribePendingInitialDraftReconcile((sid) => {
        reconcilePendingInitialDraft(sid, getLiveSessionDraftSnapshot(sid), false);
      });
      expect(isLivePendingInitialDraftAccepted('sess-init-fallback')).toBe(true);
      unsubFallbackApp();

      // Case 3：区分「未受理失败（清种子留草稿、跨根重挂排入附件+报错直到 Composer 就绪才消费）」与「已受理后模型报错」
      setLivePendingInitialDraftSeed('sess-init-pre-err', '未受理重试草稿');
      setLiveSessionDraftSnapshot('sess-init-pre-err', '未受理重试草稿');
      clearLivePendingInitialDraftSeed('sess-init-pre-err');
      expect(isLivePendingInitialDraftAccepted('sess-init-pre-err')).toBe(false);
      expect(loadInitialSessionDrafts()['sess-init-pre-err']).toBe('未受理重试草稿');
      const preAcceptErr = new Error('Simulated pre-acceptance hook block');
      let simulatedComposerReady = false;
      const flushedRecoveries: Array<{ attachmentPaths: readonly string[]; error: unknown }> = [];
      const unsubPreErrApp = subscribePendingInitialDraftReconcile((sid) => {
        reconcilePendingInitialDraft(sid, getLiveSessionDraftSnapshot(sid), false);
        const rec = consumePendingInitialSendFailureRecovery(sid, simulatedComposerReady);
        if (rec) {
          flushedRecoveries.push(rec);
        }
      });
      queuePendingInitialSendFailureRecovery('sess-init-pre-err', ['/ws/attach-retry.txt'], preAcceptErr);
      expect(isLivePendingInitialDraftAccepted('sess-init-pre-err')).toBe(false);
      expect(flushedRecoveries).toHaveLength(0);
      expect(consumePendingInitialSendFailureRecovery('sess-init-pre-err', false)).toBeNull();
      simulatedComposerReady = true;
      const restoredOnComposerReady = consumePendingInitialSendFailureRecovery('sess-init-pre-err', true);
      expect(restoredOnComposerReady).toEqual({
        attachmentPaths: ['/ws/attach-retry.txt'],
        error: preAcceptErr,
      });
      expect(isLivePendingInitialDraftAccepted('sess-init-pre-err')).toBe(false);
      expect(consumePendingInitialSendFailureRecovery('sess-init-pre-err', true)).toBeNull();
      // 纯文本未受理失败同样需等待 composerReady=true（避免 activeDetail 尚空时提前消费并被切会话 effect 清空）
      simulatedComposerReady = false;
      const textOnlyErr = new Error('Simulated text-only pre-acceptance error');
      queuePendingInitialSendFailureRecovery('sess-init-pre-err', [], textOnlyErr);
      expect(flushedRecoveries).toHaveLength(0);
      expect(consumePendingInitialSendFailureRecovery('sess-init-pre-err', false)).toBeNull();
      expect(consumePendingInitialSendFailureRecovery('sess-init-pre-err', true)).toEqual({
        attachmentPaths: [],
        error: textOnlyErr,
      });
      expect(consumePendingInitialSendFailureRecovery('sess-init-pre-err', true)).toBeNull();
      unsubPreErrApp();

      setLivePendingInitialDraftSeed('sess-init-post-err', '受理后模型报错正文');
      setLiveSessionDraftSnapshot('sess-init-post-err', '受理后模型报错正文');
      expect(markLivePendingInitialDraftAccepted('sess-init-post-err')).toBe(true);
      clearLivePendingInitialDraftSeed('sess-init-post-err');
      expect(isLivePendingInitialDraftAccepted('sess-init-post-err')).toBe(true);
      expect(
        reconcilePendingInitialDraft('sess-init-post-err', '受理后模型报错正文', false),
      ).toEqual({
        cleared: true,
        nextDraft: '',
      });

      // Case 4：用户已在重挂后的 App#2 中改写输入 → 宿主受理回执仅消费种子，绝不覆盖用户新草稿
      setLivePendingInitialDraftSeed('sess-init-2', '首条消息正文');
      setLiveSessionDraftSnapshot('sess-init-2', '用户等待期间追加的追问');
      let editedDraftInApp2 = '用户等待期间追加的追问';
      const unsubEditApp2 = subscribePendingInitialDraftReconcile((sid) => {
        const res = reconcilePendingInitialDraft(sid, editedDraftInApp2, true);
        if (res.cleared && res.nextDraft !== undefined) {
          editedDraftInApp2 = res.nextDraft;
        }
      });
      expect(markLivePendingInitialDraftAccepted('sess-init-2')).toBe(true);
      expect(editedDraftInApp2).toBe('用户等待期间追加的追问');
      expect(getLiveSessionDraftSnapshot('sess-init-2')).toBe('用户等待期间追加的追问');
      unsubEditApp2();

      // Case 3b：并发同会话另一轮消息不得误标首发已受理，仅匹配 requestId 的受理可消费
      setLivePendingInitialDraftSeed('sess-init-race', '首发A', 'req-init-A');
      setLiveSessionDraftSnapshot('sess-init-race', '首发A');
      expect(getPendingInitialDraftRequestId('sess-init-race')).toBe('req-init-A');
      expect(reconcilePendingInitialDraft('sess-init-race', '首发A', true, null)).toEqual({
        cleared: false,
        nextDraft: '首发A',
      });
      expect(reconcilePendingInitialDraft('sess-init-race', '首发A', true, 'req-other-B')).toEqual({
        cleared: false,
        nextDraft: '首发A',
      });
      expect(isLivePendingInitialDraftAccepted('sess-init-race', 'req-init-A')).toBe(false);
      expect(
        hasAcceptedInitialTurnInDetail(
          {
            turns: [{ id: 't-other' } as Turn],
            events: [
              {
                id: 'ev-other',
                sessionId: 'sess-init-race',
                turnId: 't-other',
                seq: 1,
                callId: null,
                owner: { kind: 'main', id: 'c1', label: null },
                type: 'turn.started',
                payload: { turn: { id: 't-other' } as Turn, requestId: 'req-other-B' },
                createdAt: '',
              },
            ],
          },
          'req-init-A',
        ),
      ).toBe(false);
      expect(
        hasAcceptedInitialTurnInDetail(
          {
            turns: [{ id: 't-other' } as Turn, { id: 't-init' } as Turn],
            events: [
              {
                id: 'ev-init',
                sessionId: 'sess-init-race',
                turnId: 't-init',
                seq: 2,
                callId: null,
                owner: { kind: 'main', id: 'c2', label: null },
                type: 'turn.started',
                payload: { turn: { id: 't-init' } as Turn, requestId: 'req-init-A' },
                createdAt: '',
              },
            ],
          },
          'req-init-A',
        ),
      ).toBe(true);
      const raceErr = new Error('initial req-init-A failed after other turn landed');
      queuePendingInitialSendFailureRecovery(
        'sess-init-race',
        ['/ws/a.txt'],
        raceErr,
        'req-init-A',
      );
      expect(consumePendingInitialSendFailureRecovery('sess-init-race', true)).toEqual({
        attachmentPaths: ['/ws/a.txt'],
        error: raceErr,
        requestId: 'req-init-A',
      });
      expect(
        reconcilePendingInitialDraft('sess-init-race', '首发A', true, 'req-init-A'),
      ).toEqual({
        cleared: true,
        nextDraft: '',
      });
      expect(isLivePendingInitialDraftAccepted('sess-init-race', 'req-init-A')).toBe(true);

      // Case 5：接管前 createSession 失败且根窗口重挂 → 排队至新建会话恢复，用户已写第二份草稿时不覆盖也不串入附件，清稿后恢复
      const createErr = new Error('Simulated createSession failure before takeover');
      const newSessionEvents: string[] = [];
      const unsubNewSession = subscribePendingInitialDraftReconcile((sid) => {
        newSessionEvents.push(sid);
      });
      queuePendingNewSessionSendFailureRecovery(
        '新建失败正文',
        ['/ws/new-fail.txt'],
        createErr,
      );
      expect(newSessionEvents).toContain('__new_session__');
      expect(consumePendingNewSessionSendFailureRecovery(false)).toBeNull();
      expect(consumePendingNewSessionSendFailureRecovery(true, '新写的第二份草稿')).toBeNull();
      expect(consumePendingNewSessionSendFailureRecovery(true, '', true)).toBeNull();
      expect(consumePendingNewSessionSendFailureRecovery(true, '', false, false)).toBeNull();
      expect(peekPendingNewSessionSendFailureError()).toBe(createErr);
      expect(peekPendingNewSessionSendFailureError()).toBeNull();
      expect(consumePendingNewSessionSendFailureRecovery(true, '', false, true)).toEqual({
        text: '新建失败正文',
        attachmentPaths: ['/ws/new-fail.txt'],
        error: createErr,
        errorNotified: true,
      });
      expect(consumePendingNewSessionSendFailureRecovery(true, '')).toBeNull();

      // FIFO 队列保护：连续两次在旧根卸载后迟到失败，先排队条目不被后者覆盖且按序恢复
      const dualErr1 = new Error('Simulated delayed create fail 1');
      const dualErr2 = new Error('Simulated delayed create fail 2');
      queuePendingNewSessionSendFailureRecovery('排队草稿1', ['/ws/fifo-1.txt'], dualErr1);
      queuePendingNewSessionSendFailureRecovery('排队草稿2', ['/ws/fifo-2.txt'], dualErr2);
      expect(peekPendingNewSessionSendFailureError()).toBe(dualErr1);
      expect(consumePendingNewSessionSendFailureRecovery(true, '')).toEqual({
        text: '排队草稿1',
        attachmentPaths: ['/ws/fifo-1.txt'],
        error: dualErr1,
        errorNotified: true,
      });
      expect(consumePendingNewSessionSendFailureRecovery(true, '')).toEqual({
        text: '排队草稿2',
        attachmentPaths: ['/ws/fifo-2.txt'],
        error: dualErr2,
      });
      expect(consumePendingNewSessionSendFailureRecovery(true, '')).toBeNull();

      // 相同正文双失败隔离 + 两阶段认领/释放/确认提交
      setLiveFullNewSessionDraftSnapshot('');
      const sameErr1 = new Error('Simulated same text fail 1');
      const sameErr2 = new Error('Simulated same text fail 2');
      queuePendingNewSessionSendFailureRecovery('同文', [], sameErr1);
      queuePendingNewSessionSendFailureRecovery('同文', ['/ws/same.txt'], sameErr2);
      expect(consumePendingNewSessionSendFailureRecovery(true, '同文')).toEqual({
        text: '同文',
        attachmentPaths: [],
        error: sameErr1,
      });
      expect(consumePendingNewSessionSendFailureRecovery(true, '同文')).toBeNull();
      const claimToken1 = {};
      const claimedSame2 = claimPendingNewSessionSendFailureRecovery(true, '', false, true, claimToken1);
      expect(claimedSame2).toEqual({
        id: expect.any(Number),
        text: '同文',
        attachmentPaths: ['/ws/same.txt'],
        error: sameErr2,
        claimToken: claimToken1,
      });
      expect(claimPendingNewSessionSendFailureRecovery(true, '同文', false, true, {})).toBeNull();
      expect(
        releasePendingNewSessionSendFailureRecoveryClaim(claimedSame2!.id, claimToken1),
      ).toBe(true);
      const claimToken2 = {};
      const reClaimedSame2 = claimPendingNewSessionSendFailureRecovery(
        true,
        '同文',
        false,
        true,
        claimToken2,
      );
      expect(reClaimedSame2?.attachmentPaths).toEqual(['/ws/same.txt']);
      expect(
        completePendingNewSessionSendFailureRecovery(reClaimedSame2!.id, claimToken2),
      ).toBe(true);
      expect(consumePendingNewSessionSendFailureRecovery(true, '')).toBeNull();

      // 仅附件/配对恢复条目的主动关闭状态在跨重挂释放时保留，不得再次重弹
      const dismissedErr = new Error('Dismissed attachment-only error');
      const dismissedEntryId = queuePendingNewSessionSendFailureRecovery(
        '',
        ['/ws/dismissed-only.txt'],
        dismissedErr,
      );
      const claimDismiss1 = {};
      const claimedDismiss = claimPendingNewSessionSendFailureRecovery(
        true,
        '',
        false,
        true,
        claimDismiss1,
      );
      expect(claimedDismiss?.id).toBe(dismissedEntryId);
      expect(markPendingNewSessionRecoveryErrorDismissed(dismissedEntryId)).toBe(true);
      expect(
        releasePendingNewSessionSendFailureRecoveryClaim(dismissedEntryId, claimDismiss1, true),
      ).toBe(true);
      const claimDismiss2 = {};
      const reClaimedDismiss = claimPendingNewSessionSendFailureRecovery(
        true,
        '',
        false,
        true,
        claimDismiss2,
      );
      expect(reClaimedDismiss?.errorNotified).toBe(true);
      expect(reClaimedDismiss?.errorDismissed).toBe(true);
      expect(completePendingNewSessionSendFailureRecovery(dismissedEntryId, claimDismiss2)).toBe(
        true,
      );

      // 第二份草稿附件按草稿身份校验归属，草稿被改写时自动失效
      setLivePendingNewSessionDraftAttachments(['/ws/draft2-owned.txt'], '草稿2原文');
      expect(
        claimLivePendingNewSessionDraftAttachments(true, true, {}, '被替换的新草稿'),
      ).toBeNull();
      setLivePendingNewSessionDraftAttachments(['/ws/draft2-owned.txt'], '草稿2原文');
      const draft2Claim = {};
      expect(
        claimLivePendingNewSessionDraftAttachments(true, true, draft2Claim, '草稿2原文'),
      ).toEqual(['/ws/draft2-owned.txt']);
      expect(completeLivePendingNewSessionDraftAttachments(draft2Claim)).toBe(true);

      // 已建会话首发失败保留成对 (text, attachmentPaths) 快照并按草稿身份隔离
      const activeFailErr = new Error('Active ensure failed');
      const activeEntryId = queuePendingInitialSendFailureRecovery(
        'sess-owned-1',
        ['/ws/act-1.txt', '/ws/act-2.txt'],
        activeFailErr,
        'req-owned-1',
        { text: '已建会话原稿', matchesSeededDraft: false },
      );
      expect(activeEntryId).not.toBeNull();
      expect(
        claimPendingInitialSendFailureRecovery('sess-owned-1', true, {}, {
          currentDraft: '用户改写稿',
          hasCurrentAttachments: true,
        }),
      ).toBeNull();
      expect(peekPendingInitialSendFailureErrorEntry('sess-owned-1')).toEqual({
        id: activeEntryId,
        error: activeFailErr,
      });
      expect(markPendingInitialRecoveryErrorDismissed('sess-owned-1', activeEntryId!)).toBe(true);
      const actClaim1 = {};
      const claimedOwned1 = claimPendingInitialSendFailureRecovery(
        'sess-owned-1',
        true,
        actClaim1,
        { currentDraft: '', hasCurrentAttachments: false },
      );
      expect(claimedOwned1?.text).toBe('已建会话原稿');
      expect(claimedOwned1?.attachmentPaths).toEqual(['/ws/act-1.txt', '/ws/act-2.txt']);
      expect(claimedOwned1?.errorDismissed).toBe(true);
      expect(
        releasePendingInitialSendFailureRecoveryClaim('sess-owned-1', actClaim1, true),
      ).toBe(true);
      const actClaim2 = {};
      const reclaimedOwned = claimPendingInitialSendFailureRecovery(
        'sess-owned-1',
        true,
        actClaim2,
        { currentDraft: '已建会话原稿', hasCurrentAttachments: false },
      );
      expect(reclaimedOwned?.errorDismissed).toBe(true);
      expect(completePendingInitialSendFailureRecovery('sess-owned-1', actClaim2)).toBe(true);

      // 会话草稿修订号隔离：清空后手动重新输入一模一样的文本不再归属于原首发种子
      expect(getLiveSessionDraftRevision('sess-rev-1')).toBe(0);
      setLivePendingInitialDraftSeed('sess-rev-1', '同文原稿', 'req-rev-1', 0);
      setLiveSessionDraftSnapshot('sess-rev-1', '同文原稿');
      expect(isLivePendingInitialDraftSeedOwned('sess-rev-1', 'req-rev-1', '同文原稿', 0)).toBe(
        true,
      );
      expect(bumpLiveSessionDraftRevision('sess-rev-1')).toBe(1);
      expect(bumpLiveSessionDraftRevision('sess-rev-1')).toBe(2);
      expect(isLivePendingInitialDraftSeedOwned('sess-rev-1', 'req-rev-1', '同文原稿', 2)).toBe(
        false,
      );
      expect(reconcilePendingInitialDraft('sess-rev-1', '同文原稿', true, 'req-rev-1')).toEqual({
        cleared: false,
        nextDraft: '同文原稿',
      });
      expect(getLiveSessionDraftSnapshot('sess-rev-1')).toBe('同文原稿');

      // 三条恢复路径的令牌受控路径同步与显式空列表保留
      setLivePendingNewSessionDraftAttachments(['/ws/d-a.txt', '/ws/d-b.txt'], '草稿同步');
      const dToken1 = {};
      expect(claimLivePendingNewSessionDraftAttachments(true, true, dToken1, '草稿同步')).toEqual([
        '/ws/d-a.txt',
        '/ws/d-b.txt',
      ]);
      expect(syncClaimedLivePendingNewSessionDraftAttachments({}, ['/ws/d-b.txt'])).toBe(false);
      expect(
        syncClaimedLivePendingNewSessionDraftAttachments(dToken1, ['/ws/d-b.txt'], '草稿同步'),
      ).toBe(true);
      expect(releaseLivePendingNewSessionDraftAttachmentsClaim(dToken1, '草稿同步')).toBe(true);
      const dToken2 = {};
      expect(claimLivePendingNewSessionDraftAttachments(true, true, dToken2, '草稿同步')).toEqual([
        '/ws/d-b.txt',
      ]);
      expect(syncClaimedLivePendingNewSessionDraftAttachments(dToken2, [], '草稿同步')).toBe(true);
      expect(releaseLivePendingNewSessionDraftAttachmentsClaim(dToken2, '草稿同步')).toBe(true);
      expect(claimLivePendingNewSessionDraftAttachments(true, true, {}, '草稿同步')).toBeNull();

      setLiveFullNewSessionDraftSnapshot('');
      const nsSyncId = queuePendingNewSessionSendFailureRecovery(
        '失败同步',
        ['/ws/n-a.txt', '/ws/n-b.txt'],
        new Error('sync ns fail'),
      );
      const nsSyncToken = {};
      expect(
        claimPendingNewSessionSendFailureRecovery(true, '失败同步', false, true, nsSyncToken)
          ?.attachmentPaths,
      ).toEqual(['/ws/n-a.txt', '/ws/n-b.txt']);
      expect(
        syncClaimedPendingNewSessionSendFailureRecoveryPaths(nsSyncId, {}, ['/ws/n-b.txt']),
      ).toBe(false);
      expect(
        syncClaimedPendingNewSessionSendFailureRecoveryPaths(nsSyncId, nsSyncToken, ['/ws/n-b.txt']),
      ).toBe(true);
      expect(releasePendingNewSessionSendFailureRecoveryClaim(nsSyncId, nsSyncToken, true)).toBe(
        true,
      );
      const nsSyncToken2 = {};
      const nsReclaimed = claimPendingNewSessionSendFailureRecovery(
        true,
        '失败同步',
        false,
        true,
        nsSyncToken2,
      );
      expect(nsReclaimed?.attachmentPaths).toEqual(['/ws/n-b.txt']);
      expect(syncClaimedPendingNewSessionSendFailureRecoveryPaths(nsSyncId, nsSyncToken2, [])).toBe(
        true,
      );
      expect(releasePendingNewSessionSendFailureRecoveryClaim(nsSyncId, nsSyncToken2, true)).toBe(
        true,
      );
      expect(consumePendingNewSessionSendFailureRecovery(true, '失败同步')).toEqual({
        text: '失败同步',
        attachmentPaths: [],
        error: expect.any(Error),
      });

      queuePendingInitialSendFailureRecovery(
        'sess-sync-init',
        ['/ws/i-a.txt', '/ws/i-b.txt'],
        new Error('sync init fail'),
        'req-sync-init',
        { text: '已建同步', matchesSeededDraft: true, seedDraftRevision: 0 },
      );
      const initSyncTok1 = {};
      expect(
        claimPendingInitialSendFailureRecovery('sess-sync-init', true, initSyncTok1, {
          currentDraft: '已建同步',
          hasCurrentAttachments: false,
          draftRevision: 0,
        })?.attachmentPaths,
      ).toEqual(['/ws/i-a.txt', '/ws/i-b.txt']);
      expect(
        syncClaimedPendingInitialSendFailureRecoveryPaths('sess-sync-init', {}, ['/ws/i-b.txt']),
      ).toBe(false);
      expect(
        syncClaimedPendingInitialSendFailureRecoveryPaths('sess-sync-init', initSyncTok1, [
          '/ws/i-b.txt',
        ]),
      ).toBe(true);
      expect(
        releasePendingInitialSendFailureRecoveryClaim('sess-sync-init', initSyncTok1, true),
      ).toBe(true);
      const initSyncTok2 = {};
      expect(
        claimPendingInitialSendFailureRecovery('sess-sync-init', true, initSyncTok2, {
          currentDraft: '已建同步',
          hasCurrentAttachments: false,
          draftRevision: 0,
        })?.attachmentPaths,
      ).toEqual(['/ws/i-b.txt']);
      expect(
        syncClaimedPendingInitialSendFailureRecoveryPaths('sess-sync-init', initSyncTok2, []),
      ).toBe(true);
      expect(
        releasePendingInitialSendFailureRecoveryClaim('sess-sync-init', initSyncTok2, true),
      ).toBe(true);
      expect(consumePendingInitialSendFailureRecovery('sess-sync-init', true)).toEqual({
        text: '已建同步',
        attachmentPaths: [],
        error: expect.any(Error),
        requestId: 'req-sync-init',
      });

      // 已认领恢复项删附件并改写正文后按令牌同步正文与修订号
      setLivePendingNewSessionDraftAttachments(['/ws/edt-d-a.txt', '/ws/edt-d-b.txt'], '草稿原文');
      const edtDraftTok = {};
      expect(claimLivePendingNewSessionDraftAttachments(true, true, edtDraftTok, '草稿原文')).toEqual([
        '/ws/edt-d-a.txt',
        '/ws/edt-d-b.txt',
      ]);
      expect(syncClaimedLivePendingNewSessionDraftText({}, '被拒绝的修改')).toBe(false);
      expect(syncClaimedLivePendingNewSessionDraftAttachments(edtDraftTok, ['/ws/edt-d-b.txt'])).toBe(
        true,
      );
      expect(syncClaimedLivePendingNewSessionDraftText(edtDraftTok, '草稿改写')).toBe(true);
      expect(releaseLivePendingNewSessionDraftAttachmentsClaim(edtDraftTok, '草稿改写')).toBe(true);
      const edtDraftTok2 = {};
      expect(claimLivePendingNewSessionDraftAttachments(true, true, edtDraftTok2, '草稿改写')).toEqual([
        '/ws/edt-d-b.txt',
      ]);
      expect(completeLivePendingNewSessionDraftAttachments(edtDraftTok2)).toBe(true);

      setLiveFullNewSessionDraftSnapshot('');
      const edtNsId = queuePendingNewSessionSendFailureRecovery(
        '新建原稿',
        ['/ws/edt-n-a.txt', '/ws/edt-n-b.txt'],
        new Error('edit ns fail'),
      );
      const edtNsTok1 = {};
      expect(
        claimPendingNewSessionSendFailureRecovery(true, '新建原稿', false, true, edtNsTok1)
          ?.attachmentPaths,
      ).toEqual(['/ws/edt-n-a.txt', '/ws/edt-n-b.txt']);
      expect(syncClaimedPendingNewSessionSendFailureRecoveryDraft(edtNsId, {}, '越权')).toBe(false);
      expect(
        syncClaimedPendingNewSessionSendFailureRecoveryPaths(edtNsId, edtNsTok1, ['/ws/edt-n-b.txt']),
      ).toBe(true);
      expect(syncClaimedPendingNewSessionSendFailureRecoveryDraft(edtNsId, edtNsTok1, '新建改写')).toBe(
        true,
      );
      setLiveFullNewSessionDraftSnapshot('新建改写');
      expect(releasePendingNewSessionSendFailureRecoveryClaim(edtNsId, edtNsTok1, true)).toBe(true);
      const edtNsTok2 = {};
      expect(
        claimPendingNewSessionSendFailureRecovery(true, '新建改写', false, true, edtNsTok2),
      ).toEqual(
        expect.objectContaining({
          text: '新建改写',
          attachmentPaths: ['/ws/edt-n-b.txt'],
        }),
      );
      expect(completePendingNewSessionSendFailureRecovery(edtNsId, edtNsTok2)).toBe(true);

      queuePendingInitialSendFailureRecovery(
        'sess-edit-sync',
        ['/ws/edt-i-a.txt', '/ws/edt-i-b.txt'],
        new Error('edit init fail'),
        'req-edit-sync',
        { text: '已建原稿', matchesSeededDraft: true, seedDraftRevision: 0 },
      );
      const edtInitTok1 = {};
      expect(
        claimPendingInitialSendFailureRecovery('sess-edit-sync', true, edtInitTok1, {
          currentDraft: '已建原稿',
          hasCurrentAttachments: false,
          draftRevision: 0,
        })?.attachmentPaths,
      ).toEqual(['/ws/edt-i-a.txt', '/ws/edt-i-b.txt']);
      expect(syncClaimedPendingInitialSendFailureRecoveryDraft('sess-edit-sync', {}, '越权', 1)).toBe(
        false,
      );
      expect(
        syncClaimedPendingInitialSendFailureRecoveryPaths('sess-edit-sync', edtInitTok1, [
          '/ws/edt-i-b.txt',
        ]),
      ).toBe(true);
      expect(
        syncClaimedPendingInitialSendFailureRecoveryDraft('sess-edit-sync', edtInitTok1, '已建改写', 1),
      ).toBe(true);
      expect(releasePendingInitialSendFailureRecoveryClaim('sess-edit-sync', edtInitTok1, true)).toBe(
        true,
      );
      const edtInitTok2 = {};
      expect(
        claimPendingInitialSendFailureRecovery('sess-edit-sync', true, edtInitTok2, {
          currentDraft: '已建改写',
          hasCurrentAttachments: false,
          draftRevision: 1,
        }),
      ).toEqual(
        expect.objectContaining({
          text: '已建改写',
          attachmentPaths: ['/ws/edt-i-b.txt'],
        }),
      );
      expect(completePendingInitialSendFailureRecovery('sess-edit-sync', edtInitTok2)).toBe(true);

      unsubNewSession();
    } finally {
      vi.resetModules();
    }
  });

  it('独立工作台根错误边界不读取共享 localStorage 中的主窗新建草稿，主窗口保持正常恢复', async () => {
    const prevWindow = (globalThis as { window?: unknown }).window;
    const localMap = new Map<string, string>([
      [NEW_SESSION_DRAFT_STORAGE_KEY, 'main-window-secret-new-draft'],
    ]);
    (globalThis as { window?: unknown }).window = {
      sessionStorage: {
        getItem: () => null,
        setItem: () => undefined,
        removeItem: () => undefined,
      },
      localStorage: {
        getItem: (k: string) => localMap.get(k) ?? null,
        setItem: (k: string, v: string) => {
          localMap.set(k, v);
        },
        removeItem: (k: string) => {
          localMap.delete(k);
        },
      },
    };
    try {
      const {
        appMod: { resolveRootPendingDraftProvider },
      } = await loadFreshDraftModules();
      expect(readPendingDraftFromStorage(resolveRootPendingDraftProvider(true))).toBeNull();
      expect(readPendingDraftFromStorage(resolveRootPendingDraftProvider(false))).toBe(
        'main-window-secret-new-draft',
      );
    } finally {
      vi.resetModules();
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  });

  it('hasLivePendingInitialDraftSeed 与请求错误受理标记按预期跟踪首发挂起及明确受理结论', async () => {
    try {
      const {
        appMod: {
          hasLivePendingInitialDraftSeed,
          markLivePendingInitialDraftAccepted,
          setLivePendingInitialDraftSeed,
        },
      } = await loadFreshDraftModules();

      expect(hasLivePendingInitialDraftSeed('sess-init-pending-flag')).toBe(false);
      setLivePendingInitialDraftSeed('sess-init-pending-flag', '首发内容', 'req-flag-1', 0);
      expect(hasLivePendingInitialDraftSeed('sess-init-pending-flag')).toBe(true);
      expect(markLivePendingInitialDraftAccepted('sess-init-pending-flag', 'req-flag-1')).toBe(true);
      expect(hasLivePendingInitialDraftSeed('sess-init-pending-flag')).toBe(false);

      const errUnaccepted = new Error('LEASE_CONFLICT');
      const errAccepted = new Error('HTTP_500_MIDSTREAM');
      expect(getComposerSendErrorAcceptance(errUnaccepted)).toBeUndefined();
      markComposerSendErrorAcceptance(errUnaccepted, false);
      markComposerSendErrorAcceptance(errAccepted, true);
      expect(getComposerSendErrorAcceptance(errUnaccepted)).toBe(false);
      expect(getComposerSendErrorAcceptance(errAccepted)).toBe(true);
      markComposerSendErrorAcceptance('non-object-error', false);
      expect(getComposerSendErrorAcceptance('non-object-error')).toBeUndefined();
      expect(getComposerSendErrorAcceptance(null)).toBeUndefined();
    } finally {
      vi.resetModules();
    }
  });
});
