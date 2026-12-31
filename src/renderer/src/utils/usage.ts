import type { UsageTotals } from '@shared/contracts';

/** 用量字段普遍可空：缺失按 0 参与占比计算，展示仍由 format* 保留「—」。 */
export function toCount(value: number | null | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/** 窗口占用有明确好坏，按阈值取语义色；未知值回落中性，不谎报健康。 */
export function contextTone(ratio: number | null | undefined): string {
  if (typeof ratio !== 'number' || !Number.isFinite(ratio)) return 'var(--text-secondary)';
  if (ratio > 0.85) return 'var(--status-danger)';
  if (ratio > 0.65) return 'var(--status-warning)';
  return 'var(--status-success)';
}

/** 缓存命中高表示省钱，低只是没省到，不是异常，因此不取警告/危险色。 */
export function cacheTone(rate: number | null | undefined): string {
  return typeof rate === 'number' && Number.isFinite(rate) && rate >= 0.6
    ? 'var(--status-success)'
    : 'var(--text-secondary)';
}

export function clampRatio(ratio: number | null | undefined): number {
  return typeof ratio === 'number' && Number.isFinite(ratio) ? Math.min(1, Math.max(0, ratio)) : 0;
}

export interface UsageComposition {
  cacheRead: number;
  uncachedInput: number;
  output: number;
}

/**
 * 输入口径含缓存读取，故未命中输入 = 输入 − 缓存读取。
 * 上游偶发缓存读取大于输入（不同调用去重口径），此处夹到 0，避免负宽度分段。
 */
export function usageComposition(total: UsageTotals | null | undefined): UsageComposition {
  const cacheRead = toCount(total?.cacheReadTokens);
  return {
    cacheRead,
    uncachedInput: Math.max(0, toCount(total?.inputTokens) - cacheRead),
    output: toCount(total?.outputTokens),
  };
}

/** 各轮相对最大轮的占比，用于行底纹长度；全零时返回全零，不做除零。 */
export function turnShares(totals: Array<Pick<UsageTotals, 'inputTokens' | 'outputTokens'>>): number[] {
  const sums = totals.map((t) => toCount(t.inputTokens) + toCount(t.outputTokens));
  const max = sums.reduce((acc, v) => Math.max(acc, v), 0);
  return sums.map((v) => (max > 0 ? v / max : 0));
}
