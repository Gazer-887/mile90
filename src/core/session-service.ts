import type { McpResourceReadPort } from './session/mention-context.js';
import { translate } from '../shared/i18n/index.js';
import type {
  ApprovalDecision, ApprovalRequest, AttachmentInput, BatchSetSessionArchivedInput,
  BatchSetSessionArchivedResult, BatchSoftDeleteSessionsInput, BatchSoftDeleteSessionsResult,
  BatchRestoreSessionsInput, BatchRestoreSessionsResult, BatchPurgeSessionsInput,
  BatchPurgeSessionsResult, CollaborationModelChoice,
  CompactSessionInput, CompactSessionResult, ContextXraySnapshot, GoalCheckpoint, ModelTarget,
  CreateProjectInput, CreateSessionInput, CreateSideSessionInput, FileChange,
  InspectAttachmentInput, InspectAttachmentResult, JsonValue, Message, PermissionMode,
  RenameProjectInput, RenameSessionInput, RenameSessionSectionInput,
  CreateSessionSectionInput, DeleteSessionInput, DeleteSessionSectionInput,
  MoveSessionToSectionInput, RemoveProjectInput, SetSessionArchivedInput,
  SetSessionPinnedInput, SetSessionStarredInput, PolishTextInput, PolishTextResult,
  Project, ProviderConfigPublic, ProviderKeyStatus, RawProviderUsageInput,
  SessionSection, ResumeSessionInput, ResumeSessionResult, QueuedMessageRecord, RunEvent,
  RunEventType, SaveDraftInput, SaveProviderConfigInput, SendMessageInput,
  SendMessageResult, Session, SessionDetail, SessionQueueSnapshot, SessionDraft, PendingPlanTeam,
  SessionGoal, SessionUsageSummary, CompactionStatus, SetContextBlockInput, SetPendingPlanTeamInput, SetProviderKeyInput, WorkMode,
  SetSessionGoalInput, SetSessionModelInput, SetWorkModeInput, StopSessionResult, SubmitApprovalInput,
  TodoItem, TurnContinuationCheckpoint, TurnStatus, UsageRecord, UserQuestion, UserQuestionRequest,
  SubmitUserQuestionInput,
} from '../shared/contracts.js';
import type { RuleRegistry } from './skills/rule-registry.js';
import type { SkillRegistry } from './skills/skill-registry.js';
import type { HookEngine } from './hooks/hook-engine.js';
import type { SessionTimerService } from './scheduler/session-timer-service.js';
import { CoreError, notFound, unsupported, localizedValidationError, validationError } from './errors.js';
import { readRouteGroupId, routeGroupKey } from './provider/model-router.js';
import type { OrchestratorHandoff, OrchestratorPhase, SetSessionOrchestratorInput } from '../shared/contracts/routing.js';
import {
  getSessionOrchestration, initializeSessionOrchestrationInTx, requestOrchestrationHandoff, updateSessionOrchestrationInTx,
} from './session/orchestrator.js';
import {
  clearPendingPlanTeamInTx, readPendingPlanTeam, setPendingPlanTeam, settlePendingPlanTeam,
  type ApprovedPlanExit, type PlanTeamApproval, type PlanTeamSnapshot,
} from './session/pending-plan-team.js';
import type { AppendRunEventInput, StoragePort, WorkbenchPort } from './ports.js';
import { compactSession, compactSessionWithHooks, readCompactionShadow } from './session/context-and-compact.js';
import { stopBackgroundCompaction, syncBackgroundCompactionSettings } from './session/background-compaction.js';
import type {
  TeamTurnHooks, SubagentTurnHooks, MemoryTurnHooks, SessionServiceOptions,
  RegisterInteractiveApprovalOptions, RequestApprovalInput, RequestApprovalOutcome,
  RecordToolMessageInput,
} from './session/session-types.js';
import {
  type SessionDeleteAuditEntry, recordSessionDeleteAudit, listSessionDeleteAudits,
} from './session/session-delete-audit.js';
import { compactionSessionIds, invalidateShadowsForModelChange, newId, type ReclaimOwner, SessionRuntimeState } from './session/session-state.js';
import {
  requestAndAuditApproval, recordAutoApprovalAudit, registerInteractiveApproval,
  submitInteractiveApproval, askUserQuestions, submitUserQuestion, listPendingQuestions,
  listPendingApprovals, extendApprovalTimeout,
} from './session/approval-and-question.js';
import {
  listProviderConfigs, saveProviderConfig, deleteProviderConfig, hasProviderKey,
  setProviderKey, deleteProviderKey, getWorkbenchPort, inspectAttachment, cancelPolish,
  polishText,
} from './session/model-and-attachments.js';
import { executeSessionTurn, scheduleForcedStop, settleForcedStop, USER_STOP } from './session/turn-execution.js';
import {
  DEFAULT_GOAL_MAX_ROUNDS, cancelGoalRetry, clearGoalCheckpointInTx, dismissGoalCheckpoint, disposeGoalRecovery,
  forgetGoalWork, listInterruptedGoals, markGoalCheckpointHandledInTx, resumeGoalCheckpoint,
} from './session/goal-controller.js';
import {
  clearTurnContinuationInTx, dismissTurnContinuation, listTurnContinuations, resumeTurnContinuation,
} from './session/turn-continuation.js';
import {
  createSubagentRunner, createTeamRunner, resolveCollaborationChoice,
  resolveCollaborationModel,
} from './session/collaboration-runner.js';
import {
  getQueueSnapshot, enqueueMessage, listQueuedMessages, removeQueuedMessage,
  reclaimQueuedMessage, peekQueuedMessage, releaseQueuedReclaim,
  releaseQueuedReclaimsForOwner, notifyQueueChanged, pauseQueue, resumeQueue,
  isQueuePaused, scheduleNextQueued,
} from './session/queue-controller.js';
import {
  subscribeAll, subscribe, listEvents, runFencedTurnWrite, emitEvent, recordUsage,
  recordAuxiliaryUsage, getContextXray, setContextBlock, getSessionUsage, getCompactionStatus,
  recordFileChange, recordManualFileChange, recordFileSnapshot, recordToolMessage, appendEventForTx, notifySubscribers,
} from './session/session-events.js';
import {
  getDraftAttachments, setDraftAttachments, clearAcceptedDraft,
} from './session/session-drafts.js';

export {
  SESSION_DELETE_AUDITS_STATE_KEY,
  MAX_SESSION_DELETE_AUDITS,
  type SessionDeleteAuditEntry,
} from './session/session-delete-audit.js';

export { SESSION_COMPACT_KEY_PREFIX, buildEnvironmentAndInstructionParts } from './session/context-and-compact.js';

export {
  type TeamTurnHooks,
  type SubagentTurnHooks,
  type MemoryTurnHooks,
  type TurnToolDescription,
  type SessionServiceOptions,
  type RegisterInteractiveApprovalOptions,
  type RequestApprovalInput,
  type RequestApprovalOutcome,
  type RecordToolMessageInput,
} from './session/session-types.js';

import { assertBtwInteractive, createBtwSession, readBtwPrefix } from './session/btw-session.js';
import {
  parseSessionWorktreeInfo,
  sessionWorktreeStateKey,
} from '../shared/contracts/session-runtime.js';
import {
  applyTimeTravel as applyTimeTravelPlan,
  previewTimeTravel as previewTimeTravelPlan,
  type TimeTravelPorts,
} from './session/time-travel.js';

export { type TimeTravelPorts } from './session/time-travel.js';

export { createCoreRendererBridge } from './session/renderer-bridge.js';

export class SessionService {
  clearProviderRouteCooldown(providerId: string): void {
    this.state.modelRouter.clearProviderCooldown(providerId);
  }

  readonly storage: StoragePort;
  readonly processId: string;
  executeCommandDirect?: (input: unknown, context: {
    sessionId: string;
    turnId: string;
    callId: string;
  }) => Promise<JsonValue>;
  private readonly state: SessionRuntimeState;
  private closeCommandShell?: (sessionId: string) => void;
  private onSessionArchivedCleanup?: (sessionId: string) => void;
  private onSessionDeletedCleanup?: (sessionId: string, permanent: boolean) => void;
  private onSessionCredentialInvalidated?: (sessionId: string) => void;
  /** createToolExecutor 与会话审批使用同一时间源校验授权到期时间。 */
  private readonly clock: SessionRuntimeState['clock'];
  private sessionTimers: SessionTimerService | null = null;

  private readonly onPermanentSessionDeleted?: (sessionId: string, worktreeState?: unknown) => void;

  constructor(options: SessionServiceOptions & {
    onPermanentSessionDeleted?: (sessionId: string, worktreeState?: unknown) => void;
  }) {
    this.onPermanentSessionDeleted = options.onPermanentSessionDeleted;
    this.state = new SessionRuntimeState(options, this, (input, acceptance, goalAttempt) =>
      executeSessionTurn(this.state, input, acceptance, undefined, goalAttempt));
    this.storage = this.state.storage;
    this.processId = this.state.processId;
    this.clock = this.state.clock;
  }

  attachMcpResourcePort(port: McpResourceReadPort | null): void {
    this.state.mcpResourcePort = port;
  }

  attachHookEngine(hookEngine: HookEngine | null): void {
    this.state.hookEngine = hookEngine;
  }

  attachSkillRegistries(
    skillRegistry: SkillRegistry | null,
    ruleRegistry: RuleRegistry | null,
  ): void {
    this.state.skillRegistry = skillRegistry;
    this.state.ruleRegistry = ruleRegistry;
  }

  /**
   * 团队钩子晚绑定：宿主先建 SessionService（有很多入参依赖），再建 TeamService，
   * 然后把 team 的运行端口反向接回来。允许 null 摘除（退出/测试）。
   */
  attachTeamHooks(hooks: TeamTurnHooks | null): void {
    this.state.teamHooks = hooks;
  }

  attachSubagentHooks(hooks: SubagentTurnHooks | null): void {
    this.state.subagentHooks = hooks;
  }

  attachMemoryHooks(hooks: MemoryTurnHooks | null): void {
    this.state.memoryHooks = hooks;
  }

  /**
   * 定时唤醒服务晚绑定（M12-1）：与团队/子代理钩子同一种接法——
   * 服务本身要等 SessionService 建好才能拿到 `wake` 回调。
   */
  attachSessionTimers(timers: SessionTimerService | null): void {
    this.state.sessionTimers = timers;
    this.sessionTimers = timers;
  }

  /**
   * 定时器到点唤醒（M12-1）：由 SessionTimerService 在扫描时回调。
   *
   * 会话正忙时写进待唤醒槽，由本轮 `finally` 在释放租约后优先消费——
   * 直接发会撞 `LEASE_CONFLICT`，丢掉则等于闹钟白定。
   * 返回 true = 已唤醒或已入槽；false = 会话不存在/已删。
   */
  dispatchInternalWakeup(input: { sessionId: string; prompt: string; timerId: string }): boolean {
    const session = this.storage.getSession(input.sessionId);
    if (!session || session.deletedAt) return false;
    const busy =
      this.state.activeRuns.has(input.sessionId) ||
      this.state.startingQueuedMessages.has(input.sessionId) ||
      session.activeTurnId !== null;
    if (busy) {
      const existing = this.state.pendingWakeups.get(input.sessionId);
      const isWorkerAggregation =
        existing &&
        (existing.timerId.startsWith('ext_worker_') || input.timerId.startsWith('ext_worker_'));
      const nextPrompt = isWorkerAggregation
        ? `${existing.prompt}\n\n${input.prompt}`
        : input.prompt;
      // 非外部 CLI 并发唤醒槽里仍只留最新一条；多条外部 CLI 完成唤醒并发到达时合并排队，避免丢报告。
      const timerId = existing?.timerId.startsWith('ext_worker_') ? existing.timerId : input.timerId;
      this.state.pendingWakeups.set(input.sessionId, { prompt: nextPrompt, timerId });
      return true;
    }
    void executeSessionTurn(this.state, {
      sessionId: input.sessionId, text: input.prompt, internal: true,
    }).catch(() => {
      // 唤醒失败不复活定时器（已标 fired）：再试只会重复喂同一段提示词。
    });
    return true;
  }

  /**
   * 早取消分流（M12-1）。
   *
   * 只有**用户主动发话**（含排队/插话）与**非内部续跑**才取消 `any` 与 `never`；
   * 带来源 id 的回调走 `notifyTimerSender`，只精确取消自己的那一个。
   * `continueGoal`、阶段交接与定时器自身**绝不**触发早取消——
   * 否则模型刚定闹钟就被自己的续行取消掉。
   */
  private cancelTimersOnUserInput(sessionId: string): void {
    this.sessionTimers?.cancelByCondition(sessionId, null);
  }

  /** 后台任务/子代理回调：只取消 `cancel_token` 精确等于 `senderId` 的定时器。 */
  notifyTimerSender(sessionId: string, senderId: string): void {
    this.sessionTimers?.cancelByCondition(sessionId, senderId);
  }

  /** 供工具层与界面读取当前会话的定时器。 */
  get sessionTimerService(): SessionTimerService | null {
    return this.sessionTimers;
  }

  createSubagentRunner(): {
    runTurn(input: { sessionId: string; text: string; modelId?: string | null; providerId?: string | null; model?: CollaborationModelChoice | null; coordinatorModel?: ModelTarget }): Promise<{ output: string }>;
    cancel(sessionId: string): void;
    isRunning(sessionId: string): boolean;
  } {
    return createSubagentRunner(this.state);
  }

  createTeamRunner(): {
    runTurn(input: { sessionId: string; text: string; modelId?: string | null; providerId?: string | null; model?: CollaborationModelChoice | null; coordinatorModel?: ModelTarget }): Promise<void>;
    inject(input: { sessionId: string; text: string }): void;
    cancel(sessionId: string): void;
    isRunning(sessionId: string): boolean;
  } {
    return createTeamRunner(this.state);
  }

  public async resolveCollaborationChoice(
    sessionId: string,
    choice?: CollaborationModelChoice | null,
    defaults?: { providerId?: string | null; modelId?: string | null },
    coordinatorModel?: ModelTarget,
  ): Promise<ModelTarget> {
    return resolveCollaborationChoice(this.state, sessionId, choice, defaults, coordinatorModel);
  }

  public resolveCollaborationModel(
    sessionId: string,
    choice?: CollaborationModelChoice | null,
    defaults?: { providerId?: string | null; modelId?: string | null },
    coordinatorModel?: ModelTarget,
  ): ModelTarget {
    return resolveCollaborationModel(this.state, sessionId, choice, defaults, coordinatorModel);
  }

  listProjects(): Project[] {
    return this.storage.listProjects();
  }

  createProject(input: CreateProjectInput): Project {
    return this.storage.createProject(input);
  }

  selectProject(projectId: string | null): { activeProject: Project | null } {
    this.storage.setActiveProjectId(projectId);
    const activeProject = projectId === null ? null : this.storage.getProject(projectId);
    return { activeProject };
  }

  getActiveProject(): Project | null {
    const id = this.storage.getActiveProjectId();
    return id === null ? null : this.storage.getProject(id);
  }

  listSessions(projectId?: string | null): Session[] {
    const now = this.clock.nowIso();
    return this.storage.listSessions(projectId).map((session) => {
      const lease = this.storage.getSessionLease(session.id);
      return lease && lease.expiresAt > now ? { ...session, archiveLeaseExpiresAt: lease.expiresAt } : session;
    });
  }

  /** 重命名会话：非空、去首尾空白、长度上限 200。 */
  renameSession(input: RenameSessionInput): Session {
    const title = input.title.trim();
    if (!title) {
      throw localizedValidationError((locale) => translate(locale, 'errors.coreSession.requiredTitle'));
    }
    if (title.length > 200) {
      throw localizedValidationError((locale) => translate(locale, 'errors.coreSession.titleLength'));
    }
    return this.storage.renameSession(input.sessionId, title);
  }

  setCommandShellCleanup(cleanup: ((sessionId: string) => void) | undefined): void {
    this.closeCommandShell = cleanup;
  }

  /** 注册会话删除后的宿主侧收尾（如关闭独立对话窗 DetachedConversationWindow）。 */
  setSessionDeletedCleanup(cleanup: ((sessionId: string, permanent: boolean) => void) | undefined): void {
    this.onSessionDeletedCleanup = cleanup;
  }

  setSessionArchivedCleanup(cleanup: ((sessionId: string) => void) | undefined): void {
    this.onSessionArchivedCleanup = cleanup;
  }

  /** 注册会话归档、删除或恢复后的凭证授权清理（禁止接到单轮 stop）。 */
  setSessionCredentialInvalidated(cleanup: ((sessionId: string) => void) | undefined): void {
    this.onSessionCredentialInvalidated = cleanup;
  }

  private invalidateSessionCredentials(sessionId: string, sideSessions?: readonly Session[]): void {
    if (!this.onSessionCredentialInvalidated) return;
    this.onSessionCredentialInvalidated(sessionId);
    for (const side of sideSessions ?? this.storage.listSideSessions(sessionId)) {
      this.onSessionCredentialInvalidated(side.id);
    }
  }

  /**
   * 副本已清理的会话不得再发消息（B3-2）。
   *
   * 目录已经不在了，再发一轮只会把工具调用落到一个不存在的路径上，
   * 报出来的 `workspace_root_unreachable` 用户看不懂；这里在入口就把话说清楚。
   * 元数据读不到（普通会话 / 键已损坏）一律放行——只有明确的 `cleanedAt` 才拦。
   */
  private assertWorktreeWritable(sessionId: string): void {
    const info = parseSessionWorktreeInfo(this.storage.getAppState?.(sessionWorktreeStateKey(sessionId)) ?? null);
    if (info?.cleanedAt) {
      throw localizedValidationError((locale) => translate(locale, 'errors.coreSession.worktreeRemoved'));
    }
  }

  setSessionArchived(input: SetSessionArchivedInput): Session {
    const lease = this.storage.getSessionLease(input.sessionId);
    const hasLiveLease = lease !== null && lease.expiresAt > this.clock.nowIso();
    const write = () => {
      const wasArchived = Boolean(this.storage.getSession(input.sessionId)?.archivedAt);
      const updated = this.storage.setSessionArchived(input.sessionId, input.archived);
      // 同一事务内同步轮换撤销锚点，避免第二步写失败导致状态已变却返回错误或被过期批量撤销覆盖。
      this.storage.setAppState?.(`session:archiveUndo:${input.sessionId}`, {
        token: newId('archive'),
        archivedAt: updated.archivedAt,
      });
      return { updated, wasArchived };
    };
    const { updated, wasArchived } = hasLiveLease && lease
      ? this.storage.withSessionLease(input.sessionId, lease.leaseToken, write)
      : this.storage.withUncontestedTurnWrite(input.sessionId, null, write);
    if (input.archived) this.onSessionArchived(updated);
    else if (wasArchived) this.invalidateSessionCredentials(updated.id);
    return updated;
  }

  private onSessionArchived(updated: Session): void {
    this.closeCommandShell?.(updated.id);
    this.invalidateSessionCredentials(updated.id);
    this.onSessionArchivedCleanup?.(updated.id);
    if (this.state.hookEngine) {
      void this.state.hookEngine
        .trigger({
          event: 'SessionEnd',
          workspaceRoot: updated.workspaceRoot,
          sessionId: updated.id,
          payload: { reason: 'archived' },
        })
        .catch(() => undefined);
    }
  }

  /**
   * 批量归档 / 批量取消归档。
   * 宿主侧权威兜底：归档时强制跳过运行中、等待审批或持有未过期租约的会话，
   * 且仅记录状态实际发生变化的 `updatedIds`，保证前端「撤销」精确恢复本次改动。
   */
  batchSetSessionArchived(
    input: BatchSetSessionArchivedInput,
  ): BatchSetSessionArchivedResult {
    const updatedIds: string[] = [];
    const skippedRunningIds: string[] = [];
    const skippedMissingIds: string[] = [];
    const failedIds: string[] = [];
    const seen = new Set<string>();
    const undoToken = newId('archive');

    for (const rawId of input.sessionIds) {
      const sessionId = rawId.trim();
      if (!sessionId || seen.has(sessionId)) continue;
      seen.add(sessionId);

      const lease = this.storage.getSessionLease(sessionId);
      const hasLiveLease = lease !== null && lease.expiresAt > this.clock.nowIso();
      if (input.archived && hasLiveLease) {
        skippedRunningIds.push(sessionId);
        continue;
      }
      const write = () => {
        const session = this.storage.getSession(sessionId);
        if (!session || session.deletedAt !== null || session.kind !== 'main') {
          skippedMissingIds.push(sessionId);
          return null;
        }
        if (input.archived && (session.status === 'running' || session.status === 'waitingApproval' ||
          this.state.activeRuns.has(sessionId) || this.state.startingQueuedMessages.has(sessionId))) {
          skippedRunningIds.push(sessionId);
          return null;
        }
        if (Boolean(session.archivedAt) === input.archived || (input.skipPinned && session.pinnedAt !== null)) return null;
        const key = `session:archiveUndo:${sessionId}`;
        const previous = this.storage.getAppState?.(key);
        if (input.undoToken && (!previous || typeof previous !== 'object' || !('token' in previous) ||
          previous.token !== input.undoToken || !('archivedAt' in previous) || previous.archivedAt !== session.archivedAt)) {
          return null;
        }
        const updated = this.storage.setSessionArchived(sessionId, input.archived);
        this.storage.setAppState?.(key, { token: undoToken, archivedAt: updated.archivedAt });
        return updated;
      };
      let updated: Session | null;
      try {
        updated = hasLiveLease && lease
          ? this.storage.withSessionLease(sessionId, lease.leaseToken, write)
          : this.storage.withUncontestedTurnWrite(sessionId, null, write);
      } catch (error) {
        if (input.archived && error instanceof Error && 'code' in error && error.code === 'LEASE_CONFLICT') {
          skippedRunningIds.push(sessionId);
        } else failedIds.push(sessionId);
        continue;
      }
      if (updated) {
        updatedIds.push(sessionId);
        if (input.archived) this.onSessionArchived(updated);
        else this.invalidateSessionCredentials(updated.id);
      }
    }

    return {
      archived: input.archived,
      ...(updatedIds.length ? { undoToken } : {}),
      updatedIds,
      skippedRunningIds,
      skippedMissingIds,
      failedIds,
    };
  }

  setSessionPinned(input: SetSessionPinnedInput): Session {
    return this.storage.setSessionPinned(input.sessionId, input.pinned);
  }

  setSessionStarred(input: SetSessionStarredInput): Session {
    return this.storage.setSessionStarred(input.sessionId, input.starred);
  }

  moveSessionToSection(input: MoveSessionToSectionInput): Session {
    return this.storage.moveSessionToSection(input.sessionId, input.sectionId);
  }

  /**
   * 永久删除父会话前清理关联孤儿行（零改冻结 sqlite-storage.ts 绕法）：
   * 1. 永久删除挂在该父会话下的全部 /btw 侧边子会话；
   * 2. 把引用该父会话或子会话的未关闭 session_handoffs 统一标为 dismissed，杜绝悬挂交接单。
   */
  private purgeSessionOrphansInTx(sessionId: string, sideSessions: readonly Session[]): Array<{ id: string; worktreeState: unknown }> {
    const affectedIds = new Set<string>([sessionId, ...sideSessions.map((side) => side.id)]);
    const purgedSides: Array<{ id: string; worktreeState: unknown }> = [];

    for (const side of sideSessions) {
      const sideWorktree = this.storage.getAppState?.(sessionWorktreeStateKey(side.id));
      const sideRes = this.storage.deleteSession(side.id, true);
      if (sideRes.deleted) {
        clearGoalCheckpointInTx(this.state, side.id);
        clearTurnContinuationInTx(this.state, side.id);
        if (getDraftAttachments(this.state, side.id).length > 0) setDraftAttachments(this.state, side.id, []);
        const sideArchiveUndo = `session:archiveUndo:${side.id}`;
        if (this.storage.getAppState?.(sideArchiveUndo) != null) this.storage.setAppState?.(sideArchiveUndo, null);
        const sideDeleteUndo = `session:deleteUndo:${side.id}`;
        if (this.storage.getAppState?.(sideDeleteUndo) != null) this.storage.setAppState?.(sideDeleteUndo, null);
        purgedSides.push({ id: side.id, worktreeState: sideWorktree });
      }
    }

    const handoffs = this.storage.listSessionHandoffs?.({ state: 'all' }) ?? [];
    const nowIso = this.clock.nowIso();
    for (const handoff of handoffs) {
      if (handoff.state === 'dismissed') continue;
      if (
        (handoff.sourceSessionId && affectedIds.has(handoff.sourceSessionId)) ||
        (handoff.acceptedSessionId && affectedIds.has(handoff.acceptedSessionId))
      ) {
        this.storage.dismissSessionHandoff?.(handoff.id, nowIso);
      }
    }

    return purgedSides;
  }

  private hasRunningSideSession(sideSessions: readonly Session[]): boolean {
    const now = this.clock.nowIso();
    return sideSessions.some((side) => {
      const lease = this.storage.getSessionLease(side.id);
      return side.status === 'running' || side.status === 'waitingApproval' ||
        this.state.activeRuns.has(side.id) || this.state.startingQueuedMessages.has(side.id) ||
        (lease !== null && lease.expiresAt > now);
    });
  }

  /**
   * 删除会话：默认软删；permanent 需用户明确要求。
   * 软删与永久删除都记一条审计（可追溯谁在何时删的）。
   */
  deleteSession(input: DeleteSessionInput): { deleted: boolean; permanent: boolean } {
    const permanent = input.permanent === true;
    stopBackgroundCompaction(this.state, input.sessionId);
    const { result, session, worktreeState, purgedSides } = runFencedTurnWrite(this.state, input.sessionId, null, () => {
      const session = this.storage.getSession(input.sessionId);
      if (!session) throw notFound('Session', input.sessionId);
      /**
       * Worktree 元数据必须在删行**之前**取：存储层的永久删除会清掉一批 `app_state` 键，
       * 将来 `session:worktree:` 也可能被纳入；届时再读就只剩一个没人认领的副本目录。
       */
      const worktreeState = permanent ? this.storage.getAppState?.(sessionWorktreeStateKey(input.sessionId)) : undefined;
      const sideSessions = permanent ? this.storage.listSideSessions(input.sessionId) : [];
      if (this.hasRunningSideSession(sideSessions)) {
        throw validationError('侧边会话仍在运行，暂不能永久删除父会话。');
      }
      const purgedSides = permanent ? this.purgeSessionOrphansInTx(input.sessionId, sideSessions) : [];
      const result = this.storage.deleteSession(input.sessionId, permanent);
      if (result.deleted) {
        if (permanent) {
          clearGoalCheckpointInTx(this.state, input.sessionId);
          clearTurnContinuationInTx(this.state, input.sessionId);
          if (getDraftAttachments(this.state, input.sessionId).length > 0) setDraftAttachments(this.state, input.sessionId, []);
        }
        const archiveUndoKey = `session:archiveUndo:${input.sessionId}`;
        if (this.storage.getAppState?.(archiveUndoKey) != null) this.storage.setAppState?.(archiveUndoKey, null);
        const deleteUndoKey = `session:deleteUndo:${input.sessionId}`;
        if (this.storage.getAppState?.(deleteUndoKey) != null) this.storage.setAppState?.(deleteUndoKey, null);
        recordSessionDeleteAudit(this.state, session, permanent);
      }
      return { result, session, worktreeState, purgedSides };
    });
    if (result.deleted) {
      forgetGoalWork(this.state, input.sessionId);
      if (result.permanent) {
        this.state.lastModelBySession.delete(input.sessionId);
        for (const side of purgedSides) {
          forgetGoalWork(this.state, side.id);
          this.state.lastModelBySession.delete(side.id);
          this.onPermanentSessionDeleted?.(side.id, side.worktreeState);
          this.closeCommandShell?.(side.id);
          this.onSessionCredentialInvalidated?.(side.id);
          this.onSessionDeletedCleanup?.(side.id, true);
        }
      } else {
        this.state.teamHooks?.onSessionSoftDeleted?.(input.sessionId);
      }
    }
    if (result.deleted && result.permanent) this.onPermanentSessionDeleted?.(input.sessionId, worktreeState);
    if (result.deleted) {
      this.closeCommandShell?.(input.sessionId);
      this.invalidateSessionCredentials(input.sessionId, result.permanent ? [] : undefined);
      this.onSessionDeletedCleanup?.(input.sessionId, result.permanent);
    }
    if (result.deleted && this.state.hookEngine) {
      void this.state.hookEngine
        .trigger({
          event: 'SessionEnd',
          workspaceRoot: session.workspaceRoot,
          sessionId: session.id,
          payload: { reason: permanent ? 'deleted_permanent' : 'deleted' },
        })
        .catch(() => undefined);
    }
    return result;
  }

  /**
   * 批量软删（移入废纸篓）。
   * 宿主侧权威兜底：强制跳过运行中、等待审批、持有有效租约或名下有 working 团队成员的会话；
   * 为本次实际移入废纸篓的会话写入单次 undoToken（供 8 秒撤销精准还原），并同步关闭独立对话窗。
   */
  batchSoftDeleteSessions(
    input: BatchSoftDeleteSessionsInput,
  ): BatchSoftDeleteSessionsResult {
    const updatedIds: string[] = [];
    const skippedRunningIds: string[] = [];
    const skippedMissingIds: string[] = [];
    const failedIds: string[] = [];
    const seen = new Set<string>();
    const undoToken = newId('del');

    for (const rawId of input.sessionIds) {
      const sessionId = rawId.trim();
      if (!sessionId || seen.has(sessionId)) continue;
      seen.add(sessionId);

      const lease = this.storage.getSessionLease(sessionId);
      const hasLiveLease = lease !== null && lease.expiresAt > this.clock.nowIso();
      if (hasLiveLease) {
        skippedRunningIds.push(sessionId);
        continue;
      }

      const write = () => {
        const session = this.storage.getSession(sessionId);
        if (!session || session.deletedAt !== null || session.kind !== 'main') {
          skippedMissingIds.push(sessionId);
          return null;
        }
        if (
          session.status === 'running' ||
          session.status === 'waitingApproval' ||
          this.state.activeRuns.has(sessionId) ||
          this.state.startingQueuedMessages.has(sessionId) ||
          this.state.teamHooks?.hasActiveMembersForSession?.(sessionId)
        ) {
          skippedRunningIds.push(sessionId);
          return null;
        }
        const res = this.storage.deleteSession(sessionId, false);
        if (!res.deleted) return null;
        const after = this.storage.getSession(sessionId);
        const archivedTeamIds = this.state.teamHooks?.onSessionSoftDeleted?.(sessionId) ?? [];
        const archiveUndoKey = `session:archiveUndo:${sessionId}`;
        if (this.storage.getAppState?.(archiveUndoKey) != null) this.storage.setAppState?.(archiveUndoKey, null);
        this.storage.setAppState?.(`session:deleteUndo:${sessionId}`, {
          token: undoToken,
          deletedAt: after?.deletedAt ?? this.clock.nowIso(),
          archivedTeamIds,
        });
        recordSessionDeleteAudit(this.state, session, false);
        return session;
      };

      let deletedSession: Session | null;
      try {
        deletedSession = this.storage.withUncontestedTurnWrite(sessionId, null, write);
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'LEASE_CONFLICT') {
          skippedRunningIds.push(sessionId);
        } else {
          failedIds.push(sessionId);
        }
        continue;
      }

      if (deletedSession) {
        stopBackgroundCompaction(this.state, sessionId);
        forgetGoalWork(this.state, sessionId);
        this.closeCommandShell?.(sessionId);
        this.invalidateSessionCredentials(sessionId);
        this.onSessionDeletedCleanup?.(sessionId, false);
        if (this.state.hookEngine) {
          void this.state.hookEngine
            .trigger({
              event: 'SessionEnd',
              workspaceRoot: deletedSession.workspaceRoot,
              sessionId: deletedSession.id,
              payload: { reason: 'deleted' },
            })
            .catch(() => undefined);
        }
        updatedIds.push(sessionId);
      }
    }

    return {
      ...(updatedIds.length ? { undoToken } : {}),
      updatedIds,
      skippedRunningIds,
      skippedMissingIds,
      failedIds,
    };
  }

  /**
   * 批量从废纸篓恢复会话（支持 8 秒撤销 undoToken 精确校验），并重新挂起仍在等待的定时唤醒。
   */
  batchRestoreSessions(
    input: BatchRestoreSessionsInput,
  ): BatchRestoreSessionsResult {
    const updatedIds: string[] = [];
    const skippedMissingIds: string[] = [];
    const failedIds: string[] = [];
    const seen = new Set<string>();

    for (const rawId of input.sessionIds) {
      const sessionId = rawId.trim();
      if (!sessionId || seen.has(sessionId)) continue;
      seen.add(sessionId);

      const write = () => {
        const session = this.storage.getSession(sessionId);
        if (!session || session.deletedAt === null || session.kind !== 'main') {
          skippedMissingIds.push(sessionId);
          return null;
        }
        const key = `session:deleteUndo:${sessionId}`;
        const previous = this.storage.getAppState?.(key);
        let archivedTeamIds: string[] = [];
        if (input.undoToken) {
          if (
            !previous ||
            typeof previous !== 'object' ||
            !('token' in previous) ||
            previous.token !== input.undoToken ||
            !('deletedAt' in previous) ||
            previous.deletedAt !== session.deletedAt
          ) {
            skippedMissingIds.push(sessionId);
            return null;
          }
          if ('archivedTeamIds' in previous && Array.isArray(previous.archivedTeamIds)) {
            archivedTeamIds = previous.archivedTeamIds.filter((item): item is string => typeof item === 'string');
          }
        }
        const restored = this.storage.restoreSession(sessionId);
        if (previous != null) this.storage.setAppState?.(key, null);
        return { restored, archivedTeamIds };
      };

      let outcome: { restored: Session; archivedTeamIds: string[] } | null;
      try {
        outcome = this.storage.withUncontestedTurnWrite(sessionId, null, write);
      } catch {
        failedIds.push(sessionId);
        continue;
      }

      if (outcome) {
        if (outcome.archivedTeamIds.length > 0) {
          this.state.teamHooks?.onSessionUndoRestore?.(outcome.archivedTeamIds);
        }
        this.sessionTimers?.rearmSession(sessionId);
        this.invalidateSessionCredentials(sessionId);
        updatedIds.push(sessionId);
      }
    }

    return {
      updatedIds,
      skippedMissingIds,
      failedIds,
    };
  }

  /**
   * 批量永久删除废纸篓中的会话。
   * 硬约束：只允许删除已处于废纸篓（deletedAt !== null）的主会话，严禁绕过废纸篓直接永删活跃/归档会话。
   */
  batchPurgeSessions(
    input: BatchPurgeSessionsInput,
  ): BatchPurgeSessionsResult {
    const updatedIds: string[] = [];
    const skippedRunningIds: string[] = [];
    const skippedMissingIds: string[] = [];
    const failedIds: string[] = [];
    const seen = new Set<string>();

    for (const rawId of input.sessionIds) {
      const sessionId = rawId.trim();
      if (!sessionId || seen.has(sessionId)) continue;
      seen.add(sessionId);

      const lease = this.storage.getSessionLease(sessionId);
      const hasLiveLease = lease !== null && lease.expiresAt > this.clock.nowIso();
      if (hasLiveLease) {
        skippedRunningIds.push(sessionId);
        continue;
      }

      const write = () => {
        const session = this.storage.getSession(sessionId);
        if (!session || session.deletedAt === null || session.kind !== 'main') {
          skippedMissingIds.push(sessionId);
          return null;
        }
        if (
          session.status === 'running' ||
          session.status === 'waitingApproval' ||
          this.state.activeRuns.has(sessionId) ||
          this.state.startingQueuedMessages.has(sessionId)
        ) {
          skippedRunningIds.push(sessionId);
          return null;
        }
        const sideSessions = this.storage.listSideSessions(sessionId);
        if (this.hasRunningSideSession(sideSessions)) {
          skippedRunningIds.push(sessionId);
          return null;
        }
        const worktreeState = this.storage.getAppState?.(sessionWorktreeStateKey(sessionId));
        const purgedSides = this.purgeSessionOrphansInTx(sessionId, sideSessions);
        const res = this.storage.deleteSession(sessionId, true);
        if (!res.deleted) return null;
        clearGoalCheckpointInTx(this.state, sessionId);
        clearTurnContinuationInTx(this.state, sessionId);
        if (getDraftAttachments(this.state, sessionId).length > 0) setDraftAttachments(this.state, sessionId, []);
        const archiveUndoKey = `session:archiveUndo:${sessionId}`;
        if (this.storage.getAppState?.(archiveUndoKey) != null) this.storage.setAppState?.(archiveUndoKey, null);
        const deleteUndoKey = `session:deleteUndo:${sessionId}`;
        if (this.storage.getAppState?.(deleteUndoKey) != null) this.storage.setAppState?.(deleteUndoKey, null);
        recordSessionDeleteAudit(this.state, session, true);
        return { session, worktreeState, purgedSides };
      };

      let purged: { session: Session; worktreeState: unknown; purgedSides: Array<{ id: string; worktreeState: unknown }> } | null;
      try {
        purged = this.storage.withUncontestedTurnWrite(sessionId, null, write);
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'LEASE_CONFLICT') {
          skippedRunningIds.push(sessionId);
        } else {
          failedIds.push(sessionId);
        }
        continue;
      }

      if (purged) {
        stopBackgroundCompaction(this.state, sessionId);
        forgetGoalWork(this.state, sessionId);
        this.state.lastModelBySession.delete(sessionId);
        for (const side of purged.purgedSides) {
          forgetGoalWork(this.state, side.id);
          this.state.lastModelBySession.delete(side.id);
          this.onPermanentSessionDeleted?.(side.id, side.worktreeState);
          this.closeCommandShell?.(side.id);
          this.onSessionCredentialInvalidated?.(side.id);
          this.onSessionDeletedCleanup?.(side.id, true);
        }
        this.onPermanentSessionDeleted?.(sessionId, purged.worktreeState);
        this.closeCommandShell?.(sessionId);
        this.invalidateSessionCredentials(sessionId, []);
        this.onSessionDeletedCleanup?.(sessionId, true);
        if (this.state.hookEngine) {
          void this.state.hookEngine
            .trigger({
              event: 'SessionEnd',
              workspaceRoot: purged.session.workspaceRoot,
              sessionId: purged.session.id,
              payload: { reason: 'deleted_permanent' },
            })
            .catch(() => undefined);
        }
        updatedIds.push(sessionId);
      }
    }

    return {
      updatedIds,
      skippedRunningIds,
      skippedMissingIds,
      failedIds,
    };
  }

  listSessionDeleteAudits(): SessionDeleteAuditEntry[] {
    return listSessionDeleteAudits(this.state);
  }

  restoreSession(sessionId: string): Session {
    const wasDeleted = Boolean(this.storage.getSession(sessionId)?.deletedAt);
    const restored = this.storage.restoreSession(sessionId);
    const deleteUndoKey = `session:deleteUndo:${sessionId}`;
    if (this.storage.getAppState?.(deleteUndoKey) != null) {
      this.storage.setAppState?.(deleteUndoKey, null);
    }
    this.sessionTimers?.rearmSession(sessionId);
    if (wasDeleted) this.invalidateSessionCredentials(sessionId);
    return restored;
  }

  listArchivedSessions(projectId?: string | null): Session[] {
    return this.storage.listArchivedSessions(projectId);
  }

  listDeletedSessions(projectId?: string | null): Session[] {
    return this.storage.listDeletedSessions(projectId);
  }

  listSessionSections(projectId?: string | null): SessionSection[] {
    return this.storage.listSessionSections(projectId);
  }

  createSessionSection(input: CreateSessionSectionInput): SessionSection {
    const name = input.name.trim();
    if (!name) {
      throw validationError('分组名称不能为空');
    }
    if (name.length > 40) {
      throw validationError('分组名称不能超过 40 个字符');
    }
    return this.storage.createSessionSection(name, input.projectId ?? null);
  }

  renameSessionSection(input: RenameSessionSectionInput): SessionSection {
    const name = input.name.trim();
    if (!name) {
      throw validationError('分组名称不能为空');
    }
    if (name.length > 40) {
      throw validationError('分组名称不能超过 40 个字符');
    }
    return this.storage.renameSessionSection(input.sectionId, name);
  }

  deleteSessionSection(input: DeleteSessionSectionInput): { deleted: boolean } {
    return this.storage.deleteSessionSection(input.sectionId);
  }

  renameProject(input: RenameProjectInput): Project {
    const name = input.name.trim();
    if (!name) {
      throw validationError('项目名称不能为空');
    }
    if (name.length > 100) {
      throw validationError('项目名称不能超过 100 个字符');
    }
    return this.storage.renameProject(input.projectId, name);
  }

  /** 移除项目：只解除归属，会话与磁盘文件全部保留。 */
  removeProject(input: RemoveProjectInput): { removed: boolean } {
    return this.storage.removeProject(input.projectId);
  }

  listSideSessions(parentSessionId: string): Session[] {
    return this.storage.listSideSessions(parentSessionId);
  }

  createSession(input: CreateSessionInput): Session {
    if (input.kind === 'side') throw validationError('请使用 /btw 创建侧边支线');
    const { routeGroupId, orchestratorEnabled, orchestratorPhase } = input;
    if (orchestratorPhase !== undefined && orchestratorEnabled !== true) {
      throw validationError('选择编排器后才能指定初始阶段');
    }
    if (orchestratorEnabled !== undefined && input.kind !== undefined && input.kind !== 'main') {
      throw localizedValidationError((locale) => translate(locale, 'errors.coreSession.onlyMainOrchestrator'));
    }
    if (orchestratorEnabled === true && routeGroupId) {
      throw localizedValidationError((locale) => translate(locale, 'errors.coreSession.modelSelectionExclusive'));
    }
    return this.createWithModelSelection(routeGroupId, () => this.storage.createSession(input), orchestratorEnabled, orchestratorPhase);
  }

  createSideSession(input: CreateSideSessionInput): Session {
    const inherited = input.routeGroupId === undefined && input.providerId === undefined && input.modelId === undefined
      ? this.state.modelRouter.getGroup(readRouteGroupId(this.storage, input.parentSessionId))?.id : undefined;
    return this.createWithModelSelection(input.routeGroupId ?? inherited, () => createBtwSession(this.storage, input));
  }

  private createWithModelSelection(
    routeGroupId: string | null | undefined, create: () => Session,
    orchestratorEnabled?: boolean, orchestratorPhase?: OrchestratorPhase,
  ): Session {
    if (!routeGroupId && orchestratorEnabled === undefined) return create();
    if (routeGroupId) {
      this.state.modelRouter.requireGroup(routeGroupId);
      if (!this.storage.setAppState) throw unsupported('会话模型路由');
    }
    return this.storage.withUncontestedTurnWrite(newId('session-create'), null, () => {
      let session = create();
      if (routeGroupId) this.storage.setAppState!(routeGroupKey(session.id), routeGroupId);
      if (orchestratorEnabled !== undefined) {
        session = initializeSessionOrchestrationInTx(this.state, session, orchestratorEnabled, orchestratorPhase);
      }
      return routeGroupId ? { ...session, routeGroupId } : session;
    });
  }

  getSession(sessionId: string): Session | null {
    const session = this.storage.getSession(sessionId);
    const routeGroupId = this.state.modelRouter.getGroup(readRouteGroupId(this.storage, sessionId))?.id;
    return session && routeGroupId ? { ...session, routeGroupId } : session;
  }

  getSessionDetail(sessionId: string): SessionDetail | null {
    const session = this.getSession(sessionId);
    if (!session) {
      return null;
    }
    const turns = this.storage.listTurns(sessionId);
    const messages = this.storage.listMessages(sessionId);
    const events = this.storage.listRunEvents(sessionId);
    const fileChanges = this.storage.listFileChanges(sessionId);
    const approvalAudits = this.storage.listApprovalAudits(sessionId);
    const usage = this.getSessionUsage(sessionId);
    const orchestrator = getSessionOrchestration(this.state, session);
    const btwPrefix = session.kind === 'side' ? readBtwPrefix(this.storage, session.id) : null;
    return {
      session,
      pendingPlanTeam: readPendingPlanTeam(this.state, sessionId)?.draft ?? null,
      ...(btwPrefix === null ? {} : { btwPrefixTurnSeq: btwPrefix }),
      ...(orchestrator ? { orchestrator } : {}),
      compaction: this.getCompactionStatus(sessionId),
      turns,
      messages,
      events,
      fileChanges,
      approvalAudits,
      usage,
      todos: this.storage.listTodos(sessionId),
      goal: this.storage.getSessionGoal(sessionId),
      genuiPanels: this.storage.getGenuiPanels(sessionId),
      ...this.getQueueSnapshot(sessionId),
      messageFeedback: this.storage.listMessageFeedback(sessionId),
    };
  }

  getQueueSnapshot(sessionId: string): SessionQueueSnapshot {
    return getQueueSnapshot(this.state, sessionId);
  }

  /** 助手消息反馈：like/dislike/null（撤销）。只改这一条消息的状态。 */
  setMessageFeedback(input: {
    sessionId: string;
    messageId: string;
    feedback: 'like' | 'dislike' | null;
  }): Record<string, 'like' | 'dislike'> {
    this.storage.setMessageFeedback(input);
    return this.storage.listMessageFeedback(input.sessionId);
  }

  /** 时间旅行预览：只读规划，磁盘与记录都不动。 */
  previewTimeTravel(
    input: Parameters<typeof previewTimeTravelPlan>[1],
    ports: TimeTravelPorts,
  ): ReturnType<typeof previewTimeTravelPlan> {
    return previewTimeTravelPlan(this.storage, input, ports, (id) => this.state.activeRuns.has(id));
  }

  /** 时间旅行确认：先把磁盘写回锚点状态，全部成功后才分叉；原会话记录保持原样。 */
  applyTimeTravel(
    input: Parameters<typeof applyTimeTravelPlan>[1],
    ports: TimeTravelPorts,
  ): ReturnType<typeof applyTimeTravelPlan> {
    return applyTimeTravelPlan(this.storage, input, ports, (id) => this.state.activeRuns.has(id));
  }

  /** 从某条消息分叉：返回新会话（左栏可直接看到，带 parentSessionId 血缘）。 */
  forkSession(input: { sessionId: string; atMessageId: string }): Session {
    return this.storage.forkSession(input);
  }

  compactSession(
    input: CompactSessionInput,
    options?: { hookContext?: string | null },
  ): CompactSessionResult {
    return compactSession(this.state, input, options);
  }

  async compactSessionWithHooks(input: CompactSessionInput): Promise<CompactSessionResult> {
    return compactSessionWithHooks(this.state, input);
  }

  saveDraft(input: SaveDraftInput): SessionDraft {
    assertBtwInteractive(this.storage, this.storage.getSession(input.sessionId));
    const { sessionId, text, attachments } = input;
    if (attachments === undefined) return this.storage.saveDraft(sessionId, text ?? '');
    return runFencedTurnWrite(this.state, input.sessionId, null, () => {
      const session = this.storage.getSession(sessionId);
      if (!session) throw notFound('Session', sessionId);
      setDraftAttachments(this.state, sessionId, attachments);
      return this.storage.saveDraft(sessionId, text ?? session.draftText ?? '');
    });
  }

  setPermissionMode(sessionId: string, mode: PermissionMode): Session {
    assertBtwInteractive(this.storage, this.storage.getSession(sessionId));
    const updated = this.storage.setPermissionMode(sessionId, mode);
    if (updated.kind === 'main') {
      try {
        this.state.onMainPermissionModeChanged?.(updated.permissionMode, updated);
      } catch {
        // 回调失败不影响核心权限模式落库
      }
    }
    return updated;
  }

  /**
   * 记住会话当前选中的模型。侧边对话可单独切换而不影响父会话；
   * 传 null 表示回到「跟随应用默认」。
   */
  setSessionModel(sessionId: string, input: Omit<SetSessionModelInput, 'sessionId'>): Session {
    const { routeGroupId, providerId, modelId, disableOrchestration } = input;
    if (routeGroupId) this.state.modelRouter.requireGroup(routeGroupId);
    if (!disableOrchestration && !routeGroupId && !readRouteGroupId(this.storage, sessionId)) {
      const selected = this.storage.setSessionModel(sessionId, { providerId, modelId });
      invalidateShadowsForModelChange(this.state, sessionId);
      return selected;
    }
    const events: RunEvent[] = [];
    const selectInTx = () => {
      let session = this.storage.getSession(sessionId);
      if (!session || session.deletedAt) throw notFound('Session', sessionId);
      assertBtwInteractive(this.storage, session);
      if (disableOrchestration) {
        session = updateSessionOrchestrationInTx(this.state, session, { enabled: false });
      }
      const hasRouteBinding = Boolean(routeGroupId || readRouteGroupId(this.storage, sessionId));
      if (hasRouteBinding) {
        if (!this.storage.setAppState) throw unsupported('会话模型路由');
        this.storage.setAppState(routeGroupKey(sessionId), routeGroupId ?? null);
      }
      const selected = routeGroupId ? session : this.storage.setSessionModel(sessionId, { providerId, modelId });
      if (disableOrchestration) this.recordOrchestrationChangeInTx(selected, events);
      return hasRouteBinding ? { ...selected, routeGroupId: routeGroupId ?? null } : selected;
    };
    // 手动退出编排须等正在运行或等审批的轮次释放租约。
    const session = disableOrchestration
      ? this.storage.withUncontestedTurnWrite(sessionId, null, selectInTx)
      : runFencedTurnWrite(this.state, sessionId, null, selectInTx);
    notifySubscribers(this.state, sessionId, events);
    invalidateShadowsForModelChange(this.state, sessionId);
    return session;
  }

  getModelRouteStatus(input: { groupId: string; reset?: boolean }) {
    return this.state.modelRouter.status(input.groupId, input.reset);
  }

  /** 写入 GenUI 面板状态（开/关 + 交互态）；内容由消息重放重建。 */
  saveGenuiPanel(input: {
    sessionId: string;
    panelId: string;
    open: boolean;
    interaction?: unknown;
  }): void {
    this.storage.saveGenuiPanel({
      sessionId: input.sessionId,
      panelId: input.panelId,
      open: input.open,
      interaction: input.interaction ?? null,
    });
  }

  setPendingPlanTeam(input: SetPendingPlanTeamInput): PendingPlanTeam | null {
    return setPendingPlanTeam(this.state, input.sessionId, input.draft);
  }

  getPendingPlanTeam(sessionId: string): PlanTeamSnapshot | null {
    return readPendingPlanTeam(this.state, sessionId);
  }

  /** 切换工作模式；手动离开计划模式时一并撤销预选团队。 */
  setWorkMode(input: SetWorkModeInput): Session {
    return this.updateWorkMode(input, false);
  }

  private updateWorkMode(input: SetWorkModeInput, approvedPlan: boolean): Session {
    if (input.mode !== 'plan' && this.getOrchestratorPhase(input.sessionId) === 'plan') {
      throw validationError('本轮规划仍在进行。请等待计划交接，或停止本轮后手动切换阶段。');
    }
    const events: RunEvent[] = [];
    const session = runFencedTurnWrite(this.state, input.sessionId, null, () => {
      const updated = this.storage.setWorkMode(input.sessionId, input.mode);
      if (!approvedPlan && updated.workMode !== 'plan') clearPendingPlanTeamInTx(this.state, events, updated.id);
      appendEventForTx(this.state, events, {
        sessionId: updated.id, turnId: null, callId: null, owner: { kind: 'main', id: null, label: null },
        type: 'session.goal_changed', payload: { goal: this.storage.getSessionGoal(updated.id), workMode: updated.workMode },
      });
      return updated;
    });
    if (session.workMode === 'plan') forgetGoalWork(this.state, session.id);
    notifySubscribers(this.state, session.id, events);
    return session;
  }

  /** 仅由已通过人工审阅的工具调用，保留预选直到装配结果可知。 */
  async applyApprovedPlanMode(input: SetWorkModeInput, approval: ApprovedPlanExit): Promise<boolean> {
    approval.signal?.throwIfAborted();
    this.updateWorkMode(input, true);
    return settlePendingPlanTeam(this.state, input.sessionId, approval.turnId, approval.planTeam, approval.signal);
  }

  setSessionOrchestrator(input: SetSessionOrchestratorInput): SessionDetail {
    const events: RunEvent[] = [];
    this.storage.withUncontestedTurnWrite(input.sessionId, null, () => {
      const current = this.storage.getSession(input.sessionId);
      if (!current || current.deletedAt) throw notFound('Session', input.sessionId);
      const session = updateSessionOrchestrationInTx(this.state, current, input);
      if (input.enabled === true && readRouteGroupId(this.storage, session.id)) {
        this.storage.setAppState!(routeGroupKey(session.id), null);
      }
      this.recordOrchestrationChangeInTx(session, events);
    });
    notifySubscribers(this.state, input.sessionId, events);
    invalidateShadowsForModelChange(this.state, input.sessionId);
    return this.getSessionDetail(input.sessionId)!;
  }

  private recordOrchestrationChangeInTx(session: Session, events: RunEvent[]): void {
    if (session.workMode !== 'plan') clearPendingPlanTeamInTx(this.state, events, session.id);
    appendEventForTx(this.state, events, {
      sessionId: session.id, turnId: null, callId: null, owner: { kind: 'main', id: null, label: null },
      type: 'session.orchestrator_changed', payload: { orchestrator: getSessionOrchestration(this.state, session), workMode: session.workMode },
    });
  }

  getOrchestratorPhase(sessionId: string): OrchestratorPhase | null {
    return this.state.activeRuns.get(sessionId)?.orchestration?.phase ?? null;
  }

  requestOrchestratorHandoff(input: {
    sessionId: string; turnId: string; phase: OrchestratorPhase; handoff: OrchestratorHandoff; mode: WorkMode;
    planTeamApproval?: PlanTeamApproval | null;
  }): boolean {
    return requestOrchestrationHandoff(this.state, input.sessionId, input.turnId, input.phase, input.handoff, input.mode, input.planTeamApproval);
  }

  setSessionGoal(input: SetSessionGoalInput): SessionGoal | null {
    const events: RunEvent[] = [];
    const { goal, resumed } = runFencedTurnWrite(this.state, input.sessionId, null, () => {
      const previous = this.storage.getSessionGoal(input.sessionId);
      const resumed = previous?.status === 'paused' && previous.objective === input.objective?.trim() &&
        input.status === 'active' && input.continuation === true;
      const maxRounds = input.maxRounds ?? previous?.maxRounds ?? this.state.readSettings().goalMaxRounds ?? DEFAULT_GOAL_MAX_ROUNDS;
      if (resumed && (previous.rounds ?? 0) >= maxRounds) {
        return { goal: previous, resumed: false };
      }
      const next = this.storage.setSessionGoal(input.sessionId, {
        objective: input.objective,
        status: input.status,
        ...(input.continuation !== undefined ? { continuation: input.continuation } : {}),
        maxRounds,
        ...(resumed ? { blockedReason: null } : {}),
      });
      if (previous?.objective !== next?.objective) clearGoalCheckpointInTx(this.state, input.sessionId);
      else if (next?.status !== 'active' || next.continuation !== true) {
        markGoalCheckpointHandledInTx(this.state, input.sessionId);
      }
      appendEventForTx(this.state, events, {
        sessionId: input.sessionId, turnId: null, callId: null, owner: { kind: 'main', id: null, label: null },
        type: 'session.goal_changed',
        payload: { goal: next, workMode: this.storage.getSession(input.sessionId)?.workMode ?? 'chat' },
      });
      return { goal: next, resumed };
    });
    forgetGoalWork(this.state, input.sessionId);
    notifySubscribers(this.state, input.sessionId, events);
    if (resumed) scheduleNextQueued(this.state, input.sessionId);
    return goal;
  }

  listInterruptedGoals(): GoalCheckpoint[] {
    return listInterruptedGoals(this.state);
  }

  listTurnContinuations(): TurnContinuationCheckpoint[] {
    return listTurnContinuations(this.state);
  }

  async resumeTurnContinuation(sessionId: string): Promise<TurnContinuationCheckpoint | null> {
    this.assertWorktreeWritable(sessionId);
    return resumeTurnContinuation(this.state, sessionId, (input, checkpoint, onAccepted) =>
      executeSessionTurn(this.state, input, undefined, undefined, undefined, { checkpoint, onAccepted }));
  }

  dismissTurnContinuation(sessionId: string): void {
    dismissTurnContinuation(this.state, sessionId);
  }

  resumeGoalCheckpoint(sessionId: string): GoalCheckpoint | null {
    return resumeGoalCheckpoint(this.state, sessionId);
  }

  dismissGoalCheckpoint(sessionId: string): void {
    dismissGoalCheckpoint(this.state, sessionId);
  }

  cancelGoalRetry(sessionId: string): boolean {
    return cancelGoalRetry(this.state, sessionId);
  }

  disposeGoalRecovery(): void {
    disposeGoalRecovery(this.state);
  }

  listTodos(sessionId: string): TodoItem[] {
    return this.storage.listTodos(sessionId);
  }

  /** 用户手动清空待办：与模型 todo_write 同一份存储，清空即整表删除。 */
  clearTodos(sessionId: string): TodoItem[] {
    if (!this.storage.getSession(sessionId)) {
      throw notFound('Session', sessionId);
    }
    return this.storage.replaceTodos(sessionId, []);
  }

  subscribeAll(listener: (event: RunEvent) => void): () => void {
    return subscribeAll(this.state, listener);
  }

  subscribe(sessionId: string, listener: (event: RunEvent) => void): () => void {
    return subscribe(this.state, sessionId, listener);
  }

  listEvents(sessionId: string, afterSeq = 0): RunEvent[] {
    return listEvents(this.state, sessionId, afterSeq);
  }

  emitEvent<K extends RunEventType>(
    input: Omit<AppendRunEventInput<K>, 'id' | 'createdAt'>,
  ): RunEvent<K> {
    return emitEvent(this.state, input);
  }

  recordUsage(raw: RawProviderUsageInput): UsageRecord {
    return recordUsage(this.state, raw);
  }

  recordAuxiliaryUsage(raw: RawProviderUsageInput): UsageRecord {
    return recordAuxiliaryUsage(this.state, raw);
  }

  getContextXray(sessionId: string): ContextXraySnapshot {
    return getContextXray(this.state, sessionId);
  }

  setContextBlock(input: SetContextBlockInput): ContextXraySnapshot {
    return setContextBlock(this.state, input);
  }

  getSessionUsage(sessionId: string): SessionUsageSummary {
    return getSessionUsage(this.state, sessionId);
  }

  /** 宿主关库前同步中止所有后台压缩；调用后不再接受新的后台任务。 */
  disposeBackgroundCompactions(): void {
    for (const sessionId of compactionSessionIds(this.state)) stopBackgroundCompaction(this.state, sessionId);
    this.state.backgroundCompactionsDisposed = true;
  }

  syncBackgroundCompactionSettings(): void {
    syncBackgroundCompactionSettings(this.state);
  }

  getCompactionStatus(sessionId: string): CompactionStatus {
    return getCompactionStatus(this.state, sessionId);
  }

  /** 打开压缩后备摘要前再核对切点；摘要正文不进入持久状态。 */
  peekCompactionShadow(sessionId: string): { compactedBeforeSeq: number; throughSeq: number; summary: string } | null {
    return readCompactionShadow(this.state, sessionId);
  }

  recordFileChange(change: FileChange): FileChange {
    return recordFileChange(this.state, change);
  }

  recordManualFileChange(change: FileChange): FileChange {
    return recordManualFileChange(this.state, change);
  }

  recordFileSnapshot(input: {
    changeId: string;
    relPath: string;
    sizeBytes: number;
    sha256: string;
    createdAt: string;
  }): void {
    return recordFileSnapshot(this.state, input);
  }

  recordToolMessage(input: RecordToolMessageInput): Message {
    return recordToolMessage(this.state, input);
  }

  async send(input: SendMessageInput): Promise<SendMessageResult> {
    assertBtwInteractive(this.storage, this.storage.getSession(input.sessionId));
    this.assertWorktreeWritable(input.sessionId);
    /**
     * 早取消（M12-1）：用户主动发话了，模型定的 `any` / `never` 闹钟失去意义。
     *
     * 放在最前面而不是发完之后：用户「我现在就要说」的时刻，闹钟必须立刻失效，
     * 否则到点会凭空插一条模型自嗨的唤醒进来。带来源 id 的定时器不受影响——
     * 它们等的是后台任务/子代理，与用户发话无关。
     */
    if (!input.internal) this.cancelTimersOnUserInput(input.sessionId);
    /*
     * 首发请求标识只对「直接发送」有意义。
     *
     * 排队与插话走的是另一条投递通道（入队 → 本轮结束后发出），那条通道没有「受理回执」，
     * 标识无处落库也就无从去重。既然做不到，就不能装作做到了：这里显式拒绝，
     * 免得会话繁忙时的一次重试被静默地当成两条新消息投进去。
     */
    if (input.requestId && (input.sendMode === 'queue' || input.sendMode === 'inject')) {
      throw validationError(
        '首发请求标识只用于直接发送；排队或插话无法按标识去重，请等本轮结束后再重试',
      );
    }
    // 排队 / 插话模式：会话运行中先入队，区别只在投递时机（见 QueuedMessageRecord.mode）。
    if (input.sendMode === 'queue' || input.sendMode === 'inject') {
      const queued = input.clearDraft
        ? runFencedTurnWrite(this.state, input.sessionId, null, () => {
            const record = this.enqueueMessage(input, input.sendMode);
            clearAcceptedDraft(this.state, input);
            return record;
          })
        : this.enqueueMessage(input, input.sendMode);
      notifyQueueChanged(this.state, input.sessionId);
      return {
        turn: {
          id: '',
          sessionId: input.sessionId,
          seq: 0,
          status: 'pending' as TurnStatus,
          providerId: input.providerId ?? null,
          modelId: input.modelId ?? null,
          startedAt: queued.createdAt,
          endedAt: null,
          error: null,
        },
        userMessage: {
          id: '',
          sessionId: input.sessionId,
          turnId: '',
          seq: 0,
          role: 'user',
          content: queued.text,
          reasoning: null,
          reasoningVisible: false,
          toolCallId: null,
          toolName: null,
          status: 'pending' as TurnStatus,
          createdAt: queued.createdAt,
          updatedAt: queued.createdAt,
        },
        assistantMessage: null,
        usage: this.getSessionUsage(input.sessionId),
        queued: { id: queued.id, seq: queued.seq },
      };
    }
    /**
     * 首发请求标识：已受理过就不再发第二遍。
     *
     * 「已受理」的证据是那条用户消息已经落库——它与轮次在同一事务里创建，
     * 有它就说明这次发送确实被处理过。回执丢了的场景（组队成功后紧接着发首条、
     * 结果只收到一半状态）重试时会命中这里，拿回原来那一轮而不是再造一条。
     */
    if (input.requestId) {
      /*
       * 存储没实现这个查询时**不能**静默当成「没受理过」——那等于永远不去重，
       * 而且库里还有唯一索引，重试会撞成一条难懂的 SQLite 约束错。
       * 这种「实现缺失」要在第一处就明确报出来。
       */
      if (!this.storage.findMessageByRequestId) {
        throw unsupported('首发请求标识去重（存储未提供按标识查询）', 'storage_missing_request_lookup');
      }
      const accepted = this.storage.findMessageByRequestId(input.requestId);
      if (accepted) {
        // 标识是全局的，认领必须限定在同一会话：否则带着别人的标识重试，
        // 会把 A 会话的消息与轮次当成 B 会话的结果交付。
        if (accepted.sessionId !== input.sessionId) {
          throw localizedValidationError((locale) => translate(locale, 'errors.coreSession.requestSessionMismatch'));
        }
        /*
         * 同标识不同正文必须拒，不能认回旧账。
         * 场景：首发「任务 A」已受理但回执丢了，用户把输入改成「任务 B」再点发送——
         * 若直接认回 A，B 就永远发不出去，而界面显示「已发送」。
         */
        if (accepted.content !== input.text.trim()) {
          throw validationError(
            '这个请求标识已经用于另一条内容不同的消息，请先确认已发送的旧消息，再重新发送',
          );
        }
        const acceptedTurn = this.storage.getTurn(accepted.turnId);
        if (!acceptedTurn) throw notFound('Turn', accepted.turnId);
        return {
          turn: acceptedTurn,
          userMessage: accepted,
          assistantMessage: null,
          usage: this.getSessionUsage(input.sessionId),
          // 明确告诉调用方「这次没发」，别让认回旧账看起来像一次新受理。
          replayed: true,
        };
      }
    }
    const { result } = await this.state.runTurn(input);
    return result;
  }

  enqueueMessage(
    input: SendMessageInput,
    mode: 'queue' | 'inject' = 'queue',
  ): QueuedMessageRecord {
    assertBtwInteractive(this.storage, this.storage.getSession(input.sessionId));
    return enqueueMessage(this.state, input, mode);
  }

  listQueuedMessages(sessionId: string): QueuedMessageRecord[] {
    return listQueuedMessages(this.state, sessionId);
  }

  removeQueuedMessage(sessionId: string, messageId: string): boolean {
    return removeQueuedMessage(this.state, sessionId, messageId);
  }

  reclaimQueuedMessage(
    sessionId: string,
    messageId: string,
    owner?: ReclaimOwner,
  ): {
    reclaimed: boolean;
    text: string;
    attachments: AttachmentInput[];
    remaining: QueuedMessageRecord[];
  } {
    return reclaimQueuedMessage(this.state, sessionId, messageId, owner);
  }

  peekQueuedMessage(
    sessionId: string,
    messageId: string,
    /**
     * `claim: true` 时把该条目标记为「正在取回」，自动调度与插话消费立即跳过它。
     * 取回是两阶段、中间有 await，不认领的话自动发送可能抢先把同一条发出去，
     * 用户输入台里还留一份，再按发送就重复投递。
     */
    options?: { claim?: boolean; owner?: ReclaimOwner },
  ): { found: boolean; text: string; attachments: AttachmentInput[]; claimed: boolean } {
    return peekQueuedMessage(this.state, sessionId, messageId, options);
  }

  releaseQueuedReclaim(sessionId: string, messageId: string, owner: ReclaimOwner = 0): boolean {
    return releaseQueuedReclaim(this.state, sessionId, messageId, owner);
  }

  releaseQueuedReclaimsForOwner(owner: ReclaimOwner): void {
    return releaseQueuedReclaimsForOwner(this.state, owner);
  }

  resumeQueue(sessionId: string): {
    resumed: boolean;
    pendingCount: number;
    remaining: QueuedMessageRecord[];
  } {
    return resumeQueue(this.state, sessionId);
  }

  sendQueuedMessageNow(sessionId: string, messageId: string): { accepted: boolean } {
    this.assertWorktreeWritable(sessionId);
    if (this.state.immediateQueuedMessages.has(sessionId) ||
        this.state.startingQueuedMessages.get(sessionId)?.messageId === messageId ||
        this.state.reclaimingMessages.has(messageId) ||
        !this.storage.listQueuedMessages(sessionId).some((item) => item.id === messageId)) {
      return { accepted: false };
    }
    this.state.immediateQueuedMessages.set(sessionId, messageId);
    try {
      const stopped = this.stop(sessionId);
      if (stopped.activeTurnId !== null || this.state.startingQueuedMessages.has(sessionId)) {
        pauseQueue(this.state, sessionId, 'stopped');
      }
      scheduleNextQueued(this.state, sessionId, false);
      return { accepted: true };
    } catch (error) {
      this.state.immediateQueuedMessages.delete(sessionId);
      throw error;
    }
  }

  isQueuePaused(sessionId: string): boolean {
    return isQueuePaused(this.state, sessionId);
  }

  stop(sessionId: string, shuttingDown = false): StopSessionResult {
    this.closeCommandShell?.(sessionId);
    stopBackgroundCompaction(this.state, sessionId);
    const cancelledGoal = this.cancelGoalRetry(sessionId);
    const active = this.state.activeRuns.get(sessionId);
    const starting = this.state.startingQueuedMessages.get(sessionId);
    if (starting || this.state.queuesWaitingForReclaim.has(sessionId)) {
      if (starting) starting.stopped = true;
      pauseQueue(this.state, sessionId, 'stopped');
      if (!active) return { sessionId, stopped: true, activeTurnId: null };
    }
    if (!active) {
      const lease = this.storage.getSessionLease(sessionId);
      if (lease && lease.expiresAt > this.clock.nowIso() && lease.holderProcessId !== this.processId) {
        throw unsupported(
          `跨进程停止会话（会话正由另一进程 ${lease.holderProcessId} 持有，尚未建立带认证的跨进程控制通道）`,
        );
      }
      // 没有内存里的 run，但库里可能仍停在 running（崩溃遗留、异常退出）。
      // 停止键在这种局面下不能空转：主动收敛陈旧轮次，让用户按一下就有结果。
      const previousStatus = this.storage.getSession(sessionId)?.status;
      const reconciled = this.storage.recoverStaleSessionRuns(sessionId);
      this.dismissGoalCheckpoint(sessionId);
      if (reconciled && (previousStatus === 'running' || previousStatus === 'waitingApproval')) {
        const events: RunEvent[] = [];
        this.storage.withUncontestedTurnWrite(sessionId, null, () => {
          this.storage.updateSessionStatus(sessionId, 'idle', null);
          appendEventForTx(this.state, events, {
            sessionId, turnId: null, callId: null,
            owner: { kind: 'system', id: 'stop', label: null },
            type: 'session.status', payload: { status: 'idle', reason: '已收敛中断会话' },
          });
        });
        notifySubscribers(this.state, sessionId, events);
      }
      return {
        sessionId,
        stopped: reconciled || cancelledGoal,
        activeTurnId: null,
      };
    }
    active.controller.abort(shuttingDown ? undefined : USER_STOP);
    if (!shuttingDown) {
      scheduleForcedStop(active.controller, () => {
        if (this.state.activeRuns.get(sessionId) !== active) return;
        const events: RunEvent[] = [];
        try {
          const lease = this.storage.getSessionLease(sessionId);
          const writeStopped = () => {
            const session = this.storage.getSession(sessionId);
            const turn = this.storage.getTurn(active.turnId);
            if (!session || (session.activeTurnId !== null && session.activeTurnId !== active.turnId)) return undefined;
            if (session.activeTurnId === null || !turn) {
              this.storage.releaseSessionLease({ sessionId, leaseToken: active.leaseToken });
              return null;
            }
            const messages = this.storage.listMessages(sessionId, turn.id).map((message) =>
              message.status === 'running' ? this.storage.upsertMessage({ ...message, status: 'stopped' }) : message);
            const next = this.storage.updateTurn(turn.id, { status: 'stopped', endedAt: this.clock.nowIso() });
            this.storage.updateSessionStatus(sessionId, 'idle', null);
            clearTurnContinuationInTx(this.state, sessionId);
            const goal = this.storage.getSessionGoal(sessionId);
            if (goal?.status === 'active' && goal.continuation) {
              const paused = this.storage.setSessionGoal(sessionId, {
                objective: goal.objective, status: 'paused', blockedReason: '用户停止运行，已暂停目标续跑。',
                maxRounds: goal.maxRounds ?? this.state.readSettings().goalMaxRounds ?? DEFAULT_GOAL_MAX_ROUNDS,
              });
              appendEventForTx(this.state, events, {
                sessionId, turnId: turn.id, callId: null,
                owner: { kind: 'system', id: 'stop', label: null },
                type: 'session.goal_changed', payload: { goal: paused, workMode: session.workMode },
              });
            }
            const owner = { kind: 'system' as const, id: 'stop', label: null };
            appendEventForTx(this.state, events, {
              sessionId, turnId: turn.id, callId: null, owner,
              type: 'turn.stopped', payload: { turn: next, reason: '用户停止运行' },
            });
            appendEventForTx(this.state, events, {
              sessionId, turnId: turn.id, callId: null, owner,
              type: 'session.status', payload: { status: 'idle', reason: '用户停止运行' },
            });
            this.storage.releaseSessionLease({ sessionId, leaseToken: active.leaseToken });
            const userMessage = messages.find((message) => message.role === 'user');
            const assistantMessage = messages.filter((message) => message.role === 'assistant').at(-1) ?? null;
            return userMessage ? { turn: next, userMessage, assistantMessage, usage: this.getSessionUsage(sessionId) } : null;
          };
          const result = lease?.leaseToken === active.leaseToken && lease.expiresAt > this.clock.nowIso()
            ? this.storage.withSessionLease(sessionId, active.leaseToken, writeStopped)
            : this.storage.withUncontestedTurnWrite(sessionId, null, () => {
              const currentLease = this.storage.getSessionLease(sessionId);
              if (currentLease && currentLease.leaseToken !== active.leaseToken) return undefined;
              return writeStopped();
            });
          this.state.activeRuns.delete(sessionId);
          settleForcedStop(active.controller, result ?? null);
          if (result === undefined) {
            this.state.immediateQueuedMessages.delete(sessionId);
            return;
          }
        } catch (error) {
          if (error instanceof CoreError && error.code === 'LEASE_CONFLICT') {
            this.state.activeRuns.delete(sessionId);
            settleForcedStop(active.controller, null);
            this.state.immediateQueuedMessages.delete(sessionId);
          }
          return;
        }
        pauseQueue(this.state, sessionId, 'stopped');
        notifySubscribers(this.state, sessionId, events);
        if (this.state.immediateQueuedMessages.has(sessionId)) scheduleNextQueued(this.state, sessionId, false);
      });
    }
    return {
      sessionId,
      stopped: true,
      activeTurnId: active.turnId,
    };
  }

  async resume(input: ResumeSessionInput): Promise<ResumeSessionResult> {
    if (!this.storage.getSession(input.sessionId)) {
      throw notFound('Session', input.sessionId);
    }

    if (typeof input.text === 'string' && input.text.trim().length > 0) {
      // 续跑带正文 = 用户主动接话，与 send 同一条早取消口径。
      this.cancelTimersOnUserInput(input.sessionId);
      const { result, recoveredStaleRun } = await this.state.runTurn({
        sessionId: input.sessionId,
        text: input.text,
        providerId: input.providerId,
        modelId: input.modelId,
        thinkingMode: input.thinkingMode,
        reasoningEffort: input.reasoningEffort,
        maxOutputTokens: input.maxOutputTokens,
      });
      return {
        detail: this.getSessionDetail(input.sessionId)!,
        recoveredStaleRun,
        continuedTurn: result,
      };
    }

    const existingLease = this.storage.getSessionLease(input.sessionId);
    if (existingLease && existingLease.expiresAt > this.clock.nowIso()) {
      return {
        detail: this.getSessionDetail(input.sessionId)!,
        recoveredStaleRun: false,
        continuedTurn: null,
      };
    }

    const recoveryToken = newId('lease');
    const leaseRes = this.storage.acquireSessionLease({
      sessionId: input.sessionId,
      holderProcessId: this.processId,
      leaseToken: recoveryToken,
      ttlMs: this.state.leaseTtlMs,
    });
    if (!leaseRes.acquired) {
      return {
        detail: this.getSessionDetail(input.sessionId)!,
        recoveredStaleRun: false,
        continuedTurn: null,
      };
    }

    try {
      return {
        detail: this.getSessionDetail(input.sessionId)!,
        recoveredStaleRun: leaseRes.recoveredStaleRun,
        continuedTurn: null,
      };
    } finally {
      this.storage.releaseSessionLease({
        sessionId: input.sessionId,
        leaseToken: recoveryToken,
      });
    }
  }

  async requestAndAuditApproval(
    input: RequestApprovalInput,
  ): Promise<RequestApprovalOutcome> {
    return requestAndAuditApproval(this.state, input);
  }

  recordAutoApprovalAudit(input: {
    sessionId: string;
    turnId: string;
    callId: string;
    toolName: string;
    actionType: 'exec';
    normalizedPath: string | null;
    summary: string;
    reason: string;
  }): void {
    return recordAutoApprovalAudit(this.state, input);
  }

  registerInteractiveApproval(
    request: ApprovalRequest,
    options?: RegisterInteractiveApprovalOptions,
  ): Promise<ApprovalDecision> {
    return registerInteractiveApproval(this.state, request, options);
  }

  submitInteractiveApproval(input: SubmitApprovalInput): void {
    return submitInteractiveApproval(this.state, input);
  }

  extendApprovalTimeout(approvalId: string, extraMs?: number): ApprovalRequest {
    return extendApprovalTimeout(this.state, approvalId, extraMs);
  }

  askUserQuestions(input: {
    sessionId: string;
    turnId: string;
    callId: string;
    questions: UserQuestion[];
    signal?: AbortSignal;
    timeoutMs?: number;
  }): Promise<{ answers: Record<string, string>; cancelled: boolean }> {
    return askUserQuestions(this.state, input);
  }

  submitUserQuestion(input: SubmitUserQuestionInput): void {
    return submitUserQuestion(this.state, input);
  }

  listPendingQuestions(sessionId: string): UserQuestionRequest[] {
    return listPendingQuestions(this.state, sessionId);
  }

  listPendingApprovals(sessionId: string): ApprovalRequest[] {
    return listPendingApprovals(this.state, sessionId);
  }

  async listProviderConfigs(): Promise<ProviderConfigPublic[]> {
    return listProviderConfigs(this.state);
  }

  async saveProviderConfig(
    input: SaveProviderConfigInput,
  ): Promise<ProviderConfigPublic> {
    const saved = await saveProviderConfig(this.state, input);
    if (input.modelOptions !== undefined) {
      for (const sessionId of compactionSessionIds(this.state)) stopBackgroundCompaction(this.state, sessionId);
    }
    return saved;
  }

  async deleteProviderConfig(providerId: string): Promise<{ deleted: boolean }> {
    const deleted = await deleteProviderConfig(this.state, providerId);
    if (deleted.deleted) {
      for (const sessionId of compactionSessionIds(this.state)) stopBackgroundCompaction(this.state, sessionId);
    }
    return deleted;
  }

  async hasProviderKey(providerId: string): Promise<ProviderKeyStatus> {
    return hasProviderKey(this.state, providerId);
  }

  async setProviderKey(input: SetProviderKeyInput): Promise<ProviderKeyStatus> {
    return setProviderKey(this.state, input);
  }

  async deleteProviderKey(providerId: string): Promise<ProviderKeyStatus> {
    return deleteProviderKey(this.state, providerId);
  }

  getWorkbenchPort(): WorkbenchPort {
    return getWorkbenchPort(this.state);
  }

  async inspectAttachment(
    input: InspectAttachmentInput,
  ): Promise<InspectAttachmentResult> {
    return inspectAttachment(this.state, input);
  }

  cancelPolish(requestId: string): { canceled: boolean } {
    return cancelPolish(this.state, requestId);
  }

  async polishText(input: PolishTextInput): Promise<PolishTextResult> {
    return polishText(this.state, input);
  }
}
