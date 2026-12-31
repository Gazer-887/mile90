/**
 * Usage analytics over the WAL database.
 *
 * Design constraints:
 * - `sqlite-storage.ts` is frozen for this batch: open a short-lived
 *   `DatabaseSync` connection instead of adding storage APIs.
 * - Every connection is closed in `finally`.
 * - `:memory:` databases (and any storage that reports them) fall back to the
 *   public storage read APIs; physical retention deletes are unsupported there.
 * - No raw prompt, response or header text ever leaves this module.
 */
import { createRequire } from 'node:module';
import type { DatabaseSync as NodeDatabaseSync } from 'node:sqlite';
import type { Session, UsageRecord } from '../../shared/contracts.js';
import { DEFAULT_USD_TO_CNY_RATE } from '../../shared/model-pricing.js';
import type {
  ContextHealthItem,
  ContextHealthLayer,
  UsageCacheHitDropAlert,
  UsageDailyModelSeries,
  UsageDailySeriesPoint,
  UsageModelLeaderboardRow,
  UsageOverviewResult,
  UsageQueryFilter,
  UsageRange,
  UsageRequestItem,
  UsageRequestsResult,
  UsageRetentionResult,
  UsageSessionRow,
  UsageSessionsResult,
} from '../../shared/usage-analytics.js';
import type { StorageMeta } from '../ports.js';
import { computeUsageRowCost, type UsageCostOptions, type UsageRowCost } from './usage-cost.js';

const sqliteRequire = createRequire(import.meta.url);

const DEFAULT_REQUEST_LIMIT = 100;
const MAX_REQUEST_LIMIT = 500;
const CACHE_DROP_THRESHOLD = 0.25;
const CACHE_DROP_MIN_CALLS = 5;
const DEFAULT_CACHE_DROP_SPAN_MS = 14 * 24 * 60 * 60 * 1000;
const CONTEXT_HEALTH_PRESSURE_RATIO = 0.75;

/**
 * The subset of storage this module needs. `SqliteStorage` satisfies it
 * structurally; tests can pass a small in-memory double.
 */
export interface UsageAnalyticsStorage {
  getStorageMeta(): StorageMeta;
  listAllSessions(): Session[];
  listUsageRecords(sessionId: string): UsageRecord[];
  listGlobalUsageRecords(): UsageRecord[];
  getAppState?(key: string): unknown;
}

export type UsageAnalyticsOptions = UsageCostOptions;

type SqlRow = Record<string, unknown>;

interface UsageRow {
  id: string;
  callId: string;
  sessionId: string | null;
  turnId: string | null;
  projectId: string | null;
  sessionTitle: string | null;
  role: UsageRecord['role'];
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
  createdAt: string;
  errorJson: unknown;
}

interface UsageAccumulator {
  pricedCalls: number;
  subscriptionIncludedCalls: number;
  unknownPricingCalls: number;
  calls: number;
  completedCalls: number;
  failedCalls: number;
  inputTokens: number;
  uncachedInputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  cacheDenominator: number;
  speedTokens: number;
  speedMs: number;
  ttftSumMs: number;
  ttftCount: number;
  estimatedCostUsd: number | null;
  estimatedCostCny: number | null;
  estimatedCacheSavingsUsd: number;
  estimatedCacheSavingsCny: number | null;
}

interface ModelAccumulator extends UsageAccumulator {
  providerId: string;
  modelId: string;
}

interface CacheWindowStats {
  calls: number;
  cacheReadTokens: number;
  cacheDenominator: number;
}

// --------------------------------------------------------------------- basics

function nullableNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'bigint') return Number(value);
  return null;
}

function nonNegativeInt(value: number | null | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0;
  return Math.round(value);
}

function toNonNegative(value: number | null | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0;
  return value;
}

function toLocalDateKey(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function startOfLocalDay(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

function resolveRangeFrom(range: UsageRange, now: Date): Date | null {
  switch (range) {
    case 'today':
      return startOfLocalDay(now);
    case '7d':
      return startOfLocalDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6));
    case '30d':
      return startOfLocalDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 29));
    case '90d':
      return startOfLocalDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 89));
    case 'all':
      return null;
  }
}

function rowTotalTokens(row: Pick<UsageRow, 'totalTokens' | 'inputTokens' | 'outputTokens'>): number {
  if (row.totalTokens !== null) return Math.max(0, Math.round(row.totalTokens));
  return nonNegativeInt(row.inputTokens) + nonNegativeInt(row.outputTokens);
}

function rowCacheDenominator(row: Pick<UsageRow,
  'inputTokens' | 'uncachedInputTokens' | 'cacheReadTokens' | 'cacheWriteTokens'>): number | null {
  const cacheRead = toNonNegative(row.cacheReadTokens);
  const cacheWrite = toNonNegative(row.cacheWriteTokens);
  let uncached = row.uncachedInputTokens;
  if (uncached === null) {
    uncached = row.inputTokens === null ? null : Math.max(0, row.inputTokens - cacheRead);
  }
  if (uncached === null && cacheRead === 0 && cacheWrite === 0) return null;
  return cacheRead + cacheWrite + (uncached ?? 0);
}

function createAccumulator(): UsageAccumulator {
  return {
    pricedCalls: 0, subscriptionIncludedCalls: 0, unknownPricingCalls: 0,
    calls: 0,
    completedCalls: 0,
    failedCalls: 0,
    inputTokens: 0,
    uncachedInputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    cacheDenominator: 0,
    speedTokens: 0,
    speedMs: 0,
    ttftSumMs: 0,
    ttftCount: 0,
    estimatedCostUsd: null,
    estimatedCostCny: null,
    estimatedCacheSavingsUsd: 0,
    estimatedCacheSavingsCny: null,
  };
}

function accumulateRow(
  acc: UsageAccumulator,
  row: UsageRow,
  cost: UsageRowCost,
): void {
  acc.calls += 1;
  if (cost.billingStatus === 'subscription-included') acc.subscriptionIncludedCalls++;
  else if (cost.billingStatus === 'unknown') acc.unknownPricingCalls++;
  else acc.pricedCalls++;
  if (row.status === 'completed') acc.completedCalls += 1;
  if (row.status === 'failed') acc.failedCalls += 1;
  acc.inputTokens += nonNegativeInt(row.inputTokens);
  acc.uncachedInputTokens += nonNegativeInt(row.uncachedInputTokens);
  acc.outputTokens += nonNegativeInt(row.outputTokens);
  acc.cacheReadTokens += nonNegativeInt(row.cacheReadTokens);
  acc.cacheWriteTokens += nonNegativeInt(row.cacheWriteTokens);
  acc.reasoningTokens += nonNegativeInt(row.reasoningTokens);
  acc.totalTokens += rowTotalTokens(row);
  const denominator = rowCacheDenominator(row);
  if (denominator !== null) acc.cacheDenominator += denominator;
  if (
    row.outputDurationMs !== null &&
    row.outputDurationMs > 0 &&
    row.outputTokens !== null
  ) {
    acc.speedTokens += nonNegativeInt(row.outputTokens);
    acc.speedMs += row.outputDurationMs;
  }
  if (
    row.totalDurationMs !== null &&
    row.totalDurationMs >= 0 &&
    row.outputDurationMs !== null &&
    row.outputDurationMs >= 0
  ) {
    acc.ttftSumMs += Math.max(0, row.totalDurationMs - row.outputDurationMs);
    acc.ttftCount += 1;
  }
  if (cost.costUsd !== null) acc.estimatedCostUsd = (acc.estimatedCostUsd ?? 0) + cost.costUsd;
  if (cost.costCny !== null) acc.estimatedCostCny = (acc.estimatedCostCny ?? 0) + cost.costCny;
  if (cost.cacheSavingsUsd !== null) acc.estimatedCacheSavingsUsd += cost.cacheSavingsUsd;
  if (cost.cacheSavingsCny !== null) acc.estimatedCacheSavingsCny = (acc.estimatedCacheSavingsCny ?? 0) + cost.cacheSavingsCny;
}

function failureRate(acc: UsageAccumulator): number {
  return acc.calls > 0 ? acc.failedCalls / acc.calls : 0;
}

function cacheHitRate(acc: UsageAccumulator): number {
  return acc.cacheDenominator > 0 ? acc.cacheReadTokens / acc.cacheDenominator : 0;
}

function weightedTokensPerSecond(acc: UsageAccumulator): number | null {
  if (acc.speedMs <= 0) return null;
  return acc.speedTokens / (acc.speedMs / 1000);
}

function approxTtftMs(acc: UsageAccumulator): number | null {
  return acc.ttftCount > 0 ? acc.ttftSumMs / acc.ttftCount : null;
}

function reasoningTaxRatio(acc: UsageAccumulator): number {
  return acc.reasoningTokens / Math.max(1, acc.outputTokens);
}

// ---------------------------------------------------------------- db reading

function isMemoryDbPath(dbPath: string): boolean {
  return dbPath === ':memory:' || dbPath.trim() === '';
}

function openAnalyticsDb(dbPath: string, readOnly = true): NodeDatabaseSync {
  const mod = sqliteRequire('node:sqlite') as { DatabaseSync?: typeof NodeDatabaseSync };
  if (typeof mod.DatabaseSync !== 'function') {
    throw new Error('node:sqlite DatabaseSync is unavailable');
  }
  const db = new mod.DatabaseSync(dbPath, { readOnly });
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    db.exec('PRAGMA foreign_keys = ON;');
  } catch (err) {
    db.close();
    throw err;
  }
  return db;
}

interface FilterSql {
  where: string;
  params: string[];
}

function buildFilterSql(filter: UsageQueryFilter, now: Date, from = resolveRangeFrom(filter.range, now)): FilterSql {
  const clauses: string[] = [];
  const params: string[] = [];
  if (from) {
    clauses.push('u.created_at >= ?');
    params.push(from.toISOString());
  }
  if (filter.projectId) {
    clauses.push('s.project_id = ?');
    params.push(filter.projectId);
  }
  if (filter.providerId) {
    clauses.push('u.provider_id = ?');
    params.push(filter.providerId);
  }
  if (filter.modelId) {
    clauses.push('u.model_id = ?');
    params.push(filter.modelId);
  }
  return { where: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '', params };
}

function mapSqlUsageRow(row: SqlRow): UsageRow {
  return {
    id: String(row.id),
    callId: String(row.call_id),
    sessionId: row.session_id == null ? null : String(row.session_id),
    turnId: row.turn_id == null ? null : String(row.turn_id),
    projectId: row.project_id == null ? null : String(row.project_id),
    sessionTitle: row.session_title == null ? null : String(row.session_title),
    role: row.role === 'auxiliary' ? 'auxiliary' : 'main',
    providerId: String(row.provider_id),
    modelId: String(row.model_id),
    status: String(row.status),
    inputTokens: nullableNumber(row.input_tokens),
    uncachedInputTokens: nullableNumber(row.uncached_input_tokens),
    outputTokens: nullableNumber(row.output_tokens),
    cacheReadTokens: nullableNumber(row.cache_read_tokens),
    cacheWriteTokens: nullableNumber(row.cache_write_tokens),
    reasoningTokens: nullableNumber(row.reasoning_tokens),
    totalTokens: nullableNumber(row.total_tokens),
    outputDurationMs: nullableNumber(row.output_duration_ms),
    totalDurationMs: nullableNumber(row.total_duration_ms),
    contextInputTokens: nullableNumber(row.context_input_tokens),
    contextWindowTokens: nullableNumber(row.context_window_tokens),
    createdAt: String(row.created_at),
    errorJson: row.error_json ?? null,
  };
}

const USAGE_COLUMNS_SQL = `u.id, u.call_id, u.session_id, u.turn_id, u.role,
  u.provider_id, u.model_id, u.status, u.input_tokens, u.uncached_input_tokens,
  u.output_tokens, u.cache_read_tokens, u.cache_write_tokens, u.reasoning_tokens,
  u.total_tokens, u.output_duration_ms, u.total_duration_ms, u.context_input_tokens,
  u.context_window_tokens, u.created_at,
  s.project_id AS project_id, s.title AS session_title`;

const USAGE_JOINS_SQL = 'LEFT JOIN sessions s ON s.id = u.session_id';

function loadRowsFromDb(dbPath: string, filter: UsageQueryFilter, now: Date, from?: Date): UsageRow[] {
  const db = openAnalyticsDb(dbPath);
  try {
    const { where, params } = buildFilterSql(filter, now, from);
    const rows = db
      .prepare(`SELECT ${USAGE_COLUMNS_SQL} FROM usage_records u ${USAGE_JOINS_SQL} ${where}`)
      .all(...params) as SqlRow[];
    return rows.map(mapSqlUsageRow);
  } finally {
    db.close();
  }
}

function matchesFilter(row: UsageRow, filter: UsageQueryFilter, from: Date | null): boolean {
  if (from && Date.parse(row.createdAt) < from.getTime()) return false;
  if (filter.projectId && row.projectId !== filter.projectId) return false;
  if (filter.providerId && row.providerId !== filter.providerId) return false;
  if (filter.modelId && row.modelId !== filter.modelId) return false;
  return true;
}

function loadRowsFromStorage(
  storage: UsageAnalyticsStorage,
  filter: UsageQueryFilter,
  now: Date,
  from = resolveRangeFrom(filter.range, now),
): UsageRow[] {
  const rows: UsageRow[] = [];
  const push = (record: UsageRecord, session: Session | null): void => {
    const row: UsageRow = {
      id: record.id,
      callId: record.callId,
      sessionId: record.sessionId,
      turnId: record.turnId,
      projectId: session?.projectId ?? null,
      sessionTitle: session?.title ?? null,
      role: record.role,
      providerId: record.providerId,
      modelId: record.modelId,
      status: record.status,
      inputTokens: record.inputTokens,
      uncachedInputTokens: record.uncachedInputTokens,
      outputTokens: record.outputTokens,
      cacheReadTokens: record.cacheReadTokens,
      cacheWriteTokens: record.cacheWriteTokens,
      reasoningTokens: record.reasoningTokens,
      totalTokens: record.totalTokens,
      outputDurationMs: record.outputDurationMs,
      totalDurationMs: record.totalDurationMs,
      contextInputTokens: record.contextInputTokens,
      contextWindowTokens: record.contextWindowTokens,
      createdAt: record.createdAt,
      errorJson: null,
    };
    if (matchesFilter(row, filter, from)) rows.push(row);
  };
  for (const session of storage.listAllSessions()) {
    for (const record of storage.listUsageRecords(session.id)) push(record, session);
  }
  for (const record of storage.listGlobalUsageRecords()) {
    // Unattached auxiliary calls have no project; a project filter excludes them.
    if (filter.projectId) continue;
    push(record, null);
  }
  return rows;
}

function loadUsageRows(
  storage: UsageAnalyticsStorage,
  filter: UsageQueryFilter,
  now: Date,
  from?: Date,
): UsageRow[] {
  const meta = storage.getStorageMeta();
  if (isMemoryDbPath(meta.dbPath)) return loadRowsFromStorage(storage, filter, now, from);
  return loadRowsFromDb(meta.dbPath, filter, now, from);
}

function rowCost(row: UsageRow, options: UsageAnalyticsOptions) {
  return computeUsageRowCost(
    {
      providerId: row.providerId,
      modelId: row.modelId,
      inputTokens: row.inputTokens,
      uncachedInputTokens: row.uncachedInputTokens,
      outputTokens: row.outputTokens,
      cacheReadTokens: row.cacheReadTokens,
      cacheWriteTokens: row.cacheWriteTokens,
      contextInputTokens: row.contextInputTokens,
      createdAt: row.createdAt,
      reasoningTokens: row.reasoningTokens,
    },
    options,
  );
}

// -------------------------------------------------------------- overview math

function buildDailySeries(
  rows: readonly UsageRow[],
  costs: ReadonlyMap<string, UsageRowCost>,
  filter: UsageQueryFilter,
  now: Date,
): UsageDailySeriesPoint[] {
  const buckets = new Map<string, UsageDailySeriesPoint>();
  const ensure = (date: string): UsageDailySeriesPoint => {
    let point = buckets.get(date);
    if (!point) {
      point = {
        date,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        reasoningTokens: 0,
        totalTokens: 0,
        estimatedCostUsd: null,
        calls: 0,
      };
      buckets.set(date, point);
    }
    return point;
  };

  const from = resolveRangeFrom(filter.range, now);
  if (from) {
    const cursor = startOfLocalDay(from);
    const end = startOfLocalDay(now);
    for (let day = cursor; day <= end; day = new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1)) {
      ensure(toLocalDateKey(day));
    }
  }

  for (const row of rows) {
    const parsed = Date.parse(row.createdAt);
    if (!Number.isFinite(parsed)) continue;
    const point = ensure(toLocalDateKey(new Date(parsed)));
    point.inputTokens += nonNegativeInt(row.inputTokens);
    point.outputTokens += nonNegativeInt(row.outputTokens);
    point.cacheReadTokens += nonNegativeInt(row.cacheReadTokens);
    point.reasoningTokens += nonNegativeInt(row.reasoningTokens);
    point.totalTokens += rowTotalTokens(row);
    const cost = costs.get(row.id);
    if (cost?.costUsd != null) point.estimatedCostUsd = (point.estimatedCostUsd ?? 0) + cost.costUsd;
    const costCny = cost?.costCny;
    if (costCny != null) point.estimatedCostCny = (point.estimatedCostCny ?? 0) + costCny;
    point.calls += 1;
  }

  return Array.from(buckets.values()).sort((a, b) => a.date.localeCompare(b.date));
}

const TOP_DAILY_SERIES_MODELS = 6;

function buildDailyModelSeries(
  rows: readonly UsageRow[],
  dailySeries: readonly UsageDailySeriesPoint[],
): UsageDailyModelSeries[] {
  if (dailySeries.length === 0 || rows.length === 0) return [];
  const dates = dailySeries.map((point) => point.date);
  const dateSet = new Set(dates);
  const perModel = new Map<string, {
    key: string;
    providerId: string;
    modelId: string;
    totalTokens: number;
    byDate: Map<string, number>;
  }>();

  for (const row of rows) {
    const parsed = Date.parse(row.createdAt);
    if (!Number.isFinite(parsed)) continue;
    const dateKey = toLocalDateKey(new Date(parsed));
    if (!dateSet.has(dateKey)) continue;
    const tokens = rowTotalTokens(row);
    const seriesKey = row.providerId ? `${row.providerId}/${row.modelId}` : row.modelId;
    let entry = perModel.get(seriesKey);
    if (!entry) {
      entry = {
        key: seriesKey,
        providerId: row.providerId,
        modelId: row.modelId,
        totalTokens: 0,
        byDate: new Map<string, number>(),
      };
      perModel.set(seriesKey, entry);
    }
    entry.totalTokens += tokens;
    entry.byDate.set(dateKey, (entry.byDate.get(dateKey) ?? 0) + tokens);
  }

  const sorted = Array.from(perModel.values()).sort((a, b) => {
    if (b.totalTokens !== a.totalTokens) return b.totalTokens - a.totalTokens;
    return a.key.localeCompare(b.key);
  });
  if (sorted.length === 0) return [];

  const top = sorted.slice(0, TOP_DAILY_SERIES_MODELS);
  const rest = sorted.slice(TOP_DAILY_SERIES_MODELS);
  const result: UsageDailyModelSeries[] = top.map((item) => ({
    key: item.key,
    providerId: item.providerId,
    modelId: item.modelId,
    totalTokens: item.totalTokens,
    points: dates.map((date) => ({ date, totalTokens: item.byDate.get(date) ?? 0 })),
  }));

  if (rest.length > 0) {
    let otherTotal = 0;
    const otherByDate = new Map<string, number>();
    for (const item of rest) {
      otherTotal += item.totalTokens;
      for (const date of dates) {
        const val = item.byDate.get(date) ?? 0;
        if (val > 0) otherByDate.set(date, (otherByDate.get(date) ?? 0) + val);
      }
    }
    result.push({
      key: 'other',
      providerId: 'other',
      modelId: 'other',
      totalTokens: otherTotal,
      points: dates.map((date) => ({ date, totalTokens: otherByDate.get(date) ?? 0 })),
    });
  }

  return result;
}

function collectCacheWindows(
  rows: readonly UsageRow[],
  from: Date,
  mid: Date,
  to: Date,
): Map<string, { previous: CacheWindowStats; recent: CacheWindowStats }> {
  const result = new Map<string, { previous: CacheWindowStats; recent: CacheWindowStats }>();
  for (const row of rows) {
    const at = Date.parse(row.createdAt);
    if (!Number.isFinite(at) || at < from.getTime() || at > to.getTime()) continue;
    const key = JSON.stringify([row.providerId, row.modelId]);
    let entry = result.get(key);
    if (!entry) {
      const empty = (): CacheWindowStats => ({ calls: 0, cacheReadTokens: 0, cacheDenominator: 0 });
      entry = { previous: empty(), recent: empty() };
      result.set(key, entry);
    }
    const bucket = at < mid.getTime() ? entry.previous : entry.recent;
    bucket.calls += 1;
    bucket.cacheReadTokens += nonNegativeInt(row.cacheReadTokens);
    bucket.cacheDenominator += rowCacheDenominator(row) ?? 0;
  }
  return result;
}

function buildCacheHitDropAlerts(
  rows: readonly UsageRow[],
  filter: UsageQueryFilter,
  now: Date,
): UsageCacheHitDropAlert[] {
  const rangeFrom = resolveRangeFrom(filter.range, now);
  const from = rangeFrom ?? new Date(now.getTime() - DEFAULT_CACHE_DROP_SPAN_MS);
  const span = now.getTime() - from.getTime();
  if (span <= 0) return [];
  const mid = new Date(from.getTime() + span / 2);
  const windows = collectCacheWindows(rows, from, mid, now);
  const alerts: UsageCacheHitDropAlert[] = [];
  for (const [key, entry] of windows) {
    const { previous, recent } = entry;
    if (previous.calls < CACHE_DROP_MIN_CALLS || recent.calls < CACHE_DROP_MIN_CALLS) continue;
    if (previous.cacheDenominator <= 0 || recent.cacheDenominator <= 0) continue;
    const previousRate = previous.cacheReadTokens / previous.cacheDenominator;
    const recentRate = recent.cacheReadTokens / recent.cacheDenominator;
    const drop = previousRate - recentRate;
    if (drop < CACHE_DROP_THRESHOLD) continue;
    const [providerId, modelId] = JSON.parse(key) as [string, string];
    alerts.push({
      providerId,
      modelId,
      previousRate,
      recentRate,
      dropPoints: Math.round(drop * 1000) / 10,
    });
  }
  return alerts.sort((a, b) => b.dropPoints - a.dropPoints);
}

export function queryUsageOverview(
  storage: UsageAnalyticsStorage,
  filter: UsageQueryFilter,
  options: UsageAnalyticsOptions & { budgetCurrency?: 'USD' | 'CNY' } = {},
): UsageOverviewResult {
  const now = filter.now ?? new Date();
  const from = resolveRangeFrom(filter.range, now);
  const rows = loadUsageRows(storage, filter, now);
  const costs = new Map<string, UsageRowCost>();
  const total = createAccumulator();
  const models = new Map<string, ModelAccumulator>();

  for (const row of rows) {
    const cost = rowCost(row, options);
    costs.set(row.id, cost);
    accumulateRow(total, row, cost);
    const key = JSON.stringify([row.providerId, row.modelId]);
    let model = models.get(key);
    if (!model) {
      model = { ...createAccumulator(), providerId: row.providerId, modelId: row.modelId };
      models.set(key, model);
    }
    accumulateRow(model, row, cost);
  }

  const modelLeaderboard: UsageModelLeaderboardRow[] = Array.from(models.values())
    .map((model) => ({
      providerId: model.providerId,
      modelId: model.modelId,
      calls: model.calls,
      pricedCalls: model.pricedCalls,
      subscriptionIncludedCalls: model.subscriptionIncludedCalls,
      unknownPricingCalls: model.unknownPricingCalls,
      completedCalls: model.completedCalls,
      failedCalls: model.failedCalls,
      failureRate: failureRate(model),
      outputTokens: model.outputTokens,
      weightedTokensPerSecond: weightedTokensPerSecond(model),
      approxTtftMs: approxTtftMs(model),
      cacheHitRate: cacheHitRate(model),
      reasoningTaxRatio: reasoningTaxRatio(model),
      estimatedCostUsd: model.estimatedCostUsd,
      estimatedCostCny: model.estimatedCostCny,
      isEstimated: true as const,
    }))
    .sort((a, b) => {
      if (b.estimatedCostUsd !== a.estimatedCostUsd) return (b.estimatedCostUsd ?? -1) - (a.estimatedCostUsd ?? -1);
      if (b.calls !== a.calls) return b.calls - a.calls;
      const left = `${a.providerId}::${a.modelId}`;
      const right = `${b.providerId}::${b.modelId}`;
      return left.localeCompare(right);
    });

  const monthlySpend = options.budgetCurrency ? {
    currency: options.budgetCurrency,
    amount: loadUsageRows(storage, { range: 'all' }, now, new Date(now.getFullYear(), now.getMonth(), 1))
      .reduce((total, row) => {
        if (row.createdAt > now.toISOString()) return total;
        const cost = rowCost(row, options);
        const rate = options.usdToCnyRate ?? DEFAULT_USD_TO_CNY_RATE;
        const amount = options.budgetCurrency === 'CNY'
          ? cost.costCny ?? (cost.costUsd !== null && rate > 0 && Number.isFinite(rate) ? cost.costUsd * rate : null)
          : cost.costUsd;
        return total + (amount ?? 0);
      }, 0),
  } : undefined;
  const dailySeries = buildDailySeries(rows, costs, filter, now);
  return {
    generatedAt: now.toISOString(),
    from: from ? from.toISOString() : null,
    to: now.toISOString(),
    totalCalls: total.calls,
    pricedCalls: total.pricedCalls,
    subscriptionIncludedCalls: total.subscriptionIncludedCalls,
    unknownPricingCalls: total.unknownPricingCalls,
    completedCalls: total.completedCalls,
    failedCalls: total.failedCalls,
    failureRate: failureRate(total),
    inputTokens: total.inputTokens,
    uncachedInputTokens: total.uncachedInputTokens,
    outputTokens: total.outputTokens,
    cacheReadTokens: total.cacheReadTokens,
    cacheWriteTokens: total.cacheWriteTokens,
    reasoningTokens: total.reasoningTokens,
    totalTokens: total.totalTokens,
    weightedTokensPerSecond: weightedTokensPerSecond(total),
    reasoningIncludedNote: true,
    approxTtftMs: approxTtftMs(total),
    reasoningTaxRatio: reasoningTaxRatio(total),
    cacheHitRate: cacheHitRate(total),
    estimatedCacheSavingsUsd: total.estimatedCacheSavingsUsd,
    estimatedCacheSavingsCny: total.estimatedCacheSavingsCny,
    estimatedTotalCostUsd: total.estimatedCostUsd,
    estimatedTotalCostCny: total.estimatedCostCny,
    ...(monthlySpend ? { monthlySpend } : {}),
    isEstimated: true,
    dailySeries,
    dailyModelSeries: buildDailyModelSeries(rows, dailySeries),
    modelLeaderboard,
    cacheHitDropAlerts: buildCacheHitDropAlerts(rows, filter, now),
  };
}

// ------------------------------------------------------------------ requests

function summarizeTurnError(row: UsageRow): { summary: string | null; redactedCount: number } {
  const raw = row.errorJson;
  if (typeof raw !== 'string' || !raw.trim()) return { summary: null, redactedCount: 0 };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { summary: null, redactedCount: 0 };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { summary: null, redactedCount: 0 };
  }
  const { code, detail, message, providerId, modelId } = parsed as Record<string, unknown>;
  if ((providerId && providerId !== row.providerId) || (modelId && modelId !== row.modelId)) {
    return { summary: null, redactedCount: 0 };
  }
  // 上游报错可以回显任意请求内容。请求明细只展示宿主生成的有限错误分类。
  const status = typeof detail === 'string' ? /^http_([1-5][0-9]{2})$/.exec(detail)?.[1] : null;
  const summary = status ? `HTTP ${status}` : code === 'PROVIDER_ERROR' ? 'PROVIDER_ERROR' : null;
  return { summary, redactedCount: typeof message === 'string' && message.trim() ? 1 : 0 };
}

function mapRequestItem(row: UsageRow, options: UsageAnalyticsOptions): UsageRequestItem {
  const error = summarizeTurnError(row);
  const cost = rowCost(row, options);
  return {
    id: row.id,
    callId: row.callId,
    sessionId: row.sessionId,
    turnId: row.turnId,
    projectId: row.projectId,
    sessionTitle: row.sessionTitle,
    role: row.role,
    providerId: row.providerId,
    modelId: row.modelId,
    status: row.status,
    inputTokens: row.inputTokens,
    uncachedInputTokens: row.uncachedInputTokens,
    outputTokens: row.outputTokens,
    cacheReadTokens: row.cacheReadTokens,
    cacheWriteTokens: row.cacheWriteTokens,
    reasoningTokens: row.reasoningTokens,
    totalTokens: row.totalTokens,
    outputDurationMs: row.outputDurationMs,
    totalDurationMs: row.totalDurationMs,
    contextInputTokens: row.contextInputTokens,
    contextWindowTokens: row.contextWindowTokens,
    billingStatus: cost.billingStatus,
    appliedLongContextTier: cost.appliedLongContextTier,
    appliedOffPeakDiscount: cost.appliedOffPeakDiscount,
    thresholdTokens: cost.thresholdTokens,
    discountMultiplier: cost.discountMultiplier,
    estimatedCostUsd: cost.costUsd,
    estimatedCostCny: cost.costCny,
    isEstimated: true,
    createdAt: row.createdAt,
    errorSummary: error.summary,
    redactedCount: error.redactedCount,
  };
}

function clampLimit(limit: number | undefined): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0) return DEFAULT_REQUEST_LIMIT;
  return Math.min(MAX_REQUEST_LIMIT, Math.floor(limit));
}

function clampOffset(offset: number | undefined): number {
  if (typeof offset !== 'number' || !Number.isFinite(offset) || offset < 0) return 0;
  return Math.floor(offset);
}

export function queryUsageRequests(
  storage: UsageAnalyticsStorage,
  filter: UsageQueryFilter,
  options: UsageAnalyticsOptions & { limit?: number; offset?: number } = {},
): UsageRequestsResult {
  const now = filter.now ?? new Date();
  const limit = clampLimit(options.limit);
  const offset = clampOffset(options.offset);
  const meta = storage.getStorageMeta();

  if (!isMemoryDbPath(meta.dbPath)) {
    const db = openAnalyticsDb(meta.dbPath);
    try {
      const { where, params } = buildFilterSql(filter, now);
      const countRow = db
        .prepare(`SELECT COUNT(*) AS total FROM usage_records u ${USAGE_JOINS_SQL} ${where}`)
        .get(...params) as SqlRow | undefined;
      const total = nullableNumber(countRow?.total) ?? 0;
      const rows = db
        .prepare(
          `SELECT ${USAGE_COLUMNS_SQL}, t.error_json FROM usage_records u ${USAGE_JOINS_SQL}
           LEFT JOIN turns t ON u.status = 'failed' AND t.session_id = u.session_id AND t.id = u.turn_id
           ${where}
           ORDER BY u.created_at DESC, u.rowid DESC LIMIT ? OFFSET ?`,
        )
        .all(...params, limit, offset) as SqlRow[];
      return { total, limit, offset, items: rows.map(mapSqlUsageRow).map((row) => mapRequestItem(row, options)) };
    } finally {
      db.close();
    }
  }

  const rows = loadUsageRows(storage, filter, now)
    .sort((a, b) => {
      const left = Date.parse(a.createdAt);
      const right = Date.parse(b.createdAt);
      if (left !== right) return right - left;
      return a.id.localeCompare(b.id);
    });
  return {
    total: rows.length,
    limit,
    offset,
    items: rows.slice(offset, offset + limit).map((row) => mapRequestItem(row, options)),
  };
}

// ------------------------------------------------------------------ sessions

export function queryUsageSessions(
  storage: UsageAnalyticsStorage,
  filter: UsageQueryFilter,
  options: UsageAnalyticsOptions & { limit?: number; offset?: number } = {},
): UsageSessionsResult {
  const now = filter.now ?? new Date();
  const limit = clampLimit(options.limit);
  const offset = clampOffset(options.offset);
  const sessions = new Map<string, {
    row: UsageSessionRow;
    maxRatio: number;
  }>();
  for (const usage of loadUsageRows(storage, filter, now)) {
    if (!usage.sessionId) continue;
    let entry = sessions.get(usage.sessionId);
    if (!entry) {
      entry = {
        row: {
          sessionId: usage.sessionId,
          title: usage.sessionTitle,
          projectId: usage.projectId,
          calls: 0,
          failedCalls: 0,
          totalTokens: 0,
          estimatedCostUsd: null,
          maxContextRatio: 0,
          lastActiveAt: usage.createdAt,
        },
        maxRatio: 0,
      };
      sessions.set(usage.sessionId, entry);
    }
    entry.row.calls += 1;
    if (usage.status === 'failed') entry.row.failedCalls += 1;
    entry.row.totalTokens += rowTotalTokens(usage);
    const cost = rowCost(usage, options);
    if (cost.costUsd !== null) entry.row.estimatedCostUsd = (entry.row.estimatedCostUsd ?? 0) + cost.costUsd;
    if (cost.costCny !== null) entry.row.estimatedCostCny = (entry.row.estimatedCostCny ?? 0) + cost.costCny;
    if (usage.createdAt > entry.row.lastActiveAt) entry.row.lastActiveAt = usage.createdAt;
    if (
      usage.contextInputTokens !== null &&
      usage.contextWindowTokens !== null &&
      usage.contextWindowTokens > 0
    ) {
      entry.maxRatio = Math.max(entry.maxRatio, usage.contextInputTokens / usage.contextWindowTokens);
    }
  }
  const items = Array.from(sessions.values())
    .map((entry) => ({ ...entry.row, maxContextRatio: entry.maxRatio }))
    .sort((a, b) => {
      if (b.lastActiveAt !== a.lastActiveAt) return b.lastActiveAt.localeCompare(a.lastActiveAt);
      return b.sessionId.localeCompare(a.sessionId);
    });
  return { total: items.length, limit, offset, items: items.slice(offset, offset + limit) };
}

// ------------------------------------------------------------- context health

interface RawXrayItem {
  key?: unknown;
  layer?: unknown;
  label?: unknown;
  tokens?: unknown;
  duplicateOf?: unknown;
  affectsPrefixCache?: unknown;
  injected?: unknown;
  blocked?: unknown;
}

interface RawXray {
  totalTokens?: unknown;
  prunedToolCount?: unknown;
  blockedKeys?: unknown;
  items?: unknown;
}

function readStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function parseXray(raw: unknown): RawXray | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  return raw as RawXray;
}

function mapXrayLayers(raw: RawXray): ContextHealthLayer[] {
  if (!Array.isArray(raw.items)) return [];
  const layers: ContextHealthLayer[] = [];
  for (const entry of raw.items) {
    if (typeof entry !== 'object' || entry === null) continue;
    const item = entry as RawXrayItem;
    if (typeof item.key !== 'string' || !item.key) continue;
    const tokens = nonNegativeInt(nullableNumber(item.tokens) ?? 0);
    if (tokens <= 0) continue;
    layers.push({
      key: item.key,
      layer: typeof item.layer === 'string' ? item.layer : 'unknown',
      label: typeof item.label === 'string' ? item.label : item.key,
      tokens,
      duplicateOf: typeof item.duplicateOf === 'string' ? item.duplicateOf : null,
      affectsPrefixCache: item.affectsPrefixCache === true,
    });
  }
  return layers;
}

function loadContextSnapshots(
  storage: UsageAnalyticsStorage,
  sessionIds: readonly string[],
  filter: UsageQueryFilter,
): {
  xray: Map<string, RawXray>;
  blocks: Map<string, string[]>;
  windows: Map<string, { inputTokens: number; windowTokens: number }>;
  matchingSessions: Set<string> | null;
} {
  const xray = new Map<string, RawXray>();
  const blocks = new Map<string, string[]>();
  const windows = new Map<string, { inputTokens: number; windowTokens: number }>();
  const meta = storage.getStorageMeta();
  const scoped = filter.range !== 'all' || Boolean(filter.providerId || filter.modelId);
  const now = filter.now ?? new Date();

  if (!isMemoryDbPath(meta.dbPath)) {
    const db = openAnalyticsDb(meta.dbPath);
    try {
      const { where, params } = buildFilterSql(filter, now);
      const matchingSessions = scoped
        ? new Set(db.prepare(`SELECT DISTINCT u.session_id FROM usage_records u ${USAGE_JOINS_SQL} ${where}`)
          .all(...params).flatMap((row) => typeof row.session_id === 'string' ? [row.session_id] : []))
        : null;
      const stateRows = db
        .prepare(
          `SELECT key, value_json FROM app_state
           WHERE key LIKE 'session.contextXray.v1:%' OR key LIKE 'session.contextBlocks.v1:%'`,
        )
        .all() as SqlRow[];
      for (const row of stateRows) {
        const key = String(row.key);
        let parsed: unknown;
        try {
          parsed = JSON.parse(String(row.value_json));
        } catch {
          continue;
        }
        if (key.startsWith('session.contextXray.v1:')) {
          const sessionId = key.slice('session.contextXray.v1:'.length);
          const snapshot = parseXray(parsed);
          if (snapshot) xray.set(sessionId, snapshot);
        } else {
          const sessionId = key.slice('session.contextBlocks.v1:'.length);
          blocks.set(sessionId, readStringArray(parsed));
        }
      }
      const latestRows = db
        .prepare(
          `SELECT session_id, context_input_tokens, context_window_tokens FROM (
             SELECT session_id, context_input_tokens, context_window_tokens,
                    ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY created_at DESC, rowid DESC) AS rn
             FROM usage_records
             WHERE session_id IS NOT NULL AND context_window_tokens IS NOT NULL AND context_window_tokens > 0
           ) WHERE rn = 1`,
        )
        .all() as SqlRow[];
      for (const row of latestRows) {
        const sessionId = String(row.session_id);
        const inputTokens = nullableNumber(row.context_input_tokens) ?? 0;
        const windowTokens = nullableNumber(row.context_window_tokens) ?? 0;
        if (windowTokens > 0) windows.set(sessionId, { inputTokens, windowTokens });
      }
      return { xray, blocks, windows, matchingSessions };
    } finally {
      db.close();
    }
  }

  for (const sessionId of sessionIds) {
    const snapshot = parseXray(storage.getAppState?.(`session.contextXray.v1:${sessionId}`));
    if (snapshot) xray.set(sessionId, snapshot);
    blocks.set(sessionId, readStringArray(storage.getAppState?.(`session.contextBlocks.v1:${sessionId}`)));
    const records = storage.listUsageRecords(sessionId);
    for (let index = records.length - 1; index >= 0; index -= 1) {
      const record = records[index]!;
      if (record.contextWindowTokens !== null && record.contextWindowTokens > 0) {
        windows.set(sessionId, {
          inputTokens: record.contextInputTokens ?? 0,
          windowTokens: record.contextWindowTokens,
        });
        break;
      }
    }
  }
  const matchingSessions = scoped
    ? new Set(loadRowsFromStorage(storage, filter, now).flatMap((row) => row.sessionId ? [row.sessionId] : []))
    : null;
  return { xray, blocks, windows, matchingSessions };
}

export function queryContextHealth(
  storage: UsageAnalyticsStorage,
  options: Partial<UsageQueryFilter> = {},
): ContextHealthItem[] {
  const sessions = storage
    .listAllSessions()
    .filter((session) => session.deletedAt === null)
    .filter((session) => !options.projectId || session.projectId === options.projectId);
  const snapshots = loadContextSnapshots(storage, sessions.map((session) => session.id), {
    ...options, range: options.range ?? 'all',
  });
  const items: ContextHealthItem[] = sessions
    .filter((session) => !snapshots.matchingSessions || snapshots.matchingSessions.has(session.id))
    .map((session) => {
      const raw = snapshots.xray.get(session.id) ?? null;
      const layers = raw ? mapXrayLayers(raw) : [];
      const blockedKeys = raw ? readStringArray(raw.blockedKeys) : snapshots.blocks.get(session.id) ?? [];
      const window = snapshots.windows.get(session.id);
      const estimatedTotal = raw ? nonNegativeInt(nullableNumber(raw.totalTokens) ?? 0) : 0;
      const totalTokens = window && window.inputTokens > 0 ? window.inputTokens : estimatedTotal;
      const windowTokens = window?.windowTokens ?? 0;
      const ratio = windowTokens > 0 ? totalTokens / windowTokens : 0;
      const duplicateCount = layers.filter((layer) => layer.duplicateOf !== null).length;
      const cacheBreak =
        blockedKeys.includes('memory.static') ||
        layers.some((layer) => layer.affectsPrefixCache && blockedKeys.includes(layer.key));
      return {
        sessionId: session.id,
        title: session.title,
        projectId: session.projectId,
        ratio,
        totalTokens,
        windowTokens,
        prunedToolCount: raw ? nonNegativeInt(nullableNumber(raw.prunedToolCount) ?? 0) : 0,
        duplicateCount,
        cacheBreak,
        highPressure: ratio > CONTEXT_HEALTH_PRESSURE_RATIO,
        layers,
      };
    });

  return items.sort((a, b) => {
    const severity = (item: ContextHealthItem): number =>
      (item.cacheBreak ? 4 : 0) + (item.highPressure ? 2 : 0) + (item.duplicateCount > 0 ? 1 : 0);
    const diff = severity(b) - severity(a);
    if (diff !== 0) return diff;
    if (b.ratio !== a.ratio) return b.ratio - a.ratio;
    return a.sessionId.localeCompare(b.sessionId);
  });
}

// ----------------------------------------------------------------------- CSV

function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  let text = String(value);
  if (typeof value === 'string' && (/^[\t\r\n]/.test(text) || /^[=+\-@＝＋－＠]/u.test(text.trimStart()))) {
    text = `'${text}`;
  }
  if (/[",\r\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

export function exportUsageCsv(
  storage: UsageAnalyticsStorage,
  filter: UsageQueryFilter,
  options: UsageAnalyticsOptions = {},
): string {
  const now = filter.now ?? new Date();
  const rows = loadUsageRows(storage, filter, now);
  const header = [
    'createdAt', 'sessionId', 'projectId', 'sessionTitle', 'callId', 'role',
    'providerId', 'modelId', 'status', 'inputTokens', 'uncachedInputTokens',
    'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens',
    'totalTokens', 'outputDurationMs', 'totalDurationMs', 'contextInputTokens',
    'contextWindowTokens', 'estimatedCostUsd', 'estimatedCostCny',
  ];
  const lines = [header.map(csvCell).join(',')];
  for (const row of rows) {
    const cost = rowCost(row, options);
    lines.push([
      row.createdAt,
      row.sessionId,
      row.projectId,
      row.sessionTitle,
      row.callId,
      row.role,
      row.providerId,
      row.modelId,
      row.status,
      row.inputTokens,
      row.uncachedInputTokens,
      row.outputTokens,
      row.cacheReadTokens,
      row.cacheWriteTokens,
      row.reasoningTokens,
      row.totalTokens,
      row.outputDurationMs,
      row.totalDurationMs,
      row.contextInputTokens,
      row.contextWindowTokens,
      cost.costUsd,
      cost.costCny,
    ].map(csvCell).join(','));
  }
  return lines.join('\r\n');
}

// ----------------------------------------------------------------- retention

function runDelete(dbPath: string, cutoff: string | null): UsageRetentionResult {
  if (isMemoryDbPath(dbPath)) return { deletedCount: 0, unsupportedInMemory: true };
  const db = openAnalyticsDb(dbPath, false);
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      const usage = cutoff === null
        ? db.prepare('DELETE FROM usage_records').run()
        : db.prepare('DELETE FROM usage_records WHERE created_at < ?').run(cutoff);
      const xraySql = "DELETE FROM app_state WHERE key GLOB 'session.contextXray.v1:*'";
      if (cutoff === null) db.prepare(xraySql).run();
      else db.prepare(`${xraySql} AND updated_at < ?`).run(cutoff);
      db.exec('COMMIT');
      return { deletedCount: Number(usage.changes) };
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  } finally {
    db.close();
  }
}

export function pruneUsageRetention(
  dbPath: string,
  retentionDays: number,
  now: Date = new Date(),
): UsageRetentionResult {
  if (!Number.isFinite(retentionDays) || retentionDays <= 0) {
    throw new Error('retentionDays must be a positive number');
  }
  const cutoff = new Date(now.getTime() - retentionDays * 24 * 60 * 60 * 1000).toISOString();
  return runDelete(dbPath, cutoff);
}

export function clearUsageData(dbPath: string): UsageRetentionResult {
  return runDelete(dbPath, null);
}

// Re-exported for callers that keep rule objects next to analytics consumers.
export type { LocalQuotaRule, UsageRetentionResult } from '../../shared/usage-analytics.js';
