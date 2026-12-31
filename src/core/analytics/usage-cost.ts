/**
 * Estimated cost engine for usage analytics.
 *
 * Every number here is an estimate: pricing comes from explicit overrides, the
 * provider's catalog alias, or the bundled reference table, and currency
 * conversion uses a caller-supplied rate. Callers must surface `isEstimated`.
 */
import type { ModelPricingOverride } from '../../shared/model-pricing.js';
import {
  estimateUsageCostDetails,
  normalizeApiModelPricing,
  type BillingStatus,
  type PricingSnapshot,
  type PricingCatalogSnapshot,
  resolveModelPricing,
  type ResolvedModelPricing,
} from '../../shared/model-pricing.js';

export interface UsageCostOptions {
  providerPresets?: Record<string, string | null | undefined>;
  catalogSnapshot?: PricingCatalogSnapshot | null;
  /** Keyed by `${providerId}::${modelId}`, matching ProviderExtrasStore. */
  pricingOverrides?: Record<string, ModelPricingOverride>;
  apiPricing?: (providerId: string, modelId: string) => (Omit<PricingSnapshot, 'currency'> & { currency: string }) | null;
  /** CNY -> USD divisor. Required only when a resolved price is quoted in CNY. */
  usdToCnyRate?: number;
}

export interface UsageCostRow {
  providerId: string;
  modelId: string;
  inputTokens: number | null;
  uncachedInputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens?: number | null;
  contextInputTokens?: number | null;
  createdAt?: string | null;
  reasoningTokens: number | null;
}

export interface UsageRowCost {
  costUsd: number | null;
  costCny: number | null;
  /**
   * USD that cache reads saved versus paying the full input rate.
   * Null when pricing is unknown or quoted in CNY without a usable rate.
   */
  cacheSavingsUsd: number | null;
  cacheSavingsCny: number | null;
  appliedLongContextTier: boolean;
  appliedOffPeakDiscount: boolean;
  thresholdTokens?: number;
  discountMultiplier?: number;
  billingStatus: BillingStatus;
  pricingSource: ResolvedModelPricing['source'];
}

export function pricingOverrideKey(providerId: string, modelId: string): string {
  return `${providerId}::${modelId}`;
}

export function resolveUsageRowPricing(
  providerId: string,
  modelId: string,
  options: UsageCostOptions = {},
): ResolvedModelPricing {
  const override = options.pricingOverrides?.[pricingOverrideKey(providerId, modelId)] ?? null;
  const presets = options.providerPresets;
  return resolveModelPricing(providerId, modelId, {
    presetId: presets && Object.hasOwn(presets, providerId) ? presets[providerId] : undefined,
    override,
    catalogSnapshot: options.catalogSnapshot,
    apiPricing: normalizeApiModelPricing(options.apiPricing?.(providerId, modelId)),
  });
}

export function computeUsageRowCost(
  row: UsageCostRow,
  options: UsageCostOptions = {},
): UsageRowCost {
  const resolved = resolveUsageRowPricing(row.providerId, row.modelId, options);
  const pricing = resolved.effective;
  const exchangeRate = options.usdToCnyRate;
  const rate = pricing?.currency === 'USD' ? 1
    : typeof exchangeRate === 'number' && Number.isFinite(exchangeRate) && exchangeRate > 0 ? exchangeRate : null;
  const { costUsd: amount, cacheSavings, ...details } = estimateUsageCostDetails(row, pricing, rate ?? 1);
  return {
    ...details,
    billingStatus: resolved.source === 'subscription-included' ? 'subscription-included' : amount === null ? 'unknown' : 'priced',
    costUsd: rate === null ? null : amount,
    costCny: rate === null ? amount : null,
    cacheSavingsUsd: cacheSavings === null || rate === null ? null : cacheSavings / rate,
    cacheSavingsCny: rate === null ? cacheSavings : null,
    pricingSource: resolved.source,
  };
}
