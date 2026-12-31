import { t } from '@shared/i18n';
import { useCallback, useEffect, useState, type RefObject } from 'react';
import type { FileChange, SessionDetail } from '@shared/contracts';
import type { SettingsSectionId } from '@shared/settings-sections';
import type { WorkbenchTabKind } from '@renderer/types/bridge';
import { getBridgeOrNull, requireBridge } from '@renderer/services/host-bridge';
import type { useToast } from '@renderer/components/ui/Toast';
import { setPendingEditorReveal } from '@renderer/components/workbench/editor-reveal-store';
import { TAB_KIND_META } from '@renderer/components/workbench/tab-meta';
import { editorTabTitle } from '@renderer/components/workbench/editor-tabs';
import type { WorkbenchTabState } from '@shared/workbench-window';
import {
  addTab as layoutAddTab,
  closeTab as layoutCloseTab,
  patchMain as layoutPatchMain,
  selectTab as layoutSelectTab,
} from '@renderer/services/workbench-layout-client';

export type OpenChatFile = (
  filePath: string, line?: number, column?: number, endLine?: number, ownerSessionId?: string | null,
) => void;

const latestChatFileIntent = new Map<string, number>();

function beginChatFileIntent(sessionId: string): number {
  const seq = (latestChatFileIntent.get(sessionId) ?? 0) + 1;
  latestChatFileIntent.set(sessionId, seq);
  return seq;
}

function isLatestChatFileIntent(sessionId: string, seq: number): boolean {
  return latestChatFileIntent.get(sessionId) === seq;
}

async function runChatFileOpen(
  sessionId: string, filePath: string,
  line: number | undefined, column: number | undefined, endLine: number | undefined,
  seq: number, openFile: (resolvedPath: string) => Promise<void>,
): Promise<void> {
  const bridge = getBridgeOrNull();
  if (!bridge?.workbenchResolveFile) throw new Error(t('workbench.sessionWindowHostUnavailable'));
  const resolved = await bridge.workbenchResolveFile({ sessionId, targetPath: filePath });
  // 同一会话内只执行最后一次点击的异步结果，避免先点的慢 IPC 返回后抢走页签、行号或跨窗广播。
  if (!isLatestChatFileIntent(sessionId, seq)) return;
  if (resolved.isDirectory) {
    if (!bridge.workbenchRevealInFolder) throw new Error(t('workbench.tabRevealFailed'));
    await bridge.workbenchRevealInFolder({ sessionId, targetPath: resolved.path });
    return;
  }
  // U12：先写定位再开页签，冷挂载 EditorPane 首次 peek 即可拿到目标行。
  if (line !== undefined && Number.isFinite(line) && line >= 1) {
    setPendingEditorReveal({ sessionId, path: resolved.path, line, column, endLine });
  }
  await openFile(resolved.path);
}

export async function openDetachedChatFile(
  sessionId: string, filePath: string, line?: number, column?: number, endLine?: number,
  layout?: { addTab: typeof layoutAddTab; focusMain: () => Promise<unknown> },
): Promise<void> {
  const bridge = getBridgeOrNull();
  if (layout) {
    if (!layout.addTab || !layout.focusMain || !bridge?.workbenchLayoutGet) {
      throw new Error(t('workbench.sessionWindowHostUnavailable'));
    }
  } else if (!bridge?.workbenchLayoutAddTab || !bridge.workbenchLayoutFocusMain) {
    throw new Error(t('workbench.sessionWindowHostUnavailable'));
  }
  const seq = beginChatFileIntent(sessionId);
  try {
    await runChatFileOpen(sessionId, filePath, line, column, endLine, seq, async (resolvedPath) => {
      const input = {
        kind: 'editor', pane: 'primary', title: editorTabTitle(resolvedPath),
        selectedFilePath: resolvedPath, sessionId, reuse: 'kind',
      } as const;
      if (layout) {
        await layout.addTab(input);
        await layout.focusMain();
      } else if (bridge?.workbenchLayoutAddTab && bridge.workbenchLayoutFocusMain) {
        await bridge.workbenchLayoutAddTab(input);
        await bridge.workbenchLayoutFocusMain();
      }
    });
  } catch (err) {
    if (isLatestChatFileIntent(sessionId, seq)) throw err;
  }
}

interface WorkbenchActionInputs {
  workbenchTabs: WorkbenchTabState[];
  workbenchOpen: boolean;
  workbenchSplit: boolean;
  workbenchTabsRef: RefObject<WorkbenchTabState[]>;
  activeSessionIdRef: RefObject<string | null>;
  activeDetailRef: RefObject<SessionDetail | null>;
  activeWorkspaceRoot: string | null;
  setHostError: (error: unknown) => void;
  toast: ReturnType<typeof useToast>;
  onOpenSettings?: (section?: SettingsSectionId) => void;
  onOpenScratchpad?: () => void;
}

export function useWorkbenchActions({
  workbenchTabs, workbenchOpen, workbenchSplit, workbenchTabsRef,
  activeSessionIdRef, activeDetailRef, activeWorkspaceRoot, setHostError, toast,
  onOpenSettings, onOpenScratchpad,
}: WorkbenchActionInputs) {
  const [btwRequest, setBtwRequest] = useState<{ parentSessionId: string; sessionId?: string } | null>(null);
  const [reviewRequest, setReviewRequest] = useState<{ sessionId: string; nonce: number; instructions: string | null } | null>(null);
  const handleAddWorkbenchTab = useCallback(
    (
      kind: WorkbenchTabKind,
      pane: 'primary' | 'secondary' = 'primary',
      selectedFilePath?: string | null,
      replaceTabId?: string | null,
      open?: boolean,
    ) => {
      if (kind === 'side-chat' && !activeSessionIdRef.current) {
        toast?.show({ tone: 'info', message: t('errors.hookBtwMainSession') });
        return;
      }
      // 单例页签（侧边对话 / 团队看板）：无论新建还是替换，全窗只允许一个。
      // 原来只在 !replaceTabId 时判重，「新标签页」菜单（带 replaceTabId）会建出第二个。
      if (kind === 'side-chat' || kind === 'team' || kind === 'review' || kind === 'external-cli') {
        const existing = workbenchTabs.find((tab) => tab.kind === kind);
        if (existing && existing.id !== replaceTabId) {
          if (open !== false && !workbenchOpen) void layoutPatchMain({ open: true }).catch(() => undefined);
          if (open !== false) void layoutSelectTab(existing.id, existing.pane).catch(() => undefined);
          return;
        }
      }
      // 标题取页签元数据真源，不另存一份（避免改名后三处漂移）。
      // 页签真源在主进程：这里只提交意图，快照随后由广播/返回值覆盖本地视图。
      void layoutAddTab({
        kind,
        pane,
        title: TAB_KIND_META[kind].title,
        selectedFilePath: selectedFilePath ?? null,
        replaceTabId: replaceTabId ?? null,
        ...(open !== undefined ? { open } : {}),
      }).catch((err) => setHostError(err));
    },
    [workbenchTabs, workbenchOpen, toast],
  );

  const openBtw = (parentSessionId: string, sessionId?: string, keepOriginVisible = false) => {
    if (activeSessionIdRef.current !== parentSessionId) return;
    setBtwRequest({ parentSessionId, sessionId });
    handleAddWorkbenchTab('side-chat', 'primary', undefined, undefined, !keepOriginVisible);
  };

  const handleAddPluginWorkbenchTab = useCallback(
    (
      pluginId: string,
      slotId: string,
      title: string,
      pane: 'primary' | 'secondary' = 'primary',
      replaceTabId?: string | null,
    ) => {
      if (!activeSessionIdRef.current) {
        toast?.show({ tone: 'info', message: t('errors.hookPluginTabNeedsSession') });
        return;
      }
      const existing = workbenchTabs.find(
        (tab) =>
          tab.kind === 'plugin' &&
          tab.pane === pane &&
          tab.selectedPluginId === pluginId &&
          tab.selectedSlotId === slotId,
      );
      if (existing && existing.id !== replaceTabId) {
        if (!workbenchOpen) void layoutPatchMain({ open: true }).catch(() => undefined);
        void layoutSelectTab(existing.id, existing.pane).catch(() => undefined);
        return;
      }
      void layoutAddTab({
        kind: 'plugin',
        pane,
        title,
        selectedPluginId: pluginId,
        selectedSlotId: slotId,
        replaceTabId: replaceTabId ?? null,
        reuse: null,
      }).catch((err) => setHostError(err));
    },
    [workbenchTabs, workbenchOpen, toast, setHostError],
  );

  const handleOpenExternalCli = useCallback((focusTaskId?: string | null) => {
    void layoutAddTab({
      kind: 'external-cli',
      pane: 'primary',
      title: TAB_KIND_META['external-cli'].title,
      selectedExternalCliTaskId: focusTaskId ?? null,
      reuse: 'kind',
    }).catch((err) => setHostError(err));
  }, [setHostError]);

  /**
   * 打开团队看板：复用同窗唯一的团队页签，并把工作台展开。
   *
   * 为什么要「单例 + 复用」：看板是**这个会话的唯一一块**协作视图，
   * 开出两个页签会让用户不确定哪块在跟着新留言刷新（两块其实都刷，但看起来像两个队）。
   */
  const handleOpenTeamBoard = useCallback(() => {
    const existing = workbenchTabsRef.current.find((tab) => tab.kind === 'team');
    if (existing) {
      if (!workbenchOpen) void layoutPatchMain({ open: true }).catch(() => undefined);
      void layoutSelectTab(existing.id, existing.pane).catch(() => undefined);
      return;
    }
    void layoutAddTab({
      kind: 'team',
      pane: 'primary',
      title: TAB_KIND_META.team.title,
      reuse: 'kind',
    }).catch((err) => setHostError(err));
  }, [workbenchOpen]);

  /** 代码审查是主窗单例页签；带参数打开时同时更新面板的预填指令。 */
  const handleOpenCodeReview = useCallback((initialInstructions?: string | null) => {
    const sessionId = activeSessionIdRef.current;
    if (!sessionId) {
      toast?.show({ tone: 'info', message: t('workbench.reviewNeedsSession') });
      return;
    }
    setReviewRequest((current) => ({
      sessionId,
      nonce: (current?.nonce ?? 0) + 1,
      instructions: initialInstructions?.trim() || null,
    }));
    const existing = workbenchTabsRef.current.find((tab) => tab.kind === 'review');
    if (existing) {
      if (!workbenchOpen) void layoutPatchMain({ open: true }).catch(() => undefined);
      void layoutSelectTab(existing.id, existing.pane).catch(() => undefined);
      return;
    }
    void layoutAddTab({
      kind: 'review',
      pane: 'primary',
      title: TAB_KIND_META.review.title,
      reuse: 'kind',
    }).catch((err) => setHostError(err));
  }, [toast, workbenchOpen]);

  /**
   * 资源管理器点开文件：同一分栏内按路径复用编辑器页签，避免同一文件开出多个页签。
   * 工作台未打开时先打开它，保证用户看得见结果。
   */
  const handleOpenWorkbenchFile = useCallback(
    (
      filePath: string,
      pane: 'primary' | 'secondary' = 'primary',
      ownerSessionId: string | null = null,
    ) => {
      const fileName = editorTabTitle(filePath);
      // 编辑器面板自身支持同一页签内多文件，因此按「分栏 + 归属会话」复用同一个
      // 编辑器页签（reuse: 'kind'），新文件交给面板内部累积；
      // 侧边对话打开的文件按侧边会话归属（读取守卫与保存记录都走它自己的会话）。
      void layoutAddTab({
        kind: 'editor',
        pane,
        title: fileName,
        selectedFilePath: filePath,
        sessionId: ownerSessionId ?? null,
        reuse: 'kind',
      }).catch((err) => setHostError(err));
    },
    [],
  );

  const handleOpenWorkspaceFileFromChat = useCallback<OpenChatFile>(
    (filePath, line, column, endLine, ownerSessionId) => {
      const trimmed = filePath.trim();
      if (!trimmed) return;
      const targetSessionId = ownerSessionId ?? activeSessionIdRef.current;
      if (getBridgeOrNull()?.workbenchResolveFile) {
        if (!targetSessionId) {
          setHostError(new Error(t('workbench.sessionWindowHostUnavailable')));
          return;
        }
        const seq = beginChatFileIntent(targetSessionId);
        void runChatFileOpen(
          targetSessionId, filePath, line, column, endLine, seq,
          (resolvedPath) => { handleOpenWorkbenchFile(resolvedPath, 'primary', targetSessionId); return Promise.resolve(); },
        ).catch((err) => {
          if (isLatestChatFileIntent(targetSessionId, seq)) setHostError(err);
        });
        return;
      }
      const isAbsolutePath = /^([A-Za-z]:[\\/]|\\\\|\/)/.test(trimmed);
      const current = activeDetailRef.current?.session;
      const baseRoot = current?.id === targetSessionId ? current?.workspaceRoot
        : targetSessionId === activeSessionIdRef.current ? activeWorkspaceRoot : null;
      let resolvedPath = trimmed;
      if (!isAbsolutePath && baseRoot) {
        const cleanRoot = baseRoot.replace(/[\\/]+$/u, '');
        const sep = cleanRoot.includes('\\') ? '\\' : '/';
        const cleanRel = trimmed.replace(/^\.[\\/]/u, '').replace(/[\\/]+/gu, sep);
        resolvedPath = `${cleanRoot}${sep}${cleanRel}`;
      }
      // U12：在打开页签之前先行写入持久化行号队列，冷挂载完成并绑定对应模型后再精确消费定位。
      if (typeof line === 'number' && Number.isFinite(line) && line >= 1) {
        setPendingEditorReveal({
          sessionId: targetSessionId,
          path: resolvedPath,
          line,
          column,
          endLine,
        });
      }
      handleOpenWorkbenchFile(resolvedPath, 'primary', targetSessionId);
    },
    [activeDetailRef, activeSessionIdRef, activeWorkspaceRoot, handleOpenWorkbenchFile, setHostError],
  );

  const handleOpenHtmlInBrowser = useCallback(
    async (
      filePath: string,
      pane: 'primary' | 'secondary' = 'primary',
      ownerSessionId: string | null = null,
      webUrl = false,
    ) => {
      try {
        const targetSessionId = ownerSessionId || activeSessionIdRef.current;
        if (!targetSessionId) {
          throw new Error(t('errors.hookBrowserTabNeedsSession'));
        }
        const bridge = requireBridge();
        if (!webUrl && !bridge.workbenchServeHtmlForBrowser) {
          throw new Error(t('errors.hookHtmlPreviewUnavailable'));
        }
        const existingBrowserTab = workbenchTabsRef.current.find(
          (tab) =>
            tab.kind === 'browser' &&
            tab.pane === pane &&
            tab.sessionId === targetSessionId,
        );
        const webTarget = webUrl ? new URL(filePath) : null;
        if (webTarget && (!['http:', 'https:'].includes(webTarget.protocol) ||
            webTarget.username || webTarget.password)) return;
        const { url, title } = webTarget
          ? { url: webTarget.href, title: webTarget.hostname }
          : await bridge.workbenchServeHtmlForBrowser!({
              sessionId: targetSessionId,
              targetPath: filePath,
              ...(existingBrowserTab ? { tabId: existingBrowserTab.id } : {}),
            });
        const fileName = editorTabTitle(filePath);
        await layoutAddTab({
          kind: 'browser',
          pane,
          title: title || fileName,
          initialUrl: url,
          sessionId: targetSessionId,
          reuse: 'kind',
          open: true,
        });
      } catch (err) {
        setHostError(err);
      }
    },
    [],
  );

  const handleCloseWorkbenchTab = useCallback(async (tabId: string) => {
    // 关闭页签同时回收其终端与独立窗口（主进程按布局执行）。
    await layoutCloseTab(tabId);
    window.requestAnimationFrame(() => {
      const workbench = document.querySelector('.workbench-enter');
      const next = workbench?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
        ?? workbench?.querySelector<HTMLElement>('[role="tab"]')
        ?? document.querySelector<HTMLElement>('.inline-markdown-editor');
      next?.focus({ preventScroll: true });
    });
  }, []);

  const handleOpenWorkbench = useCallback(() => {
    // 首次打开时主进程会补一个「新标签页」页签。
    void layoutPatchMain({ open: true }).catch((err) => setHostError(err));
  }, []);

  /**
   * 打开「更改」页签并定位到某条改动。
   * ownerSessionId 用于侧边对话：它自己的更改页签按侧边会话取差异，
   * 不能复用主会话的更改页签（否则会把侧边改动显示成主会话的）。
   */
  const handleOpenFileDiff = useCallback(
    (change: FileChange, ownerSessionId?: string | null) => {
      const owner = ownerSessionId ?? null;
      // 主进程按「类型 + 归属会话」复用更改页签：侧边与主会话各留一个。
      void layoutAddTab({
        kind: 'changes',
        pane: 'primary',
        title: owner ? t('errors.hookSideChanges') : t('errors.hookChanges'),
        selectedFilePath: change.path,
        selectedChangeId: change.id,
        sessionId: owner,
        reuse: 'kind',
      }).catch((err) => setHostError(err));
    },
    [],
  );

  const handleToggleWorkbenchSplit = useCallback(() => {
    // 关闭分栏时主进程把副栏页签并入主栏并回落选中项。
    void layoutPatchMain({ split: !workbenchSplit }).catch((err) => setHostError(err));
  }, [workbenchSplit]);

  const handleCloseWorkbench = useCallback(() => {
    void layoutPatchMain({ open: false, fullscreen: false }).catch((err) => setHostError(err));
  }, []);

  useEffect(() => {
    const bridge = getBridgeOrNull();
    if (!bridge?.onHarnessUiAction) return undefined;
    return bridge.onHarnessUiAction((event) => {
      if (event.kind === 'open_file') {
        if (event.sessionId && activeSessionIdRef.current && event.sessionId !== activeSessionIdRef.current) {
          return;
        }
        handleOpenWorkspaceFileFromChat(event.path, event.line, undefined, undefined, event.sessionId);
        return;
      }
      if (event.kind === 'open_settings') {
        onOpenSettings?.(event.section);
        return;
      }
      if (event.kind === 'goal_changed') {
        if (event.sessionId && activeSessionIdRef.current && event.sessionId !== activeSessionIdRef.current) {
          return;
        }
        if (event.action === 'set') {
          toast?.show({
            tone: 'info',
            message: t('workbench.harnessGoalSetToast', { objective: event.objective ?? '' }),
          });
        } else if (event.action === 'pause') {
          toast?.show({ tone: 'info', message: t('workbench.harnessGoalPausedToast') });
        } else if (event.action === 'resume') {
          toast?.show({ tone: 'info', message: t('workbench.harnessGoalResumedToast') });
        } else if (event.action === 'clear') {
          toast?.show({ tone: 'info', message: t('workbench.harnessGoalClearedToast') });
        }
        return;
      }
      if (event.kind === 'scratchpad_changed') {
        if (event.action === 'archive' && event.previousArchived !== true) {
          toast?.show({
            tone: 'info',
            message: t('workbench.harnessScratchpadArchivedToast', { title: event.title }),
            action: {
              label: t('workbench.harnessUndo'),
              onSelect: () => {
                const liveBridge = getBridgeOrNull();
                if (!liveBridge?.listScratchpadNotes || !liveBridge.saveScratchpadNote) return;
                void liveBridge.listScratchpadNotes(true).then((archived) => {
                  const target = archived.find((n) => n.id === event.noteId);
                  if (!target) return;
                  return liveBridge.saveScratchpadNote!({
                    id: target.id,
                    content: target.content,
                    color: target.color,
                    pinned: target.pinned,
                    sortOrder: target.sortOrder,
                    projectId: target.projectId,
                    sessionId: target.sessionId,
                    archived: false,
                  });
                }).catch(() => undefined);
              },
            },
          });
          return;
        }
        const message =
          event.action === 'create'
            ? t('workbench.harnessScratchpadCreatedToast', { title: event.title })
            : t('workbench.harnessScratchpadUpdatedToast', { title: event.title });
        toast?.show({
          tone: 'info',
          message,
          ...(onOpenScratchpad
            ? {
                action: {
                  label: t('workbench.harnessViewScratchpad'),
                  onSelect: () => onOpenScratchpad(),
                },
              }
            : {}),
        });
      }
    });
  }, [activeSessionIdRef, handleOpenWorkspaceFileFromChat, onOpenScratchpad, onOpenSettings, toast]);

  return {
    btwRequest, openBtw, reviewRequest,
    handleAddWorkbenchTab,
    handleAddPluginWorkbenchTab,
    handleOpenTeamBoard,
    handleOpenCodeReview,
    handleOpenExternalCli,
    handleOpenWorkbenchFile,
    handleOpenWorkspaceFileFromChat,
    handleOpenHtmlInBrowser,
    handleCloseWorkbenchTab,
    handleOpenWorkbench,
    handleOpenFileDiff,
    handleToggleWorkbenchSplit,
    handleCloseWorkbench,
  };
}
