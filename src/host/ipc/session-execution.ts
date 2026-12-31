import { t } from '../../shared/i18n/index.js';
import { randomUUID } from 'node:crypto';
import type { WebContents } from 'electron';
import { z } from 'zod';
import { approvalDenied, notFound, unsupported, validationError } from '../../core/errors.js';
import type { SessionService } from '../../core/session-service.js';
import type { ApprovalRequest, RunEvent } from '../../shared/contracts.js';
import type { RetryCommandDirectResult } from '../../shared/desktop.js';
import { IPC_CHANNELS } from '../ipc-channels.js';
import {
  cancelPolishInputSchema,
  inspectAttachmentInputSchema,
  inspectExternalPathsInputSchema,
  peekQueuedMessageInputSchema,
  polishTextInputSchema,
  removeQueuedMessageInputSchema,
  resumeSessionInputSchema,
  retryCommandDirectInputSchema,
  sendMessageInputSchema,
  sessionCompactInputSchema,
  sessionGrantInputSchema,
  sessionRevokeGrantInputSchema,
  sessionIdInputSchema,
  setContextBlockInputSchema,
  submitApprovalInputSchema,
  submitUserQuestionInputSchema,
} from '../ipc-schemas.js';
import type { IpcHandlerRegistrar, IpcInputParser, IpcTargetWebContents } from './registration.js';
import type { DesktopHostActions } from './host-actions.js';

type SessionQueueService = Pick<
  SessionService,
  | 'getQueueSnapshot'
  | 'resumeQueue'
  | 'listQueuedMessages'
  | 'removeQueuedMessage'
  | 'releaseQueuedReclaimsForOwner'
  | 'peekQueuedMessage'
  | 'releaseQueuedReclaim'
  | 'reclaimQueuedMessage'
>;

export function registerSessionQueueHandlers(
  registerHandler: IpcHandlerRegistrar<IpcTargetWebContents>,
  parseWithSchema: IpcInputParser,
  service: SessionQueueService,
): { cleanupWindow(id: number): void; dispose(): void } {
  registerHandler(IPC_CHANNELS.SESSION_GET_QUEUE_SNAPSHOT, (_wc, raw) => {
    const { sessionId } = parseWithSchema(sessionIdInputSchema, raw);
    return service.getQueueSnapshot(sessionId);
  });
  registerHandler(IPC_CHANNELS.SESSION_RESUME_QUEUE, (_wc, raw) => {
    // P0：解除队列暂停并按序恢复自动发送。
    const input = parseWithSchema(sessionIdInputSchema, raw);
    const result = service.resumeQueue(input.sessionId);
    return { ...result, remaining: service.listQueuedMessages(input.sessionId) };
  });
  registerHandler(IPC_CHANNELS.SESSION_REMOVE_QUEUED_MESSAGE, (_wc, raw) => {
    const input = parseWithSchema(removeQueuedMessageInputSchema, raw);
    const removed = service.removeQueuedMessage(input.sessionId, input.messageId);
    return { removed, remaining: service.listQueuedMessages(input.sessionId) };
  });

  const reclaimCleanups = new Map<number, () => void>();
  const cleanupWindow = (id: number) => {
    const cleanup = reclaimCleanups.get(id);
    reclaimCleanups.delete(id);
    cleanup?.();
  };
  registerHandler(IPC_CHANNELS.SESSION_PEEK_QUEUED_MESSAGE, (wc, raw) => {
    // 窗口确认输入台可接收期间，宿主保留队列行并挂起其自动调度。
    const input = parseWithSchema(peekQueuedMessageInputSchema, raw);
    if (input.claim && !reclaimCleanups.has(wc.id)) {
      const release = () => service.releaseQueuedReclaimsForOwner(wc);
      const contents = wc as WebContents;
      const id = wc.id;
      const destroyed = () => cleanupWindow(id);
      const navigating = (details: { isMainFrame: boolean; isSameDocument: boolean }) => {
        if (details.isMainFrame && !details.isSameDocument) release();
      };
      contents.on?.('render-process-gone', release);
      contents.on?.('destroyed', destroyed);
      contents.on?.('did-start-navigation', navigating);
      reclaimCleanups.set(id, () => {
        contents.off?.('render-process-gone', release);
        contents.off?.('destroyed', destroyed);
        contents.off?.('did-start-navigation', navigating);
        release();
      });
    }
    return service.peekQueuedMessage(input.sessionId, input.messageId, {
      claim: input.claim,
      owner: wc,
    });
  });
  registerHandler(IPC_CHANNELS.SESSION_RELEASE_QUEUED_RECLAIM, (wc, raw) => {
    const input = parseWithSchema(removeQueuedMessageInputSchema, raw);
    return { released: service.releaseQueuedReclaim(input.sessionId, input.messageId, wc) };
  });
  registerHandler(IPC_CHANNELS.SESSION_RECLAIM_QUEUED_MESSAGE, (wc, raw) => {
    // 取回待发消息：撤回排队并把正文与附件原样交还输入台（失败恢复入口，不是删除）。
    const input = parseWithSchema(removeQueuedMessageInputSchema, raw);
    return service.reclaimQueuedMessage(input.sessionId, input.messageId, wc);
  });
  return {
    cleanupWindow,
    dispose: () => {
      for (const id of reclaimCleanups.keys()) cleanupWindow(id);
    },
  };
}

type SessionExecutionService = Pick<
  SessionService,
  | 'storage'
  | 'executeCommandDirect'
  | 'send'
  | 'stop'
  | 'sendQueuedMessageNow'
  | 'resume'
  | 'listInterruptedGoals'
  | 'resumeGoalCheckpoint'
  | 'dismissGoalCheckpoint'
  | 'listTurnContinuations'
  | 'resumeTurnContinuation'
  | 'dismissTurnContinuation'
  | 'cancelGoalRetry'
  | 'submitInteractiveApproval'
  | 'extendApprovalTimeout'
  | 'getSessionUsage'
  | 'getContextXray'
  | 'setContextBlock'
  | 'submitUserQuestion'
  | 'listPendingQuestions'
  | 'compactSessionWithHooks'
  | 'inspectAttachment'
  | 'polishText'
  | 'cancelPolish'
>;

export interface SessionExecutionHandlerDeps {
  assertReadyForSession?: (sessionId: string) => void;
  getPendingApprovals: (sessionId: string) => Promise<ApprovalRequest[]> | ApprovalRequest[];
  resolveStagedDragSource: (rawPath: string) => string | null;
  pathPermissions?: DesktopHostActions['sessionPathPermissions'];
}

export function registerSessionExecutionHandlers(
  registerHandler: IpcHandlerRegistrar,
  parseWithSchema: IpcInputParser,
  service: SessionExecutionService,
  deps: SessionExecutionHandlerDeps,
): void {
  const directRetries = new Set<string>();
  registerHandler(IPC_CHANNELS.SESSION_RETRY_COMMAND_DIRECT, async (_wc, raw): Promise<RetryCommandDirectResult> => {
    const { sessionId, messageId } = parseWithSchema(retryCommandDirectInputSchema, raw);
    const session = service.storage.getSession(sessionId);
    if (!session || session.deletedAt) throw notFound('Session', sessionId);
    if (session.permissionMode === 'readOnly') throw approvalDenied(t('chat.sandbox.retryReadOnly'));
    deps.assertReadyForSession?.(sessionId);
    const message = service.storage.listMessages(sessionId).find(({ id }) => id === messageId);
    if (!message || message.role !== 'tool' || message.toolName !== 'run_command' || !message.turnId) {
      throw validationError(t('chat.sandbox.retryInvalid'));
    }
    let payload: { input?: unknown; output?: { sandboxBlocked?: boolean; effectiveCwd?: unknown } } | null;
    try {
      payload = JSON.parse(message.content ?? '');
    } catch {
      throw validationError(t('chat.sandbox.retryInvalid'));
    }
    if (payload?.output?.sandboxBlocked !== true) throw validationError(t('chat.sandbox.retryInvalid'));
    const rawInput = payload.input;
    if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput) || JSON.stringify(rawInput).includes('[REDACTED')) {
      throw validationError(t('chat.sandbox.retryIncompleteInput'));
    }
    const effectiveCwd = typeof payload.output?.effectiveCwd === 'string' && payload.output.effectiveCwd.trim()
      ? payload.output.effectiveCwd.trim()
      : null;
    const inputRecord = rawInput as Record<string, unknown>;
    const input = effectiveCwd && (typeof inputRecord.cwd !== 'string' || !inputRecord.cwd.trim())
      ? { ...inputRecord, cwd: effectiveCwd }
      : rawInput;
    if (!service.executeCommandDirect) throw unsupported(t('chat.sandbox.retryOnce'));
    if (directRetries.has(messageId)) throw validationError(t('chat.sandbox.retryRunning'));

    directRetries.add(messageId);
    try {
      const value = await service.executeCommandDirect(input, { sessionId, turnId: message.turnId, callId: randomUUID() });
      const result = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
      const stdout = typeof result.stdout === 'string' ? result.stdout : '';
      const error = result.error;
      const stderr = typeof result.stderr === 'string' ? result.stderr
        : typeof error === 'string' ? error
        : typeof result.message === 'string' ? result.message : '';
      return {
        ok: result.ok === true,
        output: [stdout, stderr].filter(Boolean).join('\n'),
        exitCode: typeof result.exitCode === 'number' ? result.exitCode : null,
        stdout, stderr,
        durationMs: typeof result.durationMs === 'number' ? result.durationMs : 0,
        sandboxed: result.sandboxed === true,
        sandboxMode: result.sandboxMode === 'direct' ? 'direct' : null,
      };
    } finally {
      directRetries.delete(messageId);
    }
  });
  registerHandler(IPC_CHANNELS.SESSION_INSPECT_ATTACHMENT, (_wc, raw) => {
    const input = parseWithSchema(inspectAttachmentInputSchema, raw);
    const mappedSourcePath = deps.resolveStagedDragSource(input.path);
    return service.inspectAttachment(
      mappedSourcePath ? { ...input, path: mappedSourcePath } : input,
    );
  });
  registerHandler(IPC_CHANNELS.SESSION_POLISH_TEXT, (_wc, raw) => {
    const input = parseWithSchema(polishTextInputSchema, raw);
    return service.polishText(input);
  });
  registerHandler(IPC_CHANNELS.SESSION_CANCEL_POLISH, (_wc, raw) => {
    const input = parseWithSchema(cancelPolishInputSchema, raw);
    return service.cancelPolish(input.requestId);
  });
  registerHandler(IPC_CHANNELS.SESSION_SEND, (_wc, raw) => {
    const input = parseWithSchema(sendMessageInputSchema, raw);
    deps.assertReadyForSession?.(input.sessionId);
    return service.send(input);
  });
  registerHandler(IPC_CHANNELS.SESSION_SEND_QUEUED_NOW, (_wc, raw) => {
    const input = parseWithSchema(removeQueuedMessageInputSchema, raw);
    deps.assertReadyForSession?.(input.sessionId);
    return service.sendQueuedMessageNow(input.sessionId, input.messageId);
  });
  registerHandler(IPC_CHANNELS.SESSION_STOP, (_wc, raw) => {
    const input = parseWithSchema(sessionIdInputSchema, raw);
    return service.stop(input.sessionId);
  });
  registerHandler(IPC_CHANNELS.SESSION_RESUME, (_wc, raw) => {
    const input = parseWithSchema(resumeSessionInputSchema, raw);
    return service.resume(input);
  });
  registerHandler(IPC_CHANNELS.SESSION_LIST_INTERRUPTED_GOALS, () => service.listInterruptedGoals());
  registerHandler(IPC_CHANNELS.SESSION_RESUME_GOAL_CHECKPOINT, (_wc, raw) => {
    const { sessionId } = parseWithSchema(sessionIdInputSchema, raw);
    deps.assertReadyForSession?.(sessionId);
    return service.resumeGoalCheckpoint(sessionId);
  });
  registerHandler(IPC_CHANNELS.SESSION_DISMISS_GOAL_CHECKPOINT, (_wc, raw) => {
    const { sessionId } = parseWithSchema(sessionIdInputSchema, raw);
    service.dismissGoalCheckpoint(sessionId);
    return null;
  });
  registerHandler(IPC_CHANNELS.SESSION_LIST_TURN_CONTINUATIONS, () =>
    service.listTurnContinuations(),
  );
  registerHandler(IPC_CHANNELS.SESSION_RESUME_TURN_CONTINUATION, (_wc, raw) => {
    const { sessionId } = parseWithSchema(sessionIdInputSchema, raw);
    deps.assertReadyForSession?.(sessionId);
    return service.resumeTurnContinuation(sessionId);
  });
  registerHandler(IPC_CHANNELS.SESSION_DISMISS_TURN_CONTINUATION, (_wc, raw) => {
    const { sessionId } = parseWithSchema(sessionIdInputSchema, raw);
    service.dismissTurnContinuation(sessionId);
    return null;
  });
  registerHandler(IPC_CHANNELS.SESSION_CANCEL_GOAL_RETRY, (_wc, raw) => {
    const { sessionId } = parseWithSchema(sessionIdInputSchema, raw);
    return service.cancelGoalRetry(sessionId);
  });
  registerHandler(IPC_CHANNELS.SESSION_RESPOND_APPROVAL, (_wc, raw) => {
    const input = parseWithSchema(submitApprovalInputSchema, raw);
    if (deps.pathPermissions) deps.pathPermissions.respondApproval(input);
    else {
      if (input.decision === 'approved' && input.grantScope && input.grantScope !== 'once') {
        throw validationError(t('errors.ipcHost.pathGrantUnavailable'));
      }
      service.submitInteractiveApproval(input);
    }
    return null;
  });
  const extendApprovalTimeoutSchema = submitApprovalInputSchema.pick({ approvalId: true })
    .extend({ extraMs: z.number().int().positive().optional() });
  registerHandler(IPC_CHANNELS.SESSION_EXTEND_APPROVAL_TIMEOUT, (_wc, raw) => {
    const { approvalId, extraMs } = parseWithSchema(extendApprovalTimeoutSchema, raw);
    return service.extendApprovalTimeout(approvalId, extraMs);
  });
  const pathPermissions = () => {
    if (!deps.pathPermissions) throw validationError(t('errors.ipcHost.pathGrantUnavailable'));
    return deps.pathPermissions;
  };
  registerHandler(IPC_CHANNELS.SESSION_LIST_GRANTS, (_wc, raw) => {
    const { sessionId } = parseWithSchema(sessionIdInputSchema, raw);
    return pathPermissions().listSessionGrants(sessionId);
  });
  registerHandler(IPC_CHANNELS.SESSION_GRANT_PATH, (_wc, raw) => {
    const input = parseWithSchema(sessionGrantInputSchema, raw);
    return pathPermissions().grantSessionPath(input);
  });
  registerHandler(IPC_CHANNELS.SESSION_REVOKE_GRANT, (_wc, raw) => {
    const input = parseWithSchema(sessionRevokeGrantInputSchema, raw);
    return pathPermissions().revokeSessionGrant(input);
  });
  registerHandler(IPC_CHANNELS.SESSION_CLEAR_GRANTS, (_wc, raw) => {
    const { sessionId } = parseWithSchema(sessionIdInputSchema, raw);
    return pathPermissions().clearSessionGrants(sessionId);
  });
  registerHandler(IPC_CHANNELS.SESSION_INSPECT_EXTERNAL_PATHS, (_wc, raw) => {
    const input = parseWithSchema(inspectExternalPathsInputSchema, raw);
    return pathPermissions().inspectExternalPaths(input);
  });
  registerHandler(IPC_CHANNELS.SESSION_GET_USAGE, (_wc, raw) => {
    const input = parseWithSchema(sessionIdInputSchema, raw);
    return service.getSessionUsage(input.sessionId);
  });
  registerHandler(IPC_CHANNELS.SESSION_CONTEXT_XRAY, (_wc, raw) => {
    const input = parseWithSchema(sessionIdInputSchema, raw);
    return service.getContextXray(input.sessionId);
  });
  registerHandler(IPC_CHANNELS.SESSION_SET_CONTEXT_BLOCK, (_wc, raw) => {
    const input = parseWithSchema(setContextBlockInputSchema, raw);
    return service.setContextBlock(input);
  });
  registerHandler(IPC_CHANNELS.SESSION_PENDING_APPROVALS, (_wc, raw) => {
    const input = parseWithSchema(sessionIdInputSchema, raw);
    return deps.getPendingApprovals(input.sessionId);
  });
  registerHandler(IPC_CHANNELS.SESSION_RESPOND_QUESTION, (_wc, raw) => {
    const input = parseWithSchema(submitUserQuestionInputSchema, raw);
    service.submitUserQuestion(input);
    return null;
  });
  registerHandler(IPC_CHANNELS.SESSION_PENDING_QUESTIONS, (_wc, raw) => {
    const input = parseWithSchema(sessionIdInputSchema, raw);
    return service.listPendingQuestions(input.sessionId);
  });
  registerHandler(IPC_CHANNELS.SESSION_COMPACT, (_wc, raw) => {
    const input = parseWithSchema(sessionCompactInputSchema, raw);
    return service.compactSessionWithHooks(input);
  });
}

/** 3.0-SWM-2：一帧（约 60fps）合一次批，把高速流式下的逐条 IPC 压成按帧批量直通。 */
const SESSION_EVENT_FLUSH_MS = 16;
/** 单批上限：超量立即发，避免单条消息内积压过久。 */
const SESSION_EVENT_MAX_BATCH = 64;

interface PendingSessionEvents {
  events: RunEvent[];
  timer: ReturnType<typeof setTimeout> | null;
}

export function registerSessionSubscriptionHandlers(
  registerHandler: IpcHandlerRegistrar<IpcTargetWebContents>,
  parseWithSchema: IpcInputParser,
  service: Pick<SessionService, 'subscribe'>,
): { cleanupWindow(webContentsId: number): void; subscribedWindowIds(): number[] } {
  const sessionSubscriptions = new Map<number, Map<string, () => void>>();
  /** 每连接订阅层各自缓冲（preload 无重放机制，缓冲必须挂在最贴近投递的一层）。 */
  const pending = new Map<string, PendingSessionEvents>();
  const pendingKey = (webContentsId: number, sessionId: string) => `${webContentsId}\u0000${sessionId}`;

  const flush = (key: string, wc: IpcTargetWebContents, sessionId: string): void => {
    const entry = pending.get(key);
    if (!entry) return;
    pending.delete(key);
    if (entry.timer) clearTimeout(entry.timer);
    if (entry.events.length === 0) return;
    const events = entry.events;
    if (wc.isDestroyed?.()) return;
    try {
      wc.send(IPC_CHANNELS.SESSION_EVENT, { sessionId, events });
    } catch {
      // 关窗与事件投递交错时静默跳过
    }
  };

  registerHandler(IPC_CHANNELS.SESSION_SUBSCRIBE, (wc, raw) => {
    const { sessionId } = parseWithSchema(sessionIdInputSchema, raw);
    let wcMap = sessionSubscriptions.get(wc.id);
    if (!wcMap) {
      wcMap = new Map();
      sessionSubscriptions.set(wc.id, wcMap);
    }
    if (!wcMap.has(sessionId)) {
      const key = pendingKey(wc.id, sessionId);
      const unsub = service.subscribe(sessionId, (event: RunEvent) => {
        if (event.sessionId !== sessionId) {
          return;
        }
        if (wc.isDestroyed?.()) {
          return;
        }
        const entry = pending.get(key) ?? { events: [], timer: null };
        // 严格保序：只追加、不重排，批内顺序即到达顺序。
        entry.events.push(event);
        pending.set(key, entry);
        // 🔴 非 delta 事件必须立即发：turn.started / message.completed / tool.* / 审批 /
        // 错误 / 停止都不能被合帧延迟，且必须排在已缓冲 delta 之后（同一批内按到达序）。
        if (event.type !== 'message.delta' || entry.events.length >= SESSION_EVENT_MAX_BATCH) {
          flush(key, wc, sessionId);
          return;
        }
        if (!entry.timer) {
          entry.timer = setTimeout(() => flush(key, wc, sessionId), SESSION_EVENT_FLUSH_MS);
          entry.timer.unref?.();
        }
      });
      wcMap.set(sessionId, () => {
        unsub();
        flush(key, wc, sessionId);
      });
    }
    return { subscribed: true, sessionId };
  });

  registerHandler(IPC_CHANNELS.SESSION_UNSUBSCRIBE, (wc, raw) => {
    const { sessionId } = parseWithSchema(sessionIdInputSchema, raw);
    const wcMap = sessionSubscriptions.get(wc.id);
    const unsub = wcMap?.get(sessionId);
    if (unsub) {
      unsub();
      wcMap?.delete(sessionId);
      if (wcMap?.size === 0) sessionSubscriptions.delete(wc.id);
    }
    return { subscribed: false, sessionId };
  });

  return {
    cleanupWindow(webContentsId) {
      const sessMap = sessionSubscriptions.get(webContentsId);
      if (sessMap) {
        for (const unsub of sessMap.values()) {
          unsub();
        }
        sessionSubscriptions.delete(webContentsId);
      }
    },
    subscribedWindowIds: () => [...sessionSubscriptions.keys()],
  };
}
