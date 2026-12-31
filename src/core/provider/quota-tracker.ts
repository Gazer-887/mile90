/**
 * Provider quota windows: passive response-header sniffing and local rule estimates.
 *
 * Headers never become account credentials: only numeric quotas and reset
 * timestamps are kept, and every window is tagged with its source so the UI can
 * distinguish live limits from local estimates.
 */
import type {
  LocalQuotaRule,
  QuotaUnit,
  QuotaWindow,
} from '../../shared/usage-analytics.js';
import { parseRetryAfterMs } from './protocol-http.js';

const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;

export type QuotaHeaderInput =
  | Headers
  | Readonly<Record<string, string | null | undefined>>
  | ReadonlyArray<readonly [string, string]>;

export interface QuotaProviderRef {
  providerId: string;
  baseUrl?: string | null;
  protocol?: string | null;
}

export interface QuotaAdapterContext {
  nowMs: number;
}

/**
 * Reserved extension point for a future Magpie -> Mile90 plugin bridge.
 * Adapters may talk to the provider's live quota endpoint; the service only
 * merges and persists the resulting windows.
 */
export interface ProviderQuotaAdapter {
  id: string;
  supports(provider: QuotaProviderRef): boolean;
  fetchQuota(provider: QuotaProviderRef, context: QuotaAdapterContext): Promise<QuotaWindow[]>;
}

interface MetricParts {
  limit: number | null;
  remaining: number | null;
  reset: string | null;
}

interface LocalQuotaWindow {
  start: number;
  end: number;
}

function normalizeHeaders(headers: QuotaHeaderInput): Map<string, string> {
  const map = new Map<string, string>();
  if (typeof Headers !== 'undefined' && headers instanceof Headers) {
    headers.forEach((value, key) => map.set(key.toLowerCase(), value));
    return map;
  }
  if (Array.isArray(headers)) {
    for (const [key, value] of headers) map.set(key.toLowerCase(), value);
    return map;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (typeof value === 'string') map.set(key.toLowerCase(), value);
  }
  return map;
}

function parseNumber(value: string | undefined | null): number | null {
  if (value === undefined || value === null) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (!/^\d+(?:\.\d+)?$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

const DURATION_PATTERN = /^(?:(\d+(?:\.\d+)?)d)?(?:(\d+(?:\.\d+)?)h)?(?:(\d+(?:\.\d+)?)m)?(?:(\d+(?:\.\d+)?)s)?(?:(\d+(?:\.\d+)?)ms)?$/;

function toIso(timestamp: number): string | null {
  const date = new Date(timestamp);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

/**
 * OpenAI reset headers use Go-style durations ("1s", "6m0s", "100ms");
 * Anthropic uses ISO timestamps; retry-after uses delta seconds. Return an
 * absolute ISO timestamp in every case.
 */
export function parseQuotaResetToIso(value: string | null | undefined, nowMs: number): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return toIso(nowMs + seconds * 1000);
  }
  const duration = DURATION_PATTERN.exec(trimmed);
  if (duration) {
    const [, days, hours, minutes, seconds, millis] = duration;
    if (days || hours || minutes || seconds || millis) {
      const total =
        Number(days ?? 0) * 86_400_000 +
        Number(hours ?? 0) * 3_600_000 +
        Number(minutes ?? 0) * 60_000 +
        Number(seconds ?? 0) * 1000 +
        Number(millis ?? 0);
      return toIso(nowMs + total);
    }
  }
  return toIso(Date.parse(trimmed));
}

const OPENAI_STYLE = /^x-ratelimit-(limit|remaining|reset)-(.+)$/;
const ANTHROPIC_STYLE = /^anthropic-ratelimit-(.+)-(limit|remaining|reset)$/;
const GOOGLE_QUOTA = /^x-goog-quota-(limit|remaining|reset)$/;

const SUPPORTED_METRICS = new Set([
  'requests',
  'tokens',
  'input-tokens',
  'output-tokens',
  'cached-tokens',
]);

function metricUnit(metric: string): QuotaUnit {
  return metric === 'requests' ? 'requests' : 'tokens';
}

function recordMetric(
  metrics: Map<string, MetricParts>,
  metric: string,
  field: 'limit' | 'remaining' | 'reset',
  rawValue: string,
): void {
  if (!SUPPORTED_METRICS.has(metric)) return;
  let entry = metrics.get(metric);
  if (!entry) {
    entry = { limit: null, remaining: null, reset: null };
    metrics.set(metric, entry);
  }
  if (field === 'reset') {
    entry.reset = rawValue;
    return;
  }
  entry[field] = parseNumber(rawValue);
}

/**
 * Extract provider quota windows from response headers.
 *
 * Supported families: OpenAI `x-ratelimit-*`, Anthropic `anthropic-ratelimit-*`,
 * Google `x-goog-quota-*`, and the standard `retry-after` hint (429 cooldown).
 */
export function parseQuotaHeaders(
  providerId: string,
  modelId: string | null | undefined,
  headers: QuotaHeaderInput,
  nowMs: number,
  status?: number,
  accountId?: string | null,
): QuotaWindow[] {
  const map = normalizeHeaders(headers);
  const metrics = new Map<string, MetricParts>();
  for (const [key, value] of map) {
    const openai = OPENAI_STYLE.exec(key);
    if (openai) {
      recordMetric(metrics, openai[2]!, openai[1] as 'limit' | 'remaining' | 'reset', value);
      continue;
    }
    const anthropic = ANTHROPIC_STYLE.exec(key);
    if (anthropic) {
      recordMetric(metrics, anthropic[1]!, anthropic[2] as 'limit' | 'remaining' | 'reset', value);
      continue;
    }
    const google = GOOGLE_QUOTA.exec(key);
    if (google) {
      recordMetric(metrics, 'requests', google[1] as 'limit' | 'remaining' | 'reset', value);
    }
  }

  const updatedAt = new Date(nowMs).toISOString();
  const account = accountId?.trim() || null;
  const owner = account ? providerId + ':' + account : providerId;
  const modelKey = modelId && modelId.trim() ? modelId : '*';
  const windows: QuotaWindow[] = [];
  for (const [metric, parts] of metrics) {
    const resetsAt = parseQuotaResetToIso(parts.reset, nowMs);
    if (parts.limit === null && parts.remaining === null && resetsAt === null) continue;
    const used = parts.limit !== null && parts.remaining !== null
      ? Math.max(0, parts.limit - parts.remaining)
      : null;
    windows.push({
      id: `quota:${owner}:${modelKey}:header:${metric}`,
      providerId,
      ...(account ? { accountId: account } : {}),
      modelId: modelId ?? null,
      label: `${providerId} ${metric} rate limit`,
      kind: 'subscription',
      used,
      limit: parts.limit,
      remaining: parts.remaining,
      unit: metricUnit(metric),
      resetsAt,
      source: 'response-header',
      updatedAt,
      burnRatePerHour: null,
    });
  }

  const retryAfterMs = status === 429 ? parseRetryAfterMs(map.get('retry-after') ?? null, nowMs) : null;
  const retryAt = retryAfterMs === null ? null : toIso(nowMs + retryAfterMs);
  if (retryAt) {
    windows.push({
      id: `quota:${owner}:${modelKey}:header:retry-after`,
      providerId,
      ...(account ? { accountId: account } : {}),
      modelId: modelId ?? null,
      label: `${providerId} rate limit cooldown`,
      kind: 'subscription',
      used: null,
      limit: null,
      remaining: 0,
      unit: 'requests',
      resetsAt: retryAt,
      source: 'response-header',
      updatedAt,
      burnRatePerHour: null,
    });
  }

  return windows.sort((a, b) => a.id.localeCompare(b.id));
}

export interface QuotaUsageSample {
  providerId: string;
  modelId?: string | null;
  createdAt: string;
  /** Number of requests represented by this sample; defaults to 1. */
  requests?: number | null;
  tokens?: number | null;
  costUsd?: number | null;
}

function resolveLocalQuotaWindow(
  windowType: LocalQuotaRule['windowType'],
  nowMs: number,
): LocalQuotaWindow {
  const now = new Date(nowMs);
  if (windowType === '5h') {
    const start = Math.floor(nowMs / FIVE_HOURS_MS) * FIVE_HOURS_MS;
    return { start, end: start + FIVE_HOURS_MS };
  }
  if (windowType === 'daily') {
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime();
    return { start, end };
  }
  if (windowType === 'weekly') {
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6).getTime();
    const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime();
    return { start, end };
  }
  const start = new Date(now.getFullYear(), now.getMonth(), 1).getTime();
  const end = new Date(now.getFullYear(), now.getMonth() + 1, 1).getTime();
  return { start, end };
}

function sampleAmount(rule: LocalQuotaRule, sample: QuotaUsageSample): number {
  if (rule.limitType === 'requests') {
    const requests = sample.requests;
    return typeof requests === 'number' && Number.isFinite(requests) && requests > 0 ? requests : 1;
  }
  if (rule.limitType === 'tokens') {
    return typeof sample.tokens === 'number' && Number.isFinite(sample.tokens) && sample.tokens > 0
      ? sample.tokens
      : 0;
  }
  return typeof sample.costUsd === 'number' && Number.isFinite(sample.costUsd) && sample.costUsd > 0
    ? sample.costUsd
    : 0;
}

function ruleUnit(rule: LocalQuotaRule): QuotaUnit {
  if (rule.limitType === 'requests') return 'requests';
  if (rule.limitType === 'tokens') return 'tokens';
  return 'USD';
}

/**
 * Evaluate user-defined local quota rules against recorded usage samples.
 * Pure and deterministic: the service persists the returned windows.
 */
export function evaluateLocalQuotaRules(
  rules: readonly LocalQuotaRule[],
  samples: readonly QuotaUsageSample[],
  nowMs: number,
): QuotaWindow[] {
  const windows: QuotaWindow[] = [];
  for (const rule of rules) {
    if (!rule || !rule.providerId || !Number.isFinite(rule.limitValue) || rule.limitValue <= 0) {
      continue;
    }
    const window = resolveLocalQuotaWindow(rule.windowType, nowMs);
    let used = 0;
    for (const sample of samples) {
      if (sample.providerId !== rule.providerId) continue;
      if (rule.modelId && sample.modelId !== rule.modelId) continue;
      const at = Date.parse(sample.createdAt);
      if (!Number.isFinite(at) || at < window.start || at >= window.end || at > nowMs) continue;
      used += sampleAmount(rule, sample);
    }
    const elapsedHours = Math.max(0.01, (nowMs - window.start) / 3_600_000);
    windows.push({
      id: `quota:${rule.providerId}:${rule.modelId ?? '*'}:local:${rule.id}`,
      providerId: rule.providerId,
      modelId: rule.modelId ?? null,
      label: rule.label,
      kind: 'local',
      used,
      limit: rule.limitValue,
      remaining: Math.max(0, rule.limitValue - used),
      unit: ruleUnit(rule),
      resetsAt: new Date(window.end).toISOString(),
      source: 'local-estimate',
      updatedAt: new Date(nowMs).toISOString(),
      burnRatePerHour: used / elapsedHours,
    });
  }
  return windows.sort((a, b) => a.id.localeCompare(b.id));
}
