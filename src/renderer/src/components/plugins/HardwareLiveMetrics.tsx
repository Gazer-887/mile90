import { useEffect, useId, useRef, useState } from 'react';
import type { HardwareSnapshot } from '@shared/desktop';
import { HARDWARE_DIAGNOSTICS_PLUGIN_ID } from '@shared/plugin';
import { useI18n } from '@renderer/i18n';
import { getBridgeOrNull } from '@renderer/services/host-bridge';

const WINDOW_MS = 60_000;
const GPU_TEMPERATURE_INTERVAL_MS = 8_000;
const GIB = 1024 ** 3;
type Metrics = [number | null, number | null, number | null, number | null];
type Sample = { seq: number; at: number; data: Metrics; details: [string | null, string | null] };

function percent(value: number | null | undefined): number | null {
  return value != null && Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : null;
}

function capacity(used: number | null | undefined, total: number | null | undefined) {
  if (used == null || total == null || !Number.isFinite(used) || !Number.isFinite(total) || total <= 0 || used < 0) return null;
  return { used, total, percent: percent(used / total * 100) };
}

function toSample(snapshot: HardwareSnapshot): Sample {
  const memory = capacity(snapshot.memoryUsedBytes, snapshot.memoryTotalBytes);
  const vram = capacity(snapshot.gpu?.vramUsedBytes, snapshot.gpu?.vramTotalBytes);
  const format = (value: typeof memory) => value
    ? `${(value.used / GIB).toFixed(1)} / ${(value.total / GIB).toFixed(1)} GiB` : null;
  return {
    seq: snapshot.sampleSeq,
    at: Date.parse(snapshot.sampledAt) || Date.now(),
    data: [percent(snapshot.cpuPercent), memory?.percent ?? null, percent(snapshot.gpu?.utilizationPercent), vram?.percent ?? null],
    details: [format(memory), format(vram)],
  };
}

/**
 * 指标常态色 vs 告警色。
 *
 * 规矩是「按指标身份分色，越线才切告警」：CPU/内存/GPU/显存各有一枚固定的矿物色，
 * 只有占用 >=80% 转琥珀、>=92% 转朱砂。若像旧实现那样全用 --status-success，
 * 四个方块永远是一个颜色，扫一眼分不出哪个是显存、哪个是 CPU。
 */
/**
 * 60s 紧凑折线 + 柔和渐变面积底影。
 *
 * 为什么不用通用 ChartView：它只画折线，没有面积底影；而 Charts.tsx 不在本次写域内。
 * 这里单独画一条等高 sparkline，线色与面积同色相（面积 20% → 0 渐变），
 * 只做背景托底，不抢折线本身。
 */
const MetricSparkline: React.FC<{
  label: string;
  color: string;
  values: ReadonlyArray<number>;
}> = ({ label, color, values }) => {
  const gradientId = useId();
  const width = 320;
  const height = 48;
  const padding = 3;
  const count = values.length;
  const x = (index: number) => padding + (count <= 1 ? 0 : (index / (count - 1)) * (width - padding * 2));
  const y = (value: number) => height - padding - (Math.max(0, Math.min(100, value)) / 100) * (height - padding * 2);
  const line = values.map((value, index) => `${index === 0 ? 'M' : 'L'}${x(index).toFixed(2)} ${y(value).toFixed(2)}`).join(' ');
  const area = `${line} L${x(count - 1).toFixed(2)} ${height - padding} L${x(0).toFixed(2)} ${height - padding} Z`;
  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      className="w-full"
      style={{ maxHeight: height }}
      preserveAspectRatio="none"
      role="img"
      aria-label={label}
    >
      <defs>
        <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={color} stopOpacity="0.24" />
          <stop offset="100%" stopColor={color} stopOpacity="0" />
        </linearGradient>
      </defs>
      <path d={area} fill={`url(#${gradientId})`} className="spark-area-fill" />
      <path d={line} fill="none" stroke={color} strokeWidth="1.75" strokeLinejoin="round" />
    </svg>
  );
};
export function resolveMetricTone(value: number | null | undefined, identity: string): string {
  if (value == null) return identity;
  if (value >= 92) return '--status-danger';
  if (value >= 80) return '--status-warning';
  return identity;
}
export function HardwareLiveMetrics({ active, gpuTemperature }: { active: boolean; gpuTemperature?: string }) {
  const { t } = useI18n();
  const [samples, setSamples] = useState<Sample[]>([]);
  const [liveTemperature, setLiveTemperature] = useState<string | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!active || typeof document === 'undefined') return;
    const panel = panelRef.current;
    if (!panel) return;
    const bridge = getBridgeOrNull();
    let stop: (() => void) | undefined;
    let generation = 0;
    let visible = false;
    let nextTemperatureAt = 0;
    let temperatureInFlight = false;

    const sync = () => {
      const next = !document.hidden && panel.isConnected && !panel.closest('[hidden], [inert], [aria-hidden="true"]');
      if (visible === next) return;
      visible = next;
      const request = ++generation;
      stop?.();
      stop = undefined;
      if (!visible) return;
      nextTemperatureAt = 0;
      const accept = (snapshot: HardwareSnapshot) => {
        if (request !== generation || snapshot.sampleSeq === 0) return;
        const sample = toSample(snapshot);
        const gpuName = snapshot.gpu?.name;
        if (gpuName && /nvidia/i.test(gpuName) && !temperatureInFlight && Date.now() >= nextTemperatureAt && bridge?.invokePlugin) {
          temperatureInFlight = true;
          nextTemperatureAt = Date.now() + GPU_TEMPERATURE_INTERVAL_MS;
          void bridge.invokePlugin({
            pluginId: HARDWARE_DIAGNOSTICS_PLUGIN_ID, method: 'inspect', args: { temperatureOnly: true },
          }).then((response) => {
            if (request !== generation || !Array.isArray(response)) return;
            const row = response.find((item) => typeof item?.name === 'string' && item.name.toLowerCase() === gpuName.toLowerCase());
            const temperature = row?.temperature;
            setLiveTemperature(typeof temperature === 'string' && /^\d{1,3} °C$/u.test(temperature) ? temperature : null);
          }).catch(() => undefined).finally(() => { temperatureInFlight = false; });
        }
        setSamples((current) => {
          const last = current.at(-1);
          if (last && sample.at < last.at) return current;
          if (last?.seq === sample.seq && last.at === sample.at) return current;
          const window = current.filter(({ at }) => sample.at - at <= WINDOW_MS);
          return [...window.slice(-119), sample];
        });
      };
      try {
        stop = bridge?.subscribeHardware?.(accept);
      } catch {
        // 保留一次快照作为降级结果。
      }
      void bridge?.getHardwareSnapshot?.().then(accept).catch(() => undefined);
    };

    const observer = new MutationObserver(sync);
    for (let element: HTMLElement | null = panel; element; element = element.parentElement) {
      observer.observe(element, { attributes: true, attributeFilter: ['hidden', 'inert', 'aria-hidden'] });
    }
    document.addEventListener('visibilitychange', sync);
    sync();
    return () => {
      ++generation;
      stop?.();
      observer.disconnect();
      document.removeEventListener('visibilitychange', sync);
    };
  }, [active]);

  const current = samples.at(-1);
  const metrics = [
    { key: 'cpu', label: t('main.hardwareCpu'), identity: '--mineral-cpu' },
    { key: 'mem', label: t('main.hardwareMemory'), identity: '--mineral-memory' },
    { key: 'gpu', label: t('main.hardwareGpu'), identity: '--mineral-gpu' },
    { key: 'vram', label: t('main.hardwareVram'), identity: '--mineral-vram' },
  ] as const;
  const details = [null, current?.details[0], liveTemperature ?? gpuTemperature, current?.details[1]];
  return (
    <div ref={panelRef} className="mt-3 grid grid-cols-2 gap-2" data-testid="hardware-live-metrics">
      {metrics.map((metric, index) => {
        const value = current?.data[index];
        const tone = resolveMetricTone(value, metric.identity);
        const data = samples.flatMap((sample) => {
          const point = sample.data[index];
          return point == null ? [] : [{ label: String(sample.at), value: point }];
        });
        return (
          <section key={metric.key} className="min-w-0 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-elevated)] p-2.5">
            <h3 className="flex items-center gap-1.5 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
              <span className="h-[5px] w-[5px] shrink-0 rounded-[1px]" style={{ backgroundColor: `var(${metric.identity})` }} aria-hidden="true" />
              {metric.label}
            </h3>
            <p className="mt-1 text-lg font-semibold tabular-nums text-[var(--text-primary)]">{value == null ? '—' : `${Math.round(value)}%`}</p>
            {details[index] ? <p className="text-[length:var(--fs-count)] text-[var(--text-secondary)]">{details[index]}</p> : null}
            <div
              className="my-2 h-1.5 overflow-hidden rounded-full bg-[var(--bg-hover)]"
              role={value == null ? undefined : 'meter'}
              aria-label={value == null ? undefined : metric.label}
              aria-valuemin={0} aria-valuemax={100} aria-valuenow={value ?? undefined}
            >
              {/* 条宽用 scaleX 而不是 width：宽度动画每帧触发布局重排，scaleX 只走合成层。 */}
              <div
                className="metric-bar h-full origin-left rounded-full"
                style={{ transform: `scaleX(${Math.max(0, Math.min(100, value ?? 0)) / 100})`, backgroundColor: `var(${tone})` }}
              />
            </div>
            {data.length > 1 ? (
              <MetricSparkline
                label={t('workbench.hardwareRecentTrend', { label: metric.label })}
                color={`var(${tone})`}
                values={data.map((point) => point.value)}
              />
            ) : null}
          </section>
        );
      })}
    </div>
  );
}
