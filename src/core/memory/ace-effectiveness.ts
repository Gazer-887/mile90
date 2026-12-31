import { z } from 'zod';
import type {
  MemoryEffectivenessOutcome, MemoryEffectivenessRecord, MemoryEntry, Message, RecordMemoryEffectivenessInput,
} from '../../shared/contracts.js';
import { validationError } from '../errors.js';
import { contradictsSuccess, type analyzeTurnCausalEvidence } from './ace-causal.js';

export const EFFECTIVENESS_STATE_KEY = 'memory.effectiveness.v1';
export const MAX_EFFECTIVENESS_RECORDS = 2_000;
export const MAX_EFFECTIVENESS_BYTES = 900_000;
export const PROMOTION_MIN_EFFECTIVE = 2;
export const INEFFECTIVE_RECALL_THRESHOLD = 3;
const VALID_OUTCOMES = new Set<string>([
  'recalled', 'adopted', 'effective', 'harmful', 'unobserved', 'unattributable',
]);
export const ACE_RELIABILITY_MODE_KEY = 'memory.aceReliabilityMode.v1';
export type AceReliabilityMode = 'enhanced' | 'legacy';
export const SHOULD_CREDIT_MEMORY_FROM_MESSAGE_LIKE = false;

interface StateStorage {
  getAppState?(key: string): unknown;
  setAppState?(key: string, value: unknown): void;
}

export function readAceReliabilityMode(storage: Pick<StateStorage, 'getAppState'>): AceReliabilityMode {
  return storage.getAppState?.(ACE_RELIABILITY_MODE_KEY) === 'legacy' ? 'legacy' : 'enhanced';
}

type Evidence = MemoryEffectivenessRecord;

// 兼容旧版的日期和带时区时间。拒绝 Date.parse 会隐式转换的对象及被归一化的非法日期。
const timestamp = z.regexes.datetime({ offset: true });
export function validMemoryTimestamp(value: unknown): value is string {
  return typeof value === 'string' && (timestamp.test(value) || z.regexes.date.test(value)) &&
    Number.isFinite(Date.parse(value));
}
export const isProtectedEvidence = (r: Evidence) => r.harmful > 0 || r.userCorrected || r.userConfirmed;

export class MemoryEffectivenessStore {
  constructor(private readonly storage: StateStorage, private readonly now = () => new Date().toISOString()) {}

  // 读取失败与新库没有记录必须区分，不能用过滤后的残表覆盖用户决定。
  readForRecall(): Map<string, Evidence> | null {
    let raw: unknown;
    try {
      raw = this.storage.getAppState?.(EFFECTIVENESS_STATE_KEY);
    } catch {
      // 读取异常与结构损坏一样属于保护不可核实，绝不按未设置放行或触发重建覆盖。
      return null;
    }
    const records = new Map<string, Evidence>();
    if (raw === undefined) return records;
    if (!Array.isArray(raw)) return null;
    for (const r of raw as Evidence[]) {
      if (!r || typeof r.entryId !== 'string' || !r.entryId || records.has(r.entryId) ||
          !validMemoryTimestamp(r.updatedAt) ||
          (r.lastVerifiedAt != null && !validMemoryTimestamp(r.lastVerifiedAt)) ||
          (r.lastRecalledAt != null && !validMemoryTimestamp(r.lastRecalledAt)) ||
          typeof r.userConfirmed !== 'boolean' ||
          typeof r.userCorrected !== 'boolean' ||
          ![r.recalled, r.adopted, r.effective, r.harmful, r.unobserved, r.unattributable, r.learningCostTokens]
            .every(n => Number.isSafeInteger(n) && n >= 0)) return null;
      records.set(r.entryId, r);
    }
    return records;
  }

  read() {
    const records = this.readForRecall();
    if (!records) throw validationError('记忆效果记录损坏或无法读取，已暂停条目注入与整理。请保留现有数据，核对备份后恢复。');
    return records;
  }

  record(input: RecordMemoryEffectivenessInput) {
    return this.recordMany([input]).get(input.entryId);
  }

  recordMany(inputs: readonly RecordMemoryEffectivenessInput[]) {
    // 写入时重新取值，不接受召回阶段传来的旧快照。
    const records = this.read();
    const valid = inputs.filter(input => !!input?.entryId && VALID_OUTCOMES.has(input.outcome));
    if (!valid.length) return records;
    const now = this.now();
    for (const input of valid) {
      const { entryId, outcome } = input;
      const r: Evidence = { ...(records.get(entryId) ?? {
        entryId, recalled: 0, adopted: 0, effective: 0, harmful: 0, unobserved: 0, unattributable: 0,
        userConfirmed: false, userCorrected: false, lastVerifiedAt: null, lastRecalledAt: null,
        sourceSessionId: null, sourceTurnId: null, environmentFingerprint: null, learningCostTokens: 0,
      }), updatedAt: now };
      if (!Number.isSafeInteger(r[outcome] + 1)) throw validationError('记忆效果计数超限');
      r[outcome]++;
      if (outcome === 'recalled') r.lastRecalledAt = now;
      if (outcome === 'effective' || outcome === 'harmful' || input.userConfirmed) r.lastVerifiedAt = now;
      r.userConfirmed ||= input.userConfirmed === true;
      r.userCorrected ||= input.userCorrected === true;
      r.sourceSessionId = input.sourceSessionId ?? r.sourceSessionId;
      r.sourceTurnId = input.sourceTurnId ?? r.sourceTurnId;
      r.environmentFingerprint = input.environmentFingerprint ?? r.environmentFingerprint;
      const cost = input.learningCostTokens;
      r.learningCostTokens += cost !== undefined && Number.isFinite(cost) && cost > 0 ? Math.ceil(cost) : 0;
      if (!Number.isSafeInteger(r.learningCostTokens)) throw validationError('记忆效果用量超限');
      records.delete(entryId);
      records.set(entryId, r);
    }
    let bytes = Buffer.byteLength(JSON.stringify([...records.values()]), 'utf8');
    if (records.size > MAX_EFFECTIVENESS_RECORDS || bytes > MAX_EFFECTIVENESS_BYTES) {
      // 旧版单键格式保持可读。只有统计项能被裁剪，保护项自身超限时拒绝整批写入。
      const sorted = [...records.values()].filter(r => !isProtectedEvidence(r))
        .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
      for (const r of sorted) {
        if (records.size <= MAX_EFFECTIVENESS_RECORDS && bytes <= MAX_EFFECTIVENESS_BYTES) break;
        if (!records.delete(r.entryId)) continue;
        bytes -= Buffer.byteLength(JSON.stringify(r), 'utf8') + 1;
      }
    }
    if (records.size > MAX_EFFECTIVENESS_RECORDS || bytes > MAX_EFFECTIVENESS_BYTES) {
      throw validationError('记忆保护记录容量不足，修改未保存。已有保护保留，请先核对记忆记录。');
    }
    this.storage.setAppState?.(EFFECTIVENESS_STATE_KEY, [...records.values()]);
    return records;
  }
}

export function computeEffectivenessAdjustment(
  record?: Evidence, options?: { nowMs?: number; conflicted?: boolean },
): number {
  let score = options?.conflicted ? -6 : 0;
  if (!record) return score;
  score += Math.min(3, Math.max(0, record.effective - record.harmful));
  if (record.recalled >= INEFFECTIVE_RECALL_THRESHOLD && !record.effective) score -= 6;
  if (record.harmful) score -= 8;
  if (record.userCorrected) score -= 8;
  if (record.lastVerifiedAt && (options?.nowMs ?? Date.now()) - Date.parse(record.lastVerifiedAt) > 60 * 86_400_000) score -= 6;
  return score;
}

export function shouldSuppressHarmfulRecall(record?: Evidence): boolean {
  return !!record && ((record.harmful >= 2 && !record.effective) || (record.harmful > 0 && record.userCorrected));
}

export function isEffectivenessPromotionReady(
  entry: MemoryEntry, record?: Evidence, options?: { hasRevokedUpstream?: boolean },
): boolean {
  return entry.status === 'active' && (entry.layer === 'playbook' || entry.layer === 'negative') &&
    !options?.hasRevokedUpstream && record?.entryId === entry.id && record.harmful === 0 &&
    !record.userCorrected && (record.effective >= PROMOTION_MIN_EFFECTIVE || record.userConfirmed === true);
}

export function evaluateRecalledEntryOutcome(
  entry: MemoryEntry, turnMessages: readonly Message[], causalResult: ReturnType<typeof analyzeTurnCausalEvidence>,
): MemoryEffectivenessOutcome {
  // 已发生失败恢复但因果不可归因（多目标/无关成功/截断）记 unattributable（既不归功也不归罪）；无恢复过程才记 unobserved。
  if (causalResult.status === 'unattributable' && !causalResult.sharedTargets) return 'unattributable';
  if (causalResult.status !== 'verified' && causalResult.status !== 'unattributable') return 'unobserved';
  const { failedTool, verifyTool, sharedTargets } = causalResult;
  if (!failedTool || !verifyTool || !sharedTargets?.length ||
      !turnMessages.includes(failedTool) || !turnMessages.includes(verifyTool) ||
      verifyTool.role !== 'tool' || verifyTool.status !== 'completed') return 'unobserved';
  // 只匹配因果分析提取出的共同目标，避免从 stdout、聊天或点赞中推断采纳。
  const normalize = (s: string) => s.trim().toLowerCase().replaceAll('\\', '/').replace(/^\.\//, '');
  const targets = sharedTargets.map(normalize);
  const files = entry.touchedFiles.map(normalize).filter(Boolean);
  const matches = files.length
    ? files.some(file => targets.includes(file))
    : [...entry.tags, entry.triggerCondition ?? ''].some(hint => targets.includes(normalize(hint)));
  if (!matches) return 'unobserved';
  if (causalResult.status === 'unattributable') return 'unattributable';

  // 工具调用完成不保证进程成功，显式失败结果优先于消息状态。
  if (contradictsSuccess(verifyTool)) return 'unattributable';
  return 'effective';
}
