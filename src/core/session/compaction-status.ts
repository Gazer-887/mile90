import type { CompactionStatus, RunEvent } from '../../shared/contracts.js';
import { readCompactHistory, readRawCompactState } from './compaction-state.js';
import { resolveShadowTarget } from './context-and-compact.js';
import { newId, type SessionRuntimeState } from './session-state.js';
import { notifySubscribers } from './subscriber-notify.js';

export function getCompactionStatus(state: SessionRuntimeState, sessionId: string): CompactionStatus {
  const persisted = readRawCompactState(state.storage, sessionId);
  const { autoCompact } = state.readSettings();
  const shadow = autoCompact.enabled && autoCompact.background ? state.compactShadows.get(sessionId) ?? null : null;
  const messages = shadow ? state.storage.listMessages(sessionId) : [];
  const throughIndex = shadow ? messages.findIndex(message => message.seq === shadow.throughSeq) : -1;
  const nextMessage = throughIndex >= 0 ? messages[throughIndex + 1] : undefined;
  const session = state.storage.getSession(sessionId);
  const currentTarget = session ? resolveShadowTarget(state, session) : null;
  const targetCurrent = shadow !== null && currentTarget !== null &&
    currentTarget.providerId === shadow.target.providerId && currentTarget.modelId === shadow.target.modelId;
  const shadowReady = shadow !== null && shadow.summary.trim() !== '' && targetCurrent &&
    shadow.baseCompactedBeforeSeq === (persisted?.compactedBeforeSeq ?? -1) &&
    throughIndex >= 0 && nextMessage !== undefined && messages[throughIndex]!.turnId !== nextMessage.turnId;
  const pruneActive = autoCompact.enabled && autoCompact.prune;
  return {
    sessionId,
    compacting: state.activeCompactions.get(sessionId) ?? null,
    history: readCompactHistory(state.storage, sessionId),
    prunedToolCount: pruneActive ? (persisted?.prunedToolCount ?? 0) : 0,
    prunedTokens: pruneActive ? (persisted?.prunedTokens ?? 0) : 0,
    shadowReady,
    shadowPending: autoCompact.enabled && autoCompact.background && state.backgroundCompactTasks.has(sessionId),
  };
}

/** 压缩状态仅用于当前进程的界面刷新，不写入持久事件表。 */
export function notifyCompactionStatus(state: SessionRuntimeState, status: CompactionStatus): void {
  const event: RunEvent<'session.compaction_changed'> = {
    id: newId('evt'), seq: 0, sessionId: status.sessionId, turnId: null, callId: null,
    owner: { kind: 'system', id: 'compact', label: null },
    type: 'session.compaction_changed', payload: status, createdAt: state.clock.nowIso(),
  };
  try {
    notifySubscribers(state, status.sessionId, [event]);
  } catch {
    // 压缩状态只是观察通知；订阅者异常不得回滚已提交的数据库事务或改变轮次结局。
  }
}

export function notifyCompactionChanged(state: SessionRuntimeState, sessionId: string): void {
  notifyCompactionStatus(state, getCompactionStatus(state, sessionId));
}
