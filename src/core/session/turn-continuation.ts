import { z } from 'zod';
import {
  TURN_CONTINUATION_REQUEST_PREFIX, WORK_MODES,
  type SendMessageInput,
  type Session,
  type SessionGoal,
  type TurnContinuationCheckpoint,
  type TurnContinuationReason,
  type WorkMode,
} from '../../shared/contracts.js';
import { unwrapAllComposerChips } from '../../shared/composer-chips.js';
import { unsupported, validationError } from '../errors.js';
import type { StoragePort } from '../ports.js';
import { redactSensitiveText } from '../security/redactor.js';
import { markGoalCheckpointHandledInTx } from './goal-controller.js';
import type { SessionRuntimeState } from './session-state.js';

const MAX_PROMPT_LENGTH = 4_000;
const MAX_PARTIAL_LENGTH = 2_000;
const MAX_OBJECTIVE_LENGTH = 2_000;
const MAX_FILE_LENGTH = 1_024;
const MAX_FILES = 64;
const MAX_TODO_LENGTH = 240;
const MAX_TODOS = 32;

const turnContinuationSchema = z.object({
  sessionId: z.string().min(1),
  turnId: z.string().min(1),
  workMode: z.enum(WORK_MODES),
  userPrompt: z.string().max(MAX_PROMPT_LENGTH),
  assistantPartial: z.string().max(MAX_PARTIAL_LENGTH),
  touchedFiles: z.array(z.string().max(MAX_FILE_LENGTH)).max(MAX_FILES),
  todosSummary: z.array(z.string().max(MAX_TODO_LENGTH)).max(MAX_TODOS),
  goalObjective: z.string().max(MAX_OBJECTIVE_LENGTH).nullable(),
  reason: z.enum(['explicit_restart', 'shutdown', 'crash']),
  autoResume: z.boolean(),
  interrupted: z.boolean(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
}).strict();

export function turnContinuationKey(sessionId: string): string {
  return `session:turnCheckpoint:${sessionId}`;
}

function safeText(text: string, limit: number): string {
  return redactSensitiveText(unwrapAllComposerChips(text), { redactEnvAssignments: true })
    .text
    .trim()
    .slice(0, limit);
}

function readRawCheckpoint(storage: StoragePort, sessionId: string): TurnContinuationCheckpoint | null {
  const parsed = turnContinuationSchema.safeParse(storage.getAppState?.(turnContinuationKey(sessionId)));
  return parsed.success && parsed.data.sessionId === sessionId ? parsed.data : null;
}

function readTouchedFiles(storage: StoragePort, sessionId: string, turnId: string): string[] {
  const changes = storage.listFileChanges(sessionId, turnId);
  const paths = changes.flatMap(({ path, previousPath }) => (previousPath ? [previousPath, path] : [path]));
  return [...new Set(paths.map((item) => safeText(item, MAX_FILE_LENGTH)).filter(Boolean))].slice(-MAX_FILES);
}

function readTodosSummary(storage: StoragePort, sessionId: string): string[] {
  return storage
    .listTodos(sessionId)
    .filter((item) => item.status !== 'completed')
    .slice(0, MAX_TODOS)
    .flatMap((item) => {
      const prefix = item.status === 'in_progress' ? '[进行中] ' : '[待办] ';
      const text = safeText(item.content, MAX_TODO_LENGTH - prefix.length);
      return text ? [prefix + text] : [];
    });
}

function readAssistantPartial(storage: StoragePort, sessionId: string, turnId: string): string {
  const content = storage
    .listMessages(sessionId, turnId)
    .filter((message) => message.role === 'assistant' && message.content.trim().length > 0)
    .at(-1)?.content ?? '';
  return safeText(content, MAX_PARTIAL_LENGTH);
}

function extractOriginalUserPrompt(
  storage: StoragePort,
  sessionId: string,
  turnText: string,
  internal: boolean,
  goalObjective: string | null,
): string {
  if (!internal) {
    const cleaned = safeText(turnText, MAX_PROMPT_LENGTH);
    if (cleaned) return cleaned;
  }
  const messages = storage.listMessages(sessionId);
  for (let idx = messages.length - 1; idx >= 0; idx -= 1) {
    const message = messages[idx];
    if (message?.role === 'user' && message.visibility !== 'internal' && message.content.trim().length > 0) {
      const cleaned = safeText(message.content, MAX_PROMPT_LENGTH);
      if (cleaned) return cleaned;
    }
  }
  if (goalObjective) {
    const cleaned = safeText(goalObjective, MAX_PROMPT_LENGTH);
    if (cleaned) return cleaned;
  }
  return safeText(turnText, MAX_PROMPT_LENGTH);
}

function enrichCheckpoint(
  storage: StoragePort,
  checkpoint: TurnContinuationCheckpoint,
): TurnContinuationCheckpoint {
  const partial = readAssistantPartial(storage, checkpoint.sessionId, checkpoint.turnId) || checkpoint.assistantPartial;
  const touchedFiles = [
    ...new Set([
      ...checkpoint.touchedFiles,
      ...readTouchedFiles(storage, checkpoint.sessionId, checkpoint.turnId),
    ]),
  ]
    .filter(Boolean)
    .slice(-MAX_FILES);
  const todosSummary = readTodosSummary(storage, checkpoint.sessionId);
  return {
    ...checkpoint,
    assistantPartial: partial,
    touchedFiles,
    todosSummary,
  };
}

/**
 * 轮次启动时在租约事务内写入中断接续断点（覆盖 Chat / Plan / Goal 全模式）。
 * 若进程突然崩溃，重启后即可据此精确呈现恢复条；正常完成/主动停止/失败时会清除。
 */
export function saveTurnContinuationStartInTx(
  state: SessionRuntimeState,
  input: {
    session: Session;
    turnId: string;
    text: string;
    internal: boolean;
    planForTurn?: boolean;
    goalObjective: string | null;
  },
): void {
  if (!state.storage.setAppState) return;
  if (input.session.kind !== 'main' || input.session.deletedAt !== null) return;
  const now = state.clock.nowIso();
  const safeObjective = input.goalObjective ? safeText(input.goalObjective, MAX_OBJECTIVE_LENGTH) || null : null;
  const checkpoint: TurnContinuationCheckpoint = {
    sessionId: input.session.id,
    turnId: input.turnId,
    workMode: input.planForTurn ? 'plan' : input.session.workMode,
    userPrompt: extractOriginalUserPrompt(
      state.storage,
      input.session.id,
      input.text,
      input.internal,
      safeObjective,
    ),
    assistantPartial: '',
    touchedFiles: [],
    todosSummary: readTodosSummary(state.storage, input.session.id),
    goalObjective: safeObjective,
    reason: 'crash',
    autoResume: false,
    interrupted: true,
    createdAt: now,
    updatedAt: now,
  };
  state.storage.setAppState(turnContinuationKey(input.session.id), checkpoint);
}

/** 正常完成、用户主动停止、轮次失败或永久删除时在事务内清除接续断点。 */
export function clearTurnContinuationInTx(state: SessionRuntimeState, sessionId: string): void {
  if (!state.storage.setAppState) return;
  if (state.storage.getAppState?.(turnContinuationKey(sessionId)) != null) {
    state.storage.setAppState(turnContinuationKey(sessionId), null);
  }
}

/** 宿主关闭或显式「重启并接续」时同步写回最终断点摘要。 */
export function markTurnContinuationOnShutdown(
  storage: StoragePort,
  sessionId: string,
  turnId: string,
  endedAt: string,
  options?: {
    explicitRestart?: boolean;
    pausedGoalObjective?: string | null;
  },
): void {
  if (!storage.setAppState) return;
  const session = storage.getSession(sessionId);
  if (!session || session.kind !== 'main' || session.deletedAt !== null || session.archivedAt !== null) return;

  const existing = readRawCheckpoint(storage, sessionId);
  const reason: TurnContinuationReason = options?.explicitRestart ? 'explicit_restart' : 'shutdown';
  const goalObjective = options?.pausedGoalObjective
    ? safeText(options.pausedGoalObjective, MAX_OBJECTIVE_LENGTH) || null
    : existing?.goalObjective ?? null;

  const base: TurnContinuationCheckpoint =
    existing && existing.turnId === turnId
      ? {
          ...existing,
          goalObjective,
          reason,
          autoResume: options?.explicitRestart === true,
          interrupted: true,
          updatedAt: endedAt,
        }
      : {
          sessionId,
          turnId,
          workMode: session.workMode,
          userPrompt: extractOriginalUserPrompt(storage, sessionId, '', true, goalObjective),
          assistantPartial: '',
          touchedFiles: [],
          todosSummary: [],
          goalObjective,
          reason,
          autoResume: options?.explicitRestart === true,
          interrupted: true,
          createdAt: endedAt,
          updatedAt: endedAt,
        };

  storage.setAppState(turnContinuationKey(sessionId), enrichCheckpoint(storage, base));
}

function readValidTurnContinuation(
  state: SessionRuntimeState,
  session: Session,
): TurnContinuationCheckpoint | null {
  if (session.kind !== 'main' || session.deletedAt !== null || session.archivedAt !== null) return null;
  if (
    state.activeRuns.has(session.id) ||
    state.startingQueuedMessages.has(session.id) ||
    state.goalAttempts.has(session.id)
  ) {
    return null;
  }
  const checkpoint = readRawCheckpoint(state.storage, session.id);
  if (!checkpoint?.interrupted) return null;

  const lease = state.storage.getSessionLease(session.id);
  if (lease && lease.expiresAt > state.clock.nowIso()) return null;

  const lastTurn = state.storage.listTurns(session.id).findLast((turn) => !turn.id.startsWith('manual_'));
  if (!lastTurn || lastTurn.id !== checkpoint.turnId) return null;
  // 真实完成 / 用户停止 / 常规失败在 turn-execution 事务内均已清除断点；
  // 唯独进程硬崩溃后 recoverStaleSessionRuns 会将残留轮次置为 failed，因此此处仅排除 completed。
  if (lastTurn.status === 'completed' ||
    (lastTurn.status === 'failed' && lastTurn.error?.detail !== 'CRASH_RECOVERY') ||
    (lastTurn.status === 'stopped' && checkpoint.reason === 'crash')) return null;

  return enrichCheckpoint(state.storage, checkpoint);
}

/** 列出全部仍有效、可接续的中断轮次（按最近更新时间倒序）。 */
export function listTurnContinuations(state: SessionRuntimeState): TurnContinuationCheckpoint[] {
  return state.storage
    .listAllSessions()
    .flatMap((session) => readValidTurnContinuation(state, session) ?? [])
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
}

/** 构建接续提示词：汇总原始任务、已产出进展、改动文件与未完待办，继续原模式执行。 */
export function buildTurnContinuationPrompt(checkpoint: TurnContinuationCheckpoint): string {
  const modeLabel: Record<WorkMode, string> = {
    chat: '普通对话模式',
    plan: '计划模式（仅调研与完善计划，严禁直接写盘或执行命令）',
    goal: '持续目标模式',
  };
  const lines: string[] = [
    '[系统接续] 上一轮任务在应用重启或中断时尚未完成，请从中断处继续推进，不要重复已完成的工作。',
    `- 当前模式：${modeLabel[checkpoint.workMode]}`,
  ];
  if (checkpoint.goalObjective) {
    lines.push(`- 当前目标：${checkpoint.goalObjective}`);
  }
  if (checkpoint.userPrompt) {
    lines.push(`- 原始需求：${checkpoint.userPrompt}`);
  }
  if (checkpoint.assistantPartial) {
    lines.push(`- 中断前已输出进展：${checkpoint.assistantPartial}`);
  }
  if (checkpoint.touchedFiles.length > 0) {
    lines.push(`- 中断前已改动文件：${checkpoint.touchedFiles.join('、')}`);
  }
  if (checkpoint.todosSummary.length > 0) {
    lines.push(`- 未完成待办：\n  ${checkpoint.todosSummary.join('\n  ')}`);
  }
  lines.push('请先核对现场状态再继续完成剩余步骤；仍须遵守当前工作模式与权限审批规则。');
  return lines.join('\n');
}

type StartContinuation = (
  input: SendMessageInput,
  checkpoint: TurnContinuationCheckpoint,
  onAccepted: () => void,
) => Promise<unknown>;

const pendingResumes = new WeakMap<SessionRuntimeState, Set<string>>();

export async function resumeTurnContinuation(
  state: SessionRuntimeState,
  sessionId: string,
  startTurn: StartContinuation,
): Promise<TurnContinuationCheckpoint | null> {
  let pending = pendingResumes.get(state);
  if (!pending) {
    pending = new Set<string>();
    pendingResumes.set(state, pending);
  }
  if (pending.has(sessionId)) return null;
  if (state.providerPort.name === 'unsupported') {
    throw unsupported('模型对话发送（尚未注入真实 ProviderPort 实现，无法接续任务）');
  }

  const session = state.storage.getSession(sessionId);
  const checkpoint = session && readValidTurnContinuation(state, session);
  if (!checkpoint) return null;

  pending.add(sessionId);
  return new Promise((resolve, reject) => {
    void startTurn({
      sessionId,
      text: buildTurnContinuationPrompt(checkpoint),
      internal: true,
      requestId: `${TURN_CONTINUATION_REQUEST_PREFIX}${checkpoint.turnId}`,
      ...(checkpoint.workMode === 'plan' ? { planForTurn: true } : {}),
    }, checkpoint, () => {
      pending.delete(sessionId);
      resolve(checkpoint);
    }).then(() => {
      pending.delete(sessionId);
      resolve(null);
    }, (error: unknown) => {
      pending.delete(sessionId);
      reject(error);
    });
  });
}

/** 在建轮事务里处理旧接续记录。 */
export function acceptTurnContinuationInTx(
  state: SessionRuntimeState,
  session: Session,
  expected: TurnContinuationCheckpoint,
): SessionGoal | null {
  const checkpoint = readRawCheckpoint(state.storage, session.id);
  if (!checkpoint?.interrupted || checkpoint.turnId !== expected.turnId ||
    state.storage.listTurns(session.id).findLast((turn) => !turn.id.startsWith('manual_'))?.id !== expected.turnId ||
    session.archivedAt !== null) {
    throw validationError('接续任务已变化，请重新打开会话');
  }
  if (checkpoint.workMode !== 'plan' && session.workMode !== checkpoint.workMode) {
    throw validationError('会话工作模式已改变，请切回上一轮模式后继续');
  }
  markGoalCheckpointHandledInTx(state, session.id);
  if (checkpoint.workMode !== 'goal' || !checkpoint.goalObjective || session.workMode !== 'goal') return null;
  const goal = state.storage.getSessionGoal(session.id);
  if (goal?.status !== 'paused' || goal.blockedReason !== '应用已退出，目标续跑已暂停。' ||
    safeText(goal.objective, MAX_OBJECTIVE_LENGTH) !== checkpoint.goalObjective) return null;
  return state.storage.setSessionGoal(session.id, {
    objective: goal.objective,
    status: 'active',
    continuation: true,
    blockedReason: null,
  });
}

/** 忽略某会话的中断接续断点（同时清理旧 GoalCheckpoint，避免重复弹窗）。 */
export function dismissTurnContinuation(state: SessionRuntimeState, sessionId: string): void {
  const session = state.storage.getSession(sessionId);
  if (!session) return;
  state.storage.withUncontestedTurnWrite(sessionId, null, () => {
    const existing = readRawCheckpoint(state.storage, sessionId);
    if (existing?.interrupted) {
      state.storage.setAppState?.(turnContinuationKey(sessionId), {
        ...existing,
        interrupted: false,
        autoResume: false,
        updatedAt: state.clock.nowIso(),
      });
    }
    markGoalCheckpointHandledInTx(state, sessionId);
  });
}
