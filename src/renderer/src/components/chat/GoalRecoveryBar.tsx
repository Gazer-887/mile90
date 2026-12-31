import { useEffect, useRef, useState } from 'react';
import type { GoalCountdown, GoalCountdownInput } from '@shared/contracts';
import { getBridgeOrNull } from '@renderer/services/host-bridge';
import { t } from '@shared/i18n/index.js';
import { useI18n } from '@renderer/i18n';
import { Button } from '@renderer/components/ui/Button';
import type { useGoalRecovery } from '@renderer/hooks/useGoalRecovery';
import {
  TURN_CONTINUATION_COUNTDOWN_MS,
  type useTurnContinuation,
} from '@renderer/hooks/useTurnContinuation';

export function TurnRecoveryBar({
  state,
  act,
  cancelCountdown,
}: ReturnType<typeof useTurnContinuation>) {
  useI18n();
  if (!state || state.kind !== 'ready') return null;

  const { checkpoint, countdownRemainingMs, countdownPausedByTyping, countdownCanceled, action, error } = state;
  const summary =
    checkpoint.goalObjective?.trim() ||
    checkpoint.userPrompt.trim() ||
    checkpoint.assistantPartial.trim();
  const isCounting = countdownRemainingMs !== null && !action;
  const seconds = isCounting ? Math.max(1, Math.ceil(countdownRemainingMs / 1000)) : 0;

  const description = isCounting
    ? t('chat.turnRecoveryAutoCountdown', { seconds, summary })
    : countdownPausedByTyping
      ? t('chat.turnRecoveryPausedByTyping', { summary })
      : countdownCanceled
        ? t('chat.turnRecoveryCountdownCanceled', { summary })
        : t('chat.turnRecoveryInterrupted', { summary });
  const message = error ?? description;
  const modeBadge =
    checkpoint.workMode === 'plan'
      ? t('chat.turnRecoveryModePlan')
      : checkpoint.workMode === 'goal'
        ? t('chat.turnRecoveryModeGoal')
        : null;

  return (
    <div
      data-testid="turn-recovery-bar"
      data-auto-resume={isCounting ? 'true' : 'false'}
      data-recovery-reason={checkpoint.reason}
      className="relative flex shrink-0 items-center gap-2 overflow-hidden border-b border-[var(--border-hairline)] bg-[var(--bg-subtle)]/70 px-3 pt-2 pb-2.5"
    >
      {!isCounting && (
        <span className="max-w-[35%] truncate text-[length:var(--fs-xs)] text-[var(--text-secondary)]"
          title={t('chat.recoveryManualRisk')}>{t('chat.recoveryManualRisk')}</span>
      )}
      {modeBadge ? (
        <span className="shrink-0 rounded-[var(--radius-tag)] border border-[var(--border-hairline)] bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--text-secondary)]">
          {modeBadge}
        </span>
      ) : null}
      <p
        className="min-w-0 flex-1 truncate text-[length:var(--fs-sm)] text-[var(--text-secondary)]"
        role="status"
        title={description}
      >
        {message}
      </p>
      <div className="flex shrink-0 items-center gap-1 whitespace-nowrap">
        {isCounting ? (
          <>
            <Button
              size="sm"
              data-testid="turn-recovery-resume"
              onClick={() => void act('resume')}
            >
              {t('chat.goalCountdownContinue')}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              data-testid="turn-recovery-cancel-countdown"
              onClick={cancelCountdown}
            >
              {t('chat.composerCancel')}
            </Button>
          </>
        ) : (
          <>
            <Button
              size="sm"
              data-testid="turn-recovery-resume"
              disabled={!!action}
              aria-busy={action === 'resume' || undefined}
              onClick={() => void act('resume')}
            >
              {action === 'resume' ? t('chat.turnRecoveryResuming') : t('chat.turnRecoveryContinue')}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              data-testid="turn-recovery-dismiss"
              disabled={!!action}
              aria-busy={action === 'dismiss' || undefined}
              onClick={() => void act('dismiss')}
            >
              {action === 'dismiss' ? t('chat.turnRecoveryDismissing') : t('chat.turnRecoveryDismiss')}
            </Button>
          </>
        )}
      </div>
      {isCounting ? (
        <span
          aria-hidden="true"
          className="absolute bottom-0 left-0 h-[2px] bg-[var(--accent)] transition-[width] duration-100 ease-linear"
          style={{
            width: `${Math.min(100, Math.max(0, (countdownRemainingMs / TURN_CONTINUATION_COUNTDOWN_MS) * 100))}%`,
          }}
        />
      ) : null}
    </div>
  );
}

export function GoalRecoveryBar({ state, act, retry }: ReturnType<typeof useGoalRecovery>) {
  useI18n();
  if (!state || state.kind === 'empty') return null;

  const description = state.kind === 'ready'
    ? t('team.interruptedGoal', { goal: state.checkpoint.summary.trim() || state.checkpoint.objective })
    : t('team.goalRecoveryUnavailable');
  const message = state.kind === 'ready' && state.error ? state.error : description;

  return (
    <div className="flex shrink-0 items-center gap-2 border-b border-[var(--border-hairline)] px-3 py-1">
      <p className="min-w-0 flex-1 truncate text-[length:var(--fs-sm)] text-[var(--text-secondary)]" role="status" title={description}>
        {message}
      </p>
      {state.kind === 'ready' ? (
        <div className="flex shrink-0 items-center gap-1 whitespace-nowrap">
          <Button size="sm" disabled={!!state.action} aria-busy={state.action === 'resume' || undefined} onClick={() => void act('resume')}>
            {state.action === 'resume' ? t('team.resumingGoal') : t('team.resumeCheckpoint')}
          </Button>
          <Button size="sm" variant="ghost" disabled={!!state.action} aria-busy={state.action === 'dismiss' || undefined} onClick={() => void act('dismiss')}>
            {state.action === 'dismiss' ? t('team.dismissingGoal') : t('team.dismissGoal')}
          </Button>
        </div>
      ) : (
        <Button size="sm" className="shrink-0 whitespace-nowrap" disabled={state.retrying} aria-busy={state.retrying || undefined} onClick={() => void retry()}>
          {state.retrying ? t('team.checkingGoal') : t('team.retry')}
        </Button>
      )}
    </div>
  );
}

export function GoalCountdownBar({ sessionId, typing }: { sessionId: string; typing: boolean }) {
  useI18n();
  const bridge = getBridgeOrNull();
  const [countdown, setCountdown] = useState<GoalCountdown | null>(null);
  const [now, setNow] = useState(Date.now);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [errorId, setErrorId] = useState<string | null>(null);
  const countdownRef = useRef<GoalCountdown | null>(null);
  const typingOwner = useRef<string | null>(null);
  const actionInFlight = useRef(false);

  useEffect(() => {
    if (!bridge?.subscribe || !bridge.controlGoalCountdown) return;
    let disposed = false;
    let receivedLiveEvent = false;
    const update = (next: GoalCountdown) => {
      if (next.status === 'closed') typingOwner.current = null;
      countdownRef.current = next.status === 'closed' ? null : next;
      setNow(Date.now());
      setCountdown(countdownRef.current);
    };
    const unsubscribe = bridge.subscribe(sessionId, event => {
      if (event.type !== 'goal.countdown') return;
      receivedLiveEvent = true;
      update(event.payload);
    });
    void bridge.getSession?.(sessionId).then(detail => {
      if (disposed || receivedLiveEvent) return;
      const event = detail?.events.findLast(item => item.type === 'goal.countdown');
      if (event?.type !== 'goal.countdown') return;
      const next = event.payload;
      if (next.status === 'counting' && next.deadlineAt && Date.parse(next.deadlineAt) > Date.now()) update(next);
    }).catch(() => undefined);
    return () => {
      disposed = true;
      const current = countdownRef.current;
      if (current && typingOwner.current === current.id) {
        void bridge.controlGoalCountdown?.({
          sessionId, countdownId: current.id, action: 'set_typing', typing: false,
        }).catch(() => undefined);
      }
      typingOwner.current = null;
      unsubscribe();
    };
  }, [bridge, sessionId]);

  const id = countdown?.id;
  const status = countdown?.status;
  useEffect(() => {
    if (!id || !status || typing === (status === 'typing')) return;
    if (!typing && typingOwner.current !== id) return;
    if (typing) typingOwner.current = id;
    let disposed = false;
    void bridge?.controlGoalCountdown?.({ sessionId, countdownId: id, action: 'set_typing', typing })
      .then(accepted => {
        if (!disposed && !accepted) setCountdown(current => current?.id === id ? null : current);
        if (!disposed && accepted) {
          if (!typing && typingOwner.current === id) typingOwner.current = null;
          setErrorId(null);
        }
      })
      .catch(() => { if (!disposed) setErrorId(id); });
    return () => { disposed = true; };
  }, [bridge, id, sessionId, status, typing]);

  useEffect(() => {
    if (status !== 'counting') return;
    const timer = window.setInterval(() => setNow(Date.now()), 100);
    return () => window.clearInterval(timer);
  }, [status, id]);

  if (!countdown) return null;
  const remaining = countdown.deadlineAt ? Math.max(0, Date.parse(countdown.deadlineAt) - now) : 3000;
  const description = status === 'typing'
    ? t('chat.goalCountdownTyping')
    : t('chat.goalCountdownSeconds', { seconds: Math.ceil(remaining / 1000) });
  const act = async (action: Extract<GoalCountdownInput['action'], 'cancel' | 'continue_now'>) => {
    if (actionInFlight.current) return;
    actionInFlight.current = true;
    setBusyId(countdown.id);
    setErrorId(null);
    try {
      const accepted = await bridge?.controlGoalCountdown?.({ sessionId, countdownId: countdown.id, action });
      if (!accepted) setCountdown(current => current?.id === countdown.id ? null : current);
    } catch {
      setErrorId(countdown.id);
    } finally {
      actionInFlight.current = false;
      setBusyId(null);
    }
  };

  return (
    <div className="relative flex flex-wrap items-center gap-x-2 gap-y-1 overflow-hidden rounded-[var(--radius-control)] border border-[color-mix(in_srgb,var(--ink-amber)_28%,transparent)] bg-[color-mix(in_srgb,var(--ink-amber)_8%,transparent)] px-2 py-1 text-[length:var(--fs-xs)] text-[var(--ink-amber)]">
      <span className="min-w-0 flex-1" role="status">{errorId === id ? t('chat.goalCountdownControlFailed') : description}</span>
      <Button size="sm" variant="ghost" disabled={busyId === id} onClick={() => void act('cancel')}>{t('chat.composerCancel')}</Button>
      <Button size="sm" disabled={busyId === id} onClick={() => void act('continue_now')}>{t('chat.goalCountdownContinue')}</Button>
      <span aria-hidden="true" className="absolute bottom-0 left-0 h-px bg-current" style={{ width: `${Math.min(100, remaining / 30)}%` }} />
    </div>
  );
}
