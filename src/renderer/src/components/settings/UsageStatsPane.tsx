import { useI18n } from '@renderer/i18n';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Info, RefreshCw } from 'lucide-react';
import type { AppSettings } from '@renderer/types/bridge';
import type { Project, ProviderConfigPublic } from '@shared/contracts';
import type {
  ContextHealthItem,
  LocalQuotaRule,
  QuotaWindow,
  UsageOverviewResult,
  UsageQueryFilter,
  UsageRequestsResult,
  UsageSessionsResult,
} from '@shared/usage-analytics';
import {
  getModelPricingCatalogStatus,
  refreshModelPricingCatalog,
  resetModelPricingCatalog,
  copyTextToClipboard,
  exportUsageCsv,
  getBridgeOrNull,
  queryContextHealth,
  queryUsageOverview,
  queryUsageRequests,
  queryUsageSessions,
  quotaGetSnapshot,
  quotaRefresh,
  quotaSaveLocalRules,
} from '@renderer/services/host-bridge';
import { Button } from '@renderer/components/ui/Button';
import type { PricingCatalogStatus, PricingCatalogError } from '@shared/model-pricing';
import { ErrorBanner } from '@renderer/components/common/ErrorBanner';
import type { SettingsSectionId } from './sections/SettingsNavigation';
import type { UsageStatsOverview } from '@shared/desktop';
import { LegacyUsageStatsView, type LegacyUsageStatsViewProps } from './usage/LegacyUsageStatsView';
import { usePrivacyMask } from './usage/privacy-mask';
import { UsageFilterBar } from './usage/UsageFilterBar';
import { UsageOverviewTab } from './usage/UsageOverviewTab';
import { UsagePagination, UsageRequestsTab } from './usage/UsageRequestsTab';
import { UsageSessionsTab } from './usage/UsageSessionsTab';
import { UsageContextTab } from './usage/UsageContextTab';
import { UsageQuotaRulesModal } from './usage/UsageQuotaRulesModal';

export {
  buildClampedSmoothPath,
  buildHeatmapGrid,
  formatCompactCnTokens,
  formatDurationCn,
  formatSharePercent,
  TREND_SERIES_PALETTE,
} from './usage/LegacyUsageStatsView';
export type {
  ActivityViewMode,
  ChartPoint,
  HeatmapCellData,
  HeatmapGridModel,
  HeatmapMonthLabel,
  LegacyUsageStatsViewProps,
} from './usage/LegacyUsageStatsView';

export type UsageTabId = 'overview' | 'requests' | 'sessions' | 'context';

const TABS: ReadonlyArray<readonly [UsageTabId, 'settings.a.usageV2.tab.overview' | 'settings.a.usageV2.tab.requests' | 'settings.a.usageV2.tab.sessions' | 'settings.a.usageV2.tab.context']> = [
  ['overview', 'settings.a.usageV2.tab.overview'],
  ['requests', 'settings.a.usageV2.tab.requests'],
  ['sessions', 'settings.a.usageV2.tab.sessions'],
  ['context', 'settings.a.usageV2.tab.context'],
];

export interface UsageStatsPaneProps extends LegacyUsageStatsViewProps {
  settings?: AppSettings;
  projects?: Project[];
  providers?: ProviderConfigPublic[];
  activeSessionId?: string | null;
  onUpdateSettings?: (patch: Partial<Pick<AppSettings, 'privacyMaskEnabled' | 'localQuotaRules' | 'usageMonthlyBudget'>>) => Promise<boolean> | void;
  onJumpToSessionTurn?: (sessionId: string, turnId: string) => void;
  onJumpToSession?: (sessionId: string) => void;
  onNavigateSection?: (section: SettingsSectionId) => void;
  initialTab?: UsageTabId;
  initialFilter?: UsageQueryFilter;
}

function shouldUseLegacyView(props: UsageStatsPaneProps): boolean {
  if (props.initialOverview !== undefined || Boolean(props.initialError) || Boolean(props.initialUnsupported)) {
    return true;
  }
  // 旧宿主（或旧渲染测试桩）只暴露 `getUsageStatsOverview`；新宿主的四视图
  // 一定有 `queryUsageOverview`。按能力选择视图，避免把旧端直接判为「不支持」。
  const bridge = getBridgeOrNull();
  return Boolean(
    bridge
    && typeof bridge.getUsageStatsOverview === 'function'
    && typeof bridge.queryUsageOverview !== 'function',
  );
}

export const UsageStatsPane: React.FC<UsageStatsPaneProps> = (props) => {
  if (shouldUseLegacyView(props)) {
    return <LegacyUsageStatsView {...props} />;
  }
  return <UsageStatsDashboard {...props} />;
};

const errorKeys = {
  PRICING_INVALID_URL: 'settings.catalog.PRICING_INVALID_URL',
  PRICING_BLOCKED_HOST: 'settings.catalog.PRICING_BLOCKED_HOST',
  PRICING_REDIRECT_BLOCKED: 'settings.catalog.PRICING_REDIRECT_BLOCKED',
  PRICING_HTTP_ERROR: 'settings.catalog.PRICING_HTTP_ERROR',
  PRICING_TOO_LARGE: 'settings.catalog.PRICING_TOO_LARGE',
  PRICING_INVALID_PAYLOAD: 'settings.catalog.PRICING_INVALID_PAYLOAD',
  PRICING_TIMEOUT: 'settings.catalog.PRICING_TIMEOUT',
  PRICING_FETCH_FAILED: 'settings.catalog.PRICING_FETCH_FAILED',
} as const;

function PricingCatalogCard({ onUpdated }: { onUpdated: () => void }) {
  const { t, locale } = useI18n();
  const bridgeAvailable = Boolean(getBridgeOrNull()?.getModelPricingCatalogStatus);
  const [status, setStatus] = useState<PricingCatalogStatus | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [url, setUrl] = useState('');
  const [error, setError] = useState<PricingCatalogError | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  useEffect(() => {
    if (!bridgeAvailable) return undefined;
    let active = true;
    setLoadFailed(false);
    void getModelPricingCatalogStatus().then(value => {
      if (!active) return;
      if (value) {
        setStatus(value);
        setUrl(value.savedUrl ?? '');
      } else setLoadFailed(true);
    }).catch(() => {
      if (active) setLoadFailed(true);
    });
    return () => { active = false; };
  }, [bridgeAvailable, loadAttempt]);

  if (!bridgeAvailable) return null;
  if (!status) {
    return (
      <section className="min-w-0 space-y-2 rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-island)] p-3 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
        <strong className="text-[length:var(--fs-sm)] text-[var(--text-primary)]">{t('settings.catalog.title')}</strong>
        {loadFailed ? (
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <span role="alert" className="text-[var(--status-danger)]">{t('settings.catalog.loadFailed')}</span>
            <Button size="sm" variant="ghost" onClick={() => setLoadAttempt(value => value + 1)}>
              {t('settings.modelPricing.retry')}
            </Button>
          </div>
        ) : (
          <p role="status" className="m-0">{t('settings.modelPricing.loading')}</p>
        )}
      </section>
    );
  }
  const { coverage, customSnapshot } = status;
  const update = async (reset: boolean) => {
    if (pending.current || (!reset && !url.trim())) return;
    pending.current = true;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = reset ? { ok: true as const, status: await resetModelPricingCatalog() }
        : await refreshModelPricingCatalog({ url: url.trim() });
      setStatus(result.status);
      if (!result.ok) {
        setError(result.error);
        return;
      }
      setUrl(result.status.savedUrl ?? '');
      setNotice(t(reset ? 'settings.catalog.resetDone' : 'settings.catalog.updated'));
      onUpdated();
      window.dispatchEvent?.(new Event('pricing-catalog-changed'));
    } catch {
      setError('PRICING_FETCH_FAILED');
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };
  const sourceHost = customSnapshot && URL.canParse(customSnapshot.sourceUrl)
    ? new URL(customSnapshot.sourceUrl).host : null;
  const fetchedLabel = customSnapshot && Number.isFinite(Date.parse(customSnapshot.fetchedAt))
    ? new Date(customSnapshot.fetchedAt).toLocaleString(locale) : '';

  return (
    <section aria-busy={busy || undefined}
      className="min-w-0 space-y-2 rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-island)] p-3 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <strong className="text-[length:var(--fs-sm)] text-[var(--text-primary)]">{t('settings.catalog.title')}</strong>
        <span>{status.source === 'custom' ? t('settings.catalog.custom') : t('settings.catalog.bundled')}</span>
        <span>{t('settings.catalog.date', { date: status.effectiveDate })}</span>
        <span>{t('settings.catalog.coverage', {
          covered: coverage.covered, total: coverage.total, percent: Math.round(coverage.ratio * 1000) / 10,
        })}</span>
        {customSnapshot && (sourceHost || fetchedLabel) && (
          <span className="break-all">{[sourceHost, fetchedLabel].filter(Boolean).join(' · ')}</span>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <input type="url" maxLength={2048} value={url} disabled={busy} aria-label={t('settings.catalog.url')}
          className="h-8 min-w-0 flex-[1_1_16rem] rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2 text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--focus-ring)] focus:outline-none"
          placeholder={t('settings.catalog.placeholder')}
          onChange={event => { setUrl(event.target.value); if (error) setError(null); }} />
        <Button size="sm" variant="primary" loading={busy} disabled={!url.trim()} onClick={() => void update(false)}>
          {t('settings.catalog.refresh')}
        </Button>
        <Button size="sm" variant="ghost" disabled={busy || status.source !== 'custom'} onClick={() => void update(true)}>
          {t('settings.catalog.reset')}
        </Button>
      </div>
      {(busy || notice) && <p role="status" className="m-0">
        {busy ? t('settings.catalog.busy') : notice}
      </p>}
      {error && <p role="alert" className="m-0 text-[var(--status-danger)]">
        {t(errorKeys[error])} {t('settings.catalog.kept')}
      </p>}
    </section>
  );
}

function toQueryInput(filter: UsageQueryFilter) {
  return {
    range: filter.range,
    projectId: filter.projectId ?? null,
    providerId: filter.providerId ?? null,
    modelId: filter.modelId ?? null,
  };
}

/** 导出 CSV：优先浏览器 Blob 下载；不可用时退回剪贴板，避免把结果静默丢掉。 */
export function downloadCsvFile(filename: string, csv: string): boolean {
  try {
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    anchor.rel = 'noopener';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    return true;
  } catch {
    return false;
  }
}

const PAGE_SIZE = 20;
const SESSION_PAGE_SIZE = 50;

const UsageStatsDashboard: React.FC<UsageStatsPaneProps> = ({
  settings,
  projects = [],
  providers = [],
  onUpdateSettings,
  onJumpToSessionTurn,
  onJumpToSession,
  onNavigateSection,
  initialTab = 'overview',
  initialFilter,
}) => {
  const { t } = useI18n();
  const privacy = usePrivacyMask();
  const [tab, setTab] = useState<UsageTabId>(initialTab);
  const [filter, setFilter] = useState<UsageQueryFilter>(() => initialFilter ?? { range: '30d' });
  const [privacyMaskEnabled, setPrivacyMaskEnabled] = useState<boolean>(
    settings?.privacyMaskEnabled ?? privacy.enabled,
  );
  const [overview, setOverview] = useState<UsageOverviewResult | null>(null);
  const [requests, setRequests] = useState<UsageRequestsResult | null>(null);
  const [sessions, setSessions] = useState<UsageSessionsResult | null>(null);
  const [contextItems, setContextItems] = useState<ContextHealthItem[]>([]);
  // 逐日分模型序列与 52 周热力图来自既有的 getUsageStatsOverview（同一宿主、只读），
  // 新概览 DTO 没有逐日分模型明细，不能按占比反推，所以单独取一份真实数据。
  const [activityOverview, setActivityOverview] = useState<UsageStatsOverview | null>(null);
  const [quotaWindows, setQuotaWindows] = useState<QuotaWindow[]>([]);
  const [loading, setLoading] = useState(true);
  const [requestsLoading, setRequestsLoading] = useState(false);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [unsupported, setUnsupported] = useState(false);
  const [page, setPage] = useState(0);
  const [sessionPage, setSessionPage] = useState(0);
  const [refreshToken, setRefreshToken] = useState(0);
  const [rulesOpen, setRulesOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const mountedRef = useRef(true);

  const supported = useMemo(
    () => Boolean(getBridgeOrNull()?.queryUsageOverview),
    [],
  );
  const budgetAmount = settings?.usageMonthlyBudget.amount;
  const budgetCurrency = settings?.usageMonthlyBudget.currency;

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    setPrivacyMaskEnabled(settings?.privacyMaskEnabled ?? privacy.enabled);
  }, [settings?.privacyMaskEnabled, privacy.enabled]);

  useEffect(() => {
    if (!supported) {
      setUnsupported(true);
      setLoading(false);
      return undefined;
    }
    let dead = false;
    setLoading(true);
    setError(null);
    const input = toQueryInput(filter);
    const legacyRange: 7 | 30 = filter.range === '7d' || filter.range === 'today' ? 7 : 30;
    const legacyPromise = (() => {
      const bridge = getBridgeOrNull();
      if (typeof bridge?.getUsageStatsOverview !== 'function') return Promise.resolve(null);
      return bridge.getUsageStatsOverview({ rangeDays: legacyRange }).catch(() => null);
    })();
    Promise.allSettled([
      queryUsageOverview(input),
      queryContextHealth(input),
      quotaGetSnapshot(input.providerId || input.modelId ? {
        providerId: input.providerId, modelId: input.modelId,
      } : undefined),
      legacyPromise,
    ]).then((results) => {
      if (dead || !mountedRef.current) return;
      const [overviewResult, contextResult, quotaResult, legacyResult] = results;
      let sawUnsupported = false;
      if (overviewResult.status === 'fulfilled') {
        if (overviewResult.value) setOverview(overviewResult.value);
        else sawUnsupported = true;
      }
      if (contextResult.status === 'fulfilled') {
        if (contextResult.value) setContextItems(contextResult.value);
        else sawUnsupported = true;
      }
      if (quotaResult.status === 'fulfilled') {
        if (quotaResult.value) setQuotaWindows(quotaResult.value.windows);
        else sawUnsupported = true;
      }
      if (legacyResult?.status === 'fulfilled' && legacyResult.value) {
        setActivityOverview(legacyResult.value);
      }
      setUnsupported(sawUnsupported);
      const failure = results.find((result) => result.status === 'rejected');
      if (failure?.status === 'rejected') setError(failure.reason);
      setLoading(false);
    });
    return () => { dead = true; };
  }, [supported, filter, refreshToken, budgetAmount, budgetCurrency]);

  useEffect(() => {
    if (!supported) return undefined;
    let dead = false;
    setRequestsLoading(true);
    const input = toQueryInput(filter);
    queryUsageRequests({ ...input, limit: PAGE_SIZE, offset: page * PAGE_SIZE })
      .then((result) => {
        if (dead || !mountedRef.current) return;
        if (result) {
          setRequests(result);
          setPage(Math.min(page, Math.max(0, Math.ceil(result.total / PAGE_SIZE) - 1)));
        } else setUnsupported(true);
      })
      .catch((failure: unknown) => {
        if (!dead && mountedRef.current) {
          setRequests(null);
          setError(failure);
        }
      })
      .finally(() => {
        if (!dead && mountedRef.current) setRequestsLoading(false);
      });
    return () => { dead = true; };
  }, [supported, filter, page, refreshToken]);

  useEffect(() => {
    if (!supported || tab !== 'sessions') return undefined;
    let dead = false;
    setSessionsLoading(true);
    void queryUsageSessions({
      ...toQueryInput(filter), limit: SESSION_PAGE_SIZE, offset: sessionPage * SESSION_PAGE_SIZE,
    }).then((result) => {
      if (dead) return;
      setSessions(result);
      if (result) setSessionPage(Math.min(sessionPage, Math.max(0, Math.ceil(result.total / SESSION_PAGE_SIZE) - 1)));
    }).catch((failure: unknown) => {
      if (!dead) {
        setSessions(null);
        setError(failure);
      }
    }).finally(() => {
      if (!dead) setSessionsLoading(false);
    });
    return () => { dead = true; };
  }, [supported, tab, filter, sessionPage, refreshToken]);

  const updateFilter = (next: UsageQueryFilter) => {
    setFilter(next);
    setPage(0);
    setSessionPage(0);
    // R46 B#33：换筛选后旧请求明细立即失效，避免「看着新筛选、点开却是上一份数据」。
    setRequests(null);
    setSessions(null);
    setContextItems([]);
  };

  const handleRefresh = () => {
    void quotaRefresh({
      providerId: filter.providerId ?? null, modelId: filter.modelId ?? null,
    }).then(() => {
      if (mountedRef.current) setRefreshToken((value) => value + 1);
    }).catch((failure: unknown) => {
      if (mountedRef.current) setError(failure);
    });
  };

  const handleTogglePrivacy = () => {
    const next = !privacyMaskEnabled;
    setPrivacyMaskEnabled(next);
    if (settings && onUpdateSettings) {
      void Promise.resolve(onUpdateSettings({ privacyMaskEnabled: next })).then((saved) => {
        if (saved === false && mountedRef.current) setPrivacyMaskEnabled(!next);
      }, (failure: unknown) => {
        if (!mountedRef.current) return;
        setPrivacyMaskEnabled(!next);
        setError(failure);
      });
    }
  };

  const handleExport = async () => {
    if (exporting) return;
    setExporting(true);
    setError(null);
    setNotice(null);
    try {
      const result = await exportUsageCsv(toQueryInput(filter));
      if (!result) {
        setUnsupported(true);
        return;
      }
      const downloaded = downloadCsvFile(result.suggestedFilename, result.csv);
      if (!downloaded) {
        const copied = await copyTextToClipboard(result.csv);
        setNotice(copied
          ? t('settings.a.usageV2.exportCopied')
          : t('settings.a.usageV2.exportFailed'));
      }
    } catch (failure) {
      setError(failure);
    } finally {
      if (mountedRef.current) setExporting(false);
    }
  };

  const drillDown = (providerId: string, modelId: string) => {
    updateFilter({ ...filter, providerId, modelId });
    setTab('overview');
  };

  const saveRules = async (rules: LocalQuotaRule[]) => {
    if (settings && onUpdateSettings) {
      if (await onUpdateSettings({ localQuotaRules: rules }) === false) throw new Error();
    }
    const result = await quotaSaveLocalRules({ rules });
    if (result) {
      setQuotaWindows(result.windows.filter((window) =>
        (!filter.providerId || window.providerId === filter.providerId)
        && (!filter.modelId || !window.modelId || window.modelId === filter.modelId)));
    }
  };

  const saveBudget = async (budget: { amount: number | null; currency: 'USD' | 'CNY' }) => {
    if (settings && onUpdateSettings) {
      if (await onUpdateSettings({ usageMonthlyBudget: budget }) === false) throw new Error();
    }
  };

  return (
    <section className="space-y-4" aria-label={t('settings.a.usageV2.title')}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="m-0 text-[length:var(--fs-lg)] font-semibold text-[var(--text-primary)]">
          {t('settings.a.usageV2.title')}
        </h2>
        <div
          className="inline-flex flex-wrap items-center p-0.5 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)]"
          role="tablist"
          aria-label={t('settings.a.usageV2.tabs')}
        >
          {TABS.map(([id, labelKey]) => {
            const active = tab === id;
            return (
              <button
                key={id}
                type="button"
                role="tab"
                data-testid={`usage-tab-${id}`}
                aria-selected={active}
                aria-controls={`usage-panel-${id}`}
                onClick={() => setTab(id)}
                className={[
                  'px-3 py-1 rounded-[var(--radius-tag)] text-[length:var(--fs-xs)] font-medium border-0 cursor-pointer transition-colors',
                  active
                    ? 'bg-[var(--bg-island)] text-[var(--text-primary)] shadow-xs'
                    : 'bg-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                ].join(' ')}
              >
                {t(labelKey)}
              </button>
            );
          })}
        </div>
      </div>

      {!supported || unsupported ? (
        <div className="rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/55 p-5 space-y-1.5">
          <div className="flex items-center gap-2 text-[length:var(--fs-base)] font-medium text-[var(--text-primary)]">
            <Info className="icon-16 text-[var(--text-muted)]" aria-hidden="true" />
            {t('settings.a.usageV2.unavailable')}
          </div>
          <p className="m-0 text-[length:var(--fs-sm)] text-[var(--text-secondary)]">
            {t('settings.a.usageV2.openDesktop')}
          </p>
        </div>
      ) : null}

      {error ? (
        <ErrorBanner
          error={error}
          title={t('settings.a.usageV2.loadFailed')}
          actionLabel={t('settings.a.retry')}
          onAction={handleRefresh}
        />
      ) : null}

      {notice ? (
        <div role="status" className="rounded-[var(--radius-tag)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3 py-2 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
          {notice}
        </div>
      ) : null}

      {supported && !unsupported ? (
        <UsageFilterBar
          filter={filter}
          onChange={updateFilter}
          projects={projects}
          providers={providers}
          privacyMaskEnabled={privacyMaskEnabled}
          onTogglePrivacy={handleTogglePrivacy}
          onExport={() => void handleExport()}
          exporting={exporting}
          onRefresh={handleRefresh}
          loading={requestsLoading || loading}
          onOpenQuotaRules={() => setRulesOpen(true)}
        />
      ) : null}

      {supported && !unsupported && (
        <PricingCatalogCard onUpdated={() => { if (mountedRef.current) setRefreshToken(value => value + 1); }} />
      )}

      {!supported || unsupported ? null : loading && !overview ? (
        <div
          className="flex items-center gap-2.5 rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/55 p-6 text-[length:var(--fs-sm)] text-[var(--text-secondary)]"
          aria-busy="true"
        >
          <RefreshCw className="icon-16 animate-spin" aria-hidden="true" />
          <span>{t('settings.a.usageV2.loading')}</span>
        </div>
      ) : (
        <>
          {tab === 'overview' ? (
            <div id="usage-panel-overview" role="tabpanel" aria-label={t('settings.a.usageV2.tab.overview')}>
              <UsageOverviewTab
                overview={overview}
                activityOverview={activityOverview}
                hasScopedFilter={Boolean(filter.projectId || filter.providerId || filter.modelId)}
                quotaWindows={quotaWindows}
                loading={loading}
                privacyMaskEnabled={privacyMaskEnabled}
                monthlyBudget={settings?.usageMonthlyBudget ?? { amount: null, currency: 'USD' }}
                onDrillDown={drillDown}
                onOpenQuotaRules={() => setRulesOpen(true)}
                onQuickPricing={onNavigateSection ? () => onNavigateSection('models') : undefined}
              />
            </div>
          ) : null}
          {tab === 'requests' ? (
            <div id="usage-panel-requests" role="tabpanel" aria-label={t('settings.a.usageV2.tab.requests')}>
              <UsageRequestsTab
                result={requests}
                page={page}
                pageSize={PAGE_SIZE}
                loading={requestsLoading}
                privacyMaskEnabled={privacyMaskEnabled}
                onPageChange={setPage}
                onJumpToTurn={onJumpToSessionTurn}
              />
            </div>
          ) : null}
          {tab === 'sessions' ? (
            <div id="usage-panel-sessions" role="tabpanel" aria-label={t('settings.a.usageV2.tab.sessions')}>
              <UsageSessionsTab
                result={sessions}
                loading={sessionsLoading}
                privacyMaskEnabled={privacyMaskEnabled}
                onJumpToSession={onJumpToSession}
              />
              {(sessions?.total ?? 0) > SESSION_PAGE_SIZE || sessionPage > 0 ? (
                <UsagePagination
                  total={sessions?.total ?? 0}
                  page={sessionPage}
                  pageSize={SESSION_PAGE_SIZE}
                  loading={sessionsLoading}
                  onPageChange={setSessionPage}
                />
              ) : null}
            </div>
          ) : null}
          {tab === 'context' ? (
            <div id="usage-panel-context" role="tabpanel" aria-label={t('settings.a.usageV2.tab.context')}>
              <UsageContextTab
                items={contextItems}
                loading={loading}
                privacyMaskEnabled={privacyMaskEnabled}
                onOpenSettings={onNavigateSection}
                onJumpToSession={onJumpToSession}
              />
            </div>
          ) : null}
        </>
      )}

      <UsageQuotaRulesModal
        privacyMaskEnabled={privacyMaskEnabled}
        open={rulesOpen}
        onOpenChange={setRulesOpen}
        rules={settings?.localQuotaRules ?? []}
        monthlyBudget={settings?.usageMonthlyBudget ?? { amount: null, currency: 'USD' }}
        providers={providers}
        onSaveRules={saveRules}
        onSaveBudget={saveBudget}
      />
    </section>
  );
};
