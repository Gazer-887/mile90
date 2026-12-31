import type { CompactHistoryRecord } from '../../shared/contracts.js';
import type { StoragePort } from '../ports.js';

export const SESSION_COMPACT_KEY_PREFIX = 'session.compact.v1:';

export interface PersistedCompactState {
  trigger?: 'auto' | 'manual';
  history?: CompactHistoryRecord[];
  compactedBeforeSeq: number;
  summary: string;
  focus: string | null;
  compactedAt: string;
  droppedCount: number;
  keptCount: number;
  /** Tier 1 独立剪枝水位；与摘要游标分开，避免空摘要被当成有效压缩。 */
  prunedBeforeSeq?: number;
  prunedToolCount?: number;
  prunedTokens?: number;
  /** 产生剪枝扣减基线的真实用量记录；新用量不再折扣。 */
  prunedUsageId?: string | null;
}

const MAX_COMPACT_HISTORY = 20;

function normalizeHistory(records: readonly CompactHistoryRecord[]): CompactHistoryRecord[] {
  const unique = new Map<string, CompactHistoryRecord>();
  for (const record of records) {
    if (record?.compactedBeforeSeq >= 0 && typeof record.summary === 'string' && record.summary.trim()) {
      unique.set(record.compactedBeforeSeq + ':' + record.compactedAt, record);
    }
  }
  return [...unique.values()].sort((a, b) => a.compactedBeforeSeq - b.compactedBeforeSeq).slice(-MAX_COMPACT_HISTORY);
}

export function appendCompactHistory(existing: readonly CompactHistoryRecord[], entry: CompactHistoryRecord): CompactHistoryRecord[] {
  return normalizeHistory([...existing, entry]);
}

export function readCompactHistory(storage: StoragePort, sessionId: string): CompactHistoryRecord[] {
  const state = readCompactState(storage, sessionId);
  if (!state) return [];
  const history = Array.isArray(state.history) ? normalizeHistory(state.history) : [];
  if (history.length) return history;
  const { compactedBeforeSeq, compactedAt, summary, focus, droppedCount, keptCount } = state;
  return [{ id: 'legacy-' + compactedBeforeSeq, trigger: state.trigger ?? 'auto',
    compactedBeforeSeq, compactedAt, summary, focus, droppedCount, keptCount }];
}

export function readRawCompactState(storage: StoragePort, sessionId: string): PersistedCompactState | null {
  const state = storage.getAppState?.(`${SESSION_COMPACT_KEY_PREFIX}${sessionId}`) as PersistedCompactState | null | undefined;
  return state && typeof state.compactedBeforeSeq === 'number' && typeof state.summary === 'string' ? state : null;
}

/** 只有真实摘要才注入系统消息；Tier 1 的剪枝水位记录必须保持不可见。 */
export function readCompactState(storage: StoragePort, sessionId: string): PersistedCompactState | null {
  const state = readRawCompactState(storage, sessionId);
  return state && state.compactedBeforeSeq >= 0 && state.summary.trim() ? state : null;
}
