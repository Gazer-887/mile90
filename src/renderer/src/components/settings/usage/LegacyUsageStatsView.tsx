import { getLocale, translate, type Locale } from '@shared/i18n/index.js';
import { useI18n } from '@renderer/i18n';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Activity, Info, RefreshCw } from 'lucide-react';
import type {
  UsageStatsDailyPoint,
  UsageStatsModelBreakdown,
  UsageStatsModelSeries,
  UsageStatsOverview,
} from '@shared/desktop';
import { getBridgeOrNull } from '@renderer/services/host-bridge';
import { Button } from '@renderer/components/ui/Button';
import { ErrorBanner } from '@renderer/components/common/ErrorBanner';
import { attachHorizontalWheel } from '@renderer/utils/horizontal-wheel';

export type ActivityViewMode = 'daily' | 'weekly' | 'cumulative';

export interface LegacyUsageStatsViewProps {
  /** 仅用于测试或外部预注入初始数据；默认挂载时自动通过宿主桥接拉取。 */
  initialOverview?: UsageStatsOverview | null;
  initialRangeDays?: 7 | 30;
  initialActivityMode?: ActivityViewMode;
  initialError?: unknown;
  initialUnsupported?: boolean;
}

export const TREND_SERIES_PALETTE = [
  'var(--chart-series-1)',
  'var(--chart-series-2)',
  'var(--chart-series-3)',
  'var(--chart-series-4)',
  'var(--chart-series-5)',
  'var(--chart-series-6)',
] as const;

// 前六项对应独立模型，最后一项用于宿主聚合的「其他」。
const TREND_LINE_DASHES = [undefined, '2 4', '6 4', '11 5', '9 4 2 4', '7 3 2 3 2 3', '4 3 4 8'] as const;

const HEATMAP_WEEKS = 52;
const HEATMAP_DAYS_PER_WEEK = 7;
const HEATMAP_CELL_SIZE = 10;
const HEATMAP_CELL_GAP = 3;
const HEATMAP_STEP = HEATMAP_CELL_SIZE + HEATMAP_CELL_GAP;

export const HEATMAP_LEVEL_COLORS = [
  'var(--bg-subtle)',
  'var(--heatmap-level-1)',
  'var(--heatmap-level-2)',
  'var(--heatmap-level-3)',
  'var(--heatmap-level-4)',
] as const;

/**
 * 大号紧凑中文 Token 格式化：
 * - >= 1 亿 -> X.X 亿
 * - >= 1 万 -> X.X 万
 * - < 1 万 -> 千分位整数
 */
const ENGLISH_COMPACT_TOKENS = new Intl.NumberFormat('en-US', {
  notation: 'compact', maximumFractionDigits: 1,
});

export function formatCompactCnTokens(value: number | null | undefined, locale = getLocale()): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return '—';
  }
  if (locale === 'en-US') {
    return value >= 10_000 ? ENGLISH_COMPACT_TOKENS.format(value) : Math.round(value).toLocaleString(locale);
  }
  if (value === 0) return '0';
  if (value >= 100_000_000) {
    const n = value / 100_000_000;
    const text = n >= 100 ? n.toFixed(0) : n.toFixed(1).replace(/\.0$/, '');
    return translate(locale, 'settings.a.usage.countHundredMillion', { value: text });
  }
  if (value >= 10_000) {
    const n = value / 10_000;
    const text = n >= 100 ? n.toFixed(0) : n.toFixed(1).replace(/\.0$/, '');
    return translate(locale, 'settings.a.usage.countTenThousand', { value: text });
  }
  return Math.round(value).toLocaleString(locale);
}

/**
 * 时长格式化：`X 小时 Y 分钟` / `Y 分钟` / `< 1 分钟` / `—`
 */
export function formatDurationCn(ms: number | null | undefined, locale = getLocale()): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) {
    return '—';
  }
  if (ms < 60_000) {
    return translate(locale, 'settings.a.usage.underMinute');
  }
  const totalMinutes = Math.floor(ms / 60_000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours === 0) {
    return translate(locale, 'settings.a.usage.minutes', { minutes });
  }
  return translate(locale, 'settings.a.usage.hours', { hours, minutes });
}

export function formatSharePercent(share: number | null | undefined): string {
  if (typeof share !== 'number' || !Number.isFinite(share) || share <= 0) {
    return '0%';
  }
  const pct = Math.min(100, Math.max(0, share * 100));
  return `${pct >= 10 || Number.isInteger(pct) ? Math.round(pct) : pct.toFixed(1)}%`;
}

export interface HeatmapCellData {
  weekIndex: number;
  dayIndex: number;
  date: string;
  weekStart: string;
  weekEnd: string;
  value: number;
  calls: number;
  level: 0 | 1 | 2 | 3 | 4;
}

export interface HeatmapMonthLabel {
  weekIndex: number;
  label: string;
}

export interface HeatmapGridModel {
  cells: HeatmapCellData[];
  monthLabels: HeatmapMonthLabel[];
  maxValue: number;
}

function toIsoDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function parseIsoDateLocal(iso: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso.trim());
  if (!match) return null;
  const y = Number(match[1]);
  const m = Number(match[2]) - 1;
  const d = Number(match[3]);
  const dt = new Date(y, m, d);
  return Number.isNaN(dt.getTime()) ? null : dt;
}

function quantizeLevel(value: number, maxValue: number): 0 | 1 | 2 | 3 | 4 {
  if (value <= 0 || maxValue <= 0) return 0;
  const ratio = value / maxValue;
  if (ratio <= 0.25) return 1;
  if (ratio <= 0.5) return 2;
  if (ratio <= 0.75) return 3;
  return 4;
}

/**
 * 构建 52 周 × 7 天热力图矩阵，支持 `daily` / `weekly` / `cumulative` 三种视图。
 */
export function buildHeatmapGrid(
  heatmapDays: UsageStatsDailyPoint[],
  mode: ActivityViewMode,
  anchorDateIso?: string,
  locale: Locale = getLocale(),
): HeatmapGridModel {
  const byDate = new Map<string, UsageStatsDailyPoint>();
  for (const item of heatmapDays) {
    if (item && typeof item.date === 'string') {
      byDate.set(item.date, item);
    }
  }

  let endDate: Date;
  const parsedAnchor = anchorDateIso ? parseIsoDateLocal(anchorDateIso) : null;
  if (parsedAnchor) {
    endDate = parsedAnchor;
  } else if (heatmapDays.length > 0) {
    const last = parseIsoDateLocal(heatmapDays[heatmapDays.length - 1].date);
    endDate = last ?? new Date();
  } else {
    endDate = new Date();
  }

  // 对齐到包含 endDate 的 52 周网格：最后一列的周日~周六（或以 endDate 所在周为第 51 周）
  const endDow = endDate.getDay(); // 0 (Sun) .. 6 (Sat)
  const totalDays = HEATMAP_WEEKS * HEATMAP_DAYS_PER_WEEK;
  const gridEnd = new Date(endDate.getFullYear(), endDate.getMonth(), endDate.getDate() + (6 - endDow));
  const gridStart = new Date(gridEnd.getFullYear(), gridEnd.getMonth(), gridEnd.getDate() - (totalDays - 1));

  // 先生成每日原始序列
  const rawDays: Array<{
    weekIndex: number;
    dayIndex: number;
    date: string;
    month: number;
    tokens: number;
    calls: number;
  }> = [];

  for (let w = 0; w < HEATMAP_WEEKS; w++) {
    for (let d = 0; d < HEATMAP_DAYS_PER_WEEK; d++) {
      const offset = w * HEATMAP_DAYS_PER_WEEK + d;
      const cur = new Date(gridStart.getFullYear(), gridStart.getMonth(), gridStart.getDate() + offset);
      const iso = toIsoDate(cur);
      const pt = byDate.get(iso);
      rawDays.push({
        weekIndex: w,
        dayIndex: d,
        date: iso,
        month: cur.getMonth() + 1,
        tokens: pt ? Math.max(0, pt.totalTokens) : 0,
        calls: pt ? Math.max(0, pt.calls) : 0,
      });
    }
  }

  // 计算每周聚合与范围
  const weekTotals = new Array<number>(HEATMAP_WEEKS).fill(0);
  const weekCalls = new Array<number>(HEATMAP_WEEKS).fill(0);
  const weekStartDates = new Array<string>(HEATMAP_WEEKS).fill('');
  const weekEndDates = new Array<string>(HEATMAP_WEEKS).fill('');

  for (let w = 0; w < HEATMAP_WEEKS; w++) {
    const startIdx = w * HEATMAP_DAYS_PER_WEEK;
    const endIdx = startIdx + HEATMAP_DAYS_PER_WEEK - 1;
    weekStartDates[w] = rawDays[startIdx].date;
    weekEndDates[w] = rawDays[endIdx].date;
    let sumTokens = 0;
    let sumCalls = 0;
    for (let d = 0; d < HEATMAP_DAYS_PER_WEEK; d++) {
      sumTokens += rawDays[startIdx + d].tokens;
      sumCalls += rawDays[startIdx + d].calls;
    }
    weekTotals[w] = sumTokens;
    weekCalls[w] = sumCalls;
  }

  // 计算每个格子在对应模式下的值
  const values: number[] = [];
  const callsList: number[] = [];
  let runningTokens = 0;
  let runningCalls = 0;

  for (let i = 0; i < rawDays.length; i++) {
    const item = rawDays[i];
    if (mode === 'daily') {
      values.push(item.tokens);
      callsList.push(item.calls);
    } else if (mode === 'weekly') {
      values.push(weekTotals[item.weekIndex]);
      callsList.push(weekCalls[item.weekIndex]);
    } else {
      runningTokens += item.tokens;
      runningCalls += item.calls;
      values.push(runningTokens);
      callsList.push(runningCalls);
    }
  }

  const maxValue = values.reduce((acc, v) => (v > acc ? v : acc), 0);

  const cells: HeatmapCellData[] = rawDays.map((item, i) => ({
    weekIndex: item.weekIndex,
    dayIndex: item.dayIndex,
    date: item.date,
    weekStart: weekStartDates[item.weekIndex],
    weekEnd: weekEndDates[item.weekIndex],
    value: values[i],
    calls: callsList[i],
    level: quantizeLevel(values[i], maxValue),
  }));

  // 月份标签：每周第一天所在月份变化时标注（避免相邻太近重叠）
  const monthFormat = new Intl.DateTimeFormat(locale, { month: 'short', timeZone: 'UTC' });
  const monthLabels: HeatmapMonthLabel[] = [];
  let lastMonth = -1;
  let lastLabelWeek = -4;
  for (let w = 0; w < HEATMAP_WEEKS; w++) {
    const firstDay = rawDays[w * HEATMAP_DAYS_PER_WEEK];
    if (firstDay.month !== lastMonth) {
      lastMonth = firstDay.month;
      if (w - lastLabelWeek >= 3) {
        monthLabels.push({ weekIndex: w, label: monthFormat.format(Date.UTC(2000, firstDay.month - 1, 1)) });
        lastLabelWeek = w;
      }
    }
  }

  return { cells, monthLabels, maxValue };
}

export interface ChartPoint {
  x: number;
  y: number;
}

/**
 * Catmull-Rom 转平滑三次贝塞尔 SVG path，并将所有控制点 Y 坐标严格钳制在 [plotTop, plotBottom] 内，
 * 确保曲线绝不会下穿 X 轴（即数值严格 >= 0）。
 */
export function buildClampedSmoothPath(
  points: ChartPoint[],
  plotTop: number,
  plotBottom: number,
): string {
  if (points.length === 0) return '';
  if (points.length === 1) {
    const y = Math.min(plotBottom, Math.max(plotTop, points[0].y));
    return `M ${points[0].x.toFixed(2)} ${y.toFixed(2)}`;
  }

  const clampY = (y: number): number => Math.min(plotBottom, Math.max(plotTop, y));
  const clamped = points.map((p) => ({ x: p.x, y: clampY(p.y) }));

  let d = `M ${clamped[0].x.toFixed(2)} ${clamped[0].y.toFixed(2)}`;
  for (let i = 0; i < clamped.length - 1; i++) {
    const p0 = clamped[Math.max(0, i - 1)];
    const p1 = clamped[i];
    const p2 = clamped[i + 1];
    const p3 = clamped[Math.min(clamped.length - 1, i + 2)];

    const cp1x = p1.x + (p2.x - p0.x) / 6;
    const cp1y = clampY(p1.y + (p2.y - p0.y) / 6);
    const cp2x = p2.x - (p3.x - p1.x) / 6;
    const cp2y = clampY(p2.y - (p3.y - p1.y) / 6);

    d += ` C ${cp1x.toFixed(2)} ${cp1y.toFixed(2)}, ${cp2x.toFixed(2)} ${cp2y.toFixed(2)}, ${p2.x.toFixed(2)} ${p2.y.toFixed(2)}`;
  }
  return d;
}

function isUnsupportedBridgeError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as Record<string, unknown>).code;
  return code === 'UNSUPPORTED' || code === 'BRIDGE_MISSING' || code === 'HOST_UNAVAILABLE';
}

function isOverviewEmpty(overview: UsageStatsOverview): boolean {
  return (
    overview.totalTokens === 0 &&
    overview.totalCalls === 0 &&
    overview.models.length === 0 &&
    overview.heatmapDays.every((d) => d.totalTokens === 0)
  );
}

export const LegacyUsageStatsView: React.FC<LegacyUsageStatsViewProps> = ({
  initialOverview,
  initialRangeDays = 30,
  initialActivityMode = 'daily',
  initialError = null,
  initialUnsupported = false,
}) => {
  const { t, locale } = useI18n();
  const [rangeDays, setRangeDays] = useState<7 | 30>(initialRangeDays);
  const [activityMode, setActivityMode] = useState<ActivityViewMode>(initialActivityMode);
  const [overview, setOverview] = useState<UsageStatsOverview | null>(initialOverview ?? null);
  const [loading, setLoading] = useState<boolean>(
    initialOverview === undefined && !initialError && !initialUnsupported,
  );
  const [error, setError] = useState<unknown>(initialError);
  const [unsupported, setUnsupported] = useState<boolean>(initialUnsupported);
  const [selectedCell, setSelectedCell] = useState<HeatmapCellData | null>(null);
  const [hovered, setHoveredCell] = useState<{ cell: HeatmapCellData; x: number; y: number; above: boolean } | null>(null);
  const heatmapWrapperRef = useRef<HTMLDivElement>(null);
  const [hoveredDateIdx, setHoveredDateIdx] = useState<number | null>(null);
  const [pinnedSeriesKey, setPinnedSeriesKey] = useState<string | null>(null);
  const [hoveredSeriesKey, setHoveredSeriesKey] = useState<string | null>(null);
  const [keyboardSeriesKey, setKeyboardSeriesKey] = useState<string | null>(null);
  const latestRequest = useRef(0);

  const loadOverview = useCallback(async (targetRange: 7 | 30) => {
    const request = ++latestRequest.current;
    const bridge = getBridgeOrNull();
    if (!bridge || typeof bridge.getUsageStatsOverview !== 'function') {
      setUnsupported(true);
      setLoading(false);
      setError(null);
      return;
    }

    setUnsupported(false);
    setLoading(true);
    setError(null);
    try {
      const data = await bridge.getUsageStatsOverview({ rangeDays: targetRange });
      if (request !== latestRequest.current) return;
      setOverview(data);
      setHoveredDateIdx(null);
    } catch (err) {
      if (request !== latestRequest.current) return;
      if (isUnsupportedBridgeError(err)) {
        setUnsupported(true);
      } else {
        setError(err);
      }
    } finally {
      if (request === latestRequest.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (initialOverview !== undefined || initialError || initialUnsupported) {
      return;
    }
    void loadOverview(initialRangeDays);
  }, [initialError, initialOverview, initialRangeDays, initialUnsupported, loadOverview]);

  const handleRangeChange = (nextRange: 7 | 30): void => {
    if (nextRange === rangeDays && overview) return;
    setRangeDays(nextRange);
    setHoveredDateIdx(null);
    void loadOverview(nextRange);
  };

  const handleRefresh = (): void => {
    void loadOverview(rangeDays);
  };

  const heatmapGrid = useMemo(() => {
    const days = overview?.heatmapDays ?? [];
    const anchor = overview?.generatedAt ? overview.generatedAt.slice(0, 10) : undefined;
    return buildHeatmapGrid(days, activityMode, anchor, locale);
  }, [overview, activityMode, locale]);

  const sortedModels = useMemo<UsageStatsModelBreakdown[]>(() => {
    if (!overview?.models?.length) return [];
    return [...overview.models].sort((a, b) => b.totalTokens - a.totalTokens);
  }, [overview]);

  const trendChart = useMemo(() => {
    const dates = overview?.trendDates ?? [];
    const series = overview?.trendSeries ?? [];
    const width = 640;
    const height = 180;
    const padLeft = 48;
    const padRight = 16;
    const padTop = 14;
    const padBottom = 26;
    const plotWidth = width - padLeft - padRight;
    const plotBottom = height - padBottom;
    const plotHeight = plotBottom - padTop;

    let maxTokens = 0;
    for (const s of series) {
      for (const p of s.points) {
        if (p.totalTokens > maxTokens) maxTokens = p.totalTokens;
      }
    }
    const yMax = maxTokens > 0 ? maxTokens : 100;

    const getX = (idx: number): number => {
      if (dates.length <= 1) return padLeft + plotWidth / 2;
      return padLeft + (idx / (dates.length - 1)) * plotWidth;
    };
    const getY = (val: number): number => {
      const clampedVal = Math.max(0, val);
      return plotBottom - (clampedVal / yMax) * plotHeight;
    };

    const computedSeries = series.map((s: UsageStatsModelSeries, sIdx: number) => {
      const pointMap = new Map(s.points.map((p) => [p.date, Math.max(0, p.totalTokens)]));
      const pts: ChartPoint[] = dates.map((d, idx) => ({
        x: getX(idx),
        y: getY(pointMap.get(d) ?? 0),
      }));
      return {
        key: s.key,
        label: s.providerId === 'other' && !s.key.includes('/')
          ? translate(locale, 'settings.a.usage.otherModels')
          : s.providerId ? `${s.providerId}/${s.modelId}` : s.modelId,
        color: TREND_SERIES_PALETTE[sIdx] ?? 'var(--chart-series-other)',
        dash: TREND_LINE_DASHES[sIdx],
        path: buildClampedSmoothPath(pts, padTop, plotBottom),
        points: pts,
        pointMap,
      };
    });

    return {
      width,
      height,
      padLeft,
      padRight,
      padTop,
      padBottom,
      plotWidth,
      plotBottom,
      yMax,
      dates,
      computedSeries,
      getX,
    };
  }, [overview, locale]);

  const visibleSeries = !unsupported && !error && trendChart.dates.length > 0
    ? trendChart.computedSeries : [];
  const hoveredSeries = visibleSeries.find((s) => s.key === hoveredSeriesKey);
  const keyboardSeries = visibleSeries.find((s) => s.key === keyboardSeriesKey);
  const pinnedSeries = visibleSeries.find((s) => s.key === pinnedSeriesKey);
  const highlightedSeries = hoveredSeries ?? keyboardSeries ?? pinnedSeries;
  // SVG 后绘制的曲线在上层，重叠时确保选中的曲线完整可见。
  const plottedSeries = highlightedSeries
    ? [...visibleSeries.filter((s) => s !== highlightedSeries), highlightedSeries]
    : visibleSeries;

  useEffect(() => {
    if (hoveredSeriesKey !== null && !hoveredSeries) setHoveredSeriesKey(null);
    if (keyboardSeriesKey !== null && !keyboardSeries) setKeyboardSeriesKey(null);
    if (pinnedSeriesKey !== null && !pinnedSeries) setPinnedSeriesKey(null);
  }, [hoveredSeries, hoveredSeriesKey, keyboardSeries, keyboardSeriesKey, pinnedSeries, pinnedSeriesKey]);

  const heatmapSvgWidth = HEATMAP_WEEKS * HEATMAP_STEP - HEATMAP_CELL_GAP;
  const heatmapSvgHeight = HEATMAP_DAYS_PER_WEEK * HEATMAP_STEP - HEATMAP_CELL_GAP + 18;

  const empty = overview ? isOverviewEmpty(overview) : false;

  const formatCalls = (count: number) => t('settings.a.usage.calls', { count: count.toLocaleString(locale) });
  const formatTokenValue = (count: number) => t('settings.a.usage.tokenValue', { count: formatCompactCnTokens(count, locale) });
  const formatHeatmapPeriod = (cell: HeatmapCellData) => {
    if (activityMode === 'weekly') return t('settings.a.usage.week', { start: cell.weekStart, end: cell.weekEnd });
    if (activityMode === 'cumulative') return t('settings.a.usage.through', { date: cell.date });
    return cell.date;
  };

  const kpis = [
    {
      label: t('settings.a.usage.total'),
      value: overview ? formatCompactCnTokens(overview.totalTokens) : '0',
      sub: overview && overview.totalCalls > 0 ? formatCalls(overview.totalCalls) : t('settings.a.usage.noCalls'),
    },
    {
      label: t('settings.a.usage.peak'),
      value: overview ? formatCompactCnTokens(overview.peakDailyTokens) : '0',
      sub: overview?.peakDailyDate ? overview.peakDailyDate : '—',
    },
    {
      label: t('settings.a.usage.longestChat'),
      value: overview ? formatDurationCn(overview.longestChatDurationMs) : '—',
    },
    {
      label: t('settings.a.usage.currentStreak'),
      value: t('settings.a.usage.days', { count: overview?.currentStreakDays ?? 0 }),
      sub: t('settings.a.usage.activeStreak'),
    },
    {
      label: t('settings.a.usage.longestStreak'),
      value: t('settings.a.usage.days', { count: overview?.longestStreakDays ?? 0 }),
    },
  ];

  const activeHeatmapCell = hovered?.cell ?? selectedCell;
  const showHeatmapTooltip = (cell: HeatmapCellData, target: SVGRectElement) => {
    const wrapper = heatmapWrapperRef.current?.getBoundingClientRect();
    if (!wrapper) return;
    const bounds = target.getBoundingClientRect();
    const above = cell.dayIndex > 2;
    setHoveredCell({
      cell,
      x: bounds.left + bounds.width / 2 - wrapper.left,
      y: (above ? bounds.top - 4 : bounds.bottom + 4) - wrapper.top,
      above,
    });
  };

  const activeHoverDate =
    hoveredDateIdx !== null && trendChart.dates[hoveredDateIdx]
      ? trendChart.dates[hoveredDateIdx]
      : null;

  return (
    <section className="space-y-5" aria-label={t('settings.a.nav.data-stats')}>
      {/* 顶栏 */}
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 min-w-0">
          <h2 className="m-0 text-[length:var(--fs-lg)] font-semibold text-[var(--text-primary)]">
            {t('settings.a.nav.data-stats')}
          </h2>
        </div>
        <Button
          size="sm"
          variant="secondary"
          onClick={handleRefresh}
          loading={loading}
          disabled={unsupported}
          leftIcon={<RefreshCw className="icon-14" aria-hidden="true" />}
          aria-label={t('settings.a.usage.refresh')}
        >
          {t('settings.a.refresh')}
        </Button>
      </div>

      {/* 无桥接 / UNSUPPORTED 状态 */}
      {unsupported ? (
        <div className="p-5 rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/55 space-y-1.5">
          <div className="text-[length:var(--fs-base)] font-medium text-[var(--text-primary)]">
            {t('settings.a.usage.unavailable')}
          </div>
          <p className="m-0 text-[length:var(--fs-sm)] text-[var(--text-secondary)]">
            {t('settings.a.usage.openDesktop')}
          </p>
        </div>
      ) : null}

      {/* 失败重试状态 */}
      {!unsupported && error ? (
        <ErrorBanner
          error={error}
          title={t('settings.a.usage.loadFailed')}
          actionLabel={t('settings.a.retry')}
          onAction={handleRefresh}
        />
      ) : null}

      {/* 初次加载占位 */}
      {!unsupported && !error && loading && !overview ? (
        <div
          className="p-6 rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/55 flex items-center gap-2.5 text-[length:var(--fs-sm)] text-[var(--text-secondary)]"
          aria-busy="true"
        >
          <RefreshCw className="icon-16 animate-spin" aria-hidden="true" />
          <span>{t('settings.a.usage.loading')}</span>
        </div>
      ) : null}

      {/* 主体统计内容（有数据时或空数据时渲染完整结构） */}
      {!unsupported && !error && overview ? (
        <>
          {empty ? (
            <div className="px-4 py-3 rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/55 flex items-center gap-2.5 text-[length:var(--fs-sm)] text-[var(--text-secondary)]">
              <Activity className="icon-16 text-[var(--text-muted)] shrink-0" aria-hidden="true" />
              <span>{t('settings.a.usage.noUsage')}</span>
            </div>
          ) : null}

          {/* 5 项 KPI 横排卡 */}
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
            {kpis.map((kpi) => (
              <div
                key={kpi.label}
                className="min-w-0 break-words p-3.5 rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-island)] space-y-1"
              >
                <div className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
                  {kpi.label}
                </div>
                <div className="text-[length:var(--fs-lg)] font-semibold tracking-tight text-[var(--text-primary)] font-[family-name:var(--font-mono)]">
                  {kpi.value}
                </div>
                {kpi.sub ? (
                  <div className="text-[length:var(--fs-count)] text-[var(--text-muted)]">
                    {kpi.sub}
                  </div>
                ) : null}
              </div>
            ))}
          </div>

          {/* Token 活动热力图卡片 */}
          <div className="p-4 rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-island)] space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0 space-y-0.5">
                <div className="text-[length:var(--fs-base)] font-medium text-[var(--text-primary)]">
                  {t('settings.a.usage.activity')}
                </div>
                <div
                  className="text-[length:var(--fs-xs)] text-[var(--text-muted)] h-[18px] leading-[18px] truncate"
                  title={activeHeatmapCell
                    ? `${formatHeatmapPeriod(activeHeatmapCell)} · ${formatTokenValue(activeHeatmapCell.value)} · ${formatCalls(activeHeatmapCell.calls)}`
                    : undefined}
                >
                  {activeHeatmapCell ? (
                    <span className="font-[family-name:var(--font-mono)] text-[var(--text-secondary)]">
                      {formatHeatmapPeriod(activeHeatmapCell)}{' · '}
                      {formatTokenValue(activeHeatmapCell.value)}{' · '}{formatCalls(activeHeatmapCell.calls)}
                    </span>
                  ) : (
                    <span>{t('settings.a.usage.weeks52')}</span>
                  )}
                </div>
              </div>

              <div
                className="inline-flex flex-wrap items-center p-0.5 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)]"
                role="group"
                aria-label={t('settings.a.usage.heatmapMode')}
              >
                {(
                  [
                    { id: 'daily', label: t('settings.a.usage.daily') },
                    { id: 'weekly', label: t('settings.a.usage.weekly') },
                    { id: 'cumulative', label: t('settings.a.usage.cumulative') },
                  ] as const
                ).map((item) => {
                  const active = activityMode === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => {
                        setActivityMode(item.id);
                        setSelectedCell(null);
                        setHoveredCell(null);
                      }}
                      className={[
                        'px-2.5 py-1 rounded-[var(--radius-tag)] text-[length:var(--fs-xs)] font-medium border-0 cursor-pointer transition-colors',
                        active
                          ? 'bg-[var(--bg-island)] text-[var(--text-primary)] shadow-xs'
                          : 'bg-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                      ].join(' ')}
                    >
                      {item.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div ref={heatmapWrapperRef} className="relative" data-testid="usage-heatmap-wrapper">
              <div
                className="overflow-x-auto no-scrollbar-x pb-1"
                ref={attachHorizontalWheel}
                onScroll={() => setHoveredCell(null)}
              >
                <svg
                  viewBox={`0 0 ${heatmapSvgWidth} ${heatmapSvgHeight}`}
                  className="w-full min-w-[600px] h-auto block"
                  role="img"
                  aria-label={t('settings.a.usage.heatmap')}
                  onMouseLeave={() => setHoveredCell(null)}
                >
                  {heatmapGrid.cells.map((cell) => {
                    const x = cell.weekIndex * HEATMAP_STEP;
                    const y = cell.dayIndex * HEATMAP_STEP;
                    const fill = HEATMAP_LEVEL_COLORS[cell.level];
                    const isSelected =
                      activeHeatmapCell?.date === cell.date &&
                      activeHeatmapCell?.weekIndex === cell.weekIndex;
                    const titleText = t('settings.a.usage.heatmapCell', {
                      period: formatHeatmapPeriod(cell), tokens: formatTokenValue(cell.value), calls: formatCalls(cell.calls),
                    });
                    return (
                      <rect
                        key={`${cell.weekIndex}-${cell.dayIndex}`}
                        x={x}
                        y={y}
                        width={HEATMAP_CELL_SIZE}
                        height={HEATMAP_CELL_SIZE}
                        rx={2}
                        ry={2}
                        fill={fill}
                        stroke={isSelected ? 'var(--text-primary)' : 'var(--border-hairline)'}
                        strokeWidth={isSelected ? 1.2 : 0.6}
                        tabIndex={0}
                        role="button"
                        aria-label={titleText}
                        aria-pressed={selectedCell?.date === cell.date && selectedCell.weekIndex === cell.weekIndex}
                        onKeyDown={(event) => {
                          if (event.key !== 'Enter' && event.key !== ' ') return;
                          event.preventDefault();
                          setSelectedCell(cell);
                        }}
                        onMouseEnter={(event) => showHeatmapTooltip(cell, event.currentTarget)}
                        onFocus={(event) => showHeatmapTooltip(cell, event.currentTarget)}
                        onBlur={() => setHoveredCell(null)}
                        onClick={() => setSelectedCell(cell)}
                        className="cursor-pointer outline-none"
                      />
                    );
                  })}

                  {heatmapGrid.monthLabels.map((m) => (
                    <text
                      key={m.weekIndex}
                      x={m.weekIndex * HEATMAP_STEP}
                      y={HEATMAP_DAYS_PER_WEEK * HEATMAP_STEP + 11}
                      fontSize="9"
                      fill="var(--text-muted)"
                    >
                      {m.label}
                    </text>
                  ))}
                </svg>
              </div>

              {hovered ? (
                <div
                  role="tooltip"
                  data-testid="usage-heatmap-tooltip"
                  style={{
                    left: `clamp(0px, calc(${hovered.x}px - 8rem), max(0px, calc(100% - 16rem)))`,
                    top: hovered.y,
                    transform: hovered.above ? 'translateY(-100%)' : undefined,
                  }}
                  className="pointer-events-none absolute z-20 w-[16rem] max-w-full break-words rounded-[var(--radius-tag)] border border-[var(--border-hairline)] bg-[var(--bg-elevated)] px-2.5 py-1.5 shadow-[var(--shadow-popover)] text-[length:var(--fs-xs)]"
                >
                  <div className="font-[family-name:var(--font-mono)] font-medium text-[var(--text-primary)]">
                    {formatHeatmapPeriod(hovered.cell)}
                  </div>
                  <div className="font-[family-name:var(--font-mono)] text-[var(--text-secondary)]">
                    {formatTokenValue(hovered.cell.value)} · {formatCalls(hovered.cell.calls)}
                  </div>
                </div>
              ) : null}
            </div>

            <div className="flex items-center justify-end gap-1.5 text-[length:var(--fs-count)] text-[var(--text-muted)]">
              <span>{t('settings.a.usage.less')}</span>
              {HEATMAP_LEVEL_COLORS.map((color, idx) => (
                <span
                  key={idx}
                  className="inline-block w-2.5 h-2.5 rounded-[2px] border border-[var(--border-hairline)]"
                  style={{ backgroundColor: color }}
                  aria-hidden="true"
                />
              ))}
              <span>{t('settings.a.usage.more')}</span>
            </div>
          </div>

          {/* 时间范围工具行 */}
          <div className="flex flex-wrap items-center justify-between gap-3 px-1">
            <div className="flex items-center gap-2 text-[length:var(--fs-sm)] text-[var(--text-secondary)]">
              <span>{t('settings.a.usage.range')}</span>
              {loading ? (
                <span className="inline-flex items-center gap-1 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                  <RefreshCw className="icon-12 animate-spin" aria-hidden="true" />
                  {t('settings.a.usage.switching')}
                </span>
              ) : null}
            </div>

            <div
              className="inline-flex flex-wrap items-center p-0.5 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)]"
              role="group"
              aria-label={t('settings.a.usage.rangePicker')}
            >
              {([7, 30] as const).map((days) => {
                const active = rangeDays === days;
                return (
                  <button
                    key={days}
                    type="button"
                    aria-pressed={active}
                    disabled={loading}
                    onClick={() => handleRangeChange(days)}
                    className={[
                      'px-3 py-1 rounded-[var(--radius-tag)] text-[length:var(--fs-xs)] font-medium border-0 cursor-pointer transition-colors disabled:opacity-60',
                      active
                        ? 'bg-[var(--bg-island)] text-[var(--text-primary)] shadow-xs'
                        : 'bg-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                    ].join(' ')}
                  >
                    {t('settings.a.usage.recentDays', { days })}
                  </button>
                );
              })}
            </div>
          </div>

          {/* 每日 Token 趋势图卡片 */}
          <div className="p-4 rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-island)] space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <div className="text-[length:var(--fs-base)] font-medium text-[var(--text-primary)]">
                  {t('settings.a.usage.trend')}
                </div>
                <span className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                  {t('settings.a.usage.recentDays', { days: overview.rangeDays })}
                </span>
              </div>

              {visibleSeries.length > 0 ? (
                <div className="flex min-w-0 max-w-full flex-wrap items-center gap-x-2 gap-y-1 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
                  {visibleSeries.map((s) => {
                    const pinned = pinnedSeries === s;
                    return (
                      <button
                        key={s.key}
                        type="button"
                        data-usage-series-legend={s.key}
                        aria-pressed={pinned}
                        title={pinned ? t('settings.a.usage.unpin', { name: s.label }) : t('settings.a.usage.pin', { name: s.label })}
                        onMouseEnter={() => setHoveredSeriesKey(s.key)}
                        onMouseLeave={() => setHoveredSeriesKey((prev) => (prev === s.key ? null : prev))}
                        onFocus={() => setKeyboardSeriesKey(s.key)}
                        onBlur={() => setKeyboardSeriesKey((prev) => (prev === s.key ? null : prev))}
                        onClick={() => {
                          setHoveredSeriesKey(null);
                          setKeyboardSeriesKey(null);
                          setPinnedSeriesKey((prev) => (prev === s.key ? null : s.key));
                        }}
                        className="inline-flex min-h-6 min-w-0 max-w-full cursor-pointer items-center gap-1.5 rounded-[var(--radius-tag)] border border-transparent px-1.5 py-0.5 text-left hover:bg-[var(--bg-hover)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] aria-pressed:border-[var(--border-strong)] aria-pressed:bg-[var(--bg-hover)]"
                      >
                        <svg width="36" height="8" className="shrink-0" aria-hidden="true">
                          <line x1="0" y1="4" x2="36" y2="4" stroke={s.color} strokeWidth={2} strokeDasharray={s.dash} />
                        </svg>
                        <span className="min-w-0 [overflow-wrap:anywhere] font-[family-name:var(--font-mono)]">{s.label}</span>
                      </button>
                    );
                  })}
                </div>
              ) : null}
            </div>

            <div
              data-testid="usage-trend-detail-bar"
              ref={attachHorizontalWheel}
              title={
                activeHoverDate
                  ? `${activeHoverDate} · ${trendChart.computedSeries
                      .map(
                        (s) =>
                          `${s.label}: ${formatCompactCnTokens(s.pointMap.get(activeHoverDate) ?? 0)}`,
                      )
                      .join(' · ')}`
                  : undefined
              }
              className={`${activeHoverDate ? '' : 'invisible '}h-[32px] px-2.5 rounded-[var(--radius-tag)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] flex items-center gap-3 text-[length:var(--fs-xs)] overflow-x-auto no-scrollbar-x whitespace-nowrap`}
            >
              {activeHoverDate ? (
                <>
                  <span className="font-[family-name:var(--font-mono)] text-[var(--text-primary)] shrink-0">
                    {activeHoverDate}
                  </span>
                  {trendChart.computedSeries.map((s) => (
                    <span key={s.key} className="inline-flex items-center gap-1 text-[var(--text-secondary)] shrink-0">
                      <span
                        className="inline-block w-1.5 h-1.5 rounded-full shrink-0"
                        style={{ backgroundColor: s.color }}
                        aria-hidden="true"
                      />
                      <span className={highlightedSeries === s ? 'font-semibold text-[var(--text-primary)]' : undefined}>{s.label}:</span>
                      <span className="font-[family-name:var(--font-mono)] text-[var(--text-primary)]">
                        {formatCompactCnTokens(s.pointMap.get(activeHoverDate) ?? 0)}
                      </span>
                    </span>
                  ))}
                </>
              ) : null}
            </div>

            {visibleSeries.length === 0 ? (
              <div className="h-[140px] flex items-center justify-center rounded-[var(--radius-tag)] border border-dashed border-[var(--border-hairline)] text-[length:var(--fs-sm)] text-[var(--text-muted)]">
                {t('settings.a.usage.noTrend')}
              </div>
            ) : (
              <div
                className="w-full overflow-x-auto no-scrollbar-x"
                ref={attachHorizontalWheel}
              >
                <svg
                  viewBox={`0 0 ${trendChart.width} ${trendChart.height}`}
                  className="w-full min-w-[480px] h-auto block"
                  role="img"
                  aria-label={t('settings.a.usage.trend')}
                >
                  {/* 水平参考线 */}
                  {[0, 0.5, 1].map((ratio) => {
                    const y =
                      trendChart.plotBottom -
                      ratio * (trendChart.plotBottom - trendChart.padTop);
                    const val = Math.round(trendChart.yMax * ratio);
                    return (
                      <g key={ratio}>
                        <line
                          x1={trendChart.padLeft}
                          y1={y}
                          x2={trendChart.width - trendChart.padRight}
                          y2={y}
                          stroke="var(--border-hairline)"
                          strokeDasharray={ratio === 0 ? undefined : '3 3'}
                          strokeWidth={1}
                        />
                        <text
                          x={trendChart.padLeft - 6}
                          y={y + 3}
                          textAnchor="end"
                          fontSize="9"
                          fill="var(--text-muted)"
                        >
                          {formatCompactCnTokens(val)}
                        </text>
                      </g>
                    );
                  })}

                  {/* 悬停列竖线 */}
                  {hoveredDateIdx !== null && trendChart.dates[hoveredDateIdx] ? (
                    <line
                      x1={trendChart.getX(hoveredDateIdx)}
                      y1={trendChart.padTop}
                      x2={trendChart.getX(hoveredDateIdx)}
                      y2={trendChart.plotBottom}
                      stroke="var(--border-strong)"
                      strokeWidth={1}
                    />
                  ) : null}

                  {/* 平滑曲线 */}
                  {plottedSeries.map((s) => (
                    <path
                      key={s.key}
                      d={s.path}
                      fill="none"
                      stroke={s.color}
                      strokeWidth={highlightedSeries === s ? 2.8 : 2}
                      strokeDasharray={s.dash}
                      strokeLinejoin="round"
                      opacity={
                        highlightedSeries && highlightedSeries !== s ? 0.18 : 1
                      }
                      className="motion-safe:transition-[opacity,stroke-width] duration-[var(--duration-micro)]"
                    />
                  ))}

                  {/* 悬停交互热区与 X 轴日期刻度 */}
                  {trendChart.dates.map((date, idx) => {
                    const x = trendChart.getX(idx);
                    const colWidth =
                      trendChart.dates.length > 1
                        ? trendChart.plotWidth / (trendChart.dates.length - 1)
                        : trendChart.plotWidth;
                    const showTick =
                      trendChart.dates.length <= 8 ||
                      idx === 0 ||
                      idx === trendChart.dates.length - 1 ||
                      idx % Math.ceil(trendChart.dates.length / 6) === 0;
                    return (
                      <g key={date}>
                        {showTick ? (
                          <text
                            x={x}
                            y={trendChart.height - 6}
                            textAnchor="middle"
                            fontSize="9"
                            fill="var(--text-muted)"
                          >
                            {date.slice(5)}
                          </text>
                        ) : null}
                        <rect
                          x={Math.max(trendChart.padLeft, x - colWidth / 2)}
                          y={trendChart.padTop}
                          width={colWidth}
                          height={trendChart.plotBottom - trendChart.padTop}
                          fill="transparent"
                          tabIndex={0}
                          aria-label={t('settings.a.usage.trendDetails', { date })}
                          onMouseEnter={() => setHoveredDateIdx(idx)}
                          onFocus={() => setHoveredDateIdx(idx)}
                          onMouseLeave={() => setHoveredDateIdx(null)}
                          className="cursor-crosshair outline-none"
                        />
                      </g>
                    );
                  })}
                </svg>
              </div>
            )}
          </div>

          {/* 模型用量卡片 */}
          <div className="p-4 rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-island)] space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div className="text-[length:var(--fs-base)] font-medium text-[var(--text-primary)]">
                {t('settings.a.usage.modelUsage')}
              </div>
              <div className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                {t('settings.a.usage.recentDays', { days: overview.rangeDays })}
              </div>
            </div>

            {sortedModels.length === 0 ? (
              <div className="py-6 text-center text-[length:var(--fs-sm)] text-[var(--text-muted)]">
                {t('settings.a.usage.noUsage')}
              </div>
            ) : (
              <div className="space-y-3">
                {sortedModels.map((model, idx) => {
                  const pct = formatSharePercent(model.share);
                  const barWidth = `${Math.min(100, Math.max(0, model.share * 100))}%`;
                  const barColor = TREND_SERIES_PALETTE[idx % TREND_SERIES_PALETTE.length];
                  return (
                    <div key={model.key} className="space-y-1.5">
                      <div className="flex items-center justify-between gap-3 text-[length:var(--fs-sm)]">
                        <span className="font-[family-name:var(--font-mono)] text-[var(--text-primary)] truncate">
                          {model.providerId ? `${model.providerId}/${model.modelId}` : model.modelId}
                        </span>
                        <span className="font-[family-name:var(--font-mono)] text-[var(--text-secondary)] shrink-0">
                          {pct}
                        </span>
                      </div>

                      <div className="h-1.5 w-full rounded-full bg-[var(--bg-subtle)] overflow-hidden">
                        <div
                          className="h-full rounded-full transition-[width] duration-200"
                          style={{ width: barWidth, backgroundColor: barColor }}
                        />
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-2 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                        <span className="font-[family-name:var(--font-mono)]">
                          {t('settings.a.usage.modelDetails', {
                            total: formatCompactCnTokens(model.totalTokens, locale),
                            input: formatCompactCnTokens(model.inputTokens, locale),
                            output: formatCompactCnTokens(model.outputTokens, locale),
                            cache: formatCompactCnTokens(model.cacheReadTokens, locale),
                          })}
                        </span>
                        <span>{formatCalls(model.calls)}</span>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {overview.unattachedSessionCalls > 0 ? (
              <div className="pt-2 border-t border-[var(--border-hairline)] flex items-start gap-2 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                <Info className="icon-14 shrink-0 mt-0.5" aria-hidden="true" />
                <span>
                  {t('settings.a.usage.auxiliary', {
                    calls: overview.unattachedSessionCalls.toLocaleString(locale),
                    tokens: formatCompactCnTokens(overview.unattachedSessionTokens, locale),
                  })}
                </span>
              </div>
            ) : null}
          </div>
        </>
      ) : null}
    </section>
  );
};
