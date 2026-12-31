import type { PendingPlanTeam, RunEvent } from '../../shared/contracts.js';
import { notFound, unsupported, validationError } from '../errors.js';
import { redactSensitiveText } from '../security/redactor.js';
import { appendEventForTx, notifySubscribers, runFencedTurnWrite } from './session-events.js';
import { newId, type SessionRuntimeState } from './session-state.js';

export interface PlanTeamApproval {
  requestId: string;
  revision: string;
}

export interface PlanTeamSnapshot {
  draft: PendingPlanTeam;
  revision: string;
}

export interface ApprovedPlanExit {
  turnId: string;
  planTeam: PlanTeamApproval | null;
  signal?: AbortSignal;
}

const keyFor = (sessionId: string) => `session:pending-plan-team:${sessionId}`;

export function readPendingPlanTeam(state: SessionRuntimeState, sessionId: string): PlanTeamSnapshot | null {
  return (state.storage.getAppState?.(keyFor(sessionId)) as PlanTeamSnapshot | null | undefined) ?? null;
}

function changeEvent(sessionId: string, turnId: string | null, draft: PendingPlanTeam | null, error?: string) {
  return {
    sessionId, turnId, callId: null,
    owner: { kind: 'main', id: null, label: null } as const,
    type: 'session.plan_team_changed' as const,
    payload: { draft, ...(error ? { error } : {}) },
  };
}

function writeDraftInTx(
  state: SessionRuntimeState, events: RunEvent[], sessionId: string,
  draft: PendingPlanTeam | null, turnId: string | null = null, error?: string,
): void {
  if (!state.storage.setAppState) throw unsupported('保存计划预选团队');
  state.storage.setAppState(keyFor(sessionId), draft ? { draft, revision: newId('plan_team') } : null);
  appendEventForTx(state, events, changeEvent(sessionId, turnId, draft, error));
}

export function clearPendingPlanTeamInTx(state: SessionRuntimeState, events: RunEvent[], sessionId: string): void {
  if (readPendingPlanTeam(state, sessionId)) writeDraftInTx(state, events, sessionId, null);
}

export function setPendingPlanTeam(
  state: SessionRuntimeState, sessionId: string, draft: PendingPlanTeam | null,
): PendingPlanTeam | null {
  const events: RunEvent[] = [];
  runFencedTurnWrite(state, sessionId, null, () => {
    const session = state.storage.getSession(sessionId);
    if (!session || session.deletedAt) throw notFound('Session', sessionId);
    if (session.kind !== 'main' || session.archivedAt || (draft && session.workMode !== 'plan')) {
      throw validationError('只能在有效主会话的计划模式中预选团队');
    }
    const previous = readPendingPlanTeam(state, sessionId)?.draft ?? null;
    if (JSON.stringify(previous) !== JSON.stringify(draft)) writeDraftInTx(state, events, sessionId, draft);
  });
  notifySubscribers(state, sessionId, events);
  return draft;
}

function safeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return redactSensitiveText(message, { redactEnvAssignments: true }).text;
}

function notifyTransientError(
  state: SessionRuntimeState, sessionId: string, turnId: string, draft: PendingPlanTeam | null, error: string,
): void {
  notifySubscribers(state, sessionId, [{
    ...changeEvent(sessionId, turnId, draft, error), id: newId('evt'), seq: 0, createdAt: state.clock.nowIso(),
  }]);
}

export async function settlePendingPlanTeam(
  state: SessionRuntimeState, sessionId: string, turnId: string,
  approval: PlanTeamApproval | null, signal?: AbortSignal,
): Promise<boolean> {
  let stored: PlanTeamSnapshot | null;
  try {
    stored = readPendingPlanTeam(state, sessionId);
    const session = state.storage.getSession(sessionId);
    if (!stored || !session || session.workMode === 'plan') return false;
  } catch (cause) {
    notifyTransientError(state, sessionId, turnId, null, safeError(cause));
    return false;
  }

  let ready = false;
  let error: string | undefined;
  const assertCurrent = () => {
    signal?.throwIfAborted();
    runFencedTurnWrite(state, sessionId, turnId, () => {
      const latest = state.storage.getSession(sessionId);
      if (!latest || latest.deletedAt || latest.archivedAt || latest.workMode === 'plan' ||
        readPendingPlanTeam(state, sessionId)?.revision !== stored.revision) {
        throw validationError('团队预选已撤销或会话状态已改变');
      }
    });
  };
  if (!signal?.aborted && approval?.requestId === stored.draft.requestId && approval.revision === stored.revision) {
    try {
      const assemble = state.teamHooks?.assemblePlanTeam;
      if (!assemble) throw unsupported('启动预选团队');
      assertCurrent();
      await assemble({ ...stored.draft, sessionId }, assertCurrent);
      ready = true;
    } catch (cause) {
      error = safeError(cause);
    }
  }

  const events: RunEvent[] = [];
  try {
    runFencedTurnWrite(state, sessionId, turnId, () => {
      const current = readPendingPlanTeam(state, sessionId);
      if (current?.revision === stored.revision) {
        writeDraftInTx(state, events, sessionId, null, turnId, error);
      } else if (error) {
        appendEventForTx(state, events, changeEvent(sessionId, turnId, current?.draft ?? null, error));
      }
    });
  } catch (cause) {
    // 租约失效或存储故障时仍向当前窗口报告；不越过租约写入。
    const message = error ? `${error}。预选状态未能更新：${safeError(cause)}` : safeError(cause);
    notifyTransientError(state, sessionId, turnId, stored.draft, message);
    return ready;
  }
  notifySubscribers(state, sessionId, events);
  return ready;
}
