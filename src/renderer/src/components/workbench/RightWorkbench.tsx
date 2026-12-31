import { createPortal } from 'react-dom';
import { DEFAULT_WORKBENCH_PINNED_CARDS } from '@shared/workbench-window';
import { WorkbenchHomeCards, type WorkbenchHomeCardsProps } from './WorkbenchHomeCards';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useI18n } from '@renderer/i18n';
import {
  Columns2,
  Maximize2,
  Minimize2,
  PanelRightClose,
  Plus,
  X,
} from 'lucide-react';
import type { BrowserCapture, BrowserCaptureAttachment } from '@shared/browser';
import type { BrowserSettings } from '@shared/desktop';
import type { FileChange } from '@shared/contracts';
import type { PluginSummary } from '@shared/plugin';
import type { WindowBounds, WorkbenchTabKind, WorkbenchTabState } from '@shared/workbench-window';
import {
  collectActivePluginUiSlots,
  PluginSlotRenderer,
  type PluginComposerInsertPayload,
} from '@renderer/components/plugins/PluginSlotRenderer';
import { IconButton } from '@renderer/components/ui/IconButton';
import {
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuRoot,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@renderer/components/ui/DropdownMenu';
import { useToast } from '@renderer/components/ui/Toast';
import { Tabs } from '@renderer/components/ui/Tabs';
import { copyTextToClipboard, getBridgeOrNull } from '@renderer/services/host-bridge';
import {
  WORKBENCH_TAB_DRAG_MIME,
  canDetachTab,
  isDetachableTabKind,
  parseWorkbenchTabDragPayload,
} from '@renderer/components/workbench/DetachedTabControls';
import { TAB_KIND_META, resolveWorkbenchTabIcon, resolveWorkbenchTabTitle } from '@renderer/components/workbench/tab-meta';
import { ChangesPane, type ChangesPaneProps } from '@renderer/components/workbench/ChangesPane';
import { BrowserPane } from '@renderer/components/workbench/BrowserPane';
import { EditorPane } from '@renderer/components/workbench/EditorPane';
import { ExplorerPane } from '@renderer/components/workbench/ExplorerPane';
import { ExternalCliPane } from '@renderer/components/workbench/ExternalCliPane';
import { TerminalPane } from '@renderer/components/workbench/TerminalPane';
import { setPendingEditorReveal } from '@renderer/components/workbench/editor-reveal-store';
import { setTabFile } from '@renderer/services/workbench-layout-client';

export interface RightWorkbenchProps extends Partial<Pick<WorkbenchHomeCardsProps, 'pinnedCards' | 'onUpdatePinnedCards'>> {
  onHandbackContinue?: (id: string) => void;
  sessionId: string;
  browserSettings?: BrowserSettings;
  workspaceRoot: string;
  sessionFileChanges: FileChange[];
  themeMode: 'light' | 'dark' | 'custom';
  tabs: WorkbenchTabState[];
  activePrimaryTabId: string | null;
  activeSecondaryTabId: string | null;
  splitOpen: boolean;
  isFullscreen: boolean;
  onAddTab: (
    kind: WorkbenchTabKind,
    pane?: 'primary' | 'secondary',
    selectedFilePath?: string | null,
    replaceTabId?: string | null,
  ) => void;
  onSelectTab: (tabId: string, pane: 'primary' | 'secondary') => void;
  onCloseTab: (tabId: string) => void;
  onToggleSplit: () => void;
  onToggleFullscreen: () => void;
  onCloseWorkbench: () => void;
  /** 资源管理器里点开文件：由外层创建/复用编辑器页签。 */
  onOpenFile?: (
    filePath: string,
    pane: 'primary' | 'secondary',
    sessionId?: string | null,
  ) => void;
  /** 从资源管理器或编辑器在内置浏览器中打开本地 HTML 文件。 */
  onOpenInBrowser?: (
    filePath: string,
    pane?: 'primary' | 'secondary',
    ownerSessionId?: string | null,
  ) => void;
  /** 编辑器脏状态变化：外层据此在关闭页签前确认，并作为「禁止拖出」的判定依据。 */
  onTabDirtyChange?: (tabId: string, dirty: boolean) => void;
  /** 编辑器内层活动文件变化：外层据此同步大标签标题与路径（F-01）。 */
  onTabFileChange?: (tabId: string, filePath: string | null) => void;
  /** 终端页签 PTY 归属回写：PTY 归主进程，拖出/回嵌只换订阅者。 */
  onTabPtyChange?: (tabId: string, ptyId: string | null) => void;
  /** 拖出为独立窗口：守卫（脏/启动菜单/已拖出）由外层按布局状态判定。 */
  onDetachTab?: (tabId: string, bounds?: WindowBounds) => void;
  /** 聚焦已打开的拖出窗口。 */
  onFocusDetached?: (windowId: string) => void;
  /** 把拖出窗口收回主窗（顶栏回嵌或拖回页签条）。 */
  onReattachDetached?: (windowId: string) => void;
  /** 页签条内拖动重排页签顺序。 */
  onReorderTab?: (tabId: string, targetIndex: number) => void;
  /** 布局宿主可用时才提供拖出能力；不可用时页签条不触发拖出。 */
  layoutEnabled?: boolean;
  /**
   * 侧边对话页签的内容：由外层（App）渲染，工作台只负责放进页签容器。
   * 这样侧边会话仍保有自己的一套 session/模型/草稿/审批逻辑，不被工作台接管。
   */
  renderSideChat?: (tab: WorkbenchTabState, active: boolean) => React.ReactNode;
  /**
   * 团队看板页签的内容：同样由外层渲染（它要读会话绑定的团队快照与动作）。
   * 工作台只提供容器、页签条、分栏与拖出守卫。
   */
  renderTeamBoard?: (tab: WorkbenchTabState, active: boolean) => React.ReactNode;
  /** 单人子代理会话页签的内容：轻量单人旁观视图，不开团队重看板。 */
  renderSubagentSession?: (tab: WorkbenchTabState, active: boolean) => React.ReactNode;
  /** 代码审查页签绑定主会话，仅主窗口渲染。 */
  renderCodeReview?: (tab: WorkbenchTabState, active: boolean) => React.ReactNode;
  /** 更改面板的审查快捷入口。 */
  onOpenReview?: () => void;
  /** 恢复文件改动（Design.md:104 强制；后端已有，此前界面无入口）。 */
  onRestoreChange?: ChangesPaneProps['onRestoreChange'];
  restoringChangeId?: string | null;
  /**
   * 浏览器页签把核对通过的截图与批注 / 元素评论交给输入台
   * （外层负责填入草稿与附件）。元素评论没有截图，故 capture 可缺省。
   */
  onInsertToComposer?: (payload: {
    sessionId: string;
    text: string;
    attachments: BrowserCaptureAttachment[];
    capture?: BrowserCapture;
  }) => boolean;
  onInsertExternalCliSummary?: (text: string) => void;
  plugins?: readonly PluginSummary[];
  onAskAi?: (diagnostics: string) => void;
  onAddPluginTab?: (
    pluginId: string,
    slotId: string,
    title: string,
    pane: 'primary' | 'secondary',
    replaceTabId?: string | null,
  ) => void;
  onPluginComposerInsert?: (payload: PluginComposerInsertPayload) => void;
}

type Pane = 'primary' | 'secondary';

const VERTICAL_SPLIT_THRESHOLD_PX = 380;

/**
 * 在页签数组中把指定页签移到目标索引（不改动原数组）。
 */
export function reorderTab(
  tabs: readonly WorkbenchTabState[],
  tabId: string,
  targetIndex: number,
): WorkbenchTabState[] {
  const fromIndex = tabs.findIndex((t) => t.id === tabId);
  if (fromIndex < 0 || !Number.isFinite(targetIndex)) return [...tabs];
  const clampedIndex = Math.max(0, Math.min(tabs.length - 1, Math.trunc(targetIndex)));
  if (clampedIndex === fromIndex) return [...tabs];
  const next = [...tabs];
  const [moved] = next.splice(fromIndex, 1);
  if (!moved) return [...tabs];
  next.splice(clampedIndex, 0, moved);
  return next;
}

/**
 * 解析分栏当前应展示的「在位（未拖出）」激活页签：
 * 若 activeTabId 对应的页签刚被拖出，则自动回落到相邻的在位页签。
 */
export function resolveActiveDockedTab(
  allTabs: readonly WorkbenchTabState[],
  pane: Pane,
  activeTabId: string | null,
): WorkbenchTabState | null {
  const paneAll = allTabs.filter((t) => t.pane === pane);
  const paneDocked = paneAll.filter((t) => !t.detachedWindowId);
  if (paneDocked.length === 0) return null;
  if (activeTabId) {
    const direct = paneDocked.find((t) => t.id === activeTabId);
    if (direct) return direct;
    const allIdx = paneAll.findIndex((t) => t.id === activeTabId);
    if (allIdx >= 0) {
      let dockedBefore = 0;
      for (let i = 0; i < allIdx; i += 1) {
        if (!paneAll[i]?.detachedWindowId) dockedBefore += 1;
      }
      return paneDocked[Math.min(dockedBefore, paneDocked.length - 1)] ?? paneDocked[0] ?? null;
    }
  }
  return paneDocked[0] ?? null;
}

/**
 * 计算文件页签右键菜单使用的绝对路径与工作区相对路径。
 * 仅对携带有效文件路径的页签返回结果，终端/团队/浏览器等功能页签一律返回 null。
 */
export function resolveTabFilePaths(
  selectedFilePath: string | null | undefined,
  workspaceRoot: string | null | undefined,
): { absolutePath: string; relativePath: string } | null {
  const raw = selectedFilePath?.trim();
  if (!raw) return null;
  const root = (workspaceRoot ?? '').replace(/[\\/]+$/u, '');
  const isAbs = /^[a-z]:[\\/]/i.test(raw) || raw.startsWith('\\\\') || raw.startsWith('/');
  const sep = root.includes('\\') || /^[a-z]:\\/i.test(root) ? '\\' : '/';
  const absolutePath = isAbs
    ? raw
    : root
      ? `${root}${sep}${raw.replace(/^[\\/]+/u, '').replace(/[\\/]/g, sep)}`
      : raw;
  let relativePath = raw;
  if (root) {
    const normRoot = root.replace(/\\/g, '/');
    const normAbs = absolutePath.replace(/\\/g, '/');
    const isWin = /^[a-z]:\//i.test(normRoot) || normRoot.startsWith('//');
    const cmpRoot = isWin ? normRoot.toLowerCase() : normRoot;
    const cmpAbs = isWin ? normAbs.toLowerCase() : normAbs;
    if (cmpAbs === cmpRoot) {
      relativePath = '.';
    } else if (cmpAbs.startsWith(`${cmpRoot}/`)) {
      relativePath = normAbs.slice(normRoot.length + 1);
    }
  }
  return { absolutePath, relativePath };
}

export const RightWorkbench: React.FC<RightWorkbenchProps> = ({
  onHandbackContinue,
  sessionId,
  browserSettings,
  workspaceRoot,
  sessionFileChanges,
  themeMode,
  tabs,
  activePrimaryTabId,
  activeSecondaryTabId,
  splitOpen,
  isFullscreen,
  pinnedCards = DEFAULT_WORKBENCH_PINNED_CARDS,
  onUpdatePinnedCards,
  onAddTab,
  onSelectTab,
  onCloseTab,
  onToggleSplit,
  onToggleFullscreen,
  onCloseWorkbench,
  onOpenFile,
  onOpenInBrowser,
  onTabDirtyChange,
  onTabFileChange,
  onTabPtyChange,
  onDetachTab,
  onReattachDetached,
  onReorderTab,
  layoutEnabled = false,
  onInsertToComposer,
  onInsertExternalCliSummary,
  onRestoreChange,
  restoringChangeId = null,
  renderSideChat,
  renderTeamBoard,
  renderSubagentSession,
  renderCodeReview,
  onOpenReview,
  plugins,
  onAskAi,
  onAddPluginTab,
  onPluginComposerInsert,
}) => {
  const { t } = useI18n();
  const toast = useToast();
  const sectionRef = useRef<HTMLElement | null>(null);

  const handleCopyTabPath = useCallback(
    async (text: string, successLabel: string) => {
      const ok = await copyTextToClipboard(text);
      if (ok) toast?.show({ tone: 'success', message: successLabel });
      else toast?.show({ tone: 'error', message: t('workbench.tabPathCopyFailed') });
    },
    [toast, t],
  );

  const handleRevealTabFile = useCallback(
    async (targetPath: string) => {
      try {
        const bridge = getBridgeOrNull();
        if (!bridge?.workbenchRevealInFolder) {
          throw new Error(t('workbench.tabRevealFailed'));
        }
        await bridge.workbenchRevealInFolder({ sessionId, targetPath });
      } catch {
        toast?.show({ tone: 'error', message: t('workbench.tabRevealFailed') });
      }
    },
    [sessionId, toast, t],
  );
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const primaryTabBarRef = useRef<HTMLDivElement | null>(null);
  const secondaryTabBarRef = useRef<HTMLDivElement | null>(null);
  const stopTabDragRef = useRef<(() => void) | null>(null);
  const suppressClick = useRef(false);

  const [bodyWidth, setBodyWidth] = useState(640);
  const [splitRatio, setSplitRatio] = useState(0.5);
  const [draggingSplit, setDraggingSplit] = useState(false);
  const [orderedIds, setOrderedIds] = useState<string[]>([]);
  const [tabGhost, setTabGhost] = useState<{ id: string; title: string; x: number; y: number; detach: boolean } | null>(null);
  const [detachError, setDetachError] = useState<string | null>(null);
  const [dragOverTabId, setDragOverTabId] = useState<string | null>(null);
  const [dragOverPane, setDragOverPane] = useState<Pane | null>(null);

  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') return;
    const channel = new BroadcastChannel('jsll:workbench-file');
    channel.onmessage = ({ data }) => {
      if (typeof data?.id !== 'string' || data.sessionId !== sessionId) return;
      if (data.type === 'insert' && typeof data.text === 'string') {
        if (!onInsertToComposer?.({ sessionId, text: data.text, attachments: [] })) return;
      } else if (data.type === 'reveal' && typeof data.path === 'string' && Number.isFinite(data.line) && onOpenFile) {
        setPendingEditorReveal({ sessionId, path: data.path, line: data.line, endLine: data.endLine });
        onOpenFile(data.path, 'primary', sessionId);
      } else {
        return;
      }
      channel.postMessage({ type: 'received', id: data.id });
    };
    return () => channel.close();
  }, [onInsertToComposer, onOpenFile, sessionId]);

  const verticalSplit = bodyWidth < VERTICAL_SPLIT_THRESHOLD_PX;

  useEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry) {
        setBodyWidth(entry.contentRect.width);
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!draggingSplit) return;
    let frame = 0;
    const handleMove = (e: MouseEvent) => {
      const el = bodyRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const raw = verticalSplit
        ? (e.clientY - rect.top) / Math.max(1, rect.height)
        : (e.clientX - rect.left) / Math.max(1, rect.width);
      window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(() => setSplitRatio(Math.min(0.78, Math.max(0.22, raw))));
    };
    const handleUp = () => setDraggingSplit(false);
    window.addEventListener('mousemove', handleMove);
    window.addEventListener('mouseup', handleUp);
    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener('mousemove', handleMove);
      window.removeEventListener('mouseup', handleUp);
    };
  }, [draggingSplit, verticalSplit]);

  const orderedTabs = useMemo(() => {
    if (orderedIds.length === 0) return tabs;
    const byId = new Map(tabs.map((t) => [t.id, t]));
    const result: WorkbenchTabState[] = [];
    for (const id of orderedIds) {
      const found = byId.get(id);
      if (found) {
        result.push(found);
        byId.delete(id);
      }
    }
    for (const remaining of byId.values()) {
      result.push(remaining);
    }
    return result;
  }, [tabs, orderedIds]);

  const orderedTabsRef = useRef(orderedTabs);
  orderedTabsRef.current = orderedTabs;

  const handleReorderTab = useCallback(
    (tabId: string, targetIndex: number) => {
      const next = reorderTab(orderedTabs, tabId, targetIndex);
      setOrderedIds(next.map((t) => t.id));
      onReorderTab?.(tabId, targetIndex);
    },
    [orderedTabs, onReorderTab],
  );

  // 已拖出为独立窗口的页签不再在主窗页签条与内容区保留幽灵标签或原位占位卡。
  const dockedTabs = useMemo(
    () => orderedTabs.filter((t) => !t.detachedWindowId),
    [orderedTabs],
  );
  const primaryTabs = useMemo(
    () => dockedTabs.filter((t) => t.pane === 'primary'),
    [dockedTabs],
  );
  const secondaryTabs = useMemo(
    () => dockedTabs.filter((t) => t.pane === 'secondary'),
    [dockedTabs],
  );

  const activePrimaryTab = useMemo(
    () => resolveActiveDockedTab(orderedTabs, 'primary', activePrimaryTabId),
    [orderedTabs, activePrimaryTabId],
  );
  const activeSecondaryTab = useMemo(
    () => resolveActiveDockedTab(orderedTabs, 'secondary', activeSecondaryTabId),
    [orderedTabs, activeSecondaryTabId],
  );

  const pluginWorkbenchSlots = useMemo(
    () => collectActivePluginUiSlots(plugins ?? [], 'workbench.tab'),
    [plugins],
  );

  const renderEmptyMenu = (pane: Pane, replaceTabId?: string | null) => (
    <WorkbenchHomeCards
      pinnedCards={pinnedCards}
      onUpdatePinnedCards={onUpdatePinnedCards}
      onOpenKind={(kind) => onAddTab(kind, pane, null, replaceTabId ?? null)}
      pluginSlots={pluginWorkbenchSlots}
      onOpenPluginTab={({ plugin, declaration }) =>
        onAddPluginTab?.(plugin.manifest.id, declaration.id, declaration.title, pane, replaceTabId ?? null)}
    />
  );

  const renderTabContent = (tab: WorkbenchTabState) => {
    // 页签自带会话（侧边对话打开的更改/文件）时用自己的会话 id 取数与归属，
    // 否则沿用当前主会话。
    const tabSessionId = tab.sessionId ?? sessionId;
    const isActive =
      tab.id === (tab.pane === 'primary' ? activePrimaryTab?.id : activeSecondaryTab?.id);
    switch (tab.kind) {
      case 'menu':
        return renderEmptyMenu(tab.pane, tab.id);
      case 'explorer':
        return (
          <ExplorerPane
            htmlFileClickPreview={browserSettings?.htmlFileClickPreview ?? true}
            sessionId={tabSessionId}
            workspaceRoot={workspaceRoot}
            initialFilePath={tab.selectedFilePath}
            onOpenFile={
              onOpenFile
                ? (path) => onOpenFile(path, tab.pane, tab.sessionId ?? null)
                : undefined
            }
            onOpenInBrowser={
              onOpenInBrowser
                ? (path) => onOpenInBrowser(path, tab.pane, tab.sessionId ?? null)
                : undefined
            }
          />
        );
      case 'changes':
        return (
          <ChangesPane
            key={tabSessionId}
            sessionId={tabSessionId}
            sessionFileChanges={tabSessionId === sessionId ? sessionFileChanges : undefined}
            selectedFilePath={tab.selectedFilePath}
            selectedChangeId={tab.selectedChangeId}
            onRestoreChange={onRestoreChange}
            restoringChangeId={restoringChangeId}
            onOpenReview={onOpenReview}
          />
        );
      case 'terminal':
        return (
          <TerminalPane
            sessionId={tabSessionId}
            workspaceRoot={workspaceRoot}
            themeMode={themeMode}
            tabId={tab.id}
            ptyId={tab.ptyId}
            onPtyChange={onTabPtyChange}
          />
        );
      case 'editor':
        return tab.selectedFilePath ? (
          <EditorPane
            sessionId={tabSessionId}
            filePath={tab.selectedFilePath}
            themeMode={themeMode}
            active={isActive}
            onOpenInBrowser={
              onOpenInBrowser
                ? (path) => onOpenInBrowser(path, tab.pane, tab.sessionId ?? null)
                : undefined
            }
            onDirtyChange={(dirty) => onTabDirtyChange?.(tab.id, dirty)}
            onActiveFileChange={(nextPath) => {
              if (onTabFileChange) {
                onTabFileChange(tab.id, nextPath);
                return;
              }
              const title = nextPath
                ? nextPath.split(/[\\/]/u).pop() || nextPath
                : TAB_KIND_META.editor.title;
              void setTabFile(tab.id, nextPath, title).catch(() => {});
            }}
          />
        ) : (
          <div className="p-4 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
            {t('workbench.pickFileToOpen')}
          </div>
        );
      case 'side-chat':
        return (
          <div className="h-full w-full overflow-hidden">
            {renderSideChat
              ? renderSideChat(tab, isActive)
              : (
                <div className="p-4 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                  {t('workbench.sideChatUnavailable')}
                </div>
              )}
          </div>
        );
      case 'team':
        return (
          <div className="h-full w-full overflow-hidden">
            {renderTeamBoard
              ? renderTeamBoard(tab, isActive)
              : (
                <div className="p-4 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                  {t('workbench.teamUnavailable')}
                </div>
              )}
          </div>
        );
      case 'subagent-session':
        return (
          <div className="h-full w-full overflow-hidden">
            {renderSubagentSession
              ? renderSubagentSession(tab, isActive)
              : (
                <div className="p-4 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                  {t('workbench.subagentUnavailable')}
                </div>
              )}
          </div>
        );
      case 'review':
        return (
          <div className="h-full w-full overflow-hidden">
            {renderCodeReview
              ? renderCodeReview(tab, isActive)
              : (
                <div className="p-4 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                  {t('workbench.reviewMainOnly')}
                </div>
              )}
          </div>
        );
      case 'browser':
        return (
          <BrowserPane
            onHandbackContinue={onHandbackContinue}
            browserSettings={browserSettings}
            paneId={tab.id}
            sessionId={tabSessionId}
            active={isActive}
            initialUrl={tab.initialUrl ?? undefined}
            navigationNonce={tab.initialUrlNonce ?? 0}
            onInsertToComposer={onInsertToComposer}
          />
        );
      case 'plugin':
        return (
          <div className="h-full w-full overflow-y-auto thin-scrollbar p-3">
            <PluginSlotRenderer
              slot="workbench.tab"
              active={isActive}
              plugins={plugins ?? []}
              filterPluginId={tab.selectedPluginId}
              filterSlotId={tab.selectedSlotId}
              onAskAi={onAskAi}
              onComposerInsert={onPluginComposerInsert}
              emptyFallback={
                <div className="p-4 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                  {t('workbench.pluginTabUnavailable')}
                </div>
              }
            />
          </div>
        );
      case 'external-cli':
        return (
          <ExternalCliPane
            sessionId={tabSessionId}
            workspaceRoot={workspaceRoot}
            focusTaskId={tab.selectedExternalCliTaskId ?? null}
            onInsertToComposer={onInsertExternalCliSummary}
          />
        );
    }
  };

  const renderPaneBody = (pane: Pane, paneTabs: WorkbenchTabState[], currentId: string | null) => {
    if (paneTabs.length === 0) {
      return renderEmptyMenu(pane, null);
    }
    return (
      <div className="relative h-full w-full min-h-0">
        {paneTabs.map((tab) => {
          const isActive = tab.id === currentId;
          return (
            <div
              key={tab.id}
              role="tabpanel"
              aria-label={resolveWorkbenchTabTitle(tab)}
              className={
                isActive
                  ? 'h-full w-full min-h-0'
                  : 'absolute inset-0 h-full w-full min-h-0 pointer-events-none'
              }
              style={isActive ? undefined : { visibility: 'hidden' }}
            >
              {renderTabContent(tab)}
            </div>
          );
        })}
      </div>
    );
  };

  const readDragPayload = (event: React.DragEvent): {
    tabId: string | null;
    detachedWindowId: string | null;
  } => {
    const raw =
      event.dataTransfer?.getData(WORKBENCH_TAB_DRAG_MIME) ??
      event.dataTransfer?.getData('text/plain') ??
      '';
    const parsed = parseWorkbenchTabDragPayload(raw);
    if (parsed) {
      return {
        tabId: parsed.tabId,
        detachedWindowId: parsed.detachedWindowId ?? null,
      };
    }
    const plain = raw.trim();
    return {
      tabId: plain || null,
      detachedWindowId: null,
    };
  };

  const isDetachPoint = (event: PointerEvent, bar: HTMLDivElement | null) => {
    if (!layoutEnabled || !onDetachTab) return false;
    const barBounds = bar?.getBoundingClientRect();
    if (isFullscreen) return !!barBounds && event.clientY >= barBounds.bottom + 64;
    const bounds = sectionRef.current?.getBoundingClientRect();
    return !!bounds && (event.clientX < bounds.left || event.clientX > bounds.right ||
      event.clientY < bounds.top || event.clientY > bounds.bottom);
  };

  const requestDetach = (tab: WorkbenchTabState, bounds?: WindowBounds) => {
    const result = canDetachTab(tab);
    setDetachError(result.ok ? null : result.reason);
    if (result.ok) onDetachTab?.(tab.id, bounds);
  };

  useEffect(() => () => stopTabDragRef.current?.(), []);

  const startTabDrag = (event: React.PointerEvent, tab: WorkbenchTabState, title: string, bar: HTMLDivElement) => {
    stopTabDragRef.current?.();
    const supportsDetach = isDetachableTabKind(tab.kind);
    const { pointerId, clientX: startX, clientY: startY } = event;
    let moved = false;
    let ordered = orderedTabsRef.current;
    const original = ordered;
    const order = (items: WorkbenchTabState[]) => items.map((item) => item.id);
    const cleanUp = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', release);
      window.removeEventListener('pointercancel', cancel);
      window.removeEventListener('blur', cancel);
      stopTabDragRef.current = null;
    };
    const cancel = () => {
      cleanUp();
      setTabGhost(null);
      if (moved) setOrderedIds(order(original));
    };
    const move = (pointer: PointerEvent) => {
      if (pointer.pointerId !== pointerId) return;
      if (!moved) {
        if (Math.hypot(pointer.clientX - startX, pointer.clientY - startY) < 7) return;
        moved = true;
        bar.setPointerCapture?.(pointerId);
      }
      const detach = supportsDetach && isDetachPoint(pointer, bar);
      setTabGhost({ id: tab.id, title, x: pointer.clientX, y: pointer.clientY, detach });
      if (detach) return;
      const target = document.elementFromPoint(pointer.clientX, pointer.clientY)?.closest<HTMLElement>('[data-workbench-tab-id]');
      if (!target || !bar.contains(target)) return;
      const targetIndex = ordered.findIndex((item) => item.id === target.dataset.workbenchTabId);
      const sourceIndex = ordered.findIndex((item) => item.id === tab.id);
      if (targetIndex < 0 || targetIndex === sourceIndex) return;
      const rect = target.getBoundingClientRect();
      const midpoint = rect.left + rect.width / 2;
      if (targetIndex > sourceIndex ? pointer.clientX < midpoint : pointer.clientX > midpoint) return;
      ordered = reorderTab(ordered, tab.id, targetIndex);
      setOrderedIds(order(ordered));
    };
    const release = (pointer: PointerEvent) => {
      if (pointer.pointerId !== pointerId) return;
      cleanUp();
      if (!moved) return;
      setTabGhost(null);
      suppressClick.current = true;
      if (supportsDetach && isDetachPoint(pointer, bar)) {
        setOrderedIds(order(original));
        requestDetach(tab, {
          x: Math.round(pointer.screenX),
          y: Math.round(pointer.screenY),
          width: 900,
          height: 640,
        });
      } else {
        const index = ordered.findIndex((item) => item.id === tab.id);
        if (index !== original.findIndex((item) => item.id === tab.id)) onReorderTab?.(tab.id, index);
      }
    };
    stopTabDragRef.current = cleanUp;
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', release);
    window.addEventListener('pointercancel', cancel);
    window.addEventListener('blur', cancel);
  };

  const renderTabBar = (pane: Pane, paneTabs: WorkbenchTabState[], currentId: string | null) => {
    const barRef = pane === 'primary' ? primaryTabBarRef : secondaryTabBarRef;
    const isDropHighlight = dragOverPane === pane;
    return (
      <div
        ref={barRef}
        data-testid={`workbench-tabbar-${pane}`}
        data-drop-active={isDropHighlight ? 'true' : 'false'}
        onDragEnter={(event) => {
          event.preventDefault();
          if (dragOverPane !== pane) setDragOverPane(pane);
        }}
        onDragOver={(event) => {
          event.preventDefault();
          if (event.dataTransfer) {
            event.dataTransfer.dropEffect = 'move';
          }
          if (dragOverPane !== pane) setDragOverPane(pane);
        }}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
            setDragOverPane((prev) => (prev === pane ? null : prev));
            setDragOverTabId(null);
          }
        }}
        onDrop={(event) => {
          event.preventDefault();
          const { tabId: droppedTabId, detachedWindowId } = readDragPayload(event);
          setDragOverPane(null);
          setDragOverTabId(null);
          if (detachedWindowId) {
            onReattachDetached?.(detachedWindowId);
            return;
          }
          if (droppedTabId) {
            const lastPaneTab = paneTabs[paneTabs.length - 1];
            const targetIdx = lastPaneTab
              ? orderedTabs.findIndex((t) => t.id === lastPaneTab.id)
              : orderedTabs.length - 1;
            if (targetIdx >= 0) {
              handleReorderTab(droppedTabId, targetIdx);
            }
          }
        }}
        className={[
          'flex items-center gap-1 px-2 py-1 border-b shrink-0 transition-colors duration-[var(--duration-micro)]',
          isDropHighlight
            ? 'border-[var(--focus-ring)] bg-[var(--bg-hover)] ring-1 ring-inset ring-[var(--focus-ring)]'
            : 'border-[var(--border-hairline)] bg-[var(--bg-subtle)]',
        ].join(' ')}
      >
        <Tabs
          ariaLabel={pane === 'primary' ? t('workbench.workbenchTabs') : t('workbench.secondaryTabs')}
          className="flex-1 pr-1.5"
          value={currentId ?? ''}
          onValueChange={(tabId) => onSelectTab(tabId, pane)}
          items={paneTabs.map((tab) => {
            const pluginSlot = tab.kind === 'plugin' && pluginWorkbenchSlots.find(({ plugin, declaration }) =>
              plugin.manifest.id === tab.selectedPluginId && declaration.id === tab.selectedSlotId,
            );
            return {
              value: tab.id,
              label: resolveWorkbenchTabTitle(tab),
              icon: resolveWorkbenchTabIcon(
                tab.kind,
                tab.selectedFilePath,
                16,
                pluginSlot ? (pluginSlot.declaration.icon ?? pluginSlot.plugin.manifest.icon) : undefined,
              ),
              suffix: tab.dirty ? (
                <span className="text-[var(--status-warning)]" title={t('workbench.unsavedChanges')}>●</span>
              ) : null,
            };
          })}
          renderItem={(item, trigger, isActive) => {
            const tab = paneTabs.find((candidate) => candidate.id === item.value)!;
            const title = resolveWorkbenchTabTitle(tab);
            const supportsDetach = layoutEnabled && Boolean(onDetachTab) && isDetachableTabKind(tab.kind);
            const isBeingDragged = tabGhost?.id === tab.id;
            const isDragTarget = dragOverTabId === tab.id && !isBeingDragged;
            return (
              <ContextMenuRoot key={tab.id}>
                <ContextMenuTrigger>
                <div
                  data-workbench-tab-id={tab.id}
                  data-sliding-active={isActive ? 'true' : undefined}
                  onPointerDown={(event) => {
                    suppressClick.current = false;
                    if (!event.isPrimary || event.button !== 0 || (event.target as Element).closest('[data-tab-action]')) return;
                    const bar = barRef.current;
                    if (bar) startTabDrag(event, tab, title, bar);
                  }}
                  onClickCapture={(event) => {
                    if (!suppressClick.current) return;
                    suppressClick.current = false;
                    event.preventDefault();
                    event.stopPropagation();
                  }}
                  onDragOver={(event) => {
                    event.preventDefault();
                    if (event.dataTransfer) {
                      event.dataTransfer.dropEffect = 'move';
                    }
                    if (dragOverPane !== pane) setDragOverPane(pane);
                    if (dragOverTabId !== tab.id) setDragOverTabId(tab.id);
                  }}
                  onDrop={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    const { tabId: droppedTabId, detachedWindowId } = readDragPayload(event);
                    setDragOverPane(null);
                    setDragOverTabId(null);
                    if (detachedWindowId) {
                      onReattachDetached?.(detachedWindowId);
                      const targetIdx = orderedTabs.findIndex((t) => t.id === tab.id);
                      if (droppedTabId && targetIdx >= 0) {
                        handleReorderTab(droppedTabId, targetIdx);
                      }
                      return;
                    }
                    if (droppedTabId && droppedTabId !== tab.id) {
                      const targetIdx = orderedTabs.findIndex((t) => t.id === tab.id);
                      if (targetIdx >= 0) {
                        handleReorderTab(droppedTabId, targetIdx);
                      }
                    }
                  }}
                  title={t(supportsDetach ? 'workbench.dragTabNamed' : 'workbench.reorderTabNamed', { title })}
                  className={[
                    'group relative z-10 inline-flex shrink-0 touch-none select-none items-center pr-1 border rounded-[var(--radius-control)]',
                    isActive ? 'border-[var(--border-strong)]' : 'border-transparent',
                    isBeingDragged ? 'opacity-60' : '',
                    isDragTarget ? 'ring-1 ring-[var(--focus-ring)]' : '',
                  ].join(' ')}
                >
                  {trigger}
                  <button
                    type="button"
                    data-tab-action
                    aria-label={t('workbench.closeTabNamed', { title })}
                    title={t('workbench.closeTabNamed', { title })}
                    onClick={() => onCloseTab(tab.id)}
                    className="p-0.5 rounded-[var(--radius-tag)] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                  >
                    <X className="icon-14" aria-hidden="true" />
                  </button>
                </div>
                </ContextMenuTrigger>
                <ContextMenuContent>
                  {(() => {
                    const tabFilePaths = resolveTabFilePaths(tab.selectedFilePath, workspaceRoot);
                    if (!tabFilePaths) return null;
                    return (
                      <>
                        <ContextMenuItem
                          title={t('workbench.tabCopyAbsolutePath')}
                          onSelect={() => void handleCopyTabPath(tabFilePaths.absolutePath, t('workbench.tabPathCopied'))}
                        />
                        <ContextMenuItem
                          title={t('workbench.tabCopyRelativePath')}
                          onSelect={() => void handleCopyTabPath(tabFilePaths.relativePath, t('workbench.tabRelativePathCopied'))}
                        />
                        <ContextMenuItem
                          title={t('workbench.tabRevealInExplorer')}
                          onSelect={() => void handleRevealTabFile(tab.selectedFilePath!)}
                        />
                        <ContextMenuSeparator />
                      </>
                    );
                  })()}
                  {supportsDetach ? (
                    <ContextMenuItem title={t('workbench.detachInWindow')} onSelect={() => requestDetach(tab)} />
                  ) : null}
                  <ContextMenuItem title={t('workbench.splitTabRight')} disabled={pane === 'secondary' || tab.kind === 'side-chat' || tab.kind === 'team' || tab.kind === 'review'} onSelect={() => {
                    if (!splitOpen) onToggleSplit();
                    if (tab.kind === 'plugin' && tab.selectedPluginId && tab.selectedSlotId) {
                      onAddPluginTab?.(tab.selectedPluginId, tab.selectedSlotId, title, 'secondary');
                    } else {
                      onAddTab(tab.kind, 'secondary', tab.selectedFilePath);
                    }
                  }} />
                  <ContextMenuItem title={t('workbench.closeOtherTabs')} disabled={paneTabs.length < 2} onSelect={() => {
                    for (const other of paneTabs) if (other.id !== tab.id) onCloseTab(other.id);
                  }} />
                </ContextMenuContent>
              </ContextMenuRoot>
            );
          }}
        />

        <IconButton
          label={t('workbench.newWorkbenchTab')}
          size="sm"
          className="w-7 h-7 shrink-0 ml-1"
          onClick={() => onAddTab('menu', pane)}
        >
          <Plus className="icon-16" aria-hidden="true" />
        </IconButton>
      </div>
    );
  };

  return (
    <section
      ref={sectionRef}
      aria-label={t('workbench.rightWorkbench')}
      data-fullscreen={isFullscreen ? 'true' : undefined}
      className="shell-pane-workbench h-full flex flex-col overflow-hidden"
    >
      {tabGhost ? createPortal(
        <div
          data-overlay-open
          role="status"
          className="pointer-events-none fixed z-[100] rounded-[var(--radius-control)] border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-1.5 text-[length:var(--fs-xs)] text-[var(--text-primary)] opacity-85 shadow-[var(--shadow-popover)]"
          style={{ left: tabGhost.x + 12, top: tabGhost.y + 12 }}
        >
          {tabGhost.title} · {t(tabGhost.detach ? 'workbench.detachOnRelease' : 'workbench.reorderTabHint')}
        </div>, document.body,
      ) : null}
      {detachError ? (
        <button type="button" role="status" className="px-3 py-1 text-[var(--status-warning)] text-[length:var(--fs-xs)]" onClick={() => setDetachError(null)}>
          {detachError}
        </button>
      ) : null}
      <div
        onDragOver={(event) => {
          event.preventDefault();
          if (dragOverPane !== 'primary') setDragOverPane('primary');
        }}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
            setDragOverPane((prev) => (prev === 'primary' ? null : prev));
          }
        }}
        onDrop={(event) => {
          const { detachedWindowId } = readDragPayload(event);
          if (detachedWindowId) {
            event.preventDefault();
              setDragOverPane(null);
            onReattachDetached?.(detachedWindowId);
          }
        }}
        data-window-controls=""
        className="window-topbar @container/workbench-topbar flex items-center gap-2 pl-2 shrink-0"
      >
        <span className="hidden min-w-0 flex-1 truncate text-[length:var(--fs-sm)] font-semibold text-[var(--text-primary)] @min-[340px]/workbench-topbar:block">
          {t('workbench.shellWorkbench')}
        </span>
        <div className="ml-auto flex shrink-0 items-center gap-1 [&>button]:size-[32px] @max-[128px]/workbench-topbar:gap-0">
          <IconButton
            label={splitOpen ? t('workbench.closeSplit') : t('workbench.openSplit')}
            size="sm"
            active={splitOpen}
            onClick={onToggleSplit}
          >
            <Columns2 className="icon-16" aria-hidden="true" />
          </IconButton>
          <IconButton
            label={isFullscreen ? t('workbench.exitFullscreen') : t('workbench.fullscreenWorkbench')}
            size="sm"
            active={isFullscreen}
            onClick={onToggleFullscreen}
          >
            {isFullscreen ? (
              <Minimize2 className="icon-16" aria-hidden="true" />
            ) : (
              <Maximize2 className="icon-16" aria-hidden="true" />
            )}
          </IconButton>
          <IconButton label={t('workbench.closeWorkbench')} size="sm" onClick={onCloseWorkbench}>
            <PanelRightClose className="icon-18" aria-hidden="true" />
          </IconButton>
        </div>
      </div>

      <div
        ref={bodyRef}
        className={['flex-1 min-h-0 flex', verticalSplit ? 'flex-col' : 'flex-row'].join(' ')}
      >
        <div
          style={
            splitOpen
              ? verticalSplit
                ? { height: `${splitRatio * 100}%` }
                : { width: `${splitRatio * 100}%` }
              : { width: '100%', height: '100%' }
          }
          className="min-w-0 min-h-0 flex flex-col overflow-hidden"
        >
          {renderTabBar('primary', primaryTabs, activePrimaryTab?.id ?? null)}
          <div className="flex-1 min-h-0 overflow-hidden">
            {renderPaneBody('primary', primaryTabs, activePrimaryTab?.id ?? null)}
          </div>
        </div>

        {splitOpen ? (
          <>
            <div
              role="separator"
              aria-orientation={verticalSplit ? 'horizontal' : 'vertical'}
              aria-label={t('workbench.resizeSplit')}
              onMouseDown={() => setDraggingSplit(true)}
              className={[
                'shrink-0 bg-[var(--border-hairline)] hover:bg-[var(--focus-ring)] transition-colors',
                verticalSplit ? 'h-1 w-full cursor-row-resize' : 'w-1 h-full cursor-col-resize',
              ].join(' ')}
            />
            <div className="flex-1 min-w-0 min-h-0 flex flex-col overflow-hidden">
              {renderTabBar('secondary', secondaryTabs, activeSecondaryTab?.id ?? null)}
              <div className="flex-1 min-h-0 overflow-hidden">
                {renderPaneBody('secondary', secondaryTabs, activeSecondaryTab?.id ?? null)}
              </div>
            </div>
          </>
        ) : null}
      </div>
    </section>
  );
};
