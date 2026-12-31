import { sanitizeTokenCount } from './usage.js';
import { listProviderPresets } from './provider-presets.js';

export type PricingBillingMode = 'pay-as-you-go' | 'subscription-included';
export type BillingStatus = 'priced' | 'subscription-included' | 'unknown';

const subscriptionPresetIds = new Set(listProviderPresets().filter(p => p.category === 'subscription').map(p => p.id));
export function isSubscriptionProvider(providerId: string, presetId?: string | null): boolean {
  return subscriptionPresetIds.has(providerId) || (presetId != null && subscriptionPresetIds.has(presetId));
}

export interface PricingSnapshot {
  cacheWriteInputPerMillion?: number | null;
  longContextTier?: {
    thresholdTokens: number;
    inputPerMillion: number;
    cacheHitInputPerMillion?: number | null;
    cacheWriteInputPerMillion?: number | null;
    outputPerMillion: number;
  } | null;
  offPeakDiscount?: { multiplier: number; utcStartMinute: number; utcEndMinute: number } | null;
  currency: 'USD' | 'CNY';
  inputPerMillion: number | null;
  cacheHitInputPerMillion: number | null;
  outputPerMillion: number | null;
  contextWindow?: number | null;
  catalogId?: string | null;
  sourceNote?: string | null;
}

export const MODEL_PRICING_EFFECTIVE_DATE = '2026-12-24';

export interface PricingCatalogSnapshot {
  schemaVersion: 1;
  effectiveDate: string;
  sourceUrl: string;
  fetchedAt: string;
  entries: Record<string, PricingSnapshot>;
}

export interface PricingCatalogCoverage {
  total: number;
  covered: number;
  unknown: number;
  ratio: number;
  effectiveDate: string;
}

export interface PricingCatalogStatus {
  effectiveDate: string;
  bundledCount: number;
  source: 'bundled' | 'custom';
  customSnapshot: (Pick<PricingCatalogSnapshot, 'effectiveDate' | 'sourceUrl' | 'fetchedAt'> & { entryCount: number }) | null;
  savedUrl: string | null;
  coverage: PricingCatalogCoverage;
}

export type PricingCatalogError = 'PRICING_INVALID_URL' | 'PRICING_BLOCKED_HOST' | 'PRICING_REDIRECT_BLOCKED'
  | 'PRICING_HTTP_ERROR' | 'PRICING_TOO_LARGE' | 'PRICING_INVALID_PAYLOAD' | 'PRICING_TIMEOUT' | 'PRICING_FETCH_FAILED';
export type PricingCatalogResult = { status: PricingCatalogStatus } & ({ ok: true } | { ok: false; error: PricingCatalogError });

export const DEFAULT_USD_TO_CNY_RATE = 7.2;

export interface ModelPricingOverride {
  cacheWriteInputPerMillion?: number | null;
  billingMode?: PricingBillingMode | null;
  currency: PricingSnapshot['currency'];
  inputPerMillion: number | null;
  cacheHitInputPerMillion: number | null;
  outputPerMillion: number | null;
  catalogAlias?: string | null;
  updatedAt: string;
}

type CatalogEntry = [id: string, input: number, cacheHit: number | null, output: number, context?: number];

function catalogRows(sourceNote: string, rows: CatalogEntry[]): PricingSnapshot[] {
  return rows.map(([catalogId, inputPerMillion, cacheHitInputPerMillion, outputPerMillion, contextWindow]) => ({
    ...(catalogId.startsWith('claude-') && { cacheWriteInputPerMillion: inputPerMillion * 1.25 }),
    ...(/^claude-(sonnet|opus)-/.test(catalogId) && {
      longContextTier: Object.freeze({
        thresholdTokens: 200_000, inputPerMillion: inputPerMillion * 2,
        cacheHitInputPerMillion: cacheHitInputPerMillion == null ? null : cacheHitInputPerMillion * 2,
        cacheWriteInputPerMillion: inputPerMillion * 2.5, outputPerMillion: outputPerMillion * 1.5,
      }),
    }),
    ...(catalogId === 'gemini-2.5-pro' && {
      longContextTier: Object.freeze({
        thresholdTokens: 200_000, inputPerMillion: 2.5, cacheHitInputPerMillion: 0.25, outputPerMillion: 15,
      }),
    }),
    ...(['deepseek-chat', 'deepseek-reasoner', 'deepseek-v4-pro', 'deepseek-v4-flash',
      'deepseek-flash', 'deepseek-v4.1-flash'].includes(catalogId) && {
      offPeakDiscount: Object.freeze({ multiplier: 0.5, utcStartMinute: 990, utcEndMinute: 30 }),
    }),
    currency: 'USD', catalogId, inputPerMillion, cacheHitInputPerMillion, outputPerMillion, contextWindow, sourceNote,
  }));
}

export const MODEL_REFERENCE_PRICING: Readonly<Record<string, Readonly<PricingSnapshot>>> = Object.fromEntries([
  ...catalogRows('Estimated USD text rates by model tier, not a vendor quote.', [
    ['gpt-6-astra', 5, 0.5, 30],
    ['gpt-6.1-sol', 5, 0.5, 30],
    ['gpt-5.6-sol', 5, 0.5, 30],
    ['gpt-6.1-terra', 2.5, 0.25, 15],
    ['gpt-5.6-terra', 2.5, 0.25, 15],
    ['gpt-5.6', 2.5, 0.25, 15],
    ['gpt-5.4', 2.5, 0.25, 15],
    ['gpt-6-luna', 0.75, 0.075, 4.5],
    ['gpt-5.6-luna', 0.75, 0.075, 4.5],
    ['gpt-5.4-mini', 0.75, 0.075, 4.5],
    ['gpt-5.4-pro', 30, null, 180],
    ['gpt-5.4-nano', 0.2, 0.02, 1.25],
    ['gpt-5.3-codex', 1.75, 0.175, 14],
    ['claude-fable-5-1', 10, 1, 50],
    ['claude-fable-5', 10, 1, 50],
    ['claude-opus-5-5', 5, 0.5, 25],
    ['claude-opus-5', 5, 0.5, 25],
    ['claude-opus-4-8', 5, 0.5, 25],
    ['claude-opus-4-7', 5, 0.5, 25],
    ['claude-opus-4-6', 5, 0.5, 25],
    ['claude-sonnet-5-5', 3, 0.3, 15],
    ['claude-sonnet-5', 3, 0.3, 15],
    ['claude-sonnet-4-6', 3, 0.3, 15],
    ['claude-haiku-5-5', 1, 0.1, 5],
    ['claude-haiku-4-5', 1, 0.1, 5],
    ['deepseek-v4-pro', 1.74, 0.145, 3.48],
    ['deepseek-v4-flash', 0.14, 0.0028, 0.28],
    ['kimi-k3.1-pro', 1, 0.2, 4],
    ['kimi-k3', 1, 0.2, 4],
    ['kimi-k2.7-code', 0.6, 0.15, 2.5],
    ['kimi-k2.6', 0.6, 0.15, 2.5],
    ['kimi-k2.5', 0.6, 0.15, 2.5],
    ['glm-5.3', 1, 0.2, 3.2],
    ['glm-5.2', 1, 0.2, 3.2],
    ['glm-5.1', 1, 0.2, 3.2],
    ['glm-5v-turbo', 1, 0.2, 3.2],
    ['glm-5-turbo', 1, 0.2, 3.2],
    ['glm-5', 1, 0.2, 3.2],
    ['glm-4.7', 0.6, 0.11, 2.2],
    ['glm-4.6', 0.6, 0.11, 2.2],
    ['glm-4.6v', 0.6, 0.11, 2.2],
    ['glm-4.5-air', 0.6, 0.11, 2.2],
    ['glm-5.3-flashx', 0.1, null, 0.4],
    ['glm-5.3-flash', 0.1, null, 0.4],
    ['glm-4.7-flashx', 0.1, null, 0.4],
    ['glm-4.7-flash', 0.1, null, 0.4],
    ['glm-4.6v-flashx', 0.1, null, 0.4],
    ['glm-4.6v-flash', 0.1, null, 0.4],
    ['glm-4.1v-thinking-flashx', 0.1, null, 0.4],
    ['glm-4.1v-thinking-flash', 0.1, null, 0.4],
    ['glm-4-flashx', 0.1, null, 0.4],
    ['glm-4-flash', 0.1, null, 0.4],
    ['glm-4v-flash', 0.1, null, 0.4],
    ['qwen3.8-max', 1.6, null, 6.4],
    ['qwen3.7-max', 1.6, null, 6.4],
    ['qwen3-max', 1.6, null, 6.4],
    ['qwen3.7-plus', 0.4, null, 1.2],
    ['qwen3.6-plus', 0.4, null, 1.2],
    ['qwen3.5-plus', 0.4, null, 1.2],
    ['qwen3-vl-plus', 0.4, null, 1.2],
    ['qwen3.8-flash', 0.1, null, 0.4],
    ['qwen3.8-omni-flash', 0.1, null, 0.4],
    ['qwen3.7-flash', 0.1, null, 0.4],
    ['qwen3.6-flash', 0.1, null, 0.4],
    ['qwen3.5-flash', 0.1, null, 0.4],
    ['qwen-flash', 0.1, null, 0.4],
    ['qwen3-vl-flash', 0.1, null, 0.4],
    ['minimax-m3.1-flash', 0.3, null, 1.2],
    ['minimax-m3', 0.3, null, 1.2],
    ['minimax-m2.7', 0.3, null, 1.2],
    ['minimax-m2.5', 0.3, null, 1.2],
    ['grok-4.7', 2, null, 6],
    ['grok-4.6', 2, null, 6],
    ['grok-4.3', 2, null, 6],
    ['grok-build-0.1', 2, null, 6],
    ['mimo-v2.6-pro', 1, null, 3],
    ['mimo-v2.5-pro', 1, null, 3],
    ['mimo-v2.6-flash', 0.15, null, 0.6],
    ['mimo-v2.5', 0.15, null, 0.6],
    ['doubao-seed-evolving', 0.5, null, 2],
    ['doubao-seed-2-1-pro', 0.5, null, 2],
    ['step-5-preview', 0.5, null, 2],
    ['doubao-seed-2-1-lite', 0.1, null, 0.4],
    ['doubao-seed-2-1-turbo', 0.1, null, 0.4],
    ['step-3.7-flash', 0.1, null, 0.4],
  ]),
  ...catalogRows('OpenAI standard text API. https://developers.openai.com/api/docs/pricing', [
    ['gpt-5', 1.25, 0.125, 10, 400_000],
    ['gpt-5-mini', 0.25, 0.025, 2, 400_000],
    ['gpt-4.1', 2, 0.5, 8, 1_047_576],
    ['gpt-4.1-mini', 0.4, 0.1, 1.6, 1_047_576],
    ['gpt-4.1-nano', 0.1, 0.025, 0.4, 1_047_576],
    ['gpt-4o', 2.5, 1.25, 10, 128_000],
    ['gpt-4o-mini', 0.15, 0.075, 0.6, 128_000],
    ['o3', 2, 0.5, 8, 200_000],
    ['o4-mini', 1.1, 0.275, 4.4, 200_000],
  ]),
  ...catalogRows('Anthropic standard API or historical list price. https://platform.claude.com/docs/en/about-claude/pricing', [
    ['claude-opus-4-5', 5, 0.5, 25, 200_000],
    ['claude-opus-4-1', 15, 1.5, 75, 200_000],
    ['claude-sonnet-4-5', 3, 0.3, 15, 200_000],
    ['claude-sonnet-4', 3, 0.3, 15, 200_000],
    ['claude-3-7-sonnet', 3, 0.3, 15, 200_000],
    ['claude-3-5-sonnet', 3, 0.3, 15, 200_000],
    ['claude-3-5-haiku', 0.8, 0.08, 4, 200_000],
  ]),
  ...catalogRows('Gemini standard text API, base context tier. https://ai.google.dev/gemini-api/docs/pricing', [
    ['gemini-2.5-pro', 1.25, 0.125, 10, 1_048_576],
    ['gemini-2.5-flash', 0.3, 0.03, 2.5, 1_048_576],
    ['gemini-2.5-flash-lite', 0.1, 0.01, 0.4, 1_048_576],
    ['gemini-2.0-flash', 0.1, 0.025, 0.4, 1_048_576],
  ]),
  ...catalogRows('Historical DeepSeek-V3.2 API rates. https://api-docs.deepseek.com/updates/', [
    ['deepseek-chat', 0.28, 0.028, 0.42, 128_000],
    ['deepseek-reasoner', 0.28, 0.028, 0.42, 128_000],
  ]),
  ...catalogRows('DeepSeek V4.1 Flash peak API rates. https://api-docs.deepseek.com/quick_start/pricing/', [
    ['deepseek-flash', 0.3, 0.006, 1.2, 1_000_000],
    ['deepseek-v4.1-flash', 0.3, 0.006, 1.2, 1_000_000],
  ]),
  ...catalogRows('Alibaba Cloud Model Studio international text API, base context tier. https://www.alibabacloud.com/help/en/model-studio/model-pricing', [
    ['qwen-max', 1.6, null, 6.4],
    ['qwen-plus', 0.4, null, 1.2],
    ['qwen3-coder-plus', 0.574, null, 2.294],
  ]),
  ...catalogRows('MiniMax M2 launch API pricing. https://www.minimax.io/blog/minimax-m2-en-1748600000', [['minimax-m2', 0.3, null, 1.2]]),
  ...catalogRows('Z.ai standard API. https://docs.z.ai/guides/overview/pricing', [['glm-4.5', 0.6, 0.11, 2.2, 131_072]]),
  ...catalogRows('Moonshot Kimi K2 standard API reference. https://platform.moonshot.ai/docs/pricing/chat', [['kimi-k2', 0.6, 0.15, 2.5]]),
  ...catalogRows('Historical Step-2-16k reference, CNY 38/120 converted at 7.3 CNY/USD. https://blog.yotradeapi.com/blog/cn-stepfun-developer-review/', [['step-2', 5.21, null, 16.44, 16_384]]),
].map((entry) => [entry.catalogId, Object.freeze(entry)]));


const catalogPrefix = /^(?:models|openai|anthropic|google|gemini|deepseek|alibaba|qwen|minimax|z-ai|zhipu|moonshot|moonshotai|stepfun|x-ai|xiaomi|bytedance|doubao|ark|openrouter|volcengine|kimi)\//;
const snapshotSuffix = /-(?:highspeed|256k|\d{6}|latest|stable|preview|\d{4}-\d{2}-\d{2}|\d{8}|\d{2}-\d{4}|\d{2}-\d{2}|0[1-9][0-3]\d|1[0-2][0-3]\d|00[1-9])$/;

const aliases = new Map([
  ['step-2-16k', 'step-2'], ['k3.1-pro', 'kimi-k3.1-pro'], ['k3', 'kimi-k3'], ['kimi-for-coding', 'kimi-k2.7-code'],
]);

function normalizeId(value: string): string {
  let id = value.trim().toLowerCase();
  while (catalogPrefix.test(id)) id = id.replace(catalogPrefix, '');
  return id.replace(/^(claude-\w+-\d+)\.(\d+)/, '$1-$2');
}

export function findCatalogPricing(modelIdOrAlias: string, snapshot?: PricingCatalogSnapshot | null): PricingSnapshot | null {
  const normalized = normalizeId(modelIdOrAlias);
  for (const entries of [snapshot?.entries, MODEL_REFERENCE_PRICING]) {
    if (!entries) continue;
    let id = normalized;
    while (id) {
      const key = aliases.get(id) ?? id;
      if (Object.hasOwn(entries, key)) return { ...entries[key] };
      if (!snapshotSuffix.test(id)) break;
      id = id.replace(snapshotSuffix, '');
    }
  }
  return null;
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && [null, Object.prototype].includes(Object.getPrototypeOf(value));
}

const SENSITIVE_QUERY_KEYS = new Set([
  'token', 'key', 'apikey', 'appkey', 'apisecret', 'secret', 'appsecret', 'password', 'passwd',
  'sig', 'signature', 'auth', 'authorization', 'credential', 'credentials', 'session', 'sessionid', 'accesskey',
]);

export function sanitizePricingSourceUrl(input: string): string | null {
  if (typeof input !== 'string' || !input || input.length > 2048 || !URL.canParse(input)) return null;
  const url = new URL(input);
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) return null;
  url.hash = '';
  for (const name of [...url.searchParams.keys()]) {
    const normalized = name.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (SENSITIVE_QUERY_KEYS.has(normalized) || normalized.endsWith('token') ||
      normalized.endsWith('secret') || normalized.endsWith('signature')) {
      url.searchParams.delete(name);
    }
  }
  return url.href;
}

function unitPrice(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function validTier(value: unknown): value is PricingSnapshot['longContextTier'] {
  if (value == null) return true;
  return record(value) && Object.keys(value).every(key => ['thresholdTokens', 'inputPerMillion',
    'cacheHitInputPerMillion', 'cacheWriteInputPerMillion', 'outputPerMillion'].includes(key))
    && unitPrice(value.thresholdTokens) && Number.isInteger(value.thresholdTokens) && value.thresholdTokens > 0
    && unitPrice(value.inputPerMillion) && unitPrice(value.outputPerMillion)
    && (value.cacheHitInputPerMillion == null || unitPrice(value.cacheHitInputPerMillion))
    && (value.cacheWriteInputPerMillion == null || unitPrice(value.cacheWriteInputPerMillion));
}

function validDiscount(value: unknown): value is PricingSnapshot['offPeakDiscount'] {
  if (value == null) return true;
  const minute = (n: unknown) => unitPrice(n) && Number.isInteger(n) && n < 1440;
  return record(value) && Object.keys(value).every(key => ['multiplier', 'utcStartMinute', 'utcEndMinute'].includes(key))
    && unitPrice(value.multiplier) && value.multiplier > 0 && value.multiplier <= 1
    && minute(value.utcStartMinute) && minute(value.utcEndMinute) && value.utcStartMinute !== value.utcEndMinute;
}

export function parseRemotePricingSnapshot(raw: unknown, sourceUrl: string, fetchedAt: string): PricingCatalogSnapshot | null {
  const cleanUrl = sanitizePricingSourceUrl(sourceUrl);
  if (!record(raw) || (raw.schemaVersion !== undefined && raw.schemaVersion !== 1) || !cleanUrl ||
    typeof fetchedAt !== 'string' || fetchedAt.length > 64 || !Number.isFinite(Date.parse(fetchedAt))) return null;
  const data = raw.entries ?? raw.models;
  if (!record(data) || Object.keys(data).length > 2000) return null;
  const date = raw.effectiveDate === undefined ? fetchedAt.slice(0, 10) : raw.effectiveDate;
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)
    || !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date) return null;
  const entries: Record<string, PricingSnapshot> = Object.create(null);
  for (const [name, row] of Object.entries(data)) {
    if (!name.trim() || name.length > 256 || !record(row)) continue;
    const id = normalizeId(name);
    if (!id || ['__proto__', 'prototype', 'constructor'].includes(id)) continue;
    const { currency, inputPerMillion, cacheHitInputPerMillion, outputPerMillion } = row;
    if (currency !== 'USD' && currency !== 'CNY') continue;
    const { cacheWriteInputPerMillion, longContextTier, offPeakDiscount } = row;
    const rates = [inputPerMillion, cacheHitInputPerMillion, outputPerMillion, cacheWriteInputPerMillion];
    if (!rates.some(unitPrice) || rates.some(rate => rate != null && !unitPrice(rate))
      || !validTier(longContextTier) || !validDiscount(offPeakDiscount)) continue;
    const key = aliases.get(id) ?? id;
    entries[key] = {
      ...(cacheWriteInputPerMillion !== undefined && { cacheWriteInputPerMillion: unitPrice(cacheWriteInputPerMillion) ? cacheWriteInputPerMillion : null }),
      ...(longContextTier !== undefined && { longContextTier: longContextTier && { ...longContextTier } }),
      ...(offPeakDiscount !== undefined && { offPeakDiscount: offPeakDiscount && { ...offPeakDiscount } }),
      currency, catalogId: key, sourceNote: 'Custom reference · ' + date,
      inputPerMillion: typeof inputPerMillion === 'number' ? inputPerMillion : null,
      cacheHitInputPerMillion: typeof cacheHitInputPerMillion === 'number' ? cacheHitInputPerMillion : null,
      outputPerMillion: typeof outputPerMillion === 'number' ? outputPerMillion : null,
    };
  }
  return Object.keys(entries).length ? { schemaVersion: 1, effectiveDate: date, sourceUrl: cleanUrl, fetchedAt, entries } : null;
}

export function computeCatalogPricingCoverage(modelIds: readonly string[], snapshot?: PricingCatalogSnapshot | null): PricingCatalogCoverage {
  const ids = [...new Set(modelIds)];
  const total = ids.length;
  const covered = ids.filter(id => findCatalogPricing(id, snapshot)).length;
  return { total, covered, unknown: total - covered, ratio: total ? covered / total : 0,
    effectiveDate: snapshot?.effectiveDate ?? MODEL_PRICING_EFFECTIVE_DATE };
}

export interface ResolvedModelPricing {
  effective: PricingSnapshot | null;
  reference: PricingSnapshot | null;
  source: 'subscription-included' | 'override' | 'catalog-alias' | 'api' | 'catalog-match' | 'none';
  isEstimated: true;
}

function hasRate(pricing: PricingSnapshot | ModelPricingOverride): boolean {
  return [pricing.inputPerMillion, pricing.cacheHitInputPerMillion, pricing.outputPerMillion, pricing.cacheWriteInputPerMillion].some((rate) => rate != null);
}

export function normalizeApiModelPricing(pricing: Pick<PricingSnapshot, 'cacheWriteInputPerMillion' | 'longContextTier' | 'offPeakDiscount'> & {
  currency: string;
  inputPerMillion: number | null;
  cacheHitInputPerMillion: number | null;
  outputPerMillion: number | null;
  sourceNote?: string | null;
} | null | undefined): PricingSnapshot | null {
  const currency = typeof pricing?.currency === 'string' ? pricing.currency.toUpperCase() : null;
  if (!pricing || (currency !== 'USD' && currency !== 'CNY')) return null;
  const rate = (value: number | null) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
  const normalized = {
    currency,
    inputPerMillion: rate(pricing.inputPerMillion),
    ...(unitPrice(pricing.cacheWriteInputPerMillion) && { cacheWriteInputPerMillion: pricing.cacheWriteInputPerMillion }),
    ...(pricing.longContextTier && validTier(pricing.longContextTier) && { longContextTier: pricing.longContextTier }),
    ...(pricing.offPeakDiscount && validDiscount(pricing.offPeakDiscount) && { offPeakDiscount: pricing.offPeakDiscount }),
    cacheHitInputPerMillion: rate(pricing.cacheHitInputPerMillion),
    outputPerMillion: rate(pricing.outputPerMillion),
    sourceNote: typeof pricing.sourceNote === 'string' ? pricing.sourceNote : null,
  } satisfies PricingSnapshot;
  return hasRate(normalized) ? normalized : null;
}

export function resolveModelPricing(
  providerId: string,
  modelId: string,
  options: { presetId?: string | null; catalogSnapshot?: PricingCatalogSnapshot | null; apiPricing?: PricingSnapshot | null; override?: ModelPricingOverride | null; usdToCnyRate?: number } = {},
): ResolvedModelPricing {
  const { override, apiPricing } = options;
  const alias = override?.catalogAlias ? findCatalogPricing(override.catalogAlias, options.catalogSnapshot) : null;
  const reference = alias ?? findCatalogPricing(modelId, options.catalogSnapshot);
  if (override?.billingMode === 'subscription-included' ||
    (override?.billingMode == null && isSubscriptionProvider(providerId, options.presetId))) {
    return { effective: null, reference, source: 'subscription-included', isEstimated: true };
  }
  const result = (effective: PricingSnapshot | null, source: ResolvedModelPricing['source']): ResolvedModelPricing =>
    ({ effective, reference, source, isEstimated: true });
  if (override && hasRate(override)) {
    const { currency, inputPerMillion, cacheHitInputPerMillion, cacheWriteInputPerMillion, outputPerMillion } = override;
    return result({ currency, inputPerMillion, cacheHitInputPerMillion, cacheWriteInputPerMillion, outputPerMillion }, 'override');
  }
  if (alias) return result(alias, 'catalog-alias');
  if (apiPricing && hasRate(apiPricing)) return result(apiPricing, 'api');
  return result(reference, reference ? 'catalog-match' : 'none');
}

interface CostUsage {
  inputTokens?: number | null;
  uncachedInputTokens?: number | null;
  cacheReadTokens?: number | null;
  cacheWriteTokens?: number | null;
  contextInputTokens?: number | null;
  createdAt?: string | null;
  outputTokens?: number | null;
  reasoningTokens?: number | null;
}

function offPeak(createdAt: CostUsage['createdAt'], discount: PricingSnapshot['offPeakDiscount']): boolean {
  if (!discount || typeof createdAt !== 'string' || !createdAt) return false;
  const time = new Date(createdAt);
  if (!Number.isFinite(time.getTime())) return false;
  const minute = time.getUTCHours() * 60 + time.getUTCMinutes();
  const { utcStartMinute: start, utcEndMinute: end } = discount;
  return start < end ? minute >= start && minute < end : minute >= start || minute < end;
}

export function estimateUsageCostDetails(usage: CostUsage, pricing: PricingSnapshot | null, usdToCnyRate?: number) {
  const totalInput = sanitizeTokenCount(usage.inputTokens);
  const uncachedInput = sanitizeTokenCount(usage.uncachedInputTokens);
  const context = sanitizeTokenCount(usage.contextInputTokens) ?? totalInput;
  const tier = pricing?.longContextTier && validTier(pricing.longContextTier) ? pricing.longContextTier : null;
  const active = tier && context !== null && context > tier.thresholdTokens ? tier : pricing;
  const discount = pricing?.offPeakDiscount && validDiscount(pricing.offPeakDiscount) ? pricing.offPeakDiscount : null;
  const appliedOffPeakDiscount = offPeak(usage.createdAt, discount);
  const multiplier = appliedOffPeakDiscount && discount ? discount.multiplier : 1;
  const cacheWrite = sanitizeTokenCount(usage.cacheWriteTokens);
  const cacheRead = sanitizeTokenCount(usage.cacheReadTokens) ??
    (totalInput !== null && uncachedInput !== null ? Math.max(0, totalInput - uncachedInput - (cacheWrite ?? 0)) : null);
  const input = uncachedInput ?? (totalInput === null ? null : Math.max(0, totalInput - (cacheRead ?? 0) - (cacheWrite ?? 0)));
  // 输出总量可包含推理 token，因此只在没有输出总量时使用推理量。
  const output = sanitizeTokenCount(usage.outputTokens) ?? sanitizeTokenCount(usage.reasoningTokens);
  const cacheSavings = active && unitPrice(active.inputPerMillion) && unitPrice(active.cacheHitInputPerMillion) &&
    active.cacheHitInputPerMillion < active.inputPerMillion && cacheRead !== null
    ? (cacheRead / 1_000_000) * (active.inputPerMillion - active.cacheHitInputPerMillion) * multiplier : null;
  const unapplied = {
    costUsd: null as number | null, cacheSavings,
    appliedLongContextTier: false, appliedOffPeakDiscount: false,
    thresholdTokens: undefined as number | undefined,
    discountMultiplier: undefined as number | undefined,
  };
  const rate = pricing?.currency === 'USD' ? 1 : usdToCnyRate;
  if (!pricing || !active || !hasRate(pricing) || !rate || !Number.isFinite(rate) || rate <= 0) return unapplied;
  const buckets = [
    [input, active.inputPerMillion],
    [cacheRead, active.cacheHitInputPerMillion ?? active.inputPerMillion],
    [cacheWrite || null, active.cacheWriteInputPerMillion ?? active.inputPerMillion],
    [output, active.outputPerMillion],
  ];
  if (buckets.every(([tokens]) => tokens === null)) return unapplied;
  let cost = 0;
  for (const [tokens, price] of buckets) {
    if (!tokens) continue;
    if (!unitPrice(price)) return unapplied;
    cost += (tokens / 1_000_000) * price;
  }
  const usd = cost * multiplier / rate;
  if (!Number.isFinite(usd)) return unapplied;
  const tierApplied = active !== pricing;
  return {
    costUsd: usd, cacheSavings, appliedLongContextTier: tierApplied, appliedOffPeakDiscount,
    thresholdTokens: tierApplied && tier ? tier.thresholdTokens : undefined,
    discountMultiplier: appliedOffPeakDiscount ? multiplier : undefined,
  };
}

export function estimateUsageCostUsd(usage: CostUsage, pricing: PricingSnapshot | null, usdToCnyRate?: number): number | null {
  return estimateUsageCostDetails(usage, pricing, usdToCnyRate).costUsd;
}
