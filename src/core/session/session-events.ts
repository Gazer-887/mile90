import { t } from '../../shared/i18n/index.js';
import { recordExecutorOutcomeInTx } from './orchestrator.js';
import type {
  ContextXrayLayer, ContextXraySnapshot, EventOwner, FileChange, Message,
  RawProviderUsageInput, RunEvent, RunEventType, SessionUsageSummary,
  SetContextBlockInput, UsageRecord,
} from '../../shared/contracts.js';
import { normalizeProviderUsage, summarizeSessionUsage } from '../../shared/usage.js';
import {
  buildContextXraySnapshot, CONTEXT_BLOCK_LIMIT, CONTEXT_BLOCKABLE_KEY,
  CONTEXT_XRAY_KEY_PREFIX, readContextBlockedKeys, readContextXraySnapshot,
  writeContextBlockedKeys, type ContextXrayPart,
} from '../context-xray.js';
import { leaseConflict, notFound, validationError } from '../errors.js';
import type { AppendRunEventInput } from '../ports.js';
import { estimateTextTokens, estimateToolTokens } from './context-and-compact.js';
import type { TurnToolDescription, RecordToolMessageInput } from './session-types.js';
import type { SessionRuntimeState } from './session-state.js';
import { newId } from './session-state.js';
import { notifySubscribers } from './subscriber-notify.js';
import { getCompactionStatus } from './compaction-status.js';

export { notifySubscribers } from './subscriber-notify.js';
export { getCompactionStatus, notifyCompactionStatus, notifyCompactionChanged } from './compaction-status.js';

/**
 * 订阅所有会话的事件（M6-5 桌面通知用）：与按会话订阅收到的事件相同（含流式增量），监听者应先按类型过滤、
 * 且不做耗时同步操作。监听者抛错被吞掉，不影响按会话订阅的监听者与事件写入。
 */
export function subscribeAll(state: SessionRuntimeState, listener: (event: RunEvent) => void): () => void {
  state.allSubscribers.add(listener);
  return () => {
    state.allSubscribers.delete(listener);
  };
}

export function subscribe(
  state: SessionRuntimeState,
  sessionId: string,
  listener: (event: RunEvent) => void,
): () => void {
  let listeners = state.subscribers.get(sessionId);
  if (!listeners) {
    listeners = new Set();
    state.subscribers.set(sessionId, listeners);
  }
  listeners.add(listener);
  return () => {
    const current = state.subscribers.get(sessionId);
    if (!current) {
      return;
    }
    current.delete(listener);
    if (current.size === 0) {
      state.subscribers.delete(sessionId);
    }
  };
}

export function listEvents(state: SessionRuntimeState, sessionId: string, afterSeq = 0): RunEvent[] {
  return state.storage.listRunEvents(sessionId, afterSeq);
}

export function appendEventForTx<K extends RunEventType>(
  state: SessionRuntimeState,
  pendingEvents: RunEvent[],
  input: Omit<AppendRunEventInput<K>, 'id' | 'createdAt'>,
): RunEvent<K> {
  const persisted = state.storage.appendRunEvent({
    ...input,
    id: newId('evt'),
    createdAt: state.clock.nowIso(),
  });
  pendingEvents.push(persisted as RunEvent);
  return persisted;
}

/**
 * 仅内存广播的流式 delta 事件（UX-15）：不落 `run_events` 表，避免逐词写盘导致库体积膨胀；
 * 崩溃恢复由低频节流的 `messages` 表 `running` 快照兜底。
 */
export function emitEphemeralDelta(
  state: SessionRuntimeState,
  input: {
    sessionId: string;
    turnId: string | null;
    callId: string | null;
    owner: EventOwner;
    payload: {
      messageId: string;
      role: 'user' | 'assistant' | 'tool' | 'system';
      contentDelta: string | null;
      reasoningDelta: string | null;
    };
  },
): void {
  const evt: RunEvent<'message.delta'> = {
    id: newId('evt'),
    seq: 0,
    sessionId: input.sessionId,
    turnId: input.turnId,
    callId: input.callId,
    owner: input.owner,
    type: 'message.delta',
    payload: input.payload,
    createdAt: state.clock.nowIso(),
  };
  notifySubscribers(state, input.sessionId, [evt]);
}

export function runFencedTurnWrite<T>(
  state: SessionRuntimeState,
  sessionId: string,
  turnId: string | null,
  fn: () => T,
): T {
  const active = state.activeRuns.get(sessionId);
  if (active) {
    if (active.leaseLostError) {
      throw active.leaseLostError;
    }
    if (turnId !== null && turnId !== active.turnId) {
      throw leaseConflict(sessionId, state.processId, state.clock.nowIso());
    }
    return state.storage.withSessionLease(sessionId, active.leaseToken, fn);
  }
  return state.storage.withUncontestedTurnWrite(sessionId, turnId, fn);
}

export function emitEvent<K extends RunEventType>(
  state: SessionRuntimeState,
  input: Omit<AppendRunEventInput<K>, 'id' | 'createdAt'>,
): RunEvent<K> {
  const pendingEvents: RunEvent[] = [];
  const persisted = runFencedTurnWrite(state, input.sessionId, input.turnId, () =>
    appendEventForTx(state, pendingEvents, input),
  );
  notifySubscribers(state, input.sessionId, pendingEvents);
  return persisted;
}

export function recordUsage(state: SessionRuntimeState, raw: RawProviderUsageInput): UsageRecord {
  const normalized = normalizeProviderUsage(raw);
  if (normalized.sessionId === null) {
    return state.storage.upsertUsageRecord(normalized);
  }
  const targetSessionId = normalized.sessionId;
  const pendingEvents: RunEvent[] = [];
  const persisted = runFencedTurnWrite(state,
    targetSessionId,
    normalized.turnId,
    () => {
      const saved = state.storage.upsertUsageRecord(normalized);
      appendEventForTx(state, pendingEvents, {
        sessionId: targetSessionId,
        turnId: saved.turnId,
        callId: saved.callId,
        owner: {
          kind: saved.role === 'auxiliary' ? 'auxiliary' : 'main',
          id: saved.callId,
          label: null,
        },
        type: 'usage.recorded',
        payload: { usage: saved },
      });
      return saved;
    },
  );
  notifySubscribers(state, targetSessionId, pendingEvents);
  return persisted;
}

/**
 * 辅助模型调用入账（如润色，UX-16）：不争抢会话轮次租约，支持有/无 sessionId；
 * 若归属某会话，同步通知订阅者刷新底栏用量汇总。
 */
export function recordAuxiliaryUsage(state: SessionRuntimeState, raw: RawProviderUsageInput): UsageRecord {
  const normalized = normalizeProviderUsage({
    ...raw,
    role: 'auxiliary',
    turnId: null,
  });
  const saved = state.storage.upsertUsageRecord(normalized);
  if (saved.sessionId !== null) {
    const targetSessionId = saved.sessionId;
    const evtInput = {
      sessionId: targetSessionId,
      turnId: null,
      callId: saved.callId,
      owner: {
        kind: 'auxiliary' as const,
        id: saved.callId,
        label: null,
      },
      type: 'usage.recorded' as const,
      payload: { usage: saved },
    };
    if (state.activeRuns.has(targetSessionId)) {
      // 会话正在跑主轮次时不争租约，直接向前端广播刷新底栏用量。
      const liveEvt: RunEvent<'usage.recorded'> = {
        id: newId('evt'),
        seq: 0,
        ...evtInput,
        createdAt: state.clock.nowIso(),
      };
      notifySubscribers(state, targetSessionId, [liveEvt]);
    } else {
      try {
        state.service.emitEvent(evtInput);
      } catch {
        // 事件写入失败不影响已入库的用量记录，退回内存广播。
        const liveEvt: RunEvent<'usage.recorded'> = {
          id: newId('evt'),
          seq: 0,
          ...evtInput,
          createdAt: state.clock.nowIso(),
        };
        notifySubscribers(state, targetSessionId, [liveEvt]);
      }
    }
  }
  return saved;
}

/**
 * 透视镜（M6-5）：记录本轮注入清单。任何异常都吞掉——透视镜是观察工具，不能让一轮对话因它失败。
 * 工具定义层在这里补：必须在 prepareTurnTools 之后取，外部服务器的工具才是本轮实际发出的那份。
 */
export function recordContextXray(
  state: SessionRuntimeState,
  input: {
    sessionId: string;
    turnId: string;
    parts: ContextXrayPart[];
    skipped: ContextXrayPart[];
    blockedKeys: string[];
    expectedLayers: ContextXrayLayer[];
    prunedToolCount?: number;
  },
): void {
  try {
    if (!state.storage.setAppState) return;
    const parts = [...input.parts];
    const tools = state.describeTurnTools?.(input.sessionId) ?? [];
    const builtin = tools.filter((tool) => !tool.serverName);
    if (builtin.length > 0) {
      parts.push({
        key: 'tools.builtin', layer: 'tools', label: t('errors.session.contextBuiltinTools', { count: builtin.length }), text: '',
        tokens: builtin.reduce((sum, tool) => sum + estimateToolTokens(tool), 0),
        lockedReason: t('errors.session.contextBuiltinToolsLocked'), settingsSection: 'tools',
      });
    }
    const byServer = new Map<string, TurnToolDescription[]>();
    for (const tool of tools) {
      if (!tool.serverName) continue;
      byServer.set(tool.serverName, [...(byServer.get(tool.serverName) ?? []), tool]);
    }
    for (const [serverName, list] of byServer) {
      parts.push({
        key: `mcp:${serverName}`, layer: 'mcp',
        label: serverName === '*' ? t('errors.session.contextExternalIndex') : t('errors.session.contextExternalServer', { server: serverName, count: list.length }), text: '',
        tokens: list.reduce((sum, tool) => sum + estimateToolTokens(tool), 0),
        lockedReason: t('errors.session.contextExternalLocked'), settingsSection: 'agents-mcp',
      });
    }
    const prunedToolCount = input.prunedToolCount ?? getCompactionStatus(state, input.sessionId).prunedToolCount;
    const snapshot = buildContextXraySnapshot({
      sessionId: input.sessionId,
      turnId: input.turnId,
      recordedAt: state.clock.nowIso(),
      prunedToolCount,
      parts,
      skipped: input.skipped,
      blockedKeys: input.blockedKeys,
      expectedLayers: input.expectedLayers,
      estimate: estimateTextTokens,
    });
    state.storage.setAppState(`${CONTEXT_XRAY_KEY_PREFIX}${input.sessionId}`, snapshot);
  } catch {
    // 透视镜记录失败不影响本轮：下次打开浮层时显示上一次成功记录的内容。
  }
}

/** 读取上一轮的透视镜快照（未发过消息时为空快照）。 */
export function getContextXray(state: SessionRuntimeState, sessionId: string): ContextXraySnapshot {
  if (!state.storage.getSession(sessionId)) throw notFound('Session', sessionId);
  return readContextXraySnapshot(state.storage, sessionId);
}

/** 本会话屏蔽 / 取消屏蔽一项注入；从下一轮起生效，不改全局设置。 */
export function setContextBlock(state: SessionRuntimeState, input: SetContextBlockInput): ContextXraySnapshot {
  if (!state.storage.getSession(input.sessionId)) throw notFound('Session', input.sessionId);
  if (!CONTEXT_BLOCKABLE_KEY.test(input.key)) throw validationError(t('errors.session.contextRequired'));
  const current = readContextBlockedKeys(state.storage, input.sessionId);
  if (input.blocked && !current.includes(input.key) && current.length >= CONTEXT_BLOCK_LIMIT) {
    throw validationError(t('errors.session.contextBlockLimit', { limit: CONTEXT_BLOCK_LIMIT }));
  }
  const next = input.blocked
    ? [...current.filter((key) => key !== input.key), input.key]
    : current.filter((key) => key !== input.key);
  writeContextBlockedKeys(state.storage, input.sessionId, next);
  return readContextXraySnapshot(state.storage, input.sessionId);
}

export function getSessionUsage(state: SessionRuntimeState, sessionId: string): SessionUsageSummary {
  if (!state.storage.getSession(sessionId)) {
    throw notFound('Session', sessionId);
  }
  const records = state.storage.listUsageRecords(sessionId);
  return summarizeSessionUsage(sessionId, records);
}

export function recordFileChange(state: SessionRuntimeState, change: FileChange): FileChange {
  const pendingEvents: RunEvent[] = [];
  const persisted = runFencedTurnWrite(state, change.sessionId, change.turnId, () => {
    const saved = state.storage.recordFileChange(change);
    appendEventForTx(state, pendingEvents, {
      sessionId: saved.sessionId,
      turnId: saved.turnId,
      callId: saved.callId,
      owner: { kind: 'main', id: null, label: null },
      type: 'file.changed',
      payload: { fileChange: saved },
    });
    return saved;
  });
  notifySubscribers(state, persisted.sessionId, pendingEvents);
  return persisted;
}

/**
 * 记录手工编辑（编辑器保存）：不参与 Agent 轮次栅栏。
 * 只校验会话存在与轮次归属，不检查活跃 run 的 turnId——手工编辑本就与当前轮次无关。
 */
export function recordManualFileChange(state: SessionRuntimeState, change: FileChange): FileChange {
  // 文件改动先独立落库，并校验会话与轮次归属。
  const saved = state.storage.recordFileChange(change);
  try {
    // 手工轮次已经结束，通知作为独立事件入库，随后发布给会话订阅者。
    const pendingEvents: RunEvent[] = [];
    appendEventForTx(state, pendingEvents, {
      sessionId: saved.sessionId,
      turnId: saved.turnId,
      callId: saved.callId,
      owner: { kind: 'main', id: null, label: null },
      type: 'file.changed',
      payload: { fileChange: saved },
    });
    notifySubscribers(state, saved.sessionId, pendingEvents);
  } catch {
    // 改动已落库，即使事件写入或投递失败，保存回执仍有效。
  }
  return saved;
}

/**
 * 记录文件内容快照引用（回滚用）。快照本身由宿主快照存储落盘，
 * 这里只把「改动 ↔ 快照」的对应关系写进库。
 */
export function recordFileSnapshot(
  state: SessionRuntimeState,
  input: {
    changeId: string;
    relPath: string;
    sizeBytes: number;
    sha256: string;
    createdAt: string;
  },
): void {
  state.storage.recordFileSnapshot?.(input);
}

export function recordToolMessage(state: SessionRuntimeState, input: RecordToolMessageInput): Message {
  const pendingEvents: RunEvent[] = [];
  const msgId = input.id ?? newId('msg');
  const owner: EventOwner = input.owner ?? {
    kind: 'main',
    id: input.toolCallId,
    label: input.toolName,
  };

  const persisted = runFencedTurnWrite(state, input.sessionId, input.turnId, () => {
    const msg = state.storage.upsertMessage({
      id: msgId,
      sessionId: input.sessionId,
      turnId: input.turnId,
      role: 'tool',
      content: input.content,
      toolCallId: input.toolCallId,
      toolName: input.toolName,
      status: input.status,
    });

    if (input.status !== 'running') {
      recordExecutorOutcomeInTx(state, input.sessionId, input.turnId, input.toolName, input.status === 'failed');
      appendEventForTx(state, pendingEvents, {
        sessionId: input.sessionId,
        turnId: input.turnId,
        callId: input.toolCallId,
        owner,
        type: 'message.completed',
        payload: { message: msg },
      });
    }

    if (input.fileChange) {
      const fc = state.storage.recordFileChange({
        id: input.fileChange.id ?? newId('fc'),
        sessionId: input.sessionId,
        turnId: input.turnId,
        callId: input.toolCallId,
        path: input.fileChange.path,
        previousPath: input.fileChange.previousPath,
        operation: input.fileChange.operation,
        addedLines: input.fileChange.addedLines,
        removedLines: input.fileChange.removedLines,
        patch: input.fileChange.patch,
        beforeHash: input.fileChange.beforeHash,
        afterHash: input.fileChange.afterHash,
        isBinary: input.fileChange.isBinary,
        createdAt: input.fileChange.createdAt ?? state.clock.nowIso(),
      });
      appendEventForTx(state, pendingEvents, {
        sessionId: input.sessionId,
        turnId: input.turnId,
        callId: input.toolCallId,
        owner,
        type: 'file.changed',
        payload: { fileChange: fc },
      });
    }

    return msg;
  });

  if (input.status === 'running') {
    emitEphemeralDelta(state, {
      sessionId: input.sessionId,
      turnId: input.turnId,
      callId: input.toolCallId,
      owner,
      payload: {
        messageId: persisted.id,
        role: 'tool',
        contentDelta: input.content,
        reasoningDelta: null,
      },
    });
  }
  notifySubscribers(state, input.sessionId, pendingEvents);
  return persisted;
}
