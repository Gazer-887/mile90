import { useContext, useEffect, useRef, useState, type RefObject } from 'react';
import { ArrowRight, Cpu } from 'lucide-react';
import type { HardwareSnapshot } from '@shared/desktop';
import {
  HARDWARE_DIAGNOSTICS_PLUGIN_ID,
  HARDWARE_DIAGNOSTICS_SLOT_ID,
  type PluginSummary,
} from '@shared/plugin';
import { Button } from '@renderer/components/ui/Button';
import { TwinRailPopover, TwinRailPopoverContext } from './TwinRailPopover';
import { useToast } from '@renderer/components/ui/Toast';
import { PLUGINS_CHANGED_EVENT } from '@renderer/hooks/useWorkspaceExtensions';
import { getBridgeOrNull } from '@renderer/services/host-bridge';
import { useI18n } from '@renderer/i18n';

const GIB = 1024 ** 3;
const FIRST_SAMPLE_TIMEOUT_MS = 6_000;

type Capacity = { used: number; total: number };

type PluginAction = 'check' | 'install' | 'enable' | 'open';
const ACTION_LABELS = {
  check: 'main.hardwareCheck',
  install: 'main.hardwareInstall',
  enable: 'main.hardwareEnable',
  open: 'main.hardwareOpen',
} as const;
const PENDING_LABELS = {
  check: 'main.hardwareChecking',
  install: 'main.hardwareInstalling',
  enable: 'main.hardwareEnabling',
  open: 'main.hardwareOpening',
} as const;
const ACTION_ERRORS = {
  check: 'main.hardwareCheckFailed',
  install: 'main.hardwareInstallFailed',
  enable: 'main.hardwareEnableFailed',
  open: 'main.hardwareOpenFailed',
} as const;

function percent(value: number | null | undefined): number | null {
  return value != null && Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : null;
}

function capacity(used: number | null | undefined, total: number | null | undefined): Capacity | null {
  return used != null && total != null && Number.isFinite(used) && used >= 0 && Number.isFinite(total) && total > 0
    ? { used: used / GIB, total: total / GIB }
    : null;
}

function formatPercent(value: number | null) {
  return `${value === null ? '—' : Math.round(value)}%`;
}

function ResourceMeter({
  label,
  value,
  bytes,
  tone,
}: {
  label: string;
  value?: number | null;
  bytes?: Capacity | null;
  /** 指标身份色（矿物色）：CPU 青 / 内存 蓝紫 / GPU 琥珀 / 显存 绛梅。 */
  tone: string;
}) {
  const { t } = useI18n();
  const level = percent(bytes ? bytes.used / bytes.total * 100 : value);
  const detail = bytes ? `${bytes.used.toFixed(1)} GB / ${bytes.total.toFixed(1)} GB`
    : level === null ? t('main.hardwareNoData') : formatPercent(level);
  // 常态按指标身份分色，只有越线才切告警色（>=80% 琥珀 / >=90% 朱砂）。
  const fillColor = level === null || level < 80
    ? tone
    : level < 90 ? 'var(--status-warning)' : 'var(--status-danger)';
  return (
    <div
      className="space-y-1"
      role={level === null ? undefined : 'meter'}
      aria-label={level === null ? undefined : label}
      aria-valuemin={level === null ? undefined : 0}
      aria-valuemax={level === null ? undefined : 100}
      aria-valuenow={level ?? undefined}
      aria-valuetext={level === null ? undefined : detail}
    >
      <div className="flex flex-wrap items-baseline justify-between gap-x-2">
        <span className="text-[var(--text-secondary)]">{label}</span>
        <span className={level === null ? 'text-[var(--text-muted)]' : 'text-[var(--text-primary)]'}>{detail}</span>
      </div>
      {/* 只用 scaleX() + opacity：纯合成层，零重排（禁用 width 动画）。 */}
      <div aria-hidden="true" className="h-1.5 overflow-hidden rounded-full bg-[var(--bg-hover)]">
        <div
          className="h-full w-full origin-left rounded-full transition-transform duration-[var(--duration-micro)]"
          style={{ backgroundColor: fillColor, transform: `scaleX(${(level ?? 0) / 100})` }}
        />
      </div>
    </div>
  );
}

function findDiagnostics(plugins: PluginSummary[]) {
  return plugins.find(({ manifest }) => manifest.id === HARDWARE_DIAGNOSTICS_PLUGIN_ID);
}

function diagnosticsSlot(plugin: PluginSummary | undefined) {
  if (plugin?.loadError !== null || (plugin.scope !== 'global' && plugin.scope !== 'builtin')) return undefined;
  if (plugin.trustState !== 'trusted' && plugin.trustState !== 'builtin') return undefined;
  return plugin.manifest.uiSlots?.find(({ id, slot }) => id === HARDWARE_DIAGNOSTICS_SLOT_ID && slot === 'workbench.tab');
}

interface HardwareStatusChipProps {
  plugins: PluginSummary[];
  pluginsReady: boolean;
  refreshPlugins: () => Promise<PluginSummary[]>;
  actionInFlight: RefObject<boolean>;
  onOpenDiagnostics: (title: string) => void;
  onManagePlugins?: () => void;
}

export function HardwareStatusChip({
  plugins, pluginsReady, refreshPlugins, actionInFlight, onOpenDiagnostics, onManagePlugins,
}: HardwareStatusChipProps) {
  const { t } = useI18n();
  const resourceLabel = t('main.hardwareResources');
  const [snapshot, setSnapshot] = useState<HardwareSnapshot | null>(null);
  const [sampleFailed, setSampleFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const controller = useContext(TwinRailPopoverContext);
  const [localOpen, setLocalOpen] = useState(false);
  const open = controller ? controller.isOpen('hardware') : localOpen;
  const [pending, setPending] = useState<PluginAction | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [sourceConflictDir, setSourceConflictDir] = useState<string | null>(null);
  const [needsPluginRefresh, setNeedsPluginRefresh] = useState(false);
  const mounted = useRef(false);
  const openRef = useRef(open);
  openRef.current = open;
  const headingRef = useRef<HTMLHeadingElement>(null);
  const toast = useToast();

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    const bridge = getBridgeOrNull();
    let active = true;
    let receivedSample = false;
    let unsubscribe: (() => void) | undefined;
    const firstSampleTimeout = window.setTimeout(() => setSampleFailed(true), FIRST_SAMPLE_TIMEOUT_MS);
    const acceptSnapshot = (incoming: HardwareSnapshot, fromSubscription: boolean) => {
      // 宿主可能先发布采样已启动的空快照，收到第一帧实数前保留等高占位。
      if (!active || incoming.sampleSeq === 0) return;
      receivedSample = true;
      window.clearTimeout(firstSampleTimeout);
      setSampleFailed(false);
      setSnapshot((current) => current && (
        incoming.sampleSeq < current.sampleSeq || (!fromSubscription && incoming.sampleSeq === current.sampleSeq)
      ) ? current : incoming);
    };
    try {
      unsubscribe = bridge?.subscribeHardware?.((value) => acceptSnapshot(value, true));
    } catch {
      // 订阅暂不可用时，仍可读取一次资源快照。
    }
    const getSnapshot = bridge?.getHardwareSnapshot;
    if (getSnapshot) {
      void Promise.resolve().then(getSnapshot).then((value) => acceptSnapshot(value, false)).catch(() => {
        if (active && !unsubscribe && !receivedSample) setSampleFailed(true);
      });
    } else if (!unsubscribe) {
      setSampleFailed(true);
    }
    return () => {
      active = false;
      window.clearTimeout(firstSampleTimeout);
      unsubscribe?.();
    };
  }, [attempt]);

  const cpu = percent(snapshot?.cpuPercent);
  const gpu = snapshot?.gpu;
  const gpuPercent = percent(gpu?.utilizationPercent);
  const memory = capacity(snapshot?.memoryUsedBytes, snapshot?.memoryTotalBytes);
  const vram = capacity(gpu?.vramUsedBytes, gpu?.vramTotalBytes);
  const chipPercent = vram ? `GPU ${formatPercent(gpuPercent)}` : `CPU ${formatPercent(cpu)}`;
  const chipCapacity = vram ?? memory;
  const chipSummary = chipCapacity
    ? `${chipPercent} · ${chipCapacity.used.toFixed(1)}/${Number(chipCapacity.total.toFixed(1))}G`
    : chipPercent;

  const installed = pluginsReady ? findDiagnostics(plugins) : undefined;
  const slot = diagnosticsSlot(installed);
  const pluginBlocked = installed !== undefined && (!slot || !installed.dir.trim() || sourceConflictDir === installed.dir);
  const action: PluginAction = !pluginsReady || needsPluginRefresh ? 'check' : !installed ? 'install' : installed.enabled ? 'open' : 'enable';

  const changeOpen = (next: boolean) => {
    if (next) setSourceConflictDir(null);
    openRef.current = next;
    if (controller) controller.onOpenChange('hardware')(next);
    else setLocalOpen(next);
  };

  const act = async () => {
    if (!openRef.current || pluginBlocked) return;
    if (actionInFlight.current) {
      toast?.show({ tone: 'info', message: t('main.hardwareBusy') });
      return;
    }
    actionInFlight.current = true;
    setPending(action);
    setActionError(null);
    let refreshAfterChange = false;
    let mutationSucceeded = false;
    try {
      const bridge = getBridgeOrNull();
      if ((action === 'enable' || action === 'open') && installed && bridge?.pluginOfficialList) {
        const catalogEntry = (await bridge.pluginOfficialList()).find(({ id }) => id === HARDWARE_DIAGNOSTICS_PLUGIN_ID);
        if (!catalogEntry?.installed || catalogEntry.installConflict) {
          if (mounted.current) setSourceConflictDir(installed.dir);
          return;
        }
      }
      if (action === 'open' && slot) {
        if (mounted.current && openRef.current) {
          changeOpen(false);
          onOpenDiagnostics(slot.title);
        }
        return;
      }
      if (action === 'enable' && installed?.scope && bridge?.setPluginEnabled) {
        refreshAfterChange = true;
        const updated = await bridge.setPluginEnabled({
          pluginId: HARDWARE_DIAGNOSTICS_PLUGIN_ID,
          enabled: true,
          expectedScope: installed.scope,
          expectedDir: installed.dir,
        });
        if (!updated.enabled) throw new Error(t(ACTION_ERRORS.enable));
      } else if (action === 'install' && bridge?.pluginOfficialInstall) {
        refreshAfterChange = true;
        await bridge.pluginOfficialInstall({ pluginId: HARDWARE_DIAGNOSTICS_PLUGIN_ID });
      } else if (action !== 'check') {
        throw new Error(t(ACTION_ERRORS[action]));
      }
      mutationSucceeded = refreshAfterChange;
      const refreshed = findDiagnostics(await refreshPlugins());
      if (mounted.current) setNeedsPluginRefresh(false);
      if (action === 'check') return;
      const readySlot = diagnosticsSlot(refreshed);
      if (!refreshed?.enabled || !readySlot) throw new Error(t(ACTION_ERRORS.open));
      if (mounted.current && openRef.current) {
        changeOpen(false);
        onOpenDiagnostics(readySlot.title);
      } else {
        toast?.show({ tone: 'success', message: t('main.hardwareReady') });
      }
    } catch {
      const message = mutationSucceeded ? t('main.hardwareUpdated') : t(ACTION_ERRORS[action]);
      if (mounted.current) {
        setActionError(message);
        if (mutationSucceeded) setNeedsPluginRefresh(true);
      }
      if (!mounted.current || !openRef.current) toast?.show({ tone: 'error', message });
    } finally {
      if (refreshAfterChange) window.dispatchEvent(new Event(PLUGINS_CHANGED_EVENT));
      actionInFlight.current = false;
      if (mounted.current) setPending(null);
    }
  };

  return (
    <TwinRailPopover
      open={open}
      onOpenChange={changeOpen}
      side="top"
      align="end"
      ariaLabel={resourceLabel}
      onOpenAutoFocus={(event) => {
        event.preventDefault();
        headingRef.current?.focus();
      }}
      header={(
        <>
          <h2 ref={headingRef} tabIndex={-1} className="m-0 shrink-0 text-[length:var(--fs-sm)] font-semibold focus:outline-none">{resourceLabel}</h2>
          {gpu?.name ? <span className="min-w-0 truncate text-[var(--text-muted)]" title={gpu.name}>{gpu.name}</span> : null}
        </>
      )}
      trigger={(
        <button
          type="button"
          data-hardware-status-chip
          aria-label={`${resourceLabel} · ${chipSummary}`}
          title={`${resourceLabel} · ${chipSummary}`}
          className="inline-flex min-h-[26px] w-full min-w-0 shrink-0 items-center justify-center gap-1 overflow-hidden rounded-[var(--radius-control)] px-1 text-[length:var(--fs-xs)] text-[var(--text-secondary)] tabular-nums hover:bg-[var(--bg-hover)] focus-visible:outline-2 focus-visible:outline-[var(--focus-ring)] cursor-pointer"
        >
          <Cpu className="icon-14 shrink-0" aria-hidden="true" />
          {/* 窄窗只留图标+数值：阈值统一抬到 >=560px，490px 窄分屏不得挤成两行。 */}
          <span className="hidden truncate @min-[340px]/bottom-metrics:inline @min-[560px]/bottom-metrics:hidden">{chipPercent}</span>
          <span className="hidden truncate @min-[560px]/bottom-metrics:inline">{chipSummary}</span>
        </button>
      )}
    >
      {snapshot ? (
        <div className="space-y-2.5">
          <ResourceMeter label={t('main.hardwareCpu')} value={cpu} tone="var(--mineral-cpu)" />
          <ResourceMeter label={t('main.hardwareMemory')} bytes={memory} tone="var(--mineral-memory)" />
          <ResourceMeter label={t('main.hardwareGpu')} value={gpuPercent} tone="var(--mineral-gpu)" />
          <ResourceMeter label={t('main.hardwareVram')} bytes={vram} tone="var(--mineral-vram)" />
        </div>
      ) : sampleFailed ? (
        <div className="space-y-2">
          <p role="alert" className="m-0 text-[var(--text-secondary)]">{t('main.hardwareReadFailed')}</p>
          <Button size="sm" onClick={() => { setSampleFailed(false); setAttempt((value) => value + 1); }}>{t('main.hardwareRetry')}</Button>
        </div>
      ) : (
        <p role="status" className="m-0 text-[var(--text-muted)]">{t('main.hardwareReading')}</p>
      )}
      <div className="mt-3 space-y-2 border-t border-[var(--border-hairline)] pt-3">
        {actionError ? <p role="alert" className="m-0 text-[var(--status-danger)]">{actionError}</p> : null}
        {pluginBlocked ? (
          <>
            <p className="m-0 text-[var(--text-muted)]">{t('main.hardwareUnavailable')}</p>
            {onManagePlugins ? <Button size="sm" onClick={() => { changeOpen(false); onManagePlugins(); }}>{t('main.hardwareManage')}</Button> : null}
          </>
        ) : (
          <>
            {action === 'install' || action === 'enable' ? (
              <p className="m-0 text-[var(--text-muted)]">{t('main.hardwareDescription')}</p>
            ) : null}
            <Button
              size="sm"
              data-hardware-diagnostics-action
              loading={pending !== null}
              rightIcon={action === 'open' ? <ArrowRight className="icon-14 shrink-0" aria-hidden="true" /> : undefined}
              onClick={() => void act()}
            >
              {t(pending ? PENDING_LABELS[pending] : ACTION_LABELS[action])}
            </Button>
          </>
        )}
      </div>
    </TwinRailPopover>
  );
}
