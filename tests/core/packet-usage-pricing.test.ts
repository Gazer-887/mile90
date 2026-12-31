import { describe, expect, test } from 'vitest';
import { computeUsageRowCost } from '../../src/core/analytics/usage-cost.js';
import { parseGenericModelsPayload } from '../../src/core/provider/protocol-http.js';
import { findCatalogPricing } from '../../src/shared/model-pricing.js';

const usage = {
  providerId: 'provider', modelId: 'unknown', inputTokens: 1_000_000,
  uncachedInputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, reasoningTokens: 0,
};

describe('用量定价', () => {
  test('真实零价与未知成本分别保留为 0 和 null', () => {
    expect(computeUsageRowCost(usage)).toMatchObject({ costUsd: null, costCny: null });
    const [model] = parseGenericModelsPayload('provider', { data: [{
      id: 'unknown', pricing: { currency: 'CNY', inputPerMillion: 0, outputPerMillion: 0 },
    }] });
    expect(model.pricing).toMatchObject({ currency: 'CNY', inputPerMillion: 0 });
    expect(computeUsageRowCost(usage, { apiPricing: () => model.pricing ?? null, usdToCnyRate: 7 }))
      .toMatchObject({ costUsd: 0, pricingSource: 'api' });
  });

  test('美元成本可用于人民币预算，两种 Flash 名称均有参考价', () => {
    const pricing = findCatalogPricing('deepseek-flash');
    expect(pricing).toMatchObject({ currency: 'USD', inputPerMillion: 0.3 });
    expect(findCatalogPricing('deepseek-v4.1-flash')).toMatchObject({ inputPerMillion: 0.3 });
    expect(computeUsageRowCost(usage, {
      apiPricing: () => ({ currency: 'CNY', inputPerMillion: 7, cacheHitInputPerMillion: null, outputPerMillion: null }),
      usdToCnyRate: 7,
    })).toMatchObject({ costUsd: 1 });
  });
});
