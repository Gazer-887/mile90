import { t } from '../../shared/i18n/index.js';
import { z } from 'zod';
import { readBtwParentProgress, resolveBtwHandback } from '../../core/session/btw-session.js';
import { controlGoalCountdown } from '../../core/session/goal-controller.js';
import { unsupported } from '../../core/errors.js';
import type { DesktopHostActions } from './host-actions.js';
import type { SessionService } from '../../core/session-service.js';
import { IPC_CHANNELS } from '../ipc-channels.js';
import {
  applyTimeTravelInputSchema,
  cleanupSessionWorktreeInputSchema,
  createSessionInWorktreeInputSchema,
  getSessionWorktreeInputSchema,
  listSessionTimersInputSchema,
  sessionTimerIdInputSchema,
  scratchpadDeleteInputSchema,
  scratchpadListInputSchema,
  scratchpadSaveInputSchema,
  searchMessagesInputSchema,
  previewTimeTravelInputSchema,
  projectInspectGitInputSchema,
  createSessionInputSchema,
  createSessionSectionInputSchema,
  createSideSessionInputSchema,
  deleteSessionInputSchema,
  batchSoftDeleteSessionsInputSchema,
  batchRestoreSessionsInputSchema,
  batchPurgeSessionsInputSchema,
  deleteSessionSectionInputSchema,
  forkSessionInputSchema,
  listArchivedSessionsInputSchema,
  listDeletedSessionsInputSchema,
  listSessionsInputSchema,
  listSideSessionsInputSchema,
  modelRouteStatusInputSchema,
  moveSessionToSectionInputSchema,
  renameSessionInputSchema,
  renameSessionSectionInputSchema,
  restoreSessionInputSchema,
  saveDraftInputSchema,
  saveGenuiPanelInputSchema,
  sessionIdInputSchema,
  setMessageFeedbackInputSchema,
  setPendingPlanTeamInputSchema,
  setPermissionModeInputSchema,
  setSessionArchivedInputSchema,
  batchSetSessionArchivedInputSchema,
  setSessionGoalInputSchema,
  setSessionModelInputSchema,
  setSessionOrchestratorInputSchema,
  setSessionPinnedInputSchema,
  setSessionStarredInputSchema,
  setWorkModeInputSchema,
} from '../ipc-schemas.js';
import type { IpcHandlerRegistrar, IpcInputParser } from './registration.js';

type SessionCoreService = Pick<
  SessionService,
  | 'listSessions'
  | 'listSideSessions'
  | 'createSession'
  | 'createSideSession'
  | 'getSessionDetail'
  | 'saveDraft'
  | 'forkSession'
  | 'storage'
  | 'emitEvent'
>;

export function registerSessionCoreHandlers(
  registerHandler: IpcHandlerRegistrar,
  parseWithSchema: IpcInputParser,
  service: SessionCoreService,
  timeTravel?: DesktopHostActions['timeTravel'],
): void {
  registerHandler(IPC_CHANNELS.SESSION_LIST, (_wc, raw) => {
    const input = parseWithSchema(listSessionsInputSchema, raw);
    return service.listSessions(input?.projectId);
  });
  registerHandler(IPC_CHANNELS.SESSION_LIST_SIDE, (_wc, raw) => {
    const input = parseWithSchema(listSideSessionsInputSchema, raw);
    return service.listSideSessions(input.parentSessionId);
  });
  registerHandler(IPC_CHANNELS.SESSION_CREATE, (_wc, raw) => {
    const input = parseWithSchema(createSessionInputSchema, raw);
    return service.createSession(input);
  });
  registerHandler(IPC_CHANNELS.SESSION_CREATE_SIDE, (_wc, raw) => {
    const input = parseWithSchema(createSideSessionInputSchema, raw);
    return service.createSideSession(input);
  });
  registerHandler(IPC_CHANNELS.SESSION_READ_BTW_PARENT_PROGRESS, (_wc, raw) => {
    const { sessionId } = parseWithSchema(sessionIdInputSchema, raw);
    return readBtwParentProgress(service.storage, sessionId);
  });
  registerHandler(IPC_CHANNELS.SESSION_RESOLVE_BTW_HANDBACK, (_wc, raw) => {
    const input = parseWithSchema(sessionIdInputSchema.extend({
      proposalId: z.string().min(1), decision: z.enum(['insert_draft', 'dismiss']),
    }), raw);
    resolveBtwHandback(service.storage, input);
    service.emitEvent({ sessionId: input.sessionId, turnId: null, callId: null,
      owner: { kind: 'main', id: null, label: null }, type: 'btw.handback_resolved',
      payload: { proposalId: input.proposalId, decision: input.decision } });
  });
  registerHandler(IPC_CHANNELS.SESSION_CONTROL_GOAL_COUNTDOWN, (_wc, raw) => {
    const shape = { sessionId: z.string().min(1), countdownId: z.string().min(1) };
    const input = parseWithSchema(z.union([
      z.strictObject({ ...shape, action: z.enum(['cancel', 'continue_now']) }),
      z.strictObject({ ...shape, action: z.literal('set_typing'), typing: z.boolean() }),
    ]), raw);
    return controlGoalCountdown(service.storage, input);
  });
  registerHandler(IPC_CHANNELS.SESSION_GET, (_wc, raw) => {
    const input = parseWithSchema(sessionIdInputSchema, raw);
    return service.getSessionDetail(input.sessionId);
  });
  registerHandler(IPC_CHANNELS.SESSION_SAVE_DRAFT, (_wc, raw) => {
    const input = parseWithSchema(saveDraftInputSchema, raw);
    return service.saveDraft(input);
  });
  registerHandler(IPC_CHANNELS.SESSION_PREVIEW_TIME_TRAVEL, (_wc, raw) => {
    const input = parseWithSchema(previewTimeTravelInputSchema, raw);
    if (!timeTravel) throw unsupported(t('errors.desktop.timeTravel'));
    return timeTravel.previewTimeTravel(input);
  });
  registerHandler(IPC_CHANNELS.SESSION_APPLY_TIME_TRAVEL, (_wc, raw) => {
    const input = parseWithSchema(applyTimeTravelInputSchema, raw);
    if (!timeTravel) throw unsupported(t('errors.desktop.timeTravel'));
    return timeTravel.applyTimeTravel(input);
  });
  registerHandler(IPC_CHANNELS.SESSION_REWRITE_MESSAGE, (_wc, raw) => {
    if (!timeTravel?.rewriteSessionMessage) throw unsupported(t('errors.desktop.timeTravel'));
    const input = parseWithSchema(sessionIdInputSchema.extend({
      messageId: z.string().min(1), text: z.string().max(100_000).optional(), resend: z.boolean().optional(),
    }), raw);
    return timeTravel.rewriteSessionMessage(input);
  });
  registerHandler(IPC_CHANNELS.SESSION_FORK, (_wc, raw) => {
    const input = parseWithSchema(forkSessionInputSchema, raw);
    return service.forkSession(input);
  });
}

/**
 * 会话独立 Worktree（B3-2）四个通道。
 *
 * 宿主未提供能力时统一报 UNSUPPORTED：宁可让界面知道「这台宿主没有」，
 * 也不要让调用落到一个必然失败的方法上。
 */
export function registerSessionWorktreeHandlers(
  registerHandler: IpcHandlerRegistrar,
  parseWithSchema: IpcInputParser,
  worktrees: DesktopHostActions['sessionWorktree'],
): void {
  const require = () => {
    if (!worktrees) throw unsupported(t('errors.desktop.sessionWorktrees'));
    return worktrees;
  };
  registerHandler(IPC_CHANNELS.PROJECT_INSPECT_GIT, (_wc, raw) => {
    const input = parseWithSchema(projectInspectGitInputSchema, raw);
    return require().inspectProjectGit(input.projectId);
  });
  registerHandler(IPC_CHANNELS.SESSION_CREATE_IN_WORKTREE, (_wc, raw) => {
    const input = parseWithSchema(createSessionInWorktreeInputSchema, raw);
    return require().createSessionInWorktree(input);
  });
  registerHandler(IPC_CHANNELS.SESSION_CLEANUP_WORKTREE, (_wc, raw) => {
    const input = parseWithSchema(cleanupSessionWorktreeInputSchema, raw);
    return require().cleanupSessionWorktree(input);
  });
  registerHandler(IPC_CHANNELS.SESSION_GET_WORKTREE, (_wc, raw) => {
    const input = parseWithSchema(getSessionWorktreeInputSchema, raw);
    return require().getSessionWorktree(input.sessionId);
  });
}

/**
 * 主会话定时唤醒三个通道（M12-1）：读、取消、立即唤醒。
 *
 * 宿主未接服务时统一 UNSUPPORTED：界面据此整条隐藏倒计时条，
 * 而不是显示一个点了必然失败的按钮。
 */
export function registerSessionTimerHandlers(
  registerHandler: IpcHandlerRegistrar,
  parseWithSchema: IpcInputParser,
  timers: DesktopHostActions['sessionTimers'],
): void {
  const require = () => {
    if (!timers) throw unsupported(t('errors.desktop.sessionTimer'));
    return timers;
  };
  registerHandler(IPC_CHANNELS.SESSION_LIST_TIMERS, (_wc, raw) => {
    const input = parseWithSchema(listSessionTimersInputSchema, raw);
    return require().listSessionTimers(input.sessionId);
  });
  registerHandler(IPC_CHANNELS.SESSION_CANCEL_TIMER, (_wc, raw) => {
    const input = parseWithSchema(sessionTimerIdInputSchema, raw);
    return require().cancelSessionTimer(input.timerId);
  });
  registerHandler(IPC_CHANNELS.SESSION_WAKE_NOW, (_wc, raw) => {
    const input = parseWithSchema(sessionTimerIdInputSchema, raw);
    return require().wakeSessionNow(input.timerId);
  });
}

/**
 * 便签纸条墙三个通道（M12-2）。
 *
 * 永久删除**不在这里做二次确认**：界面已经用 ModalDialog 确认过，
 * 内核再问一遍只会让「确认过的删除」卡在第二个看不见的弹窗上。
 */
export function registerScratchpadHandlers(
  registerHandler: IpcHandlerRegistrar,
  parseWithSchema: IpcInputParser,
  scratchpad: DesktopHostActions['scratchpad'],
): void {
  const require = () => {
    if (!scratchpad) throw unsupported(t('errors.desktop.scratchpad'));
    return scratchpad;
  };
  registerHandler(IPC_CHANNELS.SCRATCHPAD_LIST, (_wc, raw) => {
    const input = parseWithSchema(scratchpadListInputSchema, raw);
    return require().listScratchpadNotes(input.archived);
  });
  registerHandler(IPC_CHANNELS.SCRATCHPAD_SAVE, (_wc, raw) => {
    const input = parseWithSchema(scratchpadSaveInputSchema, raw);
    return require().saveScratchpadNote(input);
  });
  registerHandler(IPC_CHANNELS.SCRATCHPAD_DELETE, (_wc, raw) => {
    const input = parseWithSchema(scratchpadDeleteInputSchema, raw);
    return require().deleteScratchpadNote(input.noteId);
  });
}

/**
 * 跨会话全文搜索通道（E-13）。
 *
 * 摘要在出宿主前过一遍 `redactSensitiveText`：搜索结果会显示在命令面板与侧栏，
 * 而消息正文里可能贴着用户自己粘进来的密钥。只截取命中附近的片段，不回整条原文——
 * 搜索结果要的是「哪句话命中了」，不是把整段对话再渲染一遍。
 */
export function registerSearchHandlers(
  registerHandler: IpcHandlerRegistrar,
  parseWithSchema: IpcInputParser,
  search: DesktopHostActions['search'],
): void {
  const require = () => {
    if (!search) throw unsupported(t('errors.desktop.messageSearch'));
    return search;
  };
  registerHandler(IPC_CHANNELS.SEARCH_MESSAGES, (_wc, raw) => {
    const input = parseWithSchema(searchMessagesInputSchema, raw);
    return require().searchMessages(input);
  });
}

type SessionSectionService = Pick<
  SessionService,
  | 'renameSession'
  | 'setSessionArchived'
  | 'batchSetSessionArchived'
  | 'setSessionPinned'
  | 'setSessionStarred'
  | 'moveSessionToSection'
  | 'deleteSession'
  | 'batchSoftDeleteSessions'
  | 'batchRestoreSessions'
  | 'batchPurgeSessions'
  | 'restoreSession'
  | 'listArchivedSessions'
  | 'listDeletedSessions'
  | 'listSessionSections'
  | 'createSessionSection'
  | 'renameSessionSection'
  | 'deleteSessionSection'
>;

export function registerSessionSectionHandlers(
  registerHandler: IpcHandlerRegistrar,
  parseWithSchema: IpcInputParser,
  service: SessionSectionService,
): void {
  registerHandler(IPC_CHANNELS.SESSION_RENAME, (_wc, raw) => {
    const input = parseWithSchema(renameSessionInputSchema, raw);
    return service.renameSession(input);
  });
  registerHandler(IPC_CHANNELS.SESSION_SET_ARCHIVED, (_wc, raw) => {
    const input = parseWithSchema(setSessionArchivedInputSchema, raw);
    return service.setSessionArchived(input);
  });
  registerHandler(IPC_CHANNELS.SESSION_BATCH_SET_ARCHIVED, (_wc, raw) => {
    const input = parseWithSchema(batchSetSessionArchivedInputSchema, raw);
    return service.batchSetSessionArchived(input);
  });
  registerHandler(IPC_CHANNELS.SESSION_SET_PINNED, (_wc, raw) => {
    const input = parseWithSchema(setSessionPinnedInputSchema, raw);
    return service.setSessionPinned(input);
  });
  registerHandler(IPC_CHANNELS.SESSION_SET_STARRED, (_wc, raw) => {
    const input = parseWithSchema(setSessionStarredInputSchema, raw);
    return service.setSessionStarred(input);
  });
  registerHandler(IPC_CHANNELS.SESSION_MOVE_TO_SECTION, (_wc, raw) => {
    const input = parseWithSchema(moveSessionToSectionInputSchema, raw);
    return service.moveSessionToSection(input);
  });
  registerHandler(IPC_CHANNELS.SESSION_DELETE, (_wc, raw) => {
    const input = parseWithSchema(deleteSessionInputSchema, raw);
    return service.deleteSession(input);
  });
  registerHandler(IPC_CHANNELS.SESSION_BATCH_SOFT_DELETE, (_wc, raw) => {
    const input = parseWithSchema(batchSoftDeleteSessionsInputSchema, raw);
    return service.batchSoftDeleteSessions(input);
  });
  registerHandler(IPC_CHANNELS.SESSION_BATCH_RESTORE, (_wc, raw) => {
    const input = parseWithSchema(batchRestoreSessionsInputSchema, raw);
    return service.batchRestoreSessions(input);
  });
  registerHandler(IPC_CHANNELS.SESSION_BATCH_PURGE, (_wc, raw) => {
    const input = parseWithSchema(batchPurgeSessionsInputSchema, raw);
    return service.batchPurgeSessions(input);
  });
  registerHandler(IPC_CHANNELS.SESSION_RESTORE, (_wc, raw) => {
    const input = parseWithSchema(restoreSessionInputSchema, raw);
    return service.restoreSession(input.sessionId);
  });
  registerHandler(IPC_CHANNELS.SESSION_LIST_ARCHIVED, (_wc, raw) => {
    const input = parseWithSchema(listArchivedSessionsInputSchema, raw);
    return service.listArchivedSessions(input?.projectId ?? null);
  });
  registerHandler(IPC_CHANNELS.SESSION_LIST_DELETED, (_wc, raw) => {
    const input = parseWithSchema(listDeletedSessionsInputSchema, raw);
    return service.listDeletedSessions(input?.projectId ?? null);
  });
  registerHandler(IPC_CHANNELS.SESSION_SECTION_LIST, (_wc, raw) => {
    const input = parseWithSchema(listArchivedSessionsInputSchema, raw);
    return service.listSessionSections(input?.projectId ?? null);
  });
  registerHandler(IPC_CHANNELS.SESSION_SECTION_CREATE, (_wc, raw) => {
    const input = parseWithSchema(createSessionSectionInputSchema, raw);
    return service.createSessionSection(input);
  });
  registerHandler(IPC_CHANNELS.SESSION_SECTION_RENAME, (_wc, raw) => {
    const input = parseWithSchema(renameSessionSectionInputSchema, raw);
    return service.renameSessionSection(input);
  });
  registerHandler(IPC_CHANNELS.SESSION_SECTION_DELETE, (_wc, raw) => {
    const input = parseWithSchema(deleteSessionSectionInputSchema, raw);
    return service.deleteSessionSection(input);
  });
}

type SessionPreferencesService = Pick<
  SessionService,
  | 'setPermissionMode'
  | 'setSessionModel'
  | 'getModelRouteStatus'
  | 'setSessionOrchestrator'
  | 'setPendingPlanTeam'
  | 'setWorkMode'
  | 'setSessionGoal'
  | 'saveGenuiPanel'
  | 'listTodos'
  | 'clearTodos'
  | 'setMessageFeedback'
>;

export function registerSessionPreferencesHandlers(
  registerHandler: IpcHandlerRegistrar,
  parseWithSchema: IpcInputParser,
  service: SessionPreferencesService,
): void {
  registerHandler(IPC_CHANNELS.SESSION_SET_PERMISSION_MODE, (_wc, raw) => {
    const input = parseWithSchema(setPermissionModeInputSchema, raw);
    return service.setPermissionMode(input.sessionId, input.mode);
  });
  registerHandler(IPC_CHANNELS.SESSION_SET_MODEL, (_wc, raw) => {
    const { sessionId, ...input } = parseWithSchema(setSessionModelInputSchema, raw);
    return service.setSessionModel(sessionId, input);
  });
  registerHandler(IPC_CHANNELS.MODEL_ROUTE_STATUS, (_wc, raw) =>
    service.getModelRouteStatus(parseWithSchema(modelRouteStatusInputSchema, raw)),
  );
  registerHandler(IPC_CHANNELS.SESSION_SET_ORCHESTRATOR, (_wc, raw) =>
    service.setSessionOrchestrator(parseWithSchema(setSessionOrchestratorInputSchema, raw)),
  );
  registerHandler(IPC_CHANNELS.SESSION_SET_WORK_MODE, (_wc, raw) => {
    const input = parseWithSchema(setWorkModeInputSchema, raw);
    return service.setWorkMode(input);
  });
  registerHandler(IPC_CHANNELS.SESSION_SET_PENDING_PLAN_TEAM, (_wc, raw) =>
    service.setPendingPlanTeam(parseWithSchema(setPendingPlanTeamInputSchema, raw)),
  );
  registerHandler(IPC_CHANNELS.SESSION_SET_GOAL, (_wc, raw) => {
    const input = parseWithSchema(setSessionGoalInputSchema, raw);
    return service.setSessionGoal(input);
  });
  registerHandler(IPC_CHANNELS.SESSION_SAVE_GENUI_PANEL, (_wc, raw) => {
    const input = parseWithSchema(saveGenuiPanelInputSchema, raw);
    service.saveGenuiPanel(input);
    return { saved: true };
  });
  registerHandler(IPC_CHANNELS.SESSION_LIST_TODOS, (_wc, raw) => {
    const input = parseWithSchema(sessionIdInputSchema, raw);
    return service.listTodos(input.sessionId);
  });
  registerHandler(IPC_CHANNELS.SESSION_CLEAR_TODOS, (_wc, raw) => {
    const input = parseWithSchema(sessionIdInputSchema, raw);
    return service.clearTodos(input.sessionId);
  });
  registerHandler(IPC_CHANNELS.SESSION_SET_MESSAGE_FEEDBACK, (_wc, raw) => {
    const input = parseWithSchema(setMessageFeedbackInputSchema, raw);
    return service.setMessageFeedback(input);
  });
}
