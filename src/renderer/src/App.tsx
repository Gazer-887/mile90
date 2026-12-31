import { deliverToConversation, type AttachmentDeliveryStatus } from './services/conversation-attachments';
import { getLayoutSnapshot as currentWorkbenchLayout } from './services/workbench-layout-client';
import { useScopedBackgroundTasks } from './hooks/useScopedBackgroundTasks';
import { buildBatchedPendingNotice, dedupePendingAttentionItems } from './utils/attention-state';
import { partitionApprovals } from './utils/approval';
import { VaultRequestCard } from '@renderer/components/chat/VaultRequestCard';
import { useI18n } from '@renderer/i18n';
import { ContextMenuContent, ContextMenuItem, ContextMenuRoot, ContextMenuTrigger } from '@renderer/components/ui/DropdownMenu';
import { QuickNotePopover } from '@renderer/components/scratchpad/QuickNotePopover';
import { AttachmentPreview } from '@renderer/components/chat/AttachmentPreview';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { PanelLeftOpen, ShieldAlert, Square, X } from 'lucide-react';
import {
  DEFAULT_WORKBENCH_PINNED_CARDS,
  normalizeWorkbenchPinnedCards,
  type WorkbenchStarterTabKind,
} from '@shared/workbench-window';
import type { AttachmentInput } from '@shared/contracts';
import {
  DEFAULT_DESKTOP_AUTOMATION_SETTINGS,
  type DesktopAutomationRunState,
  type ExternalCliTaskSummary,
  type SessionOpenMode,
} from '@shared/desktop';
import { watchWorkbenchPins, updateWorkbenchPinnedCards, copyTextToClipboard, getBridgeOrNull, isProviderConfigError, retryCommandDirect } from '@renderer/services/host-bridge';
import { isLocalEndpoint } from '@renderer/components/settings/ProviderDraft';
import { toolDisplayName } from '@renderer/utils/tool-display-name';
import { WindowFrame } from '@renderer/components/common/WindowFrame';
import { ErrorBanner } from '@renderer/components/common/ErrorBanner';
import { isRateLimitError } from '@renderer/components/common/RateLimitActionBar';
import { PrivacyMaskProvider } from '@renderer/components/settings/usage/privacy-mask';
import { isSettingsSectionId } from '@renderer/components/settings/sections/SettingsNavigation';
import { CommandPalette } from '@renderer/components/common/CommandPalette';
import { ProductHelpDrawer, type ProductHelpMode } from '@renderer/components/common/ProductHelpDrawer';
import { ShortcutCheatSheet } from '@renderer/components/common/ShortcutCheatSheet';
import { ErrorBoundary, redactDiagnosticText } from '@renderer/components/common/ErrorBoundary';
import { Button } from '@renderer/components/ui/Button';
import { ModalDialog } from '@renderer/components/ui/Dialog';
import { IconButton } from '@renderer/components/ui/IconButton';
import { PortalContainerContext } from '@renderer/components/ui/PortalContainerContext';
import { WallpaperLayer } from '@renderer/components/genui/WallpaperLayer';
import { LeftSidebar } from '@renderer/components/sidebar/LeftSidebar';
import type { SessionCanvasDrop } from '@renderer/components/sidebar/session-order';
import { ChatHeader } from '@renderer/components/chat/ChatHeader';
import { buildSlashCommandToneMap } from '@renderer/components/chat/composer-slash';
import { GoalRecoveryBar, TurnRecoveryBar } from '@renderer/components/chat/GoalRecoveryBar';
import { SessionTimerBar } from '@renderer/components/chat/SessionTimerBar';
import { useSessionTimers } from '@renderer/hooks/useSessionTimers';
import { STAGE_META } from '@renderer/hooks/useThemeAndWindowSync';
import { useScratchpad, type ScratchpadAttachmentNote } from '@renderer/hooks/useScratchpad';
import { decodeComposerDraft, encodeComposerDraft, type QuoteChipInput } from '@shared/composer-chips';
import { td } from '@shared/i18n/desktop-automation.js';
import { canContinueAfterVaultHandback } from '@shared/vault';
import type { SearchMessageHit } from '@shared/contracts';
import { decideOnboarding } from '@shared/onboarding-gate';
import { OnboardingDialog } from '@renderer/components/onboarding/OnboardingDialog';
import { FindBar } from '@renderer/components/chat/FindBar';
import { restoreFocusSafely } from '@renderer/services/overlay-escape';
import { interruptedTurnId, TimelineJumpButton, TimelineList, type TimelinePreview } from '@renderer/components/chat/TimelineList';
import { ApprovalPager } from '@renderer/components/chat/ApprovalBanner';
import { ExternalCliProgressCard } from '@renderer/components/chat/ExternalCliProgressCard';
import {
  applyMainShellExternalCliEvent,
  selectVisibleMainShellExternalCliTasks,
} from '@renderer/components/workbench/external-cli-stream';
import { DesktopAutomationBanner } from '@renderer/components/desktop-automation/DesktopAutomationBanner';
import { DesktopAutomationPipViewer } from '@renderer/components/desktop-automation/DesktopAutomationPipViewer';
import { QuestionCard, questionVoiceEnabled } from '@renderer/components/chat/QuestionCard';
import { Composer, getComposerSendErrorAcceptance } from '@renderer/components/chat/Composer';
import { UsageBar } from '@renderer/components/chat/UsageBar';
import { HardwareStatusChip } from '@renderer/components/chat/HardwareStatusChip';
import { collectUsedSkillSlugs } from '@renderer/components/chat/composer-twin-rail';
import { useTwinRailPopoverController } from '@renderer/components/chat/TwinRailPopover';
import { ComposerTwinRailTeam } from '@renderer/components/chat/ComposerTwinRailTeam';
import { useMemberPendingApprovals } from '@renderer/components/team/team-approvals';
import { EMPTY_TEAM_SNAPSHOT } from '@renderer/components/team/team-store';
import { memberDisplayName } from '@renderer/components/team/team-view-model';
import { HARDWARE_DIAGNOSTICS_PLUGIN_ID, HARDWARE_DIAGNOSTICS_SLOT_ID } from '@shared/plugin';
import { NewSessionView } from '@renderer/components/chat/NewSessionView';
import { SideConversationPanel, COMPOSER_SETTINGS_CHANNEL, type SideConversationPanelHandle } from '@renderer/components/chat/SideConversationPanel';
import { sessionWorkspaceKey, useSessionConcurrencyNotice } from '@renderer/services/session-concurrency';
import { TAB_KIND_META } from '@renderer/components/workbench/tab-meta';
import { editorTabTitle } from '@renderer/components/workbench/editor-tabs';
import { handleHorizontalWheel } from '@renderer/utils/horizontal-wheel';
import {
  addTab as layoutAddTab,
  detachConversation,
  detachTab as layoutDetachTab,
  focusWindow,
  getWindowInfo,
  patchMain as layoutPatchMain,
  reattach as layoutReattach,
  selectTab as layoutSelectTab,
  setTabDirty as layoutSetTabDirty,
  setTabFile as layoutSetTabFile,
  setTabPty as layoutSetTabPty,
} from '@renderer/services/workbench-layout-client';
import { getLiveSessionDraftRevision, getLiveSessionDraftSnapshot, setLiveSessionDraftSnapshot, hasLivePendingInitialDraftSeed, isLivePendingInitialDraftSeedOwned } from './services/initial-send-recovery';
import { appendReviewPromptToDraft } from './services/review-draft';
import { useWorkbenchActions } from './hooks/useWorkbenchActions';
import { useComposerDrafts } from './hooks/useComposerDrafts';
import { useWindowState, useThemeAndWindowSync, useWindowActions } from './hooks/useThemeAndWindowSync';
import { useWorkspacePeekSettings } from './components/settings/utils/workspace-peek';
import { useSessionState, useSessionController, useSessionOrganization } from './hooks/useSessionController';
import { useComposerModel, useInitialModelEffort } from './hooks/useComposerModel';
import { useCollaborationState, useCollaborationController } from './hooks/useCollaborationController';
import { useWorkspaceExtensions } from './hooks/useWorkspaceExtensions';
import { useDesktopCommands } from './hooks/useDesktopCommands';
import { useComposerCommands } from './hooks/useComposerCommands';
import { useComposerPipeline } from './hooks/useComposerPipeline';
import { isConfigBlockedErrorLike, useConfigRecoveryController } from './utils/recovery-semantics';
import { useInitialSendMotion, usePanelPresence } from './hooks/useWorkspaceMotion';
import { useConversationActions, useComposerAnnotations, useApprovalDisplay } from './hooks/useConversationActions';
import { useSessionPathGrants } from './hooks/useSessionPathGrants';
import { useTurnMemoryActivity } from './hooks/useTurnMemoryActivity';
import { useMemoryGovernance } from './components/chat/MemoryGovernanceSections';
import { useGoalRecovery } from './hooks/useGoalRecovery';
import { useTurnContinuation } from './hooks/useTurnContinuation';
import {
  loadPersistedSessionWorkspace,
  persistSessionWorkspace,
  reconcilePersistedSessionWorkspace,
} from './services/session-workspace-restore';
import { useTimeTravel } from './hooks/useTimeTravel';
import { useSessionWorktree } from './hooks/useSessionWorktree';
import { WorktreeCreateDialog } from '@renderer/components/chat/WorktreeCreateDialog';
import { renderAppDialogs } from './components/common/AppDialogs';

const SettingsOverlay = React.lazy(() => import('@renderer/components/settings/SettingsOverlay')
  .then(({ SettingsOverlay }) => ({ default: SettingsOverlay })));
const ScheduledTasksPane = React.lazy(() => import('@renderer/components/settings/ScheduledTasksPane')
  .then(({ ScheduledTasksPane }) => ({ default: ScheduledTasksPane })));
const PluginsPane = React.lazy(() => import('@renderer/components/settings/PluginsPane')
  .then(({ PluginsPane }) => ({ default: PluginsPane })));
const ScratchpadWall = React.lazy(() => import('@renderer/components/scratchpad/ScratchpadWall')
  .then(({ ScratchpadWall }) => ({ default: ScratchpadWall })));
const TimeTravelDrawer = React.lazy(() => import('@renderer/components/chat/TimeTravelDrawer')
  .then(({ TimeTravelDrawer }) => ({ default: TimeTravelDrawer })));
const RightWorkbench = React.lazy(() => import('@renderer/components/workbench/RightWorkbench')
  .then(({ RightWorkbench }) => ({ default: RightWorkbench })));
const LazyCodeReviewPane = React.lazy(async () => {
  const { CodeReviewPane, reviewWorkspaceSignal } = await import('@renderer/components/workbench/CodeReviewPane');
  function ReviewPane(props: Omit<React.ComponentProps<typeof CodeReviewPane>, 'workspaceChangeSignal'>) {
    return <CodeReviewPane {...props} workspaceChangeSignal={reviewWorkspaceSignal(props.sessionFileChanges ?? [])} />;
  }
  return { default: ReviewPane };
});

/**
 * 会话 → 花信矿物色标（1..6）。
 *
 * 为什么用哈希而不是「第几个页签」：按序发色时，关掉中间一个页签会让后面所有会话整体换色，
 * 用户会以为点错了会话。按 id 取模则同一条会话在任何会话序、任何窗口都是同一枚颜色，
 * 色标才能承担「这是我刚才那条会话」的识别职责。
 */
export function sessionTabTone(sessionId: string): number {
  let hash = 0;
  for (let index = 0; index < sessionId.length; index += 1) {
    // 经典 djb2 变体：稳定的整数散列，不依赖语言/平台。
    hash = (hash * 33 + sessionId.charCodeAt(index)) >>> 0;
  }
  return (hash % 6) + 1;
}
function PaneLoading() {
  const { t } = useI18n();
  return <div role="status" className="p-4 text-[length:var(--fs-sm)] text-[var(--text-secondary)]">{t('common.loadingPanel')}</div>;
}

export {
  hasPersistedActiveProjectSelection,
  loadInitialActiveProjectId,
  loadInitialActiveSessionId,
  persistActiveProjectId,
  persistActiveSessionId,
  resolveInitActiveProjectId,
} from '@renderer/services/active-selection';

export {
  setLiveFullNewSessionDraftSnapshot, hasLiveFullNewSessionDraftSnapshot,
  loadInitialNewSessionDraft, type PendingInitialSendFailureRecovery,
  type PendingNewSessionSendFailureRecovery, type ClaimedInitialSendFailureRecovery,
  type ClaimedNewSessionSendFailureRecovery, setLiveSessionDraftSnapshot,
  getLiveSessionDraftSnapshot, getLiveSessionDraftRevision, bumpLiveSessionDraftRevision,
  loadInitialSessionDrafts, setLivePendingInitialDraftSeed,
  isLivePendingInitialDraftSeedOwned, hasLivePendingInitialDraftSeed,
  pendingInitialSeedTargetsMainSession, getPendingInitialDraftRequestId,
  hasAcceptedInitialTurnInDetail, clearLivePendingInitialDraftSeed,
  isLivePendingInitialDraftAccepted, markLivePendingInitialDraftAccepted,
  queuePendingInitialSendFailureRecovery, claimPendingInitialSendFailureRecovery,
  syncClaimedPendingInitialSendFailureRecoveryPaths,
  syncClaimedPendingInitialSendFailureRecoveryDraft,
  completePendingInitialSendFailureRecovery, releasePendingInitialSendFailureRecoveryClaim,
  markPendingInitialRecoveryErrorNotified, markPendingInitialRecoveryErrorDismissed,
  peekPendingInitialSendFailureErrorEntry, consumePendingInitialSendFailureRecovery,
  setLiveMountedNewSessionAttachments, clearLiveMountedNewSessionAttachments,
  setLivePendingNewSessionDraftAttachments, clearLivePendingNewSessionDraftAttachments,
  hasLivePendingNewSessionDraftAttachments, claimLivePendingNewSessionDraftAttachments,
  completeLivePendingNewSessionDraftAttachments,
  releaseLivePendingNewSessionDraftAttachmentsClaim,
  syncClaimedLivePendingNewSessionDraftAttachments, syncClaimedLivePendingNewSessionDraftText,
  queuePendingNewSessionSendFailureRecovery, claimPendingNewSessionSendFailureRecovery,
  completePendingNewSessionSendFailureRecovery,
  releasePendingNewSessionSendFailureRecoveryClaim,
  syncClaimedPendingNewSessionSendFailureRecoveryPaths,
  syncClaimedPendingNewSessionSendFailureRecoveryDraft,
  markPendingNewSessionRecoveryErrorNotified, markPendingNewSessionRecoveryErrorDismissed,
  hasInFlightNewSessionFailureRecoveryClaim, consumePendingNewSessionSendFailureRecovery,
  peekPendingNewSessionSendFailureErrorEntry, peekPendingNewSessionSendFailureError,
  subscribePendingInitialDraftReconcile, reconcilePendingInitialDraft,
  type SessionDraftSaveBridgeFn, createSessionDraftFlushCoordinator,
  getLivePendingDraftSnapshot, resolveRootPendingDraftProvider,
} from './services/initial-send-recovery';

// 与 host-bridge.ts 的 LOCAL_SETTINGS_STORAGE_KEY 同源：仅在宿主设置异步水合完成前防止页签条首帧闪动。
const LOCAL_SETTINGS_CACHE_KEY = `${'jiushililu' + '.ui-prefs'}/app-settings`;

function readCachedSessionOpenMode(): SessionOpenMode | null {
  try {
    const raw = globalThis.window?.localStorage?.getItem(LOCAL_SETTINGS_CACHE_KEY);
    if (!raw) return null;
    const mode = (JSON.parse(raw) as { sessionOpenMode?: unknown } | null)?.sessionOpenMode;
    return mode === 'single' || mode === 'tabs' ? mode : null;
  } catch {
    return null;
  }
}

export const App: React.FC = () => {
  const { t } = useI18n();
  const windowState = useWindowState();
  const [helpDrawerMode, setHelpDrawerMode] = useState<ProductHelpMode | null>(null);
  const [pendingWorkbenchDiscard, setPendingWorkbenchDiscard] = React.useState<{
    action: 'close' | 'reattach'; id: string;
  } | null>(null);
  const [discardingWorkbench, setDiscardingWorkbench] = React.useState(false);
  const workbenchDiscardInFlight = React.useRef(false);
  const sessionState = useSessionState(windowState);
  const { strictExternalReadApproval, permanentExternalRoots, sensitivePaths, deniedPaths } = windowState.settings;
  const pathPolicyVersion = React.useMemo(() => JSON.stringify([strictExternalReadApproval, permanentExternalRoots, sensitivePaths, deniedPaths]),
    [strictExternalReadApproval, permanentExternalRoots, sensitivePaths, deniedPaths]);
  const pathGrants = useSessionPathGrants(
    sessionState.activeSession?.id === sessionState.activeSessionId ? sessionState.activeSessionId : null,
    pathPolicyVersion,
  );
  const modelState = useComposerModel();
  const collaborationState = useCollaborationState(sessionState);
  const extensions = useWorkspaceExtensions(windowState, sessionState);
  const theme = useThemeAndWindowSync(windowState);
  useInitialModelEffort(modelState);
  const drafts = useComposerDrafts({
    appInstanceTokenRef: sessionState.appInstanceTokenRef,
    setHostErrorState: sessionState.setHostErrorState,
    hostErrorRef: sessionState.hostErrorRef,
    hostErrorOwnerRef: sessionState.hostErrorOwnerRef,
    setHostError: sessionState.setHostError,
    activeSessionId: sessionState.activeSessionId,
    activeDetail: sessionState.activeDetail,
    activeDetailRef: sessionState.activeDetailRef,
    newSessionWorkspaceRoot: sessionState.newSessionWorkspaceRoot,
    activeSessionIdRef: sessionState.activeSessionIdRef,
    appMountedRef: sessionState.appMountedRef,
    composerHandleRef: modelState.composerHandleRef,
    newSessionComposerHandleRef: modelState.newSessionComposerHandleRef,
  });
  const sessionController = useSessionController(windowState, sessionState, modelState, collaborationState, extensions, drafts);

  const windowActions = useWindowActions(windowState, sessionState, modelState);
  /**
   * 新手首程判定（E-14）：只在水合完成后判一次，命中任一「老用户」条件即永久跳过。
   *
   * 判定放纯函数（onboarding-gate.ts），这里只负责喂快照——
   * 边界条件一多，混进组件就只能靠渲染结果反推。
   */
  const [onboardingReopened, setOnboardingReopened] = useState(false);
  const onboardingDecision = decideOnboarding({
    bootHydrated: sessionController.bootHydrated,
    settings: {
      onboardingCompleted: windowState.settings.onboardingCompleted,
      onboardingReopened,
    },
    providerCount: modelState.providers.length,
    activeSessionCount: sessionState.sessions.length,
    archivedSessionCount: sessionController.bootArchivedCount,
    deletedSessionCount: sessionController.bootDeletedCount,
    projectCount: sessionState.projects.length,
    isTestMode: windowState.appInfo?.isTestMode === true,
  });
  const markOnboardingDone = useCallback(() => {
    setOnboardingReopened(false);
    if (!windowState.settings.onboardingCompleted) {
      void windowActions.handleUpdateSettings({ ...windowState.settings, onboardingCompleted: true });
    }
  }, [windowActions, windowState.settings]);
  const organization = useSessionOrganization(windowState, sessionState, modelState, collaborationState, drafts);
  const workbench = useWorkbenchActions({
    setHostError: sessionState.setHostError,
    activeDetailRef: sessionState.activeDetailRef,
    toast: sessionState.toast,
    activeWorkspaceRoot: sessionState.activeWorkspaceRoot,
    activeSessionIdRef: sessionState.activeSessionIdRef,
    workbenchTabs: windowState.workbenchTabs,
    workbenchOpen: windowState.workbenchOpen,
    workbenchSplit: windowState.workbenchSplit,
    workbenchTabsRef: windowState.workbenchTabsRef,
    onOpenSettings: windowActions.handleOpenSettings,
    onOpenScratchpad: windowActions.handleOpenScratchpad,
  });
  const commandActions = useComposerCommands(windowState, sessionState, modelState, collaborationState, windowActions, organization, workbench, setHelpDrawerMode);
  const initialSendMotion = useInitialSendMotion(windowState.workspaceElement, sessionState.activeSessionId,
    windowState.mainStage === 'workspace', windowState.settings.reducedMotion);
  const sending = useComposerPipeline(windowState, sessionState, collaborationState, modelState, drafts, commandActions,
    initialSendMotion.capture);
  const messageActions = useConversationActions(windowState, sessionState, modelState, drafts, organization, sending);
  const collaboration = useCollaborationController(windowState, sessionState, collaborationState, workbench);
  const annotations = useComposerAnnotations(sessionState, drafts);
  const approvals = useApprovalDisplay(sessionState, organization);
  const {
    activeSession, projects, activeProjectId, sessions, activeSessionId, activeSessionIdRef,
    activeDetailRef, toast, activeDetail, hostError, handleDismissHostError, forkingMessageId,
    setHostError, applyDetailFor, sessionLoading, restoringChangeId, activeWorkspaceRoot,
    setProjects,
  } = sessionState;
  const turnMemory = useTurnMemoryActivity(activeSession?.id ?? null);
  const completedId = activeDetail?.session.id === activeSession?.id
    ? activeDetail?.turns.findLast(turn => turn.status !== 'running' && !turn.id.startsWith('manual_'))?.id : undefined;
  const governance = useMemoryGovernance(activeSession?.projectId ?? null, completedId,
    completedId ? turnMemory.activity.get(completedId) : undefined);
  const goalRecovery = useGoalRecovery(activeSessionId);
  const turnContinuation = useTurnContinuation(activeSessionId, {
    sessionStatus: activeSession?.status ?? null,
    latestTurnId: activeDetail?.session.id === activeSessionId
      ? (activeDetail.turns.findLast((turn) => !turn.id.startsWith('manual_'))?.id ?? null) : null,
  });
  const restartContinueRef = React.useRef<(() => Promise<void>) | null>(null);
  // 定时唤醒倒计时条（M12-1）：没有待触发定时器时整条不渲染。
  const sessionTimers = useSessionTimers(activeSessionId);
  const scratchpad = useScratchpad();
  const [quickNoteOpen, setQuickNoteOpen] = useState(false);
  const [externalCliTasks, setExternalCliTasks] = useState<ExternalCliTaskSummary[]>([]);
  const [dismissedExternalCliIds, setDismissedExternalCliIds] = useState<string[]>([]);
  const [stoppingExternalCliId, setStoppingExternalCliId] = useState<string | null>(null);
  useEffect(() => {
    const bridge = getBridgeOrNull();
    if (!bridge) return undefined;
    let active = true;
    void bridge.externalCliListTasks?.()
      .then((list) => {
        if (active && Array.isArray(list)) setExternalCliTasks(list);
      })
      .catch(() => undefined);
    const unsubscribe = bridge.onExternalCliEvent?.((event) => {
      if (!active || !event?.task || event.type === 'output') return;
      setExternalCliTasks((prev) => applyMainShellExternalCliEvent(prev, event));
    });
    return () => {
      active = false;
      unsubscribe?.();
    };
  }, []);
  const handleStopExternalCliTask = useCallback((taskId: string) => {
    const bridge = getBridgeOrNull();
    if (!bridge?.externalCliStop) return;
    setStoppingExternalCliId(taskId);
    void bridge.externalCliStop(taskId)
      .catch((error) => setHostError(error))
      .finally(() => {
        setStoppingExternalCliId((current) => (current === taskId ? null : current));
      });
  }, [setHostError]);
  const liveExternalCliTasks = useMemo(
    () => selectVisibleMainShellExternalCliTasks(
      externalCliTasks,
      activeSessionId ?? null,
      new Set(dismissedExternalCliIds),
    ),
    [externalCliTasks, activeSessionId, dismissedExternalCliIds],
  );
  const [desktopAutomationState, setDesktopAutomationState] = useState<DesktopAutomationRunState | null>(null);
  useEffect(() => {
    const bridge = getBridgeOrNull();
    if (!bridge) return undefined;
    let active = true;
    void bridge.desktopAutomationGetStatus?.()
      .then((nextState) => {
        if (active && nextState) setDesktopAutomationState(nextState);
      })
      .catch(() => undefined);
    const unsubscribe = bridge.onDesktopAutomationEvent?.((nextState) => {
      if (active && nextState) setDesktopAutomationState(nextState);
    });
    return () => {
      active = false;
      unsubscribe?.();
    };
  }, []);
  const handleDesktopTakeover = useCallback(() => {
    const bridge = getBridgeOrNull();
    if (!bridge?.desktopAutomationTakeover) return;
    void bridge.desktopAutomationTakeover(activeSessionIdRef.current ?? undefined)
      .then((nextState) => {
        if (nextState) setDesktopAutomationState(nextState);
      })
      .catch((error) => setHostError(error));
  }, [activeSessionIdRef, setHostError]);
  const handleDesktopHandback = useCallback((resume = false) => {
    const bridge = getBridgeOrNull();
    if (!bridge?.desktopAutomationHandback) return;
    void bridge.desktopAutomationHandback({ resume })
      .then((nextState) => {
        if (nextState) setDesktopAutomationState(nextState);
      })
      .catch((error) => setHostError(error));
  }, [setHostError]);
  const handleDesktopTogglePipDetached = useCallback((detached: boolean) => {
    void getBridgeOrNull()?.desktopAutomationSetPipDetached?.(detached)
      .then(setDesktopAutomationState)
      .catch(error => setHostError(error));
  }, [setHostError]);
  const handleDesktopEmergencyStop = useCallback(() => {
    const bridge = getBridgeOrNull();
    if (!bridge?.desktopAutomationEmergencyStop) return;
    void bridge.desktopAutomationEmergencyStop()
      .then((nextState) => {
        if (nextState) setDesktopAutomationState(nextState);
      })
      .catch((error) => setHostError(error));
  }, [setHostError]);
  const {
    handleSelectProject, handleCreateProject, handleSelectSession, handleNewSession,
    orgActions, activeProject, derivedFromParent, approvalAnchorRef, handlePeekHandoff,
    handleSkipHandoff, handleClaimHandoff, refreshSessionList,
  } = organization;
  const timeTravel = useTimeTravel({
    sessionId: activeSessionId,
    activeSessionIdRef,
    running: activeSession?.status === 'running' || activeSession?.status === 'waitingApproval',
    isRunning: () => activeSessionIdRef.current === activeSessionId &&
      (activeSession?.status === 'running' || activeSession?.status === 'waitingApproval'),
    onApplied: (result, select) => {
      if (!select) return;
      void refreshSessionList().then(() => handleSelectSession(result.session.id)).catch(setHostError);
    },
  });
  const timeTravelRunning = activeSession?.status === 'running' || activeSession?.status === 'waitingApproval';
  const {
    setLeftCollapsed, appInfo, workspaceElement, setWorkspaceElement, mainStage, settings,
    leftWidth, draggingHandle, setDraggingHandle, leftOverlayOpen, setLeftOverlayOpen,
    workbenchOpen, workbenchFullscreen, mainBoundaryKey, leftCollapsed, findOpen,
    setFindJumpId, setFindJumpSessionId, setFindOpen, findJumpId, findJumpSessionId, findTarget, setFindTarget,
    workbenchTabs, activePrimaryTabId,
    activeSecondaryTabId, workbenchSplit, layoutHost, viewportWidth, workbenchTabsRef, layout,
    settingsOpen, settingsSection, settingsError, setSettingsError, setSettingsOpen,
    pluginMarketIntent,
  } = windowState;
  const {
    handleOpenSettings, handleOpenSchedules, handleOpenPluginMarket, handleOpenScratchpad, showInlineLeft,
    narrowOverlayMode, handleExpandLeft, effectiveRightWidth, overlayModalOpen,
    handleSettingsSectionChange, handleUpdateSettings, handleCloseSettings,
  } = windowActions;
  const { resolvedBaseTheme } = theme;
  const peekSettings = useWorkspacePeekSettings();
  const wallpaperSettings = peekSettings ?? settings;
  const wallpaperActive = Boolean(
    wallpaperSettings.customTheme.enabled &&
      (wallpaperSettings.customTheme.backgroundImageUrl || wallpaperSettings.customTheme.backgroundVideoToken),
  );
  /**
   * 从「模型用量 → 请求」跳到指定轮次：设置浮层先关，等目标会话详情就绪后
   * 找到该 turnId 的首条消息，再交给 TimelineList 既有的滚动定位链路。
   * 直接 `scrollTo` 会在详情尚未加载时扑空。
   */
  const [pendingTurnJump, setPendingTurnJump] = useState<{ sessionId: string; turnId: string } | null>(null);
  const openMemorySettings = useCallback(() => handleOpenSettings('agents-memory'), [handleOpenSettings]);
  const handleJumpToSessionTurn = useCallback((sessionId: string, turnId: string) => {
    setSettingsOpen(false);
    setPendingTurnJump({ sessionId, turnId });
    if (activeSessionIdRef.current !== sessionId) {
      void refreshSessionList()
        .then(() => handleSelectSession(sessionId))
        .catch(() => handleSelectSession(sessionId));
    }
  }, [handleSelectSession, refreshSessionList, setSettingsOpen]);
  useEffect(() => {
    if (!pendingTurnJump) return;
    if (activeDetail?.session.id !== pendingTurnJump.sessionId) return;
    const message = activeDetail.messages.find((item) => item.turnId === pendingTurnJump.turnId);
    if (!message) return;
    setFindTarget(null);
    setFindJumpSessionId(pendingTurnJump.sessionId);
    setFindJumpId(message.id);
    setPendingTurnJump(null);
  }, [activeDetail, pendingTurnJump, setFindJumpId, setFindJumpSessionId, setFindTarget]);
  const desktopCommands = useDesktopCommands({
    surface: windowState.commandSurface, setSurface: windowState.setCommandSurface,
    windowState, windowActions, sessionState, organization, workbench, composer: commandActions,
    modelState, collaboration: collaborationState, resolvedBaseTheme,
    onOpenHelpDrawer: setHelpDrawerMode,
    onOpenQuickNote: scratchpad.available ? () => setQuickNoteOpen(true) : undefined,
    onRestartAndContinue: () => restartContinueRef.current?.(),
  });
  const {
    sessionDraftsRef, newSessionDraftRef, setActiveSessionAttachmentCount,
    handleActiveSessionAttachmentPathsChange, sessionDrafts, handleActiveDraftChange,

    setNewSessionAttachmentCount, handleNewSessionAttachmentPathsChange, newSessionDraft,
    handleNewSessionDraftChange, newSessionDraftTouchedRef,
  } = drafts;

  const handleTabPtyChange = useCallback((tabId: string, ptyId: string | null) => {
    void layoutSetTabPty(tabId, ptyId).catch(() => {});
  }, []);

  /**
   * 把速记内容**追加**进当前输入框草稿（M12-2）。
   *
   * 必须走 `decodeComposerDraft` / `encodeComposerDraft`：草稿里可能已有批注与长文本胶囊，
   * 直接 `draft + text` 会把那些胶囊的编码块冲掉——用户只是想把一句话填进输入框，
   * 不该为此丢掉自己已经贴好的引用。
   */
  const handleFillDraftFromNote = useCallback((content: string) => {
    const sessionId = activeSessionIdRef.current;
    if (!sessionId) return;
    const raw = sessionDraftsRef.current[sessionId] ?? activeDetailRef.current?.session.draftText ?? '';
    const current = decodeComposerDraft(raw);
    const joined = current.text.trim().length > 0 ? current.text + String.fromCharCode(10) + content : content;
    handleActiveDraftChange(encodeComposerDraft({ ...current, text: joined }));
  }, [handleActiveDraftChange]);

  const handleAttachNote = useCallback((note: ScratchpadAttachmentNote, targetSessionId?: string) => {
    const sessionId = targetSessionId ?? activeSessionIdRef.current;
    if (!sessionId) return;
    const trimmed = note.content.trim();
    if (!trimmed) return;
    const activeDraft = activeDetailRef.current?.session;
    const raw = sessionDraftsRef.current[sessionId]
      ?? getLiveSessionDraftSnapshot(sessionId)
      ?? (activeDraft?.id === sessionId ? activeDraft.draftText : sessions.find((session) => session.id === sessionId)?.draftText)
      ?? '';
    const current = decodeComposerDraft(raw);
    const firstLine = trimmed.split(/\r?\n/, 1)[0]?.trim() || trimmed;
    const preview = firstLine.length > 24 ? `${firstLine.slice(0, 24)}…` : firstLine;
    const nextItem = {
      id: `note_${note.id}_${Date.now()}`,
      label: preview,
      noteColor: note.color,
      fullText: note.content,
      charCount: note.content.length,
    };
    handleActiveDraftChange(encodeComposerDraft({
      ...current,
      topLongTexts: [...current.topLongTexts, nextItem],
    }), sessionId);
  }, [handleActiveDraftChange, sessions]);

  /**
   * 侧栏跨会话消息搜索（E-13）：把命中结果交给侧栏分「消息正文」一段展示。
   *
   * 宿主未接搜索时返回空数组而不是抛错：侧栏的标题搜索照常工作，
   * 正文那一段自然显示「无匹配消息」。
   */
  const handleSearchMessages = useCallback(async (query: string) => {
    const search = getBridgeOrNull()?.searchMessages;
    if (!search) return [];
    const result = await search({ query, limit: 30 });
    return result.messages;
  }, []);

  /**
   * 点中一条搜索命中：先切会话，再把跳转目标交给 TimelineList 延迟消费。
   *
   * 顺序是硬契约：跳转请求必须带着来源会话 id，TimelineList 会等会话对齐、
   * 详情读完、ref 登记好才真正滚——直接 `scrollTo` 只会扑空。
   */
  const handleJumpToSearchHit = useCallback((hit: SearchMessageHit) => {
    if (activeSessionIdRef.current !== hit.sessionId) {
      handleSelectSession(hit.sessionId);
    }
    setFindTarget(null);
    setFindJumpSessionId(hit.sessionId);
    setFindJumpId(hit.messageId);
  }, [handleSelectSession, setFindTarget]);

  /**
   * 本会话用过的技能（E-13 资产箱）：`activate_skill` 工具调用与斜杠强制激活合并去重。
   *
   * 两者是**同一个技能的两条来路**：用户在输入台敲 `/skill` 与模型自己调工具，
   * 在界面上应该都算「用过它」。只认其中一条会让用户找不到自己明明激活过的技能。
   */
  const activeUsedSkills = useMemo(() => collectUsedSkillSlugs(activeDetail?.messages ?? []), [activeDetail?.messages]);
  const railController = useTwinRailPopoverController();
  const closeRail = railController.setOpen;
  useEffect(() => closeRail(null), [activeSessionId, closeRail]);

  const [assetPreview, setAssetPreview] = useState<{ sessionId: string; path: string; sha256: string | null } | null>(null);
  const handleOpenAttachmentPath = useCallback((path: string, sha256: string | null) => {
    const sessionId = activeSessionIdRef.current;
    if (sessionId) setAssetPreview({ sessionId, path, sha256 });
  }, [activeSessionIdRef]);
  const assetAttachment = assetPreview?.sessionId === activeDetail?.session.id && assetPreview
    ? activeDetail?.messages.flatMap(message => message.attachments ?? []).find(attachment => attachment.path === assetPreview.path && (attachment.sha256 ?? null) === assetPreview.sha256)
    : undefined;
  const {
    handleOpenMainCrashPreview, handleOpenDiagnosticsPreview, handleGenuiAction,
    handleMessageFeedback, handleForkFromMessage, handleEditUserMessage,
    handleQuoteOrAnnotateSelection, handleRespondVaultRequest, handleRespondQuestion, handleRespondApproval,
    handleStopSession, handleRemoveQueuedMessage,
    handleReclaimQueuedMessage, handleResumeQueue, handlePluginComposerInsert,
    handleInsertBrowserCapture, handleRestoreChange,
  } = messageActions;
  const {
    handleOpenWorkbench, handleOpenFileDiff, handleOpenTeamBoard, handleOpenCodeReview,
    handleOpenWorkspaceFileFromChat, handleAddPluginWorkbenchTab, handleAddWorkbenchTab,
    handleCloseWorkbenchTab, handleToggleWorkbenchSplit, handleCloseWorkbench,
    handleOpenWorkbenchFile, handleOpenHtmlInBrowser,
  } = workbench;
  const mainOwnerId = activeSession?.id;
  const openMainFile = useCallback((path: string, line?: number, column?: number, endLine?: number) => {
    if (mainOwnerId) handleOpenWorkspaceFileFromChat(path, line, column, endLine, mainOwnerId);
  }, [mainOwnerId, handleOpenWorkspaceFileFromChat]);
  useEffect(() => {
    if ((settings.browser?.externalLinkBehavior ?? 'builtin') !== 'builtin' || !activeSession) return;
    const openInWorkbench = (event: MouseEvent) => {
      if ((event.button !== 0 && event.button !== 1) || !(event.target instanceof Element)) return;
      const anchor = event.target.closest<HTMLAnchorElement>('a[target="_blank"][href]');
      if (!anchor || !/^https?:\/\//i.test(anchor.href)) return;
      event.preventDefault();
      event.stopPropagation();
      void layoutAddTab({
        kind: 'browser', pane: 'primary', title: TAB_KIND_META.browser.title,
        sessionId: activeSession.id, initialUrl: anchor.href, reuse: 'kind', open: true,
      }).catch(setHostError);
    };
    window.addEventListener('click', openInWorkbench, true);
    window.addEventListener('auxclick', openInWorkbench, true);
    return () => {
      window.removeEventListener('click', openInWorkbench, true);
      window.removeEventListener('auxclick', openInWorkbench, true);
    };
  }, [activeSession?.id, settings.browser?.externalLinkBehavior, setHostError]);

  const {
    handleClearGoal, handleToggleGoalContinuation, handlePermissionModeChange,
    handleTogglePlanMode, handleToggleComposerGoal, executeSlashAction, handleSelectModel,
    handleSelectRouteGroup, selectedRouteGroup,
    orchestratorPicker, savingModelChoice,
    handleNewSessionPermissionChange,
  } = commandActions;
  const {
    teamHostAvailable, teamSnapshot, subagentSnapshot,
    collaborationDrafts, setCollaborationDraft, selectSessionCollaboration, subagentProfiles, activeCollaborationKey,
    openHandoffs, skippedHandoffIds, claimingHandoffId, handoffNotice, setHandoffNotice,
  } = collaborationState;
  const {
    handleCreateTeam, handleStopAllTeam, handleResumeAllTeam, handleSetTeamReadonly,
    handleDisbandTeam, handleOpenSubagentSession, handleStopSubagentRun,
    handleMergeSubagentsToTeam, handleRespondSubagentApproval, handleSubagentPromoted,
    teamUsageForBar, handleOpenSideFileChange, renderTeamBoard, renderSubagentSession,
  } = collaboration;
  /**
   * 上栏右轨的两枚真实计数（团队人数 / 待审条数）。
   *
   * 为什么在这里算：输入台上栏只需要数字，团队卡与审批行仍由 `ComposerTwinRailTeam`
   * 内部用同一套 `useMemberPendingApprovals` 拉真源；这里复用同一份快照，避免两套口径。
   */
  const teamMemberCount = (teamHostAvailable ? teamSnapshot.status?.members : null)
    ?.filter((member) => member.state !== 'killed').length ?? 0;
  const memberApprovals = useMemberPendingApprovals(
    teamHostAvailable ? teamSnapshot : EMPTY_TEAM_SNAPSHOT,
    memberDisplayName,
  );

  const { plugins, slashCommands } = extensions;
  const { savedSettingsRef, setSettings } = windowState;
  const pinSaveSeqRef = React.useRef(0);
  useEffect(() => {
    let version = 0;
    const unsubscribe = watchWorkbenchPins(() => {
      const read = ++version;
      void getBridgeOrNull()?.getSettings?.().then((current) => {
        if (version !== read || !current) return;
        const workbenchPinnedCards = normalizeWorkbenchPinnedCards(current.workbenchPinnedCards);
        savedSettingsRef.current = { ...savedSettingsRef.current, workbenchPinnedCards };
        setSettings((cur) => ({ ...cur, workbenchPinnedCards }));
      }).catch(setHostError);
    });
    return () => { version++; unsubscribe(); };
  }, [savedSettingsRef, setSettings, setHostError]);

  // 固定卡只提交单字段补丁并立即反馈界面，不走全量设置快照，避免覆盖并发的主题/模型保存。
  const updatePinnedCards = (next: WorkbenchStarterTabKind[]) => {
    const seq = ++pinSaveSeqRef.current;
    const prevPins = [...(savedSettingsRef.current.workbenchPinnedCards ?? DEFAULT_WORKBENCH_PINNED_CARDS)];
    savedSettingsRef.current = { ...savedSettingsRef.current, workbenchPinnedCards: next };
    setSettings((cur) => ({ ...cur, workbenchPinnedCards: next }));
    void updateWorkbenchPinnedCards(next).then((savedPins) => {
      if (seq !== pinSaveSeqRef.current) return;
      savedSettingsRef.current = { ...savedSettingsRef.current, workbenchPinnedCards: savedPins };
      setSettings((cur) => ({ ...cur, workbenchPinnedCards: savedPins }));
    }).catch((err) => {
      if (seq !== pinSaveSeqRef.current) return;
      savedSettingsRef.current = { ...savedSettingsRef.current, workbenchPinnedCards: prevPins };
      setSettings((cur) => ({ ...cur, workbenchPinnedCards: prevPins }));
      setHostError(err);
    });
  };
  const slashCommandTones = React.useMemo(() => buildSlashCommandToneMap(slashCommands), [slashCommands]);
  /**
   * 3.0-R8-1：团队页签体兜底。
   *
   * 诊断：`renderTeamBoard()` 在**没有活动会话**时返回 `null`，页签容器照常渲染，
   * 于是 `/team` 打开的看板是一片**完全空白**的面板——用户看不出是没会话、还是坏了。
   * 这里把 `null` 换成一句可读的说明，同一位置不再出现「什么都没画」的空白态。
   */
  const renderTeamBoardOrHint = React.useCallback(() => {
    const board = renderTeamBoard();
    if (board) return board;
    return (
      <div className="flex h-full min-h-0 items-center justify-center p-6">
        <div
          role="status"
          data-team-board-empty="no-session"
          className="max-w-[360px] rounded-[var(--radius-panel)] border border-dashed border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-4 py-6 text-center text-[length:var(--fs-xs)] text-[var(--text-muted)]"
        >
          {t('chat.teamBoardNeedsSession')}
        </div>
      </div>
    );
  }, [renderTeamBoard]);
  const hardwareActionInFlight = React.useRef(false);
  const {
    activeSessionAnnotations, handleCreateActiveAnnotation, handleUpdateActiveAnnotation,
    handleDeleteActiveAnnotation, isActiveInitialSendPendingSameDraft,
    handleClearActiveAnnotations,
  } = annotations;
  const { handleSendInActiveSession, handleCreateAndSend } = sending;
  const { activeVaultRequests, activeQuestions, activeApprovals, approvalNotices } = approvals;
  const { backgroundTasks, loadTail } = useScopedBackgroundTasks(activeSessionId, () =>
    toast?.show({ tone: 'error', message: t('chat.backgroundFailure') }));
  const { pendingApprovals, pendingQuestions, pendingVaultRequests, unreadSessionIds, sessionPendingKeys, sessionAttentionHydrated } = sessionState;
  const activePending = dedupePendingAttentionItems({
    approvals: activeApprovals, questions: activeQuestions, vaultRequests: activeVaultRequests,
    memberApprovals: teamHostAvailable ? memberApprovals.approvals : [],
    subagentApprovals: subagentSnapshot.approvals,
  });
  // 上栏团队/子代理胶囊只统计协作审批并按请求去重，不混入主会话自身提问与凭证请求。
  const pendingReviewCount = dedupePendingAttentionItems({
    memberApprovals: teamHostAvailable ? memberApprovals.approvals : [],
    subagentApprovals: subagentSnapshot.approvals,
  }).pendingCount;
  const pendingCountBySession = new Map<string, number>();
  const pendingKeys = new Set<string>();
  if (sessionPendingKeys) {
    for (const [id, keys] of Object.entries(sessionPendingKeys)) {
      if (keys.length > 0) pendingCountBySession.set(id, keys.length);
      for (const key of keys) pendingKeys.add(key);
    }
  } else {
    const pendingIds = new Set([...Object.keys(pendingApprovals), ...Object.keys(pendingQuestions), ...Object.keys(pendingVaultRequests)]);
    if (activeSessionId) pendingIds.add(activeSessionId);
    for (const id of pendingIds) {
      const items = (id === activeSessionId ? activePending : dedupePendingAttentionItems({
        approvals: partitionApprovals(pendingApprovals[id] ?? [], Date.now()).active,
        questions: pendingQuestions[id], vaultRequests: pendingVaultRequests[id],
      })).items;
      if (items.length > 0) pendingCountBySession.set(id, items.length);
      for (const item of items) pendingKeys.add(item.key);
    }
  }
  const pendingSignature = [...pendingKeys].sort().join('\n');
  const latestPendingKeysRef = React.useRef(pendingKeys);
  latestPendingKeysRef.current = pendingKeys;
  const previousPendingRef = React.useRef(new Set<string>());
  const batchBaselineDoneRef = React.useRef(false);
  const batchToastStateRef = React.useRef<{ keys: Set<string>; timer: number | null; startedAt: number }>({ keys: new Set(), timer: null, startedAt: 0 });
  const batchToastFnsRef = React.useRef({ toast, t });
  batchToastFnsRef.current = { toast, t };
  useEffect(() => {
    const batch = batchToastStateRef.current;
    if (!sessionAttentionHydrated || !batchBaselineDoneRef.current) {
      previousPendingRef.current = new Set(latestPendingKeysRef.current);
      if (sessionAttentionHydrated) batchBaselineDoneRef.current = true;
      return;
    }
    const currentKeys = latestPendingKeysRef.current;
    const fresh = [...currentKeys].filter(key => !previousPendingRef.current.has(key));
    previousPendingRef.current = new Set(currentKeys);
    if (fresh.length === 0) return;
    for (const key of fresh) batch.keys.add(key);
    if (batch.timer !== null) window.clearTimeout(batch.timer);
    const now = Date.now();
    if (!batch.startedAt) batch.startedAt = now;
    // 尾随窗口合并密集连发并封顶 1s 等待，只弹一次合并轻提示且不抢焦点。
    const delay = Math.max(0, Math.min(250, 1_000 - (now - batch.startedAt)));
    batch.timer = window.setTimeout(() => {
      batch.timer = null;
      batch.startedAt = 0;
      const added = [...batch.keys].filter(key => latestPendingKeysRef.current.has(key));
      batch.keys.clear();
      if (added.length > 1) batchToastFnsRef.current.toast?.show({ tone: 'info',
        message: batchToastFnsRef.current.t('workbench.newPendingBatch', buildBatchedPendingNotice(added.length)) });
    }, delay);
  }, [pendingSignature, sessionAttentionHydrated]);
  useEffect(() => () => {
    const batch = batchToastStateRef.current;
    if (batch.timer !== null) window.clearTimeout(batch.timer);
    batch.timer = null;
    batch.keys.clear();
  }, []);
  const {
    composerHandleRef, composerTextareaRef, providers, modelMetadata, selectedProviderId,
    selectedModelId, reasoningEffort, setReasoningEffort, newSessionComposerHandleRef,
    newSessionPermission, newSessionWorkMode, setNewSessionWorkMode, newSessionGoalEnabled,
    handleNewSessionGoalEnabledChange, modelReference,
  } = modelState;
  const { refreshProvidersAndModels } = sessionController;

  // 独立 Worktree（B3-2）：新建页与侧栏只定分支名，副本与会话在首条消息提交时才建。
  const collaborationSelectionActive = Boolean(
    collaborationDrafts[activeCollaborationKey]?.selection,
  );
  const worktree = useSessionWorktree(sessionState, modelState, drafts, {
    collaborationSelectionActive,
    sendInActiveSession: handleSendInActiveSession,
  });
  const worktreeCleaned = worktree.worktreeCleaned;
  const worktreeCleanedMessage = t('workbench.shellWorktreeCleaned');
  const resumeStoppedTurn = activeDetail?.session.id === activeSessionId &&
    !worktreeCleaned && !activeDetail.queuePaused &&
    (turnContinuation.state?.kind === 'empty' || !turnContinuation.suppressLegacyGoalRecovery)
    ? interruptedTurnId(activeDetail.session.status, activeDetail.turns, activeDetail.messages)
    : null;
  const sendInActiveSessionGated = (
    text: string,
    attachments?: AttachmentInput[],
    mode?: 'queue' | 'inject',
    internal?: boolean,
    options?: { preserveDraft?: boolean },
  ) => {
    if (worktreeCleaned) {
      const blocked = new Error(worktreeCleanedMessage);
      setHostError(blocked);
      return Promise.reject(blocked);
    }
    return handleSendInActiveSession(text, attachments, mode, internal, options);
  };
  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') return undefined;
    const channel = new BroadcastChannel(COMPOSER_SETTINGS_CHANNEL);
    channel.onmessage = ({ data }) => {
      if (data === 'settings') {
        handleOpenSettings();
        return;
      }
      if (isSettingsSectionId(data)) handleOpenSettings(data);
    };
    return () => channel.close();
  }, [handleOpenSettings]);

  const handleSendQueuedNow = async (sessionId: string, messageId: string) => {
    if (activeSessionIdRef.current !== sessionId || worktreeCleaned) return;
    const bridge = getBridgeOrNull();
    if (!bridge?.sendQueuedMessageNow) return;
    try {
      const { accepted } = await bridge.sendQueuedMessageNow({ sessionId, messageId });
      if (!accepted && activeSessionIdRef.current === sessionId) {
        toast?.show({ tone: 'error', message: t('errors.hookQueuedMessageBusy') });
      }
    } catch (error) {
      if (activeSessionIdRef.current === sessionId) setHostError(error);
    } finally {
      await sessionState.refreshQueueSnapshot(sessionId);
    }
  };

  const handleOpenWorkbenchGated = () => {
    if (worktreeCleaned) {
      setHostError(new Error(worktreeCleanedMessage));
      return;
    }
    handleOpenWorkbench();
  };
  const handleRestoreChangeGated = async (...args: Parameters<typeof handleRestoreChange>) => {
    if (worktreeCleaned) {
      setHostError(new Error(worktreeCleanedMessage));
      return undefined;
    }
    return handleRestoreChange(...args);
  };
  const handleCreateAndSendGated = (text: string, attachments?: AttachmentInput[]) =>
    // 速查与无参向导先走本地命令入口，保留待创建的分支。
    worktree.pending && !/^\s*\/(?:help(?=\s|$)|guide\s*$)/i.test(text)
      ? worktree.createAndSend(text, attachments)
      : handleCreateAndSend(text, attachments);

  const handleSelectGuideTopic = async (topic: string) => {
    const command = `/guide ${topic}`;
    const sessionId = activeSessionIdRef.current;
    const current = activeDetailRef.current?.session;
    if (sessionId && current?.id !== sessionId) return;

    const currentDraft = sessionId
      ? sessionDraftsRef.current[sessionId] ?? getLiveSessionDraftSnapshot(sessionId) ?? current?.draftText ?? ''
      : newSessionDraftRef.current;
    const hasDraftText = decodeComposerDraft(currentDraft).text.trim().length > 0;

    const fillDraft = () => {
      if (activeSessionIdRef.current !== sessionId) return;
      if (sessionId) {
        handleActiveDraftChange(appendReviewPromptToDraft(currentDraft, command));
        composerHandleRef.current?.focus();
      } else {
        handleNewSessionDraftChange(appendReviewPromptToDraft(currentDraft, command));
        newSessionComposerHandleRef.current?.focus();
      }
    };

    const shouldFillDraft = sessionId
      ? current?.status === 'running' || current?.status === 'waitingApproval' || current?.workMode === 'plan' ||
        hasLivePendingInitialDraftSeed(sessionId) || worktreeCleaned
      : newSessionWorkMode === 'plan' || commandActions.newSessionOrchestratorPhase === 'plan' ||
        worktree.pending || drafts.newSessionCreatingCountRef.current > 0;
    if (shouldFillDraft) {
      if (hasDraftText) {
        setHostError(new Error(t('errors.hookGuideDraftExists')));
        return;
      }
      fillDraft();
      return;
    }

    try {
      if (sessionId) await handleSendInActiveSession(command, undefined, undefined, undefined, { preserveDraft: true });
      else await handleCreateAndSend(command);
    } catch (error) {
      if (activeSessionIdRef.current !== sessionId) return;
      setHostError(error);
      if (getComposerSendErrorAcceptance(error) !== true) fillDraft();
    }
  };

  const sessionRunning =
    activeSession?.status === 'running' || activeSession?.status === 'waitingApproval';
  const handbackTokens = React.useRef(new Set<string>());
  const handbackInFlight = React.useRef(new Set<string>());
  const desktopResume = React.useRef({ activeDetail, worktreeCleaned, handleSendInActiveSession });
  React.useLayoutEffect(() => {
    desktopResume.current = { activeDetail, worktreeCleaned, handleSendInActiveSession };
  });
  useEffect(() => getBridgeOrNull()?.onDesktopAutomationHandbackContinue?.(event => {
    const tokens = handbackTokens.current;
    if (!event?.token || !event.sessionId || tokens.has(event.token)) return;
    tokens.add(event.token);
    if (tokens.size > 64) tokens.delete(tokens.values().next().value!);
    queueMicrotask(() => {
      const latest = desktopResume.current;
      const current = latest.activeDetail?.session ?? null;
      if (!canContinueAfterVaultHandback({
        activeSessionId: activeSessionIdRef.current, sessionId: event.sessionId,
        current,
        running: current?.status === 'running' || current?.status === 'waitingApproval',
        worktreeCleaned: latest.worktreeCleaned,
      })) return;
      if (handbackInFlight.current.has(event.sessionId)) return;
      handbackInFlight.current.add(event.sessionId);
      const target = event.targetTitle?.trim() || event.processName?.trim() || td('bannerFallbackWindow');
      void latest.handleSendInActiveSession(td('handbackResumeMessage', { target }), undefined, undefined,
        undefined, { preserveDraft: true })
        .catch(() => undefined)
        .finally(() => { handbackInFlight.current.delete(event.sessionId); });
    });
  }), [activeDetailRef, activeSessionIdRef]);

  const latestTimelineActions = {
    handleMessageFeedback, handleForkFromMessage, handleEditUserMessage,
    openTimeTravel: timeTravel.open, executeSlashAction, sendInActiveSessionGated,
  };
  const timelineActionsRef = React.useRef(latestTimelineActions);
  timelineActionsRef.current = latestTimelineActions;
  const timelineActions = React.useMemo(() => ({
    feedback: (...args: Parameters<typeof handleMessageFeedback>) => void timelineActionsRef.current.handleMessageFeedback(...args),
    fork: (messageId: string) => void timelineActionsRef.current.handleForkFromMessage(messageId),
    timeTravel: (messageId: string) => void timelineActionsRef.current.openTimeTravel(messageId),
    edit: (...args: Parameters<typeof handleEditUserMessage>) => timelineActionsRef.current.handleEditUserMessage(...args),
    switchModel: () => void timelineActionsRef.current.executeSlashAction('open_model_picker', '', activeSessionIdRef.current ? 'active' : 'new'),
    retry: (turnId: string): Promise<void> | undefined => {
      const detail = activeDetailRef.current;
      if (detail?.session.id !== activeSessionIdRef.current) return;
      const lastUserMsg = detail?.messages.findLast((m) => m.turnId === turnId && m.role === 'user');
      if (!lastUserMsg) return;
      const attachments = lastUserMsg.attachments?.map(({ id, path, kind, name, sha256 }) => ({ id, path, kind, name, sha256 })) ?? [];
      if (!lastUserMsg.content && !attachments.length) return;
      return timelineActionsRef.current.sendInActiveSessionGated(lastUserMsg.content, attachments)
        .then(() => undefined)
        .catch(() => undefined);
    },
  }), [activeDetailRef, activeSessionIdRef]);
  const selectedModelTarget = commandActions.resolveSelectedModel();
  const {
    configRecovery, saveSettings, refreshProvidersForRecovery, continueOriginal,
  } = useConfigRecoveryController({
    activeSessionId,
    activeProjectId,
    activeDetail: activeDetail?.session.id === activeSessionId ? activeDetail : null,
    activeSessionStatus: activeSession?.status ?? null,
    activeDetailRef,
    activeSessionIdRef,
    blockedSend: sending.blockedSend,
    clearBlockedSend: sending.clearBlockedSend,
    targetModelReady: Boolean(selectedModelTarget.providerId && selectedModelTarget.hasKey),
    worktreeCleaned,
    handleUpdateSettings,
    refreshProvidersAndModels,
    sendInActiveSession: sendInActiveSessionGated,
    createAndSendNewSession: handleCreateAndSendGated,
    retryTurn: timelineActions.retry,
    closeSettings: handleCloseSettings,
    prepareNewSessionDraft: (packedText) => {
      const restored = newSessionDraftRef.current;
      if (!restored || decodeComposerDraft(restored).text === packedText) handleNewSessionDraftChange('');
    },
  });
  const hostErrorConfigBlocked = isConfigBlockedErrorLike(hostError);
  const configRecoveryBar = configRecovery.visible ? (
    <div data-testid="config-recovery-bar" className="flex shrink-0 flex-wrap items-center gap-2 border-b border-[var(--border-hairline)] px-3 py-2">
      <span role="status" className="min-w-0 flex-1 break-words text-[length:var(--fs-sm)] text-[var(--text-secondary)]">
        {t(configRecovery.ready ? 'chat.recoveryConfigReady' : 'chat.recoveryConfigWaiting')}
      </span>
      {!configRecovery.ready && (
        <Button size="sm" variant="ghost" onClick={() => handleOpenSettings('models')}>
          {t('workbench.shellConfigureModel')}
        </Button>
      )}
      <Button size="sm" variant={configRecovery.ready ? 'primary' : 'secondary'}
        className={!configRecovery.ready ? 'opacity-55' : undefined}
        disabled={!configRecovery.ready} onClick={() => continueOriginal(false)}>
        {t(configRecovery.actionLabelKey)}
      </Button>
    </div>
  ) : null;
  const reviewPrefill = workbench.reviewRequest?.sessionId === activeSession?.id ? workbench.reviewRequest : null;

  const workspaceStage = mainStage === 'workspace';
  const stageElementRef = React.useRef<HTMLElement>(null);
  React.useLayoutEffect(() => {
    if (!workspaceStage && document.activeElement === document.body) {
      stageElementRef.current?.focus({ preventScroll: true });
    }
  }, [mainStage, pluginMarketIntent?.revision, workspaceStage]);
  const sidePanelRef = React.useRef<SideConversationPanelHandle>(null);
  const sideDraftsRef = React.useRef(new Map<string, string>());
  const workbenchVisible = workspaceStage && workbenchOpen && !!activeSession;
  const workbenchPresent = usePanelPresence(workbenchOpen && !!activeSession, settings.reducedMotion);
  useEffect(() => {
    const onCommand = (event: Event) => {
      const detail = (event as CustomEvent<{ parentSessionId?: string; sessionId?: string }>).detail;
      if (detail.parentSessionId === activeSessionIdRef.current) workbench.openBtw(detail.parentSessionId, detail.sessionId, true);
    };
    window.addEventListener('jsll:open-btw-command', onCommand);
    return () => window.removeEventListener('jsll:open-btw-command', onCommand);
  }, [activeSessionIdRef, workbench]);
  const insertBtwQuote = async (quote: QuoteChipInput, sessionId: string) => {
    const inserted = await messageActions.insertQuoteInMain(quote, sessionId);
    if (!inserted) return false;
    if (workbenchFullscreen && activeSessionIdRef.current === sessionId) {
      try {
        await layoutPatchMain({ fullscreen: false });
      } catch (error) {
        setHostError(error);
      }
    }
    if (activeSessionIdRef.current === sessionId) {
      modelState.composerHandleRef.current?.flashHandback?.();
    }
    return true;
  };
  const [settingsOpenedOnce, setSettingsOpenedOnce] = useState(false);
  useEffect(() => {
    if (settingsOpen) setSettingsOpenedOnce(true);
  }, [settingsOpen]);
  const drawerPresent = usePanelPresence(leftOverlayOpen && narrowOverlayMode, settings.reducedMotion || windowState.commandSurface !== null);
  const requestCloseWorkbenchTab = (id: string) => {
    if (workbenchTabsRef.current.find((tab) => tab.id === id)?.dirty) {
      setPendingWorkbenchDiscard((pending) => pending ?? { action: 'close', id });
      return;
    }
    void handleCloseWorkbenchTab(id).catch(setHostError);
  };
  const dismissWorkbenchDiscard = () => {
    if (!workbenchDiscardInFlight.current) setPendingWorkbenchDiscard(null);
  };
  const confirmWorkbenchDiscard = async () => {
    if (!pendingWorkbenchDiscard || workbenchDiscardInFlight.current) return;
    const { action, id } = pendingWorkbenchDiscard;
    workbenchDiscardInFlight.current = true;
    setDiscardingWorkbench(true);
    try {
      if (action === 'reattach') await layoutReattach(id);
      else if (workbenchTabsRef.current.some((tab) => tab.id === id)) await handleCloseWorkbenchTab(id);
    } catch (error) {
      setHostError(error);
    } finally {
      workbenchDiscardInFlight.current = false;
      setDiscardingWorkbench(false);
      setPendingWorkbenchDiscard(null);
    }
  };
  const reattachingWorkbench = pendingWorkbenchDiscard?.action === 'reattach';
  const initialWorkspace = useMemo(() => loadPersistedSessionWorkspace(), []);
  const [sessionTabs, setSessionTabs] = useState<string[]>(initialWorkspace.sessionTabs);
  const settingsHydrated = sessionController.settingsHydrated;
  const cachedOpenMode = useMemo(readCachedSessionOpenMode, []);
  const sessionOpenMode: SessionOpenMode = settingsHydrated
    ? (settings.sessionOpenMode ?? 'tabs')
    : (cachedOpenMode ?? settings.sessionOpenMode ?? 'tabs');
  const showSessionTabStrip = sessionOpenMode !== 'single' && sessionTabs.length > 1;
  const [secondaryPane, setSecondaryPane] = useState<{ id: string; edge: 'left' | 'right' } | null>(initialWorkspace.secondaryPane);
  const [splitWidth, setSplitWidth] = useState(0);
  const [splitRatio, setSplitRatio] = useState(initialWorkspace.splitRatio);
  const [secondaryFocused, setSecondaryFocused] = useState(false);
  const [detachingSessionId, setDetachingSessionId] = useState<string | null>(null);
  const [mainFindQuery, setMainFindQuery] = useState('');
  const sessionCanvas = React.useRef<HTMLDivElement | null>(null);
  const secondaryPanel = React.useRef<SideConversationPanelHandle | null>(null);
  const closingSessionIdsRef = React.useRef(new Set<string>());
  const saveMainConversationDraft = async (sessionId: string) => {
    const composer = composerHandleRef.current;
    const detail = activeDetailRef.current;
    if (activeSessionIdRef.current !== sessionId || detail?.session.id !== sessionId || !composer) return;
    const revision = getLiveSessionDraftRevision(sessionId);
    const attachmentRevision = composer.getDraftAttachmentsRevision?.() ?? 0;
    composer.prepareForDraftFlush?.();
    try {
      const bridge = getBridgeOrNull();
      if (!bridge?.saveDraft) throw new Error(t('workbench.sessionSaveBeforeCloseFailed'));
      // 先等附件异步写入排空，再做一次正文+附件的原子保存：
      // 否则旧详情里的附件会随正文一起落盘，或反过来被在途回执覆盖。
      if (await composer.flushDraftAttachments?.() === false) throw new Error(t('workbench.sessionSaveBeforeCloseFailed'));
      const text = composer.getDraftText?.()
        ?? sessionDraftsRef.current[sessionId]
        ?? getLiveSessionDraftSnapshot(sessionId)
        ?? detail.session.draftText
        ?? '';
      const attachments = composer.getDraftAttachments?.() ?? detail.draftAttachments;
      await drafts.sessionDraftCoordinatorRef.current.flushCurrentSession(
        sessionId,
        input => bridge.saveDraft!({ ...input, attachments }),
        text,
      );
      if (activeSessionIdRef.current !== sessionId
        || getLiveSessionDraftRevision(sessionId) !== revision
        || (composer.getDraftAttachmentsRevision?.() ?? 0) !== attachmentRevision) {
        throw new Error(t('workbench.sessionDraftChangedWhileSaving'));
      }
    } catch (error) {
      setHostError(error);
      throw error;
    }
  };
  // 最后一个工作台页签拆出后面板会卸载，主窗口仍需接收并确认附件。
  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') return;
    const channel = new BroadcastChannel('jsll:workbench-file');
    channel.onmessage = ({ data }) => {
      if (data?.type !== 'attach' || typeof data.id !== 'string' || typeof data.path !== 'string' ||
          typeof data.tabId !== 'string' || typeof data.sessionId !== 'string') return;
      const { id, tabId, sessionId } = data;
      const detached = currentWorkbenchLayout().detached.some(tab => tab.tabId === tabId && tab.sessionId === sessionId);
      const reply = (status: AttachmentDeliveryStatus) => channel.postMessage({ type: 'received', id, tabId, sessionId, status });
      if (!detached) return reply('unavailable');
      void deliverToConversation(sessionId, data.path).then(reply, () => reply('unavailable'));
    };
    return () => channel.close();
  }, []);
  const detachedConversations = layout?.conversationWindows;
  const bootHydrated = sessionController.bootHydrated;
  const detachedConcurrencyPeer = useSessionConcurrencyNotice(activeSession, layout, sessions);
  const previousDetachedConversations = React.useRef(detachedConversations);
  const activeDetachedWindow = activeSessionId ? detachedConversations?.[activeSessionId] : undefined;
  const activeMoving = !!activeSessionId && (detachingSessionId === activeSessionId || !!activeDetachedWindow);
  const secondarySession = secondaryPane && secondaryPane.id !== activeSessionId &&
      !detachedConversations?.[secondaryPane.id] && detachingSessionId !== secondaryPane.id
    ? sessions.find(session => session.id === secondaryPane.id)
    : undefined;
  const secondaryOnRight = Boolean(secondarySession && secondaryPane?.edge !== 'left');
  const reserveMainWindowControls = !workbenchVisible && !showSessionTabStrip && !secondaryOnRight;

  useEffect(() => {
    const previous = previousDetachedConversations.current;
    previousDetachedConversations.current = detachedConversations;
    if (!previous) return;
    for (const id of Object.keys(previous)) {
      if (detachedConversations?.[id]) continue;
      const cached = sessionDraftsRef.current[id];
      void getBridgeOrNull()?.getSession?.(id).then(detail => {
        if (!detail || previousDetachedConversations.current?.[id] || sessionDraftsRef.current[id] !== cached) return;
        const text = detail.session.draftText ?? '';
        sessionDraftsRef.current = { ...sessionDraftsRef.current, [id]: text };
        setLiveSessionDraftSnapshot(id, text);
        drafts.setSessionDrafts(current => ({ ...current, [id]: text }));
      }).catch(setHostError);
    }
  }, [detachedConversations, drafts.setSessionDrafts, sessionDraftsRef, setHostError]);

  useEffect(() => {
    // 宿主设置水合前不收敛页签，避免默认 'tabs' 逻辑污染持久工作区或造成首帧闪动。
    if (!settingsHydrated) return;
    // 关闭/拆窗事务进行中的会话不再补录：否则刚被关掉的页签会被活动身份立刻复活。
    if (sessionOpenMode === 'single') {
      const visible = [activeMoving ? null : activeSessionId, secondaryPane?.id].filter(
        (id, index, ids): id is string => !!id && ids.indexOf(id) === index &&
          !closingSessionIdsRef.current.has(id) && !detachedConversations?.[id] &&
          (!bootHydrated || sessions.some(session => session.id === id)),
      );
      setSessionTabs(previous => previous.length === visible.length && previous.every((id, i) => id === visible[i])
        ? previous : visible);
      return;
    }
    if (!activeSessionId || activeMoving || closingSessionIdsRef.current.has(activeSessionId) ||
      (bootHydrated && !sessions.some((session) => session.id === activeSessionId))) return;
    setSessionTabs(previous => previous.includes(activeSessionId) ? previous : [...previous, activeSessionId]);
  }, [activeSessionId, activeMoving, bootHydrated, sessions, sessionOpenMode, settingsHydrated, secondaryPane?.id, detachedConversations]);

  // 启动水合后对账持久化工作区（剔除已归档/已删/已拆窗会话），并在归档后同步裁剪标签与分栏。
  useEffect(() => {
    if (!bootHydrated || (layoutHost && !layout)) return;
    const validIds = new Set(sessions.map((session) => session.id));
    const detachedIds = new Set(Object.keys(detachedConversations ?? {}));
    const reconciled = reconcilePersistedSessionWorkspace(
      { sessionTabs, secondaryPane, splitRatio },
      validIds,
      activeSessionId,
      detachedIds,
    );
    if (sessionOpenMode !== 'single' && (
      reconciled.sessionTabs.length !== sessionTabs.length ||
      reconciled.sessionTabs.some((id, idx) => id !== sessionTabs[idx])
    )) {
      setSessionTabs(reconciled.sessionTabs);
    }
    if (
      reconciled.secondaryPane?.id !== secondaryPane?.id ||
      reconciled.secondaryPane?.edge !== secondaryPane?.edge
    ) {
      setSecondaryPane(reconciled.secondaryPane);
    }
  }, [bootHydrated, layoutHost, layout, sessions, activeSessionId, detachedConversations, sessionTabs, secondaryPane, splitRatio, sessionOpenMode]);

  useEffect(() => {
    if (!bootHydrated) return;
    persistSessionWorkspace({ sessionTabs, secondaryPane, splitRatio });
  }, [bootHydrated, sessionTabs, secondaryPane, splitRatio]);

  const autoResumeCheckedRef = React.useRef(false);
  useEffect(() => {
    if (!bootHydrated || (layoutHost && !layout) || autoResumeCheckedRef.current) return;
    autoResumeCheckedRef.current = true;
    const selected = activeSessionIdRef.current;
    if (selected && (!sessions.some((session) => session.id === selected) || detachedConversations?.[selected])) {
      handleNewSession();
    }
    if (activeSessionIdRef.current) return;
    const list = getBridgeOrNull()?.listTurnContinuations;
    if (!list) return;
    void list()
      .then((items) => {
        if (activeSessionIdRef.current) return;
        const candidate = items.find(
          (item) => item.interrupted && item.autoResume && item.reason === 'explicit_restart' &&
            !detachedConversations?.[item.sessionId] && sessions.some((s) => s.id === item.sessionId),
        );
        if (candidate) handleSelectSession(candidate.sessionId);
      })
      .catch(() => undefined);
  }, [bootHydrated, layoutHost, layout, sessions, detachedConversations, handleSelectSession, handleNewSession, activeSessionIdRef]);

  restartContinueRef.current = async () => {
    try {
      const bridge = getBridgeOrNull();
      if (!bridge?.relaunchApp) {
        toast?.show({ tone: 'info', message: t('errors.commandRestartContinueUnavailable') });
        return;
      }
      if (activeSessionId) await saveMainConversationDraft(activeSessionId);
      if (drafts.newSessionDraftPendingFlushRef.current && bridge.saveNewSessionDraft) {
        const text = drafts.newSessionDraftRef.current;
        const { saved } = await bridge.saveNewSessionDraft(text);
        if (!saved || drafts.newSessionDraftRef.current !== text) {
          throw new Error(t('workbench.sessionSaveBeforeCloseFailed'));
        }
      }
      if (secondaryPane && (await secondaryPanel.current?.flushDraft?.()) === false) return;
      persistSessionWorkspace({ sessionTabs, secondaryPane, splitRatio });
      const result = await bridge.relaunchApp({ continueActiveRuns: true });
      if (!result.relaunched) {
        toast?.show({
          tone: 'info',
          message: result.message || t('errors.commandRestartContinueUnavailable'),
        });
      }
    } catch (error) {
      setHostError(error);
    }
  };

  useEffect(() => {
    setMainFindQuery('');
    setFindTarget(null);
    setFindJumpId(null);
    setFindJumpSessionId(null);
  }, [activeSessionId, findOpen, setFindJumpId, setFindJumpSessionId]);

  useEffect(() => {
    const canvas = sessionCanvas.current;
    if (!canvas) return;
    const measure = () => setSplitWidth(canvas.getBoundingClientRect().width);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(canvas);
    return () => observer.disconnect();
  }, [workspaceStage, workbenchFullscreen]);

  const selectSessionTab = async (id: string) => {
    const detached = detachedConversations?.[id];
    if (detached) {
      await focusWindow(detached);
      return;
    }
    if (secondaryPane?.id === id) {
      if (await secondaryPanel.current?.flushDraft?.() === false) return;
      setSecondaryPane(null);
    }
    handleSelectSession(id);
  };

  const prepareSessionTabClose = async (ids: readonly string[], preferred?: string) => {
    const closing = new Set(ids);
    const secondaryId = secondaryPane?.id;
    if (activeSessionId && closing.has(activeSessionId)) await saveMainConversationDraft(activeSessionId);
    const isActive = activeSessionId !== null && closing.has(activeSessionId);
    const index = activeSessionId ? sessionTabs.indexOf(activeSessionId) : -1;
    const remaining = sessionTabs.filter(tab => !closing.has(tab) && !detachedConversations?.[tab]);
    const nextId = isActive
      ? (preferred && remaining.includes(preferred) ? preferred : remaining[Math.min(Math.max(0, index - 1), remaining.length - 1)])
      : undefined;
    const closeSplit = secondaryId && (closing.has(secondaryId) || secondaryId === nextId);
    if (closeSplit && await secondaryPanel.current?.flushDraft?.() === false) return;
    return () => {
      setSessionTabs(tabs => tabs.filter(tab => !closing.has(tab)));
      if (closeSplit) {
        setSecondaryPane(current => current?.id === secondaryId ? null : current);
        setSecondaryFocused(false);
      }
      if (!isActive || activeSessionIdRef.current !== activeSessionId) return;
      if (nextId) handleSelectSession(nextId);
      else handleNewSession(activeProjectId);
    };
  };
  const closeSessionTabs = async (ids: readonly string[], preferred?: string) => {
    const pending = closingSessionIdsRef.current;
    if (pending.size || !ids.length) return;
    ids.forEach(tabId => pending.add(tabId));
    try {
      const finishClose = await prepareSessionTabClose(ids, preferred);
      if (!finishClose) return;
      finishClose();
      window.requestAnimationFrame(() => {
        if (document.activeElement !== document.body) return;
        const tab = document.querySelector<HTMLElement>('[data-session-tabs] [role="tab"][aria-selected="true"]');
        if (tab) tab.focus({ preventScroll: true });
        else composerHandleRef.current?.focus();
      });
    } finally {
      ids.forEach(tabId => pending.delete(tabId));
    }
  };

  const openTimelinePreview = useCallback((preview: TimelinePreview, sessionId?: string) => {
    if (preview.staticHtml) {
      handleOpenWorkbenchFile(preview.target, 'primary', sessionId ?? activeSessionIdRef.current);
      return;
    }
    void handleOpenHtmlInBrowser(preview.target, 'primary', sessionId ?? null, preview.kind === 'web');
  }, [handleOpenHtmlInBrowser, handleOpenWorkbenchFile]);

  const copySessionTabId = async (id: string) => {
    try {
      if (!await copyTextToClipboard(id)) await navigator.clipboard.writeText(id);
      toast?.show({ tone: 'info', message: t('workbench.sessionTabIdCopied') });
    } catch {
      toast?.show({ tone: 'error', message: t('workbench.sessionTabIdCopyFailed') });
    }
  };

  const visibleSessionTabIds = sessionTabs.filter(id =>
    !detachedConversations?.[id] && sessions.some(session => session.id === id));

  const handleSessionCanvasDrop = async (id: string, drop: SessionCanvasDrop, point?: { x: number; y: number }) => {
    if (detachingSessionId || closingSessionIdsRef.current.size) return;
    const detached = detachedConversations?.[id];
    if (detached) {
      if (drop === 'window') { await focusWindow(detached); return; }
      await layoutReattach(detached);
      return;
    }
    if (drop === 'window') {
      const pending = closingSessionIdsRef.current;
      pending.add(id);
      try {
        const finishClose = await prepareSessionTabClose([id]);
        if (!finishClose) return;
        setDetachingSessionId(id);
        const bounds = point ? { x: Math.round(point.x - 100), y: Math.round(point.y - 25), width: 880, height: 660 } : undefined;
        const snapshot = await detachConversation(id, bounds);
        if (snapshot.conversationWindows?.[id]) finishClose();
      } finally {
        pending.delete(id);
        setDetachingSessionId(null);
      }
      return;
    }
    if (sessionOpenMode !== 'single') {
      setSessionTabs(previous => previous.includes(id) ? previous : [...previous, id]);
    }
    const width = sessionCanvas.current?.getBoundingClientRect().width ?? 0;
    if ((drop === 'left' || drop === 'right') && activeSessionId && activeSessionId !== id && width >= 726) {
      setSecondaryPane({ id, edge: drop });
      setSplitRatio(0.5);
    } else await selectSessionTab(id);
  };

  const openSessionTabInRightSplit = async (id: string) => {
    if (secondaryPane || detachingSessionId || closingSessionIdsRef.current.size || !activeSessionId ||
        (sessionCanvas.current?.getBoundingClientRect().width ?? 0) < 726) return;
    if (id !== activeSessionId) {
      await handleSessionCanvasDrop(id, 'right');
      return;
    }
    const next = visibleSessionTabIds.find(tabId => tabId !== id);
    if (!next) return;
    const pending = closingSessionIdsRef.current;
    pending.add(id);
    try {
      await saveMainConversationDraft(id);
      if (activeSessionIdRef.current !== id || (sessionCanvas.current?.getBoundingClientRect().width ?? 0) < 726) return;
      handleSelectSession(next);
      setSecondaryPane({ id, edge: 'right' });
      setSecondaryFocused(true);
      setSplitRatio(0.5);
    } finally {
      pending.delete(id);
    }
  };

  const startSessionSplitResize = (event: React.PointerEvent<HTMLDivElement>) => {
    const rect = sessionCanvas.current?.getBoundingClientRect();
    if (!rect || event.button !== 0 || !secondaryPane) return;
    const target = event.currentTarget;
    const minimum = 360 / (rect.width - 6);
    const secondaryLeft = secondaryPane.edge === 'left';
    target.setPointerCapture(event.pointerId);
    let frame: number | undefined;
    const resize = (pointer: PointerEvent) => {
      const left = (pointer.clientX - rect.left) / rect.width;
      const fraction = secondaryLeft ? left : 1 - left;
      if (frame !== undefined) window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(() => setSplitRatio(Math.max(minimum, Math.min(1 - minimum, fraction))));
    };
    const cleanup = () => {
      if (frame !== undefined) window.cancelAnimationFrame(frame);
      target.removeEventListener('pointermove', resize);
      target.removeEventListener('lostpointercapture', cleanup);
    };
    target.addEventListener('pointermove', resize);
    target.addEventListener('lostpointercapture', cleanup);
  };

  const renderLeftSidebar = (drawer: boolean) => (
    <LeftSidebar
      pendingCountBySession={pendingCountBySession}
      unreadSessionIds={unreadSessionIds}
      projects={projects}
      activeProjectId={activeProjectId}
      sessions={sessions}
      activeSessionId={activeSessionId}
      mainStage={mainStage}
      onSelectProject={(id) => void handleSelectProject(id)}
      onCreateProject={handleCreateProject}
      onSelectSession={(id) => {
        void selectSessionTab(id).catch(setHostError);
        if (drawer) setLeftOverlayOpen(false);
      }}
      onSessionCanvasDrop={(id, drop, point) => {
        if (drawer) setLeftOverlayOpen(false);
        void handleSessionCanvasDrop(id, drop, point).catch(setHostError);
      }}
      onNewSession={(projectId) => {
        handleNewSession(projectId);
        if (drawer) setLeftOverlayOpen(false);
      }}
      onCollapse={() => drawer ? setLeftOverlayOpen(false) : setLeftCollapsed(true)}
      onOpenSettings={() => {
        if (drawer) setLeftOverlayOpen(false);
        handleOpenSettings();
      }}
      onOpenSchedules={handleOpenSchedules}
      onOpenScratchpad={handleOpenScratchpad}
      onSearchMessages={handleSearchMessages}
      onJumpToSearchHit={handleJumpToSearchHit}
      commandPaletteKey={desktopCommands.shortcuts['app.commandPalette']}
      onOpenCommandPalette={desktopCommands.openPalette}
      onOpenPluginMarket={handleOpenPluginMarket}
      dataDirHint={appInfo?.dataDir}
      isTestMode={appInfo?.isTestMode}
      org={orgActions}
      gitProjectIds={worktree.gitProjectIds}
      onNewWorktreeSession={(project) => {
        // 先切到该项目的空白新建页，再弹分支名弹窗；副本仍等首条消息才建。
        handleNewSession(project.id);
        if (drawer) setLeftOverlayOpen(false);
        worktree.openDialog(project);
      }}
    />
  );

  return (
    <>
      <PrivacyMaskProvider enabled={settings.privacyMaskEnabled}>
      <PortalContainerContext.Provider value={workspaceElement ?? undefined}>
    <div
      ref={setWorkspaceElement}
      data-pack={wallpaperSettings.customTheme.enabled ? wallpaperSettings.customTheme.packId : 'neutral'}
      data-base-theme={wallpaperSettings.theme === 'system' ? (theme.systemPrefersDark ? 'dark' : 'light') : wallpaperSettings.theme}
      className="workspace-canvas app-canvas-layer relative flex min-h-0 flex-1 w-full p-0 gap-0 overflow-hidden"
    >
      <WallpaperLayer
        src={wallpaperActive ? wallpaperSettings.customTheme.backgroundImageUrl : null}
        videoToken={wallpaperActive ? wallpaperSettings.customTheme.backgroundVideoToken : null}
        reduceMotion={wallpaperSettings.reducedMotion}
      />
      {wallpaperActive ? (
        <div className="wallpaper-scrim" aria-hidden="true" />
      ) : null}
      {showInlineLeft ? (
        <>
          <div style={{ width: leftWidth }} className="h-full shrink-0 min-w-0">
            {renderLeftSidebar(false)}
          </div>
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label={t('workbench.shellResizeSidebar')}
            data-dragging={draggingHandle === 'left' ? 'true' : undefined}
            onMouseDown={() => setDraggingHandle('left')}
            className="shell-pane-splitter"
          />
        </>
      ) : null}

      {drawerPresent && narrowOverlayMode ? (
        <div inert={!leftOverlayOpen || undefined} className="fixed inset-x-0 bottom-0 top-[var(--topbar-h)] z-40 flex">
          <div
            className="absolute inset-0 bg-[var(--bg-scrim)]"
            onClick={() => setLeftOverlayOpen(false)}
            aria-hidden="true"
          />
          <div data-panel-closing={!leftOverlayOpen || undefined}
            className="drawer-enter relative z-10 w-[280px] max-w-[84vw] h-full p-0 shadow-[var(--shadow-popover)]">
            {renderLeftSidebar(true)}
          </div>
        </div>
      ) : null}

      {!(workbenchVisible && workbenchFullscreen) ? (
        <main
          ref={stageElementRef}
          tabIndex={workspaceStage ? undefined : -1}
          aria-label={STAGE_META[mainStage].label}
          data-main-stage={mainStage}
          className="shell-pane-main flex-1 min-w-0 h-full flex flex-col overflow-hidden"
        >
          {!workspaceStage ? (
            <WindowFrame reserveControls className="gap-2">
              {!showInlineLeft ? (
                <IconButton data-sidebar-expand-trigger label={t('workbench.shellExpandSidebar')} size="sm" onClick={handleExpandLeft}>
                  <PanelLeftOpen className="icon-18" aria-hidden="true" />
                </IconButton>
              ) : null}
              <h1 className="m-0 truncate text-[length:var(--fs-sm)] font-medium">
                {STAGE_META[mainStage].label}
              </h1>
            </WindowFrame>
          ) : null}
          <DesktopAutomationBanner
            state={desktopAutomationState}
            onTakeover={handleDesktopTakeover}
            onHandback={handleDesktopHandback}
            onEmergencyStop={handleDesktopEmergencyStop}
          />
          {!workspaceStage ? (
            <div key={mainStage} className="stage-enter flex flex-1 min-w-0 min-h-0 flex-col overflow-hidden">
              <ErrorBoundary region={STAGE_META[mainStage].region} onAskAi={handleOpenDiagnosticsPreview}>
                <React.Suspense fallback={<PaneLoading />}>
                {mainStage === 'scratchpad' ? (
                  <ScratchpadWall
                    scratchpad={scratchpad}
                    onAttachNote={activeSession ? handleAttachNote : undefined}
                  />
                ) : mainStage === 'schedules' ? (
                  <ScheduledTasksPane
                    hideTitle
                    projects={projects}
                    providers={providers}
                    defaultWorkspaceRoot={activeWorkspaceRoot}
                    defaultPermissionMode={activeSession?.permissionMode ?? newSessionPermission}
                    keepAwake={settings.scheduleKeepAwake}
                    onKeepAwakeChange={(scheduleKeepAwake) => handleUpdateSettings({ ...settings, scheduleKeepAwake })}
                    onOpenSession={(id) => {
                      handleSelectSession(id);
                      void refreshSessionList();
                    }}
                  />
                ) : (
                  <PluginsPane
                    key={pluginMarketIntent?.revision}
                    surface="stage"
                    hideTitle
                    initialTab="market"
                    initialFocusSection={pluginMarketIntent?.focusSection ?? null}
                    workspaceRoot={activeWorkspaceRoot}
                    onOpenPluginSettings={() => handleOpenSettings('agents-plugins')}
                    onAskAi={handleOpenDiagnosticsPreview}
                  />
                )}
                </React.Suspense>
              </ErrorBoundary>
            </div>
          ) : null}
          <div
            data-workspace-content=""
            data-primary-reserve={reserveMainWindowControls ? 'true' : 'false'}
            data-tab-strip={showSessionTabStrip ? 'true' : 'false'}
            data-first-send-motion={(initialSendMotion.revealFirstMessage && settings.outputMotion?.bubbleEnter !== 'none') || undefined}
            hidden={!workspaceStage}
            className={workspaceStage ? 'flex min-h-0 flex-1 flex-col overflow-hidden' : 'hidden'}
          >
          {showSessionTabStrip ? (
            <div
              className={['session-tabstrip flex shrink-0 items-center border-b border-[var(--border-hairline)]', !workbenchVisible ? 'window-topbar' : ''].join(' ')}
              data-window-controls={!workbenchVisible ? '' : undefined}
            >
              <div
                role="tablist"
                aria-label={t('workbench.sessionTabs')}
                data-session-tabs=""
                onWheel={handleHorizontalWheel}
                className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto px-2 no-scrollbar-x"
              >
              {sessionTabs.flatMap((id) => {
                const tab = sessions.find(session => session.id === id);
                if (!tab || detachedConversations?.[id]) return [];
                const primary = activeSessionId === id;
                const secondary = secondarySession?.id === id;
                const focusedPane = secondarySession && secondaryFocused ? secondary : primary;
                const onScreen = primary || secondary;
                const tabTitle = settings.privacyMaskEnabled ? t('workbench.usageV2MaskedTitle') : tab.title || t('workbench.sessionUntitled');
                // 每个会话稳定映射一枚花信矿物色标：同一条会话在任何窗口、任何会话序里都是同一个颜色。
                const tone = `var(--tab-tone-${sessionTabTone(id)})`;
                const otherTabs = visibleSessionTabIds.filter(tabId => tabId !== id);
                const rightTabs = visibleSessionTabIds.slice(visibleSessionTabIds.indexOf(id) + 1);
                return [(
                  <ContextMenuRoot key={id}>
                    <ContextMenuTrigger>
                      <div
                        data-session-tab={id}
                        data-session-tab-tone={sessionTabTone(id)}
                        data-session-tab-state={focusedPane ? 'focused' : onScreen ? 'on-screen' : 'idle'}
                        style={{ ['--tab-tone' as string]: tone }}
                        className={[
                          'session-tab group relative flex max-w-56 shrink-0 items-center rounded-[var(--radius-control)]',
                          focusedPane ? 'is-focused' : onScreen ? 'is-on-screen' : '',
                        ].join(' ')}
                      >
                        <span className="session-tab-accent" aria-hidden="true" />
                        <button type="button" role="tab" aria-selected={focusedPane} aria-controls={secondary ? 'session-pane-secondary' : 'session-pane-primary'}
                          onClick={() => void selectSessionTab(id).catch(setHostError)}
                          className="flex min-w-0 items-center gap-1.5 px-2 py-1 text-[length:var(--fs-xs)]">
                          <span className="session-tab-tone h-[5px] w-[5px] shrink-0 rounded-[1px]" aria-hidden="true" />
                          {tab.status === 'running' || tab.status === 'waitingApproval' ? (
                            <span aria-label={t(tab.status === 'waitingApproval' ? 'workbench.sessionTabApproval' : 'chat.sideBranchRunning')}
                              role="img" className={`h-1.5 w-1.5 shrink-0 rounded-full ${tab.status === 'waitingApproval' ? 'bg-[var(--ink-amber)]' : 'bg-[var(--ink-pine)]'}`} />
                          ) : null}
                          <span className="truncate">{tabTitle}</span>
                          {/* 分屏双在屏时才挂「主 / 分」轻角标：只有一栏在屏时写它就是噪音。 */}
                          {secondarySession && onScreen ? (
                            <span className="session-tab-pane shrink-0 rounded-[var(--radius-badge)] px-1 text-[length:var(--fs-count)]" aria-hidden="true">
                              {t(secondary ? 'workbench.sessionTabPaneSecondary' : 'workbench.sessionTabPanePrimary')}
                            </span>
                          ) : null}
                        </button>
                        <IconButton size="sm" className="h-6 w-6" label={t('workbench.sessionCloseTab', { title: tabTitle })}
                          onClick={() => void closeSessionTabs([id]).catch(setHostError)}><X className="icon-12" aria-hidden="true" /></IconButton>
                      </div>
                    </ContextMenuTrigger>
                    <ContextMenuContent>
                      <ContextMenuItem title={t('workbench.sessionTabCloseOthers')} disabled={otherTabs.length === 0}
                        onSelect={() => void closeSessionTabs(otherTabs, id).catch(setHostError)} />
                      <ContextMenuItem title={t('workbench.sessionTabCloseRight')} disabled={rightTabs.length === 0}
                        onSelect={() => void closeSessionTabs(rightTabs, id).catch(setHostError)} />
                      <ContextMenuItem title={t('workbench.sessionTabOpenRightSplit')}
                        disabled={visibleSessionTabIds.length < 2 || Boolean(secondaryPane) || !activeSessionId || splitWidth < 726}
                        onSelect={() => void openSessionTabInRightSplit(id).catch(setHostError)} />
                      <ContextMenuItem title={t('workbench.sessionTabCopyId')} onSelect={() => void copySessionTabId(id)} />
                    </ContextMenuContent>
                  </ContextMenuRoot>
                )];
              })}
              </div>
            </div>
          ) : null}
          {(detachedConcurrencyPeer || (secondarySession && activeSession && sessionWorkspaceKey(secondarySession.workspaceRoot) === sessionWorkspaceKey(activeSession.workspaceRoot))) ? (
            <div role="status" data-session-concurrency={detachedConcurrencyPeer?.id ?? secondarySession?.id} className="shrink-0 border-b border-[var(--border-hairline)] px-3 py-1 text-[length:var(--fs-xs)] text-[var(--ink-amber)]">{t('workbench.sessionConcurrentDirectory')}</div>
          ) : null}
          <div ref={sessionCanvas} data-session-drop-canvas="" className={`flex min-h-0 min-w-0 flex-1 ${secondaryPane?.edge === 'left' ? 'flex-row-reverse' : ''}`}>
          <div id="session-pane-primary" role={showSessionTabStrip ? 'tabpanel' : undefined}
            onFocusCapture={() => setSecondaryFocused(false)}
            className={`flex min-h-0 flex-1 flex-col overflow-hidden ${secondarySession ? 'min-w-[360px]' : 'min-w-0'}`}>
          {/* 暂时切换舞台时保留输入台附件、草稿与阅读位置。 */}
          <ErrorBoundary
            key={mainBoundaryKey}
            region="主会话"
            regionLabel={t('workbench.shellMainConversation')}
            fallbackHeader={<WindowFrame reserveControls={reserveMainWindowControls} label={t('workbench.shellTitleBar')} />}
            getPendingDraft={() =>
              activeSessionIdRef.current
                ? (sessionDraftsRef.current[activeSessionIdRef.current] ??
                    activeDetailRef.current?.session.draftText ??
                    '')
                : newSessionDraftRef.current
            }
            onAskAi={handleOpenMainCrashPreview}
            onError={(error) => {
              toast?.show({ tone: 'error', message: t('workbench.shellMainRenderFailed', { error: redactDiagnosticText(error.message) }) });
            }}
          >
          {activeMoving ? (
            <>
              <WindowFrame reserveControls={reserveMainWindowControls} label={t('workbench.shellTitleBar')} />
              <div className="grid min-h-0 flex-1 place-items-center">
                {activeDetachedWindow ? (
                  <Button variant="secondary" onClick={() => void focusWindow(activeDetachedWindow).catch(setHostError)}>{t('workbench.sessionFocusWindow')}</Button>
                ) : <PaneLoading />}
              </div>
            </>
          ) : activeSession && activeDetail ? (
            <>
              <ChatHeader
                session={activeSession}
                pathGrants={pathGrants}
                project={activeProject}
                leftCollapsed={leftCollapsed || !showInlineLeft}
                workbenchOpen={workbenchVisible}
                reserveWindowControls={reserveMainWindowControls}
                hasTabStrip={showSessionTabStrip}
                onExpandLeft={handleExpandLeft}
                onOpenWorkbench={handleOpenWorkbenchGated}
                worktree={worktree.activeWorktree}
                onCleanupWorktree={worktree.cleanupWorktree}
                onWorktreeCleaned={() => {
                  toast?.show({ tone: 'success', message: t('workbench.shellWorktreeCleanedToast') });
                  void worktree.refreshActiveWorktree(activeSessionIdRef.current);
                }}
                workbenchDisabledReason={worktreeCleaned ? worktreeCleanedMessage : null}
                scratchpad={scratchpad}
                onFillDraftFromNote={handleFillDraftFromNote}
                onAttachNote={handleAttachNote}
                canFillDraftFromNote={Boolean(activeSessionIdRef.current)}
                quickNoteOpen={quickNoteOpen}
                onQuickNoteOpenChange={setQuickNoteOpen}
                onSetGoalFromNote={async objective => {
                  try {
                    const goal = await getBridgeOrNull()?.setSessionGoal?.({ sessionId: activeSession.id, objective });
                    if (goal !== undefined) {
                      applyDetailFor(activeSession.id, (detail) => ({ ...detail, goal }));
                    }
                  } catch (error) { setHostError(error); throw error; }
                }}
                derivedFrom={derivedFromParent ? { title: derivedFromParent.title } : null}
                onOpenDerivedFrom={
                  derivedFromParent ? () => void handleSelectSession(derivedFromParent.id) : undefined
                }
                plugins={plugins}
                onAskAi={handleOpenDiagnosticsPreview}
              />

              {activeSession.id === activeSessionId ? configRecoveryBar : null}
              {activeSession.id === activeSessionId ? <TurnRecoveryBar {...turnContinuation} /> : null}
              {activeSession.id === activeSessionId && !turnContinuation.suppressLegacyGoalRecovery && !resumeStoppedTurn ? (
                <GoalRecoveryBar {...goalRecovery} />
              ) : null}
              {activeSession.id === activeSessionId ? <SessionTimerBar timers={sessionTimers} /> : null}

              {timeTravel.view ? (
                <React.Suspense fallback={null}>
                  <TimeTravelDrawer travel={timeTravel} />
                </React.Suspense>
              ) : null}

              {hostError ? (
                <div className="px-4 pt-2.5">
                  <ErrorBanner
                    error={hostError}
                    onDismiss={handleDismissHostError}
                    actionLabel={
                      (isProviderConfigError(hostError) || hostErrorConfigBlocked) ? t('workbench.shellConfigureModel') : undefined
                    }
                    onAction={
                      (isProviderConfigError(hostError) || hostErrorConfigBlocked)
                        ? () => handleOpenSettings('models')
                        : undefined
                    }
                    onSwitchModel={isRateLimitError(hostError)
                      ? () => { void executeSlashAction('open_model_picker', '', activeSessionId ? 'active' : 'new'); }
                      : undefined}
                  />
                </div>
              ) : null}

              {findOpen ? (
                <FindBar
                  key={activeSessionId}
                  messages={activeDetail.messages}
                  fileChanges={activeDetail.fileChanges}
                  onJumpToMessage={() => undefined}
                  onJumpToMatch={(target) => {
                    setFindTarget(target);
                    setFindJumpId(null);
                    setFindJumpSessionId(null);
                  }}
                  onQueryChange={query => {
                    setMainFindQuery(query);
                    setFindJumpId(null);
                    setFindTarget(null);
                  }}
                  onOpenFileDiff={handleOpenFileDiff}
                  onClose={() => {
                    setFindOpen(false);
                    setFindTarget(null);
                    setFindJumpId(null);
                    setFindJumpSessionId(null);
                    composerHandleRef.current?.focus();
                    restoreFocusSafely(document.activeElement as HTMLElement, undefined, document.querySelector('[data-find-bar]'));
                  }}
                />
              ) : null}

              <TimelineList
                compaction={activeDetail.compaction}
                {...governance}
                turnMemoryActivity={turnMemory.activity}
                onMarkTurnMemoryRead={turnMemory.markRead}
                onRefreshTurnMemory={turnMemory.refresh}
                onOpenMemorySettings={openMemorySettings}
                onOpenWorkbenchPreview={openTimelinePreview}
                continueInterrupted={resumeStoppedTurn ? {
                  turnId: resumeStoppedTurn,
                  run: () => {
                    const current = activeDetailRef.current;
                    if (activeSessionIdRef.current !== activeSession.id || current?.session.id !== activeSession.id ||
                        current.queuePaused || current.session.status !== 'idle') return;
                    return sendInActiveSessionGated(
                      t('chat.continueInterruptedPrompt'), undefined, undefined, true, { preserveDraft: true },
                    ).catch(setHostError);
                  },
                } : undefined}
                recoverableTurnId={turnContinuation.state?.kind === 'ready' ? turnContinuation.state.checkpoint.turnId : undefined}
                sessionId={activeSession.id}
                slashCommandTones={slashCommandTones}
                liveVaultRequestIds={activeVaultRequests.map(r => r.id)}
                events={activeDetail.events}
                turns={activeDetail.turns}
                messages={activeDetail.messages}
                fileChanges={activeDetail.fileChanges}
                approvalAudits={activeDetail.approvalAudits}
                onOpenFileDiff={handleOpenFileDiff}
                onRetryCommandDirect={activeSession.permissionMode === 'readOnly' ? undefined : retryCommandDirect}
                onGenuiAction={handleGenuiAction}
                genuiPanels={activeDetail.genuiPanels}
                messageFeedback={activeDetail.messageFeedback}
                onMessageFeedback={timelineActions.feedback}
                onForkFromMessage={timelineActions.fork}
                onTimeTravelFromMessage={timeTravel.available ? timelineActions.timeTravel : undefined}
                timeTravelDisabled={!timeTravel.available || timeTravelRunning}
                timeTravelDisabledReason={timeTravel.available ? t('workbench.shellSessionRunning') : t('workbench.shellFileTimeTravelUnavailable')}
                forkingMessageId={forkingMessageId}
                reducedMotion={settings.reducedMotion}
                revealFirstMessage={initialSendMotion.revealFirstMessage}
                outputMotion={settings.outputMotion}
                stepDisplayLevel={settings.stepDisplayLevel}
                stepAutoCollapse={settings.stepAutoCollapse}
                collapsedReplyRetention={settings.collapsedReplyRetention}
                workingStatusStyle={settings.workingStatusStyle}
                showTodoCardInTimeline={settings.showTodoCardInTimeline}
                findTarget={findTarget}
                findActive={findOpen}
                jumpToMessageId={findJumpId}
                jumpToSessionId={findJumpSessionId}
                findQuery={findOpen ? mainFindQuery : ''}
                sessionLoading={sessionLoading}
                onJumpedToMessage={() => {
                  setFindJumpId(null);
                  setFindJumpSessionId(null);
                }}
                onEditUserMessage={timelineActions.edit}
                editUserMessageBlockedReason={sessionRunning ? t('workbench.shellEditMessageWhileRunning') : null}
                onQuoteSelection={(text) => handleQuoteOrAnnotateSelection('quote', text)}
                onAnnotateSelection={(text) => handleQuoteOrAnnotateSelection('annotate', text)}
                annotations={activeSessionAnnotations}
                onCreateAnnotation={handleCreateActiveAnnotation}
                onUpdateAnnotation={handleUpdateActiveAnnotation}
                onDeleteAnnotation={handleDeleteActiveAnnotation}
                onOpenWorkspaceFile={openMainFile}
                onFileRefError={setHostError}
                subagentRuns={subagentSnapshot.runs}
                onOpenSubagentSession={handleOpenSubagentSession}
                onStopSubagentRun={handleStopSubagentRun}
                onSubagentPromoted={handleSubagentPromoted}
                onSwitchModel={timelineActions.switchModel}
                onRetryFailedTurn={timelineActions.retry}
                renderJumpButton={(visible, onJump, meta) => (
                  <div className="px-4 pb-3 pt-1 shrink-0">
                    <div className="mx-auto w-full max-w-[680px] space-y-2">
                      {visible ? (
                        <div className="flex justify-center">
                          <TimelineJumpButton onJump={onJump} direction={meta?.direction ?? 'down'} label={meta?.label ?? t('workbench.shellJumpToBottom')} />
                        </div>
                      ) : null}

                      {liveExternalCliTasks.length > 0 ? (
                        <div className="space-y-2">
                          {liveExternalCliTasks.map((task) => (
                            <ExternalCliProgressCard
                              key={task.taskId}
                              task={task}
                              stopping={stoppingExternalCliId === task.taskId}
                              onOpenLive={(taskId) => workbench.handleOpenExternalCli(taskId)}
                              onStop={handleStopExternalCliTask}
                              onDismiss={(taskId) => {
                                setDismissedExternalCliIds((prev) => (prev.includes(taskId) ? prev : [...prev, taskId]));
                              }}
                            />
                          ))}
                        </div>
                      ) : null}

                      <div
                        ref={approvalAnchorRef}
                        data-notification-action-anchor="true"
                        className="space-y-3"
                      >
                        {!(workbenchOpen && workbenchFullscreen) && activeVaultRequests.map(request => (
                          <VaultRequestCard key={request.id} request={request} onRespond={handleRespondVaultRequest} />
                        ))}
                        {activeQuestions.map((req) => (
                          <QuestionCard
                            voiceEnabled={!(workbenchOpen && workbenchFullscreen) && questionVoiceEnabled(plugins)}
                            key={req.id}
                            request={req}
                            onRespond={handleRespondQuestion}
                          />
                        ))}

                        {!workbenchFullscreen ? (
                          <ApprovalPager requests={activeApprovals} onRespond={handleRespondApproval} keyboard={workspaceStage && !settingsOpen && !findOpen && !windowState.commandSurface && (!secondarySession || !secondaryFocused)} />
                        ) : null}
                      </div>

                      {approvalNotices.map((notice) => (
                        <div
                          key={notice.key}
                          role="status"
                          className="flex items-start gap-2.5 px-3.5 py-2.5 rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[length:var(--fs-xs)] text-[var(--text-secondary)]"
                        >
                          <ShieldAlert
                            className="icon-16 text-[var(--text-muted)] mt-0.5 shrink-0"
                            aria-hidden="true"
                          />
                          <div className="min-w-0">
                            <div className="font-medium text-[var(--text-primary)]">
                              {notice.reason === 'expired'
                                ? t('workbench.shellApprovalTimedOut')
                                : t('workbench.shellApprovalInvalid')}
                            </div>
                            <div className="max-h-[12dvh] overflow-y-auto thin-scrollbar [overflow-wrap:anywhere]">
                              {t('workbench.shellApprovalExpiredDetail', { tool: toolDisplayName(notice.toolName), summary: notice.summary })}
                            </div>
                          </div>
                        </div>
                      ))}


                      <Composer
                        key={activeSession.id}
                        ref={composerHandleRef}
                        textareaRef={composerTextareaRef}
                        onAttachmentsCountChange={setActiveSessionAttachmentCount}
                        onAttachmentPathsChange={handleActiveSessionAttachmentPathsChange}
                        sessionId={activeSession.id}
                        pathGrants={pathGrants}
                        vaultRequest={activeVaultRequests.length > 0}
                        hasExplicitActionBar={Boolean(
                          activeApprovals.length || activeQuestions.length || activeVaultRequests.length ||
                          configRecovery.visible || resumeStoppedTurn || desktopAutomationState?.paused ||
                          desktopAutomationState?.nonUiaNeedTakeover ||
                          (turnContinuation.state && turnContinuation.state.kind !== 'empty') ||
                          (goalRecovery.state && goalRecovery.state.kind !== 'empty')
                        )}
                        collaboration={activeSession.kind !== 'main' ? undefined : {
                          projectId: activeSession.projectId,
                          selection: collaborationDrafts[activeSession.id]?.selection ??
                            (activeSession.workMode === 'plan' ? activeDetail.pendingPlanTeam?.selection : null) ?? null,
                          onSelect: (selection) => void selectSessionCollaboration(selection, activeSession.id),
                        }}
                        workspaceRoot={activeSession.workspaceRoot}
                        draft={sessionDrafts[activeSession.id] ?? activeSession.draftText ?? ''}
                        onDraftChange={(text) => {
                          if (activeSessionIdRef.current === activeSession.id) {
                            turnContinuation.pauseForTyping();
                            handleActiveDraftChange(text);
                          }
                        }}
                        draftAttachments={activeDetail.draftAttachments}
                        onDraftAttachmentsChange={(attachments) => {
                          // 固定写回发起输入的会话：即使主栏已切走，也不得把附件写到别的会话。
                          const sessionId = activeSession.id;
                          applyDetailFor(sessionId, (detail) => ({ ...detail, draftAttachments: attachments }));
                          const save = getBridgeOrNull()?.saveDraft;
                          if (!save) return Promise.resolve(false);
                          return save({ sessionId, attachments }).then(() => true, (err) => {
                            if (activeSessionIdRef.current === sessionId) setHostError(err);
                            return false;
                          });
                        }}
                        onSend={sendInActiveSessionGated}
                        onSendAttachments={sendInActiveSessionGated}
                        sendDisabled={isActiveInitialSendPendingSameDraft || savingModelChoice || worktreeCleaned}
                        shouldBlockSend={(candidateText, hasAtts) =>
                          !hasAtts &&
                          isLivePendingInitialDraftSeedOwned(
                            activeSession.id,
                            null,
                            candidateText,
                            getLiveSessionDraftRevision(activeSession.id),
                          )
                        }
                        onStop={() => void handleStopSession()}
                        isRunning={sessionRunning}
                        permissionMode={activeSession.permissionMode}
                        onPermissionModeChange={(m) => void handlePermissionModeChange(m)}
                        workMode={activeSession.workMode}
                        onWorkModeChange={(mode) => void handleTogglePlanMode(mode)}
                        goalContinuationEnabled={
                          (activeSession.workMode === 'goal' && activeDetail.goal?.status !== 'done') ||
                          (activeDetail.goal?.status === 'active' &&
                            activeDetail.goal?.continuation === true)
                        }
                        onGoalContinuationEnabledChange={(next) =>
                          void handleToggleComposerGoal(next)
                        }
                        goal={activeDetail.goal}
                        todos={activeDetail.todos}
                        todoScratchpad={scratchpad.available ? { source: activeSession, create: scratchpad.create, open: handleOpenScratchpad } : undefined}
                        hasPendingPlanApproval={activeApprovals.some((req) => req.action.toolName === 'exit_plan_mode')}
                        planExitDisabled={Boolean(orchestratorPicker?.active)}
                        onClearGoal={() => void handleClearGoal()}
                        onToggleGoalContinuation={(next) => void handleToggleGoalContinuation(next)}
                        queuedMessages={activeDetail.queuedMessages}
                        onSendQueuedNow={!worktreeCleaned && getBridgeOrNull()?.sendQueuedMessageNow ? (messageId) => handleSendQueuedNow(activeSession.id, messageId) : undefined}
                        sessionStatus={activeDetail.session.status}
                        turnCount={activeDetail.turns.length}
                        latestTurn={activeDetail.turns.at(-1)}
                        railSubagentRuns={subagentSnapshot.runs}
                        railController={railController}
                        fileChanges={activeDetail.fileChanges}
                        messages={activeDetail.messages}
                        usedSkills={activeUsedSkills}
                        approvalAudits={activeDetail.approvalAudits}
                        teamMembers={teamMemberCount}
                        subagentRuns={subagentSnapshot.runs.length}
                        pendingApprovals={pendingReviewCount}
                        backgroundTasks={backgroundTasks}
                        onLoadBackgroundTaskTail={loadTail}
                        teamPanel={
                          <ComposerTwinRailTeam
                            team={teamHostAvailable ? teamSnapshot : null}
                            permissionMode={activeSession.permissionMode}
                            onOpenTeamBoard={handleOpenTeamBoard}
                            onCreateTeam={teamHostAvailable ? handleCreateTeam : undefined}
                            onStopAllTeam={handleStopAllTeam}
                            onResumeAllTeam={handleResumeAllTeam}
                            onSetTeamReadonly={handleSetTeamReadonly}
                            onDisbandTeam={handleDisbandTeam}
                            subagentRuns={subagentSnapshot.runs}
                            subagentApprovals={subagentSnapshot.approvals}
                            onOpenSubagentSession={handleOpenSubagentSession}
                            onStopSubagentRun={handleStopSubagentRun}
                            onMergeSubagentsToTeam={handleMergeSubagentsToTeam}
                            onRespondSubagentApproval={handleRespondSubagentApproval}
                            onSubagentPromoted={handleSubagentPromoted}
                          />
                        }
                        onOpenFileDiff={handleOpenFileDiff}
                        onOpenAttachment={handleOpenAttachmentPath}
                        onRemoveQueuedMessage={(messageId) => void handleRemoveQueuedMessage(messageId)}
                        onReclaimQueuedMessage={(messageId) => void handleReclaimQueuedMessage(messageId)}
                        queuePaused={activeDetail.queuePaused}
                        onResumeQueue={() => void handleResumeQueue()}
                        onOpenSkills={() => handleOpenSettings('agents-skills')}
                        onOpenMcp={() => handleOpenSettings('agents-mcp')}
                        subagentProfiles={subagentProfiles}
                        onOpenSubagentsSettings={() => handleOpenSettings('agents-subagents')}
                        slashCommands={slashCommands}
                        onExecuteSlashAction={(actionId, args) =>
                          executeSlashAction(actionId, args, 'active')
                        }
                        onOpenCommandsSettings={() => handleOpenSettings('agents-commands')}
                        providers={providers}
                        modelMetadata={modelMetadata}
                        selectedProviderId={selectedProviderId}
                        selectedModelId={selectedModelId}
                        onSelectModel={handleSelectModel}
                        orchestratorPicker={orchestratorPicker}
                        routePicker={{ groups: settings.modelRouteGroups, selectedId: selectedRouteGroup?.id ?? null, onSelect: handleSelectRouteGroup }}
                        reasoningEffort={reasoningEffort}
                        onReasoningEffortChange={setReasoningEffort}
                        reasoningSliderEffect={settings.reasoningSliderEffect}
                        reducedMotion={settings.reducedMotion}
                        onOpenProviderSettings={() => handleOpenSettings('models')}
                        onOpenUsage={() => handleOpenSettings('data-stats')}
                        plugins={plugins}
                        onAskAi={handleOpenDiagnosticsPreview}
                        onOpenWorkspaceFile={handleOpenWorkspaceFileFromChat}
                        annotations={activeSessionAnnotations}
                        onUpdateAnnotation={handleUpdateActiveAnnotation}
                        onDeleteAnnotation={handleDeleteActiveAnnotation}
                        onClearAnnotations={handleClearActiveAnnotations}
                      />

                      <div className="@container/bottom-metrics w-full">
                        <UsageBar
                          usage={activeDetail.usage}
                          subagents={subagentSnapshot.usage}
                          team={teamUsageForBar}
                          sessionId={activeDetail.session.id}
                          compaction={activeDetail.compaction ?? null}
                          onOpenSettings={handleOpenSettings}
                          withTopPadding={false}
                          railController={railController}
                          streaming={activeDetail.session.status === 'running'}
                          hardwareSlot={
                            workspaceStage && settings.showHardwareStatusBar && activeSession.id === activeSessionId ? (
                              <HardwareStatusChip
                                key={activeSession.id}
                                plugins={plugins}
                                pluginsReady={extensions.pluginsReady}
                                refreshPlugins={extensions.refreshPlugins}
                                actionInFlight={hardwareActionInFlight}
                                onOpenDiagnostics={(title) => {
                                  if (activeSessionIdRef.current !== activeSession.id) return;
                                  handleAddPluginWorkbenchTab(HARDWARE_DIAGNOSTICS_PLUGIN_ID, HARDWARE_DIAGNOSTICS_SLOT_ID, title);
                                }}
                                onManagePlugins={() => handleOpenSettings('agents-plugins')}
                              />
                            ) : null
                          }
                        />
                      </div>
                    </div>
                  </div>
                )}
              />
            </>
          ) : sessionLoading ? (
            <>
              <WindowFrame reserveControls={reserveMainWindowControls}>
                {!showInlineLeft ? (
                  <IconButton data-sidebar-expand-trigger label={t('workbench.shellExpandSidebar')} size="sm" onClick={handleExpandLeft}>
                    <PanelLeftOpen className="icon-18" aria-hidden="true" />
                  </IconButton>
                ) : null}
              </WindowFrame>
              <div role="status" className="flex-1 flex items-center justify-center text-[length:var(--fs-sm)] text-[var(--text-muted)]">
                {t('workbench.shellReadSession')}
              </div>
            </>
          ) : (
            <div className="flex min-h-0 flex-1 flex-col">
              {configRecoveryBar}
              <div className="flex min-h-0 flex-1 flex-col">
            <NewSessionView
              quickNote={<QuickNotePopover scratchpad={scratchpad} controlledOpen={quickNoteOpen}
                onOpenChange={setQuickNoteOpen} canFillDraft onFillDraft={content => {
                  const current = decodeComposerDraft(newSessionDraftRef.current);
                  const text = current.text ? [current.text, content].join(String.fromCharCode(10)) : content;
                  handleNewSessionDraftChange(encodeComposerDraft({ ...current, text }));
                }} />}
              composerRef={newSessionComposerHandleRef}
              onAttachmentsCountChange={setNewSessionAttachmentCount}
              onAttachmentPathsChange={handleNewSessionAttachmentPathsChange}
              collaboration={{
                projectId: activeProjectId,
                selection: collaborationDrafts[activeCollaborationKey]?.selection ?? null,
                onSelect: setCollaborationDraft,
              }}
              leftCollapsed={leftCollapsed || !showInlineLeft}
              onExpandLeft={handleExpandLeft}
              projects={projects}
              selectedProjectId={activeProjectId}
              onSelectProject={(id) => void handleSelectProject(id)}
              defaultWorkspaceDir={appInfo?.defaultWorkspaceDir ?? appInfo?.defaultWorkspace}
              draft={newSessionDraft}
              onDraftChange={handleNewSessionDraftChange}
              onCreateAndSend={handleCreateAndSendGated}
              worktreeEntryAvailable={
                worktree.bridgeSupported && worktree.isGitProject(activeProjectId) === true
              }
              worktreePendingBranch={worktree.pending?.branch ?? null}
              onOpenWorktreeDialog={() => {
                const project = projects.find((item) => item.id === activeProjectId);
                if (project) worktree.openDialog(project);
              }}
              onCancelWorktreePending={worktree.cancelPending}
              permissionMode={newSessionPermission}
              onPermissionModeChange={handleNewSessionPermissionChange}
              workMode={newSessionWorkMode}
              onWorkModeChange={setNewSessionWorkMode}
              goalContinuationEnabled={newSessionGoalEnabled}
              onGoalContinuationEnabledChange={handleNewSessionGoalEnabledChange}
              providers={providers}
              modelMetadata={modelMetadata}
              selectedProviderId={selectedProviderId}
              selectedModelId={selectedModelId}
              onSelectModel={handleSelectModel}
              orchestratorPicker={orchestratorPicker}
              routePicker={{ groups: settings.modelRouteGroups, selectedId: selectedRouteGroup?.id ?? null, onSelect: handleSelectRouteGroup }}
              reasoningEffort={reasoningEffort}
              onReasoningEffortChange={setReasoningEffort}
              reasoningSliderEffect={settings.reasoningSliderEffect}
              reducedMotion={settings.reducedMotion}
              onOpenProviderSettings={() => handleOpenSettings('models')}
              onOpenUsage={() => handleOpenSettings('data-stats')}
              subagentProfiles={subagentProfiles}
              onOpenSubagentsSettings={() => handleOpenSettings('agents-subagents')}
              slashCommands={slashCommands}
              onExecuteSlashAction={(actionId, args) =>
                executeSlashAction(actionId, args, 'new')
              }
              onOpenCommandsSettings={() => handleOpenSettings('agents-commands')}
              plugins={plugins}
              onAskAi={handleOpenDiagnosticsPreview}
              openHandoffs={openHandoffs}
              skippedHandoffIds={skippedHandoffIds}
              claimingHandoffId={claimingHandoffId}
              handoffNotice={handoffNotice}
              onDismissHandoffNotice={() => setHandoffNotice(null)}
              onPeekHandoff={handlePeekHandoff}
              onSkipHandoff={handleSkipHandoff}
              onClaimHandoff={handleClaimHandoff}
              error={hostError}
              onDismissError={handleDismissHostError}
            />
              </div>
            </div>
          )}
          </ErrorBoundary>
          </div>
          {secondarySession && secondaryPane ? (
            <>
              <div role="separator" aria-orientation="vertical" aria-label={t('workbench.sessionResizeSplit')}
                className="w-[6px] shrink-0 touch-none cursor-col-resize border-x border-[var(--border-hairline)] hover:bg-[var(--bg-active)]"
                onPointerDown={startSessionSplitResize} />
              <div id="session-pane-secondary" role={showSessionTabStrip ? 'tabpanel' : undefined} onFocusCapture={() => setSecondaryFocused(true)}
                className="min-h-0 min-w-[360px] shrink-0 overflow-hidden"
                style={{ width: Math.min(splitWidth - 366, Math.max(360, (splitWidth - 6) * splitRatio)) }}>
                <ErrorBoundary regionLabel={t('workbench.shellMainConversation')} onAskAi={handleOpenDiagnosticsPreview}>
                  <SideConversationPanel
                    onOpenSubagentSession={handleOpenSubagentSession}
                    onOpenWorkspaceFile={handleOpenWorkspaceFileFromChat}
                    onFileRefError={setHostError}
                    key={secondarySession.id} ref={secondaryPanel}
                    reserveWindowControls={!workbenchVisible && !showSessionTabStrip && secondaryPane.edge === 'right'}
                    mainConversation embedded parentSession={secondarySession}
                    approvalKeyboard={secondaryFocused && !settingsOpen && !windowState.commandSurface}
                    providers={providers} modelMetadata={modelMetadata} modelReference={modelReference}
                    routeGroups={settings.modelRouteGroups} initialProviderId={selectedProviderId}
                    initialModelId={selectedModelId} initialReasoningEffort={reasoningEffort}
                    reasoningSliderEffect={settings.reasoningSliderEffect} reducedMotion={settings.reducedMotion}
                    outputMotion={settings.outputMotion}
                    stepDisplayLevel={settings.stepDisplayLevel}
                    stepAutoCollapse={settings.stepAutoCollapse}
                    collapsedReplyRetention={settings.collapsedReplyRetention}
                    workingStatusStyle={settings.workingStatusStyle}
                    showTodoCardInTimeline={settings.showTodoCardInTimeline}
                    viewportWidth={splitWidth} pathPolicyVersion={pathPolicyVersion}
                    onOpenProviderSettings={() => handleOpenSettings('models')}
                    onOpenComposerSettings={handleOpenSettings}
                    showHardwareStatusBar={settings.showHardwareStatusBar}
                    hardwareActionInFlight={hardwareActionInFlight}
                    onOpenFileDiff={handleOpenFileDiff}
                    onOpenWorkbenchPreview={openTimelinePreview}
                    onOpenScratchpad={scratchpad.available ? handleOpenScratchpad : undefined}
                    onCreateScratchpadNote={scratchpad.available ? scratchpad.create : undefined}
                    closeLabel={t('workbench.sessionCloseSplit')}
                    onRequestClose={() => setSecondaryPane(null)}
                  />
                </ErrorBoundary>
              </div>
            </>
          ) : null}
          </div>
          </div>
        </main>
      ) : null}

      {workbenchPresent && activeSession ? (
        <>
          {workbenchVisible && !workbenchFullscreen ? (
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label={t('workbench.shellResizeWorkbench')}
              data-dragging={draggingHandle === 'right' ? 'true' : undefined}
              onMouseDown={() => setDraggingHandle('right')}
              className="shell-pane-splitter"
            />
          ) : null}
          {/* 保留未保存编辑与原生页面。非会话舞台时工作台不占布局、不接收焦点。 */}
          <div
            hidden={!workspaceStage}
            inert={!workbenchOpen || overlayModalOpen || undefined}
            data-panel-closing={!workbenchOpen || undefined}
            data-workbench-obscured={overlayModalOpen || undefined}
            style={workbenchFullscreen ? { flex: '1 1 0%' } : { width: effectiveRightWidth }}
            className="workbench-enter h-full shrink-0 min-w-0"
          >
            <ErrorBoundary region="工作台" regionLabel={t('workbench.shellWorkbench')} onAskAi={handleOpenDiagnosticsPreview}>
            <React.Suspense fallback={(
              <div className="shell-pane-workbench flex h-full flex-col">
                <WindowFrame reserveControls={workbenchVisible} label={t('workbench.shellTitleBar')} />
                <PaneLoading />
              </div>
            )}>
            <RightWorkbench
              pinnedCards={settings.workbenchPinnedCards ?? DEFAULT_WORKBENCH_PINNED_CARDS}
              onUpdatePinnedCards={updatePinnedCards}
              onHandbackContinue={id => {
                if (!canContinueAfterVaultHandback({
                  activeSessionId: activeSessionIdRef.current, sessionId: id,
                  current: activeDetailRef.current?.session ?? null,
                  running: sessionRunning, worktreeCleaned,
                })) return;
                void handleSendInActiveSession(t('workbench.vaultResume'), undefined, undefined, undefined, { preserveDraft: true })
                  .catch(() => undefined);
              }}
              sessionId={activeSession.id}
              workspaceRoot={activeSession.workspaceRoot}
              plugins={plugins}
              onAskAi={handleOpenDiagnosticsPreview}
              onAddPluginTab={handleAddPluginWorkbenchTab}
              onPluginComposerInsert={handlePluginComposerInsert}
              sessionFileChanges={activeDetail?.fileChanges ?? []}
              themeMode={resolvedBaseTheme}
              tabs={workbenchTabs}
              activePrimaryTabId={activePrimaryTabId}
              activeSecondaryTabId={activeSecondaryTabId}
              splitOpen={workbenchSplit}
              isFullscreen={workbenchFullscreen}
              layoutEnabled={layoutHost}
              onInsertToComposer={handleInsertBrowserCapture}
              onInsertExternalCliSummary={handleFillDraftFromNote}
              onOpenReview={handleOpenCodeReview}
              onRestoreChange={handleRestoreChangeGated}
              restoringChangeId={restoringChangeId}
              renderSideChat={() =>
                activeSession ? (
                  <SideConversationPanel
                    onOpenSubagentSession={handleOpenSubagentSession}
                    onOpenWorkspaceFile={handleOpenWorkspaceFileFromChat}
                    onFileRefError={setHostError}
                    key={`side-chat-${activeSession.id}`}
                    onOpenWorkbenchPreview={openTimelinePreview}
                    onOpenScratchpad={scratchpad.available ? handleOpenScratchpad : undefined}
                    onCreateScratchpadNote={scratchpad.available ? scratchpad.create : undefined}
                    ref={sidePanelRef}
                    embedded
                    parentSession={activeSession}
                    pathPolicyVersion={pathPolicyVersion}
                    initialNewBranchDraft={sideDraftsRef.current.get(activeSession.id)}
                    onNewBranchDraftChange={(draft) => {
                      if (draft) sideDraftsRef.current.set(activeSession.id, draft);
                      else sideDraftsRef.current.delete(activeSession.id);
                    }}
                    request={workbench.btwRequest?.parentSessionId === activeSession.id ? workbench.btwRequest : null}
                    onInsertToMain={(quote) => insertBtwQuote(quote, activeSession.id)}
                    onHandbackInserted={async (proposal) => {
                      const excerpt = [proposal.title, proposal.summary, proposal.nextStep].filter(Boolean).join('\n\n');
                      await insertBtwQuote({ excerpt, label: proposal.title }, activeSession.id);
                    }}
                    providers={providers}
                    modelMetadata={modelMetadata}
                    modelReference={modelReference}
                    routeGroups={settings.modelRouteGroups}
                    initialProviderId={selectedProviderId}
                    initialModelId={selectedModelId}
                    initialReasoningEffort={reasoningEffort}
                    reasoningSliderEffect={settings.reasoningSliderEffect}
                    reducedMotion={settings.reducedMotion}
                    outputMotion={settings.outputMotion}
                    stepDisplayLevel={settings.stepDisplayLevel}
                    stepAutoCollapse={settings.stepAutoCollapse}
                    collapsedReplyRetention={settings.collapsedReplyRetention}
                    workingStatusStyle={settings.workingStatusStyle}
                    showTodoCardInTimeline={settings.showTodoCardInTimeline}
                    viewportWidth={viewportWidth}
                    onOpenProviderSettings={() => handleOpenSettings('models')}
                    onOpenComposerSettings={handleOpenSettings}
                    showHardwareStatusBar={settings.showHardwareStatusBar}
                    hardwareActionInFlight={hardwareActionInFlight}
                    onOpenFileDiff={handleOpenSideFileChange}
                    onRequestClose={() => {
                      const tab = workbenchTabs.find((t) => t.kind === 'side-chat');
                      if (tab) requestCloseWorkbenchTab(tab.id);
                    }}
                  />
                ) : null
              }
              renderTeamBoard={renderTeamBoardOrHint}
              renderSubagentSession={renderSubagentSession}
              renderCodeReview={() => (
                <React.Suspense fallback={<PaneLoading />}>
                <LazyCodeReviewPane
                  key={`review-${activeSession.id}`}
                  sessionId={activeSession.id}
                  workspaceRoot={activeSession.workspaceRoot}
                  availableModels={providers.flatMap((provider) => {
                    if (!provider.hasApiKey && !isLocalEndpoint(provider.baseUrl)) return [];
                    const ids = Array.from(new Set([provider.defaultModelId, ...(provider.models ?? [])].filter((id): id is string => Boolean(id?.trim()))));
                    return ids.map((modelId) => ({
                      providerId: provider.id,
                      modelId,
                      label: modelMetadata.find((meta) => meta.providerId === provider.id && meta.modelId === modelId)?.displayName
                        ?? `${provider.name} · ${modelId}`,
                    }));
                  })}
                  defaultModel={selectedProviderId && selectedModelId ? { providerId: selectedProviderId, modelId: selectedModelId } : null}
                  initialCustomInstructions={reviewPrefill?.instructions}
                  initialInstructionsNonce={reviewPrefill?.nonce}
                  canSendDirectly={!sessionRunning && activeSession.workMode !== 'plan'}
                  cannotSendReason={sessionRunning ? t('workbench.reviewCannotSendRunning') : t('workbench.reviewCannotSendPlan')}
                  sessionFileChanges={activeDetail?.fileChanges ?? []}
                  onJumpToLocation={(filePath, startLine, endLine) => handleOpenWorkspaceFileFromChat(filePath, startLine, 1, endLine)}
                  onInsertToDraft={async (promptText) => {
                    const targetSessionId = activeSession.id;
                    if (workbenchFullscreen) await layoutPatchMain({ fullscreen: false });
                    if (sessionState.activeSessionIdRef.current !== targetSessionId) throw new Error(t('workbench.reviewNeedsSession'));
                    const currentDraft = drafts.sessionDraftsRef.current[targetSessionId]
                      ?? getLiveSessionDraftSnapshot(targetSessionId)
                      ?? sessionState.activeDetailRef.current?.session.draftText
                      ?? '';
                    drafts.handleActiveDraftChangeRef.current(appendReviewPromptToDraft(currentDraft, promptText));
                    modelState.composerHandleRef.current?.focus();
                  }}
                  onSendDirectly={async (promptText) => {
                    const current = sessionState.activeDetailRef.current?.session;
                    if (sessionState.activeSessionIdRef.current !== activeSession.id || current?.id !== activeSession.id) {
                      throw new Error(t('workbench.reviewNeedsSession'));
                    }
                    if (current.status === 'running' || current.status === 'waitingApproval') {
                      throw new Error(t('workbench.reviewCannotSendRunning'));
                    }
                    if (current.workMode === 'plan') throw new Error(t('workbench.reviewCannotSendPlan'));
                    await sendInActiveSessionGated(promptText);
                  }}
                />
                </React.Suspense>
              )}
              onAddTab={handleAddWorkbenchTab}
              onSelectTab={(tabId, pane) => {
                void layoutSelectTab(tabId, pane).catch((err) => setHostError(err));
              }}
              onCloseTab={(id) => {
                if (workbenchTabs.some((tab) => tab.id === id && tab.kind === 'side-chat') && sidePanelRef.current) {
                  sidePanelRef.current.requestClose();
                } else {
                  requestCloseWorkbenchTab(id);
                }
              }}
              onToggleSplit={handleToggleWorkbenchSplit}
              onToggleFullscreen={() => {
                void layoutPatchMain({ fullscreen: !workbenchFullscreen }).catch((err) =>
                  setHostError(err),
                );
              }}
              onCloseWorkbench={handleCloseWorkbench}
              onOpenFile={handleOpenWorkbenchFile}
              onOpenInBrowser={handleOpenHtmlInBrowser}
              browserSettings={settings.browser}
              onTabDirtyChange={(tabId, dirty) => {
                // 脏标记写回主进程布局：它同时是「禁止拖出」的判定依据。
                void layoutSetTabDirty(tabId, dirty).catch(() => {
                  // 脏标记同步失败不阻断编辑
                });
              }}
              onTabFileChange={(tabId, nextPath) => {
                const nextTitle = nextPath
                  ? editorTabTitle(nextPath)
                  : TAB_KIND_META.editor.title;
                void layoutSetTabFile(tabId, nextPath, nextTitle).catch(() => {
                  // 标题同步失败不阻断编辑
                });
              }}
              onTabPtyChange={handleTabPtyChange}
              onDetachTab={(tabId, bounds) => {
                const tab = workbenchTabsRef.current.find((item) => item.id === tabId);
                if (!tab) return;
                if (tab.kind === 'menu') {
                  setHostError(new Error(t('workbench.shellDetachMenu')));
                  return;
                }
                if (tab.dirty) {
                  setHostError(new Error(t('workbench.shellDetachDirtyEditor')));
                  return;
                }
                if (tab.detachedWindowId) {
                  setHostError(new Error(t('workbench.shellAlreadyDetached')));
                  return;
                }
                // 页签归属会话优先（侧边对话的页签按它自己的会话打开）。
                const ownerSessionId = tab.sessionId ?? activeSession.id;
                void layoutDetachTab({
                  tabId,
                  sessionId: ownerSessionId,
                  bounds: bounds ?? null,
                }).catch((err) => setHostError(err));
              }}
              onFocusDetached={() => {
                const info = getWindowInfo();
                if (info?.role === 'detached') {
                  void layoutReattach(info.windowId).catch(() => {
                    // 本窗口不是拖出窗口时没有可聚焦对象，忽略
                  });
                }
              }}
              onReattachDetached={(windowId) => {
                // 拖出后在独立窗口里改脏的编辑器：收回会销毁那个渲染进程，
                // 未保存内容无处可寻。先确认，与关闭脏页签同一口径。
                const record = layout?.detached.find((d) => d.windowId === windowId);
                const tab = record
                  ? workbenchTabsRef.current.find((t) => t.id === record.tabId)
                  : null;
                if (tab?.dirty) {
                  setPendingWorkbenchDiscard((pending) => pending ?? { action: 'reattach', id: windowId });
                  return;
                }
                void layoutReattach(windowId).catch((err) => setHostError(err));
              }}
            />
            </React.Suspense>
            </ErrorBoundary>
          </div>
        </>
      ) : null}

      {workbenchOpen && workbenchFullscreen && activeSession ? (
        <div className="fixed bottom-4 left-1/2 z-40 flex max-w-[calc(100vw-32px)] -translate-x-1/2 flex-col items-center gap-2 pointer-events-none">
          {activeVaultRequests.map(request => (
            <div key={request.id} className="pointer-events-auto w-[min(680px,calc(100vw-32px))] max-h-[55vh] overflow-y-auto">
              <VaultRequestCard request={request} onRespond={handleRespondVaultRequest} />
            </div>
          ))}
          {activeQuestions.map((req) => (
            <div
              key={req.id}
              role="dialog"
              data-state="open"
              data-escape-ignore="true"
              aria-label={t('workbench.shellFullscreenQuestions')}
              className="pointer-events-auto w-[min(680px,calc(100vw-32px))] max-h-[55vh] overflow-y-auto thin-scrollbar"
            >
              <QuestionCard voiceEnabled={questionVoiceEnabled(plugins)} request={req} onRespond={handleRespondQuestion} />
            </div>
          ))}
          {activeApprovals[0] ? (
            <div role="dialog" data-state="open" data-escape-ignore="true" aria-label={t('workbench.shellFullscreenApprovals')} className="pointer-events-auto w-[min(680px,calc(100vw-32px))] max-h-[55vh] overflow-y-auto thin-scrollbar">
              <ApprovalPager requests={activeApprovals} onRespond={handleRespondApproval} keyboard={!settingsOpen && !findOpen && !windowState.commandSurface} />
            </div>
          ) : null}
          <div className="pointer-events-auto flex flex-wrap items-center justify-center gap-2 px-3 py-2 rounded-full bg-[var(--bg-elevated)] border border-[var(--border-strong)] shadow-[var(--shadow-popover)] text-[length:var(--fs-xs)]">
            <span className="text-[var(--text-muted)]">{t('workbench.shellFullscreenEscape')}</span>
            {!activeApprovals[0] && approvalNotices.length > 0 ? (
              <span className="text-[var(--status-warning)]">
                {t('workbench.shellExpiredApprovalCount', { count: approvalNotices.length })}
              </span>
            ) : null}
            {sessionRunning ? (
              <Button
                size="sm"
                variant="secondary"
                leftIcon={<Square className="icon-14 fill-current" aria-hidden="true" />}
                onClick={() => void handleStopSession()}
              >
                {t('workbench.shellStopGeneration')}
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

    </div>
      </PortalContainerContext.Provider>

      {onboardingDecision.show ? <OnboardingDialog
        open
        onFinish={markOnboardingDone}
        onSkip={markOnboardingDone}
      /> : null}
      {assetAttachment && assetPreview ? (
        <AttachmentPreview
          label={t('workbench.shellAssetPreview', { name: assetAttachment.name })}
          sessionId={assetPreview.sessionId}
          imageSrc={assetAttachment.previewDataUrl}
          textContent={assetAttachment.previewText}
          fileName={assetAttachment.name}
          filePath={assetAttachment.path}
          fileSizeBytes={assetAttachment.sizeBytes}
          mimeType={assetAttachment.mimeType}
          onClose={() => setAssetPreview(null)}
        />
      ) : null}
      <CommandPalette open={windowState.commandSurface === 'palette'} entries={desktopCommands.entries}
        shortcuts={desktopCommands.shortcuts} fileSource={desktopCommands.fileSource}
        messageSource={desktopCommands.messageSource} onClose={desktopCommands.close}
        onActionError={desktopCommands.reportError} getReturnFocus={desktopCommands.returnFocus} />
      <ShortcutCheatSheet open={windowState.commandSurface === 'cheat'} shortcuts={desktopCommands.shortcuts}
        onClose={desktopCommands.close} onCustomize={desktopCommands.customize} onAfterClose={desktopCommands.afterCheatClose}
        getReturnFocus={desktopCommands.returnFocus} />
      <ProductHelpDrawer
        mode={helpDrawerMode}
        shortcuts={desktopCommands.shortcuts}
        onModeChange={setHelpDrawerMode}
        onSelectGuideTopic={handleSelectGuideTopic}
        onOpenSettings={handleOpenSettings}
        getReturnFocus={desktopCommands.returnFocus}
      />
      {settingsOpen || settingsOpenedOnce ? (
      <React.Suspense fallback={settingsOpen ? (
        <div aria-modal="true" aria-label={t('settings.a.shell.title')} role="dialog" className="settings-enter app-canvas-layer fixed inset-0 z-50">
          <WindowFrame reserveControls label={t('workbench.shellTitleBar')}>
            <Button variant="secondary" size="sm" onClick={handleCloseSettings}>{t('settings.a.shell.back')}</Button>
          </WindowFrame>
          <PaneLoading />
        </div>
      ) : null}>
      <SettingsOverlay
        open={settingsOpen}
        initialSection={settingsSection}
        onSectionChange={handleSettingsSectionChange}
        settings={settings}
        settingsError={settingsError}
        onClearSettingsError={() => setSettingsError(null)}
        configRecovery={{ ...configRecovery, onReturnAndContinue: () => continueOriginal(true) }}
        onUpdateSettings={saveSettings}
        onOpenOnboarding={() => { handleCloseSettings(); setOnboardingReopened(true); }}
        providers={providers}
        modelMetadata={modelMetadata}
        appInfo={appInfo}
        workspaceRoot={activeWorkspaceRoot}
        activeProjectId={activeProjectId}
        activeSessionId={activeSessionId}
        newSessionDraft={
          newSessionDraftTouchedRef.current || newSessionDraft.length > 0
            ? newSessionDraft
            : undefined
        }
        projects={projects}
        onRefreshProviders={() => refreshProvidersForRecovery()}
        onRefreshModels={(pid) => refreshProvidersForRecovery(pid)}
        onProjectsChanged={async () => {
          const bridge = getBridgeOrNull();
          if (bridge?.listProjects) {
            const list = await bridge.listProjects();
            setProjects(list);
          }
          await refreshSessionList();
        }}
        onSessionsChanged={async () => {
          await refreshSessionList();
        }}
        onSelectProjectFromSettings={async (projectId) => {
          await handleSelectProject(projectId);
        }}
        onOpenSessionFromSettings={async (sessionId) => {
          await refreshSessionList();
          handleSelectSession(sessionId);
          setSettingsOpen(false);
        }}
        onJumpToSessionTurn={handleJumpToSessionTurn}
        onAskAiDiagnostics={handleOpenDiagnosticsPreview}
        onOpenPluginMarket={handleOpenPluginMarket}
        onClose={handleCloseSettings}
      />
      </React.Suspense>
      ) : null}

      {renderAppDialogs(windowState, sessionState, messageActions, drafts, organization)}

      {(() => {
        const desktopAutomationCfg = settings.desktopAutomation ?? DEFAULT_DESKTOP_AUTOMATION_SETTINGS;
        return (
          <DesktopAutomationPipViewer
            state={desktopAutomationState}
            onToggleDetached={handleDesktopTogglePipDetached}
            enabled={desktopAutomationCfg.enabled}
            pipAutoOpen={desktopAutomationCfg.pipAutoOpen}
            highlightControls={desktopAutomationCfg.pipHighlightControls}
            pipFps={desktopAutomationCfg.pipFps}
            onTakeover={handleDesktopTakeover}
            onHandback={handleDesktopHandback}
            onEmergencyStop={handleDesktopEmergencyStop}
          />
        );
      })()}

      <ModalDialog
        open={pendingWorkbenchDiscard !== null}
        onOpenChange={(open) => { if (!open) dismissWorkbenchDiscard(); }}
        title={reattachingWorkbench ? t('workbench.shellReattachEditor') : t('workbench.shellCloseEditor')}
        description={reattachingWorkbench ? t('workbench.shellReattachEditorWarning') : t('workbench.shellUnsavedChangesLost')}
        footer={
          <>
            <Button variant="ghost" onClick={dismissWorkbenchDiscard} disabled={discardingWorkbench}>
              {t('workbench.shellCancel')}
            </Button>
            <Button variant="danger" loading={discardingWorkbench} onClick={() => void confirmWorkbenchDiscard()}>
              {reattachingWorkbench ? t('workbench.shellDiscardAndReattach') : t('workbench.shellDiscardAndClose')}
            </Button>
          </>
        }
      >
        {null}
      </ModalDialog>

      <WorktreeCreateDialog
        open={worktree.dialog !== null}
        projectName={worktree.dialog?.projectName ?? ''}
        initialBranch={worktree.dialog?.branch ?? ''}
        error={worktree.dialog?.error ?? null}
        blockedReason={
          collaborationSelectionActive
            ? t('workbench.shellWorktreeTeamConflict')
            : null
        }
        onOpenChange={(open) => {
          if (!open) worktree.closeDialog();
        }}
        onConfirm={(branch) => worktree.confirmDialog(branch)}
      />
      </PrivacyMaskProvider>
    </>
  );
};
