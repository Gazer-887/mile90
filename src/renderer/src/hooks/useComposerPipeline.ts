import { t } from '@shared/i18n';
import { useEffect, useRef, useState } from 'react';
import { isConfigBlockedErrorLike } from '@renderer/utils/recovery-semantics';
import type {
  AttachmentInput,
  CollaborationSelection,
  CollaborationStartInput,
  CreateSessionInput,
  ModelTarget,
  PendingPlanTeam,
  SendMessageInput,
  Session,
  SessionGoal,
  WorkMode,
} from '@shared/contracts';
import { resolveOrchestrationWorkMode } from '@shared/contracts';
import {
  createProviderPreflightError,
  requireBridge,
  saveNewSessionDraft,
  setLiveNewSessionDraftSnapshot,
} from '@renderer/services/host-bridge';
import { commandResolve } from '@renderer/services/command-host';
import { applyComposerModeControl, composerModeIntent, readComposerModeControl, readComposerSlashIntent } from '@renderer/services/composer-slash-intent';
import { createAutomaticTeamSelection } from '@renderer/services/auto-team';
import { executeCollaborationCommand, prepareCollaborationTeam } from '@renderer/services/collaboration-command';
import { deriveCleanSessionTitleFromChips, extractUserMessageMeta, packMessageForSend, type UserMessageMeta } from '@shared/composer-chips';
import { markComposerSendErrorAcceptance, markComposerSendErrorSurfaced } from '@renderer/components/chat/Composer';
import { patchMain as layoutPatchMain } from '@renderer/services/workbench-layout-client';
import { persistActiveProjectId } from '@renderer/services/active-selection';
import {
  setLiveFullNewSessionDraftSnapshot,
  createInitialSendRequestId,
  createDirectSendRequestId,
  recordAcceptedSendRequestId,
  isSendRequestIdAccepted,
  setLiveSessionDraftSnapshot,
  getLiveSessionDraftSnapshot,
  getLiveSessionDraftRevision,
  setLivePendingInitialDraftSeed,
  isLivePendingInitialDraftSeedOwned,
  hasLivePendingInitialDraftSeed,
  pendingInitialSeedTargetsMainSession,
  hasAcceptedInitialTurnInDetail,
  clearLivePendingInitialDraftSeed,
  isLivePendingInitialDraftAccepted,
  markLivePendingInitialDraftAccepted,
  queuePendingInitialSendFailureRecovery,
  completePendingInitialSendFailureRecovery,
  clearLiveMountedNewSessionAttachments,
  setLivePendingNewSessionDraftAttachments,
  clearLivePendingNewSessionDraftAttachments,
  completeLivePendingNewSessionDraftAttachments,
  queuePendingNewSessionSendFailureRecovery,
  completePendingNewSessionSendFailureRecovery,
} from '../services/initial-send-recovery';
import { createEmptyDetail, isMcpPromptCommandText } from '../services/app-session-helpers';
import type { useComposerDrafts } from './useComposerDrafts';
import { type useWindowState } from './useThemeAndWindowSync';
import { type useSessionState } from './useSessionController';
import { type useCollaborationState } from './useCollaborationController';
import { type useComposerModel } from './useComposerModel';
import { type useComposerCommands } from './useComposerCommands';

function packResolvedUserText(
  text: string, original: UserMessageMeta | null, plan: boolean, goal: boolean, command?: string,
) {
  const badges = new Set(original?.badges);
  if (plan) badges.add('plan');
  if (goal) badges.add('goal');
  return packMessageForSend({
    text, annotations: [], topLongTexts: [],
    userMeta: { ...original, badges: [...badges], command: command ?? original?.command },
  });
}

export function useComposerPipeline(
  windowState: ReturnType<typeof useWindowState>,
  sessionState: ReturnType<typeof useSessionState>,
  collaborationState: ReturnType<typeof useCollaborationState>,
  modelState: ReturnType<typeof useComposerModel>,
  drafts: ReturnType<typeof useComposerDrafts>,
  commandActions: ReturnType<typeof useComposerCommands>,
  captureInitialMotion?: () => ((sessionId: string) => void) | undefined,
) {
  const { appInfo } = windowState;
  const [blockedSend, setBlockedSend] = useState<{
    sessionId: string | null;
    projectId?: string | null;
    turnId?: string;
    error: unknown;
    packedText: string;
    attachments?: AttachmentInput[];
  } | null>(null);
  useEffect(() => setBlockedSend(null), [sessionState.activeSessionId, sessionState.activeProjectId]);
  const {
    appInstanceTokenRef, hostErrorRef, setHostError, projects, activeProjectId, applyDetailFor,
    setActiveProjectId, setSessions, setActiveSessionId, setActiveDetail, activeDetailRef,
    setSessionLoading, toast, activeWorkspaceRoot, activeSessionIdRef, refreshQueueSnapshot,
    appMountedRef, pendingRetryRequestIdsRef,
  } = sessionState;
  const { collaborationDrafts, setCollaborationDraft } = collaborationState;
  const activeProjectRef = useRef(activeProjectId);
  activeProjectRef.current = activeProjectId;
  const collaborationDraftsRef = useRef(collaborationDrafts);
  collaborationDraftsRef.current = collaborationDrafts;
  const selectAutomaticTeam = (key: string) => {
    const draft = setCollaborationDraft(createAutomaticTeamSelection(), key);
    if (draft) collaborationDraftsRef.current = { ...collaborationDraftsRef.current, [key]: draft };
    return draft;
  };
  const {
    newSessionPermission, newSessionWorkMode, setNewSessionWorkMode, newSessionGoalEnabled,
    setNewSessionGoalEnabled, composerHandleRef, newSessionComposerHandleRef,
  } = modelState;
  const {
    activeNewSessionRecoveryClaimRef, activeNewSessionDraftAttClaimRef,
    newSessionCreatingCountRef, newSessionDraftTouchedRef, setNewSessionDraft,
    newSessionDraftRef, liveNewSessionDraftAttachmentPathsRef, newSessionDraftPendingFlushRef,
    sessionDraftsRef, setSessionDrafts, activeInitialRecoveryClaimRef,
  } = drafts;
  const {
    resolveSelectedModel, executeSlashAction, handleOpenTeamBoard,
    orchestratorPicker, newSessionOrchestratorPhase, setNewSessionOrchestratorPhase, assertModelChoiceCurrent,
  } = commandActions;

  const startSelectedTeam = async (
    draft: { id: string; selection: Extract<CollaborationSelection, { kind: 'team' }> },
    target: { sessionId: string } | { createSession: CreateSessionInput },
    coordinatorModel?: ModelTarget,
  ) => {
    const initial: CollaborationStartInput = {
      requestId: draft.id, selection: draft.selection, ...target, coordinatorModel,
    };
    const result = await prepareCollaborationTeam(initial);
    return result.session;
  };

  const deferSelectedTeam = async (sessionId: string, draft: PendingPlanTeam) => {
    const stage = requireBridge().setPendingPlanTeam;
    if (!stage) throw new Error(t('errors.hookPlannedTeamUnavailable'));
    const pending = await stage({ sessionId, draft });
    applyDetailFor(sessionId, (detail) => ({ ...detail, pendingPlanTeam: pending }));
    return pending;
  };

  const runSelectedSubagent = async (
    sessionId: string,
    selection: Extract<CollaborationSelection, { kind: 'subagent' }>,
    text: string,
    coordinatorModel?: ModelTarget,
  ): Promise<void> => {
    const bridge = requireBridge();
    if (!bridge.collaborationRun) throw new Error(t('errors.hookSoloDispatchUnavailable'));
    const result = await bridge.collaborationRun({
      parentSessionId: sessionId, task: text, profileId: selection.profileId,
      model: selection.model, coordinatorModel,
    });
    if (!result.ok) throw new Error(result.output || t('errors.hookSubagentIncomplete'));
  };

  const handleCreateAndSend = async (packedText: string, attachments?: AttachmentInput[]) => {
    const { body: text, meta: userMeta } = extractUserMessageMeta(packedText);
    assertModelChoiceCurrent();
    const finishInitialMotion = captureInitialMotion?.();
    const activeNewRec = activeNewSessionRecoveryClaimRef.current;
    if (activeNewRec) {
      activeNewSessionRecoveryClaimRef.current = null;
      completePendingNewSessionSendFailureRecovery(activeNewRec.entryId, activeNewRec.claimToken);
    }
    const activeNewDraftAtt = activeNewSessionDraftAttClaimRef.current;
    if (activeNewDraftAtt) {
      activeNewSessionDraftAttClaimRef.current = null;
      completeLivePendingNewSessionDraftAttachments(activeNewDraftAtt);
    }
    const originComposerToken = newSessionComposerHandleRef.current?.getInstanceToken?.() ?? null;
    setBlockedSend(null);
    setHostError(null);
    const bridge = requireBridge();
    const targetProject = projects.find((p) => p.id === activeProjectId) ?? null;
    const workspaceRoot =
      targetProject?.rootPath ??
      appInfo?.defaultWorkspaceDir ??
      appInfo?.defaultWorkspace ??
      '';

    let effectiveText = text;
    let commandBadge: string | undefined;
    let forcedSkillSlugs: string[] | undefined;
    let forcePlanMode = false;
    let forceGoalMode = false;
    let forceTeamMode = false;
    let forceGoalObjective: string | null = null;
    let goalAfterPlan = false;
    let picked: (typeof collaborationDrafts)[string] | undefined;
    let coordinatorModel: { providerId: string; modelId: string } | undefined;
    let createdSession: Session;
    let sessionCreated = false;
    const initialOrchestratorPhase = orchestratorPicker?.active ? newSessionOrchestratorPhase : null;
    let initialGoal: SessionGoal | null = null;
    let initialPlanTeam: PendingPlanTeam | null = null;
    let initialPlanTeamFailure: { cause: unknown } | undefined;
    let sameActiveNewSessionView: boolean;
    let pendingSecondDraftText: string;
    let pendingSecondAttachmentPaths: string[];
    newSessionCreatingCountRef.current += 1;
    let creatingCountReleased = false;
    const releaseCreatingCount = () => {
      if (creatingCountReleased) return;
      creatingCountReleased = true;
      newSessionCreatingCountRef.current = Math.max(0, newSessionCreatingCountRef.current - 1);
    };
    try {
      try {
        const intent = await readComposerSlashIntent(text, workspaceRoot || null);
        if (intent) {
          const trimmedIntentText = intent.text.trim();
          const modeControl = readComposerModeControl(intent);
          if (modeControl) {
            if (attachments?.length) throw new Error(t('errors.hookLocalActionAttachments'));
            await executeSlashAction(modeControl === 'toggle-plan' ? 'toggle_plan' : 'set_goal', trimmedIntentText, 'new', true);
            newSessionDraftTouchedRef.current = true;
            setLiveFullNewSessionDraftSnapshot('');
            setLiveNewSessionDraftSnapshot('');
            setNewSessionDraft('');
            saveNewSessionDraft('');
            return;
          }
          effectiveText = intent.text;
          commandBadge = intent.commands.join(' ');
          forcedSkillSlugs = intent.forcedSkillSlugs.length ? intent.forcedSkillSlugs : undefined;
          // 触发态与持续态分离：/plan 进入跨多轮 plan 持续态直至批准执行或退出；叠加 /goal 预挂持续目标待批准接力。
          forcePlanMode = intent.planForTurn;
          forceGoalMode = intent.goal && !intent.planForTurn;
          goalAfterPlan = intent.planForTurn && intent.goal;
          forceGoalObjective = intent.goal && trimmedIntentText ? trimmedIntentText : null;
          if (intent.planForTurn && initialOrchestratorPhase === 'execute') throw new Error(t('errors.hookSwitchToPlanning'));
          if (intent.action === 'open_team') {
            if (!trimmedIntentText) {
              if (attachments?.length) throw new Error(t('errors.hookTeamTaskForAttachments'));
              if (intent.goal || intent.forcedSkillSlugs.length) throw new Error(t('chat.slashNeedsTask'));
              await executeSlashAction('open_team', '', 'new');
              return;
            }
            forceTeamMode = true;
          } else if (intent.action) {
            if (attachments?.length) throw new Error(t('errors.hookLocalActionAttachments'));
            await executeSlashAction(intent.action, intent.text, 'new', true);
            return;
          }
          if (!effectiveText.trim() && (intent.planForTurn || intent.goal)) {
            throw new Error(
              intent.goal && !intent.planForTurn
                ? t('chat.slashGoalNeedsObjective')
                : t('chat.slashNeedsTask'),
            );
          }
        } else {
          const resolvedRes = await commandResolve({
            text,
            workspaceRoot: workspaceRoot || null,
          });
          if (isMcpPromptCommandText(text) && (!resolvedRes.ok || !resolvedRes.data?.matched)) {
            // 抛错而不是 return：发送链路只在抛错时把草稿与附件写回输入框（T-22），「缺少参数」或未匹配命令均不能丢草稿
            throw new Error(
              resolvedRes.ok
                ? t('errors.hookExternalPromptMissing')
                : (resolvedRes.message ?? t('errors.hookExternalPromptFailed')),
            );
          }
          if (resolvedRes.ok && resolvedRes.data?.matched) {
            const resolved = resolvedRes.data;
            if (resolved.kind === 'action') {
              const trimmedArgs = resolved.args.trim();
              if (resolved.actionId === 'open_guide' && trimmedArgs) {
                forcedSkillSlugs = ['guide'];
                commandBadge = '/guide';
                effectiveText = trimmedArgs;
              } else if (resolved.actionId === 'open_team' && trimmedArgs) {
                forceTeamMode = true;
                effectiveText = trimmedArgs;
              } else if (resolved.actionId === 'open_team' && attachments?.length) {
                throw new Error(t('errors.hookTeamTaskForAttachments'));
              } else if (resolved.actionId === 'toggle_plan' && trimmedArgs) {
                if (initialOrchestratorPhase === 'execute') throw new Error(t('errors.hookSwitchToPlanning'));
                forcePlanMode = true;
                effectiveText = trimmedArgs;
              } else if (
                resolved.actionId === 'set_goal' &&
                trimmedArgs &&
                !['clear', '清除', 'pause', '暂停', 'off', 'resume', '继续', 'on'].includes(
                  trimmedArgs.toLowerCase(),
                )
              ) {
                forceGoalMode = true;
                forceGoalObjective = trimmedArgs;
                effectiveText = trimmedArgs;
              } else {
                if (attachments?.length) throw new Error(t('errors.hookLocalActionAttachments'));
                await executeSlashAction(resolved.actionId, trimmedArgs, 'new');
                newSessionDraftTouchedRef.current = true;
                setLiveFullNewSessionDraftSnapshot('');
                setLiveNewSessionDraftSnapshot('');
                setNewSessionDraft('');
                saveNewSessionDraft('');
                return;
              }
            } else if (resolved.kind === 'prompt') {
              effectiveText = resolved.expandedPrompt;
            } else if (resolved.kind === 'skill') {
              forcedSkillSlugs = [resolved.skillSlug];
              commandBadge = `/${resolved.command}`;
              effectiveText = resolved.userText
                ? `/${resolved.command} ${resolved.userText}`
                : `/${resolved.command}`;
            }
          }
        }

        if (!workspaceRoot) {
          // 未受理必须抛出：输入台据此保留草稿与附件（T-22 / U-09 规格 2）。
          throw new Error(
            t('errors.hookWorkspacePathMissing'),
          );
        }

        assertModelChoiceCurrent();
        const preflight = resolveSelectedModel();
        const collaborationKey = `new:${activeProjectId ?? 'global'}`;
        picked = !forceTeamMode && forcedSkillSlugs?.[0] === 'guide' ? undefined : collaborationDrafts[collaborationKey];
        if (forceTeamMode && picked?.selection.kind !== 'team') {
          picked = selectAutomaticTeam(collaborationKey);
        }
        coordinatorModel = preflight.providerId && preflight.modelId
          ? { providerId: preflight.providerId, modelId: preflight.modelId }
          : undefined;
        if (picked?.selection.kind === 'subagent' && attachments?.length) {
          throw new Error(t('errors.hookSoloDispatchTextOnly'));
        }
        const hasExplicitSubagentModel = Boolean(
          picked?.selection.kind === 'subagent' &&
          picked.selection.model &&
          'providerId' in picked.selection.model,
        );
        if (!hasExplicitSubagentModel && (!preflight.providerId || !preflight.hasKey)) {
          throw createProviderPreflightError(
            t('errors.hookModelProviderMissing'),
          );
        }

        const titleCandidate = deriveCleanSessionTitleFromChips(effectiveText, 36) || t('errors.hookNewSession');
        const initialWorkMode: WorkMode =
          forcePlanMode || newSessionWorkMode === 'plan'
            ? 'plan'
            : forceGoalMode || newSessionGoalEnabled
              ? 'goal'
              : 'chat';
        const createSession: CreateSessionInput = {
          projectId: targetProject?.id ?? null,
          title: titleCandidate,
          workspaceRoot,
          permissionMode: newSessionPermission,
          workMode: initialWorkMode,
          orchestratorEnabled: initialOrchestratorPhase !== null,
          ...(initialOrchestratorPhase ? { orchestratorPhase: initialOrchestratorPhase } : {}),
          ...(preflight.routeGroupId ? { routeGroupId: preflight.routeGroupId } : {}),
          ...(!initialOrchestratorPhase && !preflight.routeGroupId && preflight.providerId && preflight.modelId
            ? { providerId: preflight.providerId, modelId: preflight.modelId } : {}),
        };
        const actualMode = initialOrchestratorPhase
          ? resolveOrchestrationWorkMode(initialOrchestratorPhase, initialWorkMode)
          : initialWorkMode;
        if (picked?.selection.kind === 'team' && actualMode === 'plan' && !bridge.setPendingPlanTeam) {
          throw new Error(t('errors.hookPlannedTeamUnavailable'));
        }
        createdSession = picked?.selection.kind === 'team' && actualMode !== 'plan'
          ? await startSelectedTeam({ id: picked.id, selection: picked.selection }, { createSession }, coordinatorModel)
          : await bridge.createSession(createSession);
        sessionCreated = true;
        if (picked?.selection.kind === 'team' && createdSession.workMode === 'plan') {
          try {
            initialPlanTeam = await deferSelectedTeam(createdSession.id, {
              requestId: picked.id, selection: picked.selection, coordinatorModel,
            });
          } catch (cause) {
            // 会话已创建。让首发恢复链路把任务和队伍留在同一会话重试。
            initialPlanTeamFailure = { cause };
          }
        }
      } catch (err) {
        if (!sessionCreated && isConfigBlockedErrorLike(err)) {
          setBlockedSend({ sessionId: null, projectId: activeProjectId, error: err, packedText, attachments });
        }
        const composerUntouched =
          newSessionDraftRef.current.length === 0 &&
          !newSessionComposerHandleRef.current?.hasAttachments?.();
        const sameOriginComposerMounted =
          appMountedRef.current &&
          activeSessionIdRef.current === null && activeProjectRef.current === activeProjectId &&
          (originComposerToken === null ||
            newSessionComposerHandleRef.current?.getInstanceToken?.() === originComposerToken);
        if (sameOriginComposerMounted && composerUntouched) {
          setHostError(err);
          // 3.0-SWM-4：这条错误已由顶栏红条呈现，输入台不得再渲染第二条同文红条。
          markComposerSendErrorSurfaced(err);
          // 会话创建或前置校验失败属未受理：抛出，让在挂的新会话页输入台保留草稿与附件（U-07 规格 5）。
          throw err;
        }
        releaseCreatingCount();
        const paths = (attachments ?? []).map((a) => a.path).filter(Boolean);
        if (sameOriginComposerMounted) {
          const showErrorNow = hostErrorRef.current === null;
          const queuedEntryId = queuePendingNewSessionSendFailureRecovery(text, paths, err, {
            allowSnapshotBackfill: false,
            errorNotified: showErrorNow,
          });
          if (showErrorNow) {
            setHostError(err, { scope: 'new', entryId: queuedEntryId });
          }
          return;
        }
        queuePendingNewSessionSendFailureRecovery(text, paths, err, {
          allowSnapshotBackfill: !(
            appMountedRef.current &&
            activeSessionIdRef.current === null &&
            newSessionComposerHandleRef.current?.hasAttachments?.()
          ),
        });
        return;
      }

      const shouldInitGoal = forceGoalObjective !== null || forceGoalMode || newSessionGoalEnabled || newSessionWorkMode === 'goal';
      const goalObjective =
        forceGoalObjective ||
        deriveCleanSessionTitleFromChips(effectiveText, 200) ||
        effectiveText.slice(0, 200);
      if (shouldInitGoal && bridge.setSessionGoal) {
        try {
          initialGoal = await bridge.setSessionGoal({
            sessionId: createdSession.id,
            objective: goalObjective,
            status: 'active',
            continuation: true,
          });
        } catch (goalErr) {
          // 目标初始化失败不阻断首条消息发送，但必须给出可见轻提示而非静默吞错。
          const detail = goalErr instanceof Error ? goalErr.message : String(goalErr);
          toast?.show({
            tone: 'error',
            message: t('chat.slashGoalInitFailed', { detail }),
          });
        }
      }
      sameActiveNewSessionView =
        appMountedRef.current && activeSessionIdRef.current === null && activeProjectRef.current === activeProjectId &&
        (originComposerToken === null || newSessionComposerHandleRef.current?.getInstanceToken?.() === originComposerToken);
      pendingSecondDraftText = sameActiveNewSessionView ? newSessionDraftRef.current : '';
      pendingSecondAttachmentPaths = sameActiveNewSessionView
        ? (newSessionComposerHandleRef.current?.getAttachmentPaths?.() ??
            liveNewSessionDraftAttachmentPathsRef.current)
        : [];
    } finally {
      releaseCreatingCount();
    }

    const collaborationKey = `new:${activeProjectId ?? 'global'}`;
    if (sameActiveNewSessionView) {
      if (pendingSecondDraftText.length === 0) {
        newSessionDraftTouchedRef.current = true;
        newSessionDraftPendingFlushRef.current = false;
        newSessionDraftRef.current = '';
        setLiveFullNewSessionDraftSnapshot('');
        setLiveNewSessionDraftSnapshot('');
        setNewSessionDraft('');
        saveNewSessionDraft('');
      } else {
        newSessionDraftTouchedRef.current = true;
        newSessionDraftPendingFlushRef.current = false;
        setLiveFullNewSessionDraftSnapshot(pendingSecondDraftText);
        setLiveNewSessionDraftSnapshot(pendingSecondDraftText);
        saveNewSessionDraft(pendingSecondDraftText);
      }
      if (pendingSecondAttachmentPaths.length > 0) {
        setLivePendingNewSessionDraftAttachments(
          pendingSecondAttachmentPaths,
          pendingSecondDraftText,
        );
      } else {
        clearLivePendingNewSessionDraftAttachments();
      }
      liveNewSessionDraftAttachmentPathsRef.current = [];
      clearLiveMountedNewSessionAttachments(appInstanceTokenRef.current);
    }
    const selectedTeam = picked?.selection.kind === 'team' ? picked : undefined;
    // 组队记录有自己的幂等域；用户消息必须使用独立的发送标识，不能复用内部组队标识。
    const initialRequestId = createInitialSendRequestId();
    if (selectedTeam) {
      pendingRetryRequestIdsRef.current.set(createdSession.id, {
        requestId: initialRequestId,
        text: effectiveText.trim(),
      });
    }
    if (picked && (picked.selection.kind === 'subagent' || initialPlanTeamFailure)) {
      setCollaborationDraft(picked.selection, createdSession.id);
    }
    if (picked && collaborationDraftsRef.current[collaborationKey]?.id === picked.id) {
      setCollaborationDraft(null, collaborationKey);
    }
    // 模式与持续推进开关已随会话创建落库，新会话页复位，避免下一次新建时继承上一次的选择。
    setNewSessionWorkMode('chat');
    setNewSessionGoalEnabled(false);
    setNewSessionOrchestratorPhase(null);
    // 新会话输入台先承接这段正文：受理前失败时用户还能原地重试（T-22）；turn.started 后即清。
    // 重试时仍由 /guide 前缀重新激活技能。
    const initialDraftText = forcedSkillSlugs?.[0] === 'guide' ? text : effectiveText;
    const initialSeedDraftRevision = getLiveSessionDraftRevision(createdSession.id);
    setLivePendingInitialDraftSeed(
      createdSession.id,
      initialDraftText,
      initialRequestId,
      initialSeedDraftRevision,
      // 单独派活：活儿在子会话跑，主会话不会有轮次收尾来消费引导队列。
      picked?.selection.kind !== 'subagent',
    );
    setLiveSessionDraftSnapshot(createdSession.id, initialDraftText);
    sessionDraftsRef.current = { ...sessionDraftsRef.current, [createdSession.id]: initialDraftText };
    setSessionDrafts((prev) => ({ ...prev, [createdSession.id]: initialDraftText }));
    if (sameActiveNewSessionView) {
      const createdProjectId = createdSession.projectId ?? null;
      persistActiveProjectId(createdProjectId);
      setActiveProjectId(createdProjectId);
      finishInitialMotion?.(createdSession.id);
      activeSessionIdRef.current = createdSession.id;
      setActiveSessionId(createdSession.id);
      setActiveDetail({
        ...createEmptyDetail(createdSession),
        ...(initialOrchestratorPhase ? { orchestrator: {
          enabled: true, available: true, phase: initialOrchestratorPhase,
          handoff: null, consecutiveExecutorFailures: 0,
        } } : {}),
        ...(initialGoal ? { goal: initialGoal } : {}),
        ...(initialPlanTeam ? { pendingPlanTeam: initialPlanTeam } : {}),
      });
      setSessionLoading(false);
      void layoutPatchMain({ sessionId: createdSession.id }).catch(() => {});
      if (selectedTeam && createdSession.workMode !== 'plan') handleOpenTeamBoard();
    } else if (appMountedRef.current) {
      setSessions((current) => current.some(({ id }) => id === createdSession.id) ? current : [createdSession, ...current]);
    }

    try {
      const list = await bridge.listSessions(null);
      if (activeSessionIdRef.current === createdSession.id) {
        setSessions(list);
      }
    } catch {
      // 列表刷新失败不影响本次发送，后续事件会再次同步
    }

    const { providerId, modelId, effectiveReasoningEffort } = resolveSelectedModel();
    let initialSendFailedBeforeAccept = false;
    try {
      if (initialPlanTeamFailure) throw initialPlanTeamFailure.cause;
      await bridge.ensureSessionEvents?.(createdSession.id);
      await new Promise((resolve) => window.requestAnimationFrame(() => resolve(undefined)));
      if (picked?.selection.kind === 'subagent') {
        await runSelectedSubagent(createdSession.id, picked.selection, effectiveText, coordinatorModel);
        setCollaborationDraft(null, createdSession.id);
      } else {
        const sent = await bridge.send({
          sessionId: createdSession.id,
          text: packResolvedUserText(effectiveText, userMeta, createdSession.workMode === 'plan', Boolean(initialGoal) || goalAfterPlan, commandBadge),
          providerId,
          modelId,
          clearDraft: false,
          ...(createdSession.routeGroupId ? { routeGroupId: createdSession.routeGroupId } : {}),
          reasoningEffort: effectiveReasoningEffort,
          ...(forcedSkillSlugs ? { forcedSkillSlugs } : {}),
          // 同一次发送的重试沿用首发标识，才能认回已受理的消息。
          ...(initialRequestId ? { requestId: initialRequestId } : {}),
          // 草稿态附件随首条消息一起提交；核心按真实会话工作区复核，越权整轮拒绝。
          ...(attachments && attachments.length > 0 ? { attachments } : {}),
        });
        pendingRetryRequestIdsRef.current.delete(createdSession.id);
        // 认回旧账要让用户知道，否则「点了没反应」和「早就发过了」看起来一样。
        if (sent.replayed && activeSessionIdRef.current === createdSession.id) {
          toast?.show({ tone: 'info', message: t('errors.hookMessageAlreadySent') });
        }
      }
      // 仅当用户未在流式期间改写草稿时清承接草稿，避免覆盖新输入；跨重挂期间通过模块态受理标志与订阅器同步对账。
      markLivePendingInitialDraftAccepted(createdSession.id, initialRequestId);
    } catch (err) {
      let acceptedBeforeError = isLivePendingInitialDraftAccepted(createdSession.id, initialRequestId);
      if (!acceptedBeforeError && bridge.getSession) {
        const postErrorDetail = await bridge.getSession(createdSession.id).catch(() => null);
        if (postErrorDetail && hasAcceptedInitialTurnInDetail(postErrorDetail, initialRequestId)) {
          acceptedBeforeError = true;
        }
      }
      if (acceptedBeforeError) {
        markLivePendingInitialDraftAccepted(createdSession.id, initialRequestId);
        if (appMountedRef.current && activeSessionIdRef.current === createdSession.id) {
          setHostError(err);
        }
      } else {
        initialSendFailedBeforeAccept = true;
        const activeSessionDraftAtFail =
          sessionDraftsRef.current[createdSession.id] ??
          getLiveSessionDraftSnapshot(createdSession.id) ??
          '';
        const activeSessionHasAttsAtFail = Boolean(
          appMountedRef.current &&
            activeSessionIdRef.current === createdSession.id &&
            composerHandleRef.current?.hasAttachments?.(),
        );
        const activeDraftRevisionAtFail = getLiveSessionDraftRevision(createdSession.id);
        const seedOwnedAtFail = isLivePendingInitialDraftSeedOwned(
          createdSession.id,
          initialRequestId,
          activeSessionDraftAtFail,
          activeDraftRevisionAtFail,
        );
        const matchesSeededDraftAtFail = !activeSessionHasAttsAtFail && seedOwnedAtFail;
        clearLivePendingInitialDraftSeed(createdSession.id, initialRequestId);
        const paths = (attachments ?? []).map((a) => a.path).filter(Boolean);
        queuePendingInitialSendFailureRecovery(
          createdSession.id,
          paths,
          err,
          initialRequestId,
          {
            text: initialDraftText,
            matchesSeededDraft: matchesSeededDraftAtFail,
            seedDraftRevision: activeDraftRevisionAtFail,
          },
        );
      }
    } finally {
      if (
        appMountedRef.current &&
        (activeSessionIdRef.current === createdSession.id || initialSendFailedBeforeAccept)
      ) {
        try {
          const beforeRefresh = activeDetailRef.current;
          const latestDetail = await bridge.getSession(createdSession.id);
          const pausedFallback =
            initialSendFailedBeforeAccept &&
            latestDetail &&
            latestDetail.queuedMessages.length > 0 &&
            latestDetail.session.status !== 'running' &&
            latestDetail.session.status !== 'waitingApproval' &&
            !latestDetail.queuePaused
              ? {
                  reason: 'error' as const,
                  pendingCount: latestDetail.queuedMessages.length,
                }
              : null;
          if (appMountedRef.current && activeSessionIdRef.current === createdSession.id) {
            setActiveDetail((current) => {
              const refreshed = latestDetail && pausedFallback
                ? { ...latestDetail, queuePaused: pausedFallback }
                : latestDetail;
              if (current === beforeRefresh) return refreshed;
              return pausedFallback && current?.session.id === createdSession.id &&
                current.session.status === latestDetail?.session.status && !current.queuePaused
                ? { ...current, queuePaused: pausedFallback }
                : current;
            });
          }
          const refreshedList = await bridge.listSessions(null);
          if (appMountedRef.current && activeSessionIdRef.current === createdSession.id) {
            setSessions(refreshedList);
          }
        } catch {
          // 详情/列表刷新失败保留实时事件累积的状态
        }
      }
    }
  };

  const handleSendInActiveSession = async (
    packedText: string,
    attachments?: AttachmentInput[],
    mode?: 'queue' | 'inject',
    internal?: boolean,
    { preserveDraft = false }: { preserveDraft?: boolean } = {},
  ) => {
    const sessionId = activeSessionIdRef.current;
    if (!sessionId) return;
    setBlockedSend(null);
    const turnId = activeDetailRef.current?.turns.at(-1)?.id;
    const { body: text, meta: userMeta } = internal
      ? { body: packedText, meta: null }
      : extractUserMessageMeta(packedText);
    assertModelChoiceCurrent();
    if (
      !internal &&
      !mode &&
      (!attachments || attachments.length === 0) &&
      isLivePendingInitialDraftSeedOwned(
        sessionId,
        null,
        text,
        getLiveSessionDraftRevision(sessionId),
      )
    ) {
      return;
    }
    if (!preserveDraft && activeInitialRecoveryClaimRef.current?.sessionId === sessionId) {
      const claimToComplete = activeInitialRecoveryClaimRef.current;
      activeInitialRecoveryClaimRef.current = null;
      completePendingInitialSendFailureRecovery(claimToComplete.sessionId, claimToComplete.claimToken);
    }
    setHostError(null);
    const bridge = requireBridge();
    const { providerId, modelId, routeGroupId, hasKey, effectiveReasoningEffort } = resolveSelectedModel();
    const session = activeDetailRef.current?.session;
    let planMode = session?.id === sessionId && session.workMode === 'plan';
    const goalMode = session?.id === sessionId && (session.workMode === 'goal' ||
      (activeDetailRef.current?.goal?.status === 'active' && activeDetailRef.current.goal.continuation === true));
    const draft = collaborationDrafts[sessionId];
    const canStageTeam = draft?.selection.kind === 'team' && (planMode || draft.selection.mode === 'auto');
    let picked = !internal && (!mode || canStageTeam) ? draft : undefined;
    const coordinatorModel = providerId && modelId ? { providerId, modelId } : undefined;
    let reachedBridgeSend = false;
    let effectiveSendMode: 'queue' | 'inject' | undefined = mode;
    let trackedSendRequestId: string | null = null;
    let modeIntent: SendMessageInput['modeIntent'];

    try {
      let effectiveText = text;
      let commandBadge: string | undefined;
      let forcedSkillSlugs: string[] | undefined;
      if (!internal) {
        const sessionWorkspaceRoot =
          activeDetailRef.current?.session.workspaceRoot ?? activeWorkspaceRoot;
        const intent = await readComposerSlashIntent(text, sessionWorkspaceRoot);
        if (intent) {
          if (activeSessionIdRef.current !== sessionId) throw new Error(t('chat.slashSessionChanged'));
          if (intent.action === 'open_btw') {
            if (attachments?.length) throw new Error(t('errors.hookLocalActionAttachments'));
            await executeSlashAction(intent.action, intent.text, 'active', true, { sessionId, workspaceRoot: sessionWorkspaceRoot ?? '' });
            return;
          }
          if (intent.action === 'open_external_cli') {
            if (attachments?.length) throw new Error(t('errors.hookLocalActionAttachments'));
            await executeCollaborationCommand(intent.action, {
              sessionId, workspaceRoot: sessionWorkspaceRoot ?? '', text: intent.text,
              model: { providerId: providerId ?? '', modelId: modelId ?? '', ...(routeGroupId ? { routeGroupId } : {}), reasoningEffort: effectiveReasoningEffort },
            });
            return;
          }
          const modeControl = readComposerModeControl(intent);
          if (modeControl) {
            if (attachments?.length) throw new Error(t('errors.hookLocalActionAttachments'));
            const detail = await bridge.getSession?.(sessionId) ?? activeDetailRef.current;
            if (detail?.session.id !== sessionId) throw new Error(t('chat.slashSessionChanged'));
            const updated = await applyComposerModeControl(bridge, detail, modeControl);
            applyDetailFor(sessionId, (prev) => ({
              ...prev, goal: updated.goal, session: { ...prev.session, workMode: updated.session.workMode },
            }));
            setSessions((prev) => prev.map((item) => item.id === sessionId ? { ...item, workMode: updated.session.workMode } : item));
            if (!preserveDraft && activeSessionIdRef.current === sessionId) {
              setSessionDrafts((prev) => (prev[sessionId] === text ? { ...prev, [sessionId]: '' } : prev));
            }
            return;
          }
          assertModelChoiceCurrent();
          effectiveText = intent.text;
          commandBadge = intent.commands.join(' ');
          forcedSkillSlugs = intent.forcedSkillSlugs.length ? intent.forcedSkillSlugs : undefined;
          modeIntent = composerModeIntent(intent);
          if (intent.planForTurn && orchestratorPicker?.active && orchestratorPicker.phase === 'execute') throw new Error(t('errors.hookSwitchToPlanning'));
          if (intent.action === 'open_team') {
            if (session?.id !== sessionId || session.kind !== 'main') throw new Error(t('errors.hookTeamTaskMainSession'));
            if (!effectiveText.trim()) {
              if (attachments?.length) throw new Error(t('errors.hookTeamTaskForAttachments'));
              if (intent.goal || intent.forcedSkillSlugs.length) throw new Error(t('chat.slashNeedsTask'));
              await executeSlashAction('open_team', '', 'active', false, { sessionId, workspaceRoot: sessionWorkspaceRoot ?? '' });
              return;
            }
            picked = draft?.selection.kind === 'team'
              ? draft : selectAutomaticTeam(sessionId);
          } else if (intent.action) {
            if (attachments?.length) throw new Error(t('errors.hookLocalActionAttachments'));
            await executeSlashAction(intent.action, intent.text, 'active', true, { sessionId, workspaceRoot: sessionWorkspaceRoot ?? '' });
            return;
          }
          if (!effectiveText.trim() && (intent.planForTurn || intent.goal)) {
            if (intent.goal && !intent.planForTurn) {
              const currentGoal = activeDetailRef.current?.session.id === sessionId
                ? activeDetailRef.current.goal
                : null;
              if (currentGoal) {
                toast?.show({
                  tone: 'info',
                  message: t('chat.slashGoalCurrentStatus', {
                    objective: currentGoal.objective,
                    rounds: currentGoal.rounds ?? 0,
                    maxRounds: currentGoal.maxRounds ?? 20,
                  }),
                });
                return;
              }
              throw new Error(t('chat.slashGoalNeedsObjective'));
            }
            throw new Error(t('chat.slashNeedsTask'));
          }
        } else {
          const resolvedRes = await commandResolve({
            text,
            workspaceRoot: sessionWorkspaceRoot,
          });
          assertModelChoiceCurrent();
          if (isMcpPromptCommandText(text) && (!resolvedRes.ok || !resolvedRes.data?.matched)) {
            // 外部提示词取不到（缺参数、服务器未连接或命令未匹配）时如实报错，不把斜杠原文当普通消息发给模型；
            // 抛错交给下方 catch，发送链路据此把草稿与附件写回输入框（T-22）
            throw new Error(
              resolvedRes.ok
                ? t('errors.hookExternalPromptMissing')
                : (resolvedRes.message ?? t('errors.hookExternalPromptFailed')),
            );
          }
          if (resolvedRes.ok && resolvedRes.data?.matched) {
            const resolved = resolvedRes.data;
            if (resolved.kind === 'action') {
              const trimmedArgs = resolved.args.trim();
              if (resolved.actionId === 'open_guide' && trimmedArgs) {
                forcedSkillSlugs = ['guide'];
                commandBadge = '/guide';
                effectiveText = trimmedArgs;
                picked = undefined;
              } else if (resolved.actionId === 'open_team' && trimmedArgs) {
                if (session?.id !== sessionId || session.kind !== 'main') throw new Error(t('errors.hookTeamTaskMainSession'));
                picked = draft?.selection.kind === 'team'
                  ? draft : selectAutomaticTeam(sessionId);
                effectiveText = trimmedArgs;
              } else if (resolved.actionId === 'open_team' && attachments?.length) {
                throw new Error(t('errors.hookTeamTaskForAttachments'));
              } else if (resolved.actionId === 'toggle_plan' && trimmedArgs) {
                if (orchestratorPicker?.active && orchestratorPicker.phase === 'execute') throw new Error(t('errors.hookSwitchToPlanning'));
                modeIntent = { mode: 'plan' };
                effectiveText = trimmedArgs;
              } else if (
                resolved.actionId === 'set_goal' &&
                trimmedArgs &&
                !['clear', '清除', 'pause', '暂停', 'off', 'resume', '继续', 'on'].includes(
                  trimmedArgs.toLowerCase(),
                )
              ) {
                modeIntent = { mode: 'goal', objective: trimmedArgs };
                effectiveText = trimmedArgs;
              } else {
                if (attachments?.length) throw new Error(t('errors.hookLocalActionAttachments'));
                if (resolved.actionId === 'open_team' && (session?.id !== sessionId || session.kind !== 'main')) {
                  throw new Error(t('errors.hookTeamTaskMainSession'));
                }
                await executeSlashAction(resolved.actionId, trimmedArgs, 'active', resolved.actionId !== 'open_team', { sessionId, workspaceRoot: sessionWorkspaceRoot ?? '' });
                return;
              }
            } else if (resolved.kind === 'prompt') {
              effectiveText = resolved.expandedPrompt;
            } else if (resolved.kind === 'skill') {
              forcedSkillSlugs = [resolved.skillSlug];
              commandBadge = `/${resolved.command}`;
              effectiveText = resolved.userText
                ? `/${resolved.command} ${resolved.userText}`
                : `/${resolved.command}`;
            }
          }
        }
      }

      const hasExplicitSubagentModel = Boolean(
        picked?.selection.kind === 'subagent' &&
        picked.selection.model &&
        'providerId' in picked.selection.model,
      );
      if (!hasExplicitSubagentModel && (!providerId || !hasKey)) {
        const preflight = createProviderPreflightError(
          t('errors.hookModelProviderMissing'),
        );
        setHostError(preflight);
        // 3.0-SWM-4：这条错误已由顶栏红条呈现，输入台不得再渲染第二条同文红条。
        markComposerSendErrorSurfaced(preflight);
        // 让调用方知道「未受理」：输入台据此保留草稿与附件（T-22）。
        throw preflight;
      }

      await bridge.ensureSessionEvents?.(sessionId);
      assertModelChoiceCurrent();
      // 自动转引导/排队只在「待受理的首发投向主会话本身」时成立。单独派活时专员在子会话运行，
      // 主会话没有轮次收尾；若仅凭「首发种子待受理」就入队，第二条消息会永久滞留且没有「继续」入口。
      // 此时保持普通发送，让宿主按租约冲突如实拒绝，输入台据本次 requestId 恢复正文与附件。
      effectiveSendMode =
        mode ??
        (!internal &&
        !preserveDraft &&
        !picked &&
        hasLivePendingInitialDraftSeed(sessionId) &&
        pendingInitialSeedTargetsMainSession(sessionId)
          ? 'inject'
          : undefined);
      // 带附件一律走 queue（本轮结束后完整发送），不走 inject（工具步间隙注入）——注入器的契约是
      // 纯文本 `{role,content}`，附件只会退化成文件名提示，模型收不到真实内容。
      // **这里必须覆盖调用方显式传入的 mode**：运行态主按钮与回车都硬传 'inject'，只改自动判定
      // 会漏掉最常见的「运行中带附件再发一条」路径。queue 另带暂停/继续与取回入口。
      if (effectiveSendMode === 'inject' && (attachments?.length || modeIntent)) {
        effectiveSendMode = 'queue';
      }
      if (modeIntent?.mode === 'plan' && picked?.selection.kind === 'team' && !planMode) {
        // 预选团队入口要求计划锁已生效。运行中先保留输入台选队，避免改变当前轮。
        if (effectiveSendMode) picked = undefined;
        else {
          if (!bridge.setWorkMode) throw new Error(t('chat.sideSendUnavailable'));
          await bridge.setWorkMode({ sessionId, mode: 'plan' });
          planMode = true;
        }
      }
      if (picked?.selection.kind === 'subagent') {
        if (attachments?.length) throw new Error(t('errors.hookSoloDispatchTextOnly'));
        await runSelectedSubagent(sessionId, picked.selection, effectiveText, coordinatorModel);
      } else {
        if (picked?.selection.kind === 'team') {
          const current = activeDetailRef.current?.session;
          if (planMode || (current?.id === sessionId && current.workMode === 'plan')) {
            planMode = true;
            await deferSelectedTeam(sessionId, { requestId: picked.id, selection: picked.selection, coordinatorModel });
            if (collaborationDraftsRef.current[sessionId]?.id === picked.id) setCollaborationDraft(null, sessionId);
          } else {
            if (picked.selection.mode === 'auto' && effectiveSendMode) effectiveSendMode = 'queue';
            await startSelectedTeam({ id: picked.id, selection: picked.selection }, { sessionId }, coordinatorModel);
            if (picked.selection.mode === 'auto' && activeSessionIdRef.current === sessionId) handleOpenTeamBoard();
          }
        }
        const pendingRetry =
          !internal && !effectiveSendMode && !preserveDraft
            ? pendingRetryRequestIdsRef.current.get(sessionId)
            : undefined;
        const retryRequestId = pendingRetry && pendingRetry.text === effectiveText.trim() ? pendingRetry.requestId : undefined;
        if (pendingRetry && !retryRequestId && !internal && !effectiveSendMode) {
          pendingRetryRequestIdsRef.current.delete(sessionId);
        }
        const effectiveRequestId = effectiveSendMode
          ? undefined
          : retryRequestId ?? createDirectSendRequestId();
        assertModelChoiceCurrent();
        trackedSendRequestId = effectiveRequestId ?? null;
        reachedBridgeSend = true;
        const sent = await bridge.send({
        sessionId,
        text: internal ? effectiveText : packResolvedUserText(effectiveText, userMeta, planMode || modeIntent?.mode === 'plan', goalMode || Boolean(modeIntent?.objective), commandBadge),
        providerId,
        modelId,
        clearDraft: !preserveDraft,
        ...(routeGroupId ? { routeGroupId } : {}),
        reasoningEffort: effectiveReasoningEffort,
        ...(forcedSkillSlugs ? { forcedSkillSlugs } : {}),
        ...(modeIntent ? { modeIntent } : {}),
        ...(effectiveSendMode === 'queue'
          ? { sendMode: 'queue' as const }
          : effectiveSendMode === 'inject'
            ? { sendMode: 'inject' as const }
            : {}),
        ...(attachments && attachments.length > 0 ? { attachments } : {}),
        ...(internal ? { internal: true } : {}),
        // 直接发送按请求标识关联受理回执；排队/插话通道按核心契约不传 requestId。
        ...(effectiveRequestId ? { requestId: effectiveRequestId } : {}),
        });
        if (!preserveDraft) pendingRetryRequestIdsRef.current.delete(sessionId);
        if (sent.replayed && activeSessionIdRef.current === sessionId) {
          toast?.show({ tone: 'info', message: t('errors.hookMessageAlreadySent') });
        }
      }
      if (picked && !(planMode && picked.selection.kind === 'team') && collaborationDraftsRef.current[sessionId]?.id === picked.id) {
        setCollaborationDraft(null, sessionId);
      }
      // 只在宿主确认受理且未覆写用户后续新输入时清输入台草稿。
      if (!preserveDraft && activeSessionIdRef.current === sessionId) {
        setSessionDrafts((prev) =>
          prev[sessionId] === text ? { ...prev, [sessionId]: '' } : prev,
        );
      }
    } catch (err) {
      let accepted = false;
      if (reachedBridgeSend && !effectiveSendMode && trackedSendRequestId) {
        accepted = isSendRequestIdAccepted(sessionId, trackedSendRequestId);
        if (!accepted && bridge.getSession) {
          const postErrorDetail = await bridge.getSession(sessionId).catch(() => null);
          if (postErrorDetail && hasAcceptedInitialTurnInDetail(postErrorDetail, trackedSendRequestId)) {
            recordAcceptedSendRequestId(sessionId, trackedSendRequestId);
            accepted = true;
          }
        }
      }
      markComposerSendErrorAcceptance(err, accepted);
      if (activeSessionIdRef.current === sessionId) {
        if (!accepted && !internal && !effectiveSendMode && isConfigBlockedErrorLike(err)) {
          setBlockedSend({ sessionId, turnId, error: err, packedText, attachments });
        }
        setHostError(err);
        markComposerSendErrorSurfaced(err);
      }
      throw err;
    } finally {
      if (activeSessionIdRef.current === sessionId) {
        await refreshQueueSnapshot(sessionId, true);
      }
    }
  };

  return {
    handleCreateAndSend,
    handleSendInActiveSession,
    blockedSend,
    clearBlockedSend: () => setBlockedSend(null),
  };
}
