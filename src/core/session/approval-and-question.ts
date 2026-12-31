import { AsyncLocalStorage } from 'node:async_hooks';
import type {
  ApprovalDecision, ApprovalRequest, EventOwner, RunEvent, SubmitApprovalInput,
  UserQuestion, UserQuestionRequest, SubmitUserQuestionInput,
} from '../../shared/contracts.js';
import { DEFAULT_HOST_APP_SETTINGS } from '../../shared/desktop.js';
import { t } from '../../shared/i18n/index.js';
import { createApprovalActionIdentity, verifyApprovalBinding } from '../approval.js';
import { CoreError, approvalDenied, approvalMismatch, notFound, validationError } from '../errors.js';
import { FailClosedApprovalPort } from '../ports.js';
import type {
  RegisterInteractiveApprovalOptions, RequestApprovalInput, RequestApprovalOutcome,
} from './session-types.js';
import type { SessionRuntimeState } from './session-state.js';
import { newId } from './session-state.js';
import { notifySubscribers, appendEventForTx, runFencedTurnWrite } from './session-events.js';

const FINITE_APPROVAL_FALLBACK_MS = 120_000;
const PLAN_APPROVAL_FLOOR_MS = 900_000;
const DEFAULT_APPROVAL_EXTENSION_MS = 300_000;
const MAX_TIMER_MS = 2_147_483_647;
// 保持 ISO 字段可供仍按日期比较的审批客户端读取，实际无限等待由 timeoutMs 表达。
const NO_APPROVAL_DEADLINE = '9999-12-31T23:59:59.999Z';
const finiteApprovalSessions = new AsyncLocalStorage<string>();
const interactiveDecisions = new WeakSet<ApprovalDecision>();
const rescheduleApprovalTimeout = new WeakMap<ApprovalRequest, (remainingMs: number) => void>();

export function markInteractiveApproval(decision: ApprovalDecision): ApprovalDecision {
  interactiveDecisions.add(decision);
  return decision;
}

export function runWithFiniteApprovalTimeout<T>(sessionId: string, run: () => T): T {
  return finiteApprovalSessions.run(sessionId, run);
}

/** 问答等待上限：问答是补充信息，给足思考时间但不无限挂着。 */
const DEFAULT_QUESTION_TIMEOUT_MS = 600_000;

async function acquireSessionApprovalSlot(state: SessionRuntimeState, sessionId: string, signal?: AbortSignal): Promise<() => void> {
  if (signal?.aborted) {
    throw new CoreError('ABORTED', '审批已取消', { recoverable: true });
  }
  const prev = state.sessionApprovalQueues.get(sessionId);
  let release!: () => void;
  const currentDone = new Promise<void>((resolve) => {
    release = resolve;
  });
  const nextTail = prev
    ? prev.then(
        () => currentDone,
        () => currentDone,
      )
    : currentDone;
  state.sessionApprovalQueues.set(sessionId, nextTail);

  const releaseSlot = () => {
    release();
    if (state.sessionApprovalQueues.get(sessionId) === nextTail) {
      state.sessionApprovalQueues.delete(sessionId);
    }
  };

  if (!prev) {
    return releaseSlot;
  }

  if (!signal) {
    await prev.catch(() => undefined);
    return releaseSlot;
  }

  let onAbort: (() => void) | undefined;
  try {
    await Promise.race([
      prev.catch(() => undefined),
      new Promise<never>((_, reject) => {
        if (signal.aborted) {
          reject(new CoreError('ABORTED', '审批已取消', { recoverable: true }));
          return;
        }
        onAbort = () => reject(new CoreError('ABORTED', '审批已取消', { recoverable: true }));
        signal.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } catch (err) {
    releaseSlot();
    throw err;
  } finally {
    if (onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
  }
  return releaseSlot;
}

export async function requestAndAuditApproval(state: SessionRuntimeState, input: RequestApprovalInput): Promise<RequestApprovalOutcome> {
  const session = state.storage.getSession(input.sessionId);
  if (!session) {
    throw notFound('Session', input.sessionId);
  }
  const turn = state.storage.getTurn(input.turnId);
  if (!turn) {
    throw notFound('Turn', input.turnId);
  }
  if (turn.sessionId !== input.sessionId) {
    throw validationError(
      `轮次 ${input.turnId} 归属于会话 ${turn.sessionId}，与审批会话 ${input.sessionId} 不一致`,
    );
  }

  const releaseSlot = await acquireSessionApprovalSlot(state, input.sessionId, input.signal);
  try {
    return await runQueuedApprovalRequest(state, input);
  } finally {
    releaseSlot();
  }
}

async function runQueuedApprovalRequest(state: SessionRuntimeState, input: RequestApprovalInput): Promise<RequestApprovalOutcome> {
  const action = createApprovalActionIdentity({
    ...input.action,
    sessionId: input.sessionId,
    turnId: input.turnId,
    callId: input.callId,
  });
  const nowMs = state.clock.nowMs();
  const requestedAt = new Date(nowMs).toISOString();
  const mustBeFinite = state.approvalPort instanceof FailClosedApprovalPort
    || finiteApprovalSessions.getStore() === input.sessionId;
  const preference = state.readSettings().approvalTimeoutMs;
  const configuredTimeout = input.ttlMs ?? (preference === undefined ? DEFAULT_HOST_APP_SETTINGS.approvalTimeoutMs : preference);
  let timeoutMs = configuredTimeout === null && mustBeFinite ? FINITE_APPROVAL_FALLBACK_MS : configuredTimeout;
  if (timeoutMs !== null && input.action.toolName === 'exit_plan_mode') {
    timeoutMs = Math.max(timeoutMs, PLAN_APPROVAL_FLOOR_MS);
  }
  const expiresAt = timeoutMs === null ? NO_APPROVAL_DEADLINE : new Date(nowMs + timeoutMs).toISOString();

  const request: ApprovalRequest = {
    id: newId('appr'),
    sessionId: input.sessionId,
    turnId: input.turnId,
    callId: input.callId,
    action,
    summary: input.summary,
    consequence: input.consequence,
    isProtectedPath: input.isProtectedPath ?? false,
    isCrossWorkspace: input.isCrossWorkspace ?? false,
    sendsToModel: input.sendsToModel ?? false,
    requestedAt,
    expiresAt,
    timeoutMs,
    canExtendTimeout: timeoutMs !== null && !mustBeFinite,
    pathTier: input.pathTier,
    grantScopeRoot: input.grantScopeRoot,
    grantAccess: input.grantAccess,
    allowPermanentGrant: input.allowPermanentGrant,
    commandGrant: input.commandGrant,
    fullModeBoundary: input.fullModeBoundary,
    permissionGrant: input.permissionGrant,
  };

  const owner: EventOwner = { kind: 'main', id: request.callId, label: null };
  const preEvents: RunEvent[] = [];
  runFencedTurnWrite(state, input.sessionId, input.turnId, () => {
    state.storage.recordApprovalAudit({
      id: newId('audit'),
      approvalId: request.id,
      sessionId: request.sessionId,
      turnId: request.turnId,
      callId: request.callId,
      actionDigest: request.action.actionDigest,
      toolName: request.action.toolName,
      actionType: request.action.actionType,
      normalizedPath: request.action.normalizedPath,
      summary: request.summary,
      decision: 'pending',
      decidedByProcessId: null,
      reason: null,
      auditOnly: true,
      requestedAt,
      decidedAt: null,
    });
    state.storage.updateSessionStatus(input.sessionId, 'waitingApproval', input.turnId);
    state.storage.updateTurn(input.turnId, { status: 'waitingApproval' });
    appendEventForTx(state, preEvents, {
      sessionId: input.sessionId,
      turnId: input.turnId,
      callId: input.callId,
      owner,
      type: 'session.status',
      payload: { status: 'waitingApproval', reason: request.summary },
    });
    appendEventForTx(state, preEvents, {
      sessionId: input.sessionId,
      turnId: input.turnId,
      callId: input.callId,
      owner,
      type: 'approval.requested',
      payload: { request },
    });
  });
  notifySubscribers(state, input.sessionId, preEvents);

  const controller = new AbortController();
  const onInputAbort = (): void => controller.abort();
  if (input.signal) {
    if (input.signal.aborted) {
      controller.abort();
    } else {
      input.signal.addEventListener('abort', onInputAbort, { once: true });
    }
  }

  let decision: ApprovalDecision;
  let hookHandledDecision: ApprovalDecision | null = null;
  if (state.hookEngine && !input.permissionGrant) {
    try {
      const sessionForHook = state.storage.getSession(input.sessionId);
      const permRes = await state.hookEngine.trigger({
        event: 'PermissionRequest',
        target: request.action.toolName,
        workspaceRoot: sessionForHook?.workspaceRoot ?? null,
        sessionId: input.sessionId,
        payload: {
          approvalId: request.id,
          toolName: request.action.toolName,
          actionType: request.action.actionType,
          normalizedPath: request.action.normalizedPath,
          summary: request.summary,
          isProtectedPath: request.isProtectedPath,
          isCrossWorkspace: request.isCrossWorkspace,
        },
        signal: controller.signal,
      });
      if (permRes.blocked || permRes.decision === 'deny' || permRes.decision === 'block') {
        hookHandledDecision = {
          approvalId: request.id,
          sessionId: request.sessionId,
          actionDigest: request.action.actionDigest,
          decision: 'denied',
          // 「hook:」前缀标记由钩子代为决定，时间线据此与人工审批区分（无需改表）。
          decidedByProcessId: `hook:${state.processId}`,
          reason: permRes.reason ?? '生命周期钩子拒绝了本次权限请求',
          decidedAt: state.clock.nowIso(),
        };
      } else if (
        permRes.decision === 'allow' &&
        !input.requireUserApproval &&
        !request.isProtectedPath &&
        !request.isCrossWorkspace &&
        request.action.actionType !== 'crossWorkspace'
      ) {
        hookHandledDecision = {
          approvalId: request.id,
          sessionId: request.sessionId,
          actionDigest: request.action.actionDigest,
          decision: 'approved',
          decidedByProcessId: `hook:${state.processId}`,
          reason: permRes.reason ?? '生命周期钩子自动放行',
          decidedAt: state.clock.nowIso(),
        };
      }
    } catch {
      // 钩子异常回落人工确认
    }
  }

  if (hookHandledDecision) {
    decision = hookHandledDecision;
    input.signal?.removeEventListener('abort', onInputAbort);
  } else {
    try {
      decision = await state.approvalPort.requestApproval(request, controller.signal);
    } catch (err) {
      decision = {
        approvalId: request.id,
        sessionId: request.sessionId,
        actionDigest: request.action.actionDigest,
        decision: controller.signal.aborted ? 'aborted' : 'denied',
        decidedByProcessId: state.processId,
        reason: err instanceof Error ? err.message : String(err),
        decidedAt: state.clock.nowIso(),
      };
    } finally {
      input.signal?.removeEventListener('abort', onInputAbort);
    }
  }

  // 持续授权要求用户通过当前交互审批明确确认。
  if (input.permissionGrant && decision.decision === 'approved' && !interactiveDecisions.has(decision)) {
    decision = { ...decision, decision: 'denied', reason: t('errors.runtime.permissionGrantInteractiveApprovalRequired') };
  }

  const verifyAtIso = state.clock.nowIso();
  const verification = verifyApprovalBinding(
    request,
    decision,
    action,
    verifyAtIso,
  );

  let auditDecision: ApprovalDecision['decision'];
  let auditReason: string | null;
  if (decision.decision === 'aborted' || controller.signal.aborted) {
    auditDecision = 'aborted';
    auditReason = decision.reason ?? '审批已取消';
  } else if (verification.valid) {
    auditDecision = 'approved';
    auditReason = decision.reason;
  } else if (decision.decision === 'timedOut' || verifyAtIso > request.expiresAt) {
    auditDecision = 'timedOut';
    auditReason = decision.reason ?? verification.reason;
  } else {
    auditDecision = 'denied';
    auditReason = verification.reason;
  }

  const managedBySend = state.activeRuns.get(input.sessionId)?.turnId === input.turnId;
  const postEvents: RunEvent[] = [];
  const audit = runFencedTurnWrite(state, input.sessionId, input.turnId, () => {
    const updatedAudit = state.storage.updateApprovalAuditDecision({
      approvalId: request.id,
      decision: auditDecision,
      decidedByProcessId: decision.decidedByProcessId,
      reason: auditReason,
      decidedAt: decision.decidedAt,
    });
    appendEventForTx(state, postEvents, {
      sessionId: input.sessionId,
      turnId: input.turnId,
      callId: input.callId,
      owner,
      type: 'approval.resolved',
      payload: { audit: updatedAudit },
    });

    if (verification.valid) {
      state.storage.updateTurn(input.turnId, { status: 'running' });
      state.storage.updateSessionStatus(input.sessionId, 'running', input.turnId);
      appendEventForTx(state, postEvents, {
        sessionId: input.sessionId,
        turnId: input.turnId,
        callId: input.callId,
        owner,
        type: 'session.status',
        payload: { status: 'running', reason: null },
      });
    } else if (!managedBySend) {
      if (auditDecision === 'aborted') {
        const stoppedTurn = state.storage.updateTurn(input.turnId, {
          status: 'stopped',
          endedAt: verifyAtIso,
        });
        state.storage.updateSessionStatus(input.sessionId, 'stopped', null);
        appendEventForTx(state, postEvents, {
          sessionId: input.sessionId,
          turnId: input.turnId,
          callId: input.callId,
          owner,
          type: 'turn.stopped',
          payload: { turn: stoppedTurn, reason: auditReason },
        });
        appendEventForTx(state, postEvents, {
          sessionId: input.sessionId,
          turnId: input.turnId,
          callId: null,
          owner,
          type: 'session.status',
          payload: { status: 'stopped', reason: auditReason },
        });
      } else {
        const errInfo =
          decision.decision === 'approved'
            ? approvalMismatch(verification.reason).toErrorInfo()
            : approvalDenied(verification.reason).toErrorInfo();
        const failedTurn = state.storage.updateTurn(input.turnId, {
          status: 'failed',
          endedAt: verifyAtIso,
          error: errInfo,
        });
        state.storage.updateSessionStatus(input.sessionId, 'failed', null);
        appendEventForTx(state, postEvents, {
          sessionId: input.sessionId,
          turnId: input.turnId,
          callId: input.callId,
          owner,
          type: 'turn.failed',
          payload: { turn: failedTurn, error: errInfo },
        });
        appendEventForTx(state, postEvents, {
          sessionId: input.sessionId,
          turnId: input.turnId,
          callId: null,
          owner,
          type: 'session.status',
          payload: { status: 'failed', reason: errInfo.message },
        });
      }
    }

    return updatedAudit;
  });
  notifySubscribers(state, input.sessionId, postEvents);

  if (auditDecision === 'aborted') {
    throw new CoreError('ABORTED', auditReason ?? '审批已取消', { recoverable: true });
  }
  if (!verification.valid) {
    if (decision.decision === 'approved') {
      throw approvalMismatch(verification.reason);
    }
    throw approvalDenied(verification.reason);
  }

  return { request, decision, audit };
}

/**
 * 自动放行的审计：smart 只读命令白名单不经过人工审批，但同样要留下可核对的记录。
 * 只写审计行，不发 approval.requested 事件、不改会话状态——它不是一次等待。
 */
export function recordAutoApprovalAudit(
  state: SessionRuntimeState,
  input: {
    sessionId: string;
    turnId: string;
    callId: string;
    toolName: string;
    actionType: 'exec';
    normalizedPath: string | null;
    summary: string;
    reason: string;
  },
): void {
  const action = createApprovalActionIdentity({
    sessionId: input.sessionId,
    turnId: input.turnId,
    callId: input.callId,
    toolName: input.toolName,
    actionType: input.actionType,
    normalizedPath: input.normalizedPath,
    cwd: input.normalizedPath,
  });
  const now = state.clock.nowIso();
  runFencedTurnWrite(state, input.sessionId, input.turnId, () => {
    state.storage.recordApprovalAudit({
      id: newId('audit'),
      // 「auto」前缀标记规则自动放行（极速档、只读白名单等），与人工审批的 appr_ 区分。
      approvalId: newId('auto'),
      sessionId: input.sessionId,
      turnId: input.turnId,
      callId: input.callId,
      actionDigest: action.actionDigest,
      toolName: input.toolName,
      actionType: input.actionType,
      normalizedPath: input.normalizedPath,
      summary: input.summary,
      decision: 'approved',
      decidedByProcessId: state.processId,
      reason: input.reason,
      auditOnly: true,
      requestedAt: now,
      decidedAt: now,
    });
  });
}

export function registerInteractiveApproval(
  state: SessionRuntimeState,
  request: ApprovalRequest,
  options?: RegisterInteractiveApprovalOptions,
): Promise<ApprovalDecision> {
  if (state.pendingInteractiveApprovals.has(request.id)) {
    throw validationError(`审批请求 ${request.id} 已处于待处理状态`);
  }

  const signal = options?.signal;
  if (signal?.aborted) {
    return Promise.resolve({
      approvalId: request.id,
      sessionId: request.sessionId,
      actionDigest: request.action.actionDigest,
      decision: 'aborted',
      decidedByProcessId: state.processId,
      reason: '审批等待已取消',
      decidedAt: state.clock.nowIso(),
    });
  }

  const expiresMs = Date.parse(request.expiresAt);
  const remainingMs = Number.isFinite(expiresMs)
    ? Math.max(0, expiresMs - state.clock.nowMs())
    : FINITE_APPROVAL_FALLBACK_MS;
  const timeoutMs =
    options?.timeoutMs !== undefined
      ? Math.max(0, options.timeoutMs)
      : request.timeoutMs === null ? null : remainingMs;

  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const onAbort = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve({
        approvalId: request.id,
        sessionId: request.sessionId,
        actionDigest: request.action.actionDigest,
        decision: 'aborted',
        decidedByProcessId: state.processId,
        reason: '审批等待已取消',
        decidedAt: state.clock.nowIso(),
      });
    };

    const cleanup = (): void => {
      state.pendingInteractiveApprovals.delete(request.id);
      rescheduleApprovalTimeout.delete(request);
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      signal?.removeEventListener('abort', onAbort);
    };

    const onTimeout = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve({
        approvalId: request.id,
        sessionId: request.sessionId,
        actionDigest: request.action.actionDigest,
        decision: 'timedOut',
        decidedByProcessId: state.processId,
        reason: '审批等待超时',
        decidedAt: state.clock.nowIso(),
      });
    };
    const scheduleTimeout = (remaining: number) => {
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(onTimeout, remaining);
      timer.unref?.();
    };
    if (timeoutMs !== null) scheduleTimeout(timeoutMs);
    rescheduleApprovalTimeout.set(request, scheduleTimeout);

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    state.pendingInteractiveApprovals.set(request.id, {
      request,
      resolve: (decision) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        resolve(decision);
      },
      cleanup,
    });
  });
}

export function extendApprovalTimeout(
  state: SessionRuntimeState,
  approvalId: string,
  extraMs = DEFAULT_APPROVAL_EXTENSION_MS,
): ApprovalRequest {
  const pending = state.pendingInteractiveApprovals.get(approvalId);
  if (!pending) throw notFound('PendingApproval', approvalId);
  const { request } = pending;
  const scheduleTimeout = rescheduleApprovalTimeout.get(request);
  if (!scheduleTimeout || request.canExtendTimeout === false || request.timeoutMs === null) {
    throw validationError(t('errors.runtime.approvalTimeoutNotExtendable'));
  }
  const previousDeadlineMs = Date.parse(request.expiresAt);
  const nowMs = state.clock.nowMs();
  const remainingMs = previousDeadlineMs - nowMs;
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) throw validationError(t('errors.runtime.approvalExpired'));
  if (!Number.isSafeInteger(extraMs) || extraMs <= 0 || remainingMs + extraMs > MAX_TIMER_MS) {
    throw validationError(t('errors.runtime.approvalExtensionOutOfRange'));
  }

  request.expiresAt = new Date(previousDeadlineMs + extraMs).toISOString();
  request.extendedByMs = (request.extendedByMs ?? 0) + extraMs;
  scheduleTimeout(remainingMs + extraMs);
  return { ...request, action: { ...request.action, args: [...request.action.args] } };
}

export function submitInteractiveApproval(state: SessionRuntimeState, input: SubmitApprovalInput): void {
  const pending = state.pendingInteractiveApprovals.get(input.approvalId);
  if (!pending) {
    throw notFound('PendingApproval', input.approvalId);
  }
  if (pending.request.sessionId !== input.sessionId) {
    throw approvalMismatch('审批会话不匹配，拒绝跨会话提交');
  }
  pending.cleanup();
  const decision: ApprovalDecision = {
    approvalId: pending.request.id,
    sessionId: pending.request.sessionId,
    actionDigest: pending.request.action.actionDigest,
    decision: input.decision,
    decidedByProcessId: state.processId,
    reason: input.reason ?? null,
    decidedAt: state.clock.nowIso(),
  };
  pending.resolve(markInteractiveApproval(decision));
}

/**
 * 模型向用户提问：挂起等待点选，答案作为工具结果回到同一轮。
 *
 * 为什么不复用审批通道：审批语义是「授权」，会写审计、把会话置为 waitingApproval；
 * 问答是「补充信息」，写进审计会污染审批记录。这里单独维护一张待问表。
 */
export function askUserQuestions(
  state: SessionRuntimeState,
  input: {
    sessionId: string;
    turnId: string;
    callId: string;
    questions: UserQuestion[];
    signal?: AbortSignal;
    timeoutMs?: number;
  },
): Promise<{ answers: Record<string, string>; cancelled: boolean }> {
  const session = state.storage.getSession(input.sessionId);
  if (!session) {
    throw notFound('Session', input.sessionId);
  }
  const nowMs = state.clock.nowMs();
  const request: UserQuestionRequest = {
    id: newId('uq'),
    sessionId: input.sessionId,
    turnId: input.turnId,
    callId: input.callId,
    questions: input.questions,
    createdAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + (input.timeoutMs ?? DEFAULT_QUESTION_TIMEOUT_MS)).toISOString(),
  };

  const events: RunEvent[] = [];
  state.service.emitEvent({
    sessionId: input.sessionId,
    turnId: input.turnId,
    callId: input.callId,
    owner: { kind: 'main', id: input.callId, label: null },
    type: 'question.requested',
    payload: { request },
  });

  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const signal = input.signal;

    const cleanup = (): void => {
      state.pendingQuestions.delete(request.id);
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      signal?.removeEventListener('abort', onAbort);
    };
    const settle = (answers: Record<string, string>, cancelled: boolean): void => {
      if (settled) return;
      settled = true;
      cleanup();
      events.length = 0;
      state.service.emitEvent({
        sessionId: input.sessionId,
        turnId: input.turnId,
        callId: input.callId,
        owner: { kind: 'main', id: input.callId, label: null },
        type: 'question.resolved',
        payload: { requestId: request.id, answers, cancelled },
      });
      resolve({ answers, cancelled });
    };
    const onAbort = (): void => settle({}, true);

    if (signal?.aborted) {
      settle({}, true);
      return;
    }
    timer = setTimeout(() => settle({}, true), input.timeoutMs ?? DEFAULT_QUESTION_TIMEOUT_MS);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });

    state.pendingQuestions.set(request.id, {
      request,
      resolve: (answers) => settle(answers, false),
      cancel: () => settle({}, true),
    });
  });
}

export function submitUserQuestion(state: SessionRuntimeState, input: SubmitUserQuestionInput): void {
  const pending = state.pendingQuestions.get(input.requestId);
  if (!pending) {
    throw notFound('PendingQuestion', input.requestId);
  }
  if (pending.request.sessionId !== input.sessionId) {
    throw approvalMismatch('提问会话不匹配，拒绝跨会话提交');
  }
  if (input.cancelled === true) {
    pending.cancel();
    return;
  }
  // 只接受问题原文作为键，避免界面传任意键污染答案。
  const allowed = new Map(pending.request.questions.map((q) => [q.question, q]));
  const answers: Record<string, string> = {};
  for (const [key, value] of Object.entries(input.answers)) {
    const question = allowed.get(key);
    if (!question) continue;
    const trimmed = typeof value === 'string' ? value.trim() : '';
    if (!trimmed) continue;
    if (question.choiceOnly) {
      const labels = question.multiSelect ? trimmed.split('、') : [trimmed];
      if (!labels.every((label) => question.options.some((option) => option.label === label))) {
        throw validationError('请从确认卡的选项中选择答案');
      }
    }
    answers[key] = trimmed;
  }
  pending.resolve(answers);
}

export function listPendingQuestions(state: SessionRuntimeState, sessionId: string): UserQuestionRequest[] {
  if (typeof sessionId !== 'string' || !sessionId.trim()) return [];
  const result: UserQuestionRequest[] = [];
  for (const pending of state.pendingQuestions.values()) {
    if (pending.request.sessionId !== sessionId) continue;
    result.push({
      ...pending.request,
      questions: pending.request.questions.map((q) => ({
        ...q,
        options: q.options.map((o) => ({ ...o })),
      })),
    });
  }
  return result;
}

export function listPendingApprovals(state: SessionRuntimeState, sessionId: string): ApprovalRequest[] {
  if (typeof sessionId !== 'string') {
    return [];
  }
  const normalized = sessionId.trim();
  if (!normalized) {
    return [];
  }
  if (!state.storage.getSession(normalized)) {
    return [];
  }
  const result: ApprovalRequest[] = [];
  for (const pending of state.pendingInteractiveApprovals.values()) {
    if (pending.request.sessionId !== normalized) {
      continue;
    }
    result.push({
      ...pending.request,
      action: { ...pending.request.action, args: [...pending.request.action.args] },
    });
  }
  return result;
}
