import { t } from '@shared/i18n/index.js';
import type { TeamStatus } from '@shared/contracts';
import { resolveToolCapabilityPrefs, toToolCapabilityPrefsPatch, type ToolCapabilityPrefs } from '@shared/tool-capabilities';
import type { AppSettings } from '@renderer/types/bridge';

// ---------------------------------------------------------------- 可访问目录

export type PermanentExternalRoot = AppSettings['permanentExternalRoots'][number];

/** 比较前端选中的目录。真实路径与可授权性由宿主核验。 */
export function sameSettingsDirectory(a: string, b: string): boolean {
  const key = (value: string) => {
    const path = value.trim().replace(/[\\/]+$/, '');
    return /^[a-z]:|^\\\\/i.test(path) ? path.replace(/\\/g, '/').toLowerCase() : path;
  };
  return key(a) === key(b);
}

/** 新条目从只读起步，重复选择保留已有权限。 */
export function upsertPermanentExternalRoot(settings: AppSettings, path: string): AppSettings {
  const roots = settings.permanentExternalRoots;
  if (roots.some((root) => sameSettingsDirectory(root.path, path))) return settings;
  return { ...settings, permanentExternalRoots: [...roots, { path, access: 'ro' }] };
}

// ---------------------------------------------------------------- 智能审批（本地暂存）

export interface SmartApprovalTuning {
  /**
   * 单文件自动放行上限（MiB，1–64）。
   *
   * ⚠️ **这是「自动编辑」的放大上限，不是「免审批」阈值**（verifier P2-c 建议把这句话写进契约）：
   * - `ask` 档：改了照样要问你，本项只决定「要不要因为文件太大而额外弹一次」；
   * - `smart` 档：本项与「每轮次数」一起决定规则链是否直接放行；
   * - `full` 档：本项不参与（那个档本来就自动）。
   * 调大不会让任何人绕过审批，只是少弹几次「文件太大」；调小会让大文件编辑频繁打断，
   * 用户为了省事可能改切更宽的档——那反而不安全。所以默认值保持保守（1 MiB）。
   */
  maxFileMiB: number;
  /** 每轮最多自动放行几次编辑（1–200）；超出后本轮余下的编辑一律走审批。 */
  maxEditsPerTurn: number;
}

export const DEFAULT_SMART_APPROVAL_TUNING: SmartApprovalTuning = {
  maxFileMiB: 1,
  maxEditsPerTurn: 20,
};

/**
 * 数值夹取：与 ExecutionGate 的构造口径一致（1 MiB ~ 64 MiB、1 ~ 200 次）。
 * 上下限写在这里而不是只靠界面 input 的 min/max——手输、粘贴、旧存档都能进来。
 *
 * 接线口径（协调员裁决后已定为真设置字段）：`ExecutionGateOptions` 已有
 * `maxAutoEditFileBytes` / `maxAutoEditPerTurn`（`createToolExecutor` 同名透传），
 * 宿主装配时读 `smartApprovalTuning`（MiB → 字节的换算在宿主侧做，本页只存 MiB 整数）。
 * 设置页负责的是**存档形状**：夹取已在这里做掉，宿主侧不必再夹一遍。
 */
export function clampSmartApprovalTuning(stored: unknown): SmartApprovalTuning {
  const raw = (stored ?? {}) as Partial<SmartApprovalTuning>;
  const mib = Number(raw.maxFileMiB);
  const edits = Number(raw.maxEditsPerTurn);
  return {
    maxFileMiB: Number.isFinite(mib)
      ? Math.min(64, Math.max(1, Math.round(mib)))
      : DEFAULT_SMART_APPROVAL_TUNING.maxFileMiB,
    maxEditsPerTurn: Number.isFinite(edits)
      ? Math.min(200, Math.max(1, Math.round(edits)))
      : DEFAULT_SMART_APPROVAL_TUNING.maxEditsPerTurn,
  };
}

/** 「智能审批」的规则事实（只读展示）：全部来自 smart-approval / command-whitelist 的真实行为。 */
export const SMART_APPROVAL_RULES: readonly { title: string; desc: string }[] = [
  {
    get title() { return t('settings.a.approval.sourceTitle'); },
    get desc() { return t('settings.a.approval.sourceDescription'); },
  },
  {
    get title() { return t('settings.a.approval.commandsTitle'); },
    get desc() { return t('settings.a.approval.commandsDescription'); },
  },
  {
    get title() { return t('settings.a.approval.alwaysAskTitle'); },
    get desc() { return t('settings.a.approval.alwaysAskDescription'); },
  },
  {
    get title() { return t('settings.a.approval.shellTitle'); },
    get desc() { return t('settings.a.approval.shellDescription'); },
  },
];

/** 团队历史里的 token 合计：成员明细相加优先，缺失时退回团队合计。 */
export function teamTokenTotal(status: TeamStatus): number {
  const sum = status.memberUsage.reduce(
    (acc, member) => acc + (Number.isFinite(member.totalTokens) ? member.totalTokens : 0),
    0,
  );
  if (sum > 0) return sum;
  const fallback = status.totalUsage?.totalTokens;
  return typeof fallback === 'number' && Number.isFinite(fallback) ? fallback : 0;
}

// ================================================================ 本机偏好（三页共用的真设置字段）

/**
 * 这三项是**真的应用设置字段**，不是界面自理的本机缓存。
 *
 * 为什么不再存 localStorage（前版做法，已按协调员裁决改掉）：设置页写下去的东西
 * 必须真的改变行为，否则「保存成功」是假承诺。现在读写都走 `onUpdateSettings`，
 * 宿主在装配工具表 / 路径守卫 / 审批闸时读同一份（接线在切片 6）。
 *
 * 键名与形状是这三项的契约（`desktop.ts` 的 AppSettings 已落这三个必填字段）：
 * - `toolCapabilities: Record<string, boolean>`（稀疏表：缺键=启用，只记关掉的）
 * - `permanentExternalRoots: { path: string; access: 'ro' | 'rw' }[]`
 * - `smartApprovalTuning: { maxFileMiB: number; maxEditsPerTurn: number }`
 */
export const TEAM_PREF_SETTINGS_KEYS = {
  toolCapabilities: 'toolCapabilities',
  permanentExternalRoots: 'permanentExternalRoots',
  smartApprovalTuning: 'smartApprovalTuning',
} as const;

export function readToolCapabilityPrefs(settings: AppSettings): ToolCapabilityPrefs {
  return resolveToolCapabilityPrefs(settings.toolCapabilities);
}

export function patchToolCapabilityPrefs(
  settings: AppSettings,
  prefs: ToolCapabilityPrefs,
): AppSettings {
  // 稀疏化在 shared 侧（单一真源）：宿主与设置页对「什么算关掉」必须是同一套口径。
  return { ...settings, toolCapabilities: toToolCapabilityPrefsPatch(prefs) };
}

export function readSmartApprovalTuning(settings: AppSettings): SmartApprovalTuning {
  return clampSmartApprovalTuning(settings.smartApprovalTuning);
}

export function patchSmartApprovalTuning(
  settings: AppSettings,
  tuning: SmartApprovalTuning,
): AppSettings {
  return { ...settings, smartApprovalTuning: clampSmartApprovalTuning(tuning) };
}

export type SettingsUpdater = (updater: (current: AppSettings) => AppSettings) => Promise<boolean>;

export const ISLAND_CARD =
  'rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-island)] px-4 py-3.5';
export const SECTION_LABEL = 'text-[length:var(--fs-xs)] font-medium text-[var(--text-secondary)]';
export const FIELD_INPUT =
  'min-h-[32px] w-full rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2.5 text-[length:var(--fs-sm)] text-[var(--text-primary)] focus:border-[var(--focus-ring)] focus:outline-none';
export const PLANNED_TAG =
  'shrink-0 px-1.5 py-0.5 rounded-[var(--radius-badge)] bg-[var(--bg-subtle)] text-[length:var(--fs-count)] text-[var(--text-muted)]';
