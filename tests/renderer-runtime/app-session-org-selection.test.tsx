import type * as ReactModule from 'react';
import React from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type {
  Message,
  PersonalScheduleOverview,
  PersonalScheduleTask,
  Session,
  SessionSection,
  Turn,
} from '../../src/shared/contracts';
import timelineSource from '../../src/renderer/src/components/chat/TimelineList.tsx?raw';
import {
  MessageSelectionPopover,
  computeSelectionPopoverPosition,
} from '../../src/renderer/src/components/chat/MessageSelectionPopover';
import { ScheduledTasksPane } from '../../src/renderer/src/components/settings/ScheduledTasksPane';
import { PaneSwitch } from '../../src/renderer/src/components/settings/PaneSwitch';
import type { ComponentProps } from 'react';
import { SettingsOverlay } from '../../src/renderer/src/components/settings/SettingsOverlay';
import { GeneralSettingsPane } from '../../src/renderer/src/components/settings/sections/GeneralSettingsPane';
import { DEFAULT_APP_SETTINGS, type AppSettings } from '../../src/renderer/src/types/bridge';
import {
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuRoot,
  ContextMenuSub,
  DropdownItem,
  DropdownMenu,
  DropdownSub,
} from '../../src/renderer/src/components/ui/DropdownMenu';
import { runHeadlessAppScenario } from './_helpers/headless-app-harness';
import {
  createHookRuntime,
  findElementNode,
  getActiveHookRuntime,
  setActiveHookRuntime,
} from './_helpers/headless-react-harness';

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof ReactModule>('react');
  const { createMockedReactModule } = await import('./_helpers/headless-react-harness');
  return createMockedReactModule(actual);
});

function treeContainsText(node: unknown, target: string): boolean {
  if (typeof node === 'string' || typeof node === 'number') {
    return String(node).includes(target);
  }
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some((child) => treeContainsText(child, target));
  if (React.isValidElement<Record<string, unknown>>(node)) {
    return treeContainsText(node.props?.children, target);
  }
  return false;
}

describe('活跃会话移出分组与同源组织动作回归', () => {
  it('当前活跃主会话移到未分组及重选同一会话时保留消息、草稿与工作台且不卡在加载态', async () => {
    await runHeadlessAppScenario(
      async ({
        loadFreshAppModules,
        makeSession,
        makeEmptyDetail,
        flushMicrotasks,
        mountHeadlessApp,
      }) => {
        const mods = await loadFreshAppModules();
        const section1: SessionSection = {
          id: 'sec_1',
          projectId: null,
          name: '分组甲',
          sortOrder: 1,
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-01T00:00:00.000Z',
        };
        const section2: SessionSection = {
          id: 'sec_2',
          projectId: null,
          name: '分组乙',
          sortOrder: 2,
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-01T00:00:00.000Z',
        };
        let sessionState: Session = {
          ...makeSession('sess_active_ungroup', '活跃主会话'),
          projectId: 'proj_1',
          sectionId: section1.id,
          draftText: '待保存草稿内容',
        };
        const turn: Turn = {
          id: 'turn_1',
          sessionId: sessionState.id,
          seq: 1,
          status: 'completed',
          providerId: 'prov1',
          modelId: 'model1',
          startedAt: '2026-12-01T00:00:00.000Z',
          endedAt: '2026-12-01T00:00:05.000Z',
          error: null,
        };
        const messages: Message[] = [
          {
            id: 'msg_u1',
            sessionId: sessionState.id,
            turnId: turn.id,
            seq: 1,
            role: 'user',
            content: '请帮我核对分组行为',
            status: 'completed',
            toolCallId: null,
            toolName: null,
            reasoning: null,
            reasoningVisible: false,
            createdAt: '2026-12-01T00:00:00.000Z',
            updatedAt: '2026-12-01T00:00:00.000Z',
          },
          {
            id: 'msg_a1',
            sessionId: sessionState.id,
            turnId: turn.id,
            seq: 2,
            role: 'assistant',
            content: '已完成核对，工作台与草稿均应保留。',
            status: 'completed',
            toolCallId: null,
            toolName: null,
            reasoning: null,
            reasoningVisible: false,
            createdAt: '2026-12-01T00:00:02.000Z',
            updatedAt: '2026-12-01T00:00:05.000Z',
          },
        ];

        let archivedList: Session[] = [];
        const getSessionSpy = vi.fn(async (sid: string) =>
          sid === sessionState.id
            ? {
                ...makeEmptyDetail(sessionState),
                turns: [turn],
                messages,
              }
            : null,
        );
        const layoutPatchMainSpy = vi.fn(async () => null);
        const moveSessionToSectionSpy = vi.fn(
          async (input: { sessionId: string; sectionId: string | null }) => {
            sessionState = { ...sessionState, sectionId: input.sectionId };
            return sessionState;
          },
        );
        const setSessionPinnedSpy = vi.fn(async (input: { sessionId: string; pinned: boolean }) => {
          sessionState = {
            ...sessionState,
            pinnedAt: input.pinned ? '2026-12-01T01:00:00.000Z' : null,
          };
          return sessionState;
        });
        const setSessionStarredSpy = vi.fn(async (input: { sessionId: string; starred: boolean }) => {
          sessionState = {
            ...sessionState,
            starredAt: input.starred ? '2026-12-01T01:00:00.000Z' : null,
          };
          return sessionState;
        });
        const renameSessionSpy = vi.fn(async (input: { sessionId: string; title: string }) => {
          sessionState = { ...sessionState, title: input.title };
          return sessionState;
        });
        const setSessionArchivedSpy = vi.fn(async (input: { sessionId: string; archived: boolean }) => {
          sessionState = {
            ...sessionState,
            archivedAt: input.archived ? '2026-12-01T02:00:00.000Z' : null,
          };
          archivedList = input.archived ? [sessionState] : [];
          return sessionState;
        });

        const app = mountHeadlessApp(mods, {
          listProjects: async () => [
            {
              id: 'proj_1',
              name: '测试项目',
              rootPath: '/ws',
              createdAt: '2026-12-01T00:00:00.000Z',
              updatedAt: '2026-12-01T00:00:00.000Z',
            },
          ],
          getActiveProject: async () => ({
            id: 'proj_1',
            name: '测试项目',
            rootPath: '/ws',
            createdAt: '2026-12-01T00:00:00.000Z',
            updatedAt: '2026-12-01T00:00:00.000Z',
          }),
          listSessions: async () => (sessionState.archivedAt ? [] : [sessionState]),
          listArchivedSessions: async () => archivedList,
          listSessionSections: async () => [section1, section2],
          getSession: getSessionSpy,
          layoutPatchMain: layoutPatchMainSpy,
          moveSessionToSection: moveSessionToSectionSpy,
          setSessionPinned: setSessionPinnedSpy,
          setSessionStarred: setSessionStarredSpy,
          renameSession: renameSessionSpy,
          setSessionArchived: setSessionArchivedSpy,
        });

        await app.drain();
        app.triggerSelectSessionFromSidebar(sessionState.id);
        await app.drain();

        expect(getSessionSpy).toHaveBeenCalledTimes(1);
        expect(treeContainsText(app.tree(), '正在读取会话…')).toBe(false);
        expect(app.findActiveTimeline()?.props.messages).toHaveLength(2);
        expect(app.findActiveInlineInput()?.props.value).toBe('待保存草稿内容');
        expect(app.findActiveComposer()).not.toBeNull();

        const sidebarBefore = app.getLeftSidebarProps()!;
        const layoutCallsBefore = layoutPatchMainSpy.mock.calls.length;

        // 1. 移到未分组，并模拟重选同一会话（菜单点击或侧栏再次点击）
        await sidebarBefore.org.moveToSection(sessionState.id, null);
        app.triggerSelectSessionFromSidebar(sessionState.id);
        await flushMicrotasks(12);
        await app.drain();

        expect(moveSessionToSectionSpy).toHaveBeenCalledWith({
          sessionId: sessionState.id,
          sectionId: null,
        });
        expect(treeContainsText(app.tree(), '正在读取会话…')).toBe(false);
        expect(app.findActiveTimeline()?.props.messages).toHaveLength(2);
        expect(app.findActiveInlineInput()?.props.value).toBe('待保存草稿内容');
        expect(app.findActiveComposer()).not.toBeNull();
        expect(app.getLeftSidebarProps()?.activeSessionId).toBe(sessionState.id);
        expect(app.getLeftSidebarProps()?.sessions[0]?.sectionId).toBeNull();
        expect(getSessionSpy).toHaveBeenCalledTimes(1);
        expect(layoutPatchMainSpy.mock.calls.length).toBe(layoutCallsBefore);

        // 2. 同源组织动作（换组、置顶、星标、重命名）均不得清空详情或卡在加载态
        const org = app.getLeftSidebarProps()!.org;
        await org.moveToSection(sessionState.id, section2.id);
        app.triggerSelectSessionFromSidebar(sessionState.id);
        await org.setPinned(sessionState.id, true);
        app.triggerSelectSessionFromSidebar(sessionState.id);
        await org.setStarred(sessionState.id, true);
        app.triggerSelectSessionFromSidebar(sessionState.id);
        await org.renameSession(sessionState.id, '重命名后的活跃会话');
        app.triggerSelectSessionFromSidebar(sessionState.id);
        await flushMicrotasks(12);
        await app.drain();

        expect(treeContainsText(app.tree(), '正在读取会话…')).toBe(false);
        expect(app.findActiveTimeline()?.props.messages).toHaveLength(2);
        expect(app.findActiveInlineInput()?.props.value).toBe('待保存草稿内容');
        expect(app.getLeftSidebarProps()?.sessions[0]).toMatchObject({
          id: sessionState.id,
          sectionId: section2.id,
          title: '重命名后的活跃会话',
        });
        expect(app.getLeftSidebarProps()?.sessions[0]?.pinnedAt).not.toBeNull();
        expect(app.getLeftSidebarProps()?.sessions[0]?.starredAt).not.toBeNull();

        // 3. 归档当前活跃会话后应清理当前选区回退新建页，而非残留孤立详情
        await app.getLeftSidebarProps()!.org.setArchived(sessionState.id, true);
        await flushMicrotasks(12);
        await app.drain();

        expect(treeContainsText(app.tree(), '正在读取会话…')).toBe(false);
        expect(app.getLeftSidebarProps()?.activeSessionId).toBeNull();
        expect(app.findNewSessionComposer()).not.toBeNull();
        expect(app.findActiveTimeline()).toBeNull();
        app.unmount();
      },
    );
  });

  it('初次读取会话失败后再次点击同一会话可重新触发读取并恢复消息', async () => {
    await runHeadlessAppScenario(
      async ({ loadFreshAppModules, makeSession, makeEmptyDetail, flushMicrotasks, mountHeadlessApp }) => {
        const mods = await loadFreshAppModules();
        const session = makeSession('sess_retry_same', '重试会话');
        const detail = {
          ...makeEmptyDetail(session),
          messages: [
            {
              id: 'msg_1',
              sessionId: session.id,
              turnId: 'turn_1',
              seq: 1,
              role: 'assistant' as const,
              content: '重试后成功拉取到的正文',
              status: 'completed' as const,
              toolCallId: null,
              toolName: null,
              reasoning: null,
              reasoningVisible: false,
              createdAt: '2026-12-01T00:00:00.000Z',
              updatedAt: '2026-12-01T00:00:01.000Z',
            },
          ],
        };
        const getSessionSpy = vi
          .fn()
          .mockRejectedValueOnce(new Error('首次读取超时'))
          .mockResolvedValueOnce(detail);

        const app = mountHeadlessApp(mods, {
          listSessions: async () => [session],
          getSession: getSessionSpy,
        });

        await app.drain();
        app.triggerSelectSessionFromSidebar(session.id);
        await flushMicrotasks(16);
        await app.drain();

        expect(getSessionSpy).toHaveBeenCalledTimes(1);
        expect(app.findActiveTimeline()).toBeNull();
        expect(treeContainsText(app.tree(), '正在读取会话…')).toBe(false);

        // 再次点击同一会话：必须重新触发 getSession 并载入详情
        app.triggerSelectSessionFromSidebar(session.id);
        await flushMicrotasks(16);
        await app.drain();

        expect(getSessionSpy).toHaveBeenCalledTimes(2);
        expect(app.findActiveTimeline()?.props.messages).toHaveLength(1);
        expect(treeContainsText(app.tree(), '正在读取会话…')).toBe(false);
        app.unmount();
      },
    );
  });
});

describe('下拉菜单冒泡隔离与 P2 UI 修复回归', () => {
  it('连续切换设置时等待在途保存，失败项不会被下一项重新写入', async () => {
    await runHeadlessAppScenario(async ({ loadFreshAppModules, mountHeadlessApp, flushMicrotasks }) => {
      const app = mountHeadlessApp(await loadFreshAppModules(), {});
      const overlay = createHookRuntime();
      const previousRuntime = getActiveHookRuntime();
      let finishFirst!: (ok: boolean) => void;
      const first = new Promise<boolean>((resolve) => { finishFirst = resolve; });
      const save = vi.fn<(next: AppSettings) => Promise<boolean>>()
        .mockReturnValueOnce(first)
        .mockResolvedValue(true);
      try {
        setActiveHookRuntime(overlay.runtime);
        overlay.beginRender();
        const tree = SettingsOverlay({
          open: true,
          initialSection: 'general',
          settings: { ...DEFAULT_APP_SETTINGS, desktopNotifications: true, autoDownloadUpdate: false },
          onUpdateSettings: save,
          providers: [], modelMetadata: [], appInfo: null,
          onRefreshProviders: async () => undefined,
          onRefreshModels: async () => undefined,
          onClose: () => undefined,
        });
        const general = findElementNode(tree, (el) => el.type === GeneralSettingsPane);
        expect(general).not.toBeNull();
        const generalHooks = createHookRuntime();
        setActiveHookRuntime(generalHooks.runtime);
        generalHooks.beginRender();
        if (!React.isValidElement<ComponentProps<typeof GeneralSettingsPane>>(general)) {
          throw new Error('缺少通用设置面板');
        }
        const generalTree = GeneralSettingsPane(general.props);
        const click = (label: string) => {
          const toggle = findElementNode(generalTree, (el) => el.type === PaneSwitch && el.props.label === label);
          expect(toggle).not.toBeNull();
          const rendered = PaneSwitch(toggle!.props as ComponentProps<typeof PaneSwitch>);
          const control = findElementNode(rendered, (el) => el.type === 'button' && el.props['aria-label'] === label);
          expect(control).not.toBeNull();
          (control!.props.onClick as () => void)();
        };
        click('桌面通知');
        click('自动下载并安装更新');
        expect(save).toHaveBeenCalledTimes(1);
        expect(save.mock.calls[0]![0].desktopNotifications).toBe(false);
        finishFirst(false);
        await flushMicrotasks(12);
        expect(save).toHaveBeenCalledTimes(2);
        expect(save.mock.calls[1]![0]).toMatchObject({
          desktopNotifications: true, autoDownloadUpdate: true,
        });
      } finally {
        finishFirst(false);
        overlay.cleanupEffects();
        setActiveHookRuntime(previousRuntime);
        app.unmount();
      }
    });
  });

  it('DropdownMenu / ContextMenu 的 Content/SubContent 阻断点击事件向父级行冒泡', () => {
    const prevRuntime = getActiveHookRuntime();
    const harness = createHookRuntime();
    setActiveHookRuntime(harness.runtime);
    try {
      const renderAndAssertStopPropagation = (node: unknown) => {
        const portalEl = findElementNode(
          node,
          (item) => typeof item.props?.onClick === 'function',
        );
        expect(portalEl).not.toBeNull();
        const stopPropagation = vi.fn();
        (portalEl!.props.onClick as (ev: { stopPropagation: () => void }) => void)({
          stopPropagation,
        });
        expect(stopPropagation).toHaveBeenCalledTimes(1);
      };

      harness.beginRender();
      renderAndAssertStopPropagation(
        DropdownMenu({
          trigger: <button type="button">更多</button>,
          children: (
            <DropdownSub title="移到分组">
              <DropdownItem title="未分组" onSelect={() => undefined} />
            </DropdownSub>
          ),
        }),
      );

      harness.beginRender();
      renderAndAssertStopPropagation(
        DropdownSub({
          title: '移到分组',
          children: <DropdownItem title="未分组" onSelect={() => undefined} />,
        }),
      );

      harness.beginRender();
      renderAndAssertStopPropagation(
        <ContextMenuRoot>
          {
            ContextMenuContent({
              children: (
                <ContextMenuSub title="移到分组">
                  <ContextMenuItem title="未分组" onSelect={() => undefined} />
                </ContextMenuSub>
              ),
            }) as ReactModule.ReactNode
          }
        </ContextMenuRoot>,
      );

      harness.beginRender();
      renderAndAssertStopPropagation(
        ContextMenuSub({
          title: '移到分组',
          children: <ContextMenuItem title="未分组" onSelect={() => undefined} />,
        }),
      );
    } finally {
      harness.cleanupEffects();
      setActiveHookRuntime(prevRuntime);
    }
  });

  it('ScheduledTasksPane 暂停任务使用中性 Pause 状态样式，不再显示绿色 Play 图标', () => {
    const pausedTask: PersonalScheduleTask = {
      id: 'task_paused',
      name: '已暂停任务',
      enabled: false,
      projectId: null,
      workspaceRoot: null,
      prompt: '检查状态',
      providerId: null,
      modelId: null,
      permissionMode: 'smart',
      schedule: { kind: 'daily', timeOfDay: '09:00' },
      lastRunAt: null,
      nextRunAt: null,
      lastStatus: 'idle',
      lastSessionId: null,
      lastError: null,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    };
    const activeTask: PersonalScheduleTask = {
      ...pausedTask,
      id: 'task_active',
      name: '运行排程任务',
      enabled: true,
    };
    const overview: PersonalScheduleOverview = {
      tasks: [pausedTask, activeTask],
      runs: [],
    };
    const html = renderToString(<ScheduledTasksPane initialOverview={overview} />);
    const pausedSpanMatch = html.match(/<span[^>]*data-schedule-status="paused"[^>]*>[\s\S]*?<\/span>/);
    expect(pausedSpanMatch).not.toBeNull();
    expect(pausedSpanMatch![0]).toContain('已暂停');
    expect(pausedSpanMatch![0]).toContain('text-[var(--text-muted)]');
    expect(pausedSpanMatch![0]).not.toContain('text-[var(--status-success)]');
    expect(pausedSpanMatch![0]).toContain('lucide-pause');
    expect(pausedSpanMatch![0]).not.toContain('lucide-play');

    const activeSpanMatch = html.match(/<span[^>]*data-schedule-status="inProgress"[^>]*>[\s\S]*?<\/span>/);
    expect(activeSpanMatch).not.toBeNull();
    expect(activeSpanMatch![0]).toContain('进行中');
    expect(activeSpanMatch![0]).toContain('text-[var(--status-success)]');
    expect(activeSpanMatch![0]).toContain('lucide-play');
  });

  it('选区浮动工具条避让消息底部操作/时间戳栏，且批注编辑浮层默认上方锚定', () => {
    const avoided = computeSelectionPopoverPosition(
      { left: 220, right: 380, top: 20, bottom: 44, width: 160, height: 24 },
      { width: 1280, height: 800 },
      { width: 180, height: 34 },
      34,
      { left: 200, right: 420, top: 48, bottom: 76 },
    );
    // 选区上方被 34px 顶框挡住而翻转到下方时，必须避开 48..76 的时间戳操作条
    expect(avoided.top).toBeGreaterThanOrEqual(84);

    expect(timelineSource).toContain('virtualAnchor={annotationAnchor}');
    expect(timelineSource).toMatch(/virtualAnchor=\{annotationAnchor\}[\s\S]{0,120}side="top"/);
  });

  it('MessageSelectionPopover 选区 Range 在节点仍挂载时塌缩为 0x0 退回选区快照而非跳回 (0,0)，卸载后仍归零', () => {
    const prevWindow = (globalThis as { window?: unknown }).window;
    const prevDocument = (globalThis as { document?: unknown }).document;
    const prevElement = (globalThis as { Element?: unknown }).Element;
    const prevRuntime = getActiveHookRuntime();
    const harness = createHookRuntime();
    const containerListeners = new Map<string, Set<(e: unknown) => void>>();

    class MockElement {
      readonly nodeType = 1;
      isConnected = true;
      hidden = false;
      closest(selector: string) {
        return selector.includes('data-message-selectable') ? this : null;
      }
      contains() {
        return true;
      }
      getAttribute() {
        return 'msg_anchor_1';
      }
      getBoundingClientRect() {
        return this.isConnected
          ? { left: 100, right: 500, top: 100, bottom: 300, width: 400, height: 200 }
          : { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 };
      }
      getClientRects() {
        return this.hidden ? [] : [this.getBoundingClientRect()];
      }
    }

    const selectableBubble = new MockElement();
    const textNode = {
      nodeType: 3,
      nodeValue: '选区快照回落原文',
      isConnected: true,
      parentElement: selectableBubble,
    };
    let liveRect = { left: 210, right: 350, top: 180, bottom: 202, width: 140, height: 22 };
    const rangeObj = {
      startContainer: textNode,
      startOffset: 0,
      endContainer: textNode,
      endOffset: textNode.nodeValue.length,
      getBoundingClientRect: () => liveRect,
      getClientRects: () => [],
    };
    const mockSelection = {
      rangeCount: 1,
      isCollapsed: false,
      toString: () => textNode.nodeValue,
      getRangeAt: () => rangeObj,
      removeAllRanges: vi.fn(),
    };

    const onAnnotate = vi.fn();
    vi.useFakeTimers();
    try {
      vi.stubGlobal('DOMRect', class { width = 0; height = 0; });
      (globalThis as { Element?: unknown }).Element = MockElement;
      (globalThis as { window?: unknown }).window = {
        innerWidth: 1280,
        innerHeight: 800,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        getComputedStyle: () => ({ getPropertyValue: () => '34px' }),
        getSelection: () => mockSelection,
        setTimeout: globalThis.setTimeout.bind(globalThis),
        clearTimeout: globalThis.clearTimeout.bind(globalThis),
      };
      (globalThis as { document?: unknown }).document = {
        body: selectableBubble,
        documentElement: selectableBubble,
        querySelector: () => null,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      };
      const containerEl = {
        isConnected: true,
        contains: (n: unknown) => n === selectableBubble || n === textNode,
        addEventListener: (t: string, fn: (e: unknown) => void) => {
          const set = containerListeners.get(t) ?? new Set();
          set.add(fn);
          containerListeners.set(t, set);
        },
        removeEventListener: () => undefined,
      } as unknown as HTMLElement;

      const renderPopover = () => {
        setActiveHookRuntime(harness.runtime);
        harness.beginRender();
        const node = MessageSelectionPopover({
          containerRef: { current: containerEl },
          onQuoteFollowUp: vi.fn(),
          onAnnotate,
        });
        harness.flushEffects();
        return node;
      };

      expect(renderPopover()).toBeNull();
      for (const fn of containerListeners.get('mouseup') ?? []) fn({});
      vi.advanceTimersByTime(60);
      const rendered = renderPopover();
      const portalTree =
        rendered && typeof rendered === 'object' && 'children' in (rendered as object)
          ? (rendered as { children?: unknown }).children
          : rendered;
      const annotateBtn = findElementNode(
        portalTree,
        (el) => el.type === 'button' && treeContainsText(el, '批注'),
      );
      expect(annotateBtn).not.toBeNull();
      (annotateBtn!.props.onClick as () => void)();

      expect(onAnnotate).toHaveBeenCalledTimes(1);
      const anchor = onAnnotate.mock.calls[0]![2] as { getBoundingClientRect: () => DOMRect };

      // 节点仍挂载但 Range 因重绘/清空塌缩为 0x0：必须回退到快照坐标，不得退回 (0,0)
      liveRect = { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 };
      expect(anchor.getBoundingClientRect()).toMatchObject({
        left: 210,
        top: 180,
        width: 140,
        height: 22,
      });

      // 折叠后 Range 可能仍返回上一帧尺寸，已隐藏的原文不再提供锚点。
      selectableBubble.hidden = true;
      liveRect = { left: 210, right: 350, top: 180, bottom: 202, width: 140, height: 22 };
      expect(anchor.getBoundingClientRect()).toMatchObject({ width: 0, height: 0 });

      // 消息与文本节点真正从 DOM 卸载后：恢复返回 0x0 以便浮层关闭
      textNode.isConnected = false;
      selectableBubble.isConnected = false;
      (containerEl as unknown as { isConnected: boolean }).isConnected = false;
      expect(anchor.getBoundingClientRect()).toMatchObject({ width: 0, height: 0 });
    } finally {
      vi.unstubAllGlobals();
      vi.clearAllTimers();
      vi.useRealTimers();
      harness.cleanupEffects();
      setActiveHookRuntime(prevRuntime);
      (globalThis as { Element?: unknown }).Element = prevElement;
      (globalThis as { window?: unknown }).window = prevWindow;
      (globalThis as { document?: unknown }).document = prevDocument;
    }
  });
});
