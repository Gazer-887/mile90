import { expect, test } from 'vitest';
import { queryUsageOverview, type UsageAnalyticsStorage } from '../../src/core/analytics/usage-db.js';
import reference from '../../src/shared/model-config/model-reference.js';
import {
  computeCatalogPricingCoverage, findCatalogPricing, parseRemotePricingSnapshot,
  resolveModelPricing, sanitizePricingSourceUrl,
} from '../../src/shared/model-pricing.js';

const now = new Date('2026-12-24T12:00:00Z');
const parse = (entries: unknown) => parseRemotePricingSnapshot({ entries }, 'https://rates.example/', now.toISOString());
const rate = { currency: 'USD' as const, inputPerMillion: 9, outputPerMillion: null, cacheHitInputPerMillion: null };

test('按生产目录的原始模型标识去重，未知价不填零', () => {
  const ids = reference.models.map(model => model.modelId);
  const coverage = computeCatalogPricingCoverage(ids);
  expect(coverage.total).toBe(55);
  expect(coverage.ratio).toBe(1);
  const missing = [...new Set(ids)].filter(id => !findCatalogPricing(id));
  expect(missing).toEqual([]);
  expect(coverage).toEqual({ total: 55, covered: 55, unknown: 0, ratio: 1, effectiveDate: '2026-12-24' });
  for (const id of ['charglm-4', 'codegeex-4', 'emohaa']) expect(findCatalogPricing(id)).toBeNull();
  for (const id of ['deepseek-flash', 'deepseek-v4.1-flash']) {
    expect(findCatalogPricing(id)).toMatchObject({
      currency: 'USD', inputPerMillion: 0.3, cacheHitInputPerMillion: 0.006, outputPerMillion: 1.2,
    });
  }
});

test.each([
  ['openrouter/anthropic/claude-opus-5.5', 'claude-opus-5-5'],
  ['claude-fable-5.1', 'claude-fable-5-1'], ['claude-haiku-4.5', 'claude-haiku-4-5'],
  ['kimi/k3.1-pro-highspeed', 'kimi-k3.1-pro'], ['k3-256k', 'kimi-k3'],
  ['kimi-for-coding-highspeed', 'kimi-k2.7-code'], ['ark/doubao-seed-2-1-pro-260915', 'doubao-seed-2-1-pro'],
  ['x-ai/grok-4.7', 'grok-4.7'], ['xiaomi/mimo-v2.6-pro', 'mimo-v2.6-pro'],
  ['volcengine/doubao-seed-2-1-turbo-260628', 'doubao-seed-2-1-turbo'],
  ['kimi/k3', 'kimi-k3'], ['anthropic/claude-opus-4.8', 'claude-opus-4-8'],
])('%s 精确映射到 %s', (id, key) => expect(findCatalogPricing(id)?.catalogId).toBe(key));

test('拒绝非法价格、空表、超限与原型属性，保留明确的零价', () => {
  for (const entry of [{}, { currency: 'USD' }, { ...rate, currency: 'EUR' }, { ...rate, inputPerMillion: Infinity },
    { ...rate, outputPerMillion: -1 }, { ...rate, cacheHitInputPerMillion: '0' }]) expect(parse({ m: entry })).toBeNull();
  expect(parse({})).toBeNull();
  expect(parse(Object.fromEntries(['__proto__', 'prototype', 'constructor'].map(key => [key, rate])))).toBeNull();
  expect(parse(Object.fromEntries(Array.from({ length: 2001 }, (_, i) => [i, rate])))).toBeNull();
  expect(parse({ m: { ...rate, inputPerMillion: 0 } })?.entries.m.inputPerMillion).toBe(0);
});

test('手填、别名、接口、自定义、内置和未知逐级回落', () => {
  const catalogSnapshot = parse({ 'gpt-5': rate, 'k3': { ...rate, inputPerMillion: 8 } });
  const apiPricing = { ...rate, inputPerMillion: 7 };
  const override = { ...rate, updatedAt: '', inputPerMillion: 6, catalogAlias: 'k3' };
  const options = { catalogSnapshot, apiPricing, override };
  const check = (result: ReturnType<typeof resolveModelPricing>, source: string, inputPerMillion: number) =>
    expect(result).toMatchObject({ source, effective: { inputPerMillion } });
  check(resolveModelPricing('', 'gpt-5', options), 'override', 6);
  check(resolveModelPricing('', 'gpt-5', { ...options, override: { ...override, inputPerMillion: null } }), 'catalog-alias', 8);
  check(resolveModelPricing('', 'gpt-5', { catalogSnapshot, apiPricing }), 'api', 7);
  check(resolveModelPricing('', 'gpt-5', { catalogSnapshot }), 'catalog-match', 9);
  check(resolveModelPricing('', 'gpt-5', {}), 'catalog-match', 1.25);
  expect(resolveModelPricing('', 'emohaa', { catalogSnapshot })).toMatchObject({ source: 'none', effective: null });
});

test('概览按调用来源分列，只有未知时合计为空', () => {
  const storage: UsageAnalyticsStorage = {
    getStorageMeta: () => ({ dbPath: ':memory:', dataDir: '', schemaVersion: 22, journalMode: 'memory', busyTimeoutMs: 0 }),
    listAllSessions: () => [], listUsageRecords: () => [],
    listGlobalUsageRecords: () => ['gpt-5', 'emohaa'].map(modelId => ({
      id: modelId, callId: modelId, createdAt: now.toISOString(), sessionId: null, turnId: null, role: 'auxiliary',
      providerId: 'p', modelId, status: 'completed', inputTokens: 1_000_000, outputTokens: 0, uncachedInputTokens: null,
      cacheReadTokens: null, cacheWriteTokens: null, reasoningTokens: null, totalTokens: 1_000_000, cacheInclusion: null,
      outputDurationMs: null, totalDurationMs: null, contextInputTokens: null, contextWindowTokens: null,
    })),
  };
  expect(queryUsageOverview(storage, { range: 'all', now }, { catalogSnapshot: parse({ 'gpt-5': rate }) }))
    .toMatchObject({ totalCalls: 2, pricedCalls: 1, unknownPricingCalls: 1, estimatedTotalCostUsd: 9 });
  expect(queryUsageOverview(storage, { range: 'all', now, modelId: 'emohaa' }))
    .toMatchObject({ totalCalls: 1, pricedCalls: 0, unknownPricingCalls: 1, estimatedTotalCostUsd: null });
});

test('来源 URL 剥离敏感查询键与 hash、保留良性参数，拒绝非 HTTP(S) 与凭证内嵌', () => {
  const dirty = 'https://Rates.example:443/pricing?format=json&token=tok-secret&API_KEY=key-secret&access_token=at-secret&sig=sg-secret&X-Api-Secret=xs-secret#frag-secret';
  const clean = sanitizePricingSourceUrl(dirty);
  expect(clean).toBe('https://rates.example/pricing?format=json');
  for (const leak of ['tok-secret', 'key-secret', 'at-secret', 'sg-secret', 'xs-secret', 'frag-secret']) expect(clean).not.toContain(leak);
  for (const bad of ['javascript:alert(1)', 'file:///c:/win.ini', 'data:text/plain,{}', 'https://u:{{PASSWORD_rmdp6rzb}}@example.com/', 'ftp://example.com/']) {
    expect(sanitizePricingSourceUrl(bad)).toBeNull();
    expect(parseRemotePricingSnapshot({ entries: { m: rate } }, bad, now.toISOString())).toBeNull();
  }
});

test('解析器拒绝非法日历日期、坏时间与超大 schemaVersion，真实 JSON 的 __proto__ 不污染原型链', () => {
  expect(parseRemotePricingSnapshot({ schemaVersion: 2, entries: { m: rate } }, 'https://a.example/', now.toISOString())).toBeNull();
  for (const badDate of ['2026-02-30', '2026-1-5', '2026-13-01', 20261224]) {
    expect(parseRemotePricingSnapshot({ effectiveDate: badDate, entries: { m: rate } }, 'https://a.example/', now.toISOString())).toBeNull();
  }
  expect(parseRemotePricingSnapshot({ entries: { m: rate } }, 'https://a.example/', 'not-a-time')).toBeNull();
  expect(parseRemotePricingSnapshot(null, 'https://a.example/', now.toISOString())).toBeNull();
  expect(parseRemotePricingSnapshot({ entries: [] }, 'https://a.example/', now.toISOString())).toBeNull();

  const hostile = JSON.parse(`{"entries":{"__proto__":{"currency":"USD","inputPerMillion":77},"openai/constructor":{"currency":"USD","inputPerMillion":77},"m":{"currency":"USD","inputPerMillion":2}}}`);
  const snap = parseRemotePricingSnapshot(hostile, 'https://a.example/', now.toISOString())!;
  expect(snap).not.toBeNull();
  expect(Object.getPrototypeOf(snap.entries)).toBeNull();
  expect(Object.keys(snap.entries)).toEqual(['m']);
  expect(snap.entries.m.inputPerMillion).toBe(2);
  expect(findCatalogPricing('constructor', snap)).toBeNull();
  expect(findCatalogPricing('__proto__', snap)).toBeNull();
  expect((Object.prototype as Record<string, unknown>).inputPerMillion).toBeUndefined();
});

test('部分单价无法算出输出费用也计未知，显式零价仍为已定价且三者加总恒等', () => {
  const baseRow = (modelId: string, outputTokens: number) => ({
    id: modelId, callId: modelId, createdAt: now.toISOString(), sessionId: null, turnId: null, role: 'auxiliary' as const,
    providerId: 'p', modelId, status: 'completed' as const, inputTokens: 1_000_000, outputTokens, uncachedInputTokens: 1_000_000,
    cacheReadTokens: 0, cacheWriteTokens: null, reasoningTokens: null, totalTokens: 1_000_000 + outputTokens, cacheInclusion: null,
    outputDurationMs: null, totalDurationMs: null, contextInputTokens: null, contextWindowTokens: null,
  });
  const storage: UsageAnalyticsStorage = {
    getStorageMeta: () => ({ dbPath: ':memory:', dataDir: '', schemaVersion: 22, journalMode: 'memory', busyTimeoutMs: 0 }),
    listAllSessions: () => [], listUsageRecords: () => [],
    listGlobalUsageRecords: () => [baseRow('gpt-5', 0), baseRow('zero', 100), baseRow('partial', 500), baseRow('emohaa', 10), baseRow('codegeex-4', 10), baseRow('charglm-4', 10)],
  };
  const pricingOverrides = {
    'p::zero': { currency: 'USD' as const, inputPerMillion: 0, cacheHitInputPerMillion: null, outputPerMillion: 0, updatedAt: '' },
    'p::partial': { currency: 'USD' as const, inputPerMillion: 5, cacheHitInputPerMillion: null, outputPerMillion: null, updatedAt: '' },
  };
  const result = queryUsageOverview(storage, { range: 'all', now }, { catalogSnapshot: parse({ 'gpt-5': rate }), pricingOverrides });
  expect(result).toMatchObject({ totalCalls: 6, pricedCalls: 2, unknownPricingCalls: 4 });
  expect(result.pricedCalls! + result.unknownPricingCalls!).toBe(result.totalCalls);
  expect(result.estimatedTotalCostUsd).toBe(9);
  expect(result.modelLeaderboard.find(row => row.modelId === 'partial')?.estimatedCostUsd).toBeNull();
  expect(result.modelLeaderboard.find(row => row.modelId === 'zero')?.estimatedCostUsd).toBe(0);
});
