import { t, type TranslationKey } from '@shared/i18n/index.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const AI_PROMPT_ITEM_LIMIT = 20;

export type DiskCleanupTier = 'safe-cache' | 'dormant-dev' | 'protected';

/** 插件 `scanDisk` / `scanDirectory` 返回的清理项（渲染层只读消费，不执行插件 JS）。 */
export interface DiskCleanupItem {
  id: string;
  path: string;
  name: string;
  tier: DiskCleanupTier;
  reason: string | null;
  recoveryCommand: string | null;
  eligible: boolean;
  selectable: boolean;
  logicalBytes: number;
  reclaimableBytes: number;
  externalLinkBytes: number;
  fileCount: number;
  lastActivityMs: number | null;
  protectionReason: string | null;
}

export interface DiskCleanupScan {
  planId: string;
  mode: 'quick' | 'deep';
  items: DiskCleanupItem[];
  totals: {
    itemCount: number;
    eligibleCount: number;
    logicalBytes: number;
    reclaimableBytes: number;
    fileCount: number;
  };
  skippedReparsePoints: number;
  skippedProtected: number;
  truncated: boolean;
}

export interface DiskCleanupExecutionResult {
  id: string;
  path: string | null;
  status: string;
  reason: string | null;
  itemBytes: number;
  quotaBytes: number | null;
}

export interface DiskCleanupExecutionTotals {
  requested: number;
  deleted: number;
  trashed: number;
  rejected: number;
  partial: number;
  requiresDirectConfirm: number;
  bytesFreed: number;
  bytesTrashed: number;
}

export interface DiskCleanupExecution {
  ok: boolean;
  status: string;
  planId: string | null;
  reason: string | null;
  itemBytes: number;
  quotaBytes: number | null;
  results: DiskCleanupExecutionResult[];
  totals: DiskCleanupExecutionTotals;
}

export interface DirectConfirm {
  itemIds: string[];
  itemBytes: number;
  quotaBytes: number | null;
}

export function formatBytes(bytes: number): string {
  const value = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  if (value < 1024) return `${value} B`;
  const units = ['KB', 'MB', 'GB', 'TB', 'PB'];
  let scaled = value;
  let unit = -1;
  do {
    scaled /= 1024;
    unit += 1;
  } while (scaled >= 1024 && unit < units.length - 1);
  return `${scaled >= 100 ? scaled.toFixed(0) : scaled.toFixed(1)} ${units[unit]}`;
}

function toFinite(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function toNullableNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function toText(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function normalizeTier(value: unknown): DiskCleanupTier {
  // 未知层级按最保守的禁区处理，绝不把未识别项放进可勾选区。
  return value === 'safe-cache' || value === 'dormant-dev' ? value : 'protected';
}

function normalizeItem(raw: unknown, index: number): DiskCleanupItem | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const path = toText(obj.path);
  if (!path) return null;
  const id = toText(obj.id) ?? `${path}:${index}`;
  const tier = obj.isReparse === true || toText(obj.protectionReason) || path.toLowerCase().split(/[\\/]/).includes('.git')
    ? 'protected'
    : normalizeTier(obj.tier);
  return {
    id,
    path,
    name: toText(obj.name) ?? path,
    tier,
    reason: toText(obj.reason),
    recoveryCommand: toText(obj.recoveryCommand),
    eligible: obj.eligible === true && tier !== 'protected',
    selectable: toText(obj.id) !== null && obj.selectable === true && obj.eligible === true && tier !== 'protected',
    logicalBytes: toFinite(obj.logicalBytes),
    reclaimableBytes: toFinite(obj.reclaimableBytes),
    externalLinkBytes: toFinite(obj.externalLinkBytes),
    fileCount: toFinite(obj.fileCount),
    lastActivityMs: toNullableNumber(obj.lastActivityMs),
    protectionReason: toText(obj.protectionReason) ?? toText(obj.reason),
  };
}

export function parseDiskScan(raw: unknown): DiskCleanupScan | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const planId = toText(obj.planId);
  if (obj.ok !== true || !planId || !Array.isArray(obj.items)) return null;
  const items: DiskCleanupItem[] = [];
  for (let index = 0; index < obj.items.length; index += 1) {
    const item = normalizeItem(obj.items[index], index);
    if (!item) return null;
    items.push(item);
  }
  if (new Set(items.map((item) => item.id)).size !== items.length) return null;
  const eligible = items.filter((item) => item.tier !== 'protected' && item.eligible);
  const totalsRaw = obj.totals && typeof obj.totals === 'object' && !Array.isArray(obj.totals)
    ? (obj.totals as Record<string, unknown>)
    : {};
  return {
    planId,
    mode: obj.mode === 'deep' ? 'deep' : 'quick',
    items,
    totals: {
      itemCount: toFinite(totalsRaw.itemCount) || items.length,
      eligibleCount: toFinite(totalsRaw.eligibleCount) || eligible.length,
      logicalBytes: toFinite(totalsRaw.logicalBytes) || eligible.reduce((sum, item) => sum + item.logicalBytes, 0),
      reclaimableBytes: toFinite(totalsRaw.reclaimableBytes) || eligible.reduce((sum, item) => sum + item.reclaimableBytes, 0),
      fileCount: toFinite(totalsRaw.fileCount),
    },
    skippedReparsePoints: toFinite(obj.skippedReparsePoints),
    skippedProtected: toFinite(obj.skippedProtected),
    truncated: obj.truncated === true,
  };
}

function parseExecutionResult(raw: unknown): DiskCleanupExecutionResult | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const id = toText(obj.id);
  const status = toText(obj.status);
  if (!id || !status || !['trashed', 'deleted', 'rejected', 'error', 'partial', 'requires-direct-confirm'].includes(status)) return null;
  return {
    id,
    path: toText(obj.path),
    status,
    reason: toText(obj.reason),
    itemBytes: toFinite(obj.itemBytes),
    quotaBytes: toNullableNumber(obj.quotaBytes),
  };
}

export function parseDiskExecution(raw: unknown): DiskCleanupExecution | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const status = toText(obj.status);
  const planId = toText(obj.planId);
  if (typeof obj.ok !== 'boolean' || !status || !planId || !Array.isArray(obj.results)) return null;
  const results = obj.results.map(parseExecutionResult);
  if (results.some((result) => result === null)) return null;
  const totalsRaw = obj.totals && typeof obj.totals === 'object' && !Array.isArray(obj.totals)
    ? (obj.totals as Record<string, unknown>)
    : {};
  return {
    ok: obj.ok,
    status,
    planId,
    reason: toText(obj.reason),
    itemBytes: toFinite(obj.itemBytes),
    quotaBytes: toNullableNumber(obj.quotaBytes),
    results: results.filter((result) => result !== null),
    totals: {
      requested: toFinite(totalsRaw.requested),
      deleted: toFinite(totalsRaw.deleted),
      trashed: toFinite(totalsRaw.trashed),
      rejected: toFinite(totalsRaw.rejected),
      partial: toFinite(totalsRaw.partial),
      requiresDirectConfirm: toFinite(totalsRaw.requiresDirectConfirm),
      bytesFreed: toFinite(totalsRaw.bytesFreed),
      bytesTrashed: toFinite(totalsRaw.bytesTrashed),
    },
  };
}

const REASON_KEYS = {
  'cache-dir': 'workbench.diskCleanupReasonCacheDir',
  'temporary-dir': 'workbench.diskCleanupReasonTemporaryDir',
  'build-output': 'workbench.diskCleanupReasonBuildOutput',
  'test-coverage': 'workbench.diskCleanupReasonTestCoverage',
  'turbo-cache': 'workbench.diskCleanupReasonTurboCache',
  'next-cache': 'workbench.diskCleanupReasonNextCache',
  'vite-cache': 'workbench.diskCleanupReasonViteCache',
  'npm-cache': 'workbench.diskCleanupReasonNpmCache',
  'pnpm-cache': 'workbench.diskCleanupReasonPnpmCache',
  'yarn-cache': 'workbench.diskCleanupReasonYarnCache',
  'pip-cache': 'workbench.diskCleanupReasonPipCache',
  'uv-cache': 'workbench.diskCleanupReasonUvCache',
  'conda-cache': 'workbench.diskCleanupReasonCondaCache',
  'electron-cache': 'workbench.diskCleanupReasonElectronCache',
  'electron-builder-cache': 'workbench.diskCleanupReasonElectronBuilderCache',
  'stale-temp': 'workbench.diskCleanupReasonStaleTemp',
  'node-modules': 'workbench.diskCleanupReasonNodeModules',
  'cargo-target': 'workbench.diskCleanupReasonCargoTarget',
  'python-venv': 'workbench.diskCleanupReasonPythonVenv',
  'gradle-cache': 'workbench.diskCleanupReasonGradleCache',
  'maven-cache': 'workbench.diskCleanupReasonMavenCache',
  'old-installer': 'workbench.diskCleanupReasonOldInstaller',
  'not-yet-dormant': 'workbench.diskCleanupReasonNotYetDormant',
  'app-data': 'workbench.diskCleanupReasonAppData',
  'storage-root': 'workbench.diskCleanupReasonStorageRoot',
  'protected-root': 'workbench.diskCleanupReasonProtectedRoot',
  'drive-root': 'workbench.diskCleanupReasonDriveRoot',
  'system-root': 'workbench.diskCleanupReasonSystemRoot',
  'user-profile-root': 'workbench.diskCleanupReasonUserProfileRoot',
  'user-profile-secret': 'workbench.diskCleanupReasonUserProfileSecret',
  'secret-file': 'workbench.diskCleanupReasonSecretFile',
  'git-metadata': 'workbench.diskCleanupReasonGitMetadata',
  'invalid-path': 'workbench.diskCleanupReasonInvalidPath',
  'unsafe-contents': 'workbench.diskCleanupReasonUnsafeContents',
  protected: 'workbench.diskCleanupReasonProtected',
} as const satisfies Record<string, TranslationKey>;

export function reasonLabel(reason: string | null): string | null {
  if (!reason) return null;
  return Object.hasOwn(REASON_KEYS, reason)
    ? t(REASON_KEYS[reason as keyof typeof REASON_KEYS])
    : reason;
}

export function tierLabel(tier: DiskCleanupTier): string {
  if (tier === 'safe-cache') return t('workbench.diskCleanupTierSafeCache');
  if (tier === 'dormant-dev') return t('workbench.diskCleanupTierDormant');
  return t('workbench.diskCleanupTierProtected');
}

export function isSelectableItem(item: DiskCleanupItem): boolean {
  return item.selectable && item.tier !== 'protected';
}

export function ageLabel(lastActivityMs: number | null): string {
  if (lastActivityMs === null || !Number.isFinite(lastActivityMs)) {
    return t('workbench.diskCleanupAgeUnknown');
  }
  const days = Math.max(0, Math.floor((Date.now() - lastActivityMs) / DAY_MS));
  return t('workbench.diskCleanupAgeDays', { days });
}

export function buildAiPrompt(scan: DiskCleanupScan, selected: DiskCleanupItem[]): string {
  const lines = [
    t('workbench.diskCleanupAiPromptTitle'),
    t('workbench.diskCleanupAiPromptIntro'),
    t('workbench.diskCleanupAiPromptSummary', {
      mode: scan.mode === 'deep' ? t('workbench.diskCleanupModeDeep') : t('workbench.diskCleanupModeQuick'),
      planId: scan.planId,
      eligible: scan.totals.eligibleCount,
      reclaimable: formatBytes(scan.totals.reclaimableBytes),
      logical: formatBytes(scan.totals.logicalBytes),
      skipped: scan.skippedReparsePoints,
    }),
    t('workbench.diskCleanupAiPromptSelected', {
      count: selected.length,
      bytes: formatBytes(selected.reduce((sum, item) => sum + item.reclaimableBytes, 0)),
    }),
  ];
  const groups = [
    ['safe-cache', 'workbench.diskCleanupAiPromptSafeCache'],
    ['dormant-dev', 'workbench.diskCleanupAiPromptDormant'],
  ] as const;
  for (const [tier, headingKey] of groups) {
    const items = scan.items.filter((item) => item.tier === tier);
    if (items.length === 0) continue;
    lines.push('', t(headingKey));
    for (const item of items.slice(0, AI_PROMPT_ITEM_LIMIT)) {
      lines.push(item.tier === 'dormant-dev'
        ? t('workbench.diskCleanupAiPromptDormantItem', {
            path: item.path,
            size: formatBytes(item.reclaimableBytes),
            reason: reasonLabel(item.reason) ?? '—',
            age: ageLabel(item.lastActivityMs),
            command: item.recoveryCommand ?? '—',
          })
        : t('workbench.diskCleanupAiPromptItem', {
            path: item.path,
            size: formatBytes(item.reclaimableBytes),
            reason: reasonLabel(item.reason) ?? '—',
          }));
    }
    if (items.length > AI_PROMPT_ITEM_LIMIT) {
      lines.push(t('workbench.diskCleanupAiPromptMoreItems', { count: items.length - AI_PROMPT_ITEM_LIMIT }));
    }
  }
  const protectedItems = scan.items.filter((item) => item.tier === 'protected');
  if (protectedItems.length > 0) {
    lines.push('', t('workbench.diskCleanupAiPromptProtected'));
    for (const item of protectedItems.slice(0, AI_PROMPT_ITEM_LIMIT)) {
      lines.push(t('workbench.diskCleanupAiPromptProtectedItem', {
        path: item.path,
        reason: reasonLabel(item.protectionReason ?? item.reason) ?? '—',
      }));
    }
  }
  return lines.join('\n');
}

export function collectDirectConfirm(execution: DiskCleanupExecution): DirectConfirm | null {
  const direct = execution.results.filter((result) => result.status === 'requires-direct-confirm');
  if (direct.length > 0) {
    return {
      itemIds: direct.map((result) => result.id),
      itemBytes: direct.reduce((sum, result) => sum + result.itemBytes, 0),
      quotaBytes: direct.length === 1 ? direct[0]?.quotaBytes ?? null : null,
    };
  }
  return null;
}

export function combineTotals(
  previous: DiskCleanupExecutionTotals | null,
  next: DiskCleanupExecutionTotals,
): DiskCleanupExecutionTotals {
  if (!previous) return next;
  return {
    requested: previous.requested + next.requested,
    deleted: previous.deleted + next.deleted,
    trashed: previous.trashed + next.trashed,
    rejected: previous.rejected + next.rejected,
    partial: previous.partial + next.partial,
    requiresDirectConfirm: next.requiresDirectConfirm,
    bytesFreed: previous.bytesFreed + next.bytesFreed,
    bytesTrashed: previous.bytesTrashed + next.bytesTrashed,
  };
}

export function hasOutcome(totals: DiskCleanupExecutionTotals): boolean {
  return totals.trashed > 0 || totals.deleted > 0 || totals.rejected > 0 || totals.partial > 0;
}
