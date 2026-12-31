/**
 * Usage analytics and provider quota DTOs (Route A).
 *
 * Kept in a dedicated module so `desktop.ts` stays inside the per-file size budget;
 * `desktop.ts` re-exports everything here, so the public shared surface is unchanged.
 */
import type { BillingStatus } from './model-pricing.js';
import type { UsageCallRole } from './contracts.js';

export type UsageRange = 'today' | '7d' | '30d' | '90d' | 'all';

export function quotaRemainingPercent(window: QuotaWindow): number | null {
  const ratio = window.unit === 'percent'
    ? window.remaining
    : window.limit != null && window.limit > 0
      ? (window.remaining ?? (window.used != null ? window.limit - window.used : NaN)) / window.limit * 100
      : null;
  return ratio !== null && Number.isFinite(ratio) ? Math.max(0, Math.min(100, ratio)) : null;
}

/**
 * Query filter shared by every analytics reader.
 *
 * `now` is injected for deterministic tests and for callers that need a pinned
 * window (for example a CSV export snapshot).
 */
export interface UsageQueryFilter {
  range: UsageRange;
  projectId?: string | null;
  providerId?: string | null;
  modelId?: string | null;
  now?: Date;
}

export interface UsageDailySeriesPoint {
  date: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  estimatedCostUsd: number | null;
  estimatedCostCny?: number | null;
  calls: number;
}

export interface UsageModelLeaderboardRow {
  pricedCalls?: number;
  subscriptionIncludedCalls?: number;
  unknownPricingCalls?: number;
  providerId: string;
  modelId: string;
  calls: number;
  completedCalls: number;
  failedCalls: number;
  failureRate: number;
  outputTokens: number;
  /** Weighted generation speed: sum(output tokens) / sum(output duration seconds). */
  weightedTokensPerSecond: number | null;
  approxTtftMs: number | null;
  cacheHitRate: number;
  reasoningTaxRatio: number;
  estimatedCostUsd: number | null;
  estimatedCostCny?: number | null;
  isEstimated: true;
}

export interface UsageCacheHitDropAlert {
  providerId: string;
  modelId: string;
  previousRate: number;
  recentRate: number;
  dropPoints: number;
}

export interface UsageDailyModelSeriesPoint {
  date: string;
  totalTokens: number;
}

export interface UsageDailyModelSeries {
  key: string;
  providerId: string;
  modelId: string;
  totalTokens: number;
  points: UsageDailyModelSeriesPoint[];
}

export interface UsageOverviewResult {
  generatedAt: string;
  /** ISO lower bound of the queried window; null for `all`. */
  from: string | null;
  to: string;
  totalCalls: number;
  subscriptionIncludedCalls?: number;
  pricedCalls?: number;
  unknownPricingCalls?: number;
  completedCalls: number;
  failedCalls: number;
  failureRate: number;
  inputTokens: number;
  uncachedInputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  /**
   * Weighted average generation speed (tokens/second) over rows that reported a
   * positive output duration. Null when no row qualified.
   */
  weightedTokensPerSecond: number | null;
  /**
   * True when reasoning tokens are part of `outputTokens` per the provider
   * normalization contract; the reasoning tax ratio is still reported separately.
   */
  reasoningIncludedNote: true;
  /** Average of max(0, totalDurationMs - outputDurationMs) where both are valid. */
  approxTtftMs: number | null;
  /** reasoningTokens / max(1, outputTokens). */
  reasoningTaxRatio: number;
  cacheHitRate: number;
  estimatedCacheSavingsUsd: number;
  estimatedCacheSavingsCny?: number | null;
  estimatedTotalCostUsd: number | null;
  estimatedTotalCostCny?: number | null;
  monthlySpend?: { currency: 'USD' | 'CNY'; amount: number };
  isEstimated: true;
  dailySeries: UsageDailySeriesPoint[];
  dailyModelSeries?: UsageDailyModelSeries[];
  modelLeaderboard: UsageModelLeaderboardRow[];
  cacheHitDropAlerts: UsageCacheHitDropAlert[];
}

export interface UsageRequestItem {
  billingStatus?: BillingStatus;
  appliedLongContextTier?: boolean;
  appliedOffPeakDiscount?: boolean;
  thresholdTokens?: number;
  discountMultiplier?: number;
  id: string;
  callId: string;
  sessionId: string | null;
  turnId: string | null;
  projectId: string | null;
  sessionTitle: string | null;
  role: UsageCallRole;
  providerId: string;
  modelId: string;
  status: string;
  inputTokens: number | null;
  uncachedInputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  reasoningTokens: number | null;
  totalTokens: number | null;
  outputDurationMs: number | null;
  totalDurationMs: number | null;
  contextInputTokens: number | null;
  contextWindowTokens: number | null;
  estimatedCostUsd: number | null;
  estimatedCostCny?: number | null;
  isEstimated: true;
  createdAt: string;
  /**
   * 仅有宿主错误分类或 HTTP 状态，不包含原始报错文本。
   */
  errorSummary?: string | null;
  redactedCount?: number;
}

export interface UsageRequestsResult {
  total: number;
  limit: number;
  offset: number;
  items: UsageRequestItem[];
}

export interface UsageSessionRow {
  sessionId: string;
  title: string | null;
  projectId: string | null;
  calls: number;
  failedCalls: number;
  totalTokens: number;
  estimatedCostUsd: number | null;
  estimatedCostCny?: number | null;
  maxContextRatio: number;
  lastActiveAt: string;
}

export interface UsageSessionsResult {
  total: number;
  limit: number;
  offset: number;
  items: UsageSessionRow[];
}

export interface ContextHealthLayer {
  key: string;
  layer: string;
  label: string;
  tokens: number;
  duplicateOf: string | null;
  affectsPrefixCache: boolean;
}

export interface ContextHealthItem {
  sessionId: string;
  title: string;
  projectId: string | null;
  /** Estimated context pressure: contextInputTokens / windowTokens (0..n). */
  ratio: number;
  totalTokens: number;
  windowTokens: number;
  prunedToolCount: number;
  duplicateCount: number;
  cacheBreak: boolean;
  highPressure: boolean;
  layers: ContextHealthLayer[];
}

export type QuotaWindowKind = 'subscription' | 'wallet' | 'local';
export type QuotaUnit = 'requests' | 'tokens' | 'credits' | 'USD' | 'CNY' | 'percent';
export type QuotaSource = 'live-api' | 'response-header' | 'gateway-sync' | 'local-estimate';

export interface QuotaWindow {
  accountId?: string | null;
  id: string;
  providerId: string;
  modelId?: string | null;
  label: string;
  kind: QuotaWindowKind;
  used: number | null;
  limit: number | null;
  remaining: number | null;
  unit: QuotaUnit;
  resetsAt?: string | null;
  source: QuotaSource;
  updatedAt: string;
  burnRatePerHour?: number | null;
}

export type LocalQuotaWindowType = '5h' | 'daily' | 'weekly' | 'monthly';
export type LocalQuotaLimitType = 'requests' | 'tokens' | 'USD';

export interface LocalQuotaRule {
  id: string;
  providerId: string;
  modelId?: string | null;
  label: string;
  windowType: LocalQuotaWindowType;
  limitType: LocalQuotaLimitType;
  limitValue: number;
}

// ------------------------------------------------------------- IPC DTOs (A2)

/**
 * Renderer-facing query input. `now` is intentionally absent: the host pins the
 * evaluation time so a single render cannot mix two different windows.
 */
export interface UsageQueryInput {
  range?: UsageRange;
  projectId?: string | null;
  providerId?: string | null;
  modelId?: string | null;
}

export interface UsagePageQueryInput extends UsageQueryInput {
  limit?: number;
  offset?: number;
}

export type UsageContextHealthInput = UsageQueryInput;

/** CSV is returned in memory; the caller decides whether/where to save it. */
export interface UsageCsvExportResult {
  csv: string;
  suggestedFilename: string;
}

export interface UsageRetentionResult {
  deletedCount: number;
  /** Set when the database lives in memory and physical deletes are not applicable. */
  unsupportedInMemory?: boolean;
}

export interface QuotaWindowQuery {
  accountId?: string | null;
  providerId?: string | null;
  modelId?: string | null;
}

export interface QuotaWindowsResult {
  windows: QuotaWindow[];
}

export interface LocalQuotaRulesInput {
  rules: LocalQuotaRule[];
}

/**
 * Usage analytics and quota surface exposed by the preload bridge.
 *
 * Kept here (instead of inline on `desktop.ts`) so the already-large desktop
 * contract file does not grow a third oversized module.
 */
export interface UsageQuotaBridge {
  queryUsageOverview(input?: UsageQueryInput): Promise<UsageOverviewResult>;
  queryUsageRequests(input?: UsagePageQueryInput): Promise<UsageRequestsResult>;
  queryUsageSessions(input?: UsagePageQueryInput): Promise<UsageSessionsResult>;
  queryContextHealth(input?: UsageContextHealthInput): Promise<ContextHealthItem[]>;
  exportUsageCsv(input?: UsageQueryInput): Promise<UsageCsvExportResult>;
  clearUsageData(): Promise<UsageRetentionResult>;
  pruneUsageRetention(input?: { retentionDays?: 30 | 90 | 365 }): Promise<UsageRetentionResult>;
  quotaGetSnapshot(input?: QuotaWindowQuery): Promise<QuotaWindowsResult>;
  quotaRefresh(input?: QuotaWindowQuery): Promise<QuotaWindowsResult>;
  quotaSaveLocalRules(input: LocalQuotaRulesInput): Promise<QuotaWindowsResult>;
}
