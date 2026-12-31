import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { GoalCheckpoint, GoalCountdown, GoalCountdownInput, GoalVerdict, RunEventPayloadMap, Session, SessionGoal } from '../../shared/contracts.js';
import type { StoragePort } from '../ports.js';
import { isCoreError } from '../errors.js';
import { isTransientProviderTransportError } from '../provider/protocol-http.js';
import { redactSensitiveText } from '../security/redactor.js';
import { type ModelRouteAttempt, readRouteGroupId } from '../provider/model-router.js';
import { resolveSessionModel } from './model-and-attachments.js';
import { unwrapAllComposerChips } from '../../shared/composer-chips.js';
import type { GoalAttempt, SessionRuntimeState } from './session-state.js';
import { newId } from './session-state.js';

const RETRY_DELAYS = [5_000, 15_000, 30_000] as const;
const COUNTDOWN_MS = 3_000;
const countdowns = new WeakMap<StoragePort, Map<string, {
  id: string;
  control(input: GoalCountdownInput): boolean;
  close(): void;
}>>();

export function controlGoalCountdown(storage: StoragePort, input: GoalCountdownInput): boolean {
  const pending = countdowns.get(storage)?.get(input.sessionId);
  return pending?.id === input.countdownId && pending.control(input);
}
const MAX_FILES = 128;
const MAX_FILE_LENGTH = 1_024;
const MAX_SUMMARY_LENGTH = 2_000;
const MAX_OBJECTIVE_LENGTH = 8_000;
const checkpointSchema = z.object({
  sessionId: z.string(),
  objective: z.string().max(MAX_OBJECTIVE_LENGTH),
  rounds: z.number().int().nonnegative(),
  lastTurnId: z.string().nullable(),
  touchedFiles: z.array(z.string().max(MAX_FILE_LENGTH)).max(MAX_FILES),
  summary: z.string().max(MAX_SUMMARY_LENGTH),
  interrupted: z.boolean(),
  updatedAt: z.string(),
}).strict();

function checkpointKey(sessionId: string): string {
  return `session:goalCheckpoint:${sessionId}`;
}

function safeText(text: string, limit: number): string {
  return redactSensitiveText(unwrapAllComposerChips(text), { redactEnvAssignments: true }).text.trim().slice(0, limit);
}

function readCheckpoint(state: SessionRuntimeState, sessionId: string): GoalCheckpoint | null {
  const parsed = checkpointSchema.safeParse(state.storage.getAppState?.(checkpointKey(sessionId)));
  return parsed.success && parsed.data.sessionId === sessionId ? parsed.data : null;
}

export function stopGoalOnShutdown(storage: StoragePort, sessionId: string, turnId: string, endedAt: string): void {
  const goal = storage.getSessionGoal(sessionId);
  if (goal?.status === 'active' && goal.continuation) {
    storage.setSessionGoal(sessionId, { objective: goal.objective, status: 'paused',
      blockedReason: '应用已退出，目标续跑已暂停。' });
  }
  const checkpoint = checkpointSchema.safeParse(storage.getAppState?.(checkpointKey(sessionId)));
  if (checkpoint.success && checkpoint.data.lastTurnId === turnId) {
    storage.setAppState?.(checkpointKey(sessionId), { ...checkpoint.data, interrupted: false, updatedAt: endedAt });
  }
}

export function clearGoalCheckpointInTx(state: SessionRuntimeState, sessionId: string): void {
  if (state.storage.getAppState?.(checkpointKey(sessionId)) != null) {
    state.storage.setAppState?.(checkpointKey(sessionId), null);
  }
}

export function markGoalCheckpointHandledInTx(state: SessionRuntimeState, sessionId: string): void {
  const checkpoint = readCheckpoint(state, sessionId);
  if (checkpoint?.interrupted) state.storage.setAppState?.(checkpointKey(sessionId), {
    ...readInterruptedProgress(state, checkpoint), interrupted: false, updatedAt: state.clock.nowIso(),
  });
}

export function getRunningGoal(state: SessionRuntimeState, session: Session): SessionGoal | null {
  if (session.deletedAt || session.workMode === 'plan') return null;
  const goal = state.storage.getSessionGoal(session.id);
  return goal?.status === 'active' && goal.continuation === true ? goal : null;
}

export const DEFAULT_GOAL_MAX_ROUNDS = 20;

export function pauseStoppedGoalInTx(state: SessionRuntimeState, session: Session, expected: SessionGoal, reason = '用户停止运行，已暂停目标续跑。'): SessionGoal | null {
  if (!isDeepStrictEqual(getRunningGoal(state, session), expected)) return null;
  return state.storage.setSessionGoal(session.id, {
    objective: expected.objective, status: 'paused', blockedReason: reason,
  });
}

export function pauseFailedGoalInTx(
  state: SessionRuntimeState, session: Session, expected: SessionGoal, reason?: string,
): SessionGoal | null {
  if (!isDeepStrictEqual(getRunningGoal(state, session), expected)) return null;
  const detail = reason?.trim() ? `（${safeText(reason, 200)}）` : '';
  return state.storage.setSessionGoal(session.id, {
    objective: expected.objective, status: 'paused', blockedReason: `本轮执行出错，已暂停目标续跑${detail}。`,
  });
}

function withTurnProgress(state: SessionRuntimeState, checkpoint: GoalCheckpoint, summary: string): GoalCheckpoint {
  if (!checkpoint.lastTurnId) return checkpoint;
  const changes = state.storage.listFileChanges(checkpoint.sessionId, checkpoint.lastTurnId);
  const paths = changes.flatMap(({ path, previousPath }) => previousPath ? [previousPath, path] : [path]);
  const files = [...checkpoint.touchedFiles, ...paths.map((path) => safeText(path, MAX_FILE_LENGTH))];
  return {
    ...checkpoint,
    touchedFiles: [...new Set(files)].filter(Boolean).slice(-MAX_FILES),
    summary: safeText(summary, MAX_SUMMARY_LENGTH) || checkpoint.summary,
  };
}

/** 调用方持有轮次事务。启动即落盘，收尾和轮次状态一并提交。 */
export function saveGoalCheckpointInTx(
  state: SessionRuntimeState, sessionId: string, goal: SessionGoal, turnId: string,
  phase: 'start' | 'finish', interrupted: boolean, summary = '',
): void {
  if (!state.storage.setAppState) return;
  const current = state.storage.getSessionGoal(sessionId);
  if (!current || current.objective !== goal.objective || current.createdAt !== goal.createdAt) return;
  const objective = safeText(goal.objective, MAX_OBJECTIVE_LENGTH);
  const saved = readCheckpoint(state, sessionId);
  const prior = saved?.objective === objective ? saved : null;
  const progress = phase === 'start' && prior?.interrupted ? readInterruptedProgress(state, prior) : prior;
  const checkpoint: GoalCheckpoint = {
    sessionId, objective, rounds: current.rounds ?? 0, lastTurnId: turnId,
    touchedFiles: progress?.touchedFiles ?? [], summary: progress?.summary ?? safeText(goal.objective, MAX_SUMMARY_LENGTH),
    interrupted: interrupted && current.status === 'active' && current.continuation === true,
    updatedAt: state.clock.nowIso(),
  };
  state.storage.setAppState(checkpointKey(sessionId), phase === 'finish'
    ? withTurnProgress(state, checkpoint, summary)
    : checkpoint);
}

function readInterruptedProgress(state: SessionRuntimeState, checkpoint: GoalCheckpoint): GoalCheckpoint {
  const summary = checkpoint.lastTurnId
    ? state.storage.listMessages(checkpoint.sessionId, checkpoint.lastTurnId)
      .filter(({ role }) => role === 'assistant').at(-1)?.content ?? ''
    : '';
  return withTurnProgress(state, checkpoint, summary);
}

function readInterruptedGoal(state: SessionRuntimeState, session: Session): GoalCheckpoint | null {
  if (state.goalRecoveryDisposed || state.activeRuns.has(session.id) || state.goalAttempts.has(session.id) ||
      state.startingQueuedMessages.has(session.id)) return null;
  const goal = getRunningGoal(state, session);
  if (!goal) return null;
  const checkpoint = readCheckpoint(state, session.id);
  if (!checkpoint?.interrupted || checkpoint.objective !== safeText(goal.objective, MAX_OBJECTIVE_LENGTH)) return null;
  const lease = state.storage.getSessionLease(session.id);
  if (lease && lease.expiresAt > state.clock.nowIso()) return null;
  if ((state.storage.listTurns(session.id).at(-1)?.id ?? null) !== checkpoint.lastTurnId) return null;
  return readInterruptedProgress(state, checkpoint);
}

export function listInterruptedGoals(state: SessionRuntimeState): GoalCheckpoint[] {
  return state.storage.listAllSessions().flatMap((session) => readInterruptedGoal(state, session) ?? [])
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
}

export function resumeGoalCheckpoint(state: SessionRuntimeState, sessionId: string): GoalCheckpoint | null {
  const session = state.storage.getSession(sessionId);
  if (!session || !readInterruptedGoal(state, session)) return null;
  state.storage.recoverStaleSessionRuns(sessionId);
  const selected = state.storage.withUncontestedTurnWrite(sessionId, null, () => {
    const current = state.storage.getSession(sessionId);
    const checkpoint = current && readInterruptedGoal(state, current);
    const goal = current && getRunningGoal(state, current);
    return checkpoint && goal ? { checkpoint, goal } : null;
  });
  if (!selected) return null;
  const { checkpoint, goal } = selected;
  startGoalAttempt(state, sessionId, goal, checkpoint.lastTurnId ?? undefined, null, checkpoint);
  return checkpoint;
}

export function dismissGoalCheckpoint(state: SessionRuntimeState, sessionId: string): void {
  const session = state.storage.getSession(sessionId);
  if (!session || !readInterruptedGoal(state, session)) return;
  state.storage.withUncontestedTurnWrite(sessionId, null, () => {
    const current = state.storage.getSession(sessionId);
    if (current && readInterruptedGoal(state, current)) markGoalCheckpointHandledInTx(state, sessionId);
  });
}

export function forgetGoalWork(state: SessionRuntimeState, sessionId: string): void {
  countdowns.get(state.storage)?.get(sessionId)?.close();
  const attempt = state.goalAttempts.get(sessionId);
  if (attempt?.timer) clearTimeout(attempt.timer);
  state.goalAttempts.delete(sessionId);
  attempt?.startingController?.abort();
  const verification = state.goalVerifications.get(sessionId);
  state.goalVerifications.delete(sessionId);
  verification?.abort();
}

export function disposeGoalRecovery(state: SessionRuntimeState): void {
  state.goalRecoveryDisposed = true;
  for (const sessionId of new Set([...state.goalAttempts.keys(), ...state.goalVerifications.keys(),
    ...(countdowns.get(state.storage)?.keys() ?? [])])) {
    forgetGoalWork(state, sessionId);
  }
}

export function cancelGoalRetry(state: SessionRuntimeState, sessionId: string): boolean {
  const pending = countdowns.get(state.storage)?.get(sessionId);
  if (pending) return pending.control({ sessionId, countdownId: pending.id, action: 'cancel' });
  const attempt = state.goalAttempts.get(sessionId);
  const failed = attempt?.turnId && state.storage.getTurn(attempt.turnId)?.status === 'failed';
  if (!attempt?.timer && !state.goalVerifications.has(sessionId) && (!attempt || (attempt.turnId && !failed))) return false;
  const goal = attempt?.goal ?? state.storage.getSessionGoal(sessionId);
  const lastTurnId = attempt ? attempt.turnId ?? attempt.lastTurnId : state.storage.listTurns(sessionId).at(-1)?.id;
  const active = state.activeRuns.get(sessionId);
  forgetGoalWork(state, sessionId);
  if (goal) {
    const reason = '已取消目标续跑，请手动继续。';
    const ownsAttempt = active && attempt &&
      (attempt.startingController === active.controller || attempt.turnId === active.turnId);
    if (ownsAttempt && !active.leaseLostError) {
      const changed = state.storage.withSessionLease(sessionId, active.leaseToken, () => {
        if (!isDeepStrictEqual(state.storage.getSessionGoal(sessionId), goal)) return undefined;
        pauseGoalInTx(state, sessionId, goal, reason);
        return readGoalSnapshot(state, sessionId);
      });
      emitGoalChanged(state, sessionId, changed);
    } else pauseCurrentGoal(state, sessionId, goal, lastTurnId, reason);
  }
  return true;
}

export function isCurrentGoalAttempt(state: SessionRuntimeState, sessionId: string, attempt: GoalAttempt): boolean {
  if (state.goalRecoveryDisposed || state.goalAttempts.get(sessionId) !== attempt ||
      state.startingQueuedMessages.has(sessionId)) return false;
  const session = state.storage.getSession(sessionId);
  return !!session && isDeepStrictEqual(getRunningGoal(state, session), attempt.goal) &&
    state.storage.listTurns(sessionId).at(-1)?.id === attempt.lastTurnId &&
    (!attempt.recovering || readCheckpoint(state, sessionId)?.interrupted === true);
}

function isRetryableGoalFailure(error: unknown): boolean {
  if (error instanceof Error && error.name === 'AbortError') return false;
  if (isCoreError(error)) {
    if (error.code !== 'PROVIDER_ERROR' || error.detail === 'stuck_loop_detected') return false;
    if (error.detail === 'network' || error.detail === 'stream_idle_timeout' ||
        error.detail === 'stream_disconnected' || /^http_(429|5\d\d)$/.test(error.detail ?? '')) return true;
    if (error.detail?.startsWith('http_')) return false;
  }
  return isTransientProviderTransportError(error);
}

function hasBlockingToolOutcome(attempt: GoalAttempt): boolean {
  return [...attempt.completedTools.values()].some(({ errorCode }) =>
    errorCode === 'APPROVAL_DENIED' || errorCode === 'APPROVAL_MISMATCH' ||
    errorCode === 'VALIDATION_ERROR' || errorCode === 'ABORTED');
}

export function shouldRetryGoalAttempt(attempt: GoalAttempt, error: unknown): boolean {
  return attempt.retry < RETRY_DELAYS.length && isRetryableGoalFailure(error) && !hasBlockingToolOutcome(attempt);
}

/**
 * 目标完成度验证的三种结果。区分「验证器不可用」和「答非结构化」，
 * 避免后者被当成普通的「未完成」而空转到轮次上限（真机 O-9）。
 */
type GoalVerification = NonNullable<SessionGoal['verification']>;
type GoalVerificationOutcome =
  | { kind: 'verdict'; state: GoalVerdict; verdict: GoalVerification }
  | { kind: 'unavailable' }
  | { kind: 'unparsable'; sample: string };

/** 解析验证器结论：只认结构化 JSON，解析不出就当作「未通过」。 */
function parseGoalVerdict(
  text: string,
): { state: GoalVerdict; passed: boolean; reason: string; nextAction: string | null } | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const match = trimmed.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[0]) as Record<string, unknown>;
    const state = parsed.state ?? (typeof parsed.passed === 'boolean' ? (parsed.passed ? 'done' : 'continue') : null);
    if (state !== 'done' && state !== 'waiting_user' && state !== 'continue') return null;
    return {
      state, passed: state === 'done',
      reason: typeof parsed.reason === 'string' ? safeText(parsed.reason, 500) : '',
      nextAction:
        typeof parsed.nextAction === 'string' && parsed.nextAction.trim()
          ? safeText(parsed.nextAction, 500)
          : null,
    };
  } catch {
    return null;
  }
}

/**
 * Goal 自动续行：目标处于 active、用户已开启 continuation、且未达 maxRounds 时，
 * 自动再跑一轮把目标往前推。达到上限或本轮失败就暂停并写 blockedReason。
 *
 * 完成判定不由模型宣布：每轮续行前跑一次完成度验证（verification），
 * 通过才把目标标 done。验证器不可用或失败一律按「未完成」继续推进，不误标完成。
 */
export function scheduleGoalContinuation(state: SessionRuntimeState, sessionId: string): void {
  if (state.goalRecoveryDisposed || state.activeRuns.has(sessionId) || state.goalAttempts.has(sessionId) ||
      countdowns.get(state.storage)?.has(sessionId)) return;
  /**
   * Goal 让位闸门（M12-1，第一道）：有待唤醒定时器时**不续行**。
   *
   * 模型刚说「我睡到 10 点再看」，Goal 立刻自动续跑一轮，就等于把闹钟白定了——
   * 而续行会抢走租约，让真正到点的唤醒撞 `LEASE_CONFLICT`。让位给唤醒。
   */
  if (state.pendingWakeups.has(sessionId) || state.sessionTimers?.getPending?.(sessionId)) return;
  const session = state.storage.getSession(sessionId);
  const goal = session && getRunningGoal(state, session);
  if (!goal) return;

  const rounds = goal.rounds ?? 0;
  const maxRounds = goal.maxRounds ?? state.readSettings().goalMaxRounds ?? DEFAULT_GOAL_MAX_ROUNDS;
  const lastTurn = state.storage.listTurns(sessionId).at(-1);
  if (rounds >= maxRounds) {
    const paused = writeCurrentGoal(state, sessionId, goal, () => {
      if (state.storage.listTurns(sessionId).at(-1)?.id !== lastTurn?.id) return undefined;
      state.storage.setSessionGoal(sessionId, {
        objective: goal.objective,
        status: 'paused',
        blockedReason: `已自动续跑 ${rounds} 轮，达到上限 ${maxRounds}；请检查进度后手动继续。`,
      });
      return readGoalSnapshot(state, sessionId);
    });
    emitGoalChanged(state, sessionId, paused);
    return;
  }

  // 验证使用的是本轮结束时的目标和历史。期间即使新轮已结束，旧结论也不能落库。
  state.goalVerifications.get(sessionId)?.abort();
  const verification = new AbortController();
  state.goalVerifications.set(sessionId, verification);
  void verifyGoalCompletion(state, sessionId, goal, verification).then((outcome) => {
    if (state.goalVerifications.get(sessionId) !== verification) return;
    state.goalVerifications.delete(sessionId);
    const verdict = outcome.kind === 'verdict' ? outcome.verdict : null;
    const outcomeWrite = writeCurrentGoal(state, sessionId, goal, () => {
      if (state.storage.listTurns(sessionId).at(-1)?.id !== lastTurn?.id) return null;
      const streakKey = `session:goalVerifierUnavailable:${sessionId}`;
      const previous = state.storage.getAppState?.(streakKey);
      const consecutive = outcome.kind === 'unavailable' && isDeepStrictEqual(previous, {
        objective: goal.objective, createdAt: goal.createdAt, rounds,
      });
      if (previous != null) state.storage.setAppState?.(streakKey, null);
      if (consecutive) {
        pauseGoalInTx(state, sessionId, goal, '目标验证连续两次不可用，已暂停自动续跑。');
        return { shouldContinue: false, snapshot: readGoalSnapshot(state, sessionId) };
      }
      if (outcome.kind === 'unparsable') {
        // 没有可用结论时停住，避免带着空建议反复续行。
        state.storage.setSessionGoal(sessionId, {
          objective: goal.objective,
          status: 'paused',
          blockedReason: `验证器没有给出可解析的结论（输出片段：${
            outcome.sample || '（空）'
          }），已暂停避免空转；请检查后手动继续。`,
          verification: {
            passed: false,
            reason: '验证器没有给出可解析的结论',
            nextAction: null,
            at: state.clock.nowIso(),
          },
        });
        return { shouldContinue: false, snapshot: readGoalSnapshot(state, sessionId) };
      }
      if (outcome.kind === 'verdict' && outcome.state !== 'continue') {
        state.storage.setSessionGoal(sessionId, {
          objective: goal.objective,
          status: outcome.state === 'done' ? 'done' : 'paused',
          blockedReason: outcome.state === 'waiting_user' ? (outcome.verdict.reason || '等待用户决定。') : null,
          verification: verdict,
        });
        // 目标验证完成后同步将 goal 工作模式退回 chat，避免输入框持续态仪表盘与边框残留。
        if (outcome.state === 'done' && state.storage.getSession(sessionId)?.workMode === 'goal') {
          state.storage.setWorkMode?.(sessionId, 'chat');
        }
        return { shouldContinue: false, snapshot: readGoalSnapshot(state, sessionId) };
      }
      return { shouldContinue: true };
    });
    if (outcomeWrite?.snapshot) emitGoalChanged(state, sessionId, outcomeWrite.snapshot);
    if (outcome.kind === 'verdict' && outcomeWrite !== undefined && outcomeWrite !== null) {
      emitGoalEvent(state, sessionId, 'goal.verified', {
        verdict: outcome.state, reason: outcome.verdict.reason, nextAction: outcome.verdict.nextAction ?? null,
      });
    }
    if (outcomeWrite?.shouldContinue) startGoalCountdown(state, sessionId, goal, lastTurn?.id, () => {
      const next = writeCurrentGoal(state, sessionId, goal, () => {
        if (state.storage.listTurns(sessionId).at(-1)?.id !== lastTurn?.id) return null;
        if (outcome.kind === 'unavailable') state.storage.setAppState?.(`session:goalVerifierUnavailable:${sessionId}`, {
          objective: goal.objective, createdAt: goal.createdAt, rounds: rounds + 1,
        });
        const updated = state.storage.setSessionGoal(sessionId, {
          objective: goal.objective, rounds: rounds + 1, blockedReason: null,
          ...(verdict ? { verification: verdict } : {}),
        });
        return updated ? { goal: updated, snapshot: readGoalSnapshot(state, sessionId) } : null;
      });
      if (next) {
        emitGoalChanged(state, sessionId, next.snapshot);
        startGoalAttempt(state, sessionId, next.goal, lastTurn?.id, verdict);
      }
    });
  }).catch(() => {
    console.warn('[goal] 保存目标续行状态失败');
  });
}

type GoalSnapshot = { goal: SessionGoal | null; workMode: Session['workMode'] };

function readGoalSnapshot(state: SessionRuntimeState, sessionId: string): GoalSnapshot {
  return {
    goal: state.storage.getSessionGoal(sessionId),
    workMode: state.storage.getSession(sessionId)?.workMode ?? 'chat',
  };
}

function emitGoalChanged(state: SessionRuntimeState, sessionId: string, snapshot: GoalSnapshot | undefined): void {
  if (snapshot) emitGoalEvent(state, sessionId, 'session.goal_changed', snapshot);
}

function emitGoalEvent<K extends 'goal.verified' | 'goal.countdown' | 'session.goal_changed'>(
  state: SessionRuntimeState, sessionId: string, type: K,
  payload: RunEventPayloadMap[K],
): void {
  try {
    state.service.emitEvent({ sessionId, turnId: null, callId: null,
      owner: { kind: 'main', id: null, label: null }, type, payload });
  } catch (error) {
    if (!isCoreError(error) || error.code !== 'LEASE_CONFLICT') throw error;
  }
}

function startGoalCountdown(
  state: SessionRuntimeState, sessionId: string, goal: SessionGoal, lastTurnId: string | undefined,
  run: () => void,
): void {
  const entries = countdowns.get(state.storage) ?? new Map();
  countdowns.set(state.storage, entries);
  const id = newId('goal_countdown');
  let timer: ReturnType<typeof setTimeout> | undefined;
  let typing = false;
  const emit = (status: GoalCountdown['status'], deadlineAt: string | null) => {
    emitGoalEvent(state, sessionId, 'goal.countdown', { id, status, deadlineAt });
  };
  const close = () => {
    clearTimeout(timer);
    entries.delete(sessionId);
    if (!state.goalRecoveryDisposed) emit('closed', null);
  };
  const launch = () => {
    try {
      close();
      run();
    } catch {
      console.warn('[goal] 启动目标续跑失败');
    }
  };
  const arm = () => {
    timer = setTimeout(launch, COUNTDOWN_MS);
    timer.unref?.();
    emit('counting', new Date(state.clock.nowMs() + COUNTDOWN_MS).toISOString());
  };
  entries.set(sessionId, { id, close, control(input: GoalCountdownInput) {
    if (input.action === 'cancel') {
      close();
      pauseCurrentGoal(state, sessionId, goal, lastTurnId, '已取消目标续跑，请手动继续。');
    } else if (input.action === 'continue_now') {
      launch();
    } else if ('typing' in input && typing !== input.typing) {
      typing = input.typing;
      if (typing) {
        clearTimeout(timer);
        emit('typing', null);
      } else arm();
    }
    return true;
  } });
  arm();
}

/** 目标没有单独 ID，比较持久化快照，其中包含创建与更新时间。 */
function writeCurrentGoal<T>(
  state: SessionRuntimeState, sessionId: string, expected: SessionGoal, write: () => T,
): T | undefined {
  if (state.goalRecoveryDisposed || state.activeRuns.has(sessionId) || state.startingQueuedMessages.has(sessionId)) return;
  /**
   * Goal 让位闸门（M12-1，第二道）：写前再查一次。
   *
   * 入口那一次只挡住「一开始就没有定时器」；从入口走到真正写库之间要跑一次完成度验证
   * （异步、可被唤醒插入），只查一次就会在验证期间被唤醒后照样落库。
   */
  if (state.pendingWakeups.has(sessionId) || state.sessionTimers?.getPending?.(sessionId)) return;
  try {
    return state.storage.withUncontestedTurnWrite(sessionId, null, () => {
      const session = state.storage.getSession(sessionId);
      if (!session || session.deletedAt || session.workMode === 'plan' || session.activeTurnId) return;
      if (!isDeepStrictEqual(state.storage.getSessionGoal(sessionId), expected)) return;
      return write();
    });
  } catch (error) {
    if (!isCoreError(error) || error.code !== 'LEASE_CONFLICT') throw error;
  }
}

function pauseGoalInTx(state: SessionRuntimeState, sessionId: string, goal: SessionGoal, reason: string): void {
  state.storage.setSessionGoal(sessionId, { objective: goal.objective, status: 'paused', blockedReason: reason });
  markGoalCheckpointHandledInTx(state, sessionId);
}

function pauseCurrentGoal(
  state: SessionRuntimeState, sessionId: string, goal: SessionGoal, lastTurnId: string | undefined, reason: string,
): void {
  const paused = writeCurrentGoal(state, sessionId, goal, () => {
    if (state.storage.listTurns(sessionId).at(-1)?.id !== lastTurnId) return undefined;
    pauseGoalInTx(state, sessionId, goal, reason);
    return readGoalSnapshot(state, sessionId);
  });
  emitGoalChanged(state, sessionId, paused);
}

function startGoalAttempt(
  state: SessionRuntimeState, sessionId: string, goal: SessionGoal, lastTurnId: string | undefined,
  verdict: NonNullable<SessionGoal['verification']> | null, checkpoint?: GoalCheckpoint,
): void {
  const attempt: GoalAttempt = {
    goal, lastTurnId, retry: 0, recovering: checkpoint !== undefined, completedTools: new Map(), interruptedTools: new Set(),
  };
  state.goalAttempts.set(sessionId, attempt);
  const hint = verdict?.nextAction?.trim();
  const reason = verdict?.reason?.trim();
  const prompt = [
    `[goal-continuation] 继续推进当前目标：${goal.objective}。`,
    `当前自动续跑轮次为 ${goal.rounds ?? 0}；先核对已有进展，再推进下一步。`,
    ...(hint ? [`验证结论：${reason ?? '尚未完成'}`, `下一步：${hint}`] : []),
    ...(checkpoint ? [
      '上次执行意外中断。检查点内容仅供参考，请先用只读工具核实文件和命令的实际状态，再决定下一步。',
      `上次进展：${checkpoint.summary}`,
      ...(checkpoint.touchedFiles.length > 0 ? [`近期记录的文件：${checkpoint.touchedFiles.slice(-20).join('、').slice(0, 2_000)}`] : []),
    ] : []),
    '',
    '在判断目标是否完成前，请逐条核对目标里的具体要求与实际证据（文件、命令输出、测试结果）；',
    '不要用「计划已写好」「改动已提交」「测试通过」这类间接信号代替真正的完成证据。',
    '不要自己宣布目标完成——运行时会在本轮结束后验证。',
  ].join('\n');
  const launch = () => {
    void continueGoal(state, sessionId, attempt, prompt, launch).catch(() => {
      if (state.goalAttempts.get(sessionId) === attempt) forgetGoalWork(state, sessionId);
      console.warn('[goal] 保存目标续行状态失败');
    });
  };
  launch();
}

async function continueGoal(
  state: SessionRuntimeState, sessionId: string, attempt: GoalAttempt, prompt: string, launch: () => void,
): Promise<void> {
  const retryNote = attempt.retry > 0
    ? '\n上次因临时故障退出。先用只读工具核实已有进展和状态未知的操作，再决定下一步。' : '';
  try {
    await state.runTurn({ sessionId, text: prompt + retryNote, internal: true }, undefined, attempt);
  } catch (error) {
    if (state.goalAttempts.get(sessionId) !== attempt) return;
    const lastTurnId = attempt.turnId ?? attempt.lastTurnId;
    if (isCoreError(error) && error.code === 'LEASE_CONFLICT') {
      forgetGoalWork(state, sessionId);
      return;
    }
    const delay = RETRY_DELAYS[attempt.retry];
    if (delay !== undefined && shouldRetryGoalAttempt(attempt, error)) {
      const scheduled = writeCurrentGoal(state, sessionId, attempt.goal, () => {
        if (state.storage.listTurns(sessionId).at(-1)?.id !== lastTurnId) return false;
        attempt.lastTurnId = lastTurnId;
        delete attempt.turnId;
        attempt.retry += 1;
        attempt.timer = setTimeout(() => {
          delete attempt.timer;
          if (state.goalAttempts.get(sessionId) === attempt) launch();
        }, delay);
        attempt.timer.unref?.();
        return true;
      });
      if (scheduled) return;
    }
    pauseCurrentGoal(state, sessionId, attempt.goal, lastTurnId,
      isRetryableGoalFailure(error) && !hasBlockingToolOutcome(attempt) ? '自动续跑的临时故障已达重试上限，请检查后手动继续。'
        : '自动续跑已暂停，请检查本轮错误后手动继续。');
  }
  if (state.goalAttempts.get(sessionId) === attempt) forgetGoalWork(state, sessionId);
}

/**
 * 完成度验证：问一次模型「目标达成了吗」，要求给结构化结论。
 *
 * 三种结果必须分开处理，不能混成「未完成」：
 * - verdict：拿到结构化结论（passed 决定收口还是续跑）；
 * - unavailable：验证器本身不可用（无 completeOnce / 无模型 / 调用失败）——
 *   调用方按「未完成」继续，绝不能因为验证失败就标完成；
 * - unparsable：调用成功但没给出可解析结论——继续跑只会空转，调用方应暂停。
 */
async function verifyGoalCompletion(
  state: SessionRuntimeState, sessionId: string, goal: SessionGoal, controller: AbortController,
): Promise<GoalVerificationOutcome> {
  const completeOnceDetailed = state.providerPort.completeOnceDetailed;
  const completeOnce = state.providerPort.completeOnce;
  if (!completeOnceDetailed && !completeOnce) return { kind: 'unavailable' };
  const session = state.storage.getSession(sessionId);
  if (!session) return { kind: 'unavailable' };

  const messages = state.storage.listMessages(sessionId);
  const conclusion = messages.findLast(m => m.role === 'assistant' && m.status === 'completed' && m.content.trim());
  const todos = state.storage.listTodos(sessionId).slice(0, 60)
    .map(item => `[${item.status}] ${safeText(item.content, 300)}`);
  const outcomes = messages.filter(m => m.role === 'tool' && (m.status === 'completed' || m.status === 'failed'));
  const evidence = outcomes.filter(m => m.status === 'failed' ||
    ['run_command', 'write_file', 'edit_file', 'delete_file', 'apply_patch'].includes(m.toolName ?? ''));
  const keyOutcomes = (evidence.length ? evidence : outcomes).slice(-8)
    .map(m => `[${m.toolName ?? 'tool'} / ${m.status}] ${safeText(m.content, 650)}`);

  const { signal } = controller;
  const timer = setTimeout(() => controller.abort(), 20_000);
  timer.unref?.();
  const clearDeadline = () => clearTimeout(timer);
  let route: ModelRouteAttempt | null = null;
  let routeTarget: ReturnType<typeof resolveSessionModel> | undefined;
  let routeSettled = false;
  signal.addEventListener('abort', clearDeadline, { once: true });
  try {
    const group = state.modelRouter.getGroup(readRouteGroupId(state.storage, sessionId));
    route = group ? state.modelRouter.start(group) : null;
    let target = route?.first ?? resolveSessionModel(state, session);
    routeTarget = target;
    if (target.providerId === 'default' || target.modelId === 'default') return { kind: 'unavailable' };
    let text: string;
    for (;;) {
      try {
        const request = {
          providerId: target.providerId,
          modelId: target.modelId,
          operation: 'verify' as const,
          sessionId,
          system:
            '你是目标完成度验证器。只回一行 JSON，字段为 state、reason、nextAction。' +
            'state 只能是 done、waiting_user 或 continue。具体要求均有证据时选 done。' +
            '助手已将清理、可选步骤或决策交给用户时选 waiting_user。仍可自主推进时选 continue，并给出下一步。',
          prompt: [`目标：${goal.objective}`, `当前待办：\n${todos.join('\n') || '（无）'}`,
            `最近助手结论：\n${safeText(conclusion?.content ?? '', 2_000) || '（无）'}`,
            `关键工具结果：\n${keyOutcomes.join('\n') || '（无）'}`].join('\n\n'),
          maxOutputTokens: 1_500,
          timeoutMs: 18_000,
          signal,
        };
        if (completeOnceDetailed) {
          const result = await completeOnceDetailed.call(state.providerPort, request);
          text = result.text;
          if (result.usage) {
            try {
              state.service.recordAuxiliaryUsage({
                ...result.usage,
                callId: newId('verify'),
                sessionId,
                turnId: null,
                role: 'auxiliary',
                providerId: target.providerId,
                modelId: target.modelId,
                status: 'completed',
                createdAt: state.clock.nowIso(),
              });
            } catch {
              // Usage accounting must not turn a successful verification into "unavailable".
            }
          }
        } else {
          text = await completeOnce!.call(state.providerPort, request);
        }
        signal.throwIfAborted();
        route?.succeed(target);
        routeSettled = true;
        break;
      } catch (err) {
        if (signal.aborted) throw err;
        const fallback = route?.fallback(target, err);
        if (!fallback) throw err;
        target = fallback.to;
        routeTarget = target;
      }
    }
    // 空响应（思考型模型把预算花在 reasoning、正文为空）属于「验证器不可用」：
    // 按未完成继续推进，但不暂停——真机 r1i 第一次跑就拿到空文本，若当 unparsable
    // 处理会让目标机制每次都停在 paused。
    const trimmed = typeof text === 'string' ? text.trim() : '';
    if (!trimmed) return { kind: 'unavailable' };
    const parsed = parseGoalVerdict(trimmed);
    if (!parsed) return { kind: 'unparsable', sample: safeText(trimmed, 120) };
    const { state: verdictState, ...verdict } = parsed;
    return { kind: 'verdict', state: verdictState, verdict: { ...verdict, at: state.clock.nowIso() } };
  } catch {
    return { kind: 'unavailable' };
  } finally {
    if (route && !routeSettled) route.cancel(routeTarget);
    clearDeadline();
    signal.removeEventListener('abort', clearDeadline);
  }
}
