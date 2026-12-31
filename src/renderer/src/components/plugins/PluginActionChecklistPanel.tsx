import React from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  FolderOpen,
  Gauge,
  HardDrive,
  Lock,
  Mic,
  RefreshCw,
  Search,
  Settings2,
  Sparkles,
  Square,
  Trash2,
} from 'lucide-react';
import { getLocale, t, type TranslationKey } from '@shared/i18n/index.js';
import {
  HARDWARE_DIAGNOSTICS_PLUGIN_ID,
  type PluginUiSlotDeclaration,
} from '@shared/plugin';
import { useI18n } from '@renderer/i18n';
import { formatErrorMessage, getBridgeOrNull, getOfficialPluginDisplayName } from '@renderer/services/host-bridge';
import { Button } from '../ui/Button';
import { ModalDialog } from '../ui/Dialog';
import { HardwareLiveMetrics } from './HardwareLiveMetrics';
import {
  ageLabel,
  buildAiPrompt,
  collectDirectConfirm,
  combineTotals,
  formatBytes,
  hasOutcome,
  isSelectableItem,
  parseDiskExecution,
  parseDiskScan,
  reasonLabel,
  tierLabel,
  type DirectConfirm,
  type DiskCleanupExecutionTotals,
  type DiskCleanupItem,
  type DiskCleanupScan,
  type DiskCleanupTier,
} from './PluginActionChecklistLogic';

export { formatBytes, parseDiskScan } from './PluginActionChecklistLogic';
export type {
  DiskCleanupExecution,
  DiskCleanupExecutionResult,
  DiskCleanupExecutionTotals,
  DiskCleanupItem,
  DiskCleanupScan,
  DiskCleanupTier,
} from './PluginActionChecklistLogic';

export interface PluginActionChecklistPanelProps {
  pluginId: string;
  slot: PluginUiSlotDeclaration;
  active?: boolean;
  onAskAi?: (prompt: string) => void;
}

/** 官方语音输入插件 ID（共享常量尚未收录，此处只用于面板路由）。 */
const VOICE_INPUT_PLUGIN_ID = 'voice-input';
/** 硬件面板请求磁盘体检直接扫描某个盘符时使用的事件与持久键。 */
export const DISK_CLEANUP_SCAN_DIR_EVENT = 'jsll:disk-cleanup:scan-dir';
export const DISK_CLEANUP_PENDING_DIR_KEY = 'jsll.disk-cleanup.pending-dir';
/** 请求设置页切到某个插件的 settings.page 面板（当前用于「清理此盘」）。 */
export const PLUGIN_PANEL_OPEN_EVENT = 'jsll:plugin:open-panel';

const CJK_TEXT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

/** 把卷设备名规范成带尾部反斜杠的盘符根。 */
export function normalizeDriveRoot(deviceId: string): string {
  const trimmed = typeof deviceId === 'string' ? deviceId.trim() : '';
  if (!trimmed) return '';
  return trimmed.endsWith('\\') ? trimmed : trimmed + '\\';
}

/**
 * 通知设置页打开指定插件的面板。
 * 返回 false 表示当前环境没有窗口事件能力（例如无头渲染），调用方仍应依赖持久键兜底。
 */
export function requestPluginPanelOpen(pluginId: string): boolean {
  const id = typeof pluginId === 'string' ? pluginId.trim() : '';
  if (!id || typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return false;
  try {
    window.dispatchEvent(new CustomEvent(PLUGIN_PANEL_OPEN_EVENT, { detail: { pluginId: id } }));
    return true;
  } catch {
    return false;
  }
}

/** 扫描回执是否仍然有效：序号未被更新请求超越，且目标目录仍是请求时的目录。 */
export function isScanReceiptCurrent(
  receiptSeq: number,
  currentSeq: number,
  receiptTarget: string,
  currentTarget: string,
): boolean {
  return receiptSeq === currentSeq && currentTarget.trim() === receiptTarget.trim();
}

/** 非中文界面下抑制插件返回的原始中文状态串（结构化字段已提供本地化状态）。 */
export function shouldRenderRawPluginMessage(locale: string, message: string): boolean {
  const text = typeof message === 'string' ? message.trim() : '';
  if (!text) return false;
  if (/^zh(?:[-_]|$)/iu.test(typeof locale === 'string' ? locale.trim() : '')) return true;
  return !CJK_TEXT.test(text);
}

export interface QuickDriveTarget {
  root: string;
  letter: string;
  totalBytes: number | null;
  freeBytes: number | null;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/** 解析 disk-cleanup `listDrives` 的只读回执；损坏条目不进入胶囊区。 */
export function parseQuickDrives(raw: unknown): QuickDriveTarget[] {
  if (!raw || typeof raw !== 'object') return [];
  const drivesRaw = (raw as Record<string, unknown>).drives;
  if (!Array.isArray(drivesRaw)) return [];
  const drives: QuickDriveTarget[] = [];
  for (const entry of drivesRaw) {
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;
    const root = typeof obj.root === 'string' ? obj.root.trim() : '';
    const letter = typeof obj.letter === 'string' ? obj.letter.trim() : root.slice(0, 1);
    if (!/^[a-zA-Z]:\\$/u.test(root)) continue;
    drives.push({
      root,
      letter: letter.toUpperCase(),
      totalBytes: finiteNumber(obj.totalBytes),
      freeBytes: finiteNumber(obj.freeBytes),
    });
  }
  return drives;
}

export interface HardwareVolumeView {
  deviceId: string;
  volumeName: string | null;
  totalBytes: number | null;
  freeBytes: number | null;
}

export interface HardwareCdiView {
  detected: boolean;
  source: string | null;
  path: string | null;
  message: string;
  entryCount: number;
}

export interface HardwareDashboardData {
  sections: Array<{
    id: string;
    title: string;
    titleKey?: string;
    titleParams?: Record<string, string | number>;
    items: Array<{ key: string; value: string; labelKey?: string }>;
  }>;
  volumes: HardwareVolumeView[];
  cdi: HardwareCdiView | null;
}

function parseKeyValueRows(raw: unknown): Array<{ key: string; value: string; labelKey?: string }> {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry) => {
    if (!entry || typeof entry !== 'object') return [];
    const { key, value, labelKey } = entry as Record<string, unknown>;
    if (typeof key !== 'string' || !key.trim()) return [];
    return [{
      key: key.trim(),
      value: value == null ? '' : String(value),
      ...(typeof labelKey === 'string' && labelKey.trim() ? { labelKey: labelKey.trim() } : {}),
    }];
  });
}

function parseTitleParams(raw: unknown): Record<string, string | number> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const params: Record<string, string | number> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value))) {
      params[key] = value;
    }
  }
  return Object.keys(params).length > 0 ? params : undefined;
}

/** 解析 hardware-diagnostics `inspect` 的声明式回执；结构缺失时返回 null。 */
export function parseHardwareDashboard(raw: unknown): HardwareDashboardData | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const sections = (Array.isArray(obj.sections) ? obj.sections : []).flatMap((entry) => {
    if (!entry || typeof entry !== 'object') return [];
    const section = entry as Record<string, unknown>;
    const title = typeof section.title === 'string' ? section.title : '';
    if (!title.trim()) return [];
    const titleKey = typeof section.titleKey === 'string' && section.titleKey.trim()
      ? section.titleKey.trim()
      : undefined;
    const titleParams = parseTitleParams(section.titleParams);
    return [{
      id: typeof section.id === 'string' ? section.id : '',
      title,
      ...(titleKey ? { titleKey } : {}),
      ...(titleParams ? { titleParams } : {}),
      items: parseKeyValueRows(section.items),
    }];
  });
  const volumesRaw = obj.storage && typeof obj.storage === 'object'
    ? (obj.storage as Record<string, unknown>).volumes
    : null;
  const volumes: HardwareVolumeView[] = Array.isArray(volumesRaw)
    ? volumesRaw.flatMap((entry) => {
        if (!entry || typeof entry !== 'object') return [];
        const volume = entry as Record<string, unknown>;
        const deviceId = typeof volume.deviceId === 'string' ? volume.deviceId.trim() : '';
        if (!deviceId) return [];
        return [{
          deviceId,
          volumeName: typeof volume.volumeName === 'string' && volume.volumeName.trim()
            ? volume.volumeName.trim()
            : null,
          totalBytes: finiteNumber(volume.totalBytes),
          freeBytes: finiteNumber(volume.freeBytes),
        }];
      })
    : [];
  const cdiRaw = obj.cdi && typeof obj.cdi === 'object' ? obj.cdi as Record<string, unknown> : null;
  const cdi: HardwareCdiView | null = cdiRaw
    ? {
        detected: cdiRaw.detected === true,
        source: typeof cdiRaw.source === 'string' ? cdiRaw.source : null,
        path: typeof cdiRaw.path === 'string' && cdiRaw.path.trim() ? cdiRaw.path.trim() : null,
        message: typeof cdiRaw.message === 'string' ? cdiRaw.message : '',
        entryCount: Number.isFinite(Number(cdiRaw.entryCount)) ? Number(cdiRaw.entryCount) : 0,
      }
    : null;
  return { sections, volumes, cdi };
}

export type VolumeUsageLevel = 'comfortable' | 'tight' | 'critical';

/**
 * 磁盘卷的常态色（3.0-R7-1）：按卷标哈希取一枚矿物色，越线才切告警。
 *
 * 阈值口径与工单一致：>=75% 琥珀、>=90% 朱砂；其余按卷身份取色。
 * 之所以不按「第几个卷」发色：卷顺序会随插拔变化，同一块盘换一次顺序就换色，
 * 用户会以为盘换了一块。
 */
export function volumeToneColor(deviceId: string, usedPercent: number): string {
  const level = volumeUsageLevel(usedPercent);
  if (level === 'critical') return 'var(--status-danger)';
  if (level === 'tight') return 'var(--status-warning)';
  const tones = ['--mineral-cpu', '--mineral-memory', '--mineral-gpu', '--mineral-vram'] as const;
  let hash = 0;
  for (let index = 0; index < deviceId.length; index += 1) {
    hash = (hash * 31 + deviceId.charCodeAt(index)) >>> 0;
  }
  return `var(${tones[hash % tones.length]})`;
}

/** 容量告警档：>=75% 琥珀（tight）、>=90% 朱砂（critical），与工单口径一致。 */
export function volumeUsageLevel(usedPercent: number): VolumeUsageLevel {
  if (usedPercent >= 90) return 'critical';
  if (usedPercent >= 75) return 'tight';
  return 'comfortable';
}

/** 只发送型号、容量与健康状态等脱敏字段，不带任何本地快照路径。 */
export function buildHardwareAiPrompt(data: HardwareDashboardData): string {
  const lines = [t('workbench.hardwareAiPromptTitle'), t('workbench.hardwareAiPromptIntro')];
  for (const section of data.sections) {
    if (section.id.startsWith('smart') || section.id === 'smart-guidance') continue;
    for (const item of section.items) {
      if (item.labelKey === 'main.pluginHardwareSource') continue;
      const value = item.value.trim();
      if (!value) continue;
      lines.push(t('workbench.hardwareAiPromptItem', {
        section: section.titleKey ? translateDynamic(section.titleKey, section.titleParams) : section.title,
        key: item.labelKey ? translateDynamic(item.labelKey) : item.key,
        value,
      }));
    }
  }
  if (data.volumes.length > 0) {
    lines.push(t('workbench.hardwareAiPromptVolumes'));
    for (const volume of data.volumes) {
      lines.push(t('workbench.hardwareAiPromptVolumeItem', {
        drive: volume.deviceId,
        name: volume.volumeName ?? '—',
        total: formatBytes(volume.totalBytes ?? 0),
        free: formatBytes(volume.freeBytes ?? 0),
      }));
    }
  }
  return lines.join('\n');
}

/** 把插件侧抛出的开发术语统一洗成人话，避免 scanDirectory/targetDir 等泄露到界面。 */
export function humanizeDiskCleanupError(message: string): string {
  let text = typeof message === 'string' ? message.trim() : '';
  text = text
    .replace(/^Error invoking remote method '[^']*':\s*/u, '')
    .replace(/^(?:Error|DOMException):\s*/u, '')
    .replace(/\bscanDirectory\b/gu, t('workbench.diskCleanupWordScan'))
    .replace(/\btargetDir\b/gu, t('workbench.diskCleanupWordDirectory'))
    .replace(/\bplanId\b/gu, t('workbench.diskCleanupWordPlan'))
    .replace(/\bitemIds\b/gu, t('workbench.diskCleanupWordItems'))
    .replace(/\binaccessible-directory\b/gu, t('workbench.diskCleanupWordUnreadable'))
    .replace(/\s{2,}/gu, ' ')
    .trim();
  if (!text) return t('workbench.diskCleanupErrorGeneric');
  if (!/[\p{Script=Han}]/u.test(text) && /^[a-z-]+$/iu.test(text)) {
    return t('workbench.diskCleanupErrorGeneric');
  }
  return text;
}

export interface DiskPlanInvalidation {
  targetDir: string;
  scan: null;
  selectedIds: string[];
  result: null;
  pendingTotals: null;
  directConfirm: null;
  confirmOpen: boolean;
}

/** 目标目录一变化，立即作废旧 planId 与勾选，避免把上一份计划执行到新目录。 */
export function invalidatePlanForTargetDir(nextTargetDir: string): DiskPlanInvalidation {
  return {
    targetDir: nextTargetDir,
    scan: null,
    selectedIds: [],
    result: null,
    pendingTotals: null,
    directConfirm: null,
    confirmOpen: false,
  };
}

export interface VoiceAssetStatusView {
  id: string;
  label: string;
  installed: boolean;
  needsRepair: boolean;
  reason: string | null;
  sizeBytes: number;
}

export interface VoiceStatusView {
  installed: boolean;
  engineLabel: string | null;
  message: string;
  assetsReady: number;
  totalAssets: number;
  assetStatuses: VoiceAssetStatusView[];
}

export function parseVoiceStatus(raw: unknown): VoiceStatusView | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const statuses = Array.isArray(obj.assetStatuses) ? obj.assetStatuses.flatMap((entry) => {
    if (!entry || typeof entry !== 'object') return [];
    const item = entry as Record<string, unknown>;
    const id = typeof item.id === 'string' ? item.id : '';
    const label = typeof item.label === 'string' ? item.label : id;
    if (!id) return [];
    return [{
      id,
      label,
      installed: item.installed === true,
      needsRepair: item.needsRepair === true,
      reason: typeof item.reason === 'string' ? item.reason : null,
      sizeBytes: finiteNumber(item.sizeBytes) ?? 0,
    }];
  }) : [];
  return {
    installed: obj.installed === true,
    engineLabel: typeof obj.engineLabel === 'string' && obj.engineLabel.trim() ? obj.engineLabel : null,
    message: typeof obj.message === 'string' ? obj.message : '',
    assetsReady: Number.isFinite(Number(obj.assetsReady)) ? Number(obj.assetsReady) : statuses.filter((a) => a.installed).length,
    totalAssets: Number.isFinite(Number(obj.totalAssets)) ? Number(obj.totalAssets) : statuses.length,
    assetStatuses: statuses,
  };
}

export interface VoiceInstallView {
  active: boolean;
  done: boolean;
  phase: string;
  pct: number;
  bytes: number;
  total: number;
  error: string | null;
}

export function parseVoiceInstallStatus(raw: unknown): VoiceInstallView | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  return {
    active: obj.active === true,
    done: obj.done === true,
    phase: typeof obj.phase === 'string' ? obj.phase : '',
    pct: Number.isFinite(Number(obj.pct)) ? Math.round(Math.max(0, Math.min(100, Number(obj.pct)))) : 0,
    bytes: finiteNumber(obj.bytes) ?? 0,
    total: finiteNumber(obj.total) ?? 0,
    error: typeof obj.error === 'string' && obj.error.trim() ? obj.error : null,
  };
}

type HardwareSectionView = HardwareDashboardData['sections'][number];

function translateDynamic(key: string, params?: Record<string, string | number>): string {
  return (t as unknown as (
    translationKey: TranslationKey,
    values?: Record<string, unknown>,
  ) => string)(key as TranslationKey, params);
}

function hardwareSectionTitle(section: HardwareSectionView): string {
  return section.titleKey
    ? translateDynamic(section.titleKey, section.titleParams)
    : section.title;
}

function hardwareItemLabel(item: HardwareSectionView['items'][number]): string {
  return item.labelKey ? translateDynamic(item.labelKey) : item.key;
}

function HardwareSectionCards({ sections }: { sections: HardwareSectionView[] }) {
  return sections.map((section, index) => (
    <section
      key={`${section.id || section.title}:${index}`}
      data-testid={`hardware-section-${section.id || index}`}
      className="min-w-0 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-elevated)] p-2.5"
    >
      <h3 className="mb-1.5 text-[length:var(--fs-xs)] font-medium text-[var(--text-primary)]">{hardwareSectionTitle(section)}</h3>
      <dl className="grid gap-x-3 gap-y-1 text-[length:var(--fs-xs)]">
        {section.items.map((item, itemIndex) => (
          <div key={`${item.key}:${itemIndex}`} className="grid grid-cols-[minmax(80px,1fr)_minmax(0,2fr)] gap-x-2">
            <dt className="text-[var(--text-secondary)]">{hardwareItemLabel(item)}</dt>
            <dd className="min-w-0 [overflow-wrap:anywhere] text-[var(--text-primary)]">{item.value.trim() || '—'}</dd>
          </div>
        ))}
      </dl>
    </section>
  ));
}

/**
 * 硬盘快照顶部摘要条（3.0-R7-1）：把每块盘的「型号 + 剩余寿命 + 实时温度」提炼成一行大字徽标。
 *
 * 原来这些信息平铺在两列键值表里，要找「这块盘还能用多久」得逐行读；摘要条只做提炼，
 * 不复制信息——完整字段仍在下方卡片里，用户要对细节还能往下看。
 * 寿命取色按「越少越告警」：>=60% 矿物色、>=30% 琥珀、更低朱砂。
 */
function SmartSnapshotSummary({ sections }: { sections: HardwareSectionView[] }) {
  const rows = sections.map((section, index) => {
    const findValue = (labelKey: string) => section.items
      .find((item) => item.labelKey === labelKey)?.value.trim();
    // 旧快照的条目没有 labelKey，key 本身就是本地化后的标签：回落按译名比对（不写死中文字面量）。
    const model = findValue('main.pluginHardwareModel')
      ?? section.items.find((item) => item.key === t('main.pluginHardwareModel'))?.value.trim();
    const life = findValue('main.pluginHardwareLife')
      ?? section.items.find((item) => item.key === t('main.pluginHardwareLife'))?.value.trim();
    const temperature = findValue('main.pluginHardwareTemperature')
      ?? section.items.find((item) => item.key === t('main.pluginHardwareTemperature'))?.value.trim();
    const health = findValue('main.pluginHardwareHealth');
    if (!model && !life && !temperature) return null;
    const percent = life ? Number.parseInt(life, 10) : null;
    const lifeTone = percent === null || Number.isNaN(percent)
      ? 'var(--text-secondary)'
      : percent >= 60
        ? 'var(--mineral-cpu)'
        : percent >= 30
          ? 'var(--status-warning)'
          : 'var(--status-danger)';
    return (
      <div
        key={`${section.id}:${index}`}
        data-testid={`hardware-snapshot-summary-${section.id || index}`}
        className="flex flex-wrap items-center gap-x-4 gap-y-1.5 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-elevated)] px-2.5 py-2"
      >
        <span className="min-w-0 flex-1 truncate text-[length:var(--fs-xs)] font-medium text-[var(--text-primary)]" title={model}>
          {model || section.title}
        </span>
        {life ? (
          <span className="inline-flex items-baseline gap-1">
            <span className="text-[length:var(--fs-count)] text-[var(--text-muted)]">{t('main.pluginHardwareLife')}</span>
            <span className="text-[length:var(--fs-md)] font-semibold tabular-nums leading-none" style={{ color: lifeTone }}>{life}</span>
          </span>
        ) : health ? (
          <span className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">{health}</span>
        ) : null}
        {temperature ? (
          <span className="inline-flex items-baseline gap-1 text-[var(--text-secondary)]">
            <span className="text-[length:var(--fs-count)] text-[var(--text-muted)]">{t('main.pluginHardwareTemperature')}</span>
            <span className="text-[length:var(--fs-sm)] font-medium tabular-nums text-[var(--text-primary)]">{temperature}</span>
          </span>
        ) : null}
      </div>
    );
  }).filter(Boolean);
  if (rows.length === 0) return null;
  return <div className="space-y-1.5">{rows}</div>;
}

function ItemLocation({ item }: { item: DiskCleanupItem }) {
  return (
    <>
      <span className="block break-all text-[length:var(--fs-xs)] font-semibold text-[var(--text-primary)]">{item.name}</span>
      <span className="block truncate font-mono text-[length:var(--fs-count)] text-[var(--text-secondary)]" title={item.path}>
        {item.path}
      </span>
    </>
  );
}

export const PluginActionChecklistPanel: React.FC<PluginActionChecklistPanelProps> = ({ pluginId, slot, active = true, onAskAi }) => {
  useI18n();
  const titleId = React.useId();
  const isHardwarePanel = pluginId === HARDWARE_DIAGNOSTICS_PLUGIN_ID;
  const isVoicePanel = pluginId === VOICE_INPUT_PLUGIN_ID;
  const isDiskPanel = !isHardwarePanel && !isVoicePanel;
  const [targetDir, setTargetDir] = React.useState('');
  const [scan, setScan] = React.useState<DiskCleanupScan | null>(null);
  const [selectedIds, setSelectedIds] = React.useState<string[]>([]);
  const [scanMode, setScanMode] = React.useState<'quick' | 'deep'>('quick');
  const [scanningMode, setScanningMode] = React.useState<'quick' | 'deep' | null>(null);
  const [executing, setExecuting] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [confirmOpen, setConfirmOpen] = React.useState(false);
  const [directConfirm, setDirectConfirm] = React.useState<DirectConfirm | null>(null);
  const [pendingTotals, setPendingTotals] = React.useState<DiskCleanupExecutionTotals | null>(null);
  const [result, setResult] = React.useState<DiskCleanupExecutionTotals | null>(null);
  const [quickDrives, setQuickDrives] = React.useState<QuickDriveTarget[]>([]);
  const [workspaceDir, setWorkspaceDir] = React.useState<string | null>(null);
  const [scanProgressView, setScanProgressView] = React.useState<{ phase: string; candidates: number; checked: number; found: number } | null>(null);
  const [scanNotice, setScanNotice] = React.useState<string | null>(null);
  const [spaceComparison, setSpaceComparison] = React.useState<{ beforeBytes: number; afterBytes: number; deltaBytes: number } | null>(null);
  const [hardwareData, setHardwareData] = React.useState<HardwareDashboardData | null>(null);
  const [hardwareLoading, setHardwareLoading] = React.useState(false);
  const [hardwareError, setHardwareError] = React.useState<string | null>(null);
  const [hardwareNotice, setHardwareNotice] = React.useState<string | null>(null);
  const [hardwareAction, setHardwareAction] = React.useState<string | null>(null);
  const [showStatusBar, setShowStatusBar] = React.useState(false);
  const [voiceStatusView, setVoiceStatusView] = React.useState<VoiceStatusView | null>(null);
  const [voiceInstallView, setVoiceInstallView] = React.useState<VoiceInstallView | null>(null);
  const [voiceBusy, setVoiceBusy] = React.useState(false);
  const [voiceError, setVoiceError] = React.useState<string | null>(null);
  const voiceSectionId = React.useId();
  /** 磁盘扫描请求的单调序号：后发请求或目标目录变更会作废尚未返回的回执。 */
  const scanRequestSeq = React.useRef(0);
  const scanTargetRef = React.useRef('');

  const refreshHardware = React.useCallback(async () => {
    const bridge = getBridgeOrNull();
    if (!bridge?.invokePlugin) {
      setHardwareError(t('main.pluginInvokeUnavailable'));
      return;
    }
    setHardwareLoading(true);
    setHardwareError(null);
    try {
      const raw = await bridge.invokePlugin({
        pluginId,
        method: slot.invokeMethod ?? 'inspect',
      });
      const parsed = parseHardwareDashboard(raw);
      if (!parsed) {
        setHardwareError(t('main.pluginInvalidResponse'));
        return;
      }
      setHardwareData(parsed);
    } catch (err) {
      setHardwareError(formatErrorMessage(err).message);
    } finally {
      setHardwareLoading(false);
    }
  }, [pluginId, slot.invokeMethod]);

  const loadHardwareStatusBar = React.useCallback(async () => {
    const bridge = getBridgeOrNull();
    if (!bridge?.getSettings) return;
    try {
      const settings = await bridge.getSettings();
      setShowStatusBar(settings?.showHardwareStatusBar === true);
    } catch {
      // 读取设置失败时保持开关的保守关闭态，不阻断硬件信息展示。
    }
  }, []);

  React.useEffect(() => {
    if (!isHardwarePanel || !active) return;
    void refreshHardware();
    void loadHardwareStatusBar();
  }, [active, isHardwarePanel, refreshHardware, loadHardwareStatusBar]);

  const toggleHardwareStatusBar = async (checked: boolean) => {
    const bridge = getBridgeOrNull();
    if (!bridge?.updateSettings) {
      setHardwareError(t('main.pluginInvokeUnavailable'));
      return;
    }
    const previous = showStatusBar;
    setShowStatusBar(checked);
    setHardwareError(null);
    try {
      await bridge.updateSettings({ showHardwareStatusBar: checked });
    } catch (err) {
      setShowStatusBar(previous);
      setHardwareError(formatErrorMessage(err).message);
    }
  };

  const pickCrystalDiskInfoDir = async () => {
    const bridge = getBridgeOrNull();
    if (!bridge?.pickDirectory) {
      setHardwareError(t('main.pluginDirectoryPickerUnavailable'));
      return;
    }
    if (!bridge.pluginSaveConfig) {
      setHardwareError(t('main.pluginConfigSaveUnavailable'));
      return;
    }
    setHardwareAction('cdi');
    setHardwareError(null);
    try {
      const picked = await bridge.pickDirectory({ title: t('workbench.hardwareCdiPickerTitle') });
      if (picked.error) {
        setHardwareError(picked.error);
        return;
      }
      if (picked.canceled || !picked.path) return;
      await bridge.pluginSaveConfig({
        pluginId,
        values: { crystalDiskInfoDir: picked.path },
      });
      setHardwareNotice(t('workbench.hardwareCdiSaved'));
      await refreshHardware();
    } catch (err) {
      setHardwareError(formatErrorMessage(err).message);
    } finally {
      setHardwareAction(null);
    }
  };

  const jumpToDiskCleanup = (volume: HardwareVolumeView) => {
    const drive = normalizeDriveRoot(volume.deviceId);
    try {
      window.localStorage.setItem(DISK_CLEANUP_PENDING_DIR_KEY, drive);
    } catch {
      // 无本地存储时仍可通过事件通知已打开的磁盘体检页签。
    }
    try {
      window.dispatchEvent(new CustomEvent(DISK_CLEANUP_SCAN_DIR_EVENT, { detail: { dir: drive } }));
    } catch {
      // 事件派发失败时由持久键在下次打开面板时兜底。
    }
    // 磁盘体检面板未挂载时，请求设置页切过去；挂载后读取持久键立即扫描。
    requestPluginPanelOpen('disk-cleanup');
    setHardwareNotice(t('workbench.hardwareCleanDriveSent', { drive }));
  };

  const refreshVoice = React.useCallback(async () => {
    const bridge = getBridgeOrNull();
    if (!bridge?.invokePlugin) {
      setVoiceError(t('main.pluginInvokeUnavailable'));
      return;
    }
    try {
      const [statusRaw, installRaw] = await Promise.all([
        bridge.invokePlugin({ pluginId, method: slot.invokeMethod ?? 'status' }),
        bridge.invokePlugin({ pluginId, method: 'installStatus' }),
      ]);
      const status = parseVoiceStatus(statusRaw);
      if (status) setVoiceStatusView(status);
      const install = parseVoiceInstallStatus(installRaw);
      if (install) setVoiceInstallView(install);
      setVoiceError(null);
    } catch (err) {
      setVoiceError(formatErrorMessage(err).message);
    }
  }, [pluginId, slot.invokeMethod]);

  React.useEffect(() => {
    if (!isVoicePanel) return;
    void refreshVoice();
  }, [isVoicePanel, refreshVoice]);

  React.useEffect(() => {
    if (!isVoicePanel || voiceInstallView?.active !== true) return;
    const timer = window.setInterval(() => {
      const bridge = getBridgeOrNull();
      if (!bridge?.invokePlugin) return;
      void bridge.invokePlugin({ pluginId, method: 'installStatus' })
        .then((raw) => {
          const next = parseVoiceInstallStatus(raw);
          if (next) setVoiceInstallView(next);
        })
        .catch(() => {
          // 轮询失败不覆盖上一次可见进度。
        });
    }, 600);
    return () => window.clearInterval(timer);
  }, [isVoicePanel, voiceInstallView?.active, pluginId]);

  React.useEffect(() => {
    if (isVoicePanel && voiceInstallView?.active === false && voiceInstallView?.done) {
      void refreshVoice();
    }
  }, [isVoicePanel, voiceInstallView?.active, voiceInstallView?.done, refreshVoice]);

  const startVoiceInstall = async () => {
    const bridge = getBridgeOrNull();
    if (!bridge?.invokePlugin) {
      setVoiceError(t('main.pluginInvokeUnavailable'));
      return;
    }
    setVoiceBusy(true);
    setVoiceError(null);
    try {
      const raw = await bridge.invokePlugin({
        pluginId,
        method: slot.executeMethod ?? 'install',
        args: { force: voiceStatusView?.assetStatuses.some((asset) => asset.needsRepair) === true },
      });
      if (raw && typeof raw === 'object' && (raw as Record<string, unknown>).started === false) {
        const message = (raw as Record<string, unknown>).message;
        if (typeof message === 'string' && message.trim()) setVoiceError(message);
      }
      await refreshVoice();
    } catch (err) {
      setVoiceError(formatErrorMessage(err).message);
    } finally {
      setVoiceBusy(false);
    }
  };

  const loadQuickTargets = React.useCallback(async () => {
    const bridge = getBridgeOrNull();
    // 宿主未提供设置读取能力时不发起额外插件调用，避免空壳环境的请求噪声。
    if (!isDiskPanel || !bridge?.getSettings) return;
    try {
      const settings = await bridge.getSettings();
      const candidate = typeof settings?.defaultWorkspaceDir === 'string' && settings.defaultWorkspaceDir.trim()
        ? settings.defaultWorkspaceDir.trim()
        : null;
      setWorkspaceDir(candidate);
    } catch {
      setWorkspaceDir(null);
    }
    if (!bridge.invokePlugin) return;
    try {
      const raw = await bridge.invokePlugin({ pluginId, method: 'listDrives' });
      setQuickDrives(parseQuickDrives(raw));
    } catch {
      setQuickDrives([]);
    }
  }, [isDiskPanel, pluginId]);

  React.useEffect(() => {
    void loadQuickTargets();
  }, [loadQuickTargets]);

  React.useEffect(() => {
    if (!isDiskPanel) return;
    const pending = (() => {
      try {
        return window.localStorage.getItem(DISK_CLEANUP_PENDING_DIR_KEY);
      } catch {
        return null;
      }
    })();
    const applyDir = (dir: string | null) => {
      if (typeof dir !== 'string' || !dir.trim()) return;
      try {
        window.localStorage.removeItem(DISK_CLEANUP_PENDING_DIR_KEY);
      } catch {
        // 忽略存储清理失败。
      }
      const next = dir.trim();
      // 目标目录切换即作废在途扫描回执，避免旧目录结果覆盖新目录。
      scanRequestSeq.current += 1;
      scanTargetRef.current = next;
      const invalidation = invalidatePlanForTargetDir(next);
      setTargetDir(invalidation.targetDir);
      setScan(invalidation.scan);
      setSelectedIds(invalidation.selectedIds);
      setResult(invalidation.result);
      setPendingTotals(invalidation.pendingTotals);
      setDirectConfirm(invalidation.directConfirm);
      setConfirmOpen(invalidation.confirmOpen);
      setScanNotice(null);
      setScanningMode(null);
      setScanProgressView(null);
      void runScan('deep', false, next);
    };
    if (pending) {
      applyDir(pending);
    }
    if (typeof window.addEventListener !== 'function') return;
    const onScanDir = (event: Event) => {
      const detail = (event as CustomEvent<{ dir?: unknown }>).detail;
      if (detail && typeof detail.dir === 'string') applyDir(detail.dir);
    };
    window.addEventListener(DISK_CLEANUP_SCAN_DIR_EVENT, onScanDir);
    return () => window.removeEventListener(DISK_CLEANUP_SCAN_DIR_EVENT, onScanDir);
  }, [isDiskPanel]);

  React.useEffect(() => {
    if (!isDiskPanel || scanningMode === null) return;
    const timer = window.setInterval(() => {
      const bridge = getBridgeOrNull();
      if (!bridge?.invokePlugin) return;
      void bridge.invokePlugin({ pluginId, method: 'scanStatus' })
        .then((raw) => {
          if (!raw || typeof raw !== 'object') return;
          const obj = raw as Record<string, unknown>;
          setScanProgressView({
            phase: typeof obj.phase === 'string' ? obj.phase : '',
            candidates: Number.isFinite(Number(obj.candidates)) ? Number(obj.candidates) : 0,
            checked: Number.isFinite(Number(obj.checked)) ? Number(obj.checked) : 0,
            found: Number.isFinite(Number(obj.found)) ? Number(obj.found) : 0,
          });
        })
        .catch(() => {
          // 进度轮询失败不打断扫描本身。
        });
    }, 700);
    return () => window.clearInterval(timer);
  }, [isDiskPanel, scanningMode, pluginId]);

  const stopScan = async () => {
    const bridge = getBridgeOrNull();
    if (!bridge?.invokePlugin) return;
    try {
      await bridge.invokePlugin({ pluginId, method: 'cancelScan' });
    } catch {
      // 取消失败时继续等待当前扫描自然结束。
    }
  };

  const openItemLocation = async (item: DiskCleanupItem) => {
    const bridge = getBridgeOrNull();
    if (!bridge?.invokePlugin || !scan?.planId) return;
    try {
      const raw = await bridge.invokePlugin({
        pluginId,
        method: 'revealPlanItem',
        args: { planId: scan.planId, itemId: item.id },
      });
      if (raw && typeof raw === 'object' && (raw as Record<string, unknown>).ok === false) {
        setError(t('workbench.diskCleanupOpenLocationFailed', {
          error: t('workbench.diskCleanupErrorGeneric'),
        }));
      }
    } catch (err) {
      setError(t('workbench.diskCleanupOpenLocationFailed', {
        error: humanizeDiskCleanupError(formatErrorMessage(err).message),
      }));
    }
  };

  const runScan = async (mode: 'quick' | 'deep', keepSummary = false, overrideTarget?: string) => {
    const bridge = getBridgeOrNull();
    if (!bridge?.invokePlugin) {
      setError(t('main.pluginInvokeUnavailable'));
      return;
    }
    const target = (overrideTarget ?? targetDir).trim();
    if (mode === 'deep' && !target) {
      setError(t('workbench.diskCleanupTargetDirRequired'));
      return;
    }
    const seq = ++scanRequestSeq.current;
    scanTargetRef.current = target;
    const stillCurrent = () => isScanReceiptCurrent(seq, scanRequestSeq.current, target, scanTargetRef.current);
    setScanningMode(mode);
    setError(null);
    setScanNotice(null);
    setScanProgressView(null);
    if (!keepSummary) {
      setScan(null);
      setSelectedIds([]);
      setResult(null);
      setPendingTotals(null);
      setSpaceComparison(null);
    }
    try {
      const raw = await bridge.invokePlugin({
        pluginId,
        method: mode === 'deep'
          ? (slot.deepScanMethod ?? slot.invokeMethod ?? 'scanDisk')
          : (slot.invokeMethod ?? 'scanDisk'),
        args: mode === 'deep' ? { mode: 'deep', targetDir: target } : { mode: 'quick' },
      });
      // 目标目录已变更或已有更新的扫描请求时，丢弃这份迟到的回执。
      if (!stillCurrent()) return;
      const parsed = parseDiskScan(raw);
      if (!parsed || parsed.mode !== mode) {
        setError(t('main.pluginInvalidResponse'));
        return;
      }
      setScan(parsed);
      setScanMode(mode);
      const cancelled = Boolean(raw && typeof raw === 'object' && (raw as Record<string, unknown>).cancelled === true);
      if (cancelled) {
        const message = (raw as Record<string, unknown>).message;
        setScanNotice(typeof message === 'string' && message.trim()
          ? message
          : t('workbench.diskCleanupScanStopped'));
      }
      setSelectedIds(parsed.items
        .filter((item) => item.tier === 'safe-cache' && isSelectableItem(item))
        .map((item) => item.id));
    } catch (err) {
      if (stillCurrent()) setError(humanizeDiskCleanupError(formatErrorMessage(err).message));
    } finally {
      if (seq === scanRequestSeq.current) {
        setScanningMode(null);
        setScanProgressView(null);
      }
    }
  };

  const handleTargetDirInput = (value: string) => {
    // 输入即作废在途扫描，旧目录的迟到回执不得写入新目录状态。
    scanRequestSeq.current += 1;
    scanTargetRef.current = value;
    setScanningMode(null);
    setScanProgressView(null);
    const invalidation = invalidatePlanForTargetDir(value);
    setTargetDir(invalidation.targetDir);
    setScan(invalidation.scan);
    setSelectedIds(invalidation.selectedIds);
    setResult(invalidation.result);
    setPendingTotals(invalidation.pendingTotals);
    setDirectConfirm(invalidation.directConfirm);
    setConfirmOpen(invalidation.confirmOpen);
    setScanNotice(null);
    setError(null);
  };

  const handlePickTargetDirectory = async () => {
    const bridge = getBridgeOrNull();
    if (!bridge?.pickDirectory) {
      setError(t('main.pluginDirectoryPickerUnavailable'));
      return;
    }
    try {
      const picked = await bridge.pickDirectory({ title: t('workbench.diskCleanupTargetDirPickerTitle') });
      if (picked.error) {
        setError(picked.error);
        return;
      }
      if (picked.canceled || !picked.path) return;
      handleTargetDirInput(picked.path);
      void runScan('deep', false, picked.path);
    } catch (err) {
      setError(humanizeDiskCleanupError(formatErrorMessage(err).message));
    }
  };

  const toggleSelected = (id: string, checked: boolean) => {
    setSelectedIds((previous) => checked
      ? (previous.includes(id) ? previous : [...previous, id])
      : previous.filter((value) => value !== id));
  };

  const executeCleanup = async (itemIds: string[], permanent: boolean) => {
    if (executing) return;
    const bridge = getBridgeOrNull();
    if (!bridge?.invokePlugin) {
      setError(t('main.pluginInvokeUnavailable'));
      return;
    }
    if (!scan?.planId || itemIds.length === 0) return;
    setExecuting(true);
    setError(null);
    setConfirmOpen(false);
    if (permanent) setDirectConfirm(null);
    try {
      const raw = await bridge.invokePlugin({
        pluginId,
        method: slot.executeMethod ?? 'executeCleanup',
        args: { planId: scan.planId, itemIds, ...(permanent ? { permanentConfirm: true } : {}) },
      });
      const parsed = parseDiskExecution(raw);
      if (!parsed || parsed.planId !== scan.planId) {
        setError(t('main.pluginInvalidResponse'));
        return;
      }
      if (!parsed.ok) {
        const reason = parsed.reason ?? '';
        if (reason === 'plan-expired' || reason === 'plan-not-found') {
          setScan(null);
          setSelectedIds([]);
          setError(reason === 'plan-expired'
            ? t('workbench.diskCleanupPlanExpired')
            : t('workbench.diskCleanupPlanNotFound'));
          return;
        }
        setError(t('workbench.diskCleanupExecuteFailed', {
          error: parsed.reason ?? t('main.pluginInvalidResponse'),
        }));
        return;
      }
      const submitted = new Set(itemIds);
      if (parsed.results.length !== submitted.size
        || new Set(parsed.results.map((entry) => entry.id)).size !== submitted.size
        || parsed.results.some((entry) => !submitted.has(entry.id) || (
          entry.status === 'requires-direct-confirm' && (
            permanent || !selectedItems.some((item) => item.id === entry.id && item.tier === 'safe-cache')
          )
        ))) {
        setError(t('main.pluginInvalidResponse'));
        return;
      }
      const direct = permanent ? null : collectDirectConfirm(parsed);
      if (direct) {
        setPendingTotals(parsed.totals);
        setDirectConfirm(direct);
        setConfirmOpen(false);
        return;
      }
      const combined = combineTotals(permanent ? pendingTotals : null, parsed.totals);
      setResult(hasOutcome(combined) ? combined : null);
      const executionRaw = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
      const before = finiteNumber(executionRaw.freeSpaceBeforeBytes);
      const after = finiteNumber(executionRaw.freeSpaceAfterBytes);
      const delta = Number.isFinite(Number(executionRaw.freeSpaceDeltaBytes))
        ? Number(executionRaw.freeSpaceDeltaBytes)
        : (before !== null && after !== null ? after - before : null);
      setSpaceComparison(before !== null && after !== null && delta !== null
        ? { beforeBytes: before, afterBytes: after, deltaBytes: delta }
        : null);
      setPendingTotals(null);
      setDirectConfirm(null);
      setConfirmOpen(false);
      const removed = new Set(parsed.results
        .filter((entry) => entry.status === 'trashed' || entry.status === 'deleted')
        .map((entry) => entry.id));
      setSelectedIds((previous) => previous.filter((id) => !removed.has(id)));
      // 刷新计划前不无条件清空旧清单：只有新扫描成功才会覆盖它，失败时保留上一次结果。
      setScan((previous) => previous && removed.size > 0
        ? { ...previous, items: previous.items.filter((item) => !removed.has(item.id)) }
        : previous);
      setScanNotice(null);
      void runScan(scanMode, true);
    } catch (err) {
      setError(humanizeDiskCleanupError(formatErrorMessage(err).message));
    } finally {
      setExecuting(false);
    }
  };

  const finalizeDirectConfirm = (confirmed: boolean) => {
    if (confirmed) {
      void executeCleanup(directConfirm?.itemIds ?? [], true);
      return;
    }
    if (pendingTotals && hasOutcome(pendingTotals)) setResult(pendingTotals);
    setPendingTotals(null);
    setDirectConfirm(null);
    setConfirmOpen(false);
    // 取消永久删除时保留原清单，等刷新扫描成功后再替换。
    void runScan(scanMode, true);
  };

  const selectedItems = (scan?.items ?? []).filter(
    (item) => selectedIds.includes(item.id) && isSelectableItem(item),
  );
  const selectedBytes = selectedItems.reduce((sum, item) => sum + item.reclaimableBytes, 0);
  const scanning = scanningMode !== null;

  const renderItem = (item: DiskCleanupItem) => {
    const selectable = isSelectableItem(item);
    const reason = reasonLabel(item.reason);
    const protectedReason = reasonLabel(item.protectionReason ?? item.reason) ?? t('workbench.diskCleanupReasonProtected');
    const size = item.tier === 'protected'
      ? (item.logicalBytes > 0
          ? t('workbench.diskCleanupLogicalSize', { bytes: formatBytes(item.logicalBytes) })
          : null)
      : t('workbench.diskCleanupReclaimable', { bytes: formatBytes(item.reclaimableBytes) });
    const logicalDifferent = item.tier !== 'protected'
      && item.logicalBytes !== item.reclaimableBytes && item.logicalBytes > 0;
    const body = (
      <>
        <ItemLocation item={item} />
        <span className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[length:var(--fs-count)] text-[var(--text-secondary)]">
          {size ? <span>{size}</span> : null}
          {logicalDifferent ? (
            <span>· {t('workbench.diskCleanupLogicalSize', { bytes: formatBytes(item.logicalBytes) })}</span>
          ) : null}
          {item.tier === 'dormant-dev' ? <span>· {ageLabel(item.lastActivityMs)}</span> : null}
          {item.tier === 'protected' ? (
            <span>· {t('workbench.diskCleanupProtectedNote', { reason: protectedReason })}</span>
          ) : reason ? <span>· {reason}</span> : null}
          {item.recoveryCommand ? (
            <span className="inline-flex items-center rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-1.5 py-0.5 font-mono text-[var(--text-primary)]">
              {t('workbench.diskCleanupRecoveryCommand', { command: item.recoveryCommand })}
            </span>
          ) : null}
        </span>
        {item.externalLinkBytes > 0 ? (
          <span className="mt-0.5 block text-[length:var(--fs-count)] text-[var(--text-muted)]">
            {t('workbench.diskCleanupExternalLinks', { bytes: formatBytes(item.externalLinkBytes) })}
          </span>
        ) : null}
      </>
    );
    return (
      <li key={item.id} data-testid={`disk-cleanup-item-${item.id}`} className="rounded-[var(--radius-control)] px-1 py-1 hover:bg-[var(--bg-hover)]">
        {item.tier === 'protected' ? (
          <div className="flex min-w-0 items-start gap-2">
            <Lock className="mt-1 icon-12 shrink-0 text-[var(--text-faint)]" role="img" aria-label={t('workbench.diskCleanupProtectedLocked')} />
            <div className="min-w-0 flex-1">
              {body}
              {scan?.planId ? (
                <button
                  type="button"
                  data-testid={`disk-cleanup-reveal-${item.id}`}
                  onClick={() => void openItemLocation(item)}
                  className="mt-0.5 inline-flex items-center gap-1 text-[length:var(--fs-count)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  <FolderOpen className="icon-12" aria-hidden="true" />
                  {t('workbench.diskCleanupOpenLocation')}
                </button>
              ) : null}
            </div>
          </div>
        ) : (
          <div className="flex min-w-0 items-start gap-2">
            <input
              id={`${titleId}-${item.id}`}
              type="checkbox" checked={selectedIds.includes(item.id)} disabled={!selectable}
              onChange={(event) => toggleSelected(item.id, event.target.checked)}
              aria-label={item.path} className="mt-1 shrink-0 accent-[var(--accent)]"
            />
            <div className="min-w-0 flex-1">
              <label className="block cursor-pointer" htmlFor={`${titleId}-${item.id}`}>{body}</label>
              {scan?.planId ? (
                <button
                  type="button"
                  data-testid={`disk-cleanup-reveal-${item.id}`}
                  onClick={() => void openItemLocation(item)}
                  className="mt-0.5 inline-flex items-center gap-1 text-[length:var(--fs-count)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  <FolderOpen className="icon-12" aria-hidden="true" />
                  {t('workbench.diskCleanupOpenLocation')}
                </button>
              ) : null}
            </div>
          </div>
        )}
      </li>
    );
  };

  const renderTier = (tier: DiskCleanupTier) => {
    const tierItems = scan ? scan.items.filter((item) => item.tier === tier) : [];
    const tierBytes = tierItems
      .filter((item) => item.tier !== 'protected' && item.eligible)
      .reduce((sum, item) => sum + item.reclaimableBytes, 0);
    return (
      <section
        key={tier} data-testid={`disk-cleanup-tier-${tier}`}
        className="rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-elevated)] p-2.5"
      >
        <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 text-[length:var(--fs-xs)]">
          <h3 className="font-medium text-[var(--text-primary)]">{tierLabel(tier)}</h3>
          <span className="text-[var(--text-muted)]">
            {t('workbench.diskCleanupSectionCount', { count: tierItems.length, bytes: formatBytes(tierBytes) })}
          </span>
        </div>
        {tierItems.length === 0 ? (
          <p className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">{t('workbench.diskCleanupSectionEmpty')}</p>
        ) : (
          <ul className="space-y-1">{tierItems.map(renderItem)}</ul>
        )}
      </section>
    );
  };

  const directItems = directConfirm && scan
    ? scan.items.filter((item) => directConfirm.itemIds.includes(item.id))
    : [];

  if (isHardwarePanel) {
    const data = hardwareData;
    const cdi = data?.cdi ?? null;
    const showCdiGuidance = !hardwareLoading && (!cdi || !cdi.detected || cdi.entryCount === 0);
    const smartEntries = (data?.sections ?? []).filter((section) => /^smart-\d+$/u.test(section.id));
    const staticSections = (data?.sections ?? []).filter((section) =>
      !section.id.startsWith('smart') && !/^volume-\d+$/u.test(section.id));
    const gpuTemperature = data?.sections.find(({ id }) => id === 'graphics')?.items
      .find(({ key, value }) => key === t('main.pluginHardwareTemperature') && /°[CF]/u.test(value))?.value;
    return (
      <section
        aria-labelledby={titleId}
        aria-busy={hardwareLoading || hardwareAction !== null || undefined}
        data-testid="hardware-dashboard-panel"
        className="@container/plugin-panel min-w-0 rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] p-3"
      >
        <div className="flex flex-wrap items-start justify-between gap-2">
          <h2 id={titleId} className="flex min-w-0 items-center gap-2 text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
            <Gauge className="icon-16 shrink-0 text-[var(--text-secondary)]" aria-hidden="true" />
            <span className="min-w-0 [overflow-wrap:anywhere]">{getOfficialPluginDisplayName(pluginId, slot.title)}</span>
          </h2>
          <div className="flex flex-wrap items-center gap-2">
            <label className="inline-flex cursor-pointer items-center gap-1.5 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
              <input
                type="checkbox"
                data-testid="hardware-status-bar-toggle"
                checked={showStatusBar}
                onChange={(event) => void toggleHardwareStatusBar(event.target.checked)}
                className="h-3.5 w-3.5 rounded border border-[var(--border-strong)] accent-[var(--accent)]"
              />
              <span>{t('workbench.hardwareShowStatusBar')}</span>
            </label>
            <Button
              size="sm" variant="ghost" loading={hardwareLoading}
              data-testid="hardware-refresh"
              title={t('workbench.hardwareRefresh')}
              aria-label={t('workbench.hardwareRefresh')}
              leftIcon={<RefreshCw className="icon-14" aria-hidden="true" />}
              onClick={() => void refreshHardware()}
            />
            {onAskAi && data ? (
              <Button size="sm" variant="ghost" data-testid="hardware-ask-ai"
                leftIcon={<Sparkles className="icon-14" aria-hidden="true" />}
                onClick={() => onAskAi(buildHardwareAiPrompt(data))}>
                {t('workbench.hardwareAskAi')}
              </Button>
            ) : null}
          </div>
        </div>
        <HardwareLiveMetrics active={active} gpuTemperature={gpuTemperature} />

        {hardwareError ? (
          <p role="alert" className="mt-2 flex items-start gap-1.5 text-[length:var(--fs-xs)] text-[var(--status-danger)]">
            <AlertTriangle className="mt-0.5 icon-12 shrink-0" aria-hidden="true" />
            <span className="min-w-0 [overflow-wrap:anywhere]">{hardwareError}</span>
          </p>
        ) : null}
        {hardwareNotice ? (
          <p role="status" className="mt-2 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">{hardwareNotice}</p>
        ) : null}

        {showCdiGuidance ? (
          <div
            data-testid="hardware-cdi-guidance"
            className="mt-2.5 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-elevated)] p-2.5"
          >
            <p className="flex items-center gap-1.5 text-[length:var(--fs-xs)] font-medium text-[var(--text-primary)]">
              <Settings2 className="icon-14 shrink-0 text-[var(--text-secondary)]" aria-hidden="true" />
              {t('workbench.hardwareCdiMissingTitle')}
            </p>
            <p className="mt-1 text-[length:var(--fs-count)] text-[var(--text-secondary)]">
              {cdi?.message?.trim() || t('workbench.hardwareCdiMissingBody')}
            </p>
            <div className="mt-2 flex flex-wrap items-center gap-1.5">
              <Button
                size="sm" variant="secondary" loading={hardwareLoading}
                data-testid="hardware-cdi-redetect"
                onClick={() => void refreshHardware()}
              >
                {t('workbench.hardwareCdiRedetect')}
              </Button>
              <Button
                size="sm" variant="secondary" loading={hardwareAction === 'cdi'}
                disabled={hardwareAction !== null}
                data-testid="hardware-cdi-pick"
                onClick={() => void pickCrystalDiskInfoDir()}
              >
                {t('workbench.hardwareCdiPick')}
              </Button>
            </div>
          </div>
        ) : cdi?.detected ? (
          <div data-testid="hardware-cdi-detected" className="mt-2 flex flex-wrap items-center gap-1.5 text-[length:var(--fs-count)] text-[var(--text-muted)]">
            <CheckCircle2 className="icon-12 shrink-0 text-[var(--status-success)]" aria-hidden="true" />
            <span>{t('workbench.hardwareCdiDetected', { entries: cdi.entryCount })}</span>
            <Button size="sm" variant="ghost" loading={hardwareLoading} onClick={() => void refreshHardware()}>
              {t('workbench.hardwareCdiRedetect')}
            </Button>
            <Button size="sm" variant="secondary" loading={hardwareAction === 'cdi'} disabled={hardwareAction !== null}
              onClick={() => void pickCrystalDiskInfoDir()}>
              {t('workbench.hardwareCdiPick')}
            </Button>
          </div>
        ) : null}

        {hardwareLoading && !data ? (
          <p className="mt-2.5 text-[length:var(--fs-xs)] text-[var(--text-muted)]">{t('main.pluginLoading')}</p>
        ) : null}

        {data ? (
          <div className="mt-2.5 space-y-3">
            <section
              data-testid="hardware-volumes"
              className="rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-elevated)] p-2.5"
            >
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-[length:var(--fs-xs)] font-medium text-[var(--text-primary)]">
                  {t('workbench.hardwareVolumesTitle')}
                </h3>
              </div>
              {data.volumes.length === 0 ? (
                <p className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">{t('workbench.hardwareNoVolumes')}</p>
              ) : (
                <ul className="space-y-2.5">
                  {data.volumes.map((volume) => {
                    const total = volume.totalBytes;
                    const free = volume.freeBytes;
                    const used = total !== null && free !== null ? Math.max(0, total - free) : null;
                    const percent = total !== null && total > 0 && used !== null
                      ? Math.max(0, Math.min(100, (used / total) * 100))
                      : 0;
                    // 容量条常态按磁盘身份取矿物色（同一块盘在任何视图里都是同一个色相），
                    // 只有真正越线才切琥珀/朱砂——「一片健康绿」和「四块盘同色」都读不出差异。
                    const volumeTone = volumeToneColor(volume.deviceId, percent);
                    return (
                      <li key={volume.deviceId} data-testid={`hardware-volume-${volume.deviceId}`} className="space-y-1">
                        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-[length:var(--fs-xs)]">
                          <span className="min-w-0 text-[var(--text-primary)]">
                            <span className="font-medium">{volume.deviceId}</span>
                            {volume.volumeName ? <span className="ml-1.5 text-[var(--text-secondary)]">{volume.volumeName}</span> : null}
                          </span>
                          <span className="text-[var(--text-secondary)]">
                            {total !== null && free !== null && used !== null
                              ? t('workbench.hardwareVolumeUsage', {
                                  used: formatBytes(used),
                                  total: formatBytes(total),
                                  free: formatBytes(free),
                                  percent,
                                })
                              : t('workbench.hardwareVolumeUnknown')}
                          </span>
                        </div>
                        <div
                          role="progressbar"
                          aria-label={t('workbench.hardwareVolumeBarLabel', { drive: volume.deviceId })}
                          aria-valuemin={0}
                          aria-valuemax={100}
                          aria-valuenow={percent}
                          className="h-2 w-full overflow-hidden rounded-full bg-[var(--bg-canvas)]"
                        >
                          {/* 条宽用 scaleX（GPU 合成层），不用 width 动画触发重排。 */}
                          <div
                            className="metric-bar h-full origin-left rounded-full"
                            style={{
                              transform: `scaleX(${Math.max(0, Math.min(100, percent)) / 100})`,
                              backgroundColor: volumeTone,
                            }}
                          />
                        </div>
                        <div className="flex flex-wrap items-center justify-between gap-1.5">
                          <span className="text-[length:var(--fs-count)]" style={{ color: volumeTone }}>
                            {t('workbench.hardwareVolumeLevel', { percent: Math.round(percent) })}
                          </span>
                          <Button
                            size="sm" variant="secondary"
                            data-testid={`hardware-clean-volume-${volume.deviceId}`}
                            leftIcon={<HardDrive className="icon-14" aria-hidden="true" />}
                            onClick={() => jumpToDiskCleanup(volume)}
                          >
                            {t('workbench.hardwareCleanDrive')}
                          </Button>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
            <SmartSnapshotSummary sections={smartEntries} />
            <HardwareSectionCards sections={smartEntries} />
            <details className="space-y-2">
              <summary className="cursor-pointer text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
                {t('workbench.hardwareFullDetails')}
              </summary>
              <HardwareSectionCards sections={staticSections} />
            </details>
          </div>
        ) : null}
      </section>
    );
  }

  if (isVoicePanel) {
    const status = voiceStatusView;
    const install = voiceInstallView;
    const assets = status?.assetStatuses ?? [];
    const needsRepair = assets.some((asset) => asset.needsRepair);
    const busy = voiceBusy || install?.active === true;
    return (
      <section
        aria-labelledby={voiceSectionId}
        aria-busy={busy || undefined}
        data-testid="voice-model-panel"
        className="@container/plugin-panel min-w-0 rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] p-3"
      >
        <div className="flex flex-wrap items-start justify-between gap-2">
          <h2 id={voiceSectionId} className="flex min-w-0 items-center gap-2 text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
            <Mic className="icon-16 shrink-0 text-[var(--text-secondary)]" aria-hidden="true" />
            <span className="min-w-0 [overflow-wrap:anywhere]">{getOfficialPluginDisplayName(pluginId, slot.title)}</span>
          </h2>
          <Button
            size="sm" variant="ghost" title={t('main.pluginRefresh', { title: slot.title })}
            aria-label={t('main.pluginRefresh', { title: slot.title })}
            leftIcon={<RefreshCw className="icon-14" aria-hidden="true" />}
            onClick={() => void refreshVoice()}
          />
        </div>
        {voiceError ? (
          <p role="alert" className="mt-2 flex items-start gap-1.5 text-[length:var(--fs-xs)] text-[var(--status-danger)]">
            <AlertTriangle className="mt-0.5 icon-12 shrink-0" aria-hidden="true" />
            <span className="min-w-0 [overflow-wrap:anywhere]">{voiceError}</span>
          </p>
        ) : null}
        <p data-testid="voice-model-summary" className="mt-1.5 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
          {status?.installed
            ? t('workbench.voiceModelReady')
            : status?.engineLabel
              ? t('workbench.voiceModelNeedsDownload')
              : t('workbench.voiceModelEngineMissing')}
        </p>
        {status?.message && shouldRenderRawPluginMessage(getLocale(), status.message) ? (
          <p
            data-testid="voice-model-status-message"
            className="mt-0.5 text-[length:var(--fs-count)] text-[var(--text-muted)]"
          >
            {status.message}
          </p>
        ) : null}
        {install?.active ? (
          <div data-testid="voice-model-progress" className="mt-2 space-y-1">
            <p className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
              {t('workbench.voiceModelProgress', {
                phase: install.phase || t('workbench.voiceModelInstalling'),
                bytes: formatBytes(install.bytes),
                total: formatBytes(install.total),
                pct: install.pct,
              })}
            </p>
            <div className="h-2 w-full overflow-hidden rounded-full bg-[var(--bg-canvas)]">
              <div className="h-full rounded-full bg-[var(--status-success)]" style={{ width: `${install.pct}%` }} />
            </div>
          </div>
        ) : null}
        {install?.error ? (
          <p role="alert" className="mt-2 text-[length:var(--fs-xs)] text-[var(--status-danger)]">
            {t('workbench.voiceModelInstallFailed', { error: install.error })}
          </p>
        ) : null}
        {assets.length > 0 ? (
          <ul className="mt-2.5 space-y-1">
            {assets.map((asset) => (
              <li key={asset.id} data-testid={`voice-model-asset-${asset.id}`} className="flex flex-wrap items-center justify-between gap-1.5 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-elevated)] px-2 py-1 text-[length:var(--fs-count)]">
                <span className="min-w-0 text-[var(--text-primary)]">{asset.label}</span>
                <span className={
                  asset.needsRepair
                    ? 'text-[var(--status-danger)]'
                    : asset.installed
                      ? 'text-[var(--status-success)]'
                      : 'text-[var(--text-muted)]'
                }>
                  {asset.needsRepair
                    ? t('workbench.voiceModelAssetNeedsRepair')
                    : asset.installed
                      ? t('workbench.voiceModelAssetOk')
                      : t('workbench.voiceModelAssetMissing')}
                </span>
              </li>
            ))}
          </ul>
        ) : null}
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Button
            size="sm" variant="primary" loading={busy}
            disabled={busy}
            data-testid="voice-model-install"
            leftIcon={<Download className="icon-14" aria-hidden="true" />}
            onClick={() => void startVoiceInstall()}
          >
            {needsRepair
              ? t('workbench.voiceModelRepair')
              : status?.installed
                ? t('workbench.voiceModelReinstall')
                : t('workbench.voiceModelInstall')}
          </Button>
          <span className="text-[length:var(--fs-count)] text-[var(--text-muted)]">{t('workbench.voiceModelHint')}</span>
        </div>
      </section>
    );
  }

  return (
    <>
      <section
        aria-labelledby={titleId} aria-busy={scanning || executing || undefined}
        data-testid="disk-cleanup-panel"
        className="@container/plugin-panel min-w-0 rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] p-3"
      >
        <div className="flex flex-wrap items-start justify-between gap-2">
          <h2 id={titleId} className="flex min-w-0 items-center gap-2 text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
            <HardDrive className="icon-16 shrink-0 text-[var(--text-secondary)]" aria-hidden="true" />
            <span className="min-w-0 [overflow-wrap:anywhere]">{getOfficialPluginDisplayName(pluginId, slot.title)}</span>
          </h2>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              size="sm" variant="secondary" loading={scanningMode === 'quick'}
              disabled={scanning || executing} data-testid="disk-cleanup-quick-scan"
              leftIcon={<Search className="icon-14" aria-hidden="true" />}
              onClick={() => void runScan('quick')}
            >
              {t('workbench.diskCleanupQuickScan')}
            </Button>
            {onAskAi ? (
              <Button
                size="sm" variant="ghost" disabled={!scan || scanning || executing}
                data-testid="disk-cleanup-ask-ai"
                leftIcon={<Sparkles className="icon-14" aria-hidden="true" />}
                onClick={() => { if (scan) onAskAi(buildAiPrompt(scan, selectedItems)); }}
              >
                {t('workbench.diskCleanupAskAi')}
              </Button>
            ) : null}
          </div>
        </div>

        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          <input
            type="text" value={targetDir} onChange={(event) => handleTargetDirInput(event.target.value)}
            data-testid="disk-cleanup-target-dir"
            aria-label={t('workbench.diskCleanupTargetDirLabel')}
            placeholder={t('workbench.diskCleanupTargetDirPlaceholder')}
            className="min-w-0 flex-1 basis-48 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-elevated)] px-2 py-1 text-[length:var(--fs-xs)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--border-strong)] focus:outline-none"
          />
          <Button
            size="sm" variant="secondary" disabled={scanning || executing}
            data-testid="disk-cleanup-pick-dir"
            leftIcon={<FolderOpen className="icon-14" aria-hidden="true" />}
            onClick={() => void handlePickTargetDirectory()}
          >
            {t('workbench.diskCleanupChooseDirectory')}
          </Button>
          <Button
            size="sm" variant="secondary" loading={scanningMode === 'deep'}
            disabled={scanning || executing} data-testid="disk-cleanup-deep-scan"
            onClick={() => void runScan('deep')}
          >
            {t('workbench.diskCleanupDeepScan')}
          </Button>
        </div>

        {quickDrives.length > 0 || workspaceDir ? (
          <div data-testid="disk-cleanup-quick-targets" className="mt-1.5 flex flex-wrap items-center gap-1.5">
            {workspaceDir ? (
              <button
                type="button"
                data-testid="disk-cleanup-target-workspace"
                disabled={scanning || executing}
                onClick={() => {
                  handleTargetDirInput(workspaceDir);
                  void runScan('deep', false, workspaceDir);
                }}
                title={workspaceDir}
                className="inline-flex max-w-full items-center gap-1 rounded-full border border-[var(--border-hairline)] bg-[var(--bg-elevated)] px-2 py-0.5 text-[length:var(--fs-count)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] disabled:opacity-45"
              >
                <FolderOpen className="icon-12 shrink-0" aria-hidden="true" />
                <span className="truncate">{t('workbench.diskCleanupCurrentWorkspace')}</span>
              </button>
            ) : null}
            {quickDrives.map((drive) => (
              <button
                key={drive.root}
                type="button"
                data-testid={`disk-cleanup-target-drive-${drive.letter}`}
                disabled={scanning || executing}
                onClick={() => {
                  handleTargetDirInput(drive.root);
                  void runScan('deep', false, drive.root);
                }}
                title={drive.root}
                className="inline-flex max-w-full items-center gap-1 rounded-full border border-[var(--border-hairline)] bg-[var(--bg-elevated)] px-2 py-0.5 text-[length:var(--fs-count)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] disabled:opacity-45"
              >
                <HardDrive className="icon-12 shrink-0" aria-hidden="true" />
                <span>{t('workbench.diskCleanupDriveWithFree', {
                  drive: drive.letter,
                  free: drive.freeBytes !== null ? formatBytes(drive.freeBytes) : t('workbench.diskCleanupDriveFreeUnknown'),
                })}</span>
              </button>
            ))}
          </div>
        ) : null}

        {error ? (
          <p role="alert" className="mt-2.5 flex items-start gap-1.5 text-[length:var(--fs-xs)] text-[var(--status-danger)]">
            <AlertTriangle className="mt-0.5 icon-12 shrink-0" aria-hidden="true" />
            <span className="min-w-0 [overflow-wrap:anywhere]">{error}</span>
          </p>
        ) : null}

        {scanning ? (
          <div data-testid="disk-cleanup-progress" className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-elevated)] px-2 py-1.5">
            <span className="min-w-0 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
              {scanProgressView
                ? t('workbench.diskCleanupProgressDetail', {
                    phase: scanProgressView.phase || t('workbench.diskCleanupScanning'),
                    checked: scanProgressView.checked,
                    candidates: scanProgressView.candidates,
                    found: scanProgressView.found,
                  })
                : t('workbench.diskCleanupScanning')}
            </span>
            <Button
              size="sm" variant="secondary" data-testid="disk-cleanup-stop-scan"
              leftIcon={<Square className="icon-12" aria-hidden="true" />}
              onClick={() => void stopScan()}
            >
              {t('workbench.diskCleanupStopScan')}
            </Button>
          </div>
        ) : null}

        {scanNotice ? (
          <p role="status" data-testid="disk-cleanup-scan-notice" className="mt-2 flex items-start gap-1.5 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
            <CheckCircle2 className="mt-0.5 icon-12 shrink-0 text-[var(--status-warning)]" aria-hidden="true" />
            <span className="min-w-0 [overflow-wrap:anywhere]">{scanNotice}</span>
          </p>
        ) : null}

        {result ? (
          <div role="status" data-testid="disk-cleanup-result" className="mt-2.5 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-elevated)] px-2 py-1.5 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
            <p className="flex items-start gap-1.5">
              <CheckCircle2 className="mt-0.5 icon-12 shrink-0 text-[var(--status-success)]" aria-hidden="true" />
              <span className="min-w-0 space-x-2 [overflow-wrap:anywhere]">
                {result.trashed > 0 ? (
                  <span>{t('workbench.diskCleanupResultTrashed', { count: result.trashed, bytes: formatBytes(result.bytesTrashed) })}</span>
                ) : null}
                {result.deleted > 0 ? (
                  <span>{t('workbench.diskCleanupResultDeleted', { count: result.deleted, bytes: formatBytes(result.bytesFreed) })}</span>
                ) : null}
                {result.rejected > 0 ? (
                  <span>{t('workbench.diskCleanupResultRejected', { count: result.rejected })}</span>
                ) : null}
                {result.partial > 0 ? (
                  <span>{t('workbench.diskCleanupResultPartial', { count: result.partial })}</span>
                ) : null}
              </span>
            </p>
            {spaceComparison ? (
              <p data-testid="disk-cleanup-space-comparison" className="mt-1 flex items-start gap-1.5 text-[length:var(--fs-count)] text-[var(--text-muted)]">
                <Gauge className="mt-0.5 icon-12 shrink-0" aria-hidden="true" />
                <span className="min-w-0 [overflow-wrap:anywhere]">
                  {t('workbench.diskCleanupFreeSpaceCompare', {
                    before: formatBytes(spaceComparison.beforeBytes),
                    after: formatBytes(spaceComparison.afterBytes),
                    delta: formatBytes(Math.max(0, spaceComparison.deltaBytes)),
                  })}
                </span>
              </p>
            ) : null}
          </div>
        ) : null}

        {scan ? (
          <>
            <div data-testid="disk-cleanup-summary" className="mt-2.5 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
              <span className="font-medium text-[var(--text-primary)]">
                {t('workbench.diskCleanupSummaryReclaimable', { bytes: formatBytes(scan.totals.reclaimableBytes) })}
              </span>
              {scan.totals.logicalBytes !== scan.totals.reclaimableBytes ? (
                <span>· {t('workbench.diskCleanupSummaryLogical', { bytes: formatBytes(scan.totals.logicalBytes) })}</span>
              ) : null}
              <span>· {t('workbench.diskCleanupSummarySkippedReparse', { count: scan.skippedReparsePoints })}</span>
              {scan.skippedProtected > 0 ? (
                <span>· {t('workbench.diskCleanupSummarySkippedProtected', { count: scan.skippedProtected })}</span>
              ) : null}
            </div>
            {scan.truncated ? (
              <p className="mt-1.5 text-[length:var(--fs-count)] text-[var(--text-muted)]">{t('workbench.diskCleanupScanTruncated')}</p>
            ) : null}
            {scan.items.length === 0 ? (
              <p className="mt-2.5 text-[length:var(--fs-xs)] text-[var(--text-muted)]">{t('workbench.diskCleanupEmpty')}</p>
            ) : (
              <div className="mt-2.5 space-y-2.5">
                {(['safe-cache', 'dormant-dev', 'protected'] as const).map(renderTier)}
              </div>
            )}
            <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-hairline)] pt-2.5">
              <span data-testid="disk-cleanup-selected" className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
                {t('workbench.diskCleanupSelected', { count: selectedItems.length, bytes: formatBytes(selectedBytes) })}
              </span>
              <Button
                size="sm" variant="primary" disabled={selectedItems.length === 0 || executing || scanning}
                loading={executing} data-testid="disk-cleanup-execute"
                leftIcon={<Trash2 className="icon-14" aria-hidden="true" />}
                onClick={() => setConfirmOpen(true)}
              >
                {t('workbench.diskCleanupExecute')}
              </Button>
            </div>
          </>
        ) : (
          <p className="mt-2.5 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
            {scanning ? t('workbench.diskCleanupScanning') : t('workbench.diskCleanupIdle')}
          </p>
        )}
      </section>

      <ModalDialog
        open={confirmOpen && selectedItems.length > 0} onOpenChange={(open) => { if (!executing) setConfirmOpen(open); }}
        title={t('workbench.diskCleanupConfirmTitle')}
        description={t('workbench.diskCleanupConfirmDescription', { count: selectedItems.length, bytes: formatBytes(selectedBytes) })}
        footer={
          <>
            <Button size="sm" variant="ghost" disabled={executing} data-testid="disk-cleanup-confirm-cancel" onClick={() => setConfirmOpen(false)}>
              {t('workbench.diskCleanupCancel')}
            </Button>
            <Button
              size="sm" variant="primary" loading={executing} data-testid="disk-cleanup-confirm-trash"
              onClick={() => void executeCleanup(selectedItems.map((item) => item.id), false)}
            >
              {t('workbench.diskCleanupExecute')}
            </Button>
          </>
        }
      >
        <ul className="space-y-1.5">
          {selectedItems.map((item) => (
            <li key={item.id} className="flex min-w-0 items-start justify-between gap-2">
              <div className="min-w-0 flex-1">
                <ItemLocation item={item} />
                <div className="text-[length:var(--fs-count)] text-[var(--text-muted)]">{tierLabel(item.tier)}</div>
              </div>
              <span className="shrink-0 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">{formatBytes(item.reclaimableBytes)}</span>
            </li>
          ))}
        </ul>
      </ModalDialog>

      <ModalDialog
        open={directConfirm !== null}
        onOpenChange={(open) => { if (!open && !executing) finalizeDirectConfirm(false); }}
        title={t('workbench.diskCleanupPermanentTitle')}
        description={directConfirm?.quotaBytes !== null && directConfirm?.quotaBytes !== undefined
          ? t('workbench.diskCleanupPermanentDescription', {
              bytes: formatBytes(directConfirm.itemBytes), quota: formatBytes(directConfirm.quotaBytes),
            })
          : t('workbench.diskCleanupPermanentNoQuota', { bytes: formatBytes(directConfirm?.itemBytes ?? 0) })}
        footer={
          <>
            <Button size="sm" variant="ghost" disabled={executing} data-testid="disk-cleanup-permanent-cancel" onClick={() => finalizeDirectConfirm(false)}>
              {t('workbench.diskCleanupCancel')}
            </Button>
            <Button
              size="sm" variant="danger" loading={executing} data-testid="disk-cleanup-permanent-confirm"
              onClick={() => finalizeDirectConfirm(true)}
            >
              {t('workbench.diskCleanupPermanentConfirm')}
            </Button>
          </>
        }
      >
        <ul className="space-y-1.5">
          {directItems.map((item) => (
            <li key={item.id} className="flex min-w-0 items-start justify-between gap-2">
              <div className="min-w-0 flex-1">
                <ItemLocation item={item} />
              </div>
              <span className="shrink-0 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">{formatBytes(item.reclaimableBytes)}</span>
            </li>
          ))}
        </ul>
      </ModalDialog>
    </>
  );
};
