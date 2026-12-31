/**
 * Host-side implementation of the usage-analytics and quota IPC surface.
 *
 * Kept out of `app-runtime.ts` (already at the per-file size ceiling) and out
 * of the IPC registration file so the handlers stay thin and the storage /
 * settings / quota wiring is testable through the same factory the desktop
 * host and the IPC harness both use.
 */
import type { HostAppRuntime } from '../app-runtime.js';
import type { UsageCostOptions } from '../../core/analytics/usage-cost.js';
import { computeUsageRowCost } from '../../core/analytics/usage-cost.js';
import {
  clearUsageData,
  exportUsageCsv,
  pruneUsageRetention,
  queryContextHealth,
  queryUsageOverview,
  queryUsageRequests,
  queryUsageSessions,
  type UsageAnalyticsStorage,
} from '../../core/analytics/usage-db.js';
import type { ProviderQuotaAdapter, QuotaUsageSample } from '../../core/provider/quota-tracker.js';
import { MODEL_METADATA_CACHE_APP_STATE_KEY } from '../../core/provider/generic-provider.js';
import type { ModelMetadata } from '../../shared/desktop.js';
import { DEFAULT_USD_TO_CNY_RATE } from '../../shared/model-pricing.js';
import type { UsageRecord } from '../../shared/contracts.js';
import type { SqliteStorage } from '../../core/sqlite-storage.js';
import type {
  LocalQuotaRule,
  QuotaWindowQuery,
  QuotaWindowsResult,
  UsageCsvExportResult,
  UsagePageQueryInput,
  UsageQueryFilter,
  UsageQueryInput,
  UsageRetentionResult,
} from '../../shared/usage-analytics.js';
import type { DesktopDataActions } from '../ipc/data.js';
import { ProviderExtrasStore } from './provider-extras-store.js';
import { getOrCreateQuotaService } from './quota-service-registry.js';
import { assertUsageDataWritable } from './usage-retention.js';

type UsageHostActions = Required<Pick<DesktopDataActions,
  | 'queryUsageOverview'
  | 'queryUsageRequests'
  | 'queryUsageSessions'
  | 'queryContextHealth'
  | 'exportUsageCsv'
  | 'clearUsageData'
  | 'pruneUsageRetention'
  | 'quotaGetSnapshot'
  | 'quotaRefresh'
  | 'quotaSaveLocalRules'
>>;

function toFilter(input?: UsageQueryInput): UsageQueryFilter {
  return {
    range: input?.range ?? '30d',
    ...(input?.projectId !== undefined ? { projectId: input.projectId } : {}),
    ...(input?.providerId !== undefined ? { providerId: input.providerId } : {}),
    ...(input?.modelId !== undefined ? { modelId: input.modelId } : {}),
  };
}

function toQuotaFilter(input?: QuotaWindowQuery): { providerId?: string | null; modelId?: string | null } {
  return {
    ...(input?.providerId !== undefined ? { providerId: input.providerId } : {}),
    ...(input?.modelId !== undefined ? { modelId: input.modelId } : {}),
  };
}

function suggestedCsvFilename(range: UsageQueryFilter['range'], now = new Date()): string {
  const stamp = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, '0'),
    String(now.getDate()).padStart(2, '0'),
  ].join('');
  return `jiushililu-usage-${range}-${stamp}.csv`;
}

/**
 * Flatten every recorded call into quota samples. Local rules evaluate the same
 * rows the analytics views show, so a rule and the overview cannot disagree
 * about which call belongs to a window.
 */
function collectQuotaSamples(
  storage: SqliteStorage,
  options: UsageCostOptions,
): QuotaUsageSample[] {
  const samples: QuotaUsageSample[] = [];
  const push = (record: UsageRecord): void => {
    samples.push({
      providerId: record.providerId,
      modelId: record.modelId,
      createdAt: record.createdAt,
      requests: 1,
      tokens: record.totalTokens ?? ((record.inputTokens ?? 0) + (record.outputTokens ?? 0)),
      costUsd: computeUsageRowCost(record, options).costUsd,
    });
  };
  for (const session of storage.listAllSessions()) {
    for (const record of storage.listUsageRecords(session.id)) push(record);
  }
  for (const record of storage.listGlobalUsageRecords()) push(record);
  return samples;
}

export function createRuntimeUsageCostOptions(runtime: Pick<HostAppRuntime, 'storage' | 'getSettings'>): UsageCostOptions {
  const storage = runtime.storage;
  const pricingExtras = new ProviderExtrasStore(storage);
  const cache = storage.getAppState(MODEL_METADATA_CACHE_APP_STATE_KEY) as {
    providers?: Record<string, ModelMetadata[]>;
  } | null;
  const prices = new Map<string, Map<string, NonNullable<ModelMetadata['pricing']>>>();
  for (const [providerId, models] of Object.entries(cache?.providers ?? {})) {
    if (!Array.isArray(models)) continue;
    prices.set(providerId, new Map(models.flatMap(model =>
      typeof model?.modelId === 'string' && model.pricing ? [[model.modelId, model.pricing]] : [])));
  }
  let providerPresets: Record<string, string | null | undefined> | undefined;
  try {
    const configs = storage.listProviderConfigs?.();
    if (Array.isArray(configs)) {
      const map: Record<string, string | null | undefined> = Object.create(null);
      for (const config of configs) {
        if (config && typeof config.id === 'string' && config.id) map[config.id] = config.presetId;
      }
      providerPresets = map;
    }
  } catch {
    providerPresets = undefined;
  }
  return {
    providerPresets,
    catalogSnapshot: pricingExtras.getPricingCatalogSnapshot(),
    pricingOverrides: pricingExtras.listModelPricingOverrides(),
    apiPricing: (providerId, modelId) => prices.get(providerId)?.get(modelId) ?? null,
    usdToCnyRate: runtime.getSettings().usdToCnyRate ?? DEFAULT_USD_TO_CNY_RATE,
  };
}

export function createRuntimeUsageHostActions(
  runtime: HostAppRuntime, adapters: readonly ProviderQuotaAdapter[] = [],
): UsageHostActions {
  const storage = runtime.storage;
  const analyticsStorage = storage as UsageAnalyticsStorage;
  const costOptions = () => createRuntimeUsageCostOptions(runtime);
  const dbPath = (): string => storage.getStorageMeta().dbPath;
  const quota = () => getOrCreateQuotaService({
    storage,
    getSettings: () => runtime.getSettings(),
    adapters,
  });
  /**
   * Local quota windows are derived from usage rows. After a delete, leaving
   * the cached estimates untouched would show quantities the user just erased.
   */
  const refreshLocalEstimates = (): void => {
    try {
      const service = quota();
      const hasRules = runtime.getSettings().localQuotaRules.length > 0;
      if (hasRules || service.listWindows().some((window) => window.source === 'local-estimate')) {
        service.refreshLocalEstimates(hasRules ? collectQuotaSamples(storage, costOptions()) : []);
      }
    } catch {
      // Quota cache refresh is best-effort; the delete result is the contract.
    }
  };

  const refreshQuota = async (input?: QuotaWindowQuery): Promise<QuotaWindowsResult> => {
    const service = quota();
    const providerId = input?.providerId ?? null;
    for (const config of service.listAdapters().length ? storage.listProviderConfigs() : []) {
      if (providerId && config.id !== providerId) continue;
      await service.fetchQuota({
        providerId: config.id,
        baseUrl: config.baseUrl,
        protocol: config.protocol,
      });
    }
    refreshLocalEstimates();
    return { windows: service.listWindows(toQuotaFilter(input)) };
  };

  return {
    queryUsageOverview: (input?: UsageQueryInput) => {
      const budget = runtime.getSettings().usageMonthlyBudget;
      return queryUsageOverview(analyticsStorage, toFilter(input), {
        ...costOptions(),
        ...(budget.amount !== null ? { budgetCurrency: budget.currency } : {}),
      });
    },
    queryUsageRequests: (input?: UsagePageQueryInput) =>
      queryUsageRequests(analyticsStorage, toFilter(input), {
        ...costOptions(),
        limit: input?.limit,
        offset: input?.offset,
      }),
    queryUsageSessions: (input?: UsagePageQueryInput) =>
      queryUsageSessions(analyticsStorage, toFilter(input), {
        ...costOptions(),
        limit: input?.limit,
        offset: input?.offset,
      }),
    queryContextHealth: (input?: UsageQueryInput) =>
      queryContextHealth(analyticsStorage, input),
    exportUsageCsv: (input?: UsageQueryInput): UsageCsvExportResult => {
      const filter = toFilter(input);
      return {
        csv: exportUsageCsv(analyticsStorage, filter, costOptions()),
        suggestedFilename: suggestedCsvFilename(filter.range),
      };
    },
    clearUsageData: (): UsageRetentionResult => {
      assertUsageDataWritable(runtime.layout);
      const result = clearUsageData(dbPath());
      refreshLocalEstimates();
      return result;
    },
    pruneUsageRetention: (input?: { retentionDays?: 30 | 90 | 365 | null }): UsageRetentionResult => {
      const retentionDays = input?.retentionDays === undefined
        ? runtime.getSettings().usageRetentionDays
        : input.retentionDays;
      if (!retentionDays) return { deletedCount: 0 };
      assertUsageDataWritable(runtime.layout);
      const result = pruneUsageRetention(dbPath(), retentionDays);
      refreshLocalEstimates();
      return result;
    },
    quotaGetSnapshot: (input?: QuotaWindowQuery): QuotaWindowsResult => {
      refreshLocalEstimates();
      return { windows: quota().listWindows(toQuotaFilter(input)) };
    },
    quotaRefresh: refreshQuota,
    quotaSaveLocalRules: (input: { rules: LocalQuotaRule[] }): QuotaWindowsResult => {
      // Persist first so the service's `getSettings()` sees the new rules.
      runtime.updateSettings({ localQuotaRules: input.rules });
      const service = quota();
      service.refreshLocalEstimates(collectQuotaSamples(storage, costOptions()));
      return { windows: service.listWindows() };
    },
  };
}
