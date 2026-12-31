import { describe, expect, it } from 'vitest';
import type { UsageTotals } from '../../src/shared/contracts';
import {
  cacheTone,
  clampRatio,
  contextTone,
  toCount,
  turnShares,
  usageComposition,
} from '../../src/renderer/src/utils/usage';

const totals = (patch: Partial<UsageTotals>): UsageTotals => ({
  callCount: 0,
  inputTokens: null,
  outputTokens: null,
  cacheReadTokens: null,
  cacheWriteTokens: null,
  reasoningTokens: null,
  totalTokens: null,
  cacheHitRate: null,
  ...patch,
});

describe('用量面板：语义色阈值', () => {
  it('窗口占用按 65% / 85% 分档取健康、警告、危险', () => {
    expect(contextTone(0)).toBe('var(--status-success)');
    expect(contextTone(0.65)).toBe('var(--status-success)');
    expect(contextTone(0.6501)).toBe('var(--status-warning)');
    expect(contextTone(0.85)).toBe('var(--status-warning)');
    expect(contextTone(0.8501)).toBe('var(--status-danger)');
    expect(contextTone(1)).toBe('var(--status-danger)');
  });

  it('占用未知时回落中性，不谎报健康', () => {
    expect(contextTone(null)).toBe('var(--text-secondary)');
    expect(contextTone(undefined)).toBe('var(--text-secondary)');
    expect(contextTone(Number.NaN)).toBe('var(--text-secondary)');
    expect(contextTone(Number.POSITIVE_INFINITY)).toBe('var(--text-secondary)');
  });

  it('缓存命中只在 >=60% 时取成功色，低命中不算异常', () => {
    expect(cacheTone(0.6)).toBe('var(--status-success)');
    expect(cacheTone(0.82)).toBe('var(--status-success)');
    expect(cacheTone(0.59)).toBe('var(--text-secondary)');
    expect(cacheTone(0)).toBe('var(--text-secondary)');
    expect(cacheTone(null)).toBe('var(--text-secondary)');
    expect(cacheTone(Number.NaN)).toBe('var(--text-secondary)');
  });

  it('语义色一律走令牌，不写死具体色值（浅深主题共用）', () => {
    for (const tone of [contextTone(0.1), contextTone(0.7), contextTone(0.9), cacheTone(0.9)]) {
      expect(tone).toMatch(/^var\(--[a-z-]+\)$/);
    }
  });
});

describe('用量面板：占比与构成', () => {
  it('占用率夹到 0..1，未知按 0', () => {
    expect(clampRatio(-0.2)).toBe(0);
    expect(clampRatio(1.4)).toBe(1);
    expect(clampRatio(0.01)).toBeCloseTo(0.01);
    expect(clampRatio(null)).toBe(0);
    expect(clampRatio(Number.NaN)).toBe(0);
  });

  it('未命中输入 = 输入 − 缓存读取（输入口径含缓存）', () => {
    const c = usageComposition(totals({ inputTokens: 68117, cacheReadTokens: 55936, outputTokens: 19350 }));
    expect(c).toEqual({ cacheRead: 55936, uncachedInput: 12181, output: 19350 });
  });

  it('缓存读取大于输入时夹到 0，不产生负宽度分段', () => {
    const c = usageComposition(totals({ inputTokens: 100, cacheReadTokens: 150 }));
    expect(c.uncachedInput).toBe(0);
    expect(c.cacheRead).toBe(150);
  });

  it('字段缺失或整体为空时全部按 0，不抛错', () => {
    expect(usageComposition(undefined)).toEqual({ cacheRead: 0, uncachedInput: 0, output: 0 });
    expect(usageComposition(totals({}))).toEqual({ cacheRead: 0, uncachedInput: 0, output: 0 });
    expect(toCount(null)).toBe(0);
    expect(toCount(Number.NaN)).toBe(0);
    expect(toCount(12)).toBe(12);
  });

  it('各轮占比相对最大轮归一，最大轮为 1', () => {
    const shares = turnShares([
      { inputTokens: 100, outputTokens: 100 },
      { inputTokens: 400, outputTokens: 100 },
      { inputTokens: 50, outputTokens: 0 },
    ]);
    expect(shares[1]).toBe(1);
    expect(shares[0]).toBeCloseTo(0.4);
    expect(shares[2]).toBeCloseTo(0.1);
  });

  it('全零或空列表不做除零，返回全零', () => {
    expect(turnShares([])).toEqual([]);
    expect(turnShares([{ inputTokens: 0, outputTokens: 0 }])).toEqual([0]);
    expect(turnShares([{ inputTokens: null, outputTokens: null }])).toEqual([0]);
  });
});
