import React from 'react';
import { renderToString } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  browserFixture, extractNodeText, FakeBrowserEnv, findElements, mountReactTree,
} from './plan18-stage2-ui-harness';
import { createEmptyWorkbenchLayout } from '../../src/shared/workbench-window';
import { DetachedWorkbenchWindow } from '../../src/renderer/src/components/workbench/DetachedWorkbenchWindow';
import { __resetWorkbenchLayoutForTests } from '../../src/renderer/src/services/workbench-layout-client';
import { getLocale, setActiveLocale, t } from '../../src/shared/i18n/index.js';
import type { Session } from '../../src/shared/contracts';
import { createEmptyDetail } from '../../src/renderer/src/services/app-session-helpers';
import { SafeTextRenderer } from '../../src/renderer/src/components/common/SafeTextRenderer';
import { ToastProvider } from '../../src/renderer/src/components/ui/Toast';
import { SideConversationPanel } from '../../src/renderer/src/components/chat/SideConversationPanel';
import { DetachedConversationWindow } from '../../src/renderer/src/components/chat/DetachedConversationWindow';
import { openDetachedChatFile, useWorkbenchActions } from '../../src/renderer/src/hooks/useWorkbenchActions';
import type * as RevealStoreModule from '../../src/renderer/src/components/workbench/editor-reveal-store';
import {
  clearPendingEditorReveal,
  consumePendingEditorReveal,
  peekPendingEditorReveal,
  setPendingEditorReveal,
} from '../../src/renderer/src/components/workbench/editor-reveal-store';

const initialLocale = getLocale();
const mounted: ReturnType<typeof mountReactTree>[] = [];

function mount(node: React.ReactElement) {
  const view = mountReactTree(node);
  mounted.push(view);
  return view;
}

afterEach(() => {
  for (const view of mounted.splice(0)) view.unmount();
  __resetWorkbenchLayoutForTests();
  clearPendingEditorReveal();
  setActiveLocale(initialLocale);
  vi.unstubAllGlobals();
});

const targetPath = 'src/entry.ts';
const canonical = 'F:/branch/src/entry.ts';
const reference = targetPath + '#L12-L18';
const input = { targetPath, sessionId: 'branch' };

function desktop(search = '') {
  const bridge = {
    workbenchResolveFile: vi.fn(async () => ({
      path: canonical, relativePath: targetPath, isDirectory: false,
    })),
    workbenchRevealInFolder: vi.fn(async () => ({ revealed: true })),
    workbenchOpenExternalPath: vi.fn(async () => ({ opened: true })),
    copyText: vi.fn(async (_text: string) => undefined),
    workbenchLayoutGet: vi.fn(async () => null),
    workbenchLayoutAddTab: vi.fn(async (_tab: unknown) => undefined),
    workbenchLayoutFocusMain: vi.fn(async () => undefined),
  };
  browserFixture.activeEnv = new FakeBrowserEnv(bridge, search);
  return bridge;
}

function clickPill(view: ReturnType<typeof mountReactTree>) {
  const triggers = findElements(view.tree, node => node.type === 'button' && !!node.props.onContextMenu);
  expect(triggers).toHaveLength(1);
  (triggers[0]!.props.onClick as () => void)();
}

function openMenu(view: ReturnType<typeof mountReactTree>) {
  const [trigger] = findElements(view.tree, node => node.type === 'button' && !!node.props.onContextMenu);
  expect(trigger).toBeDefined();
  (trigger!.props.onContextMenu as (event: object) => void)({});
  view.flush();
  const items = findElements(view.tree, node => node.props.role === 'menuitem');
  expect(items).toHaveLength(4);
  return items;
}

async function select(view: ReturnType<typeof mountReactTree>, index: number) {
  const items = openMenu(view);
  (items[index]!.props.onClick as () => void)();
  await view.settle();
  expect(findElements(view.tree, node => node.props.role === 'menuitem')).toHaveLength(0);
}

describe('文件引用胶囊', () => {
  it('裸路径和行内代码都用原生按钮、装饰图标及主题令牌', () => {
    const text = reference + ' ' + String.fromCharCode(96) + 'README.md' + String.fromCharCode(96);
    const html = renderToString(<SafeTextRenderer text={text} onOpenWorkspaceFile={vi.fn()} />);
    const buttons = html.match(/<button\b.*?<\/button>/g) ?? [];
    expect(buttons).toHaveLength(2);
    for (const button of buttons) {
      expect(button).toContain('type="button"');
      expect(button).toMatch(/<svg\b[^>]*aria-hidden="true"/);
      expect(button).toContain('h-3 w-3 shrink-0');
      expect(button).toContain('inline-flex');
      expect(button).toContain('break-words');
      for (const name of ['accent', 'bg-subtle', 'border-hairline', 'bg-hover', 'border-strong', 'radius-tag']) {
        expect(button).toContain('var(--' + name + ')');
      }
      expect(button).not.toMatch(/#[a-f\d]{3,8}\b|dark:|(?:blue|sky)-\d+|break-all|tabindex="-1"/i);
    }
    expect(buttons[0]).toContain(reference);
    expect(buttons[1]).toContain('README.md');
  });

  it.each([
    ['zh-CN', ['复制绝对路径', '复制相对路径', '在资源管理器中显示', '用系统默认程序打开']],
    ['en-US', ['Copy absolute path', 'Copy relative path', 'Reveal in File Explorer', 'Open in default app']],
  ] as const)('右键展示四项动作，左键保留起止行 %s', (locale, labels) => {
    setActiveLocale(locale);
    const bridge = desktop();
    const open = vi.fn();
    const view = mount(<SafeTextRenderer text={reference} sessionId="branch" onOpenWorkspaceFile={open} />);
    clickPill(view);
    expect(open).toHaveBeenCalledExactlyOnceWith(targetPath, 12, undefined, 18);
    expect(openMenu(view).map(item => extractNodeText(item))).toEqual(labels);
    expect(open).toHaveBeenCalledTimes(1);
    expect(bridge.workbenchResolveFile).not.toHaveBeenCalled();
  });

  it('每次复制重新解析，以宿主的规范路径和相对路径为准', async () => {
    setActiveLocale('zh-CN');
    const bridge = desktop();
    const open = vi.fn();
    const view = mount(<SafeTextRenderer text={reference} sessionId="branch" onOpenWorkspaceFile={open} />);
    await select(view, 0);
    expect(bridge.workbenchResolveFile).toHaveBeenCalledExactlyOnceWith(input);
    expect(bridge.copyText).toHaveBeenCalledExactlyOnceWith(canonical);
    expect(extractNodeText(view.tree)).toContain('路径已复制');
    bridge.workbenchResolveFile.mockResolvedValueOnce({
      path: 'F:/branch/源文件/main.ts', relativePath: '源文件/main.ts', isDirectory: false,
    });
    await select(view, 1);
    expect(bridge.workbenchResolveFile).toHaveBeenNthCalledWith(2, input);
    expect(bridge.copyText).toHaveBeenNthCalledWith(2, '源文件/main.ts');
    await select(view, 2);
    expect(bridge.workbenchRevealInFolder).toHaveBeenCalledExactlyOnceWith(input);
    await select(view, 3);
    expect(bridge.workbenchOpenExternalPath).toHaveBeenCalledExactlyOnceWith(input);
    expect(open).not.toHaveBeenCalled();
  });

  it('无 Toast 容器时显示错误，剪贴板失败后不保留成功提示', async () => {
    setActiveLocale('zh-CN');
    const bridge = desktop();
    const view = mount(<SafeTextRenderer text={reference} sessionId="branch" onOpenWorkspaceFile={vi.fn()} />);
    await select(view, 0);
    expect(extractNodeText(view.tree)).toContain('路径已复制');
    bridge.copyText.mockRejectedValueOnce(new Error('denied'));
    await select(view, 1);
    expect(extractNodeText(view.tree)).toContain('剪贴板不可用');
    expect(extractNodeText(view.tree)).not.toContain('路径已复制');
    bridge.workbenchResolveFile.mockRejectedValueOnce(new Error('文件不存在'));
    await select(view, 0);
    expect(extractNodeText(view.tree)).toContain('文件不存在');
    expect(bridge.copyText).toHaveBeenCalledTimes(2);
    bridge.workbenchRevealInFolder.mockRejectedValueOnce(new Error('无法显示位置'));
    await select(view, 2);
    expect(extractNodeText(view.tree)).toContain('无法显示位置');
    bridge.workbenchOpenExternalPath.mockRejectedValueOnce(new Error('系统拒绝打开'));
    await select(view, 3);
    expect(extractNodeText(view.tree)).toContain('系统拒绝打开');
  });

  it('切换会话后菜单只使用新归属和新错误处理器', async () => {
    const bridge = desktop();
    const oldError = vi.fn();
    const newError = vi.fn();
    const open = vi.fn();
    const view = mount(<SafeTextRenderer text={reference} sessionId="main" onOpenWorkspaceFile={open} onFileRefError={oldError} />);
    view.update(<SafeTextRenderer text={reference} sessionId="branch" onOpenWorkspaceFile={open} onFileRefError={newError} />);
    const denied = new Error('受保护路径');
    bridge.workbenchOpenExternalPath.mockRejectedValueOnce(denied);
    await select(view, 3);
    expect(bridge.workbenchOpenExternalPath).toHaveBeenCalledExactlyOnceWith(input);
    expect(newError).toHaveBeenCalledExactlyOnceWith(denied);
    expect(oldError).not.toHaveBeenCalled();
  });

  it('无桥接时给出可见错误，无会话时不提供菜单', async () => {
    browserFixture.activeEnv = new FakeBrowserEnv();
    const view = mount(<SafeTextRenderer text={reference} sessionId="branch" onOpenWorkspaceFile={vi.fn()} />);
    await select(view, 0);
    expect(findElements(view.tree, node => node.props.role === 'alert')).toHaveLength(1);
    view.update(<SafeTextRenderer text={reference} onOpenWorkspaceFile={vi.fn()} />);
    expect(findElements(view.tree, node => !!node.props.onContextMenu)).toHaveLength(0);
  });
});

function session(id: string, parentSessionId: string | null = null): Session {
  return {
    id, parentSessionId, kind: parentSessionId ? 'side' : 'main',
    projectId: null, title: id, workspaceRoot: 'F:/' + id,
    status: 'idle', permissionMode: 'ask', activeTurnId: null,
    draftText: '', draftUpdatedAt: null, providerId: null, modelId: null,
    workMode: 'chat', archivedAt: null, pinnedAt: null, starredAt: null,
    sectionId: null, deletedAt: null, createdAt: '', updatedAt: '',
  };
}

function withMessage(owner: Session, role: 'assistant' | 'user' = 'assistant', content = reference) {
  const detail = createEmptyDetail(owner);
  const createdAt = '2026-12-24T00:00:00.000Z';
  detail.turns.push({
    id: 'turn', sessionId: owner.id, seq: 1, status: 'completed', providerId: 'test',
    modelId: 'test', startedAt: createdAt, endedAt: createdAt, error: null,
  });
  detail.messages.push({
    id: 'msg', sessionId: owner.id, turnId: 'turn', seq: 1, role,
    content, reasoning: null, reasoningVisible: false, toolCallId: null,
    toolName: null, status: 'completed', createdAt, updatedAt: createdAt,
  });
  return detail;
}

function mountChat(side = false) {
  const activeSessionIdRef = { current: 'main' };
  const main = session('main');
  const activeDetailRef = { current: createEmptyDetail(main) };
  function Chat() {
    const [error, setHostError] = React.useState<unknown>(null);
    const { handleOpenWorkspaceFileFromChat: open } = useWorkbenchActions({
      activeSessionIdRef, activeDetailRef, activeWorkspaceRoot: main.workspaceRoot,
      workbenchTabsRef: { current: [] }, workbenchOpen: false, workbenchTabs: [],
      workbenchSplit: false, toast: null, setHostError,
    });
    return (
      <>
        {error instanceof Error && <span role="alert">{error.message}</span>}
        {side ? (
          <SideConversationPanel
            parentSession={main} embedded providers={[]} modelMetadata={[]} modelReference={null}
            initialProviderId={null} initialModelId={null} initialReasoningEffort={null}
            reasoningSliderEffect="minimal" reducedMotion viewportWidth={1280}
            onOpenProviderSettings={vi.fn()} onOpenFileDiff={vi.fn()} onRequestClose={vi.fn()}
            onOpenWorkspaceFile={open} onFileRefError={setHostError}
          />
        ) : (
          <SafeTextRenderer text={reference} sessionId={main.id}
            onOpenWorkspaceFile={(file, line, column, end) => open(file, line, column, end, main.id)}
          />
        )}
      </>
    );
  }
  return { view: mount(<Chat />), activeSessionIdRef };
}

describe('会话归属和编辑器打开顺序', () => {
  it('点击缺失文件显示宿主错误，且无页签或定位副作用', async () => {
    const bridge = desktop();
    bridge.workbenchResolveFile.mockRejectedValueOnce(new Error('找不到 entry.ts'));
    const { view } = mountChat();
    clickPill(view);
    await view.settle();
    expect(bridge.workbenchResolveFile).toHaveBeenCalledExactlyOnceWith({ targetPath, sessionId: 'main' });
    expect(extractNodeText(view.tree)).toContain('找不到 entry.ts');
    expect(bridge.workbenchLayoutAddTab).not.toHaveBeenCalled();
    expect(bridge.workbenchRevealInFolder).not.toHaveBeenCalled();
    expect(peekPendingEditorReveal('main', targetPath)).toBeNull();
    expect(browserFixture.activeEnv?.dispatchedEvents.some(e => e.type === 'jsll:editor-reveal-line')).toBe(false);
  });

  it('已发出的主窗请求在切换会话后仍打开原会话的规范路径', async () => {
    const bridge = desktop();
    const { view, activeSessionIdRef } = mountChat();
    clickPill(view);
    activeSessionIdRef.current = 'other';
    await view.settle();
    expect(bridge.workbenchLayoutAddTab).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      sessionId: 'main', selectedFilePath: canonical, kind: 'editor', pane: 'primary',
    }));
    expect(peekPendingEditorReveal('other', canonical)).toBeNull();
    expect(consumePendingEditorReveal('main', canonical)).toMatchObject({ line: 12, endLine: 18 });
  });

  it('目录只显示位置，不打开编辑器', async () => {
    const bridge = desktop();
    bridge.workbenchResolveFile.mockResolvedValueOnce({ path: canonical, relativePath: targetPath, isDirectory: true });
    const { view } = mountChat();
    clickPill(view);
    await view.settle();
    expect(bridge.workbenchRevealInFolder).toHaveBeenCalledExactlyOnceWith({ sessionId: 'main', targetPath: canonical });
    expect(bridge.workbenchLayoutAddTab).not.toHaveBeenCalled();
    expect(peekPendingEditorReveal('main', canonical)).toBeNull();
  });

  it('支线时间线按加载的 detail 绑定，点击前主窗切换不改变归属', async () => {
    const bridge = desktop();
    const branch = session('branch', 'main');
    Object.assign(bridge, {
      listSideSessions: async () => [branch],
      getSession: async () => withMessage(branch),
      listSessions: async () => [session('main'), branch],
    });
    const { view, activeSessionIdRef } = mountChat(true);
    await view.settle();
    activeSessionIdRef.current = 'other';
    clickPill(view);
    await view.settle();
    expect(bridge.workbenchResolveFile).toHaveBeenCalledExactlyOnceWith(input);
    expect(bridge.workbenchLayoutAddTab).toHaveBeenCalledWith(expect.objectContaining({
      selectedFilePath: canonical, sessionId: branch.id,
    }));
    expect(consumePendingEditorReveal(branch.id, canonical)).toMatchObject({ line: 12, endLine: 18 });
    await select(view, 2);
    expect(bridge.workbenchRevealInFolder).toHaveBeenCalledExactlyOnceWith(input);
  });

  it('独立对话窗加载自身会话，打开编辑器后聚焦主窗', async () => {
    const bridge = desktop();
    const owner = session('detached');
    Object.assign(bridge, {
      workbenchLayoutGetWindowInfo: async () => ({ role: 'detached', sessionId: owner.id, windowId: 'w' }),
      getSession: async () => withMessage(owner),
      listProviderConfigs: async () => [],
      listSessions: async () => [owner],
    });
    const view = mount(<DetachedConversationWindow />);
    await view.settle();
    clickPill(view);
    await view.settle();
    expect(bridge.workbenchResolveFile).toHaveBeenCalledExactlyOnceWith({ targetPath, sessionId: owner.id });
    expect(bridge.workbenchLayoutAddTab).toHaveBeenCalledExactlyOnceWith({
      kind: 'editor', title: 'entry.ts', pane: 'primary', sessionId: owner.id,
      selectedFilePath: canonical, reuse: 'kind',
    });
    expect(bridge.workbenchLayoutFocusMain).toHaveBeenCalledTimes(1);
    expect(bridge.workbenchLayoutAddTab).toHaveBeenCalledBefore(bridge.workbenchLayoutFocusMain);
    expect(consumePendingEditorReveal(owner.id, canonical)).toMatchObject({ line: 12, endLine: 18 });
  });

  it('独立工作台从父会话网址进入，支线点击只交给支线编辑器', async () => {
    const bridge = desktop('?jsllWindow=detached&tabId=chat&sessionId=main&windowId=w');
    const main = session('main');
    const branch = session('branch', main.id);
    const snapshot = createEmptyWorkbenchLayout();
    snapshot.revision = 1;
    snapshot.main.tabs.push({
      id: 'chat', kind: 'side-chat', title: '支线', pane: 'primary',
      sessionId: main.id, selectedFilePath: null, selectedTurnId: null,
      selectedPluginId: null, selectedSlotId: null, ptyId: null, dirty: false,
      detachedWindowId: 'w',
    });
    Object.assign(bridge, {
      workbenchLayoutGet: async () => snapshot,
      onWorkbenchLayout: () => () => undefined,
      workbenchLayoutGetWindowInfo: async () => ({ role: 'detached', tabId: 'chat', windowId: 'w' }),
      listSideSessions: async () => [branch],
      getSession: async (id: string) => id === main.id ? createEmptyDetail(main) : withMessage(branch),
      listSessions: async () => [main, branch],
    });
    const view = mount(<DetachedWorkbenchWindow />);
    await view.settle();
    clickPill(view);
    await view.settle();
    expect(bridge.workbenchResolveFile).toHaveBeenCalledExactlyOnceWith(input);
    expect(bridge.workbenchLayoutAddTab).toHaveBeenCalledExactlyOnceWith({
      sessionId: branch.id, selectedFilePath: canonical, kind: 'editor',
      title: 'entry.ts', pane: 'primary', reuse: 'kind',
    });
    expect(bridge.workbenchLayoutFocusMain).toHaveBeenCalledTimes(1);
    expect(bridge.workbenchLayoutAddTab).toHaveBeenCalledBefore(bridge.workbenchLayoutFocusMain);
    expect(peekPendingEditorReveal(main.id, canonical)).toBeNull();
    expect(consumePendingEditorReveal(branch.id, canonical)).toMatchObject({ line: 12, endLine: 18 });
    bridge.workbenchResolveFile.mockRejectedValueOnce(new Error('文件已移动'));
    clickPill(view);
    await view.settle();
    expect(extractNodeText(view.tree)).toContain('文件已移动');
    expect(bridge.workbenchLayoutAddTab).toHaveBeenCalledTimes(1);
    expect(bridge.workbenchLayoutFocusMain).toHaveBeenCalledTimes(1);
    expect(peekPendingEditorReveal(branch.id, canonical)).toBeNull();
  });

  it('没有解析能力时沿用当前主会话目录拼接', async () => {
    const bridge = desktop();
    Reflect.deleteProperty(bridge, 'workbenchResolveFile');
    const { view } = mountChat();
    clickPill(view);
    await view.settle();
    expect(bridge.workbenchLayoutAddTab).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      sessionId: 'main', selectedFilePath: 'F:/main/src/entry.ts',
    }));
    expect(consumePendingEditorReveal('main', 'F:/main/src/entry.ts')).toMatchObject({ line: 12, endLine: 18 });
  });

  it('支线在旧桥接环境里不能拼接主会话工作目录', async () => {
    const bridge = desktop();
    Reflect.deleteProperty(bridge, 'workbenchResolveFile');
    const branch = session('branch', 'main');
    Object.assign(bridge, {
      listSideSessions: async () => [branch],
      getSession: async () => withMessage(branch),
      listSessions: async () => [session('main'), branch],
    });
    const { view } = mountChat(true);
    await view.settle();
    clickPill(view);
    await view.settle();
    expect(bridge.workbenchLayoutAddTab).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      sessionId: branch.id, selectedFilePath: targetPath,
    }));
    expect(peekPendingEditorReveal('main', targetPath)).toBeNull();
  });

  it('独立会话打开目录时只显示真实目录，不写定位也不聚焦', async () => {
    const bridge = desktop();
    bridge.workbenchResolveFile.mockResolvedValueOnce({
      path: 'F:/branch/docs', relativePath: 'docs', isDirectory: true,
    });
    await openDetachedChatFile('branch', 'docs', 1);
    expect(bridge.workbenchRevealInFolder).toHaveBeenCalledExactlyOnceWith({
      sessionId: 'branch', targetPath: 'F:/branch/docs',
    });
    expect(bridge.workbenchLayoutAddTab).not.toHaveBeenCalled();
    expect(bridge.workbenchLayoutFocusMain).not.toHaveBeenCalled();
    expect(peekPendingEditorReveal('branch', 'F:/branch/docs')).toBeNull();
  });

  it('独立工作台用支线会话添加页签，解析失败时不聚焦', async () => {
    const bridge = desktop();
    const layout = { addTab: vi.fn(), focusMain: vi.fn() };
    await openDetachedChatFile('branch', targetPath, 9, 4, 12, layout);
    expect(bridge.workbenchResolveFile).toHaveBeenCalledExactlyOnceWith(input);
    expect(layout.addTab).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      sessionId: 'branch', selectedFilePath: canonical, reuse: 'kind',
    }));
    expect(layout.addTab).toHaveBeenCalledBefore(layout.focusMain);
    expect(consumePendingEditorReveal('branch', canonical)).toMatchObject({ line: 9, column: 4, endLine: 12 });
    bridge.workbenchResolveFile.mockRejectedValueOnce(new Error('拒绝跨区'));
    await expect(openDetachedChatFile('branch', targetPath, 3, 1, 4, layout)).rejects.toThrow('拒绝跨区');
    expect(layout.addTab).toHaveBeenCalledTimes(1);
    expect(layout.focusMain).toHaveBeenCalledTimes(1);
    expect(peekPendingEditorReveal('branch', canonical)).toBeNull();
  });
});

type RevealModule = typeof RevealStoreModule;

class FakeWindowBus {
  private listeners = new Map<string, Set<(ev: unknown) => void>>();
  addEventListener(type: string, fn: (ev: unknown) => void) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(fn);
  }
  removeEventListener(type: string, fn: (ev: unknown) => void) {
    this.listeners.get(type)?.delete(fn);
  }
  dispatchEvent(ev: { type: string }) {
    for (const fn of [...(this.listeners.get(ev.type) ?? [])]) fn(ev);
    return true;
  }
}

function withWindow<T>(win: unknown, fn: () => T): T {
  const prev = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = win;
  try {
    return fn();
  } finally {
    (globalThis as { window?: unknown }).window = prev;
  }
}

async function withWindowAsync<T>(win: unknown, fn: () => Promise<T>): Promise<T> {
  const prev = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = win;
  try {
    return await fn();
  } finally {
    (globalThis as { window?: unknown }).window = prev;
  }
}

class FakeChannel {
  static instances: FakeChannel[] = [];
  static sentHistory: Array<{ from: FakeChannel; data: Record<string, unknown> }> = [];
  readonly win: FakeWindowBus;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  closed = false;

  constructor(public name: string) {
    this.win = (globalThis as unknown as { window: FakeWindowBus }).window;
    FakeChannel.instances.push(this);
  }

  postMessage(data: Record<string, unknown>) {
    if (this.closed) throw new Error('InvalidStateError: closed BroadcastChannel');
    FakeChannel.sentHistory.push({ from: this, data });
    // 遵循 BroadcastChannel 规范：只投递给同名其他实例，不投递给发送者自身。
    for (const inst of FakeChannel.instances) {
      if (inst !== this && !inst.closed && inst.name === this.name) {
        withWindow(inst.win, () => inst.onmessage?.({ data }));
      }
    }
  }

  close() {
    this.closed = true;
  }

  static cleanup() {
    for (const inst of FakeChannel.instances) {
      inst.onmessage = null;
      inst.close();
    }
    FakeChannel.instances = [];
    FakeChannel.sentHistory = [];
  }
}

async function importFreshRevealStore(): Promise<RevealModule> {
  vi.resetModules();
  return import('../../src/renderer/src/components/workbench/editor-reveal-store');
}

describe('跨窗定位广播安全、生命周期与隔离', () => {
  afterEach(() => {
    FakeChannel.cleanup();
    vi.restoreAllMocks();
  });

  async function withEnv(run: (env: FakeBrowserEnv) => Promise<void>, stubChannel: boolean = true) {
    const env = new FakeBrowserEnv();
    try {
      if (stubChannel) vi.stubGlobal('BroadcastChannel', FakeChannel);
      else vi.stubGlobal('BroadcastChannel', undefined);
      await run(env);
    } finally {
      FakeChannel.cleanup();
      env.restore();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  }

  it('两窗互通按会话、路径与 nonce 消费，各窗事件总线独立且不回发', async () => {
    await withEnv(async () => {
      const busS = new FakeWindowBus();
      const busR = new FakeWindowBus();
      const sender = await withWindowAsync(busS, () => importFreshRevealStore());
      const receiver = await withWindowAsync(busR, () => importFreshRevealStore());
      expect(FakeChannel.instances).toHaveLength(2);
      const senderListener = vi.fn();
      const receiverListener = vi.fn();
      const offS = withWindow(busS, () => sender.subscribePendingEditorReveal(senderListener));
      const offR = withWindow(busR, () => receiver.subscribePendingEditorReveal(receiverListener));
      try {
        const entry = withWindow(busS, () => sender.setPendingEditorReveal({
          sessionId: 'branch', path: canonical, line: 5, endLine: 8, column: 2,
        }));
        withWindow(busS, () => sender.setPendingEditorReveal({ sessionId: 'main', path: canonical, line: 100 }));
        // 前提校准：广播跨模块到达接收窗口，同一路径两个会话各自独立共存；各窗只收到本窗事件总线派发。
        expect(receiver.peekPendingEditorReveal('branch', canonical)?.line).toBe(5);
        expect(receiver.peekPendingEditorReveal('main', canonical)?.line).toBe(100);
        expect(senderListener).toHaveBeenCalledTimes(2);
        expect(receiverListener).toHaveBeenCalledTimes(2);
        expect(receiver.consumePendingEditorReveal('wrong', canonical)).toBeNull();
        expect(receiver.consumePendingEditorReveal(null, canonical)).toBeNull();
        expect(receiver.consumePendingEditorReveal('branch', canonical, entry.nonce + 1)).toBeNull();
        expect(receiver.consumePendingEditorReveal('branch', canonical, entry.nonce)).toEqual(entry);
        expect(receiver.peekPendingEditorReveal('branch', canonical)).toBeNull();
        expect(receiver.consumePendingEditorReveal('main', canonical)?.line).toBe(100);
        expect(senderListener).toHaveBeenCalledTimes(2);
        expect(receiverListener).toHaveBeenCalledTimes(2);
      } finally {
        withWindow(busS, offS);
        withWindow(busR, offR);
      }
    });
  });

  it('sourceId 自发自收回环被忽略，不重复触发本地编辑器事件', async () => {
    await withEnv(async () => {
      const busS = new FakeWindowBus();
      const sender = await withWindowAsync(busS, () => importFreshRevealStore());
      const listener = vi.fn();
      const unsubscribe = withWindow(busS, () => sender.subscribePendingEditorReveal(listener));
      try {
        withWindow(busS, () => sender.setPendingEditorReveal({ sessionId: 'branch', path: canonical, line: 7, column: 1 }));
        expect(listener).toHaveBeenCalledTimes(1);
        expect(FakeChannel.sentHistory).toHaveLength(1);
        const loopback = FakeChannel.sentHistory[0]!.data;
        expect(typeof loopback.sourceId).toBe('string');
        // 把发送方刚发出的原包回投给它自己的 onmessage（原生 BC 不自投递，故须定向构造回环）。
        withWindow(busS, () => FakeChannel.instances[0]!.onmessage?.({ data: loopback }));
        expect(listener).toHaveBeenCalledTimes(1);
        expect(sender.peekPendingEditorReveal('branch', canonical)?.line).toBe(7);
      } finally {
        withWindow(busS, unsubscribe);
      }
    });
  });

  it('异常载荷、未来或超 TTL 时间戳及更旧消息一律丢弃，TTL 过期不消费', async () => {
    await withEnv(async () => {
      const busR = new FakeWindowBus();
      const receiver = await withWindowAsync(busR, () => importFreshRevealStore());
      const listener = vi.fn();
      const unsubscribe = withWindow(busR, () => receiver.subscribePendingEditorReveal(listener));
      const inst = FakeChannel.instances[0]!;
      const base = Date.now();
      const valid = {
        sourceId: 'remote-window', nonce: 40, sessionId: 'branch', path: canonical,
        line: 10, endLine: 12, column: 2, createdAt: base,
      };
      try {
        withWindow(busR, () => inst.onmessage?.({ data: valid }));
        expect(receiver.peekPendingEditorReveal('branch', canonical)?.line).toBe(10);
        const invalidPayloads: unknown[] = [
          null, undefined, 42, 'bad', {},
          { ...valid, sourceId: undefined },
          { ...valid, sourceId: 123 },
          { ...valid, sessionId: '' },
          { ...valid, sessionId: '   ' },
          { ...valid, sessionId: null },
          { ...valid, path: '' },
          { ...valid, line: 0 },
          { ...valid, line: 1.5 },
          { ...valid, column: 0 },
          { ...valid, endLine: 3, line: 9 },
          { ...valid, endLine: undefined },
          { ...valid, createdAt: '123' },
          { ...valid, nonce: 41, createdAt: base + 60_000 },
          { ...valid, nonce: 42, createdAt: base - 20_000 },
          { ...valid, nonce: 43, createdAt: base - 500 },
        ];
        invalidPayloads.forEach((data, index) => {
          const payload = data && typeof data === 'object'
            ? { ...(data as Record<string, unknown>) } as Record<string, unknown>
            : { raw: data };
          if (payload.path !== '') payload.path = `src/evil-${index}.ts`;
          withWindow(busR, () => inst.onmessage?.({ data: payload }));
          if (typeof payload.path === 'string' && payload.path) {
            const sid = typeof payload.sessionId === 'string' ? payload.sessionId : null;
            expect(receiver.peekPendingEditorReveal(sid, payload.path)).toBeNull();
          }
        });
        expect(receiver.peekPendingEditorReveal('branch', canonical)?.line).toBe(10);
        expect(listener).toHaveBeenCalledTimes(1);

        vi.spyOn(Date, 'now').mockReturnValue(base + 16_000);
        expect(receiver.peekPendingEditorReveal('branch', canonical)).toBeNull();
      } finally {
        withWindow(busR, unsubscribe);
      }
    });
  });

  it('无 BroadcastChannel 环境降级安全；pagehide 关闭通道后本地定位仍可用且不抛错', async () => {
    await withEnv(async () => {
      const noBc = await importFreshRevealStore();
      noBc.setPendingEditorReveal({ sessionId: 'branch', path: canonical, line: 4 });
      expect(noBc.peekPendingEditorReveal('branch', canonical)?.line).toBe(4);
      expect(noBc.consumePendingEditorReveal('branch', canonical)?.line).toBe(4);
      expect(FakeChannel.instances).toHaveLength(0);
    }, false);

    await withEnv(async (env) => {
      const store = await importFreshRevealStore();
      expect(FakeChannel.instances).toHaveLength(1);
      const bc = FakeChannel.instances[0]!;
      expect(bc.closed).toBe(false);
      window.dispatchEvent(new CustomEvent('pagehide'));
      expect(bc.closed).toBe(true);
      expect(bc.onmessage).toBeNull();
      expect(() => store.setPendingEditorReveal({ sessionId: 'branch', path: canonical, line: 9 })).not.toThrow();
      expect(store.peekPendingEditorReveal('branch', canonical)?.line).toBe(9);
      expect(env.dispatchedEvents.length).toBeGreaterThan(0);
    });
  });
});

it('本地无 sessionId 的 reveal 通配回退消费且清理无残留，带会话 reveal 严格隔离', () => {
  clearPendingEditorReveal();
  setPendingEditorReveal({ path: canonical, line: 9 });
  expect(peekPendingEditorReveal('sess-a', canonical)?.line).toBe(9);
  expect(consumePendingEditorReveal('sess-a', canonical)?.line).toBe(9);
  // 若 consume 漏删 null 键条目，sess-c 仍能读到它。
  expect(peekPendingEditorReveal('sess-c', canonical)).toBeNull();

  setPendingEditorReveal({ sessionId: 'sess-a', path: canonical, line: 11 });
  expect(peekPendingEditorReveal('sess-b', canonical)).toBeNull();
  expect(consumePendingEditorReveal(null, canonical)).toBeNull();
  expect(consumePendingEditorReveal('sess-a', canonical)?.line).toBe(11);
  clearPendingEditorReveal();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

it('同会话连点按最后点击生效，异会话并发互不取消且旧失败不打扰', async () => {
  const bridge = desktop();
  const aFile = 'F:/branch/src/a.ts';
  const bFile = 'F:/branch/src/b.ts';
  const slowA = deferred<{ path: string; relativePath: string; isDirectory: boolean }>();
  const slowC = deferred<{ path: string; relativePath: string; isDirectory: boolean }>();
  bridge.workbenchResolveFile
    .mockImplementationOnce(() => slowA.promise)
    .mockResolvedValueOnce({ path: bFile, relativePath: 'src/b.ts', isDirectory: false })
    .mockImplementationOnce(() => slowC.promise)
    .mockResolvedValueOnce({ path: canonical, relativePath: targetPath, isDirectory: false });

  const firstA = openDetachedChatFile('branch', 'src/a.ts', 3);
  const secondB = openDetachedChatFile('branch', 'src/b.ts', 20);
  await secondB;
  slowA.resolve({ path: aFile, relativePath: 'src/a.ts', isDirectory: false });
  await firstA;

  expect(bridge.workbenchLayoutAddTab).toHaveBeenCalledTimes(1);
  expect(bridge.workbenchLayoutAddTab).toHaveBeenLastCalledWith(expect.objectContaining({
    selectedFilePath: bFile, sessionId: 'branch',
  }));
  expect(bridge.workbenchLayoutFocusMain).toHaveBeenCalledTimes(1);
  expect(peekPendingEditorReveal('branch', bFile)?.line).toBe(20);
  const revealPaths = (browserFixture.activeEnv?.dispatchedEvents ?? [])
    .filter(event => event.type === 'jsll:editor-reveal-line')
    .map(event => (event.detail as { path?: string }).path);
  expect(revealPaths).not.toContain(aFile);

  // 第三击慢返回且失败，已被第四击取代：静默丢弃，不弹迟到错误也不抢页签。
  const thirdC = openDetachedChatFile('branch', 'src/c.ts', 5);
  const fourthD = openDetachedChatFile('branch', targetPath, 8);
  await fourthD;
  slowC.reject(new Error('迟到的旧文件错误'));
  await expect(thirdC).resolves.toBeUndefined();
  expect(bridge.workbenchLayoutAddTab).toHaveBeenCalledTimes(2);
  expect(peekPendingEditorReveal('branch', canonical)?.line).toBe(8);

  // 成对断言：不同会话的旧请求不属于被取代，仍按各自会话归属打开。
  bridge.workbenchResolveFile.mockReset();
  const otherSlow = deferred<{ path: string; relativePath: string; isDirectory: boolean }>();
  bridge.workbenchResolveFile
    .mockImplementationOnce(() => otherSlow.promise)
    .mockResolvedValueOnce({ path: bFile, relativePath: 'src/b.ts', isDirectory: false });
  const sessionAReq = openDetachedChatFile('sess-A', 'src/a.ts', 1);
  const sessionBReq = openDetachedChatFile('sess-B', 'src/b.ts', 2);
  await sessionBReq;
  otherSlow.resolve({ path: 'F:/a/src/a.ts', relativePath: 'src/a.ts', isDirectory: false });
  await sessionAReq;
  expect(bridge.workbenchLayoutAddTab).toHaveBeenCalledTimes(4);
  expect(bridge.workbenchLayoutAddTab).toHaveBeenLastCalledWith(expect.objectContaining({
    selectedFilePath: 'F:/a/src/a.ts', sessionId: 'sess-A',
  }));
});

it('主窗 hook 接线同样遵循同会话最后点击生效', async () => {
  const bridge = desktop();
  const aFile = 'F:/main/src/a.ts';
  const bFile = 'F:/main/src/b.ts';
  const slowA = deferred<{ path: string; relativePath: string; isDirectory: boolean }>();
  bridge.workbenchResolveFile
    .mockImplementationOnce(() => slowA.promise)
    .mockResolvedValueOnce({ path: bFile, relativePath: 'src/b.ts', isDirectory: false });

  const pending: Array<(file: string, line?: number) => void> = [];
  function Chat() {
    const [error, setHostError] = React.useState<unknown>(null);
    const activeSessionIdRef = React.useRef<string | null>('main');
    const activeDetailRef = React.useRef(createEmptyDetail(session('main')));
    const { handleOpenWorkspaceFileFromChat } = useWorkbenchActions({
      activeSessionIdRef, activeDetailRef, activeWorkspaceRoot: 'F:/main',
      workbenchTabsRef: { current: [] }, workbenchOpen: false, workbenchTabs: [],
      workbenchSplit: false, toast: null, setHostError,
    });
    pending[0] = (file, line) => handleOpenWorkspaceFileFromChat(file, line, undefined, undefined, 'main');
    return error instanceof Error ? <span role="alert">{error.message}</span> : null;
  }
  const view = mount(<Chat />);
  pending[0]!('src/a.ts', 3);
  pending[0]!('src/b.ts', 30);
  await view.settle();
  slowA.resolve({ path: aFile, relativePath: 'src/a.ts', isDirectory: false });
  await view.settle();
  expect(bridge.workbenchLayoutAddTab).toHaveBeenCalledTimes(1);
  expect(bridge.workbenchLayoutAddTab).toHaveBeenCalledWith(expect.objectContaining({
    selectedFilePath: bFile, sessionId: 'main',
  }));
  expect(peekPendingEditorReveal('main', bFile)?.line).toBe(30);
  expect(peekPendingEditorReveal('main', aFile)).toBeNull();
});

it('传入吞错的 onFileRefError 时错误仍有可见反馈，真实 ToastProvider 下错误弹 error toast', async () => {
  setActiveLocale('zh-CN');
  const bridge = desktop();
  const denied = Object.assign(new Error('APPROVAL_DENIED'), { code: 'APPROVAL_DENIED' });
  bridge.workbenchOpenExternalPath.mockRejectedValueOnce(denied);
  const swallowError = vi.fn();
  const view = mount(
    <SafeTextRenderer text={reference} sessionId="branch" onOpenWorkspaceFile={vi.fn()} onFileRefError={swallowError} />,
  );
  await select(view, 3);
  expect(swallowError).toHaveBeenCalledExactlyOnceWith(denied);
  const inlineAlerts = findElements(view.tree, node => node.props.role === 'alert');
  expect(inlineAlerts.length).toBeGreaterThanOrEqual(1);
  expect(inlineAlerts.some(node => extractNodeText(node).includes('APPROVAL_DENIED'))).toBe(true);

  const fakeDocument = (globalThis as unknown as { document: Record<string, unknown> }).document;
  fakeDocument.querySelector = () => null;
  vi.stubGlobal('MutationObserver', class {
    observe() {}
    disconnect() {}
    takeRecords() { return []; }
  });
  bridge.workbenchResolveFile
    .mockResolvedValueOnce({ path: canonical, relativePath: targetPath, isDirectory: false })
    .mockRejectedValueOnce(new Error('路径受保护'));
  const viewWithToast = mount(
    <ToastProvider>
      <SafeTextRenderer text={reference} sessionId="branch" onOpenWorkspaceFile={vi.fn()} onFileRefError={vi.fn()} />
    </ToastProvider>,
  );
  await select(viewWithToast, 0);
  expect(bridge.copyText).toHaveBeenCalledExactlyOnceWith(canonical);
  await select(viewWithToast, 0);
  expect(bridge.copyText).toHaveBeenCalledTimes(1);
  const errorToasts = findElements(viewWithToast.tree, node => node.props['aria-live'] === 'assertive');
  expect(errorToasts).toHaveLength(1);
  expect(extractNodeText(errorToasts[0])).toContain('路径受保护');
});

it('独立对话窗点击缺失文件的错误横幅可手动关闭且不残留', async () => {
  setActiveLocale('zh-CN');
  const bridge = desktop();
  const owner = session('detached');
  Object.assign(bridge, {
    workbenchLayoutGetWindowInfo: async () => ({ role: 'detached', sessionId: owner.id, windowId: 'w' }),
    getSession: async () => withMessage(owner),
    listProviderConfigs: async () => [],
    listSessions: async () => [owner],
  });
  bridge.workbenchResolveFile.mockRejectedValueOnce(new Error('文件已被移动'));
  const view = mount(<DetachedConversationWindow />);
  await view.settle();
  clickPill(view);
  await view.settle();
  expect(extractNodeText(view.tree)).toContain('文件已被移动');
  expect(findElements(view.tree, node => node.props.role === 'alert')).toHaveLength(1);
  expect(bridge.workbenchLayoutAddTab).not.toHaveBeenCalled();
  expect(peekPendingEditorReveal(owner.id, canonical)).toBeNull();

  const dismiss = findElements(
    view.tree,
    node => node.type === 'button' && node.props['aria-label'] === t('workbench.errorBannerDismiss'),
  );
  expect(dismiss).toHaveLength(1);
  (dismiss[0]!.props.onClick as () => void)();
  view.flush();
  expect(findElements(view.tree, node => node.props.role === 'alert')).toHaveLength(0);
});

it('支线用户消息中的文件引用同样绑定侧聊会话归属（覆盖用户段 SafeTextRenderer 接线）', async () => {
  const bridge = desktop();
  const branch = session('branch', 'main');
  Object.assign(bridge, {
    listSideSessions: async () => [branch],
    getSession: async () => withMessage(branch, 'user', '查看 ' + reference),
    listSessions: async () => [session('main'), branch],
  });
  const open = vi.fn();
  const view = mount(
    <SideConversationPanel
      parentSession={session('main')} embedded providers={[]} modelMetadata={[]} modelReference={null}
      initialProviderId={null} initialModelId={null} initialReasoningEffort={null}
      reasoningSliderEffect="minimal" reducedMotion viewportWidth={1280}
      onOpenProviderSettings={vi.fn()} onOpenFileDiff={vi.fn()} onRequestClose={vi.fn()}
      onOpenWorkspaceFile={open}
    />,
  );
  await view.settle();
  clickPill(view);
  expect(open).toHaveBeenCalledExactlyOnceWith(targetPath, 12, undefined, 18, branch.id);
});

it('源码不再保留无消费者的文件事件', () => {
  const sources = import.meta.glob<string>('../../src/**/*.{ts,tsx,js,jsx,mjs,cjs,html,css}', {
    eager: true, query: '?raw', import: 'default',
  });
  const files = Object.keys(sources);
  expect(files.length).toBeGreaterThan(100);
  expect(files.some(file => file.endsWith('TimelineList.tsx'))).toBe(true);
  const hits = files.filter(file => sources[file].includes('jsll:open-workspace-file'));
  expect(hits).toEqual([]);
});
