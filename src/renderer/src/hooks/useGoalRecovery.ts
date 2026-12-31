import { useI18n } from '@renderer/i18n';
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { GoalCheckpoint } from '@shared/contracts';
import { getBridgeOrNull } from '@renderer/services/host-bridge';

type RecoveryAction = 'resume' | 'dismiss';
type RecoveryState =
  | { kind: 'empty' }
  | { kind: 'loadError'; retrying: boolean }
  | { kind: 'ready'; checkpoint: GoalCheckpoint; action?: RecoveryAction; failedAction?: RecoveryAction };

export function useGoalRecovery(sessionId: string | null) {
  const { t } = useI18n();
  const bridge = getBridgeOrNull();
  const list = bridge?.listInterruptedGoals;
  const resume = bridge?.resumeGoalCheckpoint;
  const dismiss = bridge?.dismissGoalCheckpoint;
  const cancelRetry = bridge?.cancelGoalRetry;
  const ensureEvents = bridge?.ensureSessionEvents;
  const scope = useMemo(() => ({ busy: false }), [sessionId, list, resume, dismiss]);
  const activeScope = useRef<typeof scope | null>(null);
  const [snapshot, setSnapshot] = useState<{ scope: typeof scope; state: RecoveryState }>();

  const load = useCallback(async (retrying: boolean, failedAction?: RecoveryAction) => {
    if (!sessionId || !list || !resume || !dismiss || activeScope.current !== scope || scope.busy) return;
    scope.busy = true;
    if (retrying) setSnapshot({ scope, state: { kind: 'loadError', retrying: true } });
    try {
      const checkpoints = await list();
      if (activeScope.current !== scope) return;
      const checkpoint = checkpoints.find((item) => item.sessionId === sessionId && item.interrupted);
      setSnapshot({ scope, state: checkpoint ? { kind: 'ready', checkpoint, failedAction } : { kind: 'empty' } });
    } catch {
      if (activeScope.current === scope) {
        setSnapshot({ scope, state: { kind: 'loadError', retrying: false } });
      }
    } finally {
      scope.busy = false;
    }
  }, [sessionId, list, resume, dismiss, scope]);

  useLayoutEffect(() => {
    activeScope.current = scope;
    void load(false);
    return () => {
      activeScope.current = null;
      if (!sessionId || !cancelRetry) return;
      // 开发模式会立即重放挂载清理。等本次提交结束，再判断是否真的切走。
      queueMicrotask(() => {
        if (activeScope.current === scope) return;
        void cancelRetry(sessionId).catch(() => undefined);
      });
    };
  }, [sessionId, cancelRetry, scope, load]);

  const state = snapshot?.scope === scope ? snapshot.state : undefined;
  const act = async (action: RecoveryAction) => {
    if (!sessionId || !resume || !dismiss || state?.kind !== 'ready' ||
        activeScope.current !== scope || scope.busy) return;
    scope.busy = true;
    const { checkpoint } = state;
    setSnapshot({ scope, state: { kind: 'ready', checkpoint, action } });
    try {
      if (action === 'resume') {
        await ensureEvents?.(sessionId);
        if (activeScope.current !== scope) return;
        const accepted = await resume(sessionId);
        if (activeScope.current !== scope) return;
        if (!accepted) {
          scope.busy = false;
          await load(true, 'resume');
          return;
        }
      } else {
        await dismiss(sessionId);
      }
      if (activeScope.current === scope) setSnapshot({ scope, state: { kind: 'empty' } });
    } catch {
      if (activeScope.current === scope) {
        setSnapshot({ scope, state: { kind: 'ready', checkpoint, failedAction: action } });
      }
    } finally {
      scope.busy = false;
    }
  };

  const viewState = state?.kind === 'ready' ? {
    kind: state.kind,
    checkpoint: state.checkpoint,
    action: state.action,
    error: state.failedAction && t(state.failedAction === 'resume' ? 'errors.hookGoalResumeFailed' : 'errors.hookGoalDismissFailed'),
  } : state;
  return { state: viewState, act, retry: () => load(true) };
}
