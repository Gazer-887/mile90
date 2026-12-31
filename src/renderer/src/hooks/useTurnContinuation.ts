import { canUseAutoResumeCountdown } from '@renderer/utils/recovery-semantics';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { SessionStatus, TurnContinuationCheckpoint } from '@shared/contracts';
import { useI18n } from '@renderer/i18n';
import { getBridgeOrNull } from '@renderer/services/host-bridge';

export const TURN_CONTINUATION_COUNTDOWN_MS = 3_000;
const manualTurnBySession = new Map<string, string>();
const countdownChanges = new EventTarget();
const manualTurnKey = (sessionId: string) => `jiushililu.ui-prefs/manual-turn-continuation:${sessionId}`;

function isManualContinuation(checkpoint: TurnContinuationCheckpoint): boolean {
  if (manualTurnBySession.get(checkpoint.sessionId) === checkpoint.turnId) return true;
  try {
    return window.localStorage.getItem(manualTurnKey(checkpoint.sessionId)) === checkpoint.turnId;
  } catch {
    return false;
  }
}

function keepContinuationManual(checkpoint: TurnContinuationCheckpoint): void {
  manualTurnBySession.set(checkpoint.sessionId, checkpoint.turnId);
  try {
    window.localStorage.setItem(manualTurnKey(checkpoint.sessionId), checkpoint.turnId);
  } catch {
    // 存储受限时仍在当前窗口内保留取消结果。
  }
  countdownChanges.dispatchEvent(new Event('change'));
}

type ContinuationAction = 'resume' | 'dismiss';

type InternalState =
  | { kind: 'empty' }
  | {
      kind: 'ready';
      checkpoint: TurnContinuationCheckpoint;
      countdownDeadlineMs: number | null;
      countdownRemainingMs: number | null;
      countdownPausedByTyping: boolean;
      countdownCanceled: boolean;
      action?: ContinuationAction;
      failedAction?: ContinuationAction;
    };

export interface TurnContinuationViewState {
  kind: 'ready';
  checkpoint: TurnContinuationCheckpoint;
  countdownRemainingMs: number | null;
  countdownPausedByTyping: boolean;
  countdownCanceled: boolean;
  action?: ContinuationAction;
  error?: string;
}

export interface UseTurnContinuationOptions {
  /** 会话最新运行状态：一旦进入 running / waitingApproval，说明已开始新轮次，立即收起旧接续条。 */
  sessionStatus?: SessionStatus | null;
  /** 会话最新轮次 id：若已有新轮次产生，立即收起指向旧轮次的接续条。 */
  latestTurnId?: string | null;
}

export function useTurnContinuation(
  sessionId: string | null,
  options?: UseTurnContinuationOptions,
) {
  const { t } = useI18n();
  const bridge = getBridgeOrNull();
  const list = bridge?.listTurnContinuations;
  const resume = bridge?.resumeTurnContinuation;
  const dismiss = bridge?.dismissTurnContinuation;
  const ensureEvents = bridge?.ensureSessionEvents;
  const sessionStatus = options?.sessionStatus ?? null;
  const latestTurnId = options?.latestTurnId ?? null;

  const scope = useMemo(() => ({ busy: false, typed: false, hasCheckpoint: false }), [sessionId, list, resume, dismiss]);
  const activeScope = useRef<typeof scope | null>(null);
  const [snapshot, setSnapshot] = useState<{ scope: typeof scope; state: InternalState }>();

  const load = useCallback(
    async (failedAction?: ContinuationAction) => {
      if (!sessionId || !list || !resume || !dismiss || activeScope.current !== scope || scope.busy) return;
      scope.busy = true;
      try {
        const checkpoints = await list();
        if (activeScope.current !== scope) return;
        const checkpoint = checkpoints.find((item) => item.sessionId === sessionId && item.interrupted);
        if (!checkpoint) {
          setSnapshot({ scope, state: { kind: 'empty' } });
          return;
        }
        scope.hasCheckpoint = true;
        if (scope.typed && checkpoint.autoResume) keepContinuationManual(checkpoint);
        const manual = isManualContinuation(checkpoint);
        const startCountdown = checkpoint.autoResume && canUseAutoResumeCountdown(checkpoint.reason) && !manual && !failedAction;
        const deadline = startCountdown ? Date.now() + TURN_CONTINUATION_COUNTDOWN_MS : null;
        setSnapshot({
          scope,
          state: {
            kind: 'ready',
            checkpoint,
            countdownDeadlineMs: deadline,
            countdownRemainingMs: startCountdown ? TURN_CONTINUATION_COUNTDOWN_MS : null,
            countdownPausedByTyping: scope.typed && checkpoint.autoResume,
            countdownCanceled: manual,
            failedAction,
          },
        });
      } catch {
        // 断点查询失败不阻断对话，保持空态即可。
        if (activeScope.current === scope) {
          setSnapshot({ scope, state: { kind: 'empty' } });
        }
      } finally {
        scope.busy = false;
      }
    },
    [sessionId, list, resume, dismiss, scope],
  );

  useLayoutEffect(() => {
    activeScope.current = scope;
    void load();
    return () => {
      activeScope.current = null;
    };
  }, [scope, load]);

  const currentState = snapshot?.scope === scope ? snapshot.state : undefined;

  const pauseForTyping = useCallback(() => {
    scope.typed = true;
    if (currentState?.kind !== 'ready' || !currentState.checkpoint.autoResume ||
      (currentState.countdownDeadlineMs === null && currentState.action !== 'resume')) return;
    setSnapshot({ scope, state: {
      ...currentState, countdownDeadlineMs: null, countdownRemainingMs: null, countdownPausedByTyping: true,
    } });
    keepContinuationManual(currentState.checkpoint);
  }, [currentState, scope]);

  // 新轮次启动或会话进入运行态时立即清掉旧接续条，不残留在活跃对话上方。
  useEffect(() => {
    if (currentState?.kind !== 'ready') return;
    const running = sessionStatus === 'running' || sessionStatus === 'waitingApproval';
    const superseded = Boolean(latestTurnId && latestTurnId !== currentState.checkpoint.turnId);
    if (running || superseded) {
      setSnapshot({ scope, state: { kind: 'empty' } });
    }
  }, [currentState, sessionStatus, latestTurnId, scope]);

  const act = useCallback(
    async (action: ContinuationAction, automatic = false) => {
      if (
        !sessionId ||
        !resume ||
        !dismiss ||
        activeScope.current !== scope ||
        scope.busy
      ) {
        return;
      }
      const current = snapshot?.scope === scope ? snapshot.state : undefined;
      if (current?.kind !== 'ready' || (automatic && isManualContinuation(current.checkpoint))) return;
      scope.busy = true;
      const { checkpoint } = current;
      setSnapshot({
        scope,
        state: {
          ...current,
          countdownDeadlineMs: null,
          countdownRemainingMs: null,
          action,
          failedAction: undefined,
        },
      });
      try {
        if (action === 'resume') {
          await ensureEvents?.(sessionId);
          if (activeScope.current !== scope) return;
          if (automatic && (scope.typed || isManualContinuation(checkpoint))) {
            setSnapshot({ scope, state: {
              ...current, countdownDeadlineMs: null, countdownRemainingMs: null,
              countdownCanceled: true, countdownPausedByTyping: scope.typed,
            } });
            return;
          }
          const accepted = await resume(sessionId);
          if (activeScope.current !== scope) return;
          if (!accepted) {
            scope.busy = false;
            await load('resume');
            return;
          }
        } else {
          await dismiss(sessionId);
        }
        if (activeScope.current === scope) {
          setSnapshot({ scope, state: { kind: 'empty' } });
        }
      } catch {
        if (activeScope.current === scope) {
          setSnapshot({
            scope,
            state: {
              kind: 'ready',
              checkpoint,
              countdownDeadlineMs: null,
              countdownRemainingMs: null,
              countdownPausedByTyping: false,
              countdownCanceled: true,
              failedAction: action,
            },
          });
        }
      } finally {
        scope.busy = false;
      }
    },
    [sessionId, resume, dismiss, ensureEvents, scope, snapshot, load],
  );

  const cancelCountdown = useCallback(() => {
    if (currentState?.kind !== 'ready') return;
    keepContinuationManual(currentState.checkpoint);
    setSnapshot((prev) => {
      if (!prev || prev.scope !== scope || prev.state.kind !== 'ready') return prev;
      return {
        scope,
        state: {
          ...prev.state,
          countdownDeadlineMs: null,
          countdownRemainingMs: null,
          countdownCanceled: true,
        },
      };
    });
  }, [currentState, scope]);

  // 3 秒可取消倒计时：归零后自动触发一次接续；任一取消/打字/切会话均立即清理定时器。
  const actRef = useRef(act);
  actRef.current = act;
  const countdownDeadlineMs =
    currentState?.kind === 'ready' && !currentState.action ? currentState.countdownDeadlineMs : null;
  const countdownCheckpoint = currentState?.kind === 'ready' ? currentState.checkpoint : null;

  useEffect(() => {
    if (countdownDeadlineMs === null || !countdownCheckpoint) return;
    const stopIfManual = () => {
      if (!isManualContinuation(countdownCheckpoint)) return false;
      setSnapshot((prev) => {
        if (!prev || prev.scope !== scope || prev.state.kind !== 'ready' || prev.state.countdownDeadlineMs === null) return prev;
        return { scope, state: { ...prev.state, countdownDeadlineMs: null, countdownRemainingMs: null, countdownCanceled: true } };
      });
      return true;
    };
    let triggered = false;
    const tick = () => {
      if (stopIfManual()) return;
      const remaining = Math.max(0, countdownDeadlineMs - Date.now());
      if (remaining <= 0) {
        if (!triggered) {
          triggered = true;
          void actRef.current('resume', true);
        }
        return;
      }
      setSnapshot((prev) => {
        if (!prev || prev.scope !== scope || prev.state.kind !== 'ready') return prev;
        if (prev.state.countdownDeadlineMs !== countdownDeadlineMs) return prev;
        return {
          scope,
          state: { ...prev.state, countdownRemainingMs: remaining },
        };
      });
    };
    tick();
    const timer = globalThis.setInterval(tick, 100);
    countdownChanges.addEventListener('change', stopIfManual);
    window.addEventListener('storage', stopIfManual);
    return () => {
      globalThis.clearInterval(timer);
      countdownChanges.removeEventListener('change', stopIfManual);
      window.removeEventListener('storage', stopIfManual);
    };
  }, [countdownDeadlineMs, scope, countdownCheckpoint]);

  const viewState: TurnContinuationViewState | { kind: 'empty' } | undefined =
    currentState?.kind === 'ready'
      ? {
          kind: 'ready',
          checkpoint: currentState.checkpoint,
          countdownRemainingMs: currentState.countdownRemainingMs,
          countdownPausedByTyping: currentState.countdownPausedByTyping,
          countdownCanceled: currentState.countdownCanceled,
          action: currentState.action,
          error: currentState.failedAction
            ? t(
                currentState.failedAction === 'resume'
                  ? 'errors.hookTurnResumeFailed'
                  : 'errors.hookTurnDismissFailed',
              )
            : undefined,
        }
      : currentState;

  return {
    state: viewState, act, cancelCountdown, pauseForTyping,
    suppressLegacyGoalRecovery: Boolean(list && (currentState === undefined || scope.hasCheckpoint)),
  };
}
