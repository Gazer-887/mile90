import { isDeepStrictEqual } from 'node:util';
import { hasChronologicalErrorRecovery } from '../memory/ace-causal.js';
import { StuckDetector } from '../provider/stuck-detector.js';
import type {
  AttachmentInput, EventOwner, Message, ModelRouteMember, RunEvent, SendMessageInput, SendMessageResult, Session,
  TurnContinuationCheckpoint,
} from '../../shared/contracts.js';
import { GENUI_TEACHING_TEXT } from '../../shared/genui/teaching.js';
import { unwrapAllComposerChips } from '../../shared/composer-chips.js';
import { normalizeProviderUsage } from '../../shared/usage.js';
import {
  ATTACHMENT_MAX_COUNT, assertAttachmentBudget, buildUserContentParts,
} from '../attachments.js';
import { extractMentionedPaths, resolveMatchingRules } from '../skills/rule-registry.js';
import { readContextBlockedKeys, type ContextXrayPart } from '../context-xray.js';
import {
  CoreError, leaseConflict, notFound, toErrorInfo, unsupported, validationError,
} from '../errors.js';
import {
  buildTakeoverPrefix, buildHistoryContentWithAttachments, prepareAutomaticCompact,
  buildEnvironmentAndInstructionParts, contentToPlainText, estimateHistoryTokens,
} from './context-and-compact.js';
import type { SessionRuntimeState } from './session-state.js';
import { newId, type QueuedStart, type ActiveRunState, type GoalAttempt } from './session-state.js';
import {
  DEFAULT_GOAL_MAX_ROUNDS, clearGoalCheckpointInTx, forgetGoalWork, getRunningGoal, isCurrentGoalAttempt, pauseFailedGoalInTx, pauseStoppedGoalInTx,
  shouldRetryGoalAttempt, saveGoalCheckpointInTx, stopGoalOnShutdown,
} from './goal-controller.js';
import {
  acceptTurnContinuationInTx, clearTurnContinuationInTx, markTurnContinuationOnShutdown, saveTurnContinuationStartInTx,
} from './turn-continuation.js';
import { resolveExplicitMentions } from './mention-context.js';
import { resolveAttachments, resolveSessionModel } from './model-and-attachments.js';
import { notifyQueueChanged, pauseQueue, scheduleNextQueued } from './queue-controller.js';
import {
  notifySubscribers, appendEventForTx, emitEphemeralDelta, recordContextXray, runFencedTurnWrite,
} from './session-events.js';
import { clearAcceptedDraft } from './session-drafts.js';
import { beginTurnPlan, finishTurnPlan, isTurnPlanning } from './turn-plan-policy.js';
import { settlePendingPlanTeam, type PlanTeamApproval } from './pending-plan-team.js';
import { awaitCompactionShadow, startBackgroundCompaction } from './background-compaction.js';
import { assertBtwInteractive, readBtwParentProgress } from './btw-session.js';
import type { ProviderStreamChunk, ProviderTurnRequest, RoutedToolOutcome, StoragePort } from '../ports.js';
import { t } from '../../shared/i18n/index.js';
import { TOOL_LOOP_PAUSED, type LoopTurnRequest } from '../provider/types.js';
import type { SessionService } from '../session-service.js';
import { buildRouteCheckpoint, sanitizeRouteHistory } from '../provider/history-sanitizer.js';
import { type ModelRouteAttempt, readRouteGroupId } from '../provider/model-router.js';
import { streamDisconnected } from '../provider/protocol-loop.js';
import { isTransientProviderTransportError, sleepWithAbort } from '../provider/protocol-http.js';
import {
  beginOrchestrationInTx, buildOrchestrationHandoffText, finishOrchestrationInTx,
  getSessionOrchestration, pendingOrchestration, resolveOrchestratedTurn,
} from './orchestrator.js';

/**
 * 计划模式的 system 段（五阶段只读规划工作流）。
 *
 * 计划模式下模型**只出方案、不动手**：不写文件、不执行命令、不改配置。
 * 注意这只是「劝」——真正的边界在 ExecutionGate.assertNotPlanMode（强制拦截）。
 * 提示词负责让模型按正确顺序思考，闸负责在它不守规矩时兜住。
 */
const PLAN_MODE_SYSTEM_TEXT = [
  '当前会话处于「计划模式」。你的任务是产出一份经过研究的计划，而不是直接实施。',
  '',
  '## 五阶段工作流',
  '1. 理解：先读代码与资料，弄清需求涉及哪些文件与既有实现。主动找可复用的函数与模式，避免重复造。',
  '2. 设计：基于探索结果给出实现路径，说明取舍与风险。',
  '3. 评审：回到关键文件核对细节；仍有不确定的用户偏好时，用 ask_user_question 问清楚（不要靠猜）。',
  '4. 定稿：给出最终计划——先写「为什么做」（背景与目标），再写推荐方案（不罗列所有备选），点名要改的关键文件、要复用的既有函数，并给出端到端验证方式。',
  '5. 交付批准：调用 exit_plan_mode 把完整计划交给用户批准。',
  '',
  '## 硬性约束',
  '- 不要调用任何会改变磁盘、执行命令或发起外部副作用的工具（write_file、edit_file、delete_file、run_command、browser_* 等）。执行闸会直接拒绝，不是建议。',
  '- 允许的只读工具：read_file、list_dir、find_files、search_code、file_history、todo_write、ask_user_question。',
  '- 每轮回答只能以「提问」或「交付计划」结束；不要用正文问「这个计划行不行」——那是 exit_plan_mode 的职责。',
  '- 计划要能扫读又要够执行：不写空话，也不把每个文件每一行都列出来。',
  '',
  '用户批准后（exit_plan_mode 返回成功），才进入执行；无论是普通执行还是按目标持续推进，计划获批后请第一时间调用 todo_write 拆解可执行待办清单并在实施过程中实时更新进度。',
].join('\n');

const interactiveLoopHosts = new WeakSet<SessionService>();
export const USER_STOP = new DOMException('用户停止运行', 'AbortError');
const forcedStops = new WeakSet<AbortController>();
type ResolveForcedStop = (result: SendMessageResult | null) => void;
const forceStopResolvers = new WeakMap<AbortController, ResolveForcedStop>();
const forceStopTimers = new WeakMap<AbortController, ReturnType<typeof setTimeout>>();

export function scheduleForcedStop(controller: AbortController, stop: () => void): void {
  if (forceStopTimers.has(controller)) return;
  const timer = setTimeout(() => {
    forceStopTimers.delete(controller);
    stop();
  }, 1500);
  timer.unref();
  forceStopTimers.set(controller, timer);
}

export function settleForcedStop(controller: AbortController, result: SendMessageResult | null): void {
  forcedStops.add(controller);
  forceStopResolvers.get(controller)?.(result);
}

export function enableInteractiveLoopPrompts(service: SessionService): void {
  interactiveLoopHosts.add(service);
}

const drainingTurnStores = new WeakSet<StoragePort>();
const closingTurnStores = new WeakSet<StoragePort>();
const heartbeatsByStore = new WeakMap<StoragePort, Set<ReturnType<typeof setInterval>>>();

export function beginTurnShutdown(storage: StoragePort): void {
  drainingTurnStores.add(storage);
}

function assertTurnStoreAccepting(storage: StoragePort): void {
  if (drainingTurnStores.has(storage)) throw new CoreError('ABORTED', '宿主正在退出', { recoverable: true });
}

/** 宿主退出时同步收尾，避免 Electron 在异步模型流返回之前关闭数据库。 */
export function flushStoppedTurnsOnShutdown(
  storage: StoragePort,
  processId: string,
  endedAt: string,
  options?: { explicitRestart?: boolean },
): void {
  beginTurnShutdown(storage);
  closingTurnStores.add(storage);
  for (const timer of heartbeatsByStore.get(storage) ?? []) clearInterval(timer);
  heartbeatsByStore.delete(storage);
  for (const session of storage.listAllSessions()) {
    const lease = storage.getSessionLease(session.id);
    if (!lease || lease.holderProcessId !== processId) continue;
    const write = () => {
      const turnId = storage.getSession(session.id)?.activeTurnId;
      if (turnId) {
        for (const message of storage.listMessages(session.id, turnId)) {
          if (message.status === 'running') storage.upsertMessage({ ...message, status: 'stopped' });
        }
        storage.updateTurn(turnId, {
          status: 'stopped', endedAt,
          ...(session.kind === 'main' && session.archivedAt === null ? {
            error: { code: 'ABORTED', detail: 'SHUTDOWN_RECOVERY', message: '应用退出时中断', recoverable: true },
          } : {}),
        });
        storage.updateSessionStatus(session.id, 'stopped', null);
        const activeGoal = storage.getSessionGoal(session.id);
        const pausedGoalObjective =
          activeGoal?.status === 'active' && activeGoal.continuation ? activeGoal.objective : null;
        stopGoalOnShutdown(storage, session.id, turnId, endedAt);
        markTurnContinuationOnShutdown(storage, session.id, turnId, endedAt, {
          explicitRestart: options?.explicitRestart === true,
          pausedGoalObjective,
        });
      }
      storage.releaseSessionLease({ sessionId: session.id, leaseToken: lease.leaseToken });
    };
    if (lease.expiresAt > endedAt) storage.withSessionLease(session.id, lease.leaseToken, write);
    else storage.withUncontestedTurnWrite(session.id, null, write);
  }
}

function assertTurnStoreOpen(storage: StoragePort): void {
  if (closingTurnStores.has(storage)) throw new CoreError('ABORTED', '宿主退出，轮次已停止', { recoverable: true });
}

function buildLeaseLostError(state: SessionRuntimeState, sessionId: string): CoreError {
  const current = state.storage.getSessionLease(sessionId);
  const holder = current?.holderProcessId ?? 'expired';
  const expiresAt = current?.expiresAt ?? state.clock.nowIso();
  return leaseConflict(sessionId, holder, expiresAt);
}

export function executeSessionTurn(
  state: SessionRuntimeState,
  input: SendMessageInput,
  /** 队列调度器提供消息 ID，建轮事务提交后回传这条消息对应的轮次。 */
  acceptance?: QueuedStart,
  onHandoffTurnCreated?: () => void,
  goalAttempt?: GoalAttempt,
  continuation?: { checkpoint: TurnContinuationCheckpoint; onAccepted: () => void },
): Promise<{ result: SendMessageResult; recoveredStaleRun: boolean }> {
  return new Promise((resolve, reject) => {
    void runSessionTurn(state, input, acceptance, onHandoffTurnCreated, goalAttempt, continuation, (recoveredStaleRun) => {
      return (result) => {
        if (result) resolve({ result, recoveredStaleRun });
        else reject(new CoreError('ABORTED', '会话轮次已停止', { recoverable: true }));
      };
    }).then(resolve, reject);
  });
}

async function runSessionTurn(
  state: SessionRuntimeState,
  input: SendMessageInput,
  /** 队列调度器提供消息 ID，建轮事务提交后回传这条消息对应的轮次。 */
  acceptance: QueuedStart | undefined,
  onHandoffTurnCreated: (() => void) | undefined,
  goalAttempt: GoalAttempt | undefined,
  continuation: { checkpoint: TurnContinuationCheckpoint; onAccepted: () => void } | undefined,
  onForcedStop: (recoveredStaleRun: boolean) => ResolveForcedStop,
): Promise<{ result: SendMessageResult; recoveredStaleRun: boolean }> {
  assertTurnStoreAccepting(state.storage);
  if (acceptance && !input.internal) {
    const queued = state.storage.listQueuedMessages(input.sessionId).find(item => item.id === acceptance.messageId);
    const meta = queued?.attachments;
    if (meta && typeof meta === 'object' && 'internal' in meta && meta.internal === true) {
      input = { ...input, internal: true };
    }
  }
  const text = input.text.trim();
  const requestedAttachments = input.attachments ?? [];
  if (!text && requestedAttachments.length === 0) {
    throw validationError('发送内容不能为空');
  }
  if (requestedAttachments.length > ATTACHMENT_MAX_COUNT) {
    throw validationError(
      `单条消息最多 ${ATTACHMENT_MAX_COUNT} 个附件，当前 ${requestedAttachments.length} 个`,
    );
  }
  const storedSession = state.storage.getSession(input.sessionId);
  if (!storedSession) throw notFound('Session', input.sessionId);
  let session: Session = storedSession;
  assertBtwInteractive(state.storage, session);
  const btwProgress = input.includeBtwParentProgress ? readBtwParentProgress(state.storage, session.id) : null;
  if (!input.internal) state.memoryHooks?.notifyUserActivity?.(input.sessionId);
  // 附件在这里就完成校验与读取：发生在获取租约、创建轮次之前，
  // 校验失败不会留下半个轮次。发送时重算哈希，文件被移动/修改即拒绝。
  const resolvedAttachments = await resolveAttachments(state,
    session.workspaceRoot,
    requestedAttachments,
  );
  const resolvedMentions = input.internal ? null : await resolveExplicitMentions({
    text, workspaceRoot: session.workspaceRoot, pathPolicy: state.attachmentPolicy, mcpResourcePort: state.mcpResourcePort,
  });
  assertTurnStoreOpen(state.storage);
  if (acceptance?.stopped) throw validationError('已停止发送待发消息');
  const attachmentRefs = resolvedAttachments.map((item) => item.attachment);
  assertAttachmentBudget(attachmentRefs);
  // 接管交还摘要：作为本轮上下文前缀发给模型，用户消息正文只保留用户原话。
  const takeover = input.takeoverSummary ?? null;
  const takeoverPrefix =
    takeover && (takeover.inputs.length > 0 || takeover.outputTail.length > 0)
      ? buildTakeoverPrefix(takeover)
      : '';
  if (state.providerPort.name === 'unsupported') {
    throw unsupported(
      '模型对话发送（尚未注入真实 ProviderPort 实现，核心不伪造模型输出）',
    );
  }

  assertTurnStoreAccepting(state.storage);
  const leaseToken = newId('lease');
  if (goalAttempt && !isCurrentGoalAttempt(state, input.sessionId, goalAttempt)) {
    throw validationError('目标状态已变更，取消自动续跑');
  }
  const leaseRes = state.storage.acquireSessionLease({
    sessionId: input.sessionId,
    holderProcessId: state.processId,
    leaseToken,
    ttlMs: state.leaseTtlMs,
  });
  if (!leaseRes.acquired) {
    throw leaseConflict(
      input.sessionId,
      leaseRes.conflict.holderProcessId,
      leaseRes.conflict.expiresAt,
    );
  }

  const controller = new AbortController();
  const turnId = newId('turn');
  const callId = newId('call');
  const runState: ActiveRunState = {
    turnId,
    leaseToken,
    controller,
    leaseLostError: null,
  };
  state.activeRuns.set(input.sessionId, runState);
  if (goalAttempt) goalAttempt.startingController = controller;

  const heartbeatTimer = setInterval(() => {
    try {
      const renewed = state.storage.heartbeatSessionLease({
        sessionId: input.sessionId,
        leaseToken,
        ttlMs: state.leaseTtlMs,
      });
      if (!renewed) {
        const conflictErr = buildLeaseLostError(state, input.sessionId);
        runState.leaseLostError = conflictErr;
        if (!controller.signal.aborted) {
          controller.abort(conflictErr);
        }
      }
    } catch (err) {
      const conflictErr = new CoreError('LEASE_CONFLICT', '会话写入租约心跳续期失败，已中止运行', {
        recoverable: true,
        detail: err instanceof Error ? err.message : String(err),
        cause: err,
      });
      runState.leaseLostError = conflictErr;
      if (!controller.signal.aborted) {
        controller.abort(conflictErr);
      }
    }
  }, Math.max(50, state.leaseHeartbeatIntervalMs));
  heartbeatTimer.unref?.();
  const heartbeats = heartbeatsByStore.get(state.storage) ?? new Set();
  heartbeats.add(heartbeatTimer);
  heartbeatsByStore.set(state.storage, heartbeats);
  const clearHeartbeat = () => {
    clearInterval(heartbeatTimer);
    heartbeats.delete(heartbeatTimer);
  };
  const resolveStopped = onForcedStop(leaseRes.recoveredStaleRun);
  forceStopResolvers.set(controller, (result) => {
    clearHeartbeat();
    finishTurnPlan(state.storage, input.sessionId, turnId);
    if (goalAttempt) delete goalAttempt.startingController;
    forceStopResolvers.delete(controller);
    resolveStopped(result);
  });

  const mainOwner: EventOwner = { kind: 'main', id: callId, label: null };

  /**
   * 本轮结局，供 finally 决定队列是继续还是暂停（P0）。
   * 三个出口各赋一次：正常完成 / 用户停止或中断 / 出错。
   */
  let turnOutcome: 'completed' | 'stopped' | 'failed' = 'failed';
  let turnCreated = false;
  let pausedToolLoopReason: string | null = null;
  let handoffText: string | null = null;
  let planTeamApproval: PlanTeamApproval | null | undefined;
  let route: ModelRouteAttempt | null = null;
  let currentRouteTarget: ModelRouteMember | undefined;
  let routeSucceeded = false;
  let backgroundTarget: { providerId: string; modelId: string } | null = null;
  let backgroundBaseline: { estimatedTokens: number; prefixTokens: number; window: number } | null = null;
  try {
    // 附件校验期间仍可能切换模型或编排，拿到租约后重读已提交的选择和工作模式。
    const leasedSession = state.storage.getSession(input.sessionId);
    if (!leasedSession || leasedSession.deletedAt) throw notFound('Session', input.sessionId);
    if (leasedSession.archivedAt !== null) throw validationError('请先取消归档，再发送消息');
    session = leasedSession;
    controller.signal.throwIfAborted();
    if (goalAttempt && !isCurrentGoalAttempt(state, input.sessionId, goalAttempt)) {
      throw validationError('目标状态已变更，取消自动续跑');
    }
    // 自动出队须继承该会话最近实际使用的模型。建轮提交后才更新内存记录。
    const orchestration = await resolveOrchestratedTurn(state, session);
    assertTurnStoreOpen(state.storage);
    controller.signal.throwIfAborted();
    if ((input.modeIntent?.mode === 'plan' || continuation?.checkpoint.workMode === 'plan') && orchestration?.phase === 'execute') {
      throw validationError('执行编排仍在进行，请先交回规划。');
    }
    if (onHandoffTurnCreated && !orchestration) throw validationError('自动交接的模型配置已失效，请检查编排设置。');
    if (orchestration) runState.orchestration = orchestration;
    const assigned = orchestration?.target;
    const group = assigned
      ? 'routeGroupId' in assigned ? state.modelRouter.requireGroup(assigned.routeGroupId) : null
      : input.routeGroupId === undefined ? state.modelRouter.getGroup(readRouteGroupId(state.storage, session.id))
        : input.routeGroupId ? state.modelRouter.requireGroup(input.routeGroupId) : null;
    route = group ? state.modelRouter.start(group) : null;
    const initialTarget: ModelRouteMember = route?.first ?? (assigned && 'providerId' in assigned
      ? assigned : resolveSessionModel(state, session, input.providerId, input.modelId));
    currentRouteTarget = initialTarget;
    const { providerId, modelId } = initialTarget;
    backgroundTarget = { providerId, modelId };
    if (onHandoffTurnCreated) {
      await state.providerPort.preflightTurn?.(providerId, modelId);
      controller.signal.throwIfAborted();
    }
    let turnStartHookContext: string | null = null;
    if (state.hookEngine) {
      const startHookRes = await state.hookEngine.trigger({
        event: 'TurnStart',
        workspaceRoot: session.workspaceRoot,
        sessionId: input.sessionId,
        payload: { userText: text },
        signal: controller.signal,
      });
      if (startHookRes.blocked) {
        throw validationError(startHookRes.reason ?? '生命周期钩子拦截了本轮对话启动');
      }
      turnStartHookContext = startHookRes.additionalContext;
    }
    assertTurnStoreAccepting(state.storage);
    if (acceptance?.stopped) throw validationError('已停止发送待发消息');

    const initPendingEvents: RunEvent[] = [];
    const { priorMessages, turn, userMessage, trackingGoal } = state.storage.withSessionLease(
      input.sessionId,
      leaseToken,
      () => {
        controller.signal.throwIfAborted();
        if (goalAttempt && !isCurrentGoalAttempt(state, input.sessionId, goalAttempt)) {
          throw validationError('目标状态已变更，取消自动续跑');
        }
        if (acceptance && !state.storage.removeQueuedMessage(input.sessionId, acceptance.messageId)) {
          throw notFound('QueuedMessage', acceptance.messageId);
        }
        session = state.storage.getSession(input.sessionId) ?? session;
        const previousGoal = state.storage.getSessionGoal(session.id);
        let currentGoal = continuation
          ? acceptTurnContinuationInTx(state, session, continuation.checkpoint) ?? previousGoal
          : previousGoal;
        const { modeIntent } = input;
        if (modeIntent?.objective) {
          currentGoal = state.storage.setSessionGoal(session.id, {
            objective: modeIntent.objective, status: 'active', continuation: true,
            maxRounds: currentGoal?.maxRounds ?? state.readSettings().goalMaxRounds ?? DEFAULT_GOAL_MAX_ROUNDS,
          });
          if (previousGoal?.objective !== currentGoal?.objective) clearGoalCheckpointInTx(state, session.id);
        }
        const goalChanged = !isDeepStrictEqual(previousGoal, currentGoal);
        if (modeIntent && (modeIntent.mode === 'plan' || session.workMode !== 'plan')) {
          session = state.storage.setWorkMode(session.id, modeIntent.mode);
        }
        session = beginOrchestrationInTx(state, session, orchestration);
        const history = state.storage.listMessages(input.sessionId);
        const createdTurn = state.storage.createTurn({
          id: turnId,
          sessionId: input.sessionId,
          providerId,
          modelId,
        });
        clearAcceptedDraft(state, input);
        state.storage.updateSessionStatus(input.sessionId, 'running', createdTurn.id);
        appendEventForTx(state, initPendingEvents, {
          sessionId: input.sessionId,
          turnId: createdTurn.id,
          callId: null,
          owner: mainOwner,
          type: 'session.status',
          payload: { status: 'running', reason: null },
        });
        appendEventForTx(state, initPendingEvents, {
          sessionId: input.sessionId,
          turnId: createdTurn.id,
          callId: null,
          owner: mainOwner,
          type: 'turn.started',
          payload: {
            turn: createdTurn,
            ...(input.requestId ? { requestId: input.requestId } : {}),
          },
        });
        const createdUserMsg = state.storage.upsertMessage({
          id: newId('msg'),
          sessionId: input.sessionId,
          turnId: createdTurn.id,
          role: 'user',
          content: text,
          status: 'completed',
          ...(attachmentRefs.length > 0 ? { attachments: attachmentRefs } : {}),
          ...(input.internal === true ? { visibility: 'internal' as const } : {}),
          ...(input.requestId ? { requestId: input.requestId } : {}),
        });
        appendEventForTx(state, initPendingEvents, {
          sessionId: input.sessionId,
          turnId: createdTurn.id,
          callId: null,
          owner: mainOwner,
          type: 'message.completed',
          payload: { message: createdUserMsg },
        });
        if (orchestration || session.workMode !== leasedSession.workMode) {
          appendEventForTx(state, initPendingEvents, {
            sessionId: session.id, turnId: createdTurn.id, callId, owner: mainOwner,
            type: 'session.orchestrator_changed', payload: { orchestrator: getSessionOrchestration(state, session), workMode: session.workMode },
          });
        }
        if (goalChanged || session.workMode !== leasedSession.workMode) {
          appendEventForTx(state, initPendingEvents, {
            sessionId: session.id, turnId: createdTurn.id, callId, owner: mainOwner,
            type: 'session.goal_changed', payload: { goal: currentGoal, workMode: session.workMode },
          });
        }
        const trackingGoal = input.planForTurn ? null : getRunningGoal(state, session);
        if (trackingGoal) saveGoalCheckpointInTx(state, session.id, trackingGoal, turnId, 'start', true);
        saveTurnContinuationStartInTx(state, {
          session,
          turnId,
          text,
          internal: input.internal === true,
          planForTurn: input.planForTurn,
          goalObjective: trackingGoal?.objective ?? currentGoal?.objective ?? null,
        });
        return {
          priorMessages: history,
          turn: createdTurn,
          userMessage: createdUserMsg,
          trackingGoal,
        };
      },
    );
    turnCreated = true;

    let assistantMsgId = newId('msg');
    let lastCompletedStep: Message | null = null;
    let assistantContent = '';
    let assistantReasoning = '';
    let hasReasoning = false;
    let assistantCreated = false;
    let assistantDirty = false;
    let lastFlushAtMs = 0;
    let charsSinceLastFlush = 0;
    /**
     * 正文被非文本片段打断后，补足段落间的双换行。
     */
    let needsParagraphBreakBeforeNextText = false;
    /**
     * 本轮是否因 team_wait 主动收尾。
     * 它会让「aborted」走 completed 而不是 stopped——成员睡下是自己要求的正常收尾，
     * 用 stopped 会连带触发队列暂停与界面「已中断」文案。
     */
    let parkedByTeamWait = false;
    /**
     * 本轮是否因 `schedule_wakeup` 主动收尾（M12-1）。
     *
     * 与 `parkedByTeamWait` 同一条收尾路径（轮次记 completed、零租约、不暂停队列），
     * 但分开记：两者被取消/唤醒的语义不同，混成一个标记会让「谁把我叫醒的」不可判定。
     */
    let parkedByWakeup = false;
    const PARTIAL_FLUSH_CHAR_THRESHOLD = 1500;

    const shouldFlushPartialNow = (isFirst: boolean): boolean => {
      if (isFirst || state.partialFlushIntervalMs === 0) {
        return true;
      }
      if (charsSinceLastFlush >= PARTIAL_FLUSH_CHAR_THRESHOLD) {
        return true;
      }
      const nowMs = state.clock.nowMs();
      return lastFlushAtMs === 0 || nowMs - lastFlushAtMs >= state.partialFlushIntervalMs;
    };

    const flushPartialAssistantInTx = (force: boolean): void => {
      if (!assistantCreated || !assistantDirty) {
        return;
      }
      const nowMs = state.clock.nowMs();
      if (
        !force &&
        state.partialFlushIntervalMs > 0 &&
        lastFlushAtMs > 0 &&
        nowMs - lastFlushAtMs < state.partialFlushIntervalMs &&
        charsSinceLastFlush < PARTIAL_FLUSH_CHAR_THRESHOLD
      ) {
        return;
      }
      state.storage.upsertMessage({
        id: assistantMsgId,
        sessionId: input.sessionId,
        turnId: turn.id,
        role: 'assistant',
        content: assistantContent,
        reasoning: hasReasoning ? assistantReasoning : null,
        status: 'running',
      });
      assistantDirty = false;
      charsSinceLastFlush = 0;
      lastFlushAtMs = nowMs;
    };

    const completeAssistantStepInTx = (events: RunEvent[]): Message | null => {
      if (!assistantCreated) return null;
      const message = state.storage.upsertMessage({
        id: assistantMsgId, sessionId: input.sessionId, turnId: turn.id,
        role: 'assistant', content: assistantContent,
        reasoning: hasReasoning ? assistantReasoning : null, status: 'completed',
      });
      appendEventForTx(state, events, {
        sessionId: input.sessionId, turnId: turn.id, callId, owner: mainOwner,
        type: 'message.completed', payload: { message },
      });
      return message;
    };

    const splitToolStep = (): void => {
      if (!assistantContent.trim()) return;
      const events: RunEvent[] = [];
      lastCompletedStep = state.storage.withSessionLease(input.sessionId, leaseToken,
        () => completeAssistantStepInTx(events));
      assistantMsgId = newId('msg');
      assistantContent = '';
      assistantReasoning = '';
      hasReasoning = assistantCreated = assistantDirty = false;
      lastFlushAtMs = charsSinceLastFlush = 0;
      needsParagraphBreakBeforeNextText = false;
      notifySubscribers(state, input.sessionId, events);
    };

    /**
     * 正常收尾（completed）：对话完成与「成员睡下」共用这一条路径。
     *
     * 为什么让 team_wait 也走 completed 而不是 stopped：
     * stopped 的语义是「被打断」（用户停止/租约丢失），会触发队列暂停、界面显示中断。
     * 成员睡下是**它自己要求的正常收尾**，轮次本身就完成了——用 stopped 会让每次睡下都像出事。
     */
    const finishCompletedInFencedTx = (reason: string | null): SendMessageResult => {
      const completeEvents: RunEvent[] = [];
      const { completedAssistant, completedTurn, handoff } = state.storage.withSessionLease(
        input.sessionId,
        leaseToken,
        () => {
          const assistantMsg = completeAssistantStepInTx(completeEvents) ?? lastCompletedStep;
          const nextTurn = state.storage.updateTurn(turn.id, {
            status: 'completed',
            endedAt: state.clock.nowIso(),
          });
          state.storage.updateSessionStatus(input.sessionId, 'completed', null);
          if (trackingGoal) saveGoalCheckpointInTx(state, session.id, trackingGoal, turnId, 'finish', false, assistantMsg?.content);
          clearTurnContinuationInTx(state, input.sessionId);
          const handoff = finishOrchestrationInTx(state, session, runState);
          if (handoff) {
            appendEventForTx(state, completeEvents, {
              sessionId: session.id, turnId: turn.id, callId, owner: mainOwner,
              type: 'session.orchestrator_changed',
              payload: { orchestrator: getSessionOrchestration(state, session), workMode: handoff.mode },
            });
          }
          appendEventForTx(state, completeEvents, {
            sessionId: input.sessionId,
            turnId: turn.id,
            callId,
            owner: mainOwner,
            type: 'turn.completed',
            payload: { turn: nextTurn },
          });
          appendEventForTx(state, completeEvents, {
            sessionId: input.sessionId,
            turnId: turn.id,
            callId: null,
            owner: mainOwner,
            type: 'session.status',
            payload: { status: 'completed', reason },
          });
          return { completedAssistant: assistantMsg, completedTurn: nextTurn, handoff };
        },
      );
      if (handoff) {
        handoffText = buildOrchestrationHandoffText(handoff.phase, handoff.handoff);
        if (handoff.phase === 'execute') planTeamApproval = handoff.planTeamApproval;
      }
      notifySubscribers(state, input.sessionId, completeEvents);
      return {
        turn: completedTurn,
        userMessage,
        assistantMessage: completedAssistant,
        usage: state.service.getSessionUsage(input.sessionId),
      };
    };

    const finishStoppedInFencedTx = (): SendMessageResult => {
      const pendingEvents: RunEvent[] = [];
      const { stoppedAssistant, stoppedTurn } = state.storage.withSessionLease(
        input.sessionId,
        leaseToken,
        () => {
          const assistantMsg = assistantCreated
            ? state.storage.upsertMessage({
                id: assistantMsgId,
                sessionId: input.sessionId,
                turnId: turn.id,
                role: 'assistant',
                content: assistantContent,
                reasoning: hasReasoning ? assistantReasoning : null,
                status: 'stopped',
              })
            : null;
          if (assistantMsg) {
            appendEventForTx(state, pendingEvents, {
              sessionId: input.sessionId,
              turnId: turn.id,
              callId,
              owner: mainOwner,
              type: 'message.completed',
              payload: { message: assistantMsg },
            });
          }
          for (const message of state.storage.listMessages(input.sessionId, turn.id)) {
            if (message.role !== 'tool' || message.status !== 'running') continue;
            const stoppedTool = state.storage.upsertMessage({ ...message, status: 'stopped' });
            appendEventForTx(state, pendingEvents, {
              sessionId: input.sessionId, turnId: turn.id, callId: message.toolCallId,
              owner: mainOwner, type: 'message.completed', payload: { message: stoppedTool },
            });
          }
          const nextTurn = state.storage.updateTurn(turn.id, {
            status: 'stopped',
            endedAt: state.clock.nowIso(),
          });
          const status = controller.signal.reason === USER_STOP || pausedToolLoopReason ? 'idle' : 'stopped';
          state.storage.updateSessionStatus(input.sessionId, status, null);
          clearTurnContinuationInTx(state, input.sessionId);
          if (trackingGoal) {
            const latestSession = state.storage.getSession(input.sessionId) ?? session;
            const pausedGoal = pauseStoppedGoalInTx(state, latestSession, trackingGoal, pausedToolLoopReason ?? undefined);
            saveGoalCheckpointInTx(state, session.id, trackingGoal, turnId, 'finish', false, assistantContent);
            if (pausedGoal) {
              appendEventForTx(state, pendingEvents, {
                sessionId: input.sessionId,
                turnId: turn.id,
                callId,
                owner: mainOwner,
                type: 'session.goal_changed',
                payload: { goal: pausedGoal, workMode: latestSession.workMode },
              });
            }
          }
          appendEventForTx(state, pendingEvents, {
            sessionId: input.sessionId,
            turnId: turn.id,
            callId,
            owner: mainOwner,
            type: 'turn.stopped',
            payload: { turn: nextTurn, reason: pausedToolLoopReason ?? '用户停止运行' },
          });
          appendEventForTx(state, pendingEvents, {
            sessionId: input.sessionId,
            turnId: turn.id,
            callId: null,
            owner: mainOwner,
            type: 'session.status',
            payload: { status, reason: pausedToolLoopReason ?? '用户停止运行' },
          });
          return { stoppedAssistant: assistantMsg, stoppedTurn: nextTurn };
        },
      );
      notifySubscribers(state, input.sessionId, pendingEvents);
      return {
        turn: stoppedTurn,
        userMessage,
        assistantMessage: stoppedAssistant,
        usage: state.service.getSessionUsage(input.sessionId),
      };
    };

    // 创建轮次后的上下文准备也可能失败。与流式执行共用终态、租约和队列收尾。
    let contextReady = false;
    try {
      continuation?.onAccepted();
      if (input.planForTurn) beginTurnPlan(state.storage, session.id, turnId, input.goalAfterPlan === true);
      if (goalAttempt) {
        goalAttempt.turnId = turnId;
        delete goalAttempt.startingController;
      } else forgetGoalWork(state, session.id);
      onHandoffTurnCreated?.();
      if (providerId !== 'default' && modelId !== 'default') {
        state.lastModelBySession.set(input.sessionId, { providerId, modelId });
      }
      if (acceptance) {
        acceptance.turnId = turnId;
        state.startingQueuedMessages.delete(input.sessionId);
      }
      notifySubscribers(state, input.sessionId, initPendingEvents);
      if (acceptance) notifyQueueChanged(state, input.sessionId);

      // 历史消息只带文本：附件在回放时用 attach 时缓存的预览拼成说明块，
      // 不实时读盘（文件可能已被移动），也不把历史图片重复编码进每轮上下文。
      //
      // 团队身份（M4 切片 2）：成员会话必须知道「我是谁、在哪个队、该向谁汇报」，
      // 否则第一轮就会直接问用户、或者把结果写成普通聊天。普通会话这里恒为 null，零影响。
      const teamMemberContext = state.teamHooks?.describeMemberContext(input.sessionId) ?? null;
      const subagentContext =
        session.kind === 'subagent'
          ? (state.subagentHooks?.describeSubagentContext(input.sessionId) ?? null)
          : null;
      // 仅当主会话实际暴露了 `subagent` 工具时才注入专员调度指引与目录，避免工具已禁用仍占前缀与透视镜。
      // 未提供 `describeTurnTools` 回调时（最小单测）保持原有兼容行为。
      const subagentMainGuidance =
        session.kind === 'main' &&
        (!state.describeTurnTools ||
          state.describeTurnTools(input.sessionId).some((tool) => tool.name === 'subagent'))
          ? (state.subagentHooks?.describeMainGuidance(session) ?? null)
          : null;
      // 透视镜（M6-5）：本会话屏蔽名单与本轮注入清单。只读 app_state，不引入任何异步等待。
      const xrayBlocked = new Set(readContextBlockedKeys(state.storage, input.sessionId));
      const xrayParts: ContextXrayPart[] = [];
      const xrayTail: ContextXrayPart[] = [];
      const xraySkipped: ContextXrayPart[] = [];
      const memoryStaticBlocked = session.kind === 'main' && xrayBlocked.has('memory.static');
      const memoryStaticPrefix =
        session.kind === 'main' && !memoryStaticBlocked
          ? (state.memoryHooks?.buildStaticPrefix(session) ?? null)
          : null;
      if (memoryStaticBlocked) {
        xraySkipped.push({
          key: 'memory.static', layer: 'memory', label: '用户画像与长期记忆（常驻部分）', text: '',
          blockable: true, settingsSection: 'agents-memory',
        });
      }
      const envAndInstruction = buildEnvironmentAndInstructionParts(
        session,
        state.skillRegistry,
        state.ruleRegistry,
      );
      const envAndInstructionText = `${envAndInstruction.text}\n查询九十里路（Mile90）自身的能力、设置或运行状态时，直接调用 inspect_app。`;
      const systemMessages: Array<{ role: 'system'; content: string }> = [
        // GenUI 围栏教学：仅交互主会话/侧边会话注入；非交互团队成员会话与独立子代理子会话不注入（G3/G4）。
        ...(session.kind !== 'member' && session.kind !== 'subagent'
          ? [{ role: 'system' as const, content: GENUI_TEACHING_TEXT }]
          : []),
        { role: 'system' as const, content: envAndInstructionText },
        ...(memoryStaticPrefix
          ? [{ role: 'system' as const, content: memoryStaticPrefix }]
          : []),
        ...(teamMemberContext
          ? [{ role: 'system' as const, content: teamMemberContext }]
          : []),
        ...(subagentContext
          ? [{ role: 'system' as const, content: subagentContext }]
          : []),
        ...(subagentMainGuidance
          ? [{ role: 'system' as const, content: subagentMainGuidance }]
          : []),
      ];
      if (session.kind !== 'member' && session.kind !== 'subagent') {
        xrayParts.push({
          key: 'system.genui', layer: 'system', label: '界面卡片协议', text: GENUI_TEACHING_TEXT,
          lockedReason: '系统必需：教模型输出可交互卡片',
        });
      }
      xrayParts.push(...envAndInstruction.parts);
      if (memoryStaticPrefix) {
        xrayParts.push({
          key: 'memory.static', layer: 'memory', label: '用户画像与长期记忆（常驻部分）', text: memoryStaticPrefix,
          blockable: true, settingsSection: 'agents-memory',
        });
      }
      for (const [key, label, text] of [
        ['team.member', '团队成员身份与汇报对象', teamMemberContext],
        ['subagent.context', '专员身份与任务', subagentContext],
      ] as const) {
        if (text) {
          xrayParts.push({
            key, layer: 'team', label, text,
            lockedReason: '多智能体协作必需',
          });
        }
      }
      if (subagentMainGuidance) {
        // 性质同技能目录（调度纪律 + 专员目录），不是身份；在静态前缀里，单独屏蔽会让模型有工具却没纪律，故锁定。
        xrayParts.push({
          key: 'subagent.guidance', layer: 'subagents', label: '专员调度指引与目录', text: subagentMainGuidance,
          lockedReason: '随专员功能常驻注入；要调整请到专员设置', settingsSection: 'agents-subagents',
        });
      }

      const priorContext = priorMessages.map((m) => ({
        seq: m.seq, turnId: m.turnId,
        role: m.role,
        content: buildHistoryContentWithAttachments(
          unwrapAllComposerChips(m.content),
          m.attachments,
        ),
        // 工具消息带上工具名：跨轮回放时模型才能分辨「这是哪个工具的结果」（T-21）。
        ...(m.role === 'tool' && m.toolName ? { toolName: m.toolName } : {}),
      }));

      const memoryTailBlocked = session.kind === 'main' && xrayBlocked.has('memory.tail');
      const memoryDynamicTail =
        session.kind === 'main' && !memoryTailBlocked
          ? (state.memoryHooks?.buildDynamicTail({
              turnId,
              session,
              userText: unwrapAllComposerChips(text),
              isFirstTurn: priorMessages.length === 0,
            }) ?? null)
          : null;
      if (memoryTailBlocked) {
        xraySkipped.push({
          key: 'memory.tail', layer: 'memory', label: '本轮相关记忆（按输入召回）', text: '',
          blockable: true, settingsSection: 'agents-memory',
        });
      }

      let dynamicRulesPrefix: string | null = null;
      if (state.ruleRegistry) {
        const mentionedPaths = extractMentionedPaths(unwrapAllComposerChips(text));
        if (mentionedPaths.length > 0) {
          const cfg = state.skillRegistry?.getConfig();
          const allRules = state.ruleRegistry.listRulesWithBodies({
            workspaceRoot: session.workspaceRoot,
            disabledRuleIds: cfg?.disabledRuleIds,
            autoDiscover: cfg?.autoDiscoverExternal,
          });
          const matchedEntries = resolveMatchingRules(
            allRules.map((r) => r.entry),
            mentionedPaths,
          ).filter((entry) => {
            // 透视镜屏蔽：本会话不再注入这条命中规则（规则本身仍启用，其它会话不受影响）。
            if (!xrayBlocked.has(`rule.dynamic:${entry.id}`)) return true;
            xraySkipped.push({
              key: `rule.dynamic:${entry.id}`, layer: 'rules', label: `命中规则：${entry.name}`, text: '',
              blockable: true, settingsSection: 'agents-skills',
            });
            return false;
          });
          if (matchedEntries.length > 0) {
            const matchedIds = new Set(matchedEntries.map((e) => e.id));
            const matchedRules = allRules.filter((r) => matchedIds.has(r.entry.id));
            const sections = matchedRules.map((r) => `### ${r.entry.name}（命中路径规则）\n${r.body}`);
            matchedRules.forEach((r, index) => xrayTail.push({
              key: `rule.dynamic:${r.entry.id}`, layer: 'rules', label: `命中规则：${r.entry.name}`,
              text: sections[index]!, blockable: true, settingsSection: 'agents-skills',
            }));
            dynamicRulesPrefix = `## 本轮命中条件规则\n${sections.join('\n\n')}`;
          }
        }
      }

      let forcedSkillsBlock: string | null = null;
      if (input.forcedSkillSlugs?.length && state.skillRegistry) {
        const uniqueSlugs: string[] = [];
        const seen = new Set<string>();
        for (const rawSlug of input.forcedSkillSlugs) {
          const slug = typeof rawSlug === 'string' ? rawSlug.trim() : '';
          if (!slug || seen.has(slug)) continue;
          seen.add(slug);
          uniqueSlugs.push(slug);
          if (uniqueSlugs.length >= 8) break;
        }
        const sections: string[] = [];
        for (const slug of uniqueSlugs) {
          const detail = state.skillRegistry.activateSkill(slug, session.workspaceRoot);
          if (detail) {
            sections.push(`### 技能：${detail.entry.name}（\`${detail.entry.slug}\`）\n${detail.body}`);
            xrayTail.push({
              key: `skill.forced:${detail.entry.slug}`, layer: 'skills', label: `本轮指定技能：${detail.entry.name}`,
              text: sections[sections.length - 1]!, lockedReason: '你用斜杠命令指定的技能，本轮必定注入',
              settingsSection: 'agents-skills',
            });
          }
        }
        if (sections.length > 0) {
          forcedSkillsBlock = `## 本轮显式激活技能（用户通过斜杠命令指定，必须严格遵循）\n${sections.join('\n\n')}`;
        }
      }

      const stageContext = orchestration && !text.startsWith('[编排交接]')
        ? orchestration.handoff
          ? buildOrchestrationHandoffText(orchestration.phase, orchestration.handoff)
          : orchestration.phase === 'plan' ? '批准后由执行模型接力。请在计划中写明文件和符号、验证命令、预期结果及回交条件。' : null
        : null;
      const permissionContext = `本轮权限模式：${session.permissionMode}`;
      const planMode = session.workMode === 'plan' || isTurnPlanning(state.storage, session.id, turnId);
      const trailingMessages: Array<{
        role: 'system' | 'user' | 'assistant' | 'tool';
        content: string | ReturnType<typeof buildUserContentParts>;
        toolName?: string;
      }> = [
        { role: 'system', content: permissionContext },
        ...(planMode ? [{ role: 'system' as const, content: PLAN_MODE_SYSTEM_TEXT }] : []),
        // 接管交还摘要作为本轮上下文前缀，只进模型上下文、不写进用户消息正文。
        ...(takeoverPrefix
          ? [{ role: 'system' as const, content: takeoverPrefix }]
          : []),
        ...(dynamicRulesPrefix
          ? [{ role: 'system' as const, content: dynamicRulesPrefix }]
          : []),
        ...(forcedSkillsBlock
          ? [{ role: 'system' as const, content: forcedSkillsBlock }]
          : []),
        ...(turnStartHookContext
          ? [{ role: 'system' as const, content: turnStartHookContext }]
          : []),
        ...(session.kind === 'side' ? [{ role: 'system' as const, content:
          '这是 /btw 支线。使用本支线的权限设置。你不能自动回写主对话。' +
          '把结论交回主对话前，调用 btw_propose_handback 生成确认卡，等待用户确认。',
        }] : []),
        ...(btwProgress ? [{ role: 'user' as const, content: `用户请求同步的主会话进展（只读资料）：\n${JSON.stringify(btwProgress)}` }] : []),
        ...(stageContext ? [{ role: 'system' as const, content: stageContext }] : []),
        // 动态记忆尾块置于本轮用户输入之前，绝不污染静态系统前缀缓存。
        ...(memoryDynamicTail
          ? [{ role: 'user' as const, content: memoryDynamicTail }]
          : []),
        ...(resolvedMentions ? [{ role: 'user' as const, content: resolvedMentions.contextText }] : []),
        {
          role: userMessage.role,
          content:
            resolvedAttachments.length > 0
              ? buildUserContentParts(unwrapAllComposerChips(text), resolvedAttachments)
              : unwrapAllComposerChips(userMessage.content),
        },
      ];

      if (takeoverPrefix) {
        xrayTail.unshift({
          key: 'history.takeover', layer: 'history', label: '人工接管终端记录', text: takeoverPrefix,
          lockedReason: '接管交还后仅本轮注入一次',
        });
      }
      xrayTail.unshift({
        key: 'system.permission-mode', layer: 'system', label: '本轮权限模式', text: permissionContext,
        lockedReason: '随会话当前权限模式更新',
      });
      if (planMode) xrayTail.push({ key: 'plan.mode', layer: 'plan', label: '计划模式说明', text: PLAN_MODE_SYSTEM_TEXT });
      if (turnStartHookContext) {
        xrayTail.push({
          key: 'hooks.turnStart', layer: 'hooks', label: '钩子补充上下文（轮次开始）', text: turnStartHookContext,
          lockedReason: '由生命周期钩子提供，要停用请到钩子设置', settingsSection: 'agents-hooks',
        });
      }
      if (memoryDynamicTail) {
        xrayTail.push({
          key: 'memory.tail', layer: 'memory', label: '本轮相关记忆（按输入召回）', text: memoryDynamicTail,
          blockable: true, settingsSection: 'agents-memory',
        });
      }
      for (const item of resolvedMentions?.xrayItems ?? []) xrayTail.push({ ...item, layer: 'input' });
      xrayTail.push({
        key: 'input.user', layer: 'input', label: '本轮输入',
        detail: resolvedAttachments.length > 0 ? `含 ${resolvedAttachments.length} 个附件（附件按文字部分估算）` : null,
        text: contentToPlainText(trailingMessages[trailingMessages.length - 1]!.content),
        lockedReason: '你本轮发送的内容',
      });

      let resumingText = false;
      contextReady = true;
      const takePendingInjections = async () => {
        assertTurnStoreOpen(state.storage);
        splitToolStep();
        // 团队睡下（M4 切片 2）：team_wait 已在工具层登记「本轮到此收尾」。
        // 这里是每轮工具步之间唯一的公共边界，正好用来消费它——拿到就中止本轮，
        // 避免成员在说完「我睡了」之后继续调工具空转烧额度。
        if (state.teamHooks?.consumeParkRequest(input.sessionId) === true) {
          parkedByTeamWait = true;
          if (!controller.signal.aborted) {
            controller.abort(new CoreError('ABORTED', '成员已进入等待态（team_wait）', {
              recoverable: true,
              detail: 'team_wait_park',
            }));
          }
          return [];
        }
        // 主会话定时唤醒（M12-1）：与 team_wait 同一条优雅收尾路径。
        if (state.sessionTimers?.consumeParkRequest(input.sessionId) === true) {
          parkedByWakeup = true;
          if (!controller.signal.aborted) {
            controller.abort(new CoreError('ABORTED', '主会话已定闹钟，本轮到此收尾', {
              recoverable: true,
              detail: 'schedule_wakeup_park',
            }));
          }
          return [];
        }
        // 只取 inject 标记的消息：queue 是用户排的「本轮之后发」，不能被这里吃掉。
        const pending = state.storage.listQueuedMessages(input.sessionId);
        const injections: Array<{ role: 'user'; content: string }> = [];
        for (const item of pending) {
          if (item.mode !== 'inject') continue;
          // 正在被取回认领的条目不得注入：否则同一条既进了模型又留在用户输入台。
          if (state.immediateQueuedMessages.get(input.sessionId) === item.id || state.reclaimingMessages.has(item.id) || state.startingQueuedMessages.get(input.sessionId)?.messageId === item.id) continue;
          const meta =
            item.attachments !== null && typeof item.attachments === 'object'
              ? (item.attachments as { attachments?: AttachmentInput[]; internal?: boolean })
              : null;
          const requested = Array.isArray(meta?.attachments) ? meta.attachments : [];
          // 升级前落库的「带附件 + inject」历史条目：入队守卫是后加的，管不到旧行。
          // 注入通道只承载纯文本，走它附件会退化成文件名、失效时还会连正文一起出队。
          // 历史带附件的插话留给普通队列发送。
          if (requested.length > 0) continue;
          const events: RunEvent[] = [];
          const injected = state.storage.withSessionLease(input.sessionId, leaseToken, () => {
            if (!state.storage.removeQueuedMessage(input.sessionId, item.id) || !item.text.trim()) {
              return false;
            }
            const message = state.storage.upsertMessage({
              id: newId('msg'),
              sessionId: input.sessionId,
              turnId: turn.id,
              role: 'user',
              content: item.text,
              status: 'completed',
              ...(meta?.internal === true ? { visibility: 'internal' as const } : {}),
            });
            appendEventForTx(state, events, {
              sessionId: input.sessionId,
              turnId: turn.id,
              callId,
              owner: mainOwner,
              type: 'message.completed',
              payload: { message },
            });
            return true;
          });
          if (!injected) continue;
          notifySubscribers(state, input.sessionId, events);
          notifyQueueChanged(state, input.sessionId);
          injections.push({
            role: 'user',
            content: unwrapAllComposerChips(item.text),
          });
        }
        return injections;
      };
      const stream = async function* (): AsyncIterable<ProviderStreamChunk> {
        let target = initialTarget;
        let attemptCallId = callId;
        let checkpoint: ProviderTurnRequest['messages'] = [];
        const completed = goalAttempt?.completedTools ?? new Map<string, RoutedToolOutcome>();
        const inFlight = new Map<string, string>();
        const prunedToolOutputs = new Map<string, string>();
        const toolOutputSteps = new Map<string, { step: number; signature?: string }>();
        let checkpointTools: NonNullable<LoopTurnRequest['checkpointTools']> = [];
        const toolStepBudget = { completed: 0 };
        const interruptedTools = goalAttempt?.interruptedTools ?? new Set<string>();
        const stuckDetector = new StuckDetector();
        let sameModelResumes = 0;
        for (;;) {
          controller.signal.throwIfAborted();
          const tail = [...trailingMessages, ...checkpoint];
          const previousShadow = state.compactShadows.get(input.sessionId);
          const { compact, history, prunedToolCount, background } = await prepareAutomaticCompact(state, {
            session, target, leaseToken, head: systemMessages, history: priorContext, tail,
            signal: controller.signal, currentTurnId: turn.id,
            awaitShadow: () => awaitCompactionShadow(state, input.sessionId, controller.signal),
          });
          // 本轮前台压缩已作废旧草稿时，不在收尾立即生成下一份。
          backgroundBaseline = previousShadow && !state.compactShadows.has(input.sessionId) ? null : background ?? null;
          const mappedHistory = history.map(({ seq: _seq, turnId: _turnId, ...message }) => message);
          const parts = [...xrayParts];
          if (compact) parts.push({
            key: 'history.compact', layer: 'history', label: '已压缩的早期对话摘要', text: compact.summary,
            lockedReason: '手动或自动压缩后保留的摘要',
          });
          if (mappedHistory.length > 0) parts.push({
            key: 'history.messages', layer: 'history', label: `历史对话（${mappedHistory.length} 条）`, text: '',
            tokens: estimateHistoryTokens(mappedHistory), lockedReason: '多轮对话必需，可用 /compact 压缩',
          });
          const head = [
            ...systemMessages,
            ...(compact ? [{ role: 'system' as const, content: compact.summary }] : []),
            ...mappedHistory,
          ];
          const messages = [...head, ...tail];
          if (attemptCallId === callId) await state.prepareTurnTools?.(input.sessionId, controller.signal);
          recordContextXray(state, {
            sessionId: input.sessionId, turnId: turn.id,
            parts: [...parts, ...xrayTail], skipped: xraySkipped, blockedKeys: [...xrayBlocked],
            expectedLayers: session.kind === 'main' && state.memoryHooks ? ['memory'] : [],
            prunedToolCount,
          });
          let receivedChunk = false;
          try {
            let finished = false;
            const turnRequest: LoopTurnRequest = {
              sessionId: input.sessionId, turnId: turn.id, callId: attemptCallId,
              providerId: target.providerId, modelId: target.modelId,
              thinkingMode: input.thinkingMode,
              reasoningEffort: (route || orchestration ? target.reasoningEffort : input.reasoningEffort)
                ?? state.readSettings().defaultReasoningEffort,
              maxOutputTokens: input.maxOutputTokens,
              messages: route || orchestration ? sanitizeRouteHistory(messages) : messages,
              turnTailStart: head.length, workspaceRoot: session.workspaceRoot, takePendingInjections,
              routeFallback: route !== null,
              stuckDetector,
              maxToolSteps: state.readSettings().maxToolSteps,
              prunedToolOutputs,
              toolOutputSteps,
              checkpointTools: checkpointTools.map((item) => ({ ...item, index: item.index + head.length + trailingMessages.length })),
              toolStepBudget,
              confirmLoopContinue: async (reason) => {
                if (session.kind === 'main' && interactiveLoopHosts.has(state.service) &&
                    state.subscribers.get(session.id)?.size) {
                  const label = t('errors.coreExt.provider.loopPaused');
                  const question = `${label}：${reason}`;
                  const choices = [
                    { label: t('errors.coreExt.provider.loopContinue'), decision: 'continue' as const },
                    { label: t('errors.coreExt.provider.loopUnlimited'), decision: 'unlimited' as const },
                    { label: t('errors.coreExt.provider.loopStop'), decision: 'stop' as const },
                  ];
                  const reply = await state.service.askUserQuestions({
                    sessionId: session.id, turnId: turn.id, callId: attemptCallId, signal: controller.signal,
                    questions: [{ question, choiceOnly: true, options: choices.map(({ label }) => ({ label })) }],
                  });
                  const decision = choices.find(({ label }) => label === reply.answers[question])?.decision;
                  if (!reply.cancelled && decision && decision !== 'stop') return decision;
                }
                pausedToolLoopReason = reason;
                return 'stop';
              },
              routeTools: {
                completed, replay: new Map(completed), inFlight, interrupted: interruptedTools,
                namespaceCalls: route !== null || attemptCallId !== callId || (goalAttempt?.retry ?? 0) > 0,
              },
              endToolBatch: () => {
                assertTurnStoreOpen(state.storage);
                splitToolStep();
                return orchestration !== null && pendingOrchestration(state, session.id, runState) !== null;
              },
            };
            for await (const chunk of state.providerPort.streamTurn(turnRequest, controller.signal)) {
              receivedChunk = true;
              finished ||= chunk.type === 'finish';
              yield chunk;
            }
            if (route && !finished && !controller.signal.aborted) throw streamDisconnected();
            return;
          } catch (err) {
            controller.signal.throwIfAborted();
            if (runState.leaseLostError) throw runState.leaseLostError;
            const detail = err instanceof CoreError && err.code === 'PROVIDER_ERROR' ? err.detail : null;
            if (detail === 'stuck_loop_detected') throw err;
            const interrupted = detail === 'stream_disconnected' || detail === 'stream_idle_timeout' ||
              (receivedChunk && isTransientProviderTransportError(err));
            const resume = interrupted && sameModelResumes < (route ? 1 : 2);
            if (resume) {
              await sleepWithAbort(sameModelResumes === 0 ? 1000 : 3000, controller.signal);
              sameModelResumes += 1;
            }
            controller.signal.throwIfAborted();
            const fallback = resume
              ? { to: target, reason: detail === 'stream_idle_timeout' ? '模型流等待超时' : '模型流已中断' }
              : route?.fallback(target, err);
            if (!fallback) {
              if (goalAttempt) for (const signature of inFlight.values()) interruptedTools.add(signature);
              throw err;
            }
            currentRouteTarget = fallback.to;
            for (const signature of inFlight.values()) interruptedTools.add(signature);
            inFlight.clear();
            attemptCallId = newId('call');
            const events: RunEvent[] = [];
            state.storage.withSessionLease(input.sessionId, leaseToken, () => {
              flushPartialAssistantInTx(true);
              const rows = state.storage.listMessages(session.id, turn.id).map((row) => {
                if (row.role !== 'tool') return row;
                const summary = prunedToolOutputs.get(row.toolCallId ?? row.id);
                return summary ? { ...row, content: summary } : row;
              });
              const priorSteps = rows.filter(row => row.role === 'assistant' && row.status === 'completed')
                .map(row => row.content);
              checkpoint = buildRouteCheckpoint(rows, userMessage.id, [...priorSteps, assistantContent].filter(Boolean).join('\n\n'));
              const toolRows = rows.filter((row) => row.role === 'tool' &&
                (row.status === 'completed' || row.status === 'failed'));
              let toolIndex = 0;
              checkpointTools = checkpoint.flatMap((message, index) => {
                if (message.role !== 'tool') return [];
                const row = toolRows[toolIndex++];
                if (!row) return [];
                const id = row.toolCallId ?? row.id;
                const tracked = toolOutputSteps.get(id);
                return tracked && !prunedToolOutputs.has(id)
                  ? [{ index, id, name: row.toolName ?? '', ...tracked }]
                  : [];
              });
              if (interruptedTools.size) checkpoint.push({
                role: 'user',
                content: '[模型续接] 上一尝试有在途操作状态未知，请先用只读工具核实磁盘现状后再决定是否重做。',
              });
              appendEventForTx(state, events, {
                sessionId: session.id, turnId: turn.id, callId: attemptCallId, owner: mainOwner,
                type: 'turn.model_switched', payload: {
                  from: target, to: fallback.to, reason: fallback.reason, mode: resume || checkpoint.length ? 'resume' : 'retry',
                },
              });
            });
            target = fallback.to;
            backgroundTarget = { providerId: target.providerId, modelId: target.modelId };
            if (!resume) sameModelResumes = 0;
            resumingText = assistantContent.length > 0;
            state.lastModelBySession.set(session.id, target);
            notifySubscribers(state, session.id, events);
          }
        }
      };
      for await (const chunk of stream()) {
        assertTurnStoreOpen(state.storage);
        if (runState.leaseLostError) {
          throw runState.leaseLostError;
        }
        if (chunk.type === 'finish' && chunk.finishReason === TOOL_LOOP_PAUSED) break;
        if (controller.signal.aborted && chunk.type !== 'usage') {
          break;
        }
        if (chunk.type === 'text-delta') {
          let effectiveDelta = chunk.delta;
          if (chunk.delta.length > 0 && needsParagraphBreakBeforeNextText && !resumingText) {
            needsParagraphBreakBeforeNextText = false;
            if (
              assistantContent.length > 0 &&
              (!/^\s/.test(chunk.delta) || chunk.delta.startsWith('\n')) &&
              !assistantContent.endsWith('\n\n')
            ) {
              const existingBreaks = (assistantContent.endsWith('\n') ? 1 : 0)
                + (chunk.delta.match(/^\n+/)?.[0].length ?? 0);
              const separator = '\n'.repeat(Math.max(0, 2 - existingBreaks));
              effectiveDelta = `${separator}${chunk.delta}`;
            }
          }
          if (chunk.delta.length > 0 && resumingText) {
            resumingText = false;
            needsParagraphBreakBeforeNextText = false;
          }
          const isFirst = !assistantCreated;
          const isFirstTextChunk = assistantContent.length === 0 && effectiveDelta.length > 0;
          assistantCreated = true;
          assistantDirty = true;
          assistantContent += effectiveDelta;
          charsSinceLastFlush += effectiveDelta.length;
          if (shouldFlushPartialNow(isFirst || isFirstTextChunk)) {
            state.storage.withSessionLease(input.sessionId, leaseToken, () => {
              flushPartialAssistantInTx(isFirst || isFirstTextChunk);
            });
          }
          emitEphemeralDelta(state, {
            sessionId: input.sessionId,
            turnId: turn.id,
            callId,
            owner: mainOwner,
            payload: {
              messageId: assistantMsgId,
              role: 'assistant',
              contentDelta: effectiveDelta,
              reasoningDelta: null,
            },
          });
        } else if (chunk.type === 'reasoning-delta') {
          if (assistantContent.length > 0) {
            needsParagraphBreakBeforeNextText = true;
          }
          const isFirst = !assistantCreated;
          assistantCreated = true;
          assistantDirty = true;
          hasReasoning = true;
          assistantReasoning += chunk.delta;
          charsSinceLastFlush += chunk.delta.length;
          if (shouldFlushPartialNow(isFirst)) {
            state.storage.withSessionLease(input.sessionId, leaseToken, () => {
              flushPartialAssistantInTx(isFirst);
            });
          }
          emitEphemeralDelta(state, {
            sessionId: input.sessionId,
            turnId: turn.id,
            callId,
            owner: mainOwner,
            payload: {
              messageId: assistantMsgId,
              role: 'assistant',
              contentDelta: null,
              reasoningDelta: chunk.delta,
            },
          });
        } else if (chunk.type === 'usage') {
          if (assistantContent.length > 0) {
            needsParagraphBreakBeforeNextText = true;
          }
          const usageEvents: RunEvent[] = [];
          state.storage.withSessionLease(input.sessionId, leaseToken, () => {
            flushPartialAssistantInTx(true);
            const normalized = normalizeProviderUsage({
              ...chunk.usage,
              sessionId: input.sessionId,
              turnId: turn.id,
              createdAt: chunk.usage.createdAt ?? state.clock.nowIso(),
            });
            const saved = state.storage.upsertUsageRecord(normalized);
            appendEventForTx(state, usageEvents, {
              sessionId: input.sessionId,
              turnId: saved.turnId,
              callId: saved.callId,
              owner: {
                kind: saved.role === 'auxiliary' ? 'auxiliary' : 'main',
                id: saved.callId,
                label: null,
              },
              type: 'usage.recorded',
              payload: { usage: saved },
            });
          });
          notifySubscribers(state, input.sessionId, usageEvents);
          if (controller.signal.aborted) {
            break;
          }
        } else if (assistantContent.length > 0) {
          needsParagraphBreakBeforeNextText = true;
        }
      }

      assertTurnStoreOpen(state.storage);
      if (runState.leaseLostError) {
        throw runState.leaseLostError;
      }

      if (!controller.signal.aborted && pausedToolLoopReason === null) {
        route?.succeed(currentRouteTarget);
        routeSucceeded = true;
      }
      if (controller.signal.aborted || pausedToolLoopReason !== null) {
        // team_wait 主动收尾与用户停止都走 abort 通道，但结局语义不同：
        // 前者是成员自己要求的「睡下」，轮次正常完成；后者才是被打断。
        if (parkedByTeamWait || parkedByWakeup) {
          turnOutcome = 'completed';
          return {
            result: finishCompletedInFencedTx(
              parkedByTeamWait ? '成员已进入等待态（team_wait）' : '主会话已定闹钟，本轮到此收尾',
            ),
            recoveredStaleRun: leaseRes.recoveredStaleRun,
          };
        }
        turnOutcome = 'stopped';
        return {
          result: finishStoppedInFencedTx(),
          recoveredStaleRun: leaseRes.recoveredStaleRun,
        };
      }

      // 团队睡下（M4 切片 2）：`team_wait` 已在工具步边界登记「本轮到此收尾」。
      // 与正常完成同一条收尾路径（轮次 completed），只是原因不同——
      // 成员睡下不是被打断，用 stopped 会让每次睡下都触发队列暂停语义。
      //
      // 这里再消费一次是**兜底**：多数 provider 会在工具步边界调 takePendingInjections
      // 把标记吃掉，但注入器可能不调那个钩子（测试替身/未来适配器）。留着不清，
      // 下一次唤醒会在开轮时被立刻判为"该睡下"，等于成员永久哑掉。
      if (state.teamHooks?.consumeParkRequest(input.sessionId) === true) {
        parkedByTeamWait = true;
      }
      // 同上兜底：注入器可能不调工具步钩子，留着不清会让下一次唤醒一开轮就被判「该睡下」。
      if (state.sessionTimers?.consumeParkRequest(input.sessionId) === true) {
        parkedByWakeup = true;
      }
      turnOutcome = 'completed';
      return {
        result: finishCompletedInFencedTx(
          parkedByTeamWait ? '成员已进入等待态（team_wait）'
            : parkedByWakeup ? '主会话已定闹钟，本轮到此收尾'
              : null,
        ),
        recoveredStaleRun: leaseRes.recoveredStaleRun,
      };
    } catch (err) {
      assertTurnStoreOpen(state.storage);
      if (runState.leaseLostError) {
        throw runState.leaseLostError;
      }
      if (err instanceof CoreError && err.code === 'LEASE_CONFLICT') {
        throw err;
      }
      const isAborted =
        controller.signal.aborted ||
        (err instanceof CoreError && err.code === 'ABORTED');
      if (isAborted) {
        // 同上：team_wait 主动收尾落 completed，只有真被打断才是 stopped。
        if (parkedByTeamWait || parkedByWakeup) {
          turnOutcome = 'completed';
          return {
            result: finishCompletedInFencedTx(
              parkedByTeamWait ? '成员已进入等待态（team_wait）' : '主会话已定闹钟，本轮到此收尾',
            ),
            recoveredStaleRun: leaseRes.recoveredStaleRun,
          };
        }
        turnOutcome = 'stopped';
        return {
          result: finishStoppedInFencedTx(),
          recoveredStaleRun: leaseRes.recoveredStaleRun,
        };
      }

      const errorInfo = toErrorInfo(err);
      const failEvents: RunEvent[] = [];
      state.storage.withSessionLease(input.sessionId, leaseToken, () => {
        if (assistantCreated) {
          state.storage.upsertMessage({
            id: assistantMsgId,
            sessionId: input.sessionId,
            turnId: turn.id,
            role: 'assistant',
            content: assistantContent,
            reasoning: hasReasoning ? assistantReasoning : null,
            status: 'failed',
          });
        }
        const failedTurn = state.storage.updateTurn(turn.id, {
          status: 'failed',
          endedAt: state.clock.nowIso(),
          error: errorInfo,
        });
        state.storage.updateSessionStatus(input.sessionId, 'failed', null);
        clearTurnContinuationInTx(state, input.sessionId);
        if (trackingGoal) {
          const latestSession = state.storage.getSession(input.sessionId) ?? session;
          const retrying = goalAttempt && state.goalAttempts.get(session.id) === goalAttempt && shouldRetryGoalAttempt(goalAttempt, err);
          saveGoalCheckpointInTx(state, session.id, trackingGoal, turnId, 'finish', retrying === true, assistantContent);
          if (!goalAttempt) {
            const pausedGoal = pauseFailedGoalInTx(state, latestSession, trackingGoal, errorInfo.message);
            if (pausedGoal) {
              appendEventForTx(state, failEvents, {
                sessionId: input.sessionId,
                turnId: turn.id,
                callId,
                owner: mainOwner,
                type: 'session.goal_changed',
                payload: { goal: pausedGoal, workMode: latestSession.workMode },
              });
            }
          }
        }
        appendEventForTx(state, failEvents, {
          sessionId: input.sessionId,
          turnId: turn.id,
          callId,
          owner: mainOwner,
          type: 'turn.failed',
          payload: { turn: failedTurn, error: errorInfo },
        });
        appendEventForTx(state, failEvents, {
          sessionId: input.sessionId,
          turnId: turn.id,
          callId: null,
          owner: mainOwner,
          type: 'session.status',
          payload: { status: 'failed', reason: errorInfo.message },
        });
      });
      notifySubscribers(state, input.sessionId, failEvents);

      throw err instanceof CoreError
        ? err
        : new CoreError(contextReady ? 'PROVIDER_ERROR' : 'INTERNAL_ERROR', errorInfo.message, {
            recoverable: true,
            cause: err,
          });
    }
  } finally {
    if (route && !routeSucceeded) route.cancel(currentRouteTarget);
    const planStillWaiting = !forcedStops.has(controller) && isTurnPlanning(state.storage, input.sessionId, turnId);
    try {
      if (turnOutcome === 'completed' && planTeamApproval !== undefined && !forcedStops.has(controller)) {
        // 工作模式已提交，仍持有规划轮租约，装配完成后再放行执行轮。
        await settlePendingPlanTeam(state, input.sessionId, turnId, planTeamApproval, controller.signal);
      }
    } finally {
      forceStopResolvers.delete(controller);
      clearTimeout(forceStopTimers.get(controller));
      forceStopTimers.delete(controller);
      controller.abort();
      if (!forcedStops.has(controller)) finishTurnPlan(state.storage, input.sessionId, turnId);
      if (goalAttempt) delete goalAttempt.startingController;
      clearHeartbeat();
      const currentActive = state.activeRuns.get(input.sessionId);
      if (currentActive && currentActive.leaseToken === leaseToken) {
        state.activeRuns.delete(input.sessionId);
      }
      if (!closingTurnStores.has(state.storage) && !forcedStops.has(controller)) {
        state.storage.releaseSessionLease({ sessionId: input.sessionId, leaseToken });
      }
    }
    assertTurnStoreOpen(state.storage);
    if (turnCreated && state.hookEngine && !forcedStops.has(controller)) {
      void state.hookEngine
        .trigger({
          event: 'TurnEnd',
          workspaceRoot: session.workspaceRoot,
          sessionId: input.sessionId,
          payload: { turnId, outcome: turnOutcome },
        })
        .catch(() => undefined);
    }
    if (!forcedStops.has(controller) && turnOutcome === 'completed' && !input.internal && state.memoryHooks?.onTurnCompleted) {
      const completedTurn = state.storage.getTurn(turnId);
      if (completedTurn && completedTurn.status === 'completed') {
        const turnMessages = state.storage.listMessages(input.sessionId, turnId);
        const hadToolCalls = turnMessages.some((m) => m.role === 'tool');
        const hadErrorRecovery = hasChronologicalErrorRecovery(turnMessages);
        void Promise.resolve(
          state.memoryHooks.onTurnCompleted({
            session,
            turn: completedTurn,
            userText: text,
            hadToolCalls,
            hadErrorRecovery,
          }),
        ).catch(() => {
          // 非阻塞记忆提取/复盘异常不阻断主流程
        });
      }
    }
    // 队列调度（P0）：停止或失败要暂停，正常完成才继续（见 scheduleNextQueued 注释）。
    // 用 outcome 而不是异常类型判定：用户主动停止与租约丢失都走 abort，
    // 但两者对队列的影响相同——都不该继续自动发。
    if (goalAttempt && turnOutcome === 'completed' && state.goalAttempts.get(session.id) === goalAttempt) {
      forgetGoalWork(state, session.id);
    }
    if (!forcedStops.has(controller) && state.immediateQueuedMessages.has(input.sessionId)) {
      scheduleNextQueued(state, input.sessionId, false);
    } else if (!forcedStops.has(controller) && turnOutcome === 'completed') {
      /**
       * 内部唤醒（M12-1）：本轮结束时若有待唤醒槽，**优先于**阶段交接、队列与 Goal 续行消费。
       *
       * 顺序是硬契约：定时器到点时本轮还持着租约，直接发会撞 `LEASE_CONFLICT`；
       * 而排在队列/Goal 之后消费，等于让用户排的消息和自动续跑抢在闹钟前面——
       * 模型定闹钟就是为了「到点先看这件事」。唤醒不受 `pausedQueues` 阻塞：
       * 队列暂停是用户对**自己排的消息**的意图，与内核唤醒无关。
       */
      const hadPendingWakeup = state.pendingWakeups.has(input.sessionId);
      const pendingWakeup = state.pendingWakeups.get(input.sessionId);
      if (pendingWakeup) {
        state.pendingWakeups.delete(input.sessionId);
        void executeSessionTurn(
          state,
          { sessionId: input.sessionId, text: pendingWakeup.prompt, internal: true },
        ).catch(() => {
          // 唤醒失败不复活定时器（已标 fired）；这里只吞掉未处理的拒绝。
        });
      } else if (handoffText && state.storage.listQueuedMessages(input.sessionId).length === 0 && !state.pausedQueues.has(input.sessionId)) {
        // 阶段交接在上一轮已完成并释放租约后进入同一会话。
        let handoffTurnCreated = false;
        void executeSessionTurn(state, { sessionId: input.sessionId, text: handoffText, internal: true }, undefined, () => {
          handoffTurnCreated = true;
        }).catch((error: unknown) => {
          if (handoffTurnCreated) return;
          const failure = {
            sessionId: input.sessionId, turnId, callId, owner: mainOwner,
            type: 'session.orchestration_start_failed' as const, payload: { error: toErrorInfo(error) },
          };
          const events: RunEvent[] = [];
          try {
            runFencedTurnWrite(state, input.sessionId, null, () => appendEventForTx(state, events, failure));
          } catch {
            // 会话已被接管或落库失败时，仍然向当前窗口提示，避免触碰其他进程的租约。
            events.push({ ...failure, id: newId('evt'), seq: 0, createdAt: state.clock.nowIso() });
          }
          notifySubscribers(state, input.sessionId, events);
        });
      } else scheduleNextQueued(state, input.sessionId, !planStillWaiting);
      const willContinue = hadPendingWakeup || Boolean(handoffText) ||
        state.storage.listQueuedMessages(input.sessionId).length > 0 || state.startingQueuedMessages.has(input.sessionId) ||
        state.activeRuns.has(input.sessionId) || state.goalAttempts.has(input.sessionId);
      if (!willContinue && backgroundTarget && backgroundBaseline) startBackgroundCompaction(state, session, backgroundTarget, backgroundBaseline);
    } else if ((!acceptance || turnCreated) && !forcedStops.has(controller)) {
      pauseQueue(state, input.sessionId, turnOutcome === 'stopped' ? 'stopped' : 'error');
    }
  }
}
