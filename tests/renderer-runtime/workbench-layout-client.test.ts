import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkbenchLayoutSnapshot, WorkbenchTabState } from '../../src/shared/workbench-window';
import { createEmptyWorkbenchLayout } from '../../src/shared/workbench-window';

/**
 * 渲染层布局客户端只做「读写 + 订阅」，真源在主进程。
 * 这里用假桥接验证：写入后缓存被返回快照覆盖、旧 revision 不回退、订阅收到广播。
 */

const bridgeMock = vi.hoisted(() => {
  const listeners = new Set<(snapshot: WorkbenchLayoutSnapshot) => void>();
  const emptySnapshot = (): WorkbenchLayoutSnapshot => ({
    revision: 0,
    mainBounds: null,
    main: {
      sessionId: null,
      open: false,
      fullscreen: false,
      split: false,
      activePrimaryTabId: null,
      activeSecondaryTabId: null,
      tabs: [],
    },
    detached: [],
  });
  const state = { snapshot: emptySnapshot() };
  return {
    state,
    listeners,
    emptySnapshot,
    bridge: {
      workbenchLayoutGet: vi.fn(async () => state.snapshot),
      workbenchLayoutGetWindowInfo: vi.fn(async () => ({
        windowId: 'main',
        role: 'main' as const,
        tabId: null,
        sessionId: null,
      })),
      workbenchLayoutPatchMain: vi.fn(async () => state.snapshot),
      workbenchLayoutAddTab: vi.fn(async () => state.snapshot),
      workbenchLayoutCloseTab: vi.fn(async () => state.snapshot),
      workbenchLayoutSelectTab: vi.fn(async () => state.snapshot),
      workbenchLayoutSetTabDirty: vi.fn(async () => state.snapshot),
      workbenchLayoutSetTabPty: vi.fn(async () => state.snapshot),
      workbenchLayoutDetachTab: vi.fn(async () => state.snapshot),
      workbenchLayoutReattach: vi.fn(async () => state.snapshot),
      workbenchLayoutFocusMain: vi.fn(async () => state.snapshot),
      onWorkbenchLayout: vi.fn((listener: (snapshot: WorkbenchLayoutSnapshot) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      }),
    },
    reset() {
      listeners.clear();
      state.snapshot = emptySnapshot();
    },
  };
});

vi.mock('../../src/renderer/src/services/host-bridge', () => ({
  getBridgeOrNull: () => bridgeMock.bridge,
}));

const client = await import('../../src/renderer/src/services/workbench-layout-client');

function tab(overrides: Partial<WorkbenchTabState> = {}): WorkbenchTabState {
  return {
    id: 'tab_term_1',
    kind: 'terminal',
    title: '终端',
    pane: 'primary',
    selectedFilePath: null,
    selectedTurnId: null,
    sessionId: null,
    ptyId: null,
    dirty: false,
    detachedWindowId: null,
    ...overrides,
  };
}

function snapshotWith(revision: number, tabs: WorkbenchTabState[]): WorkbenchLayoutSnapshot {
  const base = createEmptyWorkbenchLayout();
  return {
    ...base,
    revision,
    main: { ...base.main, open: true, tabs, activePrimaryTabId: tabs[0]?.id ?? null },
  };
}

describe('工作台布局客户端（渲染层不存真源）', () => {
  beforeEach(() => {
    bridgeMock.reset();
    client.__resetWorkbenchLayoutForTests();
  });

  it('初始化时拉一次全量并拿到本窗口身份', async () => {
    bridgeMock.state.snapshot = snapshotWith(3, [tab()]);
    await client.initWorkbenchLayout();
    expect(client.getLayoutSnapshot().revision).toBe(3);
    expect(client.getLayoutSnapshot().main.tabs).toHaveLength(1);
    expect(client.getWindowInfo()?.role).toBe('main');
    expect(client.getDetachedTabId()).toBeNull();
  });

  it('广播到达时覆盖缓存，旧 revision 被丢弃', async () => {
    bridgeMock.state.snapshot = snapshotWith(1, [tab()]);
    await client.initWorkbenchLayout();

    const seen: number[] = [];
    const unsubscribe = client.subscribeWorkbenchLayout((next) => seen.push(next.revision));

    bridgeMock.listeners.forEach((listener) => listener(snapshotWith(5, [tab({ title: '终端 A' })])));
    // 乱序旧快照不得回退状态
    bridgeMock.listeners.forEach((listener) => listener(snapshotWith(2, [])));

    expect(client.getLayoutSnapshot().revision).toBe(5);
    expect(client.getLayoutSnapshot().main.tabs[0]?.title).toBe('终端 A');
    expect(seen.at(-1)).toBe(5);
    unsubscribe();
  });

  it('写入返回的快照立即成为本地缓存（不等广播）', async () => {
    bridgeMock.state.snapshot = snapshotWith(1, [tab()]);
    await client.initWorkbenchLayout();

    const next = snapshotWith(9, [tab({ dirty: true })]);
    bridgeMock.state.snapshot = next;
    const result = await client.setTabDirty('tab_term_1', true);

    expect(bridgeMock.bridge.workbenchLayoutSetTabDirty).toHaveBeenCalledWith('tab_term_1', true);
    expect(result.revision).toBe(9);
    expect(client.findTab('tab_term_1')?.dirty).toBe(true);
  });

  it('拖出与回嵌走同一份布局入口', async () => {
    bridgeMock.state.snapshot = snapshotWith(1, [tab()]);
    await client.initWorkbenchLayout();

    bridgeMock.state.snapshot = snapshotWith(
      2,
      [tab({ detachedWindowId: 'win_abc12345' })],
    );
    await client.detachTab({ tabId: 'tab_term_1', sessionId: 'session_1', bounds: null });
    expect(bridgeMock.bridge.workbenchLayoutDetachTab).toHaveBeenCalledWith({
      tabId: 'tab_term_1',
      sessionId: 'session_1',
      bounds: null,
    });

    bridgeMock.state.snapshot = snapshotWith(3, [tab()]);
    await client.reattach('win_abc12345');
    expect(bridgeMock.bridge.workbenchLayoutReattach).toHaveBeenCalledWith('win_abc12345');
    expect(client.findTab('tab_term_1')?.detachedWindowId).toBeNull();
  });

  it('宿主未提供多窗能力时保持空布局，不抛错', async () => {
    const original = bridgeMock.bridge.workbenchLayoutGet;
    // @ts-expect-error 故意模拟旧宿主
    bridgeMock.bridge.workbenchLayoutGet = undefined;
    try {
      client.__resetWorkbenchLayoutForTests();
      await client.initWorkbenchLayout();
      expect(client.hasWorkbenchLayoutHost()).toBe(false);
      expect(client.getLayoutSnapshot().main.tabs).toHaveLength(0);
    } finally {
      bridgeMock.bridge.workbenchLayoutGet = original;
    }
  });
});
