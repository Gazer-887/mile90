import { t } from '../../shared/i18n/index.js';
import { unsupported } from '../../core/errors.js';
import type {
  DataDirMigrationPreview,
  DataDirMigrationResult,
  RelaunchAppInput,
  RelaunchAppResult,
  UsageStatsOverview,
} from '../../shared/desktop.js';
import type {
  ContextHealthItem,
  LocalQuotaRule,
  QuotaWindowQuery,
  QuotaWindowsResult,
  UsageCsvExportResult,
  UsageOverviewResult,
  UsagePageQueryInput,
  UsageQueryInput,
  UsageRequestsResult,
  UsageRetentionResult,
  UsageSessionsResult,
} from '../../shared/usage-analytics.js';
import { IPC_CHANNELS } from '../ipc-channels.js';
import {
  dataDirMigrationInputSchema,
  getUsageStatsOverviewInputSchema,
  newSessionDraftSaveInputSchema,
  quotaGetSnapshotInputSchema,
  quotaRefreshInputSchema,
  quotaSaveLocalRulesInputSchema,
  relaunchAppInputSchema,
  usageClearDataInputSchema,
  usageContextHealthInputSchema,
  usageExportCsvInputSchema,
  usagePruneRetentionInputSchema,
  usageQueryOverviewInputSchema,
  usageQueryRequestsInputSchema,
  usageQuerySessionsInputSchema,
} from '../ipc-schemas.js';
import type { IpcHandlerRegistrar, IpcInputParser } from './registration.js';

export interface DesktopDataActions {
  getUsageStatsOverview?(input?: {
    rangeDays?: 7 | 30;
  }): Promise<UsageStatsOverview> | UsageStatsOverview;
  // ---- 模型用量分析（批 6 A2）；缺省时报 UNSUPPORTED，渲染层据此隐藏视图。
  queryUsageOverview?(input?: UsageQueryInput): Promise<UsageOverviewResult> | UsageOverviewResult;
  queryUsageRequests?(input?: UsagePageQueryInput): Promise<UsageRequestsResult> | UsageRequestsResult;
  queryUsageSessions?(input?: UsagePageQueryInput): Promise<UsageSessionsResult> | UsageSessionsResult;
  queryContextHealth?(input?: UsageQueryInput): Promise<ContextHealthItem[]> | ContextHealthItem[];
  exportUsageCsv?(
    input?: UsageQueryInput,
  ): Promise<UsageCsvExportResult> | UsageCsvExportResult;
  clearUsageData?(): Promise<UsageRetentionResult> | UsageRetentionResult;
  pruneUsageRetention?(input?: {
    retentionDays?: 30 | 90 | 365 | null;
  }): Promise<UsageRetentionResult> | UsageRetentionResult;
  quotaGetSnapshot?(
    input?: QuotaWindowQuery,
  ): Promise<QuotaWindowsResult> | QuotaWindowsResult;
  quotaRefresh?(
    input?: QuotaWindowQuery,
  ): Promise<QuotaWindowsResult> | QuotaWindowsResult;
  quotaSaveLocalRules?(input: {
    rules: LocalQuotaRule[];
  }): Promise<QuotaWindowsResult> | QuotaWindowsResult;
  getNewSessionDraft?(): Promise<string> | string;
  saveNewSessionDraft?(input: {
    text: string;
  }): Promise<{ saved: boolean }> | { saved: boolean };
  previewDataDirMigration?(input: {
    targetDir: string;
  }): Promise<DataDirMigrationPreview> | DataDirMigrationPreview;
  migrateDataDir?(input: {
    targetDir: string;
    newSessionDraft?: string;
  }): Promise<DataDirMigrationResult> | DataDirMigrationResult;
  relaunchApp?(input?: RelaunchAppInput):
    | Promise<RelaunchAppResult>
    | RelaunchAppResult;
}

export function registerDataHandlers(
  registerHandler: IpcHandlerRegistrar,
  parseWithSchema: IpcInputParser,
  hostActions: DesktopDataActions,
): void {
  registerHandler(IPC_CHANNELS.USAGE_GET_OVERVIEW, (_wc, raw) => {
    if (!hostActions.getUsageStatsOverview) {
      throw unsupported(t('errors.desktop.usage'));
    }
    const input = parseWithSchema(getUsageStatsOverviewInputSchema, raw);
    return hostActions.getUsageStatsOverview(input);
  });

  // ---- 模型用量四视图查询 ----
  registerHandler(IPC_CHANNELS.USAGE_QUERY_OVERVIEW, (_wc, raw) => {
    if (!hostActions.queryUsageOverview) {
      throw unsupported(t('errors.desktop.usageAnalytics'));
    }
    const input = parseWithSchema(usageQueryOverviewInputSchema, raw);
    return hostActions.queryUsageOverview(input);
  });
  registerHandler(IPC_CHANNELS.USAGE_QUERY_REQUESTS, (_wc, raw) => {
    if (!hostActions.queryUsageRequests) {
      throw unsupported(t('errors.desktop.usageAnalytics'));
    }
    const input = parseWithSchema(usageQueryRequestsInputSchema, raw);
    return hostActions.queryUsageRequests(input);
  });
  registerHandler(IPC_CHANNELS.USAGE_QUERY_SESSIONS, (_wc, raw) => {
    if (!hostActions.queryUsageSessions) {
      throw unsupported(t('errors.desktop.usageAnalytics'));
    }
    const input = parseWithSchema(usageQuerySessionsInputSchema, raw);
    return hostActions.queryUsageSessions(input);
  });
  registerHandler(IPC_CHANNELS.USAGE_QUERY_CONTEXT_HEALTH, (_wc, raw) => {
    if (!hostActions.queryContextHealth) {
      throw unsupported(t('errors.desktop.usageAnalytics'));
    }
    const input = parseWithSchema(usageContextHealthInputSchema, raw);
    return hostActions.queryContextHealth(input);
  });
  registerHandler(IPC_CHANNELS.USAGE_EXPORT_CSV, (_wc, raw) => {
    if (!hostActions.exportUsageCsv) {
      throw unsupported(t('errors.desktop.usageExport'));
    }
    const input = parseWithSchema(usageExportCsvInputSchema, raw);
    return hostActions.exportUsageCsv(input);
  });
  registerHandler(IPC_CHANNELS.USAGE_CLEAR_DATA, (_wc, raw) => {
    if (!hostActions.clearUsageData) {
      throw unsupported(t('errors.desktop.usageClear'));
    }
    parseWithSchema(usageClearDataInputSchema, raw);
    return hostActions.clearUsageData();
  });
  registerHandler(IPC_CHANNELS.USAGE_PRUNE_RETENTION, (_wc, raw) => {
    if (!hostActions.pruneUsageRetention) {
      throw unsupported(t('errors.desktop.usageRetention'));
    }
    const input = parseWithSchema(usagePruneRetentionInputSchema, raw);
    return hostActions.pruneUsageRetention(input);
  });

  // ---- 订阅余量 ----
  registerHandler(IPC_CHANNELS.QUOTA_GET_SNAPSHOT, (_wc, raw) => {
    if (!hostActions.quotaGetSnapshot) {
      throw unsupported(t('errors.desktop.quota'));
    }
    const input = parseWithSchema(quotaGetSnapshotInputSchema, raw);
    return hostActions.quotaGetSnapshot(input);
  });
  registerHandler(IPC_CHANNELS.QUOTA_REFRESH, (_wc, raw) => {
    if (!hostActions.quotaRefresh) {
      throw unsupported(t('errors.desktop.quota'));
    }
    const input = parseWithSchema(quotaRefreshInputSchema, raw);
    return hostActions.quotaRefresh(input);
  });
  registerHandler(IPC_CHANNELS.QUOTA_SAVE_LOCAL_RULES, (_wc, raw) => {
    if (!hostActions.quotaSaveLocalRules) {
      throw unsupported(t('errors.desktop.quota'));
    }
    const input = parseWithSchema(quotaSaveLocalRulesInputSchema, raw);
    return hostActions.quotaSaveLocalRules(input);
  });

  registerHandler(IPC_CHANNELS.APP_GET_NEW_SESSION_DRAFT, () => {
    if (!hostActions.getNewSessionDraft) {
      throw unsupported(t('errors.desktop.draftRead'));
    }
    return hostActions.getNewSessionDraft();
  });
  registerHandler(IPC_CHANNELS.APP_SAVE_NEW_SESSION_DRAFT, (_wc, raw) => {
    if (!hostActions.saveNewSessionDraft) {
      throw unsupported(t('errors.desktop.draftWrite'));
    }
    const input = parseWithSchema(newSessionDraftSaveInputSchema, raw);
    return hostActions.saveNewSessionDraft(input);
  });
  registerHandler(IPC_CHANNELS.APP_PREVIEW_DATA_DIR_MIGRATION, (_wc, raw) => {
    if (!hostActions.previewDataDirMigration) {
      throw unsupported(t('errors.desktop.migrationCheck'));
    }
    const input = parseWithSchema(dataDirMigrationInputSchema, raw);
    return hostActions.previewDataDirMigration(input);
  });
  registerHandler(IPC_CHANNELS.APP_MIGRATE_DATA_DIR, (_wc, raw) => {
    if (!hostActions.migrateDataDir) {
      throw unsupported(t('errors.desktop.migration'));
    }
    const input = parseWithSchema(dataDirMigrationInputSchema, raw);
    return hostActions.migrateDataDir(input);
  });
  registerHandler(IPC_CHANNELS.APP_RELAUNCH, (_wc, raw) => {
    if (!hostActions.relaunchApp) {
      throw unsupported(t('errors.desktop.restart'));
    }
    const input = parseWithSchema(relaunchAppInputSchema, raw);
    return hostActions.relaunchApp(input);
  });
}
