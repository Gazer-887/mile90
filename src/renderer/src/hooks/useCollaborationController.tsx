import { findExistingSubagentTab, resolveSubagentRunForTab } from '@renderer/utils/recovery-semantics';
import { t } from '@shared/i18n';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  CollaborationSelection,
  FileChange,
  SessionHandoff,
  SubagentPendingApproval,
  SubagentProfile,
  SubagentRunRecord,
} from '@shared/contracts';
import { getBridgeOrNull } from '@renderer/services/host-bridge';
import { SubagentSessionTabView } from '@renderer/components/chat/SubagentSessionTabView';
import {
  mergeSubagentsToTeam as mergeSubagentsToTeamAction,
  respondSubagentApproval as respondSubagentApprovalAction,
  stopSubagentRun as stopSubagentRunAction,
  useSubagentProfiles,
  useSubagentSessionState,
} from '@renderer/components/chat/subagent-store';
import { TeamBoardView } from '@renderer/components/team/TeamBoardView';
import { TeamReducedMotionProvider } from '@renderer/components/team/team-motion';
import {
  createTeam as createTeamAction,
  disbandTeam as disbandTeamAction,
  hasTeamHost,
  refreshTeam,
  resumeTeamAll as resumeTeamAllAction,
  setSystemMemberEnabled,
  setTeamReadonly as setTeamReadonlyAction,
  stopTeamAll as stopTeamAllAction,
  useTeamSnapshot,
} from '@renderer/components/team/team-store';
import type { WorkbenchTabState } from '@shared/workbench-window';
import {
  addTab as layoutAddTab,
  focusWindow as layoutFocusWindow,
  patchMain as layoutPatchMain,
  selectTab as layoutSelectTab,
} from '@renderer/services/workbench-layout-client';
import type { useWorkbenchActions } from './useWorkbenchActions';
import { type useSessionState } from './useSessionController';
import { type useWindowState } from './useThemeAndWindowSync';

export function useCollaborationState(
  sessionState: ReturnType<typeof useSessionState>,
) {
  const { activeProjectId, activeSessionId, activeDetail, activeDetailRef, activeWorkspaceRoot, applyDetailFor, setHostError } = sessionState;

  const [collaborationDrafts, setCollaborationDrafts] = useState<
    Record<string, { id: string; selection: CollaborationSelection }>
  >(() => {
    try {
      return JSON.parse(localStorage.getItem('jiushililu.collaboration-drafts') ?? '{}') as Record<
        string, { id: string; selection: CollaborationSelection }
      >;
    } catch {
      return {};
    }
  });
  const activeCollaborationKey = activeSessionId ?? `new:${activeProjectId ?? 'global'}`;
  const setCollaborationDraft = (selection: CollaborationSelection | null, key = activeCollaborationKey) => {
    const draft = selection ? { id: crypto.randomUUID(), selection } : undefined;
    setCollaborationDrafts((prior) => {
      const next = { ...prior };
      if (prior[key]) {
        try { localStorage.removeItem(`jiushililu.collaboration-start:${prior[key].id}`); } catch { /* storage unavailable */ }
      }
      if (draft) next[key] = draft;
      else delete next[key];
      try { localStorage.setItem('jiushililu.collaboration-drafts', JSON.stringify(next)); } catch { /* keep active draft */ }
      return next;
    });
    return draft;
  };
  const selectSessionCollaboration = async (selection: CollaborationSelection | null, sessionId: string) => {
    const detail = activeDetailRef.current;
    if (detail?.session.id === sessionId && detail.pendingPlanTeam) {
      const clear = getBridgeOrNull()?.setPendingPlanTeam;
      try {
        if (!clear) throw new Error(t('errors.hookClearPlannedTeamUnavailable'));
        const pendingPlanTeam = await clear({ sessionId, draft: null });
        applyDetailFor(sessionId, (prev) => ({ ...prev, pendingPlanTeam }));
      } catch (err) {
        setHostError(err);
        return;
      }
    }
    setCollaborationDraft(selection, sessionId);
  };
  const [openHandoffs, setOpenHandoffs] = useState<SessionHandoff[]>([]);
  // 复盘自生长（M6-5）：新出现可升格经验时的一次性轻提示（每条经验只提醒一次，由宿主记账）。
  const [promotionNotice, setPromotionNotice] = useState<number | null>(null);
  const [skippedHandoffIds, setSkippedHandoffIds] = useState<string[]>([]);
  const [claimingHandoffId, setClaimingHandoffId] = useState<string | null>(null);
  const [handoffNotice, setHandoffNotice] = useState<string | null>(null);

  // ---- 团队（M4 切片 7）：快照按会话共享，动作全走 team-store ----
  // 为什么在 App 层挂一次：胶囊（会话头 + 侧边对话）与看板页签要读**同一份**快照，
  // 各挂各的会变成两份真相（胶囊说 4 人、看板说 3 人）。
  const teamSnapshot = useTeamSnapshot(activeSessionId);
  const teamHostAvailable = hasTeamHost();
  const [modelOptions, setModelOptions] = useState<ReadonlyArray<{ id: string; label: string }>>([]);

  // ---- G4 独立子代理（Tier 1 / Tier 2）：主会话隔离状态 + 工作区专员清单 ----
  const subagentSnapshot = useSubagentSessionState(activeSessionId);
  const { profiles: subagentProfiles, refresh: refreshSubagentProfiles } =
    useSubagentProfiles(activeWorkspaceRoot, activeDetail ? activeDetail.session.projectId : activeProjectId);
  const [stoppingSubagentRunId, setStoppingSubagentRunId] = useState<string | null>(null);

  return {
    collaborationDrafts, activeCollaborationKey, setCollaborationDraft, selectSessionCollaboration, setOpenHandoffs,
    openHandoffs, setPromotionNotice, promotionNotice, setSkippedHandoffIds,
    skippedHandoffIds, claimingHandoffId, setClaimingHandoffId, setHandoffNotice,
    handoffNotice, teamSnapshot, teamHostAvailable, setModelOptions, modelOptions,
    subagentSnapshot, refreshSubagentProfiles, subagentProfiles, setStoppingSubagentRunId,
    stoppingSubagentRunId,
  };
}

function SideSubagentSession({ parentId, render }: {
  parentId: string;
  render: (snapshot: ReturnType<typeof useSubagentSessionState>) => React.ReactNode;
}) {
  return render(useSubagentSessionState(parentId));
}

export function useCollaborationController(
  windowState: ReturnType<typeof useWindowState>,
  sessionState: ReturnType<typeof useSessionState>,
  collaborationState: ReturnType<typeof useCollaborationState>,
  workbench: ReturnType<typeof useWorkbenchActions>,
) {
  const { settings, workbenchOpen, workbenchTabsRef } = windowState;
  const { setHostError, activeSessionId, toast, activeWorkspaceRoot, activeSession } = sessionState;
  const {
    teamSnapshot, teamHostAvailable, setModelOptions, modelOptions, subagentSnapshot,
    refreshSubagentProfiles, setStoppingSubagentRunId, stoppingSubagentRunId,
  } = collaborationState;
  const { handleOpenTeamBoard, handleOpenFileDiff } = workbench;

  // ---- 团队动作（App 层统一持有：胶囊与看板都从这里拿，不各自碰 bridge） ----

  const teamIdOf = teamSnapshot.team?.id ?? null;

  /** 建队：成功后按 GenUI 先例自动开一次看板（用户刚做的事必须有可见结果）。 */
  const handleCreateTeam = useCallback(
    async (input?: string | { title?: string; templateId?: string | null }) => {
      if (!activeSessionId) return { ok: false, message: t('errors.hookNoActiveSession') };
      const title = typeof input === 'string' ? input : input?.title;
      const templateId = typeof input === 'string' ? undefined : input?.templateId;
      const trimmed = (title ?? '').trim();
      const result = await createTeamAction(activeSessionId, {
        title: trimmed.length > 0 ? trimmed : t('chat.defaultTeamName'),
        ...(templateId === undefined ? {} : { templateId }),
      });
      if (result.ok) handleOpenTeamBoard();
      return result;
    },
    [activeSessionId, handleOpenTeamBoard],
  );

  /**
   * 建队自动开看板只做一次。
   *
   * 为什么用 ref 而不是看「页签是否存在」：用户可能主动关掉看板页签（不看团队了），
   * 每来一条团队事件又把它弹出来会变成「关不掉的窗口」。只在**团队从无到有**的那一刻开。
   */
  const teamAutoOpenedRef = useRef<string | null>(null);
  useEffect(() => {
    const id = teamSnapshot.team?.id ?? null;
    if (!id) {
      teamAutoOpenedRef.current = null;
      return;
    }
    if (teamAutoOpenedRef.current === id) return;
    teamAutoOpenedRef.current = id;
    handleOpenTeamBoard();
  }, [teamSnapshot.team?.id, handleOpenTeamBoard]);

  const handleSetTeamReadonly = useCallback(
    (next: boolean) => {
      if (!activeSessionId || !teamIdOf) {
        return Promise.resolve({ ok: false, message: t('errors.hookNoTeam') });
      }
      return setTeamReadonlyAction(activeSessionId, teamIdOf, next);
    },
    [activeSessionId, teamIdOf],
  );

  const handleStopAllTeam = useCallback(() => {
    if (!activeSessionId || !teamIdOf) {
      return Promise.resolve({ ok: false, message: t('errors.hookNoTeam') });
    }
    return stopTeamAllAction(activeSessionId, teamIdOf);
  }, [activeSessionId, teamIdOf]);

  const handleResumeAllTeam = useCallback(() => {
    if (!activeSessionId || !teamIdOf) {
      return Promise.resolve({ ok: false, message: t('errors.hookNoTeam') });
    }
    return resumeTeamAllAction(activeSessionId, teamIdOf);
  }, [activeSessionId, teamIdOf]);

  const handleDisbandTeam = useCallback(() => {
    if (!activeSessionId || !teamIdOf) {
      return Promise.resolve({ ok: false, message: t('errors.hookNoTeam') });
    }
    return disbandTeamAction(activeSessionId, teamIdOf);
  }, [activeSessionId, teamIdOf]);

  /**
   * 系统成员开关（叙述者/监哨）。
   *
   * 内核是**进程级全局**开关，宿主没有「读回」通道（只有 set），
   * 所以界面保留一份本地真值用于渲染开关位置；set 失败就回滚 —— 不做假成功。
   */
  const [systemSwitches, setSystemSwitches] = useState<{
    narrator: boolean;
    monitor: boolean;
  } | null>(null);
  const handleToggleSystemMember = useCallback(
    (role: 'narrator' | 'monitor', enabled: boolean) => {
      if (!activeSessionId || !teamIdOf) return;
      setSystemSwitches((prev) => ({
        narrator: role === 'narrator' ? enabled : prev?.narrator ?? true,
        monitor: role === 'monitor' ? enabled : prev?.monitor ?? false,
      }));
      void setSystemMemberEnabled(activeSessionId, teamIdOf, role, enabled).then((result) => {
        if (!result.ok) {
          // 宿主拒绝/未接通道：把界面回滚到真实状态，别让用户以为已经改了。
          setSystemSwitches((prev) => ({
            narrator: role === 'narrator' ? !enabled : prev?.narrator ?? true,
            monitor: role === 'monitor' ? !enabled : prev?.monitor ?? false,
          }));
          setHostError(new Error(result.message));
        }
      });
    },
    [activeSessionId, teamIdOf],
  );

  /**
   * 团队模型清单：换模型菜单要用真实可选模型。
   * 宿主没给元数据时留空数组（菜单项据此禁用，而不是列一堆点了会失败的假选项）。
   */
  useEffect(() => {
    if (!teamHostAvailable) return undefined;
    let cancelled = false;
    const bridge = getBridgeOrNull();
    void (async () => {
      try {
        const list = await bridge?.listModelMetadata?.();
        if (cancelled || !Array.isArray(list)) return;
        setModelOptions(
          list
            .filter((item) => item.modelId)
            .map((item) => ({
              id: item.modelId,
              label: item.displayName || item.modelId,
            })),
        );
      } catch {
        // 取不到就保持空：菜单会禁用，不伪造候选。
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [teamHostAvailable]);

  /**
   * 侧边对话里的文件改动：浮层自己收起（含草稿/运行确认）后再执行这里，
   * 在右侧工作台打开该文件对应的「更改」页签。
   * 归属按 change.sessionId（侧边会话），不复用主会话的更改页签——
   * 那份列表按主会话 id 取，混进去会把侧边改动显示成主会话的。
   */
  const handleOpenSideFileChange = useCallback(
    (change: FileChange) => {
      handleOpenFileDiff(change, change.sessionId);
    },
    [handleOpenFileDiff],
  );

  /**
   * 团队页签的渲染体：由 App 提供给 RightWorkbench（页签容器归工作台，内容归外层）。
   *
   * 看板自带空态与组建入口，所以**没有队也能开**（`+` 页签菜单里随时可加）——
   * 这正是计划书要求的入口之二：无队时显示组建按钮 + 「正在留意团队出现」。
   */
  const renderTeamBoard = useCallback(
    () =>
      activeSession ? (
        <TeamReducedMotionProvider reducedMotion={settings.reducedMotion}>
          <TeamBoardView
            sessionId={activeSession.id}
            snapshot={teamSnapshot}
            modelOptions={modelOptions}
            onCreateTeam={handleCreateTeam}
            onToggleSystemMember={handleToggleSystemMember}
            systemSwitches={systemSwitches}
            permissionMode={activeSession.permissionMode}
          />
        </TeamReducedMotionProvider>
      ) : null,
    [
      activeSession,
      teamSnapshot,
      modelOptions,
      handleCreateTeam,
      handleToggleSystemMember,
      systemSwitches,
      settings.reducedMotion,
    ],
  );

  /** 团队用量：与 UsageBar 的 team prop 直接对接（不传 = 零回归）。 */
  const teamUsageForBar = useMemo(() => {
    if (!teamSnapshot.team || !teamSnapshot.status) return null;
    return {
      title: teamSnapshot.team.title,
      memberUsage: teamSnapshot.status.memberUsage,
      totalUsage: teamSnapshot.status.totalUsage,
    };
  }, [teamSnapshot.team, teamSnapshot.status]);

  const openingSubagentTabsRef = useRef(new Map<string, Promise<{ tabId: string; pane: WorkbenchTabState['pane'] } | null>>());

  const handleOpenSubagentSession = useCallback(
    (run: SubagentRunRecord) => {
      const existing = findExistingSubagentTab(workbenchTabsRef.current, run);
      const title = run.agentName || t('errors.hookSubagentSession');
      const ownerSessionId = run.parentSessionId || activeSessionId;
      if (existing) {
        if (existing.selectedSubagentRunId !== run.id) {
          void layoutAddTab({
            kind: 'subagent-session',
            pane: existing.pane,
            title,
            selectedSubagentRunId: run.id,
            selectedSubagentSessionId: run.childSessionId,
            sessionId: ownerSessionId,
            replaceTabId: existing.id,
            reuse: null,
          }).then(() => {
            if (existing.detachedWindowId) return layoutFocusWindow(existing.detachedWindowId);
            return undefined;
          }).catch((err) => setHostError(err));
          return;
        }
        if (existing.detachedWindowId) {
          void layoutFocusWindow(existing.detachedWindowId).catch((err) => setHostError(err));
          return;
        }
        if (!workbenchOpen) void layoutPatchMain({ open: true }).catch((err) => setHostError(err));
        void layoutSelectTab(existing.id, existing.pane).catch((err) => setHostError(err));
        return;
      }
      const inFlight = openingSubagentTabsRef.current.get(run.id);
      if (inFlight) {
        void inFlight.then((created) => {
          if (created) void layoutSelectTab(created.tabId, created.pane).catch(() => undefined);
        });
        return;
      }
      const pending = layoutAddTab({
        kind: 'subagent-session',
        pane: 'primary',
        title,
        selectedSubagentRunId: run.id,
        selectedSubagentSessionId: run.childSessionId,
        sessionId: ownerSessionId,
        reuse: null,
      }).then((snapshot) => {
        const tab = snapshot.main.tabs.find(item => item.kind === 'subagent-session' && item.selectedSubagentRunId === run.id);
        return tab ? { tabId: tab.id, pane: tab.pane } : null;
      }).catch((err) => {
        setHostError(err);
        return null;
      }).finally(() => {
        openingSubagentTabsRef.current.delete(run.id);
      });
      openingSubagentTabsRef.current.set(run.id, pending);
    },
    [workbenchOpen, activeSessionId, setHostError, workbenchTabsRef],
  );

  const handleStopSubagentRun = useCallback(
    async (runId: string) => {
      setStoppingSubagentRunId(runId);
      try {
        const result = await stopSubagentRunAction(runId);
        subagentSnapshot.refresh();
        if (!result.ok) {
          toast?.show({ tone: 'error', message: result.message });
        }
        return result;
      } finally {
        setStoppingSubagentRunId((prev) => (prev === runId ? null : prev));
      }
    },
    [subagentSnapshot, toast],
  );

  const handleMergeSubagentsToTeam = useCallback(async () => {
    if (!activeSessionId) {
      return { ok: false, message: t('errors.hookNoActiveMainSession') };
    }
    const result = await mergeSubagentsToTeamAction(activeSessionId);
    subagentSnapshot.refresh();
    refreshTeam(activeSessionId);
    if (result.ok) {
      toast?.show({ tone: 'success', message: result.message });
      handleOpenTeamBoard();
    } else {
      toast?.show({ tone: 'error', message: result.message });
    }
    return result;
  }, [activeSessionId, subagentSnapshot, handleOpenTeamBoard, toast]);

  const handleRespondSubagentApproval = useCallback(
    async (approval: SubagentPendingApproval, decision: 'approved' | 'denied') => {
      const result = await respondSubagentApprovalAction({
        sessionId: approval.sessionId,
        approvalId: approval.approvalId,
        decision,
      });
      subagentSnapshot.refresh();
      if (!result.ok) {
        toast?.show({ tone: 'error', message: result.message });
      }
      return result;
    },
    [subagentSnapshot, toast],
  );

  const handleSubagentPromoted = useCallback(
    (result: { profile: SubagentProfile; run: SubagentRunRecord }) => {
      refreshSubagentProfiles();
      subagentSnapshot.refresh();
      toast?.show({
        tone: 'success',
        message: t('errors.hookSubagentPromoted', { name: result.profile.name }),
      });
    },
    [refreshSubagentProfiles, subagentSnapshot, toast],
  );

  const { sessions } = sessionState;
  const renderSubagentSession = useCallback(
    (tab: WorkbenchTabState) => {
      const sideId = tab.sessionId && tab.sessionId !== activeSessionId ? tab.sessionId : null;
      const workspaceRoot = (sideId ? sessions.find(session => session.id === sideId)?.workspaceRoot : null) ?? activeWorkspaceRoot;
      const render = (snapshot: ReturnType<typeof useSubagentSessionState>) => {
        const matchedRun = resolveSubagentRunForTab(snapshot.runs, tab);
        return (
          <SubagentSessionTabView
            run={matchedRun}
            fallbackSessionId={tab.selectedSubagentSessionId ?? null}
            fallbackTitle={tab.title}
            workspaceRoot={workspaceRoot ?? ''}
            usageItem={matchedRun ? snapshot.usage?.items.find(item => item.runId === matchedRun.id) : null}
            approvals={snapshot.approvals}
            onRefreshApprovals={snapshot.refresh}
            onStopRun={(runId) => void handleStopSubagentRun(runId)}
            stopBusy={Boolean(matchedRun && stoppingSubagentRunId === matchedRun.id)}
            onPromoted={handleSubagentPromoted}
          />
        );
      };
      return sideId ? <SideSubagentSession key={sideId} parentId={sideId} render={render} /> : render(subagentSnapshot);
    },
    [
      activeSessionId, sessions, subagentSnapshot,
      activeWorkspaceRoot,
      handleStopSubagentRun,
      stoppingSubagentRunId,
      handleSubagentPromoted,
    ],
  );

  return {
    teamIdOf, handleCreateTeam, handleSetTeamReadonly, handleStopAllTeam, handleResumeAllTeam,
    handleDisbandTeam, systemSwitches, handleToggleSystemMember, handleOpenSideFileChange,
    renderTeamBoard, teamUsageForBar, handleOpenSubagentSession, handleStopSubagentRun,
    handleMergeSubagentsToTeam, handleRespondSubagentApproval, handleSubagentPromoted,
    renderSubagentSession,
  };
}
