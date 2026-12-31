import type { VaultCredentialRequest } from '@shared/vault';
import { t } from '@shared/i18n';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type {
  ApprovalRequest,
  BatchSetSessionArchivedResult,
  BatchSoftDeleteSessionsResult,
  ErrorInfo,
  Project,
  RunEvent,
  Session,
  SessionDetail,
  SessionHandoff,
  SessionSection,
  UserQuestionRequest,
} from '@shared/contracts';
import {
  cacheHydratedNewSessionDraft,
  copyTextToClipboard,
  fetchHostAppInfo,
  fetchModelMetadata,
  fetchPendingApprovals,
  formatErrorMessage,
  getBridgeOrNull,
  hydrateNewSessionDraftFromHost,
  loadInitialSettings,
  memoryClaimHandoff,
  memoryListHandoffs,
  memoryPeekHandoff,
  memorySubscribe,
  requireBridge,
  saveNewSessionDraft,
  setLiveNewSessionDraftSnapshot,
} from '@renderer/services/host-bridge';
import { getProviderPreset } from '@shared/provider-presets';
import { applyRunEventsToDetail, describeQueueFailure, isQueueSnapshotEvent } from '@renderer/utils/events';
import { useToast } from '@renderer/components/ui/Toast';
import { type SidebarOrgActions } from '@renderer/components/sidebar/LeftSidebar';
import { executeClaimHandoffFlow } from '@renderer/components/chat/HandoffBanner';
import { patchMain as layoutPatchMain } from '@renderer/services/workbench-layout-client';
import {
  hasPersistedActiveProjectSelection,
  loadInitialActiveProjectId,
  loadInitialActiveSessionId,
  persistActiveProjectId,
  persistActiveSessionId,
  resolveInitActiveProjectId,
} from '@renderer/services/active-selection';
import {
  setLiveFullNewSessionDraftSnapshot,
  hasLiveFullNewSessionDraftSnapshot,
  recordAcceptedSendRequestId,
  getLiveSessionDraftSnapshot,
  getPendingInitialDraftRequestId,
  hasAcceptedInitialTurnInDetail,
  markPendingInitialRecoveryErrorDismissed,
  clearLiveMountedNewSessionAttachments,
  setLivePendingNewSessionDraftAttachments,
  clearLivePendingNewSessionDraftAttachments,
  hasLivePendingNewSessionDraftAttachments,
  markPendingNewSessionRecoveryErrorDismissed,
  reconcilePendingInitialDraft,
} from '../services/initial-send-recovery';
import { createEmptyDetail, resolveInitialPermissionMode, isApprovalDeniedError } from '../services/app-session-helpers';
import type { useComposerDrafts } from './useComposerDrafts';
import { type useWindowState } from './useThemeAndWindowSync';
import { type useComposerModel } from './useComposerModel';
import { type useCollaborationState } from './useCollaborationController';
import { type useWorkspaceExtensions } from './useWorkspaceExtensions';

export function useSessionState(
  windowState: ReturnType<typeof useWindowState>,
) {
  const { appInfo } = windowState;

  const appInstanceTokenRef = useRef<object>({});
  const [hostError, setHostErrorState] = useState<unknown>(null);
  const hostErrorRef = useRef<unknown>(null);
  const hostErrorOwnerRef = useRef<{
    scope: 'new' | 'initial';
    entryId: number;
    sessionId?: string;
  } | null>(null);
  hostErrorRef.current = hostError;
  const setHostError = useCallback(
    (
      err: unknown,
      owner: { scope: 'new' | 'initial'; entryId: number; sessionId?: string } | null = null,
    ) => {
      // UX-26：用户主动点击「拒绝」授权属于正常交互选择，不作为顶部红色系统错误弹出。
      if (err !== null && err !== undefined && isApprovalDeniedError(err)) {
        return;
      }
      hostErrorRef.current = err;
      hostErrorOwnerRef.current = err !== null && err !== undefined ? owner : null;
      setHostErrorState(err);
    },
    [],
  );
  const handleDismissHostError = useCallback(() => {
    const owner = hostErrorOwnerRef.current;
    if (owner?.scope === 'new') {
      markPendingNewSessionRecoveryErrorDismissed(owner.entryId);
    } else if (owner?.scope === 'initial' && owner.sessionId) {
      markPendingInitialRecoveryErrorDismissed(owner.sessionId, owner.entryId);
    }
    setHostError(null);
  }, [setHostError]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [activeProjectId, setActiveProjectId] = useState<string | null>(() =>
    loadInitialActiveProjectId(),
  );
  const [sessions, setSessions] = useState<Session[]>([]);
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  /** 自建会话分组（v14）：全局分组，随分组 CRUD 刷新。 */
  const [sections, setSections] = useState<SessionSection[]>([]);
  /** 待确认的会话删除目标：卡片里再选软删 / 永久删。 */
  const [deleteTarget, setDeleteTarget] = useState<Session | null>(null);
  const [deleteSectionTarget, setDeleteSectionTarget] = useState<SessionSection | null>(null);
  const [removeProjectTarget, setRemoveProjectTarget] = useState<Project | null>(null);
  const [orgBusy, setOrgBusy] = useState(false);
  const [activeSessionId, setActiveSessionIdState] = useState<string | null>(() => {
    if (typeof window !== 'undefined' && new URLSearchParams(window.location?.search).get('jsllFreshSession') === '1') {
      const url = new URL(window.location.href);
      url.searchParams.delete('jsllFreshSession');
      persistActiveSessionId(null);
      window.history?.replaceState?.(window.history.state, '', url.href);
      return null;
    }
    return loadInitialActiveSessionId();
  });
  const setActiveSessionId = useCallback((next: string | null) => {
    persistActiveSessionId(next);
    setActiveSessionIdState(next);
  }, []);
  useEffect(() => {
    persistActiveSessionId(activeSessionId);
  }, [activeSessionId]);
  const [activeDetail, setActiveDetail] = useState<SessionDetail | null>(null);
  /** 详情的最新快照：异步回调（反馈回滚等）需要读当前值，不能依赖闭包旧值。 */
  const activeDetailRef = useRef<SessionDetail | null>(null);
  /** 正在分叉的消息 id：防止重复点。 */
  const [forkingMessageId, setForkingMessageId] = useState<string | null>(null);
  const [sessionLoading, setSessionLoading] = useState(false);
  const [sessionLoadNonce, setSessionLoadNonce] = useState(0);
  const [unreadSessionIds, setUnreadSessionIds] = useState<ReadonlySet<string>>(new Set());
  const [sessionPendingKeys, setSessionPendingKeys] = useState<Record<string, string[]> | null>(null);
  const [sessionAttentionHydrated, setSessionAttentionHydrated] = useState(false);
  const attentionEventSeqRef = useRef(0);
  const markSessionRead = useCallback((id: string) => {
    setUnreadSessionIds(previous => {
      if (!previous.has(id)) return previous;
      const next = new Set(previous);
      next.delete(id);
      return next;
    });
  }, []);
  useLayoutEffect(() => {
    if (activeSessionId) markSessionRead(activeSessionId);
  }, [activeSessionId, markSessionRead]);
  const [pendingApprovals, setPendingApprovals] = useState<Record<string, ApprovalRequest[]>>({});
  /** 待回答的模型提问（与审批分开管理，不共用同一条错误/通知通道）。 */
  const toast = useToast();

  const [pendingVaultRequests, setPendingVaultRequests] = useState<Record<string, VaultCredentialRequest[]>>({});
  const [pendingQuestions, setPendingQuestions] = useState<
    Record<string, UserQuestionRequest[]>
  >({});

  /**
   * 队列暂停态（P0）：停止或本轮出错后不再自动发，条目保留。
   * 用户点「继续」调 bridge.resumeQueue 解除。
   */
  /** 正在恢复的改动 id（禁用按钮防重复点；Design.md:104）。 */
  const [restoringChangeId, setRestoringChangeId] = useState<string | null>(null);
  const activeWorkspaceRoot =
    activeDetail?.session.workspaceRoot ??
    projects.find((p) => p.id === activeProjectId)?.rootPath ??
    appInfo?.defaultWorkspaceDir ??
    appInfo?.defaultWorkspace ??
    null;
  const newSessionWorkspaceRoot =
    projects.find((p) => p.id === activeProjectId)?.rootPath ??
    appInfo?.defaultWorkspaceDir ??
    appInfo?.defaultWorkspace ??
    null;

  const activeSessionIdRef = useRef<string | null>(null);
  activeSessionIdRef.current = activeSessionId;
  useEffect(() => {
    const bridge = getBridgeOrNull();
    let disposed = false;
    if (bridge?.listSessionAttention) {
      const seqAtStart = attentionEventSeqRef.current;
      void bridge.listSessionAttention().then(snapshot => {
        if (disposed) return;
        // 拉取途中若已收到推送事件，保留更新的推送快照，防挂载回执倒灌旧状态。
        if (attentionEventSeqRef.current === seqAtStart) setSessionPendingKeys(snapshot);
        setSessionAttentionHydrated(true);
      }).catch(() => { if (!disposed) setSessionAttentionHydrated(true); });
    } else {
      setSessionAttentionHydrated(true);
    }
    const unsubscribe = bridge?.onSessionAttention?.(event => {
      if (event.pending) {
        attentionEventSeqRef.current += 1;
        setSessionPendingKeys(event.pending);
        setSessionAttentionHydrated(true);
      }
      if (event.type === 'turn.completed' || event.type === 'turn.failed' || event.type === 'turn.stopped') {
        if (activeSessionIdRef.current !== event.sessionId) setUnreadSessionIds(prev => prev.has(event.sessionId) ? prev : new Set(prev).add(event.sessionId));
      }
    });
    return () => { disposed = true; unsubscribe?.(); };
  }, []);


  const applyDetailFor = useCallback(
    (sessionId: string, updater: (detail: SessionDetail) => SessionDetail) => {
      if (activeSessionIdRef.current !== sessionId) return;
      setActiveDetail((prev) => {
        if (activeSessionIdRef.current !== sessionId) return prev;
        if (!prev || prev.session.id !== sessionId) return prev;
        const next = updater(prev);
        // 同步最新快照：异步回调（反馈回滚）读它，避免闭包旧值。
        activeDetailRef.current = next;
        return next;
      });
    },
    [],
  );

  /**
   * 重读宿主队列快照（条目 + 暂停态一起对齐）。
   *
   * 为什么必须重读而不是靠事件推：失败后的置顶重入队会生成**新 id**，
   * 而 `queue.failed` / `queue.paused` 事件只带原因与条数、不带条目本身。
   * 界面留着旧 id 时「取回」会点到已不存在的行；取空后旧暂停缓存还会让「继续」留在屏幕上。
   */
  /** 队列快照重读的序号（按会话），丢弃过期回执。 */
  const queueSnapshotSeqRef = useRef(new Map<string, number>());
  const modeGoalSeqRef = useRef(new Map<string, number>());

  const refreshQueueSnapshot = useCallback(async (sessionId: string, full = false) => {
    // 顺序保护：并发重读时先发的请求可能后到，延迟快照会覆盖较新的恢复结果。
    // 只认本会话最后一次发起的序号；且不得用旧全量快照覆盖期间新收到的 goal/mode 事件。
    const seq = (queueSnapshotSeqRef.current.get(sessionId) ?? 0) + 1;
    queueSnapshotSeqRef.current.set(sessionId, seq);
    const goalSeqAtStart = modeGoalSeqRef.current.get(sessionId) ?? 0;
    try {
      const bridge = getBridgeOrNull();
      const detail = full ? await bridge?.getSession?.(sessionId) : null;
      const snapshot = full ? detail : await (bridge?.getQueueSnapshot?.(sessionId) ?? bridge?.getSession?.(sessionId));
      if (!snapshot || activeSessionIdRef.current !== sessionId) return;
      if (queueSnapshotSeqRef.current.get(sessionId) !== seq) return;
      applyDetailFor(sessionId, (prev) => {
        if (detail) {
          if ((modeGoalSeqRef.current.get(sessionId) ?? 0) !== goalSeqAtStart) {
            return {
              ...detail,
              goal: prev.goal,
              session: { ...detail.session, workMode: prev.session.workMode },
            };
          }
          return detail;
        }
        return {
          ...prev,
          queuedMessages: snapshot.queuedMessages,
          queuePaused: snapshot.queuePaused,
          draftAttachments: snapshot.draftAttachments,
        };
      });
      return snapshot;
    } catch {
      // 读失败不改现有界面：事件已把原因说清楚，下一次交互会再拉。
    }
  }, [applyDetailFor]);

  // 详情快照同步：所有 setActiveDetail 直连路径（载入、刷新、新建）都跟着更新 ref。
  useEffect(() => {
    activeDetailRef.current = activeDetail;
  }, [activeDetail]);
  // 追踪组件当前是否仍挂载，确保根崩溃卸载期间不会提前丢弃未受理的首发种子清理。
  const appMountedRef = useRef(true);
  // 新建会话页选队后若首条消息发送失败，把本次请求标识暂存给新会话的重试发送用，避免重试重发两条。
  const pendingRetryRequestIdsRef = useRef<Map<string, { requestId: string; text: string }>>(new Map());

  // M6-5 桌面通知：用户点了通知，先清遮罩再切到对应会话（已在当前会话则收起可能全屏的工作台）。用引用避免重复订阅。
  const notifiedSessionIdRef = useRef<string | null>(null);

  const activeSession = activeDetail?.session ?? null;

  return {
    appInstanceTokenRef, setHostErrorState, hostError, hostErrorRef, hostErrorOwnerRef,
    setHostError, handleDismissHostError, setProjects, projects, activeProjectId,
    setActiveProjectId, setSessions, sessions, sessionsRef, setSections, sections,
    setDeleteTarget, deleteTarget, setDeleteSectionTarget, deleteSectionTarget,
    setRemoveProjectTarget, removeProjectTarget, setOrgBusy, orgBusy, activeSessionId,
    setActiveSessionId, activeDetail, setActiveDetail, activeDetailRef, setForkingMessageId,
    forkingMessageId, setSessionLoading, sessionLoading, sessionLoadNonce,
    unreadSessionIds, markSessionRead, sessionPendingKeys, sessionAttentionHydrated,
    pendingVaultRequests, setPendingVaultRequests,
    setSessionLoadNonce, setPendingApprovals, pendingApprovals, toast, setPendingQuestions,
    pendingQuestions, restoringChangeId, setRestoringChangeId, activeWorkspaceRoot,
    newSessionWorkspaceRoot, activeSessionIdRef, applyDetailFor, queueSnapshotSeqRef, modeGoalSeqRef,
    refreshQueueSnapshot, appMountedRef, pendingRetryRequestIdsRef, notifiedSessionIdRef,
    activeSession,
  };
}

export function useSessionController(
  windowState: ReturnType<typeof useWindowState>,
  sessionState: ReturnType<typeof useSessionState>,
  modelState: ReturnType<typeof useComposerModel>,
  collaborationState: ReturnType<typeof useCollaborationState>,
  extensions: ReturnType<typeof useWorkspaceExtensions>,
  drafts: ReturnType<typeof useComposerDrafts>,
) {
  const { setSettings, savedSettingsRef, setAppInfo } = windowState;
  const {
    setHostError, setProjects, setActiveProjectId, setSessions, setSections, activeSessionId,
    setActiveSessionId, setActiveDetail, activeDetailRef, setSessionLoading, sessionLoadNonce,
    setPendingVaultRequests, setPendingApprovals, setPendingQuestions, activeSessionIdRef, applyDetailFor,
    queueSnapshotSeqRef, modeGoalSeqRef, refreshQueueSnapshot, notifiedSessionIdRef,
  } = sessionState;
  const {
    setProviders, setModelMetadata, setSelectedProviderId, setSelectedModelId,
    setNewSessionPermission,
  } = modelState;
  const { setPromotionNotice } = collaborationState;
  const { refreshSlashCommandsRef } = extensions;
  const {
    newSessionDraftTouchedRef, newSessionDraftRef, setNewSessionDraft,
    releaseActiveInitialRecoveryClaim, sessionDraftsRef, setSessionDrafts,
  } = drafts;

  /**
   * 新手首程的水合快照（E-14）。
   *
   * `bootHydrated` 之前首程**不判定**：此时供应商/会话/项目都还没落定，
   * 判定结果必然是「看起来像新用户」，于是老用户被弹一次引导。
   * 归档与软删会话数也必须在这里取——软删也算「用过」，不能只数活跃会话。
   */
  const [bootHydrated, setBootHydrated] = useState(false);
  // 设置加载完成须显式标记：兜底路径可能返回与初始 state 同一引用的 DEFAULT_APP_SETTINGS，引用比较会误判未水合。
  const [settingsHydrated, setSettingsHydrated] = useState(false);
  const [bootArchivedCount, setBootArchivedCount] = useState(0);
  const [bootDeletedCount, setBootDeletedCount] = useState(0);

  const refreshProvidersAndModels = useCallback(async (providerFilter?: string) => {
    const bridge = getBridgeOrNull();
    if (!bridge) return;
    const [provList, metaRes] = await Promise.all([
      bridge.listProviderConfigs ? bridge.listProviderConfigs() : Promise.resolve([]),
      fetchModelMetadata(providerFilter),
    ]);
    // 预设改名（如阿里百炼→阿里云百炼）沿用预设展示名，避免旧配置里留着过时名称。
    setProviders(
      provList.map((provider) => {
        const preset = provider.presetId ? getProviderPreset(provider.presetId) : undefined;
        return preset && preset.displayName !== provider.name
          ? { ...provider, name: preset.displayName }
          : provider;
      }),
    );
    if (metaRes.supported) {
      setModelMetadata(metaRes.models);
    }
    setSelectedProviderId((prev) => {
      if (prev && provList.some((p) => p.id === prev)) return prev;
      const withKey = provList.find((p) => p.hasApiKey) ?? provList[0];
      return withKey?.id ?? null;
    });
  }, []);

  useEffect(() => {
    let active = true;
    const init = async () => {
      const { settings: loadedSettings, source: settingsSource } = await loadInitialSettings();
      if (!active) return;
      savedSettingsRef.current = loadedSettings;
      setSettings(loadedSettings);
      setSettingsHydrated(true);
      setNewSessionPermission(resolveInitialPermissionMode(loadedSettings));
      if (loadedSettings.defaultProviderId) {
        setSelectedProviderId(loadedSettings.defaultProviderId);
      }
      if (loadedSettings.defaultModelId) {
        setSelectedModelId(loadedSettings.defaultModelId);
      }

      const bridge = getBridgeOrNull();
      if (!bridge) {
        setHostError(
          new Error(t('errors.hookDesktopBridgeMissing')),
        );
        return;
      }

      try {
        void hydrateNewSessionDraftFromHost()
          .then((hydrated) => {
            if (
              !active ||
              newSessionDraftTouchedRef.current ||
              hasLiveFullNewSessionDraftSnapshot() ||
              newSessionDraftRef.current.length > 0
            ) {
              return;
            }
            if (hydrated) {
              newSessionDraftRef.current = hydrated;
              setLiveFullNewSessionDraftSnapshot(hydrated);
              cacheHydratedNewSessionDraft(hydrated);
              setNewSessionDraft((prev) => (prev.length === 0 ? hydrated : prev));
            }
          })
          .catch(() => {
            // 草稿预热失败不阻断初始化主列表加载
          });
        const [info, projList, activeProj, sessList, sectionList] = await Promise.all([
          fetchHostAppInfo(),
          bridge.listProjects ? bridge.listProjects() : Promise.resolve([]),
          bridge.getActiveProject ? bridge.getActiveProject() : Promise.resolve(null),
          bridge.listSessions ? bridge.listSessions(null) : Promise.resolve([]),
          bridge.listSessionSections ? bridge.listSessionSections(null) : Promise.resolve([]),
        ]);
        if (!active) return;
        setAppInfo(info);
        setProjects(projList);
        if (!activeSessionIdRef.current) {
          setActiveProjectId((prev) =>
            resolveInitActiveProjectId(
              prev,
              projList,
              activeProj?.id ?? null,
              hasPersistedActiveProjectSelection(),
            ),
          );
        }
        setSessions(sessList);
        setSections(sectionList);
        await refreshProvidersAndModels();
        // 首程判定要「归档 + 软删」也落定才算水合完（见 bootHydrated 注释）。
        const [archivedList, deletedList] = await Promise.all([
          bridge.listArchivedSessions ? bridge.listArchivedSessions(null) : Promise.resolve([]),
          bridge.listDeletedSessions ? bridge.listDeletedSessions(null) : Promise.resolve([]),
        ]);
        if (!active) return;
        setBootArchivedCount(archivedList.length);
        setBootDeletedCount(deletedList.length);
        setBootHydrated(settingsSource === 'host' && info !== null && Boolean(
          bridge.listProjects && bridge.listSessions && bridge.listProviderConfigs &&
          bridge.listArchivedSessions && bridge.listDeletedSessions,
        ));
      } catch (err) {
        if (active) setHostError(err);
      }
    };
    void init();
    return () => {
      active = false;
    };
  }, [refreshProvidersAndModels]);

  useLayoutEffect(() => {
    if (!activeSessionId) {
      setActiveDetail(null);
      setSessionLoading(false);
      return;
    }

    const targetSessionId = activeSessionId;
    const bridge = getBridgeOrNull();
    if (!bridge?.getSession) return;

    let cancelled = false;
    const isCurrent = () => !cancelled && activeSessionIdRef.current === targetSessionId;
    let questionsChanged = false;
    let approvalsChanged = false;
    void bridge.getPendingQuestions?.(targetSessionId).then(rows => {
      if (isCurrent() && !questionsChanged) setPendingQuestions(prev => ({ ...prev, [targetSessionId]: rows }));
    }).catch(setHostError);
    let vaultChanged = false;
    void bridge.vaultListPendingRequests?.(targetSessionId).then(rows => {
      if (isCurrent() && !vaultChanged) setPendingVaultRequests(prev => ({ ...prev,
        [targetSessionId]: rows.filter(r => r.sessionId === targetSessionId && r.windowId === 'main') }));
    }).catch(setHostError);
    const initialQueueSeq = queueSnapshotSeqRef.current.get(targetSessionId);
    const reportHandoffFailure = (error: ErrorInfo) => setHostError({
      ...error, message: t('errors.hookAutoHandoffFailed', { detail: error.message }),
    });
    const acceptLoadedDetail = (detail: SessionDetail) => {
      setActiveDetail(detail);
      const latestTurn = detail.turns.at(-1);
      const failure = latestTurn && detail.events.find(event =>
        event.turnId === latestTurn.id && event.type === 'session.orchestration_start_failed');
      if (failure?.type === 'session.orchestration_start_failed') reportHandoffFailure(failure.payload.error);
    };

    setSessionLoading(true);
    void bridge
      .getSession(targetSessionId)
      .then(async (detail) => {
        if (!isCurrent()) return;
        if (!detail) {
          // 会话已不存在（被删/库切换）：退出加载态并明说，不永远停在「正在读取」。
          activeSessionIdRef.current = null;
          releaseActiveInitialRecoveryClaim();
          setSessionLoading(false);
          setActiveSessionId(null);
          setHostError(new Error(t('errors.hookSessionGone')));
          return;
        }
        acceptLoadedDetail(detail);
        if (detail.session.providerId && detail.session.modelId) {
          setSelectedProviderId(detail.session.providerId);
          setSelectedModelId(detail.session.modelId);
        }
        if (initialQueueSeq !== queueSnapshotSeqRef.current.get(targetSessionId)) {
          void refreshQueueSnapshot(targetSessionId);
        }
        setSessionLoading(false);
        if (notifiedSessionIdRef.current === targetSessionId) {
          notifiedSessionIdRef.current = null;
          const nextPid = detail.session.projectId ?? null;
          persistActiveProjectId(nextPid);
          setActiveProjectId(nextPid);
        } else {
          setActiveProjectId((prev) => {
            const nextPid = prev ?? detail.session.projectId ?? null;
            if (prev === null && detail.session.projectId) {
              persistActiveProjectId(detail.session.projectId);
            }
            return nextPid;
          });
        }
        const currentDraftOnLoad =
          sessionDraftsRef.current[targetSessionId] ?? getLiveSessionDraftSnapshot(targetSessionId);
        const expectedReqIdOnLoad = getPendingInitialDraftRequestId(targetSessionId);
        const acceptedOnLoad = hasAcceptedInitialTurnInDetail(detail, expectedReqIdOnLoad);
        const reconciledOnLoad = reconcilePendingInitialDraft(
          targetSessionId,
          currentDraftOnLoad,
          acceptedOnLoad,
          acceptedOnLoad ? expectedReqIdOnLoad : null,
        );
        if (reconciledOnLoad.cleared) {
          sessionDraftsRef.current = { ...sessionDraftsRef.current, [targetSessionId]: '' };
          setSessionDrafts((prev) => ({ ...prev, [targetSessionId]: '' }));
        } else {
          setSessionDrafts((prev) =>
            prev[targetSessionId] !== undefined
              ? prev
              : { ...prev, [targetSessionId]: detail.session.draftText || '' },
          );
        }

        if (approvalsChanged) return;
        const res = await fetchPendingApprovals(targetSessionId);
        if (!isCurrent() || approvalsChanged || !res.supported) return;
        setPendingApprovals(prev => ({ ...prev, [targetSessionId]: res.requests }));
      })
      .catch((err) => {
        if (!isCurrent()) return;
        setSessionLoading(false);
        setHostError(err);
      });

    // 看门狗：极端情况下（事件滞后/渲染时序）详情迟迟不落，15 秒后重读一次；
    // 仍拿不到就退出加载态并报错，绝不让用户面对永久的「正在读取会话…」。
    const getSession = bridge.getSession.bind(bridge);
    const watchdog = window.setTimeout(() => {
      if (!isCurrent() || activeDetailRef.current?.session.id === targetSessionId) return;
      void getSession(targetSessionId)
        .then((detail) => {
          if (!isCurrent()) return;
          if (detail) {
            acceptLoadedDetail(detail);
            setSessionLoading(false);
            const currentDraftOnWatchdog =
              sessionDraftsRef.current[targetSessionId] ?? getLiveSessionDraftSnapshot(targetSessionId);
            const expectedReqIdOnWatchdog = getPendingInitialDraftRequestId(targetSessionId);
            const acceptedOnWatchdog = hasAcceptedInitialTurnInDetail(
              detail,
              expectedReqIdOnWatchdog,
            );
            const reconciledOnWatchdog = reconcilePendingInitialDraft(
              targetSessionId,
              currentDraftOnWatchdog,
              acceptedOnWatchdog,
              acceptedOnWatchdog ? expectedReqIdOnWatchdog : null,
            );
            if (reconciledOnWatchdog.cleared) {
              sessionDraftsRef.current = { ...sessionDraftsRef.current, [targetSessionId]: '' };
              setSessionDrafts((prev) => ({ ...prev, [targetSessionId]: '' }));
            }
          } else {
            activeSessionIdRef.current = null;
            releaseActiveInitialRecoveryClaim();
            setSessionLoading(false);
            setActiveSessionId(null);
            setHostError(new Error(t('errors.hookSessionGone')));
          }
        })
        .catch((err) => {
          if (!isCurrent()) return;
          setSessionLoading(false);
          setHostError(err);
        });
    }, 15_000);

    const batchBridge = bridge as typeof bridge & {
      onEventBatch?: (sessionId: string, listener: (events: RunEvent[]) => void) => () => void;
    };
    if (!batchBridge.onEventBatch && !bridge.subscribe) {
      return () => {
        cancelled = true;
        window.clearTimeout(watchdog);
      };
    }

    let runStatusRevision = 0;
    let refreshRevision = 0;
    const handleRunEvent = (event: RunEvent) => {
      if (event.type === 'session.status' || event.type.startsWith('turn.')) runStatusRevision += 1;
      if (event.type === 'session.goal_changed' || event.type === 'session.orchestrator_changed') {
        modeGoalSeqRef.current.set(targetSessionId, (modeGoalSeqRef.current.get(targetSessionId) ?? 0) + 1);
      }

      if (event.type === 'turn.started') {
        recordAcceptedSendRequestId(targetSessionId, event.payload.requestId ?? null);
        const currentDraftOnTurnStart =
          sessionDraftsRef.current[targetSessionId] ?? getLiveSessionDraftSnapshot(targetSessionId);
        const reconciledOnTurnStart = reconcilePendingInitialDraft(
          targetSessionId,
          currentDraftOnTurnStart,
          true,
          event.payload.requestId ?? null,
        );
        if (reconciledOnTurnStart.cleared) {
          sessionDraftsRef.current = { ...sessionDraftsRef.current, [targetSessionId]: '' };
          setSessionDrafts((prev) => ({ ...prev, [targetSessionId]: '' }));
        }
      }

      if (event.type === 'approval.requested' || event.type === 'approval.resolved') approvalsChanged = true;
      if (event.type === 'question.requested' || event.type === 'question.resolved') questionsChanged = true;
      if (event.type === 'approval.requested') {
        setPendingApprovals((prev) => {
          const list = prev[targetSessionId] ?? [];
          if (list.some((r) => r.id === event.payload.request.id)) return prev;
          return { ...prev, [targetSessionId]: [...list, event.payload.request] };
        });
      } else if (event.type === 'approval.resolved') {
        const resolvedId = event.payload.audit.approvalId;
        setPendingApprovals((prev) => ({
          ...prev,
          [targetSessionId]: (prev[targetSessionId] ?? []).filter((r) => r.id !== resolvedId),
        }));
      } else if (event.type === 'vault.requested' && event.sessionId === targetSessionId) {
        const request = event.payload.request;
        if (request.windowId === 'main' && request.sessionId === targetSessionId) {
          vaultChanged = true;
          setPendingVaultRequests(prev => ({ ...prev, [targetSessionId]: [...(prev[targetSessionId] ?? []).filter(r => r.id !== request.id), request] }));
        }
      } else if (event.type === 'vault.resolved' && event.sessionId === targetSessionId) {
        vaultChanged = true;
        setPendingVaultRequests(prev => ({ ...prev,
          [targetSessionId]: prev[targetSessionId]?.filter(r => r.id !== event.payload.requestId) ?? [] }));
      } else if (event.type === 'question.requested') {
        setPendingQuestions((prev) => {
          const list = prev[targetSessionId] ?? [];
          if (list.some((r) => r.id === event.payload.request.id)) return prev;
          return { ...prev, [targetSessionId]: [...list, event.payload.request] };
        });
      } else if (event.type === 'question.resolved') {
        const resolvedId = event.payload.requestId;
        setPendingQuestions((prev) => ({
          ...prev,
          [targetSessionId]: (prev[targetSessionId] ?? []).filter((r) => r.id !== resolvedId),
        }));
      } else if (event.type === 'queue.failed') {
        setHostError(new Error(describeQueueFailure(event.payload)));
      } else if (event.type === 'session.plan_team_changed' && event.payload.error) {
        setHostError(new Error(event.payload.error));
      } else if (event.type === 'session.orchestration_start_failed') {
        reportHandoffFailure(event.payload.error);
      }
      if (isQueueSnapshotEvent(event)) void refreshQueueSnapshot(targetSessionId);

      if (event.type === 'session.goal_changed') {
        setSessions((prev) =>
          prev.map((item) => (item.id === targetSessionId ? { ...item, workMode: event.payload.workMode } : item)),
        );
      } else if (event.type === 'session.status') {
        const nextStatus = event.payload.status;
        const nextActiveTurnId =
          nextStatus === 'running' || nextStatus === 'waitingApproval'
            ? (event.turnId ?? null)
            : null;
        setSessions((prev) =>
          prev.map((item) =>
            item.id === targetSessionId &&
            (item.status !== nextStatus || item.activeTurnId !== nextActiveTurnId)
              ? { ...item, status: nextStatus, activeTurnId: nextActiveTurnId }
              : item,
          ),
        );
      } else if (event.type === 'turn.started') {
        setSessions((prev) =>
          prev.map((item) =>
            item.id === targetSessionId &&
            (item.status !== 'running' || item.activeTurnId !== event.payload.turn.id)
              ? { ...item, status: 'running', activeTurnId: event.payload.turn.id }
              : item,
          ),
        );
      }

      if (event.type === 'turn.completed') {
        // 外部服务器在每轮准备工具时连接，连上后提示词命令才出现：轮次结束刷新一次斜杠命令列表
        void refreshSlashCommandsRef.current();
      }

      if (
        event.type === 'turn.completed' &&
        targetSessionId === activeSessionIdRef.current &&
        bridge.memoryTakePromotionNotice
      ) {
        void bridge
          .memoryTakePromotionNotice({
            projectId: activeDetailRef.current?.session.projectId ?? null,
          })
          .then((notice) => {
            if (!cancelled && notice.newCount > 0) setPromotionNotice(notice.newCount);
          })
          .catch(() => {
            // 提示失败不打扰用户：候选仍可在记忆设置页看到
          });
      }

      if (
        event.type === 'usage.recorded' ||
        event.type === 'turn.completed' ||
        event.type === 'turn.stopped' ||
        event.type === 'turn.failed'
      ) {
        const refreshAtStart = ++refreshRevision;
        if (bridge.getUsage) {
          void bridge
            .getUsage(targetSessionId)
            .then((usage) => {
              if (isCurrent() && refreshAtStart === refreshRevision) {
                applyDetailFor(targetSessionId, (prev) => ({ ...prev, usage }));
              }
            })
            .catch(() => {
              // 忽略瞬时用量刷新失败
            });
        }
        if (bridge.listSessions) {
          const requestedAt = runStatusRevision;
          void bridge
            .listSessions(null)
            .then((list) => {
              if (isCurrent() && refreshAtStart === refreshRevision && requestedAt === runStatusRevision) setSessions(list);
            })
            .catch(() => {
              // 会话列表刷新失败保留现有侧栏状态
            });
        }
        // 待办/目标由模型工具写入，不逐条推事件：轮次结束后重读详情，
        // 否则胶囊会一直显示旧的待办（真机验收发现的缺口）。
        if (bridge.getSession) {
          const seqAtStart = modeGoalSeqRef.current.get(targetSessionId) ?? 0;
          // 3.0-SWM-4：在途重读期间若已有新一轮开始/状态变更，这份回执里的 turns/todos 已经过期，
          // 照单写回会把刚推来的新一轮从列表里回滚掉（合批后这种交错更容易发生）。
          const runStatusAtStart = runStatusRevision;
          void bridge
            .getSession(targetSessionId)
            .then((detail) => {
              if (!isCurrent() || refreshAtStart !== refreshRevision || !detail) return;
              applyDetailFor(targetSessionId, (prev) => ({
                ...prev,
                ...(runStatusRevision === runStatusAtStart
                  ? { todos: detail.todos, turns: detail.turns }
                  : {}),
                // 若在途刷新期间已收到宿主新推的 session.goal_changed / orchestrator_changed，
                // 保留更新后的 goal 与 workMode，禁止旧详情回执回卷状态。
                ...((modeGoalSeqRef.current.get(targetSessionId) ?? 0) === seqAtStart
                  ? {
                    goal: detail.goal,
                    session: { ...prev.session, workMode: detail.session.workMode },
                  }
                  : {}),
              }));
            })
            .catch(() => {
              // 详情刷新失败保留实时事件累积的状态
            });
        }
      }
    };

    /**
     * 3.0-SWM-2：优先走批量事件通道（宿主按帧合批、一次 IPC 直通），
     * 桥未升级时退回逐条订阅——两条通道语义等价，不会断流。
     *
     * 批内严格按到达序逐条应用：所有状态写入都是函数式 updater，批内叠加安全。
     */
    const handleBatch = (events: RunEvent[]) => {
      if (!isCurrent()) return;
      const ownEvents = events.filter((event) => event.sessionId === targetSessionId);
      if (!ownEvents.length) return;
      applyDetailFor(targetSessionId, (detail) => applyRunEventsToDetail(detail, ownEvents));
      for (const event of ownEvents) handleRunEvent(event);
    };
    const unsubscribe = batchBridge.onEventBatch
      ? batchBridge.onEventBatch(targetSessionId, handleBatch)
      : bridge.subscribe?.(targetSessionId, (event) => handleBatch([event]));

    return () => {
      cancelled = true;
      window.clearTimeout(watchdog);
      setSessionLoading(false);
      unsubscribe?.();
    };
  }, [activeSessionId, sessionLoadNonce, applyDetailFor, refreshQueueSnapshot]);

  return {
    refreshProvidersAndModels,
    bootHydrated, settingsHydrated, bootArchivedCount, bootDeletedCount,
  };
}

export function useSessionOrganization(
  windowState: ReturnType<typeof useWindowState>,
  sessionState: ReturnType<typeof useSessionState>,
  modelState: ReturnType<typeof useComposerModel>,
  collaborationState: ReturnType<typeof useCollaborationState>,
  drafts: ReturnType<typeof useComposerDrafts>,
) {
  const { settings, appInfo, setSettingsOpen, setFindOpen, setLeftOverlayOpen, mainStage, setMainStage, workbenchFullscreen } = windowState;
  const {
    appInstanceTokenRef, setHostError, setProjects, projects, setActiveProjectId,
    activeProjectId, setSessions, sessions, sessionsRef, setSections, sections,
    setDeleteTarget, deleteTarget, setDeleteSectionTarget, deleteSectionTarget,
    setRemoveProjectTarget, removeProjectTarget, setOrgBusy, activeSessionId,
    setActiveSessionId, setActiveDetail, activeDetailRef, setSessionLoading,
    setSessionLoadNonce, toast, activeSessionIdRef, appMountedRef, notifiedSessionIdRef,
    activeSession,
  } = sessionState;
  const {
    setNewSessionPermission, newSessionPermission, setNewSessionWorkMode,
    setNewSessionGoalEnabled, newSessionComposerHandleRef,
  } = modelState;
  const {
    setOpenHandoffs, setPromotionNotice, setSkippedHandoffIds, claimingHandoffId,
    setClaimingHandoffId, setHandoffNotice,
  } = collaborationState;
  const {
    releaseActiveInitialRecoveryClaim, newSessionDraftTouchedRef,
    newSessionDraftPendingFlushRef, newSessionDraftRef, setNewSessionDraft,
    releaseActiveNewSessionClaims, liveNewSessionDraftAttachmentPathsRef,
    activeNewSessionRecoveryClaimRef, activeNewSessionDraftAttClaimRef,
  } = drafts;

  const handleSelectProject = async (projectId: string | null) => {
    try {
      const bridge = requireBridge();
      const res = await bridge.selectProject(projectId);
      if (!appMountedRef.current) return;
      const nextProjectId = res.activeProject?.id ?? null;
      persistActiveProjectId(nextProjectId);
      setActiveProjectId(nextProjectId);
      if (activeSessionIdRef.current !== null) {
        const currentProjectId =
          activeDetailRef.current?.session.projectId ??
          sessionsRef.current.find((s) => s.id === activeSessionIdRef.current)?.projectId ??
          null;
        if (currentProjectId !== nextProjectId) {
          activeSessionIdRef.current = null;
          releaseActiveInitialRecoveryClaim();
          setActiveSessionId(null);
          setActiveDetail(null);
          setSessionLoading(false);
          void layoutPatchMain({ sessionId: null, open: false, fullscreen: false }).catch(() => {});
        }
      }
    } catch (err) {
      if (appMountedRef.current) setHostError(err);
    }
  };

  const handleCreateProject = async (name: string, rootPath: string) => {
    const bridge = requireBridge();
    const created = await bridge.createProject({ name, rootPath });
    const list = await bridge.listProjects();
    setProjects(list);
    await bridge.selectProject(created.id);
    persistActiveProjectId(created.id);
    setActiveProjectId(created.id);
    activeSessionIdRef.current = null;
    releaseActiveInitialRecoveryClaim();
    setActiveSessionId(null);
    setActiveDetail(null);
    void layoutPatchMain({ sessionId: null, open: false, fullscreen: false }).catch(() => {});
  };

  const handleNewSession = (projectId?: string | null) => {
    setMainStage('workspace');
    activeSessionIdRef.current = null;
    releaseActiveInitialRecoveryClaim();
    if (projectId !== undefined) {
      const normalizedProjectId = projectId && projectId.trim().length > 0 ? projectId.trim() : null;
      persistActiveProjectId(normalizedProjectId);
      setActiveProjectId(normalizedProjectId);
    }
    setActiveSessionId(null);
    setActiveDetail(null);
    void layoutPatchMain({ sessionId: null, open: false, fullscreen: false }).catch(() => {});
    setHostError(null);
    setSkippedHandoffIds([]);
    setHandoffNotice(null);
    setNewSessionPermission(resolveInitialPermissionMode(settings));
    setNewSessionWorkMode('chat');
    setNewSessionGoalEnabled(false);
  };

  const refreshOpenHandoffs = useCallback(async (projectId: string | null) => {
    const res = await memoryListHandoffs({ projectId, state: 'open' });
    if (res.ok) {
      setOpenHandoffs(res.items);
    }
  }, []);

  useEffect(() => {
    if (activeSessionId !== null) {
      // 离开新建会话页进入具体会话后，清空本次访问态收起记录，下次新建会话可再次看到待接续交接单。
      setSkippedHandoffIds([]);
      setHandoffNotice(null);
      return undefined;
    }
    void refreshOpenHandoffs(activeProjectId);
    return memorySubscribe((event) => {
      if (event.type === 'handoff.changed') {
        void refreshOpenHandoffs(activeProjectId);
      }
    });
  }, [activeSessionId, activeProjectId, refreshOpenHandoffs]);

  const handlePeekHandoff = useCallback(async (handoffId: string): Promise<SessionHandoff | null> => {
    const res = await memoryPeekHandoff({ id: handoffId });
    return res.data;
  }, []);

  const handleSkipHandoff = useCallback((handoffId: string) => {
    setSkippedHandoffIds((prev) => (prev.includes(handoffId) ? prev : [...prev, handoffId]));
  }, []);

  const handleClaimHandoff = useCallback(
    async (handoff: SessionHandoff) => {
      if (claimingHandoffId) return;
      setClaimingHandoffId(handoff.id);
      setHandoffNotice(null);
      try {
        const bridge = requireBridge();
        const targetProjectId = handoff.projectId ?? activeProjectId;
        const targetProject = projects.find((p) => p.id === targetProjectId) ?? null;
        const workspaceRoot =
          targetProject?.rootPath ??
          appInfo?.defaultWorkspaceDir ??
          appInfo?.defaultWorkspace ??
          '';
        if (!workspaceRoot) {
          setHandoffNotice(t('errors.hookHandoffWorkspaceMissing'));
          return;
        }
        const flow = await executeClaimHandoffFlow({
          handoff,
          createSession: () =>
            bridge.createSession({
              projectId: targetProject?.id ?? null,
              title: handoff.title.slice(0, 60) || t('errors.hookHandoffSession'),
              workspaceRoot,
              permissionMode: newSessionPermission,
              workMode: 'chat',
            }),
          claimHandoff: (input) => memoryClaimHandoff(input),
          cleanupSession: async (sessionId) => {
            await bridge.deleteSession({ sessionId, permanent: true });
          },
        });
        if (!flow.ok || !flow.session) {
          setHandoffNotice(flow.reason ?? t('errors.hookHandoffAlreadyClaimed'));
          await refreshOpenHandoffs(activeProjectId);
          return;
        }
        const createdSession = flow.session;
        setOpenHandoffs((prev) => prev.filter((item) => item.id !== handoff.id));
        newSessionDraftTouchedRef.current = true;
        newSessionDraftPendingFlushRef.current = false;
        newSessionDraftRef.current = '';
        setLiveFullNewSessionDraftSnapshot('');
        setLiveNewSessionDraftSnapshot('');
        setNewSessionDraft('');
        saveNewSessionDraft('');
        releaseActiveNewSessionClaims();
        liveNewSessionDraftAttachmentPathsRef.current = [];
        clearLiveMountedNewSessionAttachments(appInstanceTokenRef.current);
        clearLivePendingNewSessionDraftAttachments();
        if (!appMountedRef.current) return;
        const claimedProjectId = createdSession.projectId ?? null;
        persistActiveProjectId(claimedProjectId);
        setActiveProjectId(claimedProjectId);
        activeSessionIdRef.current = createdSession.id;
        setActiveSessionId(createdSession.id);
        setActiveDetail(createEmptyDetail(createdSession));
        setSessionLoading(false);
        void layoutPatchMain({ sessionId: createdSession.id }).catch(() => {});
        try {
          const list = await bridge.listSessions(null);
          if (activeSessionIdRef.current === createdSession.id) {
            setSessions(list);
          }
        } catch {
          // 会话列表刷新失败不影响进入新会话
        }
        toast?.show({ tone: 'success', message: t('errors.hookHandoffClaimed', { title: handoff.title }) });
      } catch (err) {
        setHandoffNotice(formatErrorMessage(err).message);
      } finally {
        setClaimingHandoffId(null);
      }
    },
    [
      claimingHandoffId,
      activeProjectId,
      projects,
      appInfo,
      newSessionPermission,
      refreshOpenHandoffs,
      toast,
    ],
  );

  const clearActiveSessionSelection = useCallback(() => {
    activeSessionIdRef.current = null;
    releaseActiveInitialRecoveryClaim();
    setActiveSessionId(null);
    setActiveDetail(null);
    setSessionLoading(false);
    void layoutPatchMain({ sessionId: null, open: false, fullscreen: false }).catch(() => {});
  }, [setActiveSessionId]);

  const handleSelectSession = (sessionId: string) => {
    setMainStage('workspace');
    if (activeSessionIdRef.current === sessionId) {
      if (mainStage !== 'workspace' && workbenchFullscreen) {
        void layoutPatchMain({ fullscreen: false }).catch(setHostError);
      }
      // 即重复点选的是当前项，也恢复主进程布局里的实际会话身份；只同步身份，不重读详情或清空工作台。
      void layoutPatchMain({ sessionId }).catch(setHostError);
      setHostError(null);
      setPromotionNotice(null);
      const target = sessionsRef.current.find((s) => s.id === sessionId);
      if (target) {
        const targetProjectId = target.projectId ?? null;
        persistActiveProjectId(targetProjectId);
        setActiveProjectId(targetProjectId);
      }
      if (activeDetailRef.current?.session.id === sessionId) {
        setSessionLoading(false);
        return;
      }
      // 同一会话尚未载入详情（如上次 getSession 失败）：保留现有上下文并通过 nonce 触发重读，不落入永久加载态。
      setSessionLoading(true);
      setSessionLoadNonce((n) => n + 1);
      return;
    }
    if (activeSessionIdRef.current === null) {
      if (
        activeNewSessionRecoveryClaimRef.current === null &&
        activeNewSessionDraftAttClaimRef.current === null
      ) {
        const liveNewSessionAtts =
          newSessionComposerHandleRef.current?.getAttachmentPaths?.() ??
          liveNewSessionDraftAttachmentPathsRef.current;
        if (liveNewSessionAtts.length > 0 && !hasLivePendingNewSessionDraftAttachments()) {
          setLivePendingNewSessionDraftAttachments(
            liveNewSessionAtts,
            newSessionDraftRef.current,
          );
        }
      }
      liveNewSessionDraftAttachmentPathsRef.current = [];
      clearLiveMountedNewSessionAttachments(appInstanceTokenRef.current);
      releaseActiveNewSessionClaims();
    }
    releaseActiveInitialRecoveryClaim();
    activeSessionIdRef.current = sessionId;
    setActiveDetail(null);
    setSessionLoading(true);
    setActiveSessionId(sessionId);
    setPromotionNotice(null);
    // 切会话沿用既有行为：工作台收起（页签保留在布局里，下次打开仍在）。
    void layoutPatchMain({ sessionId, open: false, fullscreen: false }).catch(() => {});
    setHostError(null);

    const target = sessions.find((s) => s.id === sessionId);
    if (target) {
      const targetProjectId = target.projectId ?? null;
      persistActiveProjectId(targetProjectId);
      setActiveProjectId(targetProjectId);
    }
  };
  const scrollToActionOnNotifyRef = useRef<string | null>(null);
  const approvalAnchorRef = useRef<HTMLDivElement | null>(null);
  const handleSelectSessionRef = useRef(handleSelectSession);
  handleSelectSessionRef.current = handleSelectSession;
  const handleNewSessionRef = useRef(handleNewSession);
  handleNewSessionRef.current = handleNewSession;
  useEffect(() => {
    const bridge = getBridgeOrNull();
    if (!bridge?.onDesktopSessionAction) return;
    return bridge.onDesktopSessionAction((action) => {
      setSettingsOpen(false);
      setLeftOverlayOpen(false);
      setFindOpen(false);
      setDeleteTarget(null);
      setDeleteSectionTarget(null);
      setRemoveProjectTarget(null);
      setHostError(null);
      if (action.kind === 'new-session') {
        notifiedSessionIdRef.current = null;
        scrollToActionOnNotifyRef.current = null;
        handleNewSessionRef.current();
        return;
      }
      const { sessionId } = action;
      scrollToActionOnNotifyRef.current = sessionId;
      if (activeSessionIdRef.current === sessionId) {
        setMainStage('workspace');
        void layoutPatchMain({ sessionId, open: false, fullscreen: false }).catch(() => {});
        return;
      }
      notifiedSessionIdRef.current = sessionId;
      handleSelectSessionRef.current(sessionId);
    });
  }, []);

  // ---------------------------------------------------------------- 会话组织（v14）

  const refreshSessionListRevision = useRef(0);
  const refreshSessionList = useCallback(async () => {
    const revision = ++refreshSessionListRevision.current;
    const list = await requireBridge().listSessions(null);
    if (!appMountedRef.current || refreshSessionListRevision.current !== revision) return;
    setSessions(list);
    const activeId = activeSessionIdRef.current;
    if (activeId) {
      const matched = list.find((s) => s.id === activeId);
      if (matched) {
        setActiveDetail((prev) => {
          if (!prev || prev.session.id !== matched.id) return prev;
          const { title, archivedAt, deletedAt, pinnedAt, starredAt, sectionId } = matched;
          const next = { ...prev, session: { ...prev.session, title, archivedAt, deletedAt, pinnedAt, starredAt, sectionId } };
          activeDetailRef.current = next;
          return next;
        });
      }
    }
    return list;
  }, [activeDetailRef, activeSessionIdRef, appMountedRef, setActiveDetail, setSessions]);

  useEffect(() => getBridgeOrNull()?.onSessionListChanged?.(() => {
    const activeId = activeSessionIdRef.current;
    void refreshSessionList().then(async (list) => {
      if (!list || !activeId || activeSessionIdRef.current !== activeId || list.some((session) => session.id === activeId)) return;
      const detail = await requireBridge().getSession(activeId);
      if (appMountedRef.current && activeSessionIdRef.current === activeId &&
        (!detail || detail.session.archivedAt || detail.session.deletedAt)) {
        clearActiveSessionSelection();
      }
    }).catch(setHostError);
  }), [activeSessionIdRef, appMountedRef, refreshSessionList, clearActiveSessionSelection, setHostError]);

  const refreshSectionList = async () => {
    const list = await requireBridge().listSessionSections(null);
    setSections(list);
  };

  /** 组织动作统一反馈：失败只 toast 不炸界面；成功可带一句确认。 */
  const runOrgAction = async (
    failLabel: string,
    fn: () => Promise<void>,
    successMessage?: string,
  ) => {
    setOrgBusy(true);
    try {
      await fn();
      if (successMessage) toast?.show({ tone: 'success', message: successMessage });
    } catch (err) {
      toast?.show({
        tone: 'error',
        message: t('errors.hookOrganizationActionFailed', { action: failLabel, detail: formatErrorMessage(err).message }),
      });
    } finally {
      setOrgBusy(false);
    }
  };

  const batchSetArchived = async (sessionIds: string[], archived: boolean, skipPinned?: boolean, single = false) => {
    if (sessionIds.length === 0) return null;
    let outcome: BatchSetSessionArchivedResult | null = null;
    const label = (value: boolean) => value ? t('errors.hookBatchArchiveSession') : t('errors.hookBatchUnarchiveSession');
    const clearArchivedSelection = (result: BatchSetSessionArchivedResult) => {
      const activeId = activeSessionIdRef.current;
      if (result.archived && activeId && result.updatedIds.includes(activeId)) clearActiveSessionSelection();
    };
    await runOrgAction(label(archived), async () => {
      const batch = requireBridge().batchSetSessionArchived;
      if (!batch) throw new Error(label(archived));
      const CHUNK_SIZE = 200;
      const uniqueIds = Array.from(new Set(sessionIds));
      const undoChunks: Array<{ ids: string[]; undoToken: string }> = [];
      const aggregated: BatchSetSessionArchivedResult = {
        archived,
        updatedIds: [],
        skippedRunningIds: [],
        skippedMissingIds: [],
        failedIds: [],
      };
      for (let offset = 0; offset < uniqueIds.length; offset += CHUNK_SIZE) {
        const chunk = uniqueIds.slice(offset, offset + CHUNK_SIZE);
        try {
          const partial = await batch({ sessionIds: chunk, archived, ...(skipPinned ? { skipPinned } : {}) });
          aggregated.updatedIds.push(...partial.updatedIds);
          aggregated.skippedRunningIds.push(...partial.skippedRunningIds);
          aggregated.skippedMissingIds.push(...partial.skippedMissingIds);
          aggregated.failedIds.push(...partial.failedIds);
          if (partial.updatedIds.length > 0 && partial.undoToken) {
            undoChunks.push({ ids: partial.updatedIds, undoToken: partial.undoToken });
          }
        } catch {
          // 后续分片抛错时不吞掉前片已提交结果：记入 failedIds，仍刷新列表并为已成功分片保留撤销入口。
          aggregated.failedIds.push(...chunk);
        }
      }
      if (undoChunks.length === 1) aggregated.undoToken = undoChunks[0]!.undoToken;
      outcome = aggregated;
      clearArchivedSelection(aggregated);
      const count = aggregated.updatedIds.length;
      const skipped = aggregated.skippedRunningIds.length;
      if (count > 0) {
        toast?.show({
          tone: 'success',
          durationMs: 8_000,
          message: single
            ? t(archived ? 'errors.hookSessionArchived' : 'errors.hookSessionUnarchived')
            : archived
              ? t(skipped ? 'errors.hookBatchSessionArchivedWithSkipped' : 'errors.hookBatchSessionArchived', { count, skipped })
              : t('errors.hookBatchSessionUnarchived', { count }),
          action: undoChunks.length > 0 ? {
            label: t('workbench.sidebarBulkUndo'),
            onSelect: () => void runOrgAction(label(!archived), async () => {
              let restoredCount = 0;
              let undoFailed = false;
              for (const chunk of undoChunks) {
                try {
                  const restored = await batch({ sessionIds: chunk.ids, archived: !archived, undoToken: chunk.undoToken });
                  clearArchivedSelection(restored);
                  restoredCount += restored.updatedIds.length;
                  if (restored.failedIds.length > 0) undoFailed = true;
                } catch {
                  undoFailed = true;
                }
              }
              if (restoredCount > 0) {
                toast?.show({ tone: 'success', message: t(archived ? 'errors.hookBatchArchiveUndone' : 'errors.hookBatchUnarchiveUndone', { count: restoredCount }) });
              }
              if (restoredCount < count) {
                toast?.show({ tone: undoFailed ? 'error' : 'info', message: t('errors.hookArchiveUndoSkipped', { count: count - restoredCount }) });
              }
              await refreshSessionList();
            }),
          } : undefined,
        });
      } else if (skipped > 0) {
        toast?.show({ tone: 'info', message: t('errors.hookBatchSessionAllRunningSkipped', { skipped }) });
      }
      if (aggregated.failedIds.length > 0) {
        toast?.show({ tone: 'error', message: t('errors.hookBatchArchiveFailedCount', { count: aggregated.failedIds.length }) });
      }
      await refreshSessionList();
    });
    return outcome;
  };

  /**
   * 批量软删（移入废纸篓）：单批最多 200 条自动分片，清出主选区并弹 8 秒撤销 Toast。
   * 撤销按原分片的 undoToken 精确还原，避免把用户后续再次删除的会话误捞回来。
   */
  const batchSoftDelete = async (sessionIds: string[]) => {
    if (sessionIds.length === 0) return null;
    let outcome: BatchSoftDeleteSessionsResult | null = null;
    const clearDeletedSelection = (updatedIds: readonly string[]) => {
      const activeId = activeSessionIdRef.current;
      if (activeId && updatedIds.includes(activeId)) clearActiveSessionSelection();
    };
    await runOrgAction(t('errors.hookBatchDeleteSession'), async () => {
      const bridge = requireBridge();
      const batchDelete = bridge.batchSoftDeleteSessions;
      const batchRestore = bridge.batchRestoreSessions;
      const CHUNK_SIZE = 200;
      const uniqueIds = Array.from(new Set(sessionIds));
      const undoChunks: Array<{ ids: string[]; undoToken?: string }> = [];
      const aggregated: BatchSoftDeleteSessionsResult = {
        updatedIds: [],
        skippedRunningIds: [],
        skippedMissingIds: [],
        failedIds: [],
      };
      if (batchDelete) {
        for (let offset = 0; offset < uniqueIds.length; offset += CHUNK_SIZE) {
          const chunk = uniqueIds.slice(offset, offset + CHUNK_SIZE);
          try {
            const partial = await batchDelete({ sessionIds: chunk });
            aggregated.updatedIds.push(...partial.updatedIds);
            aggregated.skippedRunningIds.push(...partial.skippedRunningIds);
            aggregated.skippedMissingIds.push(...partial.skippedMissingIds);
            aggregated.failedIds.push(...partial.failedIds);
            if (partial.updatedIds.length > 0 && partial.undoToken) {
              undoChunks.push({ ids: partial.updatedIds, undoToken: partial.undoToken });
            }
          } catch {
            aggregated.failedIds.push(...chunk);
          }
        }
      } else {
        for (const id of uniqueIds) {
          try {
            const res = await bridge.deleteSession({ sessionId: id, permanent: false });
            if (res.deleted) aggregated.updatedIds.push(id);
            else aggregated.skippedMissingIds.push(id);
          } catch {
            aggregated.failedIds.push(id);
          }
        }
        if (aggregated.updatedIds.length > 0) {
          undoChunks.push({ ids: [...aggregated.updatedIds] });
        }
      }
      if (undoChunks.length === 1 && undoChunks[0]?.undoToken) {
        aggregated.undoToken = undoChunks[0].undoToken;
      }
      outcome = aggregated;
      clearDeletedSelection(aggregated.updatedIds);
      const count = aggregated.updatedIds.length;
      const skipped = aggregated.skippedRunningIds.length;
      if (count > 0) {
        toast?.show({
          tone: 'success',
          durationMs: 8_000,
          message: skipped
            ? t('errors.hookBatchSessionDeletedWithSkipped', { count, skipped })
            : t('errors.hookBatchSessionDeleted', { count }),
          action: undoChunks.length > 0 ? {
            label: t('workbench.sidebarBulkUndo'),
            onSelect: () => void runOrgAction(t('errors.hookBatchRestoreSession'), async () => {
              let restoredCount = 0;
              let undoFailed = false;
              for (const chunk of undoChunks) {
                try {
                  if (batchRestore) {
                    const restored = await batchRestore({
                      sessionIds: chunk.ids,
                      ...(chunk.undoToken ? { undoToken: chunk.undoToken } : {}),
                    });
                    restoredCount += restored.updatedIds.length;
                    if (restored.failedIds.length > 0) undoFailed = true;
                  } else {
                    for (const id of chunk.ids) {
                      await bridge.restoreSession({ sessionId: id });
                      restoredCount += 1;
                    }
                  }
                } catch {
                  undoFailed = true;
                }
              }
              if (restoredCount > 0) {
                toast?.show({ tone: 'success', message: t('errors.hookBatchDeleteUndone', { count: restoredCount }) });
              }
              if (restoredCount < count) {
                toast?.show({ tone: undoFailed ? 'error' : 'info', message: t('errors.hookDeleteUndoSkipped', { count: count - restoredCount }) });
              }
              await refreshSessionList();
            }),
          } : undefined,
        });
      } else if (skipped > 0) {
        toast?.show({ tone: 'info', message: t('errors.hookBatchSessionDeleteAllRunningSkipped', { skipped }) });
      }
      if (aggregated.failedIds.length > 0) {
        toast?.show({ tone: 'error', message: t('errors.hookBatchDeleteFailedCount', { count: aggregated.failedIds.length }) });
      }
      await refreshSessionList();
    });
    return outcome;
  };

  /** 会话字段变更后同步列表与当前详情（标题、置顶、星标、分组都要即时反映）。 */
  const patchSessionInState = (updated: Session) => {
    if (!updated) return;
    setSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
    setActiveDetail((prev) => {
      if (!prev || prev.session.id !== updated.id) return prev;
      const next = { ...prev, session: { ...prev.session, ...updated } };
      activeDetailRef.current = next;
      return next;
    });
  };

  const orgActions: SidebarOrgActions = {
    renameSession: (sessionId, title) =>
      runOrgAction(t('errors.hookRenameSession'), async () => {
        const updated = await requireBridge().renameSession({ sessionId, title });
        patchSessionInState(updated);
      }),
    setPinned: (sessionId, pinned) =>
      runOrgAction(pinned ? t('errors.hookPinSession') : t('errors.hookUnpinSession'), async () => {
        const updated = await requireBridge().setSessionPinned({ sessionId, pinned });
        patchSessionInState(updated);
      }),
    setStarred: (sessionId, starred) =>
      runOrgAction(starred ? t('errors.hookStarSession') : t('errors.hookUnstarSession'), async () => {
        const updated = await requireBridge().setSessionStarred({ sessionId, starred });
        patchSessionInState(updated);
      }),
    setArchived: async (sessionId, archived) => {
      if (getBridgeOrNull()?.batchSetSessionArchived) {
        await batchSetArchived([sessionId], archived, undefined, true);
        return;
      }
      await runOrgAction(
        archived ? t('errors.hookArchiveSession') : t('errors.hookUnarchiveSession'),
        async () => {
          await requireBridge().setSessionArchived({ sessionId, archived });
          if (archived && activeSessionIdRef.current === sessionId) clearActiveSessionSelection();
          await refreshSessionList();
        },
        archived ? t('errors.hookSessionArchived') : t('errors.hookSessionUnarchived'),
      );
    },
    batchSetArchived,
    batchSoftDelete,
    moveToSection: (sessionId, sectionId) =>
      runOrgAction(t('errors.hookMoveSession'), async () => {
        const updated = await requireBridge().moveSessionToSection({ sessionId, sectionId });
        patchSessionInState(updated);
      }),
    restoreSession: (sessionId) =>
      runOrgAction(
        t('errors.hookRestoreSession'),
        async () => {
          await requireBridge().restoreSession({ sessionId });
          await refreshSessionList();
        },
        t('errors.hookSessionRestored'),
      ),
    listArchived: () => requireBridge().listArchivedSessions(null),
    listDeleted: () => requireBridge().listDeletedSessions(null),
    sections,
    requestDelete: (session) => setDeleteTarget(session),
    createSection: (name) =>
      runOrgAction(t('errors.hookCreateGroup'), async () => {
        await requireBridge().createSessionSection({ name, projectId: null });
        await refreshSectionList();
      }),
    renameSection: (sectionId, name) =>
      runOrgAction(t('errors.hookRenameGroup'), async () => {
        await requireBridge().renameSessionSection({ sectionId, name });
        await refreshSectionList();
      }),
    requestDeleteSection: (section) => setDeleteSectionTarget(section),
    renameProject: (projectId, name) =>
      runOrgAction(t('errors.hookRenameProject'), async () => {
        const updated = await requireBridge().renameProject({ projectId, name });
        setProjects((prev) => prev.map((p) => (p.id === updated.id ? updated : p)));
        await refreshSessionList();
      }),
    requestRemoveProject: (project) => setRemoveProjectTarget(project),
    copy: async (text, label) => {
      const ok = await copyTextToClipboard(text);
      if (ok) toast?.show({ tone: 'success', message: label });
      else toast?.show({ tone: 'error', message: t('errors.hookClipboardUnavailable') });
    },
  };

  const handleConfirmDeleteSession = async (permanent: boolean) => {
    const target = deleteTarget;
    if (!target) return;
    await runOrgAction(
      permanent ? t('errors.hookPermanentlyDeleteSession') : t('errors.hookDeleteSession'),
      async () => {
        await requireBridge().deleteSession({ sessionId: target.id, permanent });
        setDeleteTarget(null);
        if (activeSessionIdRef.current === target.id) {
          clearActiveSessionSelection();
        }
        await refreshSessionList();
      },
      permanent ? t('errors.hookSessionPermanentlyDeleted') : t('errors.hookSessionDeleted'),
    );
  };

  const handleConfirmDeleteSection = async () => {
    const target = deleteSectionTarget;
    if (!target) return;
    await runOrgAction(
      t('errors.hookDeleteGroup'),
      async () => {
        await requireBridge().deleteSessionSection({ sectionId: target.id });
        setDeleteSectionTarget(null);
        await Promise.all([refreshSectionList(), refreshSessionList()]);
      },
      t('errors.hookGroupDeleted'),
    );
  };

  const handleConfirmRemoveProject = async () => {
    const target = removeProjectTarget;
    if (!target) return;
    await runOrgAction(
      t('errors.hookRemoveProject'),
      async () => {
        await requireBridge().removeProject({ projectId: target.id });
        setRemoveProjectTarget(null);
        const list = await requireBridge().listProjects();
        setProjects(list);
        if (activeProjectId === target.id) {
          persistActiveProjectId(null);
          setActiveProjectId(null);
        }
        await refreshSessionList();
      },
      t('errors.hookProjectRemoved'),
    );
  };
  const activeProject = useMemo(
    () =>
      activeSession?.projectId
        ? projects.find((p) => p.id === activeSession.projectId) ?? null
        : null,
    [activeSession, projects],
  );
  /**
   * 分叉来源（A-4）：父会话还在当前列表里才显示，找不到就不伪造。
   * 后端 parentSessionId 一直完整，此前渲染层从没消费过。
   */
  const untitledSession = t('errors.hookUntitledSession');
  const derivedFromParent = useMemo(() => {
    const parentId = activeSession?.parentSessionId;
    if (!parentId) return null;
    const parent = sessions.find((item) => item.id === parentId);
    return parent ? { id: parent.id, title: parent.title || untitledSession } : null;
  }, [activeSession?.parentSessionId, sessions, untitledSession]);

  return {
    handleSelectProject, handleCreateProject, handleNewSession, handlePeekHandoff,
    handleSkipHandoff, handleClaimHandoff, handleSelectSession, scrollToActionOnNotifyRef,
    approvalAnchorRef, refreshSessionList, orgActions, handleConfirmDeleteSession,
    handleConfirmDeleteSection, handleConfirmRemoveProject, activeProject, derivedFromParent,
  };
}
