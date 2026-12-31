import { afterEach, expect, test } from 'vitest';
import {
  estimateUsageCostDetails, estimateUsageCostUsd, findCatalogPricing, isSubscriptionProvider,
  parseRemotePricingSnapshot, resolveModelPricing, type PricingSnapshot,
} from '../../src/shared/model-pricing.js';
import { listProviderPresets } from '../../src/shared/provider-presets.js';
import { normalizeProviderUsage } from '../../src/shared/usage.js';
import { DEFAULT_HOST_APP_SETTINGS } from '../../src/shared/desktop.js';
import {
  exportUsageCsv, queryUsageOverview, queryUsageRequests, type UsageAnalyticsStorage,
} from '../../src/core/analytics/usage-db.js';
import { computeUsageRowCost } from '../../src/core/analytics/usage-cost.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { createRuntimeUsageCostOptions } from '../../src/host/runtime/usage-host-actions.js';
import { saveModelPricingInputSchema } from '../../src/host/ipc-schemas.js';
import { createIsolatedTestContext, type IsolatedTestContext } from './test-helpers.js';

const now = new Date('2026-12-24T17:00:00Z');
const override = {
  currency: 'USD', inputPerMillion: null, cacheHitInputPerMillion: null, outputPerMillion: null,
  updatedAt: now.toISOString(),
} as const;

test('缓存写仅计一次，缺读数时也不能把写入算作命中', () => {
  const price = findCatalogPricing('claude-sonnet-4-5');
  expect(price?.cacheWriteInputPerMillion).toBe(3.75);
  const usage = { inputTokens: 1000, cacheWriteTokens: 200 };
  for (const extra of [{ cacheReadTokens: 300 }, { uncachedInputTokens: 500 }]) {
    expect(estimateUsageCostUsd({ ...usage, ...extra }, price)).toBeCloseTo(2340 / 1e6, 10);
  }
  expect(estimateUsageCostUsd({ cacheWriteTokens: 0 }, price)).toBeNull();
  expect(estimateUsageCostUsd(usage, findCatalogPricing('gpt-5'))).toBeCloseTo(0.00125, 10);
});

test.each([['gemini-2.5-pro', 1.25], ['claude-sonnet-4-5', 3], ['claude-opus-4-5', 5]] as const)(
  '%s 严格超过阈值才切换，显式上下文优先', (id, price) => {
    const pricing = findCatalogPricing(id);
    expect(estimateUsageCostDetails({ inputTokens: 1e6, contextInputTokens: 200_000 }, pricing))
      .toMatchObject({ appliedLongContextTier: false, costUsd: price });
    const above = estimateUsageCostDetails({ inputTokens: 200_001 }, pricing);
    expect(above.appliedLongContextTier).toBe(true);
    expect(above.costUsd).toBeCloseTo(0.200001 * price * 2, 10);
  },
);

test.each(['deepseek-chat', 'deepseek-reasoner', 'deepseek-v4-pro', 'deepseek-v4-flash',
  'deepseek-flash', 'deepseek-v4.1-flash'])('%s UTC 跨日区间左闭右开', id => {
  const price = findCatalogPricing(id)!;
  for (const time of ['16:30', '00:29', '00:30', '16:29', '12:00', undefined, 'invalid']) {
    const off = time === '16:30' || time === '00:29';
    const createdAt = time && '2026-12-24T' + time + ':00Z';
    expect(estimateUsageCostDetails({ inputTokens: 1e6, createdAt }, price))
      .toMatchObject({ costUsd: price.inputPerMillion! * (off ? 0.5 : 1), appliedOffPeakDiscount: off });
  }
});

test('套餐识别为精确匹配，手动模式优先', () => {
  for (const id of ['opencode-go', 'kimi-code', 'minimax-m-plan', 'xiaomi-mimo-token-plan', 'bailian-token-plan', 'step-plan']) {
    expect(isSubscriptionProvider('local', id)).toBe(true);
    expect(isSubscriptionProvider(id + '-copy')).toBe(false);
    expect(resolveModelPricing(id, 'gpt-5')).toMatchObject({ effective: null, source: 'subscription-included' });
    expect(resolveModelPricing(id, 'gpt-5', { override: { ...override, billingMode: 'pay-as-you-go' } }))
      .toMatchObject({ source: 'catalog-match', effective: { inputPerMillion: 1.25 } });
  }
  expect(computeUsageRowCost({
    providerId: 'p', modelId: 'gpt-5', inputTokens: 100, cacheReadTokens: 50, outputTokens: 20,
    uncachedInputTokens: null, reasoningTokens: null,
  }, { pricingOverrides: { 'p::gpt-5': { ...override, billingMode: 'subscription-included' } } }))
    .toMatchObject({ billingStatus: 'subscription-included', costUsd: null, costCny: null, cacheSavingsUsd: null, cacheSavingsCny: null });
});

test('真实概览、排行、明细三桶互斥，套餐不计入金额和未知数', () => {
  const storage: UsageAnalyticsStorage = {
    getStorageMeta: () => ({ dbPath: ':memory:', dataDir: '', schemaVersion: 22, journalMode: 'memory', busyTimeoutMs: 0 }),
    listAllSessions: () => [], listUsageRecords: () => [],
    listGlobalUsageRecords: () => ['deepseek-flash', 'gpt-5', 'unknown', 'claude-sonnet-4-5'].map(modelId => ({
      id: modelId, callId: modelId, createdAt: now.toISOString(), sessionId: null, turnId: null, role: 'auxiliary',
      providerId: modelId === 'gpt-5' ? 'local' : 'p', modelId, status: 'completed', inputTokens: 1e6,
      outputTokens: 0, uncachedInputTokens: null, cacheReadTokens: null, cacheWriteTokens: 1e6, reasoningTokens: null,
      totalTokens: 1e6, cacheInclusion: null, outputDurationMs: null, totalDurationMs: null,
      contextInputTokens: 200_001, contextWindowTokens: null,
    })),
  };
  const options = createRuntimeUsageCostOptions({
    storage: { getAppState: () => null, listProviderConfigs: () => [{ id: 'local', presetId: 'kimi-code' }] },
    getSettings: () => ({}),
  } as unknown as Parameters<typeof createRuntimeUsageCostOptions>[0]);
  const filter = { range: 'all', now } as const;
  const overview = queryUsageOverview(storage, filter, options);
  expect(overview).toMatchObject({ totalCalls: 4, pricedCalls: 2, subscriptionIncludedCalls: 1, unknownPricingCalls: 1 });
  expect(overview.estimatedTotalCostUsd).toBeCloseTo(7.65);
  expect(overview.modelLeaderboard.find(r => r.modelId === 'gpt-5')).toMatchObject({
    pricedCalls: 0, subscriptionIncludedCalls: 1, unknownPricingCalls: 0, estimatedCostUsd: null,
  });
  const { items } = queryUsageRequests(storage, filter, options);
  expect(items.find(r => r.modelId === 'gpt-5')).toMatchObject({ billingStatus: 'subscription-included', estimatedCostUsd: null });
  expect(items.find(r => r.modelId === 'deepseek-flash')).toMatchObject({ appliedOffPeakDiscount: true, estimatedCostUsd: 0.15 });
  expect(items.find(r => r.modelId === 'claude-sonnet-4-5')).toMatchObject({ appliedLongContextTier: true, estimatedCostUsd: 7.5 });
});

const tier = { thresholdTokens: 100, inputPerMillion: 2, outputPerMillion: 4, cacheWriteInputPerMillion: 3 };
const discount = { multiplier: 0.75, utcStartMinute: 20, utcEndMinute: 90 };
test('快照只接受有效阶梯、缓存写与折扣', () => {
  const rates = { currency: 'USD', inputPerMillion: 1, cacheWriteInputPerMillion: 2, longContextTier: tier, offPeakDiscount: discount };
  const parse = (extra: object) => parseRemotePricingSnapshot({ entries: { m: { ...rates, ...extra } } },
    'https://rates.invalid/prices', now.toISOString());
  expect(parse({})?.entries.m).toMatchObject(rates);
  for (const extra of [{ cacheWriteInputPerMillion: -1 }, { cacheWriteInputPerMillion: Infinity },
    ...[{ thresholdTokens: -1 }, { thresholdTokens: 0.5 }, { outputPerMillion: NaN }, { constructor: {} }]
      .map(x => ({ longContextTier: { ...tier, ...x } })),
    ...[{ multiplier: 1.1 }, { multiplier: 0 }, { utcEndMinute: 20 }, { utcStartMinute: 1440 }, { utcEndMinute: 0.5 }]
      .map(x => ({ offPeakDiscount: { ...discount, ...x } }))]) expect(parse(extra)).toBeNull();
});

test('IPC 接受新字段并拒绝非法值及额外键', () => {
  const valid = (extra: object) => saveModelPricingInputSchema.safeParse({
    providerId: 'openai', modelId: 'gpt-5', override: { ...override, ...extra },
  }).success;
  expect(valid({ cacheWriteInputPerMillion: 0, billingMode: 'subscription-included' })).toBe(true);
  expect(valid({ cacheWriteInputPerMillion: null, billingMode: null })).toBe(true);
  for (const extra of [
    { cacheWriteInputPerMillion: -1 }, { cacheWriteInputPerMillion: NaN }, { cacheWriteInputPerMillion: Infinity },
    { billingMode: 'free' }, { billingMode: 'pay_as_you_go' }, { other: 1 },
  ]) expect(valid(extra)).toBe(false);
});

test('显式 0 单价不被回退吞掉，缺省缓存写回退输入价且不双计', () => {
  const price = findCatalogPricing('claude-sonnet-4-5')!;
  const zeroWrite: PricingSnapshot = { ...price, cacheWriteInputPerMillion: 0 };
  expect(estimateUsageCostUsd({
    inputTokens: 0, uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 1_000_000, outputTokens: 0,
  }, zeroWrite)).toBe(0);
  expect(estimateUsageCostUsd({
    inputTokens: 1000, uncachedInputTokens: null, cacheReadTokens: null, cacheWriteTokens: 200, outputTokens: 0,
  }, price)).toBeCloseTo((800 * 3 + 200 * 3.75) / 1e6, 12);
  expect(estimateUsageCostUsd({
    inputTokens: 1000, uncachedInputTokens: 400, cacheReadTokens: null, cacheWriteTokens: 200, outputTokens: 0,
  }, price)).toBeCloseTo((400 * 3 + (1000 - 400 - 200) * 0.3 + 200 * 3.75) / 1e6, 12);
});

test('谷时非法时间戳与直接传入的非法阶梯/折扣结构一律不生效', () => {
  const price = findCatalogPricing('deepseek-flash')!;
  for (const createdAt of ['2026-13-01T17:00:00Z', 'not-a-date', '', undefined]) {
    expect(estimateUsageCostDetails({ inputTokens: 1e6, createdAt }, price))
      .toMatchObject({ costUsd: 0.3, appliedOffPeakDiscount: false });
  }
  expect(estimateUsageCostDetails({ inputTokens: 1e6, createdAt: '2026-12-24T16:30:00Z' }, price))
    .toMatchObject({ costUsd: 0.15, appliedOffPeakDiscount: true });
  for (const offPeakDiscount of [
    { multiplier: 2, utcStartMinute: 990, utcEndMinute: 30 },
    { multiplier: 0, utcStartMinute: 990, utcEndMinute: 30 },
    { multiplier: 0.5, utcStartMinute: 1440, utcEndMinute: 30 },
    { multiplier: 0.5, utcStartMinute: 990, utcEndMinute: 990 },
  ]) {
    expect(estimateUsageCostDetails({ inputTokens: 1e6, createdAt: '2026-12-24T17:00:00Z' }, { ...price, offPeakDiscount }))
      .toMatchObject({ costUsd: 0.3, appliedOffPeakDiscount: false });
  }
  const sonnet = findCatalogPricing('claude-sonnet-4-5')!;
  const badTier = { thresholdTokens: -1, inputPerMillion: 99, outputPerMillion: 99 };
  expect(estimateUsageCostDetails({ inputTokens: 500_000 }, { ...sonnet, longContextTier: badTier }))
    .toMatchObject({ appliedLongContextTier: false, costUsd: 500_000 / 1e6 * 3 });
});

test('不可算出费用时不标记已应用阶梯或谷时，给出汇率后恢复计算', () => {
  const base: PricingSnapshot = {
    currency: 'CNY', inputPerMillion: 10, cacheHitInputPerMillion: 2, outputPerMillion: 20,
    longContextTier: { thresholdTokens: 200_000, inputPerMillion: 20, outputPerMillion: 40 },
    offPeakDiscount: { multiplier: 0.5, utcStartMinute: 0, utcEndMinute: 60 },
  };
  const usage = { inputTokens: 250_000, outputTokens: 1000, createdAt: '2026-12-24T00:15:00Z' };
  expect(estimateUsageCostDetails(usage, base, undefined)).toMatchObject({
    costUsd: null, appliedLongContextTier: false, appliedOffPeakDiscount: false,
  });
  expect(estimateUsageCostDetails(usage, base, 5)).toMatchObject({
    costUsd: 0.504, appliedLongContextTier: true, appliedOffPeakDiscount: true, discountMultiplier: 0.5,
  });
});

test('同一模型部分行单价不可算时，概览与排行榜三桶严格恒等且未定价不计入金额', () => {
  const storage: UsageAnalyticsStorage = {
    getStorageMeta: () => ({ dbPath: ':memory:', dataDir: '', schemaVersion: 22, journalMode: 'memory', busyTimeoutMs: 0 }),
    listAllSessions: () => [], listUsageRecords: () => [],
    listGlobalUsageRecords: () => [
      { id: 'ok', outputTokens: 0 }, { id: 'missing-out', outputTokens: 500 }, { id: 'sub', outputTokens: 10 },
    ].map(r => ({
      ...r, callId: r.id, createdAt: now.toISOString(), sessionId: null, turnId: null, role: 'auxiliary' as const,
      providerId: r.id === 'sub' ? 'sub-local' : 'p', modelId: 'partial-model', status: 'completed',
      inputTokens: 1000, uncachedInputTokens: null, cacheReadTokens: null, cacheWriteTokens: 0, reasoningTokens: null,
      totalTokens: 1000 + r.outputTokens, cacheInclusion: null, outputDurationMs: null, totalDurationMs: null,
      contextInputTokens: null, contextWindowTokens: null,
    })),
  };
  const options = {
    providerPresets: { 'sub-local': 'kimi-code' } as Record<string, string>,
    pricingOverrides: { 'p::partial-model': { ...override, inputPerMillion: 4, outputPerMillion: null } },
  };
  const overview = queryUsageOverview(storage, { range: 'all', now }, options);
  expect(overview).toMatchObject({ totalCalls: 3, pricedCalls: 1, subscriptionIncludedCalls: 1, unknownPricingCalls: 1 });
  expect(overview.estimatedTotalCostUsd).toBeCloseTo(0.004, 12);
  expect(overview.modelLeaderboard).toHaveLength(2);
  for (const row of overview.modelLeaderboard) {
    expect(row.pricedCalls! + row.subscriptionIncludedCalls! + row.unknownPricingCalls!).toBe(row.calls);
  }
  const partial = overview.modelLeaderboard.find(r => r.providerId === 'p')!;
  expect(partial).toMatchObject({ calls: 2, pricedCalls: 1, unknownPricingCalls: 1, subscriptionIncludedCalls: 0 });
});

test('订阅预设集合完全来自 provider-presets 真源，非订阅预设不误判，覆写回按量生效', () => {
  const all = listProviderPresets();
  const subs = all.filter(p => p.category === 'subscription');
  expect(subs.length).toBeGreaterThanOrEqual(8);
  for (const preset of subs) {
    expect(isSubscriptionProvider('custom-instance', preset.id)).toBe(true);
    expect(resolveModelPricing('custom-instance', 'gpt-5', { presetId: preset.id }).source).toBe('subscription-included');
  }
  for (const preset of all.filter(p => p.category !== 'subscription')) {
    expect(isSubscriptionProvider('custom-instance', preset.id)).toBe(false);
  }
  const metered = computeUsageRowCost({
    providerId: 'sub-local', modelId: 'custom-no-ref-model', inputTokens: 500_000, uncachedInputTokens: null,
    cacheReadTokens: null, outputTokens: 1_000_000, reasoningTokens: null,
  }, {
    providerPresets: { 'sub-local': 'kimi-code' },
    pricingOverrides: { 'sub-local::custom-no-ref-model': {
      ...override, billingMode: 'pay-as-you-go', inputPerMillion: 2, outputPerMillion: 6,
    } },
  });
  expect(metered).toMatchObject({ billingStatus: 'priced', costUsd: 7 });
});

test('宿主预设映射对 listProviderConfigs 异常与脏项容错，不受原型键干扰', () => {
  const runtimeWith = (listProviderConfigs: unknown) => ({
    storage: { getAppState: () => null, listProviderConfigs },
    getSettings: () => DEFAULT_HOST_APP_SETTINGS,
  }) as unknown as Parameters<typeof createRuntimeUsageCostOptions>[0];
  const throwing = createRuntimeUsageCostOptions(runtimeWith(() => { throw new Error('db locked'); }));
  expect(throwing.providerPresets).toBeUndefined();
  expect(() => queryUsageOverview({
    getStorageMeta: () => ({ dbPath: ':memory:', dataDir: '', schemaVersion: 22, journalMode: 'memory', busyTimeoutMs: 0 }),
    listAllSessions: () => [], listUsageRecords: () => [], listGlobalUsageRecords: () => [],
  }, { range: 'all', now }, throwing)).not.toThrow();
  const messy = createRuntimeUsageCostOptions(runtimeWith(() => [
    null, { id: '' }, { id: 42 }, { id: 'ok' },
  ]));
  expect(messy.providerPresets).toBeDefined();
  expect(Object.getPrototypeOf(messy.providerPresets)).toBeNull();
  expect(messy.providerPresets?.ok).toBeUndefined();
  const inheritedPresets = Object.create({ toString: 'kimi-code' }) as Record<string, string>;
  expect(computeUsageRowCost({
    providerId: 'toString', modelId: 'unknown-xyz', inputTokens: 100, uncachedInputTokens: null,
    cacheReadTokens: null, outputTokens: 0, reasoningTokens: null,
  }, { ...messy, providerPresets: inheritedPresets })).toMatchObject({ billingStatus: 'unknown', costUsd: null });
});

const openDbs: SqliteStorage[] = [];
const tempContexts: IsolatedTestContext[] = [];
afterEach(() => {
  while (openDbs.length) openDbs.pop()!.close();
  while (tempContexts.length) tempContexts.pop()!.cleanup();
});

test('真 SQLite v22 落盘与 SQL 读取全链路：Anthropic 缓存写独立计价、订阅实例免按量且 CSV 金额留空', () => {
  const ctx = createIsolatedTestContext('b2-p2-pricing-db-');
  tempContexts.push(ctx);
  const storage = new SqliteStorage({
    dataDir: ctx.dataDir, workspaceRoots: [ctx.workspaceDir], requireTestMarker: true,
  });
  openDbs.push(storage);
  expect(storage.getStorageMeta().schemaVersion).toBe(22);
  storage.saveProviderConfig({
    id: 'sub-inst', name: 'OpenCode Go', presetId: 'opencode-go', protocol: 'openai-compatible',
    baseUrl: 'https://sub.example.invalid/v1', defaultModelId: 'gpt-5',
  });
  storage.saveProviderConfig({
    id: 'metered-inst', name: 'Metered', presetId: null, protocol: 'anthropic',
    baseUrl: 'https://metered.example.invalid', defaultModelId: 'claude-sonnet-4-5',
  });
  const at = '2026-12-24T12:00:00.000Z';
  storage.upsertUsageRecord(normalizeProviderUsage({
    callId: 'anth-1', sessionId: null, turnId: null, role: 'main', status: 'completed',
    providerId: 'metered-inst', modelId: 'claude-sonnet-4-5', inputTokens: 600, outputTokens: 100,
    cacheReadTokens: 300, cacheWriteTokens: 200, cacheInclusion: 'exclusive', contextInputTokens: 1100, createdAt: at,
  }));
  storage.upsertUsageRecord(normalizeProviderUsage({
    callId: 'sub-1', sessionId: null, turnId: null, role: 'main', status: 'completed',
    providerId: 'sub-inst', modelId: 'gpt-5', inputTokens: 1_000_000, outputTokens: 1000,
    cacheInclusion: 'inclusive', createdAt: at,
  }));
  const options = createRuntimeUsageCostOptions({
    storage, getSettings: () => DEFAULT_HOST_APP_SETTINGS,
  });
  expect(options.providerPresets?.['sub-inst']).toBe('opencode-go');
  const filter = { range: 'all', now } as const;
  const overview = queryUsageOverview(storage, filter, options);
  expect(overview).toMatchObject({ totalCalls: 2, pricedCalls: 1, subscriptionIncludedCalls: 1, unknownPricingCalls: 0 });
  expect(overview.estimatedTotalCostUsd).toBeCloseTo(0.00414, 12);
  const { items } = queryUsageRequests(storage, filter, options);
  expect(items.find(i => i.modelId === 'claude-sonnet-4-5')?.estimatedCostUsd).toBeCloseTo(0.00414, 12);
  expect(items.find(i => i.modelId === 'gpt-5')).toMatchObject({
    billingStatus: 'subscription-included', estimatedCostUsd: null, estimatedCostCny: null,
  });
  const lines = exportUsageCsv(storage, filter, options).split('\r\n');
  expect(lines[0]!.endsWith(',estimatedCostUsd,estimatedCostCny')).toBe(true);
  expect(lines.find(l => l.includes(',gpt-5,'))!.endsWith(',,')).toBe(true);
  expect(lines.find(l => l.includes(',claude-sonnet-4-5,'))!.endsWith(',,')).toBe(false);
});

test('快照拒绝阶梯与折扣的未知键、非法原型及非整数阈值', () => {
  const parse = (longContextTier: unknown, offPeakDiscount: unknown) => parseRemotePricingSnapshot({
    entries: { m: { currency: 'USD', inputPerMillion: 1, outputPerMillion: 2, longContextTier, offPeakDiscount } },
  }, 'https://rates.invalid/prices', now.toISOString());
  expect(parse({ thresholdTokens: 100, inputPerMillion: 2, outputPerMillion: 4 },
    { multiplier: 0.5, utcStartMinute: 990, utcEndMinute: 30 })).not.toBeNull();
  expect(parse({ thresholdTokens: 100.5, inputPerMillion: 2, outputPerMillion: 4 }, null)).toBeNull();
  expect(parse({ thresholdTokens: 100, inputPerMillion: 2, outputPerMillion: 4, extra: 1 }, null)).toBeNull();
  expect(parse(JSON.parse('{"thresholdTokens":100,"inputPerMillion":2,"outputPerMillion":4,"__proto__":{"x":1}}'), null)).toBeNull();
  const pollutedTier = Object.assign(Object.create({ tier: true }), { thresholdTokens: 100, inputPerMillion: 2, outputPerMillion: 4 });
  expect(parse(pollutedTier, null)).toBeNull();
  expect(parse(null, { multiplier: 0.5, utcStartMinute: 990, utcEndMinute: 30, extra: true })).toBeNull();
});
