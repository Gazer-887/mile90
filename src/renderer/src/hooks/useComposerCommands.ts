import { t } from '@shared/i18n';
import { te } from '@shared/i18n/external-cli.js';
import { parseExternalCliCommand } from '@shared/external-cli-command.js';
import { DEFAULT_EXTERNAL_CLI_SETTINGS } from '@shared/desktop';
import { useCallback, useRef, useState } from 'react';
import type { BuiltinCommandActionId, ModelOrRouteTarget, OrchestratorPhase, PermissionMode, SetSessionOrchestratorInput, WorkMode } from '@shared/contracts';
import { getBridgeOrNull, requireBridge } from '@renderer/services/host-bridge';
import type { OrchestratorPickerProps } from '@renderer/components/chat/ModelPicker';
import { isLocalEndpoint } from '@renderer/components/settings/ProviderDraft';
import { resolveSupportedEfforts } from '@renderer/services/model-efforts';
import { sessionCompact } from '@renderer/services/command-host';
import { executeCollaborationCommand } from '@renderer/services/collaboration-command';
import type { ProductHelpMode } from '@renderer/components/common/ProductHelpDrawer';
import type { useWorkbenchActions } from './useWorkbenchActions';
import { type useWindowState, type useWindowActions } from './useThemeAndWindowSync';
import { type useSessionState, type useSessionOrganization } from './useSessionController';
import { type useComposerModel } from './useComposerModel';
import { type useCollaborationState } from './useCollaborationController';

export function useComposerCommands(
  windowState: ReturnType<typeof useWindowState>,
  sessionState: ReturnType<typeof useSessionState>,
  modelState: ReturnType<typeof useComposerModel>,
  collaborationState: ReturnType<typeof useCollaborationState>,
  windowActions: ReturnType<typeof useWindowActions>,
  organization: ReturnType<typeof useSessionOrganization>,
  workbench: ReturnType<typeof useWorkbenchActions>,
  onOpenHelpDrawer: (mode: ProductHelpMode) => void,
) {
  const { settings } = windowState;
  const {
    setHostError, activeProjectId, setSessions, activeDetail, activeDetailRef, toast,
    activeSessionIdRef, applyDetailFor, appMountedRef, activeWorkspaceRoot,
  } = sessionState;
  const {
    providers, modelMetadata, selectedProviderId, setSelectedProviderId, selectedModelId,
    setSelectedModelId, reasoningEffort, setReasoningEffort, modelReference,
    setNewSessionPermission, setNewSessionWorkMode, newSessionGoalEnabled,
    setNewSessionGoalEnabled, handleNewSessionGoalEnabledChange,
    newSessionRouteGroupId, setNewSessionRouteGroupId,
    composerHandleRef, newSessionComposerHandleRef,
  } = modelState;
  const { teamSnapshot, collaborationDrafts, setCollaborationDraft } = collaborationState;
  const { handleUpdateSettings, handleOpenSettings } = windowActions;
  const { handleNewSession } = organization;
  const { handleOpenTeamBoard, handleOpenCodeReview, handleOpenExternalCli, openBtw } = workbench;

  const [newSessionOrchestratorPhase, setNewSessionOrchestratorPhase] = useState<OrchestratorPhase | null>(null);
  const [savingModelChoice, setSavingModelChoice] = useState(false);
  const modelSavePending = useRef(false);
  // 发送可能在等待命令解析时碰到换模，旧渲染的回调不能再用原模型。
  const modelChoiceVersion = useRef(0);
  const renderedChoiceVersion = modelChoiceVersion.current;
  const assertModelChoiceCurrent = () => {
    if (modelSavePending.current || renderedChoiceVersion !== modelChoiceVersion.current) {
      throw new Error(t('errors.hookModelSelectionUpdating'));
    }
  };
  const selectedRouteId = activeDetail ? activeDetail.session.routeGroupId : newSessionRouteGroupId;
  const selectedRouteGroup = settings.modelRouteGroups.find(group => group.id === selectedRouteId);
  const regularMain = !activeDetail || activeDetail.session.kind === 'main';
  const { orchestrator: config } = settings;
  const orchestrationPhase = activeDetail ? activeDetail.orchestrator?.phase ?? 'plan' : newSessionOrchestratorPhase ?? 'plan';
  const orchestrationEnabled = activeDetail ? activeDetail.orchestrator?.enabled === true : newSessionOrchestratorPhase !== null;
  const running = activeDetail?.session.status === 'running' || activeDetail?.session.status === 'waitingApproval';
  const saveModelChoice = useCallback(async (sessionId: string, selection: {
    providerId: string | null; modelId: string | null; routeGroupId: string | null;
  }) => {
    if (modelSavePending.current) return false;
    modelChoiceVersion.current += 1;
    modelSavePending.current = true;
    setSavingModelChoice(true);
    try {
      const session = await requireBridge().setSessionModel({ sessionId, ...selection,
        ...(regularMain ? { disableOrchestration: true } : {}),
      });
      applyDetailFor(sessionId, prev => ({ ...prev, session,
        ...(prev.orchestrator ? { orchestrator: { ...prev.orchestrator, enabled: false } } : {}),
      }));
      return activeSessionIdRef.current === sessionId;
    } catch (error) {
      if (activeSessionIdRef.current === sessionId) setHostError(error);
      return false;
    } finally {
      modelChoiceVersion.current += 1;
      modelSavePending.current = false;
      setSavingModelChoice(false);
    }
  }, [activeSessionIdRef, applyDetailFor, regularMain, setHostError]);

  const handleSelectRouteGroup = (id: string) => {
    const sessionId = activeSessionIdRef.current;
    if (sessionId) void saveModelChoice(sessionId, { providerId: null, modelId: null, routeGroupId: id });
    else {
      if (newSessionOrchestratorPhase !== null || newSessionRouteGroupId !== id) modelChoiceVersion.current += 1;
      setNewSessionOrchestratorPhase(null);
      setNewSessionRouteGroupId(id);
    }
  };

  const resolveSlot = (target: ModelOrRouteTarget | null) => {
    if (!target) return null;
    const group = 'routeGroupId' in target ? settings.modelRouteGroups.find(group => group.id === target.routeGroupId) : null;
    const members = 'providerId' in target ? [target] : group?.members ?? [];
    const member = members.find(item => providers.some(provider =>
      provider.id === item.providerId && (provider.hasApiKey || isLocalEndpoint(provider.baseUrl)) &&
      (provider.defaultModelId === item.modelId || provider.models?.includes(item.modelId))));
    if (!member) return null;
    const label = group?.name ?? modelMetadata.find(meta => meta.providerId === member.providerId && meta.modelId === member.modelId)?.displayName ?? member.modelId;
    return { member, label };
  };
  const planner = regularMain ? resolveSlot(config.planner) : null;
  const executor = regularMain ? resolveSlot(config.executor) : null;
  const orchestrationAvailable = Boolean(planner && executor);
  const orchestrationActive = orchestrationEnabled && orchestrationAvailable;
  const stage = orchestrationPhase === 'plan' ? planner : executor;
  const orchestrationNeedsConfiguration = orchestrationEnabled && !orchestrationAvailable;
  const orchestrationMember = orchestrationActive ? stage?.member : undefined;
  const changeOrchestration = async (patch: Omit<SetSessionOrchestratorInput, 'sessionId'>) => {
    const sessionId = activeSessionIdRef.current;
    if (modelSavePending.current || !orchestrationAvailable) return;
    if (!sessionId) {
      modelChoiceVersion.current += 1;
      setNewSessionRouteGroupId(null);
      setNewSessionOrchestratorPhase(patch.phase ?? 'plan');
      return;
    }
    modelChoiceVersion.current += 1;
    modelSavePending.current = true;
    setSavingModelChoice(true);
    try {
      const detail = await requireBridge().setSessionOrchestrator({ sessionId, ...patch });
      applyDetailFor(sessionId, prev => ({ ...prev,
        orchestrator: detail.orchestrator,
        session: { ...prev.session, ...detail.session, routeGroupId: detail.session.routeGroupId ?? null },
      }));
    } catch (error) {
      if (activeSessionIdRef.current === sessionId) setHostError(error);
    } finally {
      modelChoiceVersion.current += 1;
      modelSavePending.current = false;
      setSavingModelChoice(false);
    }
  };
  const orchestratorPicker: OrchestratorPickerProps | undefined = regularMain ? {
    active: orchestrationEnabled,
    phase: orchestrationPhase,
    planner: planner?.label ?? null,
    executor: executor?.label ?? null,
    busy: savingModelChoice || running,
    onSelect: () => { if (!orchestrationActive) void changeOrchestration({ enabled: true }); },
    onSwitchPhase: () => void changeOrchestration({ phase: orchestrationPhase === 'plan' ? 'execute' : 'plan' }),
    onOpenSettings: () => handleOpenSettings('tools'),
  } : undefined;

  const resolveSelectedModel = useCallback((useOrchestration = true) => {
    if (useOrchestration && orchestrationNeedsConfiguration) {
      return { providerId: undefined, modelId: undefined, routeGroupId: undefined, hasKey: false, effectiveReasoningEffort: null };
    }
    if (useOrchestration && orchestrationMember) return {
      ...orchestrationMember, routeGroupId: undefined, hasKey: true,
      effectiveReasoningEffort: orchestrationMember.reasoningEffort ?? null,
    };
    if (selectedRouteGroup) {
      const available = selectedRouteGroup.members.find(member => providers.some(provider =>
        provider.id === member.providerId && (provider.hasApiKey || isLocalEndpoint(provider.baseUrl))));
      return { providerId: available?.providerId, modelId: available?.modelId, routeGroupId: selectedRouteGroup.id,
        hasKey: Boolean(available), effectiveReasoningEffort: available?.reasoningEffort ?? null };
    }
    const prov =
      providers.find((p) => p.id === selectedProviderId) ??
      providers.find((p) => p.hasApiKey) ??
      providers[0] ??
      null;
    const modelId = selectedModelId ?? prov?.defaultModelId ?? undefined;
    const meta = modelId
      ? modelMetadata.find(
          (m) => m.modelId === modelId && (!prov || m.providerId === prov.id),
        )
      : undefined;
    // 与输入台同一解析入口：端点不上报档位时，覆盖/推荐档位的选择同样有效，
    // 不再被端点元数据静默丢弃。
    const supported = resolveSupportedEfforts({
      provider: prov,
      modelId: modelId ?? null,
      reference: modelReference,
      meta: meta ?? null,
    });
    const effectiveReasoningEffort =
      reasoningEffort && supported && supported.includes(reasoningEffort)
        ? reasoningEffort
        : null;
    return {
      providerId: prov?.id,
      modelId,
      routeGroupId: undefined,
      // 本地回环端点免 Key（与设置页「本地端点免 Key」及宿主发送/测试连接口径一致），
      // 否则本地网关（如 magpie）会被发送前置校验误拦。
      hasKey: Boolean(prov?.hasApiKey) || Boolean(prov && isLocalEndpoint(prov.baseUrl)),
      effectiveReasoningEffort,
    };
  }, [providers, selectedProviderId, selectedModelId, modelMetadata, modelReference, reasoningEffort, selectedRouteGroup, orchestrationMember, orchestrationNeedsConfiguration]);

  /** 自动压缩关闭时，拦下已知会超过目标上下文窗口的切换。 */
  const handleSelectModel = useCallback(
    async (pid: string, mid: string) => {
      const meta = modelMetadata.find((m) => m.providerId === pid && m.modelId === mid);
      const targetWindow = meta?.contextWindowTokens ?? null;
      const used = activeDetail?.usage?.contextWindow?.usedTokens ?? null;
      // 只在两边都有真值时判断；未知就不拦（不拿未知当超限）。
      if (
        activeSessionIdRef.current &&
        targetWindow !== null &&
        used !== null &&
        used > targetWindow && !settings.autoCompact.enabled
      ) {
        toast?.show({
          tone: 'error',
          message: t('errors.hookModelContextExceeded', {
            used: Math.round(used / 1000),
            model: meta?.displayName ?? mid,
            window: Math.round(targetWindow / 1000),
          }),
        });
        return;
      }
      const sessionId = activeSessionIdRef.current;
      if (sessionId && !await saveModelChoice(sessionId, { providerId: pid, modelId: mid, routeGroupId: null })) return;
      if (!sessionId) {
        if (newSessionOrchestratorPhase !== null || newSessionRouteGroupId !== null || selectedProviderId !== pid || selectedModelId !== mid) {
          modelChoiceVersion.current += 1;
        }
        setNewSessionRouteGroupId(null);
        setNewSessionOrchestratorPhase(null);
      }
      setSelectedProviderId(pid);
      setSelectedModelId(mid);
      const nextEffort =
        meta?.defaultReasoningEffort && meta.reasoningEfforts?.includes(meta.defaultReasoningEffort)
          ? meta.defaultReasoningEffort
          : null;
      setReasoningEffort(nextEffort);
    },
    [modelMetadata, activeDetail, toast, settings.autoCompact.enabled, saveModelChoice, newSessionOrchestratorPhase, newSessionRouteGroupId, selectedProviderId, selectedModelId],
  );

  const handleNewSessionPermissionChange = (mode: PermissionMode) => {
    setNewSessionPermission(mode);
    if (settings.rememberPermissionMode && settings.lastPermissionMode !== mode) {
      void handleUpdateSettings({ ...settings, lastPermissionMode: mode });
    }
  };

  const handlePermissionModeChange = async (mode: PermissionMode) => {
    const sessionId = activeSessionIdRef.current;
    if (!sessionId) {
      handleNewSessionPermissionChange(mode);
      return;
    }
    try {
      const bridge = requireBridge();
      const updated = await bridge.setPermissionMode(sessionId, mode);
      applyDetailFor(sessionId, (prev) => ({ ...prev, session: { ...prev.session, ...updated } }));
      setSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
      if (settings.rememberPermissionMode && settings.lastPermissionMode !== mode) {
        void handleUpdateSettings({ ...settings, lastPermissionMode: mode });
      }
    } catch (err) {
      setHostError(err);
    }
  };

  /**
   * 切换 Plan 开关（与 Goal 持续推进正交）：
   * - 开启 plan 时不清除已有 Goal；
   * - 退出 plan 时若已有 active+continuation 的 Goal，回落为 goal 而非 chat。
   */
  const handleTogglePlanMode = async (mode: WorkMode) => {
    const sessionId = activeSessionIdRef.current;
    if (!sessionId) return;
    try {
      const bridge = requireBridge();
      if (!bridge.setWorkMode) return;
      const detail =
        activeDetailRef.current?.session.id === sessionId ? activeDetailRef.current : activeDetail;
      const hasActiveGoal =
        detail?.goal?.status === 'active' && detail?.goal?.continuation === true;
      const resolvedMode: WorkMode =
        mode === 'plan' ? 'plan' : hasActiveGoal ? 'goal' : mode === 'goal' ? 'goal' : 'chat';
      const updated = await bridge.setWorkMode({ sessionId, mode: resolvedMode });
      const leavingPlan = detail?.session.workMode === 'plan' && updated.workMode !== 'plan';
      if (leavingPlan && collaborationDrafts[sessionId]?.selection.kind === 'team') setCollaborationDraft(null, sessionId);
      applyDetailFor(sessionId, (prev) => ({ ...prev, session: { ...prev.session, ...updated },
        ...(leavingPlan ? { pendingPlanTeam: null } : {}),
      }));
      setSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
    } catch (err) {
      setHostError(err);
    }
  };

  /**
   * 在已有会话输入台正交开关「持续推进（Goal）」：
   * - 处于 plan 态开启时保持只读锁（workMode 仍为 plan），等计划获批后自动点火；
   * - 关闭时暂停 Goal 续行，仅当处于 goal 态时切回 chat。
   */
  const handleToggleComposerGoal = async (next: boolean) => {
    const sessionId = activeSessionIdRef.current;
    if (!sessionId) return;
    try {
      const bridge = requireBridge();
      const detail =
        activeDetailRef.current?.session.id === sessionId ? activeDetailRef.current : activeDetail;
      const currentMode = detail?.session.workMode ?? 'chat';
      const existingGoal = detail?.goal ?? null;

      if (next) {
        if (bridge.setSessionGoal) {
          const objective =
            existingGoal?.objective?.trim() ||
            detail?.session.title?.trim() ||
            t('chat.defaultGoalObjective');
          const goal = await bridge.setSessionGoal({
            sessionId,
            objective,
            status: 'active',
            continuation: true,
          });
          applyDetailFor(sessionId, (prev) => ({ ...prev, goal }));
        }
        if (currentMode !== 'plan' && currentMode !== 'goal' && bridge.setWorkMode) {
          const updated = await bridge.setWorkMode({ sessionId, mode: 'goal' });
          applyDetailFor(sessionId, (prev) => ({ ...prev, session: { ...prev.session, ...updated } }));
          setSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
        }
      } else {
        if (existingGoal && bridge.setSessionGoal) {
          const goal = await bridge.setSessionGoal({
            sessionId,
            objective: existingGoal.objective,
            status: 'paused',
            continuation: false,
          });
          applyDetailFor(sessionId, (prev) => ({ ...prev, goal }));
        }
        if (currentMode === 'goal' && bridge.setWorkMode) {
          const updated = await bridge.setWorkMode({ sessionId, mode: 'chat' });
          applyDetailFor(sessionId, (prev) => ({ ...prev, session: { ...prev.session, ...updated } }));
          setSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
        }
      }
    } catch (err) {
      setHostError(err);
    }
  };

  /** 清除会话目标：objective=null 即整条清除，若处于 goal 模式一并退回 chat 使边框与仪表盘收起。 */
  const handleClearGoal = async () => {
    const sessionId = activeSessionIdRef.current;
    if (!sessionId) return;
    try {
      const bridge = requireBridge();
      if (!bridge.setSessionGoal) return;
      const goal = await bridge.setSessionGoal({ sessionId, objective: null });
      applyDetailFor(sessionId, (prev) => ({ ...prev, goal }));
      if (activeDetailRef.current?.session.workMode === 'goal' && bridge.setWorkMode) {
        const updated = await bridge.setWorkMode({ sessionId, mode: 'chat' });
        applyDetailFor(sessionId, (prev) => ({ ...prev, session: { ...prev.session, ...updated } }));
        setSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
      }
    } catch (err) {
      if (appMountedRef.current && activeSessionIdRef.current === sessionId) {
        setHostError(err);
      }
    }
  };

  /** 切换目标自动续行：同步更新 status 与 workMode，暂停后点继续可真正恢复推进。 */
  const handleToggleGoalContinuation = async (next: boolean) => {
    const sessionId = activeSessionIdRef.current;
    if (!sessionId) return;
    try {
      const bridge = requireBridge();
      if (!bridge.setSessionGoal) return;
      const goal = await bridge.setSessionGoal({
        sessionId,
        // objective 传当前值：setSessionGoal 以 objective 为主键语义，传 null 会清除目标。
        objective: activeDetailRef.current?.goal?.objective ?? null,
        status: next ? 'active' : 'paused',
        continuation: next,
      });
      applyDetailFor(sessionId, (prev) => ({ ...prev, goal }));
      const currentMode = activeDetailRef.current?.session.workMode ?? 'chat';
      if (next && goal?.status === 'active' && currentMode === 'chat' && bridge.setWorkMode) {
        const updated = await bridge.setWorkMode({ sessionId, mode: 'goal' });
        applyDetailFor(sessionId, (prev) => ({ ...prev, session: { ...prev.session, ...updated } }));
        setSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
      }
    } catch (err) {
      if (appMountedRef.current && activeSessionIdRef.current === sessionId) {
        setHostError(err);
      }
    }
  };

  const applyActiveGoalObjective = async (sessionId: string, objective: string) => {
    const bridge = requireBridge();
    if (bridge.setSessionGoal) {
      const goal = await bridge.setSessionGoal({
        sessionId,
        objective,
        status: 'active',
        continuation: true,
      });
      applyDetailFor(sessionId, (prev) => ({ ...prev, goal }));
    }
    const currentMode = activeDetailRef.current?.session.workMode ?? 'chat';
    if (currentMode !== 'plan' && currentMode !== 'goal' && bridge.setWorkMode) {
      const updated = await bridge.setWorkMode({ sessionId, mode: 'goal' });
      applyDetailFor(sessionId, (prev) => ({ ...prev, session: { ...prev.session, ...updated } }));
      setSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
    }
  };

  const executeSlashAction = async (
    actionId: BuiltinCommandActionId,
    args: string,
    target: 'active' | 'new',
    direct = false,
    origin?: { sessionId: string; workspaceRoot: string },
  ): Promise<boolean> => {
    const trimmedArgs = args.trim();
    const lowerArgs = trimmedArgs.toLowerCase();
    const actionSessionId = origin?.sessionId ?? (target === 'active' ? activeSessionIdRef.current : null);
    const actionWorkspaceRoot = origin?.sessionId === actionSessionId
      ? origin.workspaceRoot : target === 'active'
        ? activeDetailRef.current?.session.workspaceRoot ?? activeWorkspaceRoot ?? null
        : activeWorkspaceRoot ?? null;

    switch (actionId) {
      case 'toggle_plan': {
        if (orchestrationEnabled) {
          setHostError(new Error(t('errors.hookSwitchOrchestratorPhase')));
          return true;
        }
        if (target === 'active') {
          const isPlan = activeDetailRef.current?.session.workMode === 'plan';
          await handleTogglePlanMode(trimmedArgs ? 'plan' : isPlan ? 'chat' : 'plan');
        } else {
          setNewSessionWorkMode((prev) => (trimmedArgs ? 'plan' : prev === 'plan' ? 'chat' : 'plan'));
        }
        return true;
      }
      case 'set_goal': {
        if (!trimmedArgs) {
          if (target === 'active') {
            const detail = activeDetailRef.current;
            const isGoal =
              detail?.session.workMode === 'goal' ||
              (detail?.goal?.status === 'active' && detail?.goal?.continuation === true);
            await handleToggleComposerGoal(!isGoal);
          } else {
            handleNewSessionGoalEnabledChange(!newSessionGoalEnabled);
          }
          return true;
        }
        if (lowerArgs === 'clear' || lowerArgs === '清除') {
          if (target === 'active') {
            await handleClearGoal();
            if (activeDetailRef.current?.session.workMode === 'goal') {
              await handleTogglePlanMode('chat');
            }
          } else {
            handleNewSessionGoalEnabledChange(false);
          }
          return true;
        }
        if (lowerArgs === 'pause' || lowerArgs === '暂停' || lowerArgs === 'off') {
          if (target === 'active') {
            await handleToggleComposerGoal(false);
          } else {
            handleNewSessionGoalEnabledChange(false);
          }
          return true;
        }
        if (lowerArgs === 'resume' || lowerArgs === '继续' || lowerArgs === 'on') {
          if (target === 'active') {
            await handleToggleComposerGoal(true);
          } else {
            handleNewSessionGoalEnabledChange(true);
          }
          return true;
        }
        if (target === 'active' && activeSessionIdRef.current) {
          await applyActiveGoalObjective(activeSessionIdRef.current, trimmedArgs);
        } else {
          setNewSessionGoalEnabled(true);
          setNewSessionWorkMode((prev) => (prev === 'plan' ? prev : 'goal'));
        }
        return true;
      }
      case 'compact_session': {
        const sessionId = activeSessionIdRef.current;
        if (target === 'new' || !sessionId) {
          toast?.show({ tone: 'info', message: t('errors.hookNoContextToCompact') });
          return true;
        }
        const res = await sessionCompact({
          sessionId,
          focus: trimmedArgs || null,
        });
        if (res.ok && res.data) {
          toast?.show({
            tone: res.data.compacted ? 'success' : 'info',
            message: res.data.compacted
              ? t('errors.hookContextCompacted', { count: res.data.droppedCount })
              : t('errors.hookContextAlreadyCompact'),
          });
        } else {
          toast?.show({ tone: 'error', message: res.message ?? t('errors.hookCompactFailed') });
        }
        return true;
      }
      case 'open_btw': {
        const parentId = actionSessionId;
        if (target !== 'active' || !parentId) throw new Error(t('errors.hookBtwMainSession'));
        const bridge = requireBridge();
        if (!bridge.createSideSession) throw new Error(t('errors.hookBtwUnavailable'));
        const { providerId, modelId, routeGroupId, hasKey, effectiveReasoningEffort } = resolveSelectedModel(false);
        if (!providerId || !modelId || !hasKey) throw new Error(t('errors.hookBtwModelMissing'));
        await executeCollaborationCommand('open_btw', {
          sessionId: parentId, workspaceRoot: actionWorkspaceRoot ?? '', text: trimmedArgs,
          model: { providerId, modelId, ...(routeGroupId ? { routeGroupId } : {}), reasoningEffort: effectiveReasoningEffort },
        }, { onBtwCreated: (id, sideId) => { if (activeSessionIdRef.current === id) openBtw(id, sideId); } });
        return true;
      }
      case 'open_team': {
        const sessionId = actionSessionId;
        const composer = target === 'active' ? composerHandleRef.current : newSessionComposerHandleRef.current;
        try {
          if (direct) {
            if (target !== 'active' || !sessionId) throw new Error(t('errors.hookTeamTaskMainSession'));
            if (!trimmedArgs) throw new Error(t('chat.slashNeedsTask'));
            const { providerId, modelId, routeGroupId, hasKey, effectiveReasoningEffort } = resolveSelectedModel(false);
            if (!providerId || !modelId || !hasKey) throw new Error(t('errors.hookModelProviderMissing'));
            await executeCollaborationCommand('open_team', {
              sessionId, workspaceRoot: actionWorkspaceRoot ?? '', text: trimmedArgs,
              model: { providerId, modelId, ...(routeGroupId ? { routeGroupId } : {}), reasoningEffort: effectiveReasoningEffort },
            }, { selection: collaborationDrafts[sessionId]?.selection, requestId: collaborationDrafts[sessionId]?.id, sendRequestId: crypto.randomUUID() });
            return true;
          }
          if (target === 'active' && sessionId) {
            const lookup = requireBridge().teamGetBySession;
            const team = lookup ? await lookup(sessionId) : teamSnapshot.team;
            if (activeSessionIdRef.current !== sessionId) return true;
            if (team && !team.archivedAt) {
              handleOpenTeamBoard();
              return true;
            }
          }
          if (!composer?.openTeamPicker) return false;
          composer.openTeamPicker();
          return true;
        } catch (error) {
          if (activeSessionIdRef.current === sessionId) setHostError(error);
          throw error;
        }
      }
      case 'open_model_picker': {
        if (trimmedArgs) {
          for (const provider of providers) {
            if (!(provider.hasApiKey || isLocalEndpoint(provider.baseUrl))) continue;
            const ids = new Set<string>();
            if (provider.defaultModelId) ids.add(provider.defaultModelId);
            for (const id of provider.models ?? []) {
              if (id && id.trim()) ids.add(id.trim());
            }
            for (const modelId of ids) {
              const displayName =
                modelMetadata.find(
                  (meta) => meta.providerId === provider.id && meta.modelId === modelId,
                )?.displayName ?? modelId;
              if (
                modelId.toLowerCase() === lowerArgs ||
                displayName.toLowerCase() === lowerArgs
              ) {
                handleSelectModel(provider.id, modelId);
                toast?.show({ tone: 'success', message: t('errors.hookModelChanged', { name: displayName }) });
                return true;
              }
            }
          }
          toast?.show({
            tone: 'info',
            message: t('errors.hookModelNoExactMatch', { query: trimmedArgs }),
          });
        } else {
          const handle = target === 'active' ? composerHandleRef.current : newSessionComposerHandleRef.current;
          handle?.openModelPicker?.();
        }
        return true;
      }
      case 'new_session': {
        handleNewSession(activeProjectId);
        return true;
      }
      case 'open_skills': {
        handleOpenSettings('agents-skills');
        return true;
      }
      case 'open_mcp': {
        handleOpenSettings('agents-mcp');
        return true;
      }
      case 'open_commands': {
        handleOpenSettings('agents-commands');
        return true;
      }
      case 'open_review': {
        if (target !== 'active' || !activeSessionIdRef.current) {
          toast?.show({ tone: 'info', message: t('workbench.reviewNeedsSession') });
          return true;
        }
        handleOpenCodeReview(trimmedArgs || null);
        return true;
      }
      case 'open_help': {
        onOpenHelpDrawer('help');
        return true;
      }
      case 'open_guide': {
        onOpenHelpDrawer('guide');
        return true;
      }
      case 'open_external_cli': {
        if (direct) {
          await executeCollaborationCommand('open_external_cli', {
            sessionId: actionSessionId ?? '', workspaceRoot: actionWorkspaceRoot ?? '', text: trimmedArgs,
            model: { providerId: '', modelId: '' },
          });
          return true;
        }
        const plan = parseExternalCliCommand(trimmedArgs);
        if (plan.kind === 'invalid') {
          toast?.show({ tone: 'error', message: plan.error ?? te('commandPromptRequired') });
          return true;
        }
        if (plan.kind === 'help' || plan.kind === 'list') {
          if (target === 'active' && activeSessionIdRef.current) handleOpenExternalCli();
          else handleOpenSettings('agents-external-cli');
          return true;
        }
        if (plan.kind === 'status' || plan.kind === 'diff') {
          if (target === 'active' && activeSessionIdRef.current) handleOpenExternalCli(plan.taskId ?? null);
          else handleOpenSettings('agents-external-cli');
          return true;
        }
        const bridge = getBridgeOrNull();
        if (plan.kind === 'stop') {
          if (!bridge?.externalCliStop) {
            toast?.show({ tone: 'error', message: te('bridgeUnavailable') });
            return true;
          }
          try {
            await bridge.externalCliStop(plan.taskId!);
            if (target === 'active' && activeSessionIdRef.current) {
              handleOpenExternalCli(plan.taskId ?? null);
            }
          } catch (error) {
            setHostError(error);
          }
          return true;
        }
        const externalCliSettings = settings.externalCli ?? DEFAULT_EXTERNAL_CLI_SETTINGS;
        if (!externalCliSettings.enabled) {
          toast?.show({ tone: 'info', message: te('cliDisabled') });
          return true;
        }
        if (!bridge?.externalCliDispatch) {
          toast?.show({ tone: 'error', message: te('bridgeUnavailable') });
          return true;
        }
        try {
          let profileId = plan.profileId;
          if (!profileId) {
            profileId = externalCliSettings.profiles.find((profile) => profile.enabled)?.id;
          }
          if (!profileId && bridge.externalCliScanInstalled) {
            const scanned = await bridge.externalCliScanInstalled();
            profileId = scanned.find((item) => item.detected)?.id;
          }
          if (!profileId) {
            toast?.show({ tone: 'info', message: te('composerNoProfile') });
            handleOpenSettings('agents-external-cli');
            return true;
          }
          const task = await bridge.externalCliDispatch({
            profileId,
            prompt: plan.prompt!,
            mode: plan.mode ?? externalCliSettings.defaultMode,
            delivery: plan.delivery ?? 'worker',
            workspaceRoot: actionWorkspaceRoot,
            sessionId: actionSessionId,
          });
          if (actionSessionId && activeSessionIdRef.current === actionSessionId) {
            handleOpenExternalCli(task.taskId);
          } else {
            toast?.show({ tone: 'success', message: te('taskQueued', { name: task.name }) });
          }
        } catch (error) {
          if (direct) throw error;
          setHostError(error);
        }
        return true;
      }
    }
    return false;
  };

  return {
    resolveSelectedModel, handleSelectModel, handleSelectRouteGroup, selectedRouteGroup, handleNewSessionPermissionChange,
    orchestratorPicker, newSessionOrchestratorPhase, setNewSessionOrchestratorPhase, savingModelChoice, assertModelChoiceCurrent,
    handlePermissionModeChange, handleTogglePlanMode, handleToggleComposerGoal,
    handleClearGoal, handleToggleGoalContinuation,
    executeSlashAction, handleOpenTeamBoard,
  };
}
