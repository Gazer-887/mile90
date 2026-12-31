import { attachmentReplyStatus, type AttachmentDeliveryStatus } from '@renderer/services/conversation-attachments';
import { useRootMotion } from '@renderer/hooks/useWorkspaceMotion';
import { openDetachedChatFile } from '@renderer/hooks/useWorkbenchActions';
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useI18n } from '@renderer/i18n';
import { ArrowDownToLine, Loader2 } from 'lucide-react';
import type { AppSettings } from '@shared/desktop';
import type { FileChange, ProviderConfigPublic, RunEvent, SessionDetail } from '@shared/contracts';
import type { WorkbenchTabState } from '@shared/workbench-window';
import { ErrorBanner } from '@renderer/components/common/ErrorBanner';
import {
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuRoot,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@renderer/components/ui/DropdownMenu';
import { IconButton } from '@renderer/components/ui/IconButton';
import { useToast } from '@renderer/components/ui/Toast';
import { resolveTabFilePaths } from '@renderer/components/workbench/RightWorkbench';
import {
  WORKBENCH_TAB_DRAG_MIME,
  serializeWorkbenchTabDragPayload,
} from '@renderer/components/workbench/DetachedTabControls';
import { SideConversationPanel } from '@renderer/components/chat/SideConversationPanel';
import { SubagentSessionTabView } from '@renderer/components/chat/SubagentSessionTabView';
import { stopSubagentRun, useSubagentSessionState } from '@renderer/components/chat/subagent-store';
import { TeamBoardView } from '@renderer/components/team/TeamBoardView';
import { createTeam, useTeamSnapshot } from '@renderer/components/team/team-store';
import { TeamReducedMotionProvider } from '@renderer/components/team/team-motion';
import { collectActivePluginUiSlots, PluginSlotRenderer, type PluginSlotItem } from '@renderer/components/plugins/PluginSlotRenderer';
import { CodeReviewPane } from '@renderer/components/workbench/CodeReviewPane';
import type { PluginSummary } from '@shared/plugin';
import { WorkbenchTabContent } from '@renderer/components/workbench/WorkbenchTabContent';
import { TAB_KIND_META, resolveWorkbenchTabIcon, resolveWorkbenchTabTitle } from '@renderer/components/workbench/tab-meta';
import {
  addTab,
  findTab,
  focusMain,
  getWindowInfo,
  initWorkbenchLayout,
  reattach,
  setTabDirty,
  setTabFile,
  setTabPty,
  subscribeWorkbenchLayout,
} from '@renderer/services/workbench-layout-client';
import { copyTextToClipboard, getBridgeOrNull, updateWorkbenchPinnedCards, watchHostSettingsSaved, watchWorkbenchPins } from '@renderer/services/host-bridge';
import { resolveTitleBarOverlayColors } from '@renderer/utils/titlebar-color';
import { applyAppearanceSettings } from '@renderer/hooks/useThemeAndWindowSync';
import { getLocale, resolveLocale } from '@shared/i18n/index.js';

/**
 * 拖出窗口的根视图。
 *
 * 与主窗是同一个 renderer 构建，靠 URL 查询参数区分角色。这里只渲染「自己承载的那一个页签」，
 * 页签内容与主窗共用 `WorkbenchTabContent`；布局读写全部走主进程，本地不存第二份。
 */

export const DetachedWorkbenchWindow: React.FC = () => {
  const { t } = useI18n();
  const toast = useToast();
  const [pathNotice, setPathNotice] = useState<string | null>(null);
  const params = useMemo(() => new URLSearchParams(window.location.search), []);
  const tabId = params.get('tabId') ?? '';
  const sessionId = params.get('sessionId') ?? '';
  const windowIdFromUrl = params.get('windowId') ?? '';

  const [tab, setTab] = useState<WorkbenchTabState | null>(() => findTab(tabId));
  const [detail, setDetail] = useState<SessionDetail | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [reattaching, setReattaching] = useState(false);
  const [settings, setSettings] = useState<AppSettings>();
  useRootMotion(settings?.reducedMotion ?? false);
  const pinsSaveSeqRef = useRef(0);
  const [providers, setProviders] = useState<ProviderConfigPublic[]>([]);
  const [plugins, setPlugins] = useState<PluginSummary[]>([]);
  const [restoringChangeId, setRestoringChangeId] = useState<string | null>(null);
  const initialBaseTheme: 'light' | 'dark' = (() => {
    const qBase = params.get('baseTheme');
    if (qBase === 'light' || qBase === 'dark') return qBase;
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  })();
  const initialThemeAttr = (() => {
    const qTheme = params.get('theme');
    if (qTheme === 'light' || qTheme === 'dark' || qTheme === 'custom') return qTheme;
    return initialBaseTheme;
  })();
  const [baseTheme, setBaseTheme] = useState<'light' | 'dark'>(initialBaseTheme);

  // 首帧挂载即同步写入 theme 属性：index.html 默认带 data-theme="light"，不能用 !dataset.theme 判空，
  // 必须无条件先按 URL 查询参数覆盖，消除异步 getSettings() 返回前的白屏闪动。
  useLayoutEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = initialThemeAttr;
    root.dataset.baseTheme = initialBaseTheme;
    root.dataset.pack = 'neutral';
  }, [initialBaseTheme, initialThemeAttr]);

  // 保存外观设置或系统深浅变化时同步，聚焦时补读可能错过的更新。
  useEffect(() => {
    const bridge = getBridgeOrNull();
    const colorScheme = window.matchMedia('(prefers-color-scheme: dark)');
    let alive = true;
    let readVersion = 0;
    let overlayFrame: number | undefined;
    const syncTheme = async () => {
      const version = ++readVersion;
      try {
        const settings = await bridge?.getSettings?.();
        if (!alive || version !== readVersion || !settings) return;
        const base = settings.theme === 'system'
          ? (colorScheme.matches ? 'dark' : 'light')
          : settings.theme;
        setBaseTheme(base);
        setSettings(settings);
        // 外观一次写全（3.0-SWM-5）：主题/基底、强调色、--custom-*、正文字体与等宽字体、语言。
        // 旧实现只写 theme/baseTheme/fontSize，独立工作台窗换字体与强调色后不会跟着变。
        applyAppearanceSettings(document.documentElement, settings, {
          resolvedBaseTheme: base,
          locale: settings.locale === 'auto' ? getLocale() : resolveLocale(settings.locale),
          detached: true,
        });
        const syncOverlay = () => bridge?.setTitleBarOverlayColors?.(
          resolveTitleBarOverlayColors({ resolvedBaseTheme: base }),
        );
        if (overlayFrame !== undefined) window.cancelAnimationFrame(overlayFrame);
        overlayFrame = window.requestAnimationFrame(() => {
          overlayFrame = undefined;
          if (alive && version === readVersion) void syncOverlay()?.catch(() => {});
        });
        await syncOverlay();
      } catch {
        // 读取或同步失败后，由下一次设置通知或聚焦补读。
      }
    };
    const refreshTheme = () => void syncTheme();
    const unsubscribe = bridge?.onThemeSettingsChanged?.(refreshTheme);
    const unsubscribePins = watchWorkbenchPins(refreshTheme);
    const unsubscribeSaved = watchHostSettingsSaved(refreshTheme);
    window.addEventListener('focus', refreshTheme);
    colorScheme.addEventListener('change', refreshTheme);
    refreshTheme();
    return () => {
      alive = false;
      if (overlayFrame !== undefined) window.cancelAnimationFrame(overlayFrame);
      unsubscribe?.();
      unsubscribePins();
      unsubscribeSaved();
      window.removeEventListener('focus', refreshTheme);
      colorScheme.removeEventListener('change', refreshTheme);
    };
  }, []);

  // 页签被关闭、被回嵌或窗口被回收时，本视图必须跟着收敛（不留悬空页签）。
  useEffect(() => {
    let alive = true;
    const unsubscribe = subscribeWorkbenchLayout((snapshot) => {
      if (!alive) return;
      setTab(snapshot.main.tabs.find((item) => item.id === tabId) ?? null);
    });
    void initWorkbenchLayout();
    return () => {
      alive = false;
      unsubscribe();
    };
  }, [tabId]);

  useEffect(() => {
    let alive = true;
    const bridge = getBridgeOrNull();
    if (!sessionId || !bridge?.getSession) return;
    const refreshDetail = () => {
      void bridge
        .getSession!(sessionId)
        .then((next) => {
          if (alive && next) setDetail(next);
        })
        .catch((err) => {
          if (alive) setError(err);
        });
    };
    refreshDetail();

    const bridgeWithAlias = bridge as typeof bridge & {
      subscribeSession?: (sid: string, listener: (event: RunEvent) => void) => () => void;
    };
    const subscribeFn = bridgeWithAlias.subscribeSession ?? bridge.subscribe;
    const unsubscribe = subscribeFn
      ? subscribeFn.call(bridge, sessionId, (event: RunEvent) => {
          if (!alive) return;
          if (event?.type === 'file.changed' && event.payload?.fileChange) {
            const changed = event.payload.fileChange;
            setDetail((prev) =>
              prev
                ? {
                    ...prev,
                    fileChanges: [
                      changed,
                      ...prev.fileChanges.filter((item) => item.id !== changed.id),
                    ],
                  }
                : prev,
            );
          }
          if (
            !event?.type ||
            event.type === 'file.changed' ||
            event.type === 'turn.completed' ||
            event.type === 'turn.stopped' ||
            event.type === 'turn.failed'
          ) {
            refreshDetail();
          }
        })
      : undefined;

    return () => {
      alive = false;
      if (typeof unsubscribe === 'function') {
        unsubscribe();
      }
    };
  }, [sessionId]);

  const resolveDetachedWindowId = useCallback((): string | null => {
    const info = getWindowInfo();
    if (info?.role === 'detached' && info.windowId) {
      return info.windowId;
    }
    if (tab?.detachedWindowId) {
      return tab.detachedWindowId;
    }
    return windowIdFromUrl || null;
  }, [tab?.detachedWindowId, windowIdFromUrl]);

  const handleReattach = useCallback(async () => {
    const targetWindowId = resolveDetachedWindowId();
    if (!targetWindowId) return;
    setReattaching(true);
    try {
      // 回嵌即关窗：主进程关闭本窗口并把页签放回主窗原位。
      await reattach(targetWindowId);
    } catch (err) {
      setError(err);
      setReattaching(false);
    }
  }, [resolveDetachedWindowId]);

  const handleDirtyChange = useCallback((id: string, dirty: boolean) => {
    void setTabDirty(id, dirty).catch(() => {
      // 脏标记同步失败不应阻断编辑
    });
  }, []);

  const handleActiveFileChange = useCallback((id: string, nextPath: string | null) => {
    const nextTitle = nextPath
      ? nextPath.split(/[\\/]/u).pop() || nextPath
      : TAB_KIND_META.editor.title;
    void setTabFile(id, nextPath, nextTitle).catch(() => {
      // 标题同步失败不应阻断编辑
    });
  }, []);

  const handlePtyChange = useCallback((id: string, ptyId: string | null) => {
    void setTabPty(id, ptyId).catch(() => {
      // 归属回写失败时 shell 仍在主进程，页签关闭仍会按布局回收
    });
  }, []);

  const handleOpenFile = useCallback((filePath: string) => {
    // 拖出窗口里从非资源管理器打开文件：回到主窗开编辑器页签。
    void getBridgeOrNull()
      ?.workbenchLayoutAddTab?.({
        kind: 'editor',
        pane: 'primary',
        title: filePath.split(/[\\/]/u).pop() || filePath,
        selectedFilePath: filePath,
        reuse: 'path',
      })
      .catch((err) => setError(err));
  }, []);

  const handleOpenInBrowser = useCallback(async (filePath: string) => {
    const bridge = getBridgeOrNull();
    try {
      if (!bridge?.workbenchServeHtmlForBrowser) throw new Error(t('workbench.browserUnavailable'));
      const existing = findTab(tabId);
      const { url, title } = await bridge.workbenchServeHtmlForBrowser({ sessionId, targetPath: filePath });
      await addTab({ kind: 'browser', pane: existing?.pane ?? 'primary', initialUrl: url, title, sessionId, reuse: 'kind', open: true });
      await focusMain();
    } catch (error) {
      try {
        if (!bridge?.workbenchOpenExternalPath) throw error;
        await bridge.workbenchOpenExternalPath({ sessionId, targetPath: filePath });
      } catch (fallbackError) {
        setError(fallbackError);
      }
    }
  }, [sessionId, tabId, t]);

  const deliverToMain = useCallback(async (payload: { type: 'attach'; path: string } | { type: 'insert'; text: string } | { type: 'reveal'; path: string; line: number; endLine?: number }) => {
    const unavailable = () => new Error(t('workbench.explorerCrossWindowAttachUnavailable'));
    if (typeof BroadcastChannel === 'undefined') throw unavailable();
    await focusMain();
    const channel = new BroadcastChannel('jsll:workbench-file');
    const id = crypto.randomUUID();
    try {
      return await new Promise<AttachmentDeliveryStatus | void>((resolve, reject) => {
        const timer = window.setTimeout(() => reject(unavailable()), payload.type === 'attach' ? 30000 : 1200);
        channel.onmessage = ({ data }) => {
          if (data?.type !== 'received' || data.id !== id) return;
          const status = payload.type === 'attach' ? attachmentReplyStatus(data, sessionId, tabId) : undefined;
          if (payload.type === 'attach' && !status) return;
          window.clearTimeout(timer);
          if (status === 'unavailable') return reject(unavailable());
          resolve(status);
        };
        channel.postMessage({ ...payload, id, sessionId, tabId });
      });
    } finally {
      channel.close();
    }
  }, [sessionId, tabId, t]);

  const workspaceRoot = detail?.session.workspaceRoot;
  const extendedKind = tab?.kind;
  useEffect(() => {
    if (!workspaceRoot) return;
    let current = true;
    const bridge = getBridgeOrNull();
    if (extendedKind === 'plugin' || extendedKind === 'menu') {
      void bridge?.listPlugins?.(workspaceRoot).then((next) => {
        if (current) setPlugins(next.plugins);
      }).catch((cause) => { if (current) setError(cause); });
    } else if (extendedKind === 'review' || extendedKind === 'side-chat' || extendedKind === 'team') {
      void bridge?.listProviderConfigs?.().then((next) => {
        if (current) setProviders(next);
      }).catch((cause) => { if (current) setError(cause); });
    }
    return () => { current = false; };
  }, [extendedKind, workspaceRoot]);

  const team = useTeamSnapshot(extendedKind === 'team' ? sessionId : null);
  const subagents = useSubagentSessionState(extendedKind === 'subagent-session' ? sessionId : null);
  const renderExtendedTab = (activeTab: WorkbenchTabState, current: SessionDetail): React.ReactNode => {
    const session = current.session;
    const availableModels = providers.flatMap((provider) =>
      [...new Set([provider.defaultModelId, ...(provider.models ?? [])])].filter(Boolean).map((modelId) =>
        ({ providerId: provider.id, modelId, label: provider.name + ' · ' + modelId }),
      ),
    );
    switch (activeTab.kind) {
      case 'plugin':
        return (
          <div className="h-full overflow-y-auto thin-scrollbar p-3">
            <PluginSlotRenderer
              slot="workbench.tab"
              plugins={plugins}
              filterPluginId={activeTab.selectedPluginId}
              filterSlotId={activeTab.selectedSlotId}
              onAskAi={(text) => { void deliverToMain({ type: 'insert', text }).catch(setError); }}
              onComposerInsert={(payload) => {
                if (payload.filePath) {
                  const path = payload.filePath;
                  void deliverToMain({ type: 'attach', path }).then(status => {
                    if (status === 'rejected') toast?.show({ tone: 'error', message: t('chat.composerDropItemRejected') });
                    if (status === 'path-inserted') toast?.show({
                      tone: 'success', message: t('workbench.explorerPathInserted', { name: path.split(/[\\/]/).at(-1) ?? path }),
                    });
                  }).catch(setError);
                }
                else if (payload.text) void deliverToMain({ type: 'insert', text: payload.text }).catch(setError);
              }}
              emptyFallback={<p className="p-4 text-[var(--text-muted)]">{t('workbench.pluginTabUnavailable')}</p>}
            />
          </div>
        );
      case 'review':
        return (
          <CodeReviewPane
            sessionId={sessionId}
            workspaceRoot={session.workspaceRoot}
            availableModels={availableModels}
            defaultModel={session.providerId && session.modelId ? { providerId: session.providerId, modelId: session.modelId } : null}
            sessionFileChanges={current.fileChanges}
            canSendDirectly={false}
            onInsertToDraft={async (text) => { await deliverToMain({ type: 'insert', text }); }}
            onJumpToLocation={(filePath, line, endLine) => {
              void deliverToMain({ type: 'reveal', path: filePath, line, endLine }).catch(setError);
            }}
          />
        );
      case 'team':
        return (
          <TeamReducedMotionProvider reducedMotion={settings?.reducedMotion ?? false}>
            <TeamBoardView
              sessionId={sessionId}
              snapshot={team}
              modelOptions={availableModels.map((model) => ({ id: model.modelId, label: model.label }))}
              permissionMode={session.permissionMode}
              onCreateTeam={(input) => createTeam(sessionId, { title: input?.title ?? '', templateId: input?.templateId })}
            />
          </TeamReducedMotionProvider>
        );
      case 'subagent-session': {
        const run = subagents.runs.find((item) => item.id === activeTab.selectedSubagentRunId || item.childSessionId === activeTab.selectedSubagentSessionId) ?? null;
        return (
          <SubagentSessionTabView
            run={run}
            fallbackSessionId={activeTab.selectedSubagentSessionId}
            fallbackTitle={activeTab.title}
            workspaceRoot={session.workspaceRoot}
            usageItem={subagents.usage?.items.find((item) => item.runId === run?.id) ?? null}
            approvals={subagents.approvals}
            onRefreshApprovals={subagents.refresh}
            onStopRun={(runId) => {
              void stopSubagentRun(runId).then((result) => {
                if (!result.ok) setError(new Error(result.message));
                subagents.refresh();
              }).catch(setError);
            }}
          />
        );
      }
      case 'side-chat':
        return (
          <SideConversationPanel
            onOpenWorkspaceFile={(path, line, column, endLine, ownerId) => {
              if (ownerId) void openDetachedChatFile(ownerId, path, line, column, endLine, { addTab, focusMain }).catch(setError);
            }}
            onFileRefError={setError}
            parentSession={session}
            providers={providers}
            modelMetadata={[]}
            routeGroups={settings?.modelRouteGroups}
            modelReference={null}
            initialProviderId={session.providerId}
            initialModelId={session.modelId}
            initialReasoningEffort={null}
            reasoningSliderEffect={settings?.reasoningSliderEffect ?? 'stars'}
            reducedMotion={settings?.reducedMotion ?? false}
            outputMotion={settings?.outputMotion}
            workingStatusStyle={settings?.workingStatusStyle}
            showTodoCardInTimeline={settings?.showTodoCardInTimeline}
            stepDisplayLevel={settings?.stepDisplayLevel}
            stepAutoCollapse={settings?.stepAutoCollapse}
            collapsedReplyRetention={settings?.collapsedReplyRetention}
            viewportWidth={window.innerWidth}
            onOpenProviderSettings={() => {
              setError(new Error(t('workbench.detachedProviderSettings')));
              void focusMain().catch(setError);
            }}
            onOpenFileDiff={(change) => {
              void addTab({
                kind: 'changes', pane: 'primary', title: TAB_KIND_META.changes.title,
                sessionId: change.sessionId, selectedChangeId: change.id, reuse: 'kind',
              }).then(focusMain).catch(setError);
            }}
            onRequestClose={() => window.close()}
            embedded
          />
        );
      default:
        return null;
    }
  };

  const handleRestoreChange = useCallback(
    async (change: FileChange) => {
      if (!sessionId || change.sessionId !== sessionId || restoringChangeId) return;
      const bridge = getBridgeOrNull();
      if (!bridge?.workbenchRestoreChange) return;
      setRestoringChangeId(change.id);
      setError(null);
      try {
        const restored = await bridge.workbenchRestoreChange({
          sessionId,
          changeId: change.id,
        });
        setDetail((prev) =>
          prev
            ? {
                ...prev,
                fileChanges: [
                  restored,
                  ...prev.fileChanges.filter((item) => item.id !== restored.id),
                ],
              }
            : prev,
        );
        return restored;
      } catch (err) {
        setError(err);
      } finally {
        setRestoringChangeId(null);
      }
    },
    [sessionId, restoringChangeId],
  );

  /**
   * 「从这里开始」菜单选种类（U-01）：独立窗只承载自己那一个页签，
   * 所以新页签一律回主窗建，再把本窗替换成所选种类——不能留下点了没反应的死按钮。
   */
  const handlePickKind = useCallback(
    (kind: WorkbenchTabState['kind'], item?: PluginSlotItem) => {
      const bridge = getBridgeOrNull();
      if (!bridge?.workbenchLayoutAddTab) return;
      void bridge
        .workbenchLayoutAddTab({
          kind,
          pane: 'primary',
          title: item?.declaration.title ?? TAB_KIND_META[kind].title,
          selectedPluginId: item?.plugin.manifest.id,
          selectedSlotId: item?.declaration.id,
          selectedFilePath: null,
          replaceTabId: tabId,
        })
        .catch((err) => setError(err));
    },
    [tabId],
  );

  const title = tab ? resolveWorkbenchTabTitle(tab) : t('workbench.shellWorkbench');
  const tabFilePaths = resolveTabFilePaths(tab?.selectedFilePath, workspaceRoot);

  const showPathFeedback = useCallback(
    (tone: 'success' | 'error', message: string) => {
      if (toast) {
        toast.show({ tone, message });
      } else {
        setPathNotice(message);
        window.setTimeout(() => setPathNotice((curr) => (curr === message ? null : curr)), 2400);
      }
    },
    [toast],
  );

  const handleCopyTabPath = useCallback(
    async (text: string, successLabel: string) => {
      const ok = await copyTextToClipboard(text);
      if (ok) showPathFeedback('success', successLabel);
      else showPathFeedback('error', t('workbench.tabPathCopyFailed'));
    },
    [showPathFeedback, t],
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
        showPathFeedback('error', t('workbench.tabRevealFailed'));
      }
    },
    [sessionId, showPathFeedback, t],
  );

  return (
    <div
      data-fullscreen="true"
      className="detached-appearance shell-pane-workbench h-full w-full flex flex-col overflow-hidden"
    >
      <header
        data-window-controls=""
        className="window-topbar flex items-center justify-between gap-2 pl-3 shrink-0 [&>button]:size-[32px]"
      >
        <ContextMenuRoot>
          <ContextMenuTrigger>
            <div
              role="tab"
              aria-selected="true"
              aria-label={t('workbench.reattachDragNamed', { title })}
              title={t('workbench.reattachDrag')}
              draggable={!reattaching}
              style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
              onDragStart={(event) => {
                const targetWindowId = resolveDetachedWindowId();
                const payload = serializeWorkbenchTabDragPayload({
                  tabId,
                  pane: tab?.pane ?? 'primary',
                  detachedWindowId: targetWindowId,
                });
                event.dataTransfer?.setData(WORKBENCH_TAB_DRAG_MIME, payload);
                event.dataTransfer?.setData('text/plain', tabId);
                if (event.dataTransfer) {
                  event.dataTransfer.effectAllowed = 'move';
                }
              }}
              className="inline-flex items-center gap-1.5 px-2.5 h-7 rounded-[var(--radius-control)] bg-[var(--bg-island)] border border-[var(--border-hairline)] text-[length:var(--fs-xs)] font-medium text-[var(--text-primary)] shadow-2xs cursor-grab active:cursor-grabbing select-none min-w-0 max-w-[75%]"
            >
              <span className="text-[var(--text-secondary)] shrink-0">
                {tab ? resolveWorkbenchTabIcon(tab.kind, tab.selectedFilePath, 16) : null}
              </span>
              <span className="truncate" title={title}>
                {title}
              </span>
            </div>
          </ContextMenuTrigger>
          <ContextMenuContent>
            {tabFilePaths && tab?.selectedFilePath ? (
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
            ) : null}
            <ContextMenuItem title={t('workbench.reattach')} onSelect={() => void handleReattach()} />
          </ContextMenuContent>
        </ContextMenuRoot>
        {pathNotice ? (
          <span className="text-[length:var(--fs-xs)] text-[var(--text-secondary)] truncate">
            {pathNotice}
          </span>
        ) : null}
        <IconButton
          label={t('workbench.reattach')}
          size="sm"
          onClick={() => void handleReattach()}
          disabled={reattaching}
        >
          {reattaching ? (
            <Loader2 className="icon-16 animate-spin" aria-hidden="true" />
          ) : (
            <ArrowDownToLine className="icon-16" aria-hidden="true" />
          )}
        </IconButton>
      </header>

      {error ? (
        <div className="p-3 shrink-0">
          <ErrorBanner error={error} onDismiss={() => setError(null)} />
        </div>
      ) : null}

      <main className="flex-1 min-h-0 overflow-hidden">
        {tab && detail ? (renderExtendedTab(tab, detail) ?? (
          <WorkbenchTabContent
            tab={tab}
            sessionId={sessionId}
            workspaceRoot={detail.session.workspaceRoot}
            sessionFileChanges={detail.fileChanges}
            themeMode={baseTheme}
            active
            onOpenFile={tab.kind === 'explorer' ? undefined : handleOpenFile}
            onOpenInBrowser={(filePath) => void handleOpenInBrowser(filePath)}
            onAttachToChat={async (path) => (await deliverToMain({ type: 'attach', path })) ?? 'unavailable'}
            htmlFileClickPreview={settings?.browser?.htmlFileClickPreview ?? true}
            onTabDirtyChange={handleDirtyChange}
            onActiveFileChange={handleActiveFileChange}
            onPtyChange={handlePtyChange}
            onPickKind={handlePickKind}
            pluginSlots={tab.kind === 'menu' ? collectActivePluginUiSlots(plugins, 'workbench.tab') : undefined}
            onOpenPluginTab={(item) => handlePickKind('plugin', item)}
            pinnedCards={settings?.workbenchPinnedCards}
            onUpdatePinnedCards={settings && getBridgeOrNull()?.updateSettings ? (next) => {
              const seq = ++pinsSaveSeqRef.current;
              const prevPins = settings.workbenchPinnedCards;
              setSettings((cur) => (cur ? { ...cur, workbenchPinnedCards: next } : cur));
              void updateWorkbenchPinnedCards(next).then((savedPins) => {
                if (seq !== pinsSaveSeqRef.current) return;
                setSettings((cur) => (cur ? { ...cur, workbenchPinnedCards: savedPins } : cur));
              }).catch((err) => {
                if (seq !== pinsSaveSeqRef.current) return;
                setSettings((cur) => (cur ? { ...cur, workbenchPinnedCards: prevPins } : cur));
                setError(err);
              });
            } : undefined}
            onRestoreChange={handleRestoreChange}
            restoringChangeId={restoringChangeId}
          />
        )) : tab ? (
          <div className="h-full flex items-center justify-center gap-2 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
            <Loader2 className="icon-16 animate-spin" aria-hidden="true" />
            {t('workbench.loadSessionWorkspace')}
          </div>
        ) : (
          <div className="h-full flex flex-col items-center justify-center gap-3 p-6 text-center">
            <div className="text-[length:var(--fs-sm)] text-[var(--text-primary)]">
              {t('workbench.tabClosedOrMoved')}
            </div>
            <IconButton label={t('workbench.closeWindow')} size="sm" onClick={() => void handleReattach()}>
              <ArrowDownToLine className="icon-16" aria-hidden="true" />
            </IconButton>
          </div>
        )}
      </main>
    </div>
  );
};

/** 渲染入口用：本页是否为拖出窗口。 */
export function isDetachedWindowRequest(): boolean {
  if (typeof window === 'undefined') return false;
  return new URLSearchParams(window.location.search).get('jsllWindow') === 'detached';
}
