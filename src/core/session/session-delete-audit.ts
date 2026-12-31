import type { Session } from '../../shared/contracts.js';
import { unsupported } from '../errors.js';
import type { SessionRuntimeState } from './session-state.js';
import { newId } from './session-state.js';

export const SESSION_DELETE_AUDITS_STATE_KEY = 'audit:session_deletes_v1';

export const MAX_SESSION_DELETE_AUDITS = 500;

export interface SessionDeleteAuditEntry {
  id: string;
  sessionId: string;
  projectId: string | null;
  parentSessionId: string | null;
  permanent: boolean;
  decidedByProcessId: string;
  deletedAt: string;
}

function isSessionDeleteAuditEntry(raw: unknown): raw is SessionDeleteAuditEntry {
  if (!raw || typeof raw !== 'object') return false;
  const r = raw as Record<string, unknown>;
  return (
    isAuditIdentifier(r.id) &&
    isAuditIdentifier(r.sessionId) &&
    (r.projectId === null || isAuditIdentifier(r.projectId)) &&
    (r.parentSessionId === null || isAuditIdentifier(r.parentSessionId)) &&
    typeof r.permanent === 'boolean' &&
    isAuditIdentifier(r.decidedByProcessId) &&
    typeof r.deletedAt === 'string' && Number.isFinite(Date.parse(r.deletedAt))
  );
}

function isAuditIdentifier(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]+$/.test(value);
}

export function recordSessionDeleteAudit(state: SessionRuntimeState, session: Session, permanent: boolean): void {
  try {
    if (!state.storage.getAppState || !state.storage.setAppState) {
      throw unsupported('会话删除审计存储');
    }
    // 复用删除事务串行化 app_state 读改写，记录也不会随会话外键级联消失。
    const entry: SessionDeleteAuditEntry = {
      id: newId('aud'),
      sessionId: session.id,
      projectId: session.projectId ?? null,
      parentSessionId: session.parentSessionId ?? null,
      permanent,
      decidedByProcessId: state.processId,
      deletedAt: state.clock.nowIso(),
    };
    const next = [...state.service.listSessionDeleteAudits(), entry].slice(-MAX_SESSION_DELETE_AUDITS);
    state.storage.setAppState(SESSION_DELETE_AUDITS_STATE_KEY, next);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    console.error('[session-service] 记录会话删除审计失败', {
      sessionId: session.id,
      permanent,
      code: isAuditIdentifier(code) ? code : 'UNKNOWN',
    });
  }
}

/** 读取持久化的会话删除审计记录（最近 500 条，按写入顺序）。 */
export function listSessionDeleteAudits(state: SessionRuntimeState): SessionDeleteAuditEntry[] {
  const raw = state.storage.getAppState?.(SESSION_DELETE_AUDITS_STATE_KEY);
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.filter(isSessionDeleteAuditEntry).slice(-MAX_SESSION_DELETE_AUDITS).map(
    ({ id, sessionId, projectId, parentSessionId, permanent, decidedByProcessId, deletedAt }) =>
      ({ id, sessionId, projectId, parentSessionId, permanent, decidedByProcessId, deletedAt }),
  );
}
