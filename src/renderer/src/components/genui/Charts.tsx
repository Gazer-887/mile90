import { translate } from '@shared/i18n/index.js';
import React, { useMemo, useState } from 'react';
import { useI18n } from '@renderer/i18n';
import { compileMathExprProgram } from '@shared/genui/client/safe-math';
import { mapBounds, isMapProjectable } from '@shared/genui/client/map-data';
import type { GenuiActionContext } from './RenderNode';

/**
 * GenUI 图表族（九十里路 G3）：chart / plot / map / diagram / blocks 等
 * 需要真实几何计算的组件。
 *
 * 约束（Design.md §99、§107）：
 * - 只用真实数据与真实单位，不编造数值；
 * - 颜色只取语义令牌与强调色，不引入暖黄/翡翠，不铺彩色底块；
 * - 悬停读值完全本地，只有显式点击（节点带 action 时）才回传模型。
 */

type Rec = Record<string, unknown>;

function str(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function num(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function arr(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function rec(value: unknown): Rec {
  return (value ?? {}) as Rec;
}

/**
 * 图表高度上限（px）。
 *
 * SVG 用 `w-full` 会按容器宽度等比放大：对话区 700px 宽时 viewBox 只有 320×150，
 * 高度会被拉到 300px+，一根柱子吃掉半屏。这里给绘制区加一条高度上限，
 * 宽度仍然跟随容器（响应式），只把「等比放大导致的高瘦」压住。
 */
const CHART_MAX_HEIGHT = 220;

/**
 * 图表系列配色：中性灰阶为主，只读蓝作为第二系列区分。
 *
 * 不用 `--accent`：它在深色主题下是近白色，大块柱子会变成整片白块
 * （Design.md §107 明确不铺整片色块）；`--text-secondary` 在浅色是深灰、
 * 深色是浅灰，两个主题下都是中等对比，图表读得清又不抢正文。
 */
const SERIES_COLORS = [
  'var(--text-secondary)',
  'var(--status-readonly)',
  'var(--text-muted)',
  'var(--border-strong)',
  'var(--status-success)',
];

function seriesColor(explicit: unknown, index: number): string {
  const given = str(explicit);
  return given !== '' ? given : SERIES_COLORS[index % SERIES_COLORS.length]!;
}

/** 数值读数：统一最多两位小数，避免图表标签出现长尾浮点。 */
function formatValue(value: number): string {
  if (!Number.isFinite(value)) return '—';
  if (Number.isInteger(value)) return String(value);
  return String(Number(value.toFixed(2)));
}

/** 通用空态：图表没有数据时如实说明，不画空坐标系。 */
export const ChartEmpty: React.FC<{ text: string }> = ({ text }) => (
  <div className="rounded-[var(--radius-panel)] border border-dashed border-[var(--border-hairline)] px-3 py-4 text-center text-[length:var(--fs-xs)] text-[var(--text-muted)]">
    {text}
  </div>
);

interface ChartPoint {
  label: string
  value: number
  color?: string
}

interface ChartSeries {
  label?: string
  color: string
  points: ChartPoint[]
}

/** 读取 chart 节点的数据：单系列读 data，多系列读 series。 */
function readChart(node: Rec): { series: ChartSeries[]; labels: string[] } {
  const rawSeries = arr(node.series);
  if (rawSeries.length > 0) {
    const series: ChartSeries[] = rawSeries.map((entry, index) => {
      const item = rec(entry);
      return {
        label: typeof item.label === 'string' ? item.label : undefined,
        color: seriesColor(item.color, index),
        points: arr(item.data).map((datum) => {
          const d = rec(datum);
          return { label: str(d.label), value: num(d.value), color: str(d.color) || undefined };
        }),
      };
    });
    const labels = series[0]?.points.map((point) => point.label) ?? [];
    return { series, labels };
  }
  const data = arr(node.data).map((datum) => {
    const d = rec(datum);
    return { label: str(d.label), value: num(d.value), color: str(d.color) || undefined };
  });
  return {
    series: [{ label: '', color: SERIES_COLORS[0]!, points: data }],
    labels: data.map((point) => point.label),
  };
}

export const ChartView: React.FC<{
  node: Rec;
  ctx?: Pick<GenuiActionContext, 'onAction'>;
  compactLine?: { label: string; max: number };
}> = ({ node, ctx, compactLine }) => {
  const { t } = useI18n();
  const kind = str(node.kind, 'bars');
  const horizontal = node.horizontal === true;
  const stacked = node.stacked === true;
  const { series, labels } = useMemo(() => readChart(node), [node]);
  const action = str(node.action);
  const [hover, setHover] = useState<{
    label: string;
    values: Array<{ label: string; seriesIndex?: number; value: number; color: string }>;
  } | null>(null);
  const [selected, setSelected] = useState<string | null>(null);

  const points = series.flatMap((entry) => entry.points);
  if (points.length === 0) return <ChartEmpty text={t('genui.chartEmpty')} />;

  const values = series.flatMap((entry) => entry.points.map((point) => point.value));
  const maxValue = Math.max(...values, compactLine?.max ?? 0);
  const minValue = Math.min(...values, 0);
  const span = maxValue - minValue || 1;

  const select = (label: string) => {
    setSelected(label);
    if (!action || !ctx?.onAction) return;
    const picked = series.map((entry, index) => {
      const point = entry.points.find((candidate) => candidate.label === label);
      // 回传沿用旧版默认名称。
      const seriesName = entry.label ?? translate('zh-CN', 'genui.chartSeries', { index: index + 1 });
      return { series: seriesName, label, value: point?.value ?? null };
    });
    ctx.onAction(action, { type: 'chart', kind, selection: picked });
  };

  const seriesLabel = (index: number) => series[index]?.label ?? t('genui.chartSeries', { index: index + 1 });
  const readout = hover ? (
    <div className="pointer-events-none absolute right-1 top-0 z-10 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-elevated)] px-2 py-1 text-[length:var(--fs-count)] shadow-[var(--shadow-popover)]">
      <div className="font-medium text-[var(--text-primary)]">{hover.label}</div>
      {hover.values.map((entry) => {
        const label = entry.seriesIndex === undefined ? '' : seriesLabel(entry.seriesIndex);
        return (
          <div key={entry.seriesIndex ?? entry.label} className="flex items-center gap-1.5 tabular-nums text-[var(--text-secondary)]">
            <span className="inline-block h-1.5 w-1.5 rounded-full" style={{ background: entry.color }} aria-hidden="true" />
            {label === '' ? '' : t('genui.chartReadoutLabel', { label })}
            {formatValue(entry.value)}
          </div>
        );
      })}
    </div>
  ) : null;

  if (kind === 'donut') {
    const single = series[0]!;
    const total = single.points.reduce((acc, point) => acc + Math.max(point.value, 0), 0);
    if (total <= 0) return <ChartEmpty text={t('genui.chartDonutEmpty')} />;
    const radius = 44;
    const circumference = 2 * Math.PI * radius;
    let offset = 0;
    return (
      <div className="relative">
        {readout}
        <div className="flex flex-wrap items-center gap-4">
          <svg width="120" height="120" viewBox="0 0 120 120" role="img" aria-label={t('genui.chartDonut')}>
            {single.points.map((point, index) => {
              const share = Math.max(point.value, 0) / total;
              const dash = share * circumference;
              const dashOffset = -offset * circumference;
              offset += share;
              const color = point.color ?? seriesColor(undefined, index);
              return (
                <circle
                  key={`${point.label}-${index}`}
                  cx="60"
                  cy="60"
                  r={radius}
                  fill="none"
                  stroke={color}
                  strokeWidth={selected === point.label ? 14 : 11}
                  strokeDasharray={`${dash} ${circumference - dash}`}
                  strokeDashoffset={dashOffset}
                  transform="rotate(-90 60 60)"
                  className="cursor-pointer transition-[stroke-width] duration-[var(--duration-micro)]"
                  onMouseEnter={() =>
                    setHover({ label: point.label, values: [{ label: point.label, value: point.value, color }] })
                  }
                  onMouseLeave={() => setHover(null)}
                  onClick={() => select(point.label)}
                />
              );
            })}
          </svg>
          <ul className="m-0 p-0 list-none space-y-1 text-[length:var(--fs-xs)]">
            {single.points.map((point, index) => (
              <li key={`${point.label}-legend-${index}`} className="flex items-center gap-1.5">
                <span
                  className="inline-block h-2 w-2 rounded-full"
                  style={{ background: point.color ?? seriesColor(undefined, index) }}
                  aria-hidden="true"
                />
                <span className="text-[var(--text-secondary)]">{point.label}</span>
                <span className="tabular-nums text-[var(--text-primary)]">
                  {t('genui.chartDonutValue', { value: formatValue(point.value), percent: Math.round((Math.max(point.value, 0) / total) * 100) })}
                </span>
              </li>
            ))}
          </ul>
        </div>
      </div>
    );
  }

  if (kind === 'line') {
    const width = 320;
    const height = compactLine ? 48 : 140;
    const padding = compactLine ? 3 : 8;
    const count = Math.max(...series.map((entry) => entry.points.length), 1);
    const x = (index: number) => padding + (count === 1 ? 0 : (index / (count - 1)) * (width - padding * 2));
    const y = (value: number) => height - padding - ((value - minValue) / span) * (height - padding * 2);
    return (
      <div className="relative">
        {readout}
        <svg
          viewBox={`0 0 ${width} ${height}`}
          className="w-full"
          style={{ maxHeight: compactLine ? height : CHART_MAX_HEIGHT }}
          preserveAspectRatio={compactLine ? 'none' : undefined}
          role="img"
          aria-label={compactLine?.label ?? t('genui.chartLine')}
        >
          <line x1={padding} y1={height - padding} x2={width - padding} y2={height - padding} stroke="var(--border-hairline)" strokeWidth="1" />
          {series.map((entry, seriesIndex) => {
            const path = entry.points
              .map((point, index) => `${index === 0 ? 'M' : 'L'}${x(index).toFixed(1)},${y(point.value).toFixed(1)}`)
              .join(' ');
            return (
              <g key={`${entry.label}-${seriesIndex}`}>
                <path d={path} fill="none" stroke={entry.color} strokeWidth="1.75" strokeLinejoin="round" />
                {compactLine ? null : entry.points.map((point, index) => (
                  <circle
                    key={`${point.label}-${index}`}
                    cx={x(index)}
                    cy={y(point.value)}
                    r={selected === point.label ? 4 : 2.5}
                    fill={entry.color}
                    className="cursor-pointer"
                    onMouseEnter={() =>
                      setHover({
                        label: point.label,
                        values: series
                          .map((candidate, seriesIndex) => {
                            const match = candidate.points.find((item) => item.label === point.label);
                            return match === undefined
                              ? null
                              : { label: point.label, seriesIndex, value: match.value, color: candidate.color };
                          })
                          .filter((item): item is { label: string; seriesIndex: number; value: number; color: string } => item !== null),
                      })
                    }
                    onMouseLeave={() => setHover(null)}
                    onClick={() => select(point.label)}
                  />
                ))}
              </g>
            );
          })}
        </svg>
        {compactLine ? null : <div className="flex justify-between text-[length:var(--fs-count)] text-[var(--text-muted)]">
          <span>{labels[0] ?? ''}</span>
          <span>{labels[labels.length - 1] ?? ''}</span>
        </div>}
      </div>
    );
  }

  // bars：垂直 / 水平，支持分组与堆叠。
  if (horizontal) {
    return (
      <div className="relative space-y-1.5">
        {readout}
        {labels.map((label, labelIndex) => {
          const rowTotal = series.reduce((acc, entry) => acc + (entry.points[labelIndex]?.value ?? 0), 0);
          const scale = Math.max(maxValue, 1);
          return (
            <div
              key={`${label}-${labelIndex}`}
              className="flex items-center gap-2 cursor-pointer"
              onMouseEnter={() =>
                setHover({
                  label,
                  values: series
                    .map((entry, seriesIndex) => ({
                      label,
                      seriesIndex,
                      value: entry.points[labelIndex]?.value ?? 0,
                      color: entry.color,
                    })),
                })
              }
              onMouseLeave={() => setHover(null)}
              onClick={() => select(label)}
            >
              <span className="w-20 shrink-0 truncate text-[length:var(--fs-xs)] text-[var(--text-secondary)]" title={label}>
                {label}
              </span>
              <span className="flex h-3.5 flex-1 overflow-hidden rounded-[var(--radius-badge)] bg-[var(--bg-subtle)]">
                {series.map((entry, seriesIndex) => {
                  const value = entry.points[labelIndex]?.value ?? 0;
                  const share = stacked ? (rowTotal === 0 ? 0 : (value / rowTotal) * (rowTotal / scale)) : value / scale;
                  return (
                    <span
                      key={`${entry.label}-${seriesIndex}`}
                      className="h-full"
                      style={{
                        width: `${Math.max(share * 100, 0)}%`,
                        background: entry.color,
                        opacity: selected !== null && selected !== label ? 0.45 : 1,
                      }}
                    />
                  );
                })}
              </span>
              <span className="w-12 shrink-0 text-right tabular-nums text-[length:var(--fs-xs)] text-[var(--text-primary)]">
                {formatValue(rowTotal)}
              </span>
            </div>
          );
        })}
      </div>
    );
  }

  const barCount = labels.length * (stacked ? 1 : series.length);
  const width = Math.max(240, barCount * 26);
  const height = 150;
  const padding = 10;
  const groupWidth = (width - padding * 2) / Math.max(labels.length, 1);
  const barWidth = stacked ? groupWidth * 0.5 : (groupWidth * 0.7) / Math.max(series.length, 1);
  const baseline = height - padding;
  const yScale = (value: number) => ((value - minValue) / span) * (height - padding * 2);
  return (
    <div className="relative">
      {readout}
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="w-full"
        style={{ maxHeight: CHART_MAX_HEIGHT }}
        role="img"
        aria-label={t('genui.chartBar')}
      >
        <line x1={padding} y1={baseline} x2={width - padding} y2={baseline} stroke="var(--border-hairline)" strokeWidth="1" />
        {labels.map((label, labelIndex) => {
          let stackTop = 0;
          return (
            <g key={`${label}-${labelIndex}`}>
              {series.map((entry, seriesIndex) => {
                const value = entry.points[labelIndex]?.value ?? 0;
                const barHeight = Math.max(yScale(value), value === 0 ? 0 : 1);
                const x = stacked
                  ? padding + groupWidth * labelIndex + groupWidth * 0.25
                  : padding + groupWidth * labelIndex + groupWidth * 0.15 + seriesIndex * barWidth;
                const y = stacked ? baseline - stackTop - barHeight : baseline - barHeight;
                if (stacked) stackTop += barHeight;
                return (
                  <rect
                    key={`${entry.label}-${seriesIndex}`}
                    x={x}
                    y={y}
                    width={Math.max(barWidth - 2, 2)}
                    height={barHeight}
                    fill={entry.color}
                    opacity={selected !== null && selected !== label ? 0.45 : 1}
                    className="cursor-pointer"
                    onMouseEnter={() =>
                      setHover({
                        label,
                        values: series.map((candidate, seriesIndex) => ({
                          label,
                          seriesIndex,
                          value: candidate.points[labelIndex]?.value ?? 0,
                          color: candidate.color,
                        })),
                      })
                    }
                    onMouseLeave={() => setHover(null)}
                    onClick={() => select(label)}
                  />
                );
              })}
              <text
                x={padding + groupWidth * labelIndex + groupWidth / 2}
                y={height - 1}
                textAnchor="middle"
                fontSize="9"
                fill="var(--text-muted)"
              >
                {label.length > 8 ? `${label.slice(0, 7)}…` : label}
              </text>
            </g>
          );
        })}
      </svg>
      {series.length > 1 ? (
        <ul className="m-0 mt-1 flex list-none flex-wrap gap-3 p-0 text-[length:var(--fs-count)]">
          {series.map((entry, index) => (
            <li key={`${entry.label}-legend-${index}`} className="flex items-center gap-1.5">
              <span className="inline-block h-2 w-2 rounded-full" style={{ background: entry.color }} aria-hidden="true" />
              <span className="text-[var(--text-secondary)]">{seriesLabel(index)}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
};

/** plot：安全表达式采样绘制，参数滑条本地生效，提交后回传。 */
export const PlotView: React.FC<{ node: Rec; ctx: GenuiActionContext }> = ({ node, ctx }) => {
  const { t } = useI18n();
  const series = arr(node.series).map((entry) => rec(entry));
  const xMin = num(node.xMin, -10);
  const xMax = num(node.xMax, 10);
  const yMinRaw = node.yMin;
  const yMaxRaw = node.yMax;
  const action = str(node.action);
  const [params, setParams] = useState<Record<string, number>>(() => {
    const initial: Record<string, number> = {};
    for (const entry of series) {
      for (const param of arr(entry.params)) {
        const p = rec(param);
        initial[`${str(p.name)}`] = num(p.value);
      }
    }
    return initial;
  });
  const [hover, setHover] = useState<{ x: number; values: Array<{ label: string; y: number; color: string }> } | null>(null);

  const programs = useMemo(
    () =>
      series.map((entry) => {
        const expr = str(entry.expr);
        const program = compileMathExprProgram(expr, {
          vars: params,
          allowImplicitVariables: true,
        });
        return { expr, program };
      }),
    [series, params],
  );

  const sampleCount = 120;
  const samples: Array<{ x: number; ys: Array<number | null> }> = [];
  if (xMax > xMin) {
    for (let index = 0; index <= sampleCount; index += 1) {
      const x = xMin + ((xMax - xMin) * index) / sampleCount;
      samples.push({
        x,
        ys: programs.map(({ program }) => {
          if (program === null) return null;
          const y = program.evaluate(x);
          return Number.isFinite(y) ? y : null;
        }),
      });
    }
  }
  const allY = samples.flatMap((sample) => sample.ys).filter((y): y is number => y !== null);
  if (samples.length === 0 || allY.length === 0) {
    return <ChartEmpty text={t('genui.chartPlotEmpty')} />;
  }
  const yLo = typeof yMinRaw === 'number' ? num(yMinRaw) : Math.min(...allY);
  const yHi = typeof yMaxRaw === 'number' ? num(yMaxRaw) : Math.max(...allY);
  const ySpan = yHi - yLo || 1;
  const width = 320;
  const height = 150;
  const pad = 8;
  const px = (x: number) => pad + ((x - xMin) / (xMax - xMin)) * (width - pad * 2);
  const py = (y: number) => height - pad - ((y - yLo) / ySpan) * (height - pad * 2);

  const paramList = series.flatMap((entry, seriesIndex) =>
    arr(entry.params).map((param) => ({ param: rec(param), seriesIndex })),
  );

  const commitParams = () => {
    if (!action || !ctx.onAction) return;
    ctx.onAction(action, { type: 'plot', params });
  };

  return (
    <div className="space-y-2">
      {str(node.title) !== '' ? (
        <div className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">{str(node.title)}</div>
      ) : null}
      <div className="relative">
        {hover ? (
          <div className="pointer-events-none absolute right-1 top-0 z-10 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-elevated)] px-2 py-1 text-[length:var(--fs-count)] tabular-nums shadow-[var(--shadow-popover)]">
            x = {formatValue(hover.x)}
            {hover.values.map((entry) => (
              <div key={entry.label} style={{ color: entry.color }}>
                {entry.label}: {formatValue(entry.y)}
              </div>
            ))}
          </div>
        ) : null}
        <svg
          viewBox={`0 0 ${width} ${height}`}
          className="w-full"
          style={{ maxHeight: CHART_MAX_HEIGHT }}
          role="img"
          aria-label={str(node.title, t('genui.chartPlotLabel'))}
          onMouseLeave={() => setHover(null)}
          onMouseMove={(event) => {
            const rect = event.currentTarget.getBoundingClientRect();
            if (rect.width <= 0) return;
            const ratio = Math.min(Math.max((event.clientX - rect.left) / rect.width, 0), 1);
            const x = xMin + ratio * (xMax - xMin);
            const sample = samples.reduce((best, candidate) =>
              Math.abs(candidate.x - x) < Math.abs(best.x - x) ? candidate : best,
            );
            setHover({
              x: sample.x,
              values: sample.ys.map((y, index) => ({
                label: str(series[index]?.label, str(series[index]?.expr, `f${index + 1}`)),
                y: y ?? Number.NaN,
                color: seriesColor(series[index]?.color, index),
              })),
            });
          }}
        >
          <line x1={pad} y1={height - pad} x2={width - pad} y2={height - pad} stroke="var(--border-hairline)" />
          <line x1={px(Math.min(Math.max(0, xMin), xMax))} y1={pad} x2={px(Math.min(Math.max(0, xMin), xMax))} y2={height - pad} stroke="var(--border-hairline)" />
          {programs.map(({ program, expr }, index) => {
            if (program === null) return null;
            const path = samples
              .map((sample) => {
                const y = sample.ys[index];
                return y === null ? null : `${px(sample.x).toFixed(1)},${py(y).toFixed(1)}`;
              })
              .filter((point): point is string => point !== null)
              .join(' ');
            if (path === '') return null;
            return (
              <polyline
                key={`${expr}-${index}`}
                points={path}
                fill="none"
                stroke={seriesColor(series[index]?.color, index)}
                strokeWidth="1.75"
              />
            );
          })}
        </svg>
      </div>
      <div className="flex flex-wrap gap-x-3 gap-y-1 text-[length:var(--fs-count)]">
        {programs.map(({ expr, program }, index) => (
          <span key={`${expr}-legend-${index}`} className="flex items-center gap-1.5">
            <span className="inline-block h-2 w-2 rounded-full" style={{ background: seriesColor(series[index]?.color, index) }} aria-hidden="true" />
            <span className="font-[family-name:var(--font-mono)] text-[var(--text-secondary)]">
              {str(series[index]?.label, expr)}
            </span>
            {program === null ? <span className="text-[var(--status-danger)]">{t('genui.chartPlotInvalid')}</span> : null}
          </span>
        ))}
      </div>
      {paramList.length > 0 ? (
        <div className="space-y-1.5">
          {paramList.map(({ param }, index) => {
            const name = str(param.name);
            const min = num(param.min, -10);
            const max = num(param.max, 10);
            const step = num(param.step, (max - min) / 100 || 0.1);
            const value = params[name] ?? num(param.value);
            return (
              <label key={`${name}-${index}`} className="flex items-center gap-2 text-[length:var(--fs-count)]">
                <span className="w-10 shrink-0 font-[family-name:var(--font-mono)] text-[var(--text-secondary)]">{name}</span>
                <input
                  type="range"
                  min={min}
                  max={max}
                  step={step}
                  value={value}
                  className="h-1.5 flex-1 accent-[var(--accent)]"
                  onChange={(event) => setParams((prev) => ({ ...prev, [name]: Number(event.target.value) }))}
                  onMouseUp={commitParams}
                  onTouchEnd={commitParams}
                />
                <span className="w-10 shrink-0 text-right tabular-nums text-[var(--text-muted)]">{formatValue(value)}</span>
              </label>
            );
          })}
        </div>
      ) : null}
    </div>
  );
};

/** map：本地坐标投影，绝不请求地理编码服务；点击选点回传 id。 */
export const MapView: React.FC<{ node: Rec; ctx: GenuiActionContext }> = ({ node, ctx }) => {
  const { t } = useI18n();
  const locations = arr(node.locations).map((entry) => rec(entry));
  const routes = arr(node.routes).map((entry) => rec(entry));
  const mapId = str(node.id);
  const [selected, setSelected] = useState<string>(str(node.selected));
  const [hover, setHover] = useState<string | null>(null);

  if (locations.length === 0) return <ChartEmpty text={t('genui.chartMapEmpty')} />;

  const allPoints: Array<[number, number]> = [
    ...locations
      .map((entry) => arr(entry.coordinates))
      .filter((coords) => coords.length === 2)
      .map((coords) => [Number(coords[0]), Number(coords[1])] as [number, number])
      .filter((point) => Number.isFinite(point[0]) && Number.isFinite(point[1]) && isMapProjectable(point)),
    ...routes.flatMap((entry) =>
      arr(entry.coordinates)
        .map((point) => arr(point))
        .filter((point) => point.length === 2)
        .map((point) => [Number(point[0]), Number(point[1])] as [number, number])
        .filter((point) => Number.isFinite(point[0]) && Number.isFinite(point[1]) && isMapProjectable(point)),
    ),
  ];
  const centerRaw = arr(node.center);
  const center: [number, number] | null =
    centerRaw.length === 2 && Number.isFinite(Number(centerRaw[0])) && Number.isFinite(Number(centerRaw[1]))
      ? [Number(centerRaw[0]), Number(centerRaw[1])]
      : null;
  const bounds = center !== null
    ? ([[center[0] - 2, center[1] - 1.4], [center[0] + 2, center[1] + 1.4]] as [[number, number], [number, number]])
    : mapBounds(allPoints);
  if (bounds === undefined) return <ChartEmpty text={t('genui.chartMapInvalid')} />;

  const [[west, south], [east, north]] = bounds;
  const lngSpan = east - west || 1;
  const latSpan = north - south || 1;
  const width = 320;
  const height = num(node.height, 220);
  const project = ([lng, lat]: [number, number]): [number, number] => [
    ((lng - west) / lngSpan) * width,
    height - ((lat - south) / latSpan) * height,
  ];

  const pick = (id: string) => {
    setSelected(id);
    if (!ctx.onAction) return;
    // 没有 id 的 map 仍可点选（本地高亮），但不回传——避免无主字段。
    if (mapId === '') return;
    ctx.setField(mapId, id);
    ctx.onAction(str(node.action, 'map-select'), { type: 'map', id: mapId, value: id });
  };

  return (
    <div className="space-y-1.5">
      {str(node.title) !== '' ? (
        <div className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">{str(node.title)}</div>
      ) : null}
      <div className="relative overflow-hidden rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)]">
        <svg viewBox={`0 0 ${width} ${height}`} className="block w-full" role="img" aria-label={str(node.title, t('genui.chartMapLabel'))}>
          {Array.from({ length: 5 }, (_unused, index) => (
            <line
              key={`grid-${index}`}
              x1={0}
              y1={(height / 4) * index}
              x2={width}
              y2={(height / 4) * index}
              stroke="var(--border-hairline)"
              strokeWidth="0.5"
            />
          ))}
          {Array.from({ length: 5 }, (_unused, index) => (
            <line
              key={`grid-v-${index}`}
              x1={(width / 4) * index}
              y1={0}
              x2={(width / 4) * index}
              y2={height}
              stroke="var(--border-hairline)"
              strokeWidth="0.5"
            />
          ))}
          {routes.map((route, index) => {
            const points = arr(route.coordinates)
              .map((point) => arr(point))
              .filter((point) => point.length === 2)
              .map((point) => project([Number(point[0]), Number(point[1])]))
              .map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`)
              .join(' ');
            return (
              <polyline
                key={`${str(route.id)}-${index}`}
                points={points}
                fill="none"
                stroke="var(--status-readonly)"
                strokeWidth="1.5"
                strokeDasharray="4 3"
              />
            );
          })}
          {locations.map((location, index) => {
            const coords = arr(location.coordinates);
            if (coords.length !== 2) return null;
            const [x, y] = project([Number(coords[0]), Number(coords[1])]);
            const id = str(location.id);
            const isSelected = selected === id;
            const label = str(location.label);
            return (
              <g
                key={`${id}-${index}`}
                className="cursor-pointer"
                onMouseEnter={() => setHover(id)}
                onMouseLeave={() => setHover(null)}
                onClick={() => pick(id)}
              >
                <circle
                  cx={x}
                  cy={y}
                  r={isSelected ? 6 : 4.5}
                  fill={isSelected ? 'var(--accent)' : 'var(--bg-elevated)'}
                  stroke="var(--accent)"
                  strokeWidth="1.5"
                />
                <text
                  x={x}
                  y={y - 9}
                  textAnchor="middle"
                  fontSize="9"
                  fill="var(--text-primary)"
                  className={hover === id || isSelected ? 'opacity-100' : 'opacity-70'}
                >
                  {label.length > 10 ? `${label.slice(0, 9)}…` : label}
                </text>
              </g>
            );
          })}
        </svg>
      </div>
      <ul className="m-0 list-none space-y-0.5 p-0 text-[length:var(--fs-xs)]">
        {locations.map((location, index) => {
          const id = str(location.id);
          return (
            <li key={`${id}-list-${index}`}>
              <button
                type="button"
                className={[
                  'w-full text-left rounded-[var(--radius-tag)] px-1.5 py-0.5 cursor-pointer',
                  selected === id ? 'bg-[var(--bg-hover)] text-[var(--text-primary)]' : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]',
                ].join(' ')}
                onClick={() => pick(id)}
              >
                {str(location.label)}
                {str(location.description) !== '' ? (
                  <span className="ml-1 text-[var(--text-muted)]">· {str(location.description)}</span>
                ) : null}
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
};

/** blocks：声明式方块图（递归阶梯、等分部件、泳道网格）。 */
export const BlocksView: React.FC<{ node: Rec }> = ({ node }) => {
  const { t } = useI18n();
  const rows = arr(node.rows).map((entry) => rec(entry));
  const columns = num(node.columns, 0);
  if (rows.length === 0) return <ChartEmpty text={t('genui.chartBlocksEmpty')} />;
  return (
    <div className="space-y-1.5">
      {str(node.title) !== '' ? (
        <div className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">{str(node.title)}</div>
      ) : null}
      <div className="space-y-1">
        {rows.map((row, rowIndex) => {
          const cells = arr(row.cells);
          const variant = str(row.variant, 'fill');
          const rowColor = str(row.color);
          return (
            <div key={`row-${rowIndex}`} className="flex items-center gap-2">
              {str(row.label) !== '' ? (
                <span className="w-16 shrink-0 truncate text-[length:var(--fs-count)] text-[var(--text-muted)]" title={str(row.label)}>
                  {str(row.label)}
                </span>
              ) : null}
              <div
                className="flex flex-1 gap-0.5"
                style={columns > 0 ? { display: 'grid', gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` } : undefined}
              >
                {cells.map((cell, cellIndex) => {
                  const isObject = cell !== null && typeof cell === 'object';
                  const holder = isObject ? rec(cell) : null;
                  const text = holder !== null ? str(holder.text) : cell === null ? '' : String(cell);
                  const cellColor = holder !== null ? str(holder.color) : '';
                  const tone = holder !== null ? str(holder.tone) : '';
                  const sub = holder !== null ? str(holder.sub) : '';
                  const fill = cellColor || rowColor;
                  const toneBorder =
                    tone === 'accent' ? 'var(--accent)'
                      : tone === 'success' ? 'var(--status-success)'
                        : tone === 'warning' ? 'var(--status-warning)'
                          : tone === 'danger' ? 'var(--status-danger)'
                            : tone === 'muted' ? 'var(--border-strong)' : '';
                  const showSurface = variant === 'fill' || toneBorder !== '' || fill !== '';
                  return (
                    <div
                      key={`cell-${cellIndex}`}
                      className={[
                        'flex min-h-[26px] min-w-0 flex-col items-center justify-center rounded-[var(--radius-tag)] px-1 py-0.5 text-center',
                        variant === 'plain' ? '' : 'border',
                        showSurface && variant === 'fill' ? '' : 'bg-transparent',
                      ].join(' ')}
                      style={{
                        background: variant === 'fill' && fill !== '' ? fill : showSurface && toneBorder !== '' ? 'var(--bg-subtle)' : undefined,
                        borderColor: toneBorder || (variant === 'outline' || showSurface ? 'var(--border-hairline)' : 'transparent'),
                      }}
                    >
                      {text !== '' ? (
                        <span className="truncate text-[length:var(--fs-count)] text-[var(--text-primary)]" title={text}>
                          {text}
                        </span>
                      ) : null}
                      {sub !== '' ? (
                        <span className="truncate text-[length:var(--fs-count)] text-[var(--text-muted)]">{sub}</span>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>
      {str(node.caption) !== '' ? (
        <div className="text-[length:var(--fs-count)] text-[var(--text-muted)]">{str(node.caption)}</div>
      ) : null}
    </div>
  );
};

/**
 * diagram：坐标式声明图。只画模型给出的节点与连线，
 * 不自动布局、不发明节点——无法绘制时如实说明缺什么。
 */
export const DiagramView: React.FC<{ node: Rec }> = ({ node }) => {
  const { t } = useI18n();
  const nodes = arr(node.nodes).map((entry) => rec(entry));
  const edges = arr(node.edges).map((entry) => rec(entry));
  const zones = arr(node.zones).map((entry) => rec(entry));
  if (nodes.length === 0) return <ChartEmpty text={t('genui.chartDiagramEmpty')} />;

  const positioned = nodes.filter((entry) => typeof entry.x === 'number' && typeof entry.y === 'number');
  if (positioned.length === 0) {
    // 规则式布局（flowchart 等）需要上游布局引擎；这里如实降级为列表，
    // 而不是假装画出一张图。
    return (
      <div className="space-y-1.5">
        {str(node.title) !== '' ? (
          <div className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">{str(node.title)}</div>
        ) : null}
        <div className="text-[length:var(--fs-count)] text-[var(--text-muted)]">
          {typeof node.kind === 'string'
            ? t('genui.chartDiagramList', { kind: node.kind })
            : t('genui.chartDiagramListDefault')}
        </div>
        <ul className="m-0 list-none space-y-1 p-0">
          {nodes.map((entry, index) => (
            <li key={`${str(entry.id)}-${index}`} className="flex items-baseline gap-2">
              <span className="text-[length:var(--fs-sm)] text-[var(--text-primary)]">{str(entry.label)}</span>
              {str(entry.sub) !== '' ? (
                <span className="font-[family-name:var(--font-mono)] text-[length:var(--fs-count)] text-[var(--text-muted)]">
                  {str(entry.sub)}
                </span>
              ) : null}
            </li>
          ))}
        </ul>
      </div>
    );
  }

  const maxX = Math.max(...positioned.map((entry) => num(entry.x) + num(entry.w, 96)));
  const maxY = Math.max(...positioned.map((entry) => num(entry.y) + num(entry.h, 48)));
  const width = Math.max(maxX, 200);
  const height = Math.max(maxY, 120);
  const byId = new Map(positioned.map((entry) => [str(entry.id), entry]));
  const strokeFor = (kind: string): string =>
    kind === 'accent' ? 'var(--accent)' : kind === 'link' ? 'var(--status-readonly)' : 'var(--border-strong)';
  const fillFor = (type: string): string =>
    type === 'focal'
      ? 'var(--accent)'
      : type === 'store'
        ? 'var(--bg-subtle)'
        : 'var(--bg-elevated)';

  return (
    <div className="space-y-1.5">
      {str(node.title) !== '' ? (
        <div className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">{str(node.title)}</div>
      ) : null}
      <div className="overflow-x-auto thin-scrollbar">
        <svg
          viewBox={`0 0 ${width} ${height}`}
          className="block w-full"
          style={{ minWidth: Math.min(width, 480) }}
          role="img"
          aria-label={str(node.title, t('genui.chartDiagramLabel'))}
        >
          {zones.map((zone, index) => (
            <g key={`zone-${index}`}>
              <rect
                x={num(zone.x)}
                y={num(zone.y)}
                width={num(zone.w, 100)}
                height={num(zone.h, 100)}
                fill="none"
                stroke="var(--border-hairline)"
                strokeDasharray="3 3"
                rx="4"
              />
              <text x={num(zone.x) + 4} y={num(zone.y) + 11} fontSize="8" fill="var(--text-muted)">
                {str(zone.label)}
              </text>
            </g>
          ))}
          {edges.map((edge, index) => {
            const from = byId.get(str(edge.from));
            const to = byId.get(str(edge.to));
            if (from === undefined || to === undefined) return null;
            const x1 = num(from.x) + num(from.w, 96) / 2;
            const y1 = num(from.y) + num(from.h, 48) / 2;
            const x2 = num(to.x) + num(to.w, 96) / 2;
            const y2 = num(to.y) + num(to.h, 48) / 2;
            const kind = str(edge.kind, 'solid');
            return (
              <g key={`edge-${index}`}>
                <line
                  x1={x1}
                  y1={y1}
                  x2={x2}
                  y2={y2}
                  stroke={strokeFor(kind)}
                  strokeWidth="1.25"
                  strokeDasharray={kind === 'dashed' ? '4 3' : undefined}
                />
                {str(edge.label) !== '' ? (
                  <text x={(x1 + x2) / 2} y={(y1 + y2) / 2 - 3} textAnchor="middle" fontSize="8" fill="var(--text-muted)">
                    {str(edge.label)}
                  </text>
                ) : null}
              </g>
            );
          })}
          {positioned.map((entry, index) => {
            const type = str(entry.type);
            const isFocal = type === 'focal';
            return (
              <g key={`${str(entry.id)}-node-${index}`}>
                <rect
                  x={num(entry.x)}
                  y={num(entry.y)}
                  width={num(entry.w, 96)}
                  height={num(entry.h, 48)}
                  rx="3"
                  fill={fillFor(type)}
                  stroke={isFocal ? 'var(--accent)' : 'var(--border-strong)'}
                  strokeWidth={isFocal ? 1.5 : 1}
                />
                <text
                  x={num(entry.x) + num(entry.w, 96) / 2}
                  y={num(entry.y) + num(entry.h, 48) / 2 + (str(entry.sub) !== '' ? -1 : 3)}
                  textAnchor="middle"
                  fontSize="10"
                  fill={isFocal ? 'var(--accent-fg)' : 'var(--text-primary)'}
                >
                  {str(entry.label)}
                </text>
                {str(entry.sub) !== '' ? (
                  <text
                    x={num(entry.x) + num(entry.w, 96) / 2}
                    y={num(entry.y) + num(entry.h, 48) / 2 + 10}
                    textAnchor="middle"
                    fontSize="8"
                    fill={isFocal ? 'var(--accent-fg)' : 'var(--text-muted)'}
                  >
                    {str(entry.sub)}
                  </text>
                ) : null}
              </g>
            );
          })}
        </svg>
      </div>
    </div>
  );
};
