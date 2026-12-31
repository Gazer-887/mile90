import { useI18n } from '@renderer/i18n';
import React, { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Clock3, Gauge, PiggyBank, Tag, Zap } from 'lucide-react';
import type { Locale, TranslationKey } from '@shared/i18n';
import { quotaRemainingPercent } from '@shared/usage-analytics';
import type {
  QuotaSource,
  QuotaUnit,
  QuotaWindow,
  QuotaWindowKind,
  UsageOverviewResult,
} from '@shared/usage-analytics';
import type { UsageStatsModelSeries, UsageStatsOverview } from '@shared/desktop';
import { attachHorizontalWheel } from '@renderer/utils/horizontal-wheel';
import {
  HEATMAP_LEVEL_COLORS,
  buildHeatmapGrid,
  formatCompactCnTokens,
  type ActivityViewMode,
} from './LegacyUsageStatsView';
import { maskMoney } from './privacy-mask';

const SOURCE_KEYS = {
  'live-api': 'settings.a.usageV2.quota.source.live-api',
  'response-header': 'settings.a.usageV2.quota.source.response-header',
  'gateway-sync': 'settings.a.usageV2.quota.source.gateway-sync',
  'local-estimate': 'settings.a.usageV2.quota.source.local-estimate',
} as const satisfies Record<QuotaSource, TranslationKey>;

const KIND_KEYS = {
  subscription: 'settings.a.usageV2.quota.kind.subscription',
  wallet: 'settings.a.usageV2.quota.kind.wallet',
  local: 'settings.a.usageV2.quota.kind.local',
} as const satisfies Record<QuotaWindowKind, TranslationKey>;

const HEADER_KEYS = {
  requests: 'settings.a.usageV2.quota.header.requests',
  tokens: 'settings.a.usageV2.quota.header.tokens',
  'input-tokens': 'settings.a.usageV2.quota.header.input',
  'output-tokens': 'settings.a.usageV2.quota.header.output',
  'cached-tokens': 'settings.a.usageV2.quota.header.cached',
  'retry-after': 'settings.a.usageV2.quota.header.cooldown',
} as const;

/** 多模型分色盘（花信彩墨）：同一色序在柱图、图例与占比条之间保持一致。 */
const SERIES_COLORS = [
  'var(--chart-series-1)',
  'var(--chart-series-2)',
  'var(--chart-series-3)',
  'var(--chart-series-4)',
  'var(--chart-series-5)',
  'var(--chart-series-6)',
] as const;

const TOKEN_KIND_COLORS = {
  input: 'var(--chart-series-1)',
  output: 'var(--chart-series-2)',
  cache: 'var(--chart-series-3)',
  rest: 'var(--chart-series-4)',
} as const;

const HEATMAP_CELL = 11;
const HEATMAP_GAP = 3;
const HEATMAP_STEP = HEATMAP_CELL + HEATMAP_GAP;
const HEATMAP_WEEKS = 52;
const HEATMAP_DAYS = 7;

export function formatUsdValue(
  value: number | null | undefined,
  locale: string,
  currency: 'USD' | 'CNY' = 'USD',
): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  try {
    return new Intl.NumberFormat(locale, {
      style: 'currency',
      currency,
      maximumFractionDigits: Math.abs(value) >= 100 ? 0 : 2,
    }).format(value);
  } catch {
    return `${currency === 'CNY' ? '¥' : '$'}${value.toFixed(2)}`;
  }
}

export function formatUsageCost(usd: number | null | undefined, cny: number | null | undefined, locale: string): string {
  if (cny == null) return formatUsdValue(usd, locale);
  const native = formatUsdValue(cny, locale, 'CNY');
  return usd ? `${formatUsdValue(usd, locale)} + ${native}` : native;
}

/** `01:30` / `1:01:30`；没有重置时间时返回空串。 */
export function formatResetCountdown(
  resetsAt: string | null | undefined,
  nowMs: number = Date.now(),
): string {
  if (!resetsAt) return '';
  const target = Date.parse(resetsAt);
  if (!Number.isFinite(target)) return '';
  const totalSeconds = Math.max(0, Math.ceil((target - nowMs) / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (value: number) => String(value).padStart(2, '0');
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${minutes}:${pad(seconds)}`;
}

function formatQuotaValue(
  value: number | null | undefined,
  unit: QuotaUnit,
  locale: Locale,
): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  if (unit === 'USD' || unit === 'CNY') return formatUsdValue(value, locale, unit);
  if (unit === 'percent') return `${Math.round(value)}%`;
  if (unit === 'tokens' || unit === 'credits') return formatCompactCnTokens(value, locale);
  return value.toLocaleString(locale);
}

type DailyStack = {
  date: string;
  total: number;
  segments: Array<{ key: string; label: string; value: number; color: string }>;
};

/**
 * 每日堆叠柱：模型序列齐全时按模型分色（真实逐日分模型数据），
 * 否则退回按 Token 构成分色（输入/输出/缓存 + 其余），绝不按占比反推伪造分模型数据。
 */
export function buildDailyStacks(
  daily: UsageOverviewResult['dailySeries'],
  series: readonly UsageStatsModelSeries[] | null,
  labelOf: (key: string) => string,
): { stacks: DailyStack[]; legend: Array<{ key: string; label: string; color: string }> } {
  const dates = daily.map((point) => point.date);
  const byDate = new Map(daily.map((point) => [point.date, point]));
  if (series && series.length > 0) {
    const legend = series.map((item, index) => ({
      key: item.key,
      label: labelOf(item.key) || `${item.providerId}/${item.modelId}`,
      color: SERIES_COLORS[index % SERIES_COLORS.length],
    }));
    const colorOf = new Map(legend.map((item) => [item.key, item.color]));
    const stacks = dates.map((date) => {
      const point = byDate.get(date);
      const segments = series.map((item) => ({
        key: item.key,
        label: labelOf(item.key) || item.modelId,
        value: item.points.find((entry) => entry.date === date)?.totalTokens ?? 0,
        color: colorOf.get(item.key) ?? SERIES_COLORS[0],
      }));
      return { date, total: point?.totalTokens ?? 0, segments };
    });
    return { stacks, legend };
  }
  const kinds = [
    { key: 'input', label: 'input', color: TOKEN_KIND_COLORS.input },
    { key: 'output', label: 'output', color: TOKEN_KIND_COLORS.output },
    { key: 'cache', label: 'cache', color: TOKEN_KIND_COLORS.cache },
    { key: 'rest', label: 'rest', color: TOKEN_KIND_COLORS.rest },
  ];
  const stacks = daily.map((point) => {
    const accounted = point.inputTokens + point.outputTokens + point.cacheReadTokens;
    const rest = Math.max(0, point.totalTokens - accounted);
    return {
      date: point.date,
      total: point.totalTokens,
      segments: [
        { ...kinds[0], label: labelOf('input'), value: point.inputTokens },
        { ...kinds[1], label: labelOf('output'), value: point.outputTokens },
        { ...kinds[2], label: labelOf('cache'), value: point.cacheReadTokens },
        { ...kinds[3], label: labelOf('rest'), value: rest },
      ],
    };
  });
  return { stacks, legend: kinds.map((kind) => ({ ...kind, label: labelOf(kind.key) })) };
}

export interface UsageOverviewTabProps {
  overview: UsageOverviewResult | null;
  /** 旧宿主（或兼容桥）的逐日分模型序列；为空时按 Token 构成分色。 */
  activityOverview?: UsageStatsOverview | null;
  /** 存在项目/供应商/模型筛选时为 true，禁止将全局分模型趋势混入局部视图。 */
  hasScopedFilter?: boolean;
  quotaWindows: readonly QuotaWindow[];
  loading?: boolean;
  privacyMaskEnabled: boolean;
  monthlyBudget: { amount: number | null; currency: 'USD' | 'CNY' };
  onDrillDown: (providerId: string, modelId: string) => void;
  onOpenQuotaRules: () => void;
  /** 「未定价」旁的快速补价入口：跳到模型与供应商页填写单价。 */
  onQuickPricing?: () => void;
}

export const UsageOverviewTab: React.FC<UsageOverviewTabProps> = ({
  overview,
  activityOverview,
  hasScopedFilter = false,
  quotaWindows,
  loading = false,
  privacyMaskEnabled,
  monthlyBudget,
  onDrillDown,
  onOpenQuotaRules,
  onQuickPricing,
}) => {
  const { t, locale } = useI18n();
  const [now, setNow] = useState(Date.now);
  const [activityMode, setActivityMode] = useState<ActivityViewMode>('daily');
  const [activeCell, setActiveCell] = useState<string | null>(null);
  const [pinnedSeries, setPinnedSeries] = useState<string | null>(null);
  const [hoveredSeries, setHoveredSeries] = useState<string | null>(null);

  useEffect(() => {
    if (!quotaWindows.some((window) => window.resetsAt)) return undefined;
    setNow(Date.now());
    const timer = globalThis.setInterval(() => setNow(Date.now()), 1000);
    return () => globalThis.clearInterval(timer);
  }, [quotaWindows]);
  const visibleQuota = quotaWindows.filter((window) =>
    window.source === 'response-header' || !window.resetsAt || Date.parse(window.resetsAt) > now);
  const est = t('settings.a.usageV2.est');
  const money = (value: number | null | undefined, currency: 'USD' | 'CNY' = 'USD') =>
    `${est} ${maskMoney(formatUsdValue(value, locale, currency), privacyMaskEnabled)}`;
  const usageCost = (usd: number | null | undefined, cny: number | null | undefined) =>
    `${est} ${maskMoney(formatUsageCost(usd, cny, locale), privacyMaskEnabled)}`;

  const cacheAlerts = overview?.cacheHitDropAlerts ?? [];
  const leaderboard = overview?.modelLeaderboard ?? [];
  const daily = overview?.dailySeries ?? [];
  const maxDaily = daily.reduce((max, point) => Math.max(max, point.totalTokens), 1);
  const budgetAmount = monthlyBudget.amount;
  const spent = overview?.monthlySpend?.currency === monthlyBudget.currency
    ? overview.monthlySpend.amount : null;
  const budgetPercent = budgetAmount && budgetAmount > 0 && spent !== null
    ? Math.max(0, Math.min(100, (spent / budgetAmount) * 100))
    : 0;

  // 最常用模型：按总 Token 排序取第一名（并列时取调用次数更多者）。
  const topModel = useMemo(() => {
    if (leaderboard.length === 0) return null;
    return [...leaderboard].sort((a, b) => {
      if (b.outputTokens !== a.outputTokens) return b.outputTokens - a.outputTokens;
      return b.calls - a.calls;
    })[0] ?? null;
  }, [leaderboard]);

  const kpis: Array<{ id: string; label: string; value: string; sub?: string }> = [
    {
      id: 'tokens',
      label: t('settings.a.usageV2.kpi.totalTokens'),
      value: formatCompactCnTokens(overview?.totalTokens ?? 0, locale),
      sub: t('settings.a.usageV2.kpi.calls', {
        calls: (overview?.totalCalls ?? 0).toLocaleString(locale),
      }),
    },
    {
      id: 'speed',
      label: t('settings.a.usageV2.kpi.speed'),
      value: overview?.weightedTokensPerSecond != null
        ? `${overview.weightedTokensPerSecond.toFixed(1)} tok/s`
        : '—',
      sub: t('settings.a.usageV2.kpi.speedNote'),
    },
    {
      id: 'ttft',
      label: t('settings.a.usageV2.kpi.ttft'),
      value: overview?.approxTtftMs != null ? `${Math.round(overview.approxTtftMs)} ms` : '—',
      sub: t('settings.a.usageV2.kpi.ttftNote'),
    },
    {
      id: 'reasoning',
      label: t('settings.a.usageV2.kpi.reasoningTax'),
      value: overview ? `${(overview.reasoningTaxRatio * 100).toFixed(1)}%` : '—',
      sub: t('settings.a.usageV2.kpi.reasoningTaxNote'),
    },
    {
      id: 'cache',
      label: t('settings.a.usageV2.kpi.cacheHit'),
      value: overview ? `${(overview.cacheHitRate * 100).toFixed(1)}%` : '—',
      sub: usageCost(overview?.estimatedCacheSavingsUsd ?? 0, overview?.estimatedCacheSavingsCny),
    },
    {
      id: 'failure',
      label: t('settings.a.usageV2.kpi.failureRate'),
      value: overview ? `${(overview.failureRate * 100).toFixed(1)}%` : '—',
      sub: t('settings.a.usageV2.kpi.failedCalls', {
        failed: overview?.failedCalls ?? 0,
        total: overview?.totalCalls ?? 0,
      }),
    },
    {
      id: 'cost',
      label: t('settings.a.usageV2.kpi.estimatedCost'),
      value: overview?.estimatedTotalCostUsd == null && overview?.estimatedTotalCostCny == null
        ? '—' : usageCost(overview.estimatedTotalCostUsd, overview.estimatedTotalCostCny),
      sub: t('settings.a.usageV2.kpi.estimatedNote'),
    },
    {
      // R4#3（用户确认）：第二个四格里补「最常用模型」，KPI 网格成为整齐的 4+4。
      id: 'top-model',
      label: t('settings.a.usageV2.kpi.topModel'),
      value: topModel ? topModel.modelId : '—',
      sub: topModel
        ? t('settings.a.usageV2.kpi.topModelNote', {
          provider: topModel.providerId,
          tokens: formatCompactCnTokens(topModel.outputTokens, locale),
        })
        : t('settings.a.usageV2.kpi.topModelEmpty'),
    },
  ];

  const heatmapDays = activityOverview?.heatmapDays ?? [];
  const heatmap = useMemo(
    () => buildHeatmapGrid(heatmapDays, activityMode, heatmapDays[heatmapDays.length - 1]?.date, locale),
    [heatmapDays, activityMode, locale],
  );
  const heatmapCell = activeCell ? heatmap.cells.find((cell) => cell.date === activeCell) ?? null : null;

  // 模型序列只在范围匹配时才用：7d 用 7 天、30d 用 30 天，其它范围退回 Token 构成，
  // 免得拿 30 天分模型数据去画 90 天柱子（数字必须对得上）。
  const rangeDays = overview?.from
    ? Math.max(1, Math.round((Date.parse(overview.to) - Date.parse(overview.from)) / 86_400_000))
    : 0;
  const seriesForRange = useMemo(() => {
    if (daily.length === 0) return null;
    if (overview?.dailyModelSeries && overview.dailyModelSeries.length > 0) {
      return overview.dailyModelSeries;
    }
    if (hasScopedFilter) return null;
    if (!activityOverview || activityOverview.trendSeries.length === 0) return null;
    if (activityOverview.rangeDays !== 7 && activityOverview.rangeDays !== 30) return null;
    if (rangeDays > 0 && Math.abs(rangeDays - activityOverview.rangeDays) > 1) return null;
    return activityOverview.trendSeries;
  }, [overview?.dailyModelSeries, activityOverview, hasScopedFilter, rangeDays, daily.length]);

  const { stacks, legend } = useMemo(
    () => buildDailyStacks(daily, seriesForRange, (key) => {
      if (key === 'input') return t('settings.a.usageV2.legend.input');
      if (key === 'output') return t('settings.a.usageV2.legend.output');
      if (key === 'cache') return t('settings.a.usageV2.legend.cache');
      if (key === 'rest') return t('settings.a.usageV2.legend.rest');
      return key === 'other' ? t('settings.a.usageV2.legend.other') : key;
    }),
    [daily, seriesForRange, t, locale],
  );
  const highlighted = pinnedSeries ?? hoveredSeries;
  const stackMax = stacks.reduce((max, stack) => Math.max(max, stack.total), 1);
  const barWidth = stacks.length > 0 ? Math.max(6, Math.min(22, 720 / stacks.length)) : 12;
  const svgWidth = Math.max(stacks.length * (barWidth + 4), 160);
  const svgHeight = 96;

  return (
    <div className="space-y-4">
      <section
        data-testid="usage-quota-strip"
        className="rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-island)] p-4 space-y-3"
        aria-label={t('settings.a.usageV2.quota.title')}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-[length:var(--fs-base)] font-medium text-[var(--text-primary)]">
            <Gauge className="icon-16 text-[var(--text-muted)]" aria-hidden="true" />
            {t('settings.a.usageV2.quota.title')}
          </div>
          <button
            type="button"
            onClick={onOpenQuotaRules}
            className="text-[length:var(--fs-xs)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer rounded-[var(--radius-tag)] px-1.5 py-0.5 hover:bg-[var(--bg-hover)]"
          >
            {t('settings.a.usageV2.quota.configure')}
          </button>
        </div>

        {visibleQuota.length === 0 ? (
          <div className="text-[length:var(--fs-sm)] text-[var(--text-muted)]">
            {t('settings.a.usageV2.quota.empty')}
          </div>
        ) : (
          <div className="flex gap-2 overflow-x-auto no-scrollbar-x pb-1">
            {visibleQuota.map((window) => {
              const remaining = quotaRemainingPercent(window);
              const hideAmount = privacyMaskEnabled && (window.unit === 'USD' || window.unit === 'CNY');
              const quotaValue = (value: number | null) => maskMoney(formatQuotaValue(value, window.unit, locale), hideAmount);
              const low = remaining != null && remaining < 20;
              const countdown = formatResetCountdown(window.resetsAt, now);
              const metric = window.id.slice(window.id.lastIndexOf(':') + 1);
              const headerLabel = window.source === 'response-header'
                ? HEADER_KEYS[metric as keyof typeof HEADER_KEYS] : undefined;
              return (
                <div
                  key={window.id}
                  data-testid="usage-quota-window"
                  data-quota-low={low ? 'true' : undefined}
                  className={[
                    'min-w-[230px] flex-1 space-y-1.5 rounded-[var(--radius-tag)] border px-3 py-2',
                    low
                      ? 'border-[var(--status-warning)] bg-[var(--status-warning)]/5'
                      : 'border-[var(--border-hairline)] bg-[var(--bg-subtle)]/55',
                  ].join(' ')}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="min-w-0 truncate text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
                      {headerLabel ? `${window.providerId} · ${t(headerLabel)}` : window.label}
                    </span>
                    <span className="shrink-0 rounded-[var(--radius-badge)] bg-[var(--bg-active)] px-1.5 py-0.5 text-[length:var(--fs-count)] text-[var(--text-secondary)]">
                      {t(SOURCE_KEYS[window.source])}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
                    <span className="font-[family-name:var(--font-mono)]">
                      {t('settings.a.usageV2.quota.usage', {
                        used: quotaValue(window.used),
                        limit: quotaValue(window.limit),
                      })}
                    </span>
                    <span>{t(KIND_KEYS[window.kind])}</span>
                  </div>
                  {remaining != null ? (
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-active)]" aria-hidden="true">
                      <span
                        className="block h-full rounded-full transition-[width] duration-200 motion-reduce:transition-none"
                        style={{
                          width: `${remaining}%`,
                          backgroundColor: low ? 'var(--status-warning)' : 'var(--accent)',
                        }}
                      />
                    </div>
                  ) : null}
                  <div className="flex flex-wrap items-center gap-x-2 text-[length:var(--fs-count)] text-[var(--text-muted)]">
                    {remaining != null ? (
                      <span className={low ? 'text-[var(--status-warning)]' : undefined}>
                        {t('settings.a.usageV2.quota.remaining', { percent: Math.round(remaining) })}
                      </span>
                    ) : null}
                    {countdown ? (
                      <span className="inline-flex items-center gap-0.5">
                        <Clock3 className="icon-12" aria-hidden="true" />
                        {t('settings.a.usageV2.quota.resetIn', { time: countdown })}
                      </span>
                    ) : null}
                    {window.burnRatePerHour != null ? (
                      <span>{t('settings.a.usageV2.quota.burnRate', {
                        rate: maskMoney(window.burnRatePerHour.toFixed(1), hideAmount),
                      })}</span>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {budgetAmount != null ? (
        <section
          data-testid="usage-budget"
          className="rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-island)] p-4 space-y-2"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
              <PiggyBank className="icon-14 text-[var(--text-muted)]" aria-hidden="true" />
              {t('settings.a.usageV2.budget.title')}
            </span>
            <span className="text-[length:var(--fs-xs)] text-[var(--text-secondary)] font-[family-name:var(--font-mono)]">
              {t('settings.a.usageV2.budget.usage', {
                used: money(spent, monthlyBudget.currency),
                budget: money(budgetAmount, monthlyBudget.currency),
              })}
            </span>
          </div>
          {spent !== null && budgetAmount > 0 ? <div
            className="h-2 w-full overflow-hidden rounded-full bg-[var(--bg-active)]"
            role="progressbar"
            aria-label={t('settings.a.usageV2.budget.title')}
            aria-valuenow={Math.round(budgetPercent)}
            aria-valuemin={0}
            aria-valuemax={100}
          >
            <span
              className="block h-full rounded-full"
              style={{
                width: `${budgetPercent}%`,
                backgroundColor: budgetPercent >= 100 ? 'var(--status-warning)' : 'var(--accent)',
              }}
            />
          </div> : null}
          {budgetPercent >= 100 ? (
            <div className="text-[length:var(--fs-xs)] text-[var(--status-warning)]">
              {t('settings.a.usageV2.budget.over')}
            </div>
          ) : null}
        </section>
      ) : null}

      {cacheAlerts.length > 0 ? (
        <div
          role="status"
          data-testid="usage-cache-drop"
          className="flex items-start gap-2 rounded-[var(--radius-panel)] border border-[var(--status-warning)]/45 bg-[var(--bg-island)] px-3.5 py-2.5 text-[length:var(--fs-sm)]"
        >
          <AlertTriangle className="icon-16 mt-0.5 shrink-0 text-[var(--status-warning)]" aria-hidden="true" />
          <div className="min-w-0 space-y-0.5">
            <div className="font-medium text-[var(--text-primary)]">
              {t('settings.a.usageV2.cacheDrop.title')}
            </div>
            {cacheAlerts.map((alert) => (
              <div key={`${alert.providerId}:${alert.modelId}`} className="text-[var(--text-secondary)]">
                {t('settings.a.usageV2.cacheDrop.item', {
                  model: `${alert.providerId}/${alert.modelId}`,
                  previous: `${Math.round(alert.previousRate * 100)}%`,
                  recent: `${Math.round(alert.recentRate * 100)}%`,
                  drop: Math.round(alert.dropPoints * 100),
                })}
              </div>
            ))}
          </div>
        </div>
      ) : null}

      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-4">
        {kpis.map((kpi) => (
          <div
            key={kpi.id}
            data-testid={`usage-kpi-${kpi.id}`}
            className="min-w-0 space-y-1 rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-island)] p-3"
          >
            <div className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">{kpi.label}</div>
            <div className="break-words font-[family-name:var(--font-mono)] text-[length:var(--fs-lg)] font-semibold text-[var(--text-primary)]">
              {kpi.value}
            </div>
            {kpi.sub ? (
              <div className="break-words text-[length:var(--fs-count)] text-[var(--text-muted)]">{kpi.sub}</div>
            ) : null}
          </div>
        ))}
      </div>

      {((overview?.subscriptionIncludedCalls ?? 0) > 0 || (overview?.unknownPricingCalls ?? 0) > 0) && (
        <div data-testid="usage-unknown-pricing" className="flex flex-wrap gap-x-3 gap-y-1 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
          <span>{t('settings.catalog.priced', {
            count: overview?.pricedCalls ?? Math.max(0, (overview?.totalCalls ?? 0) - (overview?.subscriptionIncludedCalls ?? 0) - (overview?.unknownPricingCalls ?? 0)),
          })}</span>
          {(overview?.subscriptionIncludedCalls ?? 0) > 0 ? <span>{t('settings.catalog.includedCalls', { count: overview?.subscriptionIncludedCalls ?? 0 })}</span> : null}
          {(overview?.unknownPricingCalls ?? 0) > 0 ? <span>{t('settings.catalog.unknown', { count: overview?.unknownPricingCalls ?? 0 })}</span> : null}
        </div>
      )}

      {/* 52 周渐进彩墨热力图：沿用旧版的矩阵/分级/三视图，接回新版概览（R6）。 */}
      <section className="rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-island)] p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <div className="text-[length:var(--fs-base)] font-medium text-[var(--text-primary)]">
                {t('settings.a.usageV2.heatmap.title')}
              </div>
              <span
                data-usage-heatmap-scope="global"
                className="rounded-[var(--radius-badge)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[length:var(--fs-count)] text-[var(--text-muted)]"
              >
                {t('settings.a.usageV2.heatmap.globalScope')}
              </span>
            </div>
            <div
              className="h-[18px] truncate text-[length:var(--fs-xs)] text-[var(--text-muted)]"
              title={heatmapCell
                ? `${heatmapCell.date} · ${formatCompactCnTokens(heatmapCell.value, locale)}`
                : undefined}
            >
              {heatmapCell ? (
                <span className="font-[family-name:var(--font-mono)] text-[var(--text-secondary)]">
                  {heatmapCell.date}{' · '}{formatCompactCnTokens(heatmapCell.value, locale)}
                </span>
              ) : (
                t('settings.a.usageV2.heatmap.hint')
              )}
            </div>
          </div>
          <div
            role="group"
            aria-label={t('settings.a.usageV2.heatmap.mode')}
            className="inline-flex items-center rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] p-0.5"
          >
            {(['daily', 'weekly', 'cumulative'] as const).map((mode) => {
              const active = activityMode === mode;
              return (
                <button
                  key={mode}
                  type="button"
                  aria-pressed={active}
                  onClick={() => {
                    setActivityMode(mode);
                    setActiveCell(null);
                  }}
                  className={[
                    'px-2.5 py-1 rounded-[var(--radius-tag)] text-[length:var(--fs-xs)] font-medium cursor-pointer',
                    active
                      ? 'bg-[var(--bg-island)] text-[var(--text-primary)] shadow-xs'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                  ].join(' ')}
                >
                  {mode === 'daily'
                    ? t('settings.a.usageV2.heatmap.daily')
                    : mode === 'weekly'
                      ? t('settings.a.usageV2.heatmap.weekly')
                      : t('settings.a.usageV2.heatmap.cumulative')}
                </button>
              );
            })}
          </div>
        </div>
        <div className="overflow-x-auto no-scrollbar-x pb-1" ref={attachHorizontalWheel}>
          <svg
            viewBox={`0 0 ${HEATMAP_WEEKS * HEATMAP_STEP} ${HEATMAP_DAYS * HEATMAP_STEP + 14}`}
            className="block h-auto w-full min-w-[620px]"
            role="img"
            aria-label={t('settings.a.usageV2.heatmap.title')}
            data-testid="usage-heatmap"
          >
            {heatmap.cells.map((cell) => (
              <rect
                key={`${cell.weekIndex}-${cell.dayIndex}`}
                x={cell.weekIndex * HEATMAP_STEP}
                y={cell.dayIndex * HEATMAP_STEP}
                width={HEATMAP_CELL}
                height={HEATMAP_CELL}
                rx={2}
                fill={HEATMAP_LEVEL_COLORS[cell.level]}
                stroke={cell.date === activeCell ? 'var(--text-primary)' : 'var(--border-hairline)'}
                strokeWidth={cell.date === activeCell ? 1.2 : 0.6}
                tabIndex={0}
                role="button"
                aria-label={`${cell.date} · ${formatCompactCnTokens(cell.value, locale)}`}
                onMouseEnter={() => setActiveCell(cell.date)}
                onFocus={() => setActiveCell(cell.date)}
                onMouseLeave={() => setActiveCell(null)}
                onBlur={() => setActiveCell(null)}
                onClick={() => setActiveCell(cell.date)}
                className="cursor-pointer outline-none"
              />
            ))}
            {heatmap.monthLabels.map((label) => (
              <text
                key={label.weekIndex}
                x={label.weekIndex * HEATMAP_STEP}
                y={HEATMAP_DAYS * HEATMAP_STEP + 11}
                fontSize="9"
                fill="var(--text-muted)"
              >
                {label.label}
              </text>
            ))}
          </svg>
        </div>
      </section>

      <section className="rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-island)] p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="text-[length:var(--fs-base)] font-medium text-[var(--text-primary)]">
            {t('settings.a.usageV2.trend.title')}
          </div>
          <span className="text-[length:var(--fs-count)] text-[var(--text-muted)]">
            {legend.length > 1 ? t('settings.a.usageV2.trend.hint') : ''}
          </span>
        </div>
        {stacks.length === 0 ? (
          <div className="py-6 text-center text-[length:var(--fs-sm)] text-[var(--text-muted)]">
            {t('settings.a.usageV2.trend.empty')}
          </div>
        ) : (
          <div className="space-y-2" data-testid="usage-daily-trend">
            <svg
              viewBox={`0 0 ${svgWidth} ${svgHeight}`}
              className="block h-[128px] w-full"
              role="img"
              aria-label={t('settings.a.usageV2.trend.title')}
              preserveAspectRatio="none"
            >
              {stacks.map((stack, index) => {
                let cursor = svgHeight - 8;
                return (
                  <g key={stack.date}>
                    {stack.segments.map((segment) => {
                      if (segment.value <= 0) return null;
                      const height = Math.max(0, (segment.value / stackMax) * (svgHeight - 16));
                      cursor -= height;
                      return (
                        <rect
                          key={`${stack.date}:${segment.key}`}
                          data-testid="usage-trend-bar"
                          data-series={segment.key}
                          x={index * (barWidth + 4) + 2}
                          y={cursor}
                          width={barWidth}
                          height={height}
                          fill={segment.color}
                          opacity={highlighted && highlighted !== segment.key ? 0.28 : 0.9}
                          rx={1}
                        >
                          <title>{`${stack.date} · ${segment.label} · ${formatCompactCnTokens(segment.value, locale)}`}</title>
                        </rect>
                      );
                    })}
                  </g>
                );
              })}
            </svg>
            <div className="flex justify-between text-[length:var(--fs-count)] text-[var(--text-muted)]">
              <span className="font-[family-name:var(--font-mono)]">{stacks[0]?.date}</span>
              <span className="font-[family-name:var(--font-mono)]">{stacks[stacks.length - 1]?.date}</span>
            </div>
            <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t('settings.a.usageV2.trend.legend')}>
              {legend.map((item) => {
                const active = highlighted === item.key;
                const pinned = pinnedSeries === item.key;
                return (
                  <button
                    key={item.key}
                    type="button"
                    data-testid="usage-trend-legend"
                    aria-pressed={pinned}
                    onMouseEnter={() => setHoveredSeries(item.key)}
                    onMouseLeave={() => setHoveredSeries(null)}
                    onFocus={() => setHoveredSeries(item.key)}
                    onBlur={() => setHoveredSeries(null)}
                    onClick={() => setPinnedSeries(pinned ? null : item.key)}
                    className={[
                      'inline-flex items-center gap-1 rounded-[var(--radius-tag)] border px-1.5 py-0.5 text-[length:var(--fs-count)] cursor-pointer',
                      active
                        ? 'border-[var(--border-strong)] text-[var(--text-primary)]'
                        : 'border-[var(--border-hairline)] text-[var(--text-secondary)]',
                    ].join(' ')}
                    title={pinned ? t('settings.a.usageV2.trend.unpin') : t('settings.a.usageV2.trend.pin')}
                  >
                    <span
                      aria-hidden="true"
                      className="h-2 w-2 shrink-0 rounded-full"
                      style={{ backgroundColor: item.color }}
                    />
                    <span className="max-w-[12rem] truncate">{item.label}</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}
        {overview && daily.length > 0 ? (
          <div className="text-[length:var(--fs-count)] text-[var(--text-muted)]">
            {t('settings.a.usageV2.trend.peak', {
              value: formatCompactCnTokens(maxDaily, locale),
            })}
          </div>
        ) : null}
      </section>

      <section className="rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-island)] p-4 space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="inline-flex items-center gap-1.5 text-[length:var(--fs-base)] font-medium text-[var(--text-primary)]">
            <Zap className="icon-16 text-[var(--text-muted)]" aria-hidden="true" />
            {t('settings.a.usageV2.leaderboard.title')}
          </div>
          <span className="text-[length:var(--fs-count)] text-[var(--text-muted)]">
            {t('settings.a.usageV2.leaderboard.hint')}
          </span>
        </div>
        {leaderboard.length === 0 ? (
          <div className="py-6 text-center text-[length:var(--fs-sm)] text-[var(--text-muted)]">
            {t('settings.a.usageV2.empty')}
          </div>
        ) : (
          <div className="min-w-0 space-y-1">
            <div className="grid grid-cols-[minmax(0,1.6fr)_repeat(3,minmax(0,1fr))] gap-2 px-1 text-[length:var(--fs-count)] text-[var(--text-muted)]">
              <span>{t('settings.a.usageV2.leaderboard.model')}</span>
              <span className="text-right">{t('settings.a.usageV2.leaderboard.speed')}</span>
              <span className="text-right">{t('settings.a.usageV2.leaderboard.cache')}</span>
              <span className="text-right">{t('settings.a.usageV2.leaderboard.cost')}</span>
            </div>
            {leaderboard.map((row) => {
              // 未定价时必须说清楚「不是 0 元」：显示「未定价 / —」并给补价入口。
              const unpriced = row.estimatedCostUsd == null && row.estimatedCostCny == null;
              const allIncluded = row.calls > 0 && (row.subscriptionIncludedCalls ?? 0) === row.calls;
              return (
                <button
                  key={`${row.providerId}:${row.modelId}`}
                  type="button"
                  data-testid="usage-model-row"
                  onClick={() => onDrillDown(row.providerId, row.modelId)}
                  className="grid w-full grid-cols-[minmax(0,1.6fr)_repeat(3,minmax(0,1fr))] gap-2 rounded-[var(--radius-tag)] border border-transparent px-1 py-1.5 text-left text-[length:var(--fs-xs)] hover:border-[var(--border-hairline)] hover:bg-[var(--bg-hover)] cursor-pointer"
                >
                  <span className="min-w-0 truncate font-[family-name:var(--font-mono)] text-[var(--text-primary)]">
                    {row.providerId}/{row.modelId}
                  </span>
                  <span className="text-right font-[family-name:var(--font-mono)] text-[var(--text-secondary)]">
                    {row.weightedTokensPerSecond != null ? `${row.weightedTokensPerSecond.toFixed(1)} tok/s` : '—'}
                  </span>
                  <span className="text-right font-[family-name:var(--font-mono)] text-[var(--text-secondary)]">
                    {(row.cacheHitRate * 100).toFixed(0)}%
                  </span>
                  <span className="text-right font-[family-name:var(--font-mono)] text-[var(--text-secondary)]">
                    {allIncluded ? t('settings.catalog.included')
                      : unpriced ? t('settings.a.usageV2.leaderboard.unpriced') : usageCost(row.estimatedCostUsd, row.estimatedCostCny)}
                  </span>
                </button>
              );
            })}
            {leaderboard.some((row) => !(row.calls > 0 && (row.subscriptionIncludedCalls ?? 0) === row.calls) && row.estimatedCostUsd == null && row.estimatedCostCny == null) ? (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-tag)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/55 px-2 py-1.5">
                <span className="inline-flex min-w-0 items-center gap-1.5 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
                  <Tag className="icon-14 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
                  {t('settings.a.usageV2.leaderboard.unpricedHint')}
                </span>
                {onQuickPricing ? (
                  <button
                    type="button"
                    onClick={onQuickPricing}
                    className="shrink-0 cursor-pointer text-[length:var(--fs-xs)] text-[var(--accent)] hover:underline"
                  >
                    {t('settings.a.usageV2.leaderboard.pricingEntry')}
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
        )}
      </section>

      {loading ? (
        <div className="text-[length:var(--fs-xs)] text-[var(--text-muted)]" role="status">
          {t('settings.a.usageV2.loading')}
        </div>
      ) : null}
    </div>
  );
};