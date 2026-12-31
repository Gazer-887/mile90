/**
 * Startup usage-retention pruning (batch 6 A2).
 *
 * Runs outside the boot path: retention deletes can scan a large usage table,
 * and startup latency is user-visible. Failures are intentionally swallowed —
 * a missing prune is a storage-hygiene miss, never a reason to refuse boot.
 */
import type { AppSettings } from '../../shared/desktop.js';
import type { StorageMeta } from '../../core/ports.js';
import { pruneUsageRetention, type UsageRetentionResult } from '../../core/analytics/usage-db.js';
import { t } from '../../shared/i18n/index.js';
import { assertDataDirWritableForRuntime, type HostDataLayout } from '../data-dir.js';

export function assertUsageDataWritable(layout: HostDataLayout): void {
  assertDataDirWritableForRuntime(
    layout.baseDataDir,
    t('errors.desktop.usageRetention'),
    layout.source === 'local-config' ? {
      localConfigPath: layout.localConfigPath,
      expectedLocalConfigIdentity: layout.localConfigIdentity,
      requireLocalConfigMatch: true,
    } : undefined,
  );
}

export interface UsageRetentionStorage {
  getStorageMeta(): StorageMeta;
}

export function runStartupUsageRetention(
  storage: UsageRetentionStorage,
  getSettings: () => Pick<AppSettings, 'usageRetentionDays'>,
  layout?: HostDataLayout,
): UsageRetentionResult | null {
  try {
    const retentionDays = getSettings().usageRetentionDays;
    if (!retentionDays) return null;
    if (layout) assertUsageDataWritable(layout);
    const meta = storage.getStorageMeta();
    return pruneUsageRetention(meta.dbPath, retentionDays);
  } catch {
    return null;
  }
}

export function scheduleStartupUsageRetention(
  storage: UsageRetentionStorage,
  getSettings: () => Pick<AppSettings, 'usageRetentionDays'>,
  layout: HostDataLayout,
): void {
  const timer = setTimeout(() => {
    runStartupUsageRetention(storage, getSettings, layout);
  }, 0);
  (timer as unknown as { unref?: () => void }).unref?.();
}
