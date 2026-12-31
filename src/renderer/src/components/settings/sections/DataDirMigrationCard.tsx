import { useI18n } from '@renderer/i18n';
import { t } from '@shared/i18n/index.js';
import React, { useRef, useState } from 'react';
import { FolderOpen, ShieldCheck } from 'lucide-react';
import type { DesktopAppInfo } from '@renderer/types/bridge';
import type { DataDirMigrationPreview, DataDirMigrationResult } from '@shared/desktop';
import {
  getBridgeOrNull,
  migrateDataDir as migrateDataDirViaBridge,
} from '@renderer/services/host-bridge';
import { formatBytes } from '@renderer/utils/format';
import { Button } from '@renderer/components/ui/Button';
import { ModalDialog } from '@renderer/components/ui/Dialog';

export interface DataDirMigrationCardProps {
  /** 仅在需要时展示数据目录信息；路径本身由「数据与目录」事实卡承载，本卡不重复显示。 */
  appInfo: DesktopAppInfo | null;
  newSessionDraft?: string;
  initialTargetDir?: string;
  initialPreview?: DataDirMigrationPreview | null;
  initialResult?: DataDirMigrationResult | null;
  initialError?: string | null;
}

export async function runDataDirMigrationPreview(
  targetDir: string,
): Promise<DataDirMigrationPreview> {
  const trimmed = targetDir.trim();
  if (!trimmed) {
    throw new Error(t('settings.a.migration.targetRequired'));
  }
  const bridge = getBridgeOrNull();
  if (!bridge?.previewDataDirMigration) {
    throw new Error(t('settings.a.migration.previewUnsupported'));
  }
  return bridge.previewDataDirMigration({ targetDir: trimmed });
}

export async function executeDataDirMigration(
  targetDir: string,
  newSessionDraft?: string,
): Promise<DataDirMigrationResult> {
  return migrateDataDirViaBridge(targetDir, newSessionDraft);
}

export const DataDirMigrationCard: React.FC<DataDirMigrationCardProps> = ({
  newSessionDraft,
  initialTargetDir = '',
  initialPreview = null,
  initialResult = null,
  initialError = null,
}) => {
  const { t } = useI18n();
  const [targetDir, setTargetDir] = useState<string>(initialTargetDir);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [migrating, setMigrating] = useState(false);
  const [preview, setPreview] = useState<DataDirMigrationPreview | null>(initialPreview);
  const [result, setResult] = useState<DataDirMigrationResult | null>(initialResult);
  const [error, setError] = useState<string | null>(initialError);
  const [relaunching, setRelaunching] = useState(false);
  const previewButtonRef = useRef<HTMLButtonElement>(null);

  const handlePickTargetDir = async () => {
    const bridge = getBridgeOrNull();
    if (!bridge?.pickDirectory) return;
    setError(null);
    try {
      const picked = await bridge.pickDirectory({ title: t('settings.a.migration.pickTitle') });
      if (!picked.canceled && picked.path) {
        setTargetDir(picked.path);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handlePreview = async () => {
    setPreviewLoading(true);
    setError(null);
    try {
      const nextPreview = await runDataDirMigrationPreview(targetDir);
      setPreview(nextPreview);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPreviewLoading(false);
    }
  };

  const handleConfirmMigrate = async () => {
    if (!preview?.canMigrate) return;
    setMigrating(true);
    setError(null);
    try {
      const nextResult = await executeDataDirMigration(preview.targetDataDir, newSessionDraft);
      setResult(nextResult);
      setPreview(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setMigrating(false);
    }
  };

  const handleRelaunch = async () => {
    const bridge = getBridgeOrNull();
    if (!bridge?.relaunchApp) return;
    setRelaunching(true);
    setError(null);
    try {
      const res = await bridge.relaunchApp();
      if (!res.relaunched && res.message) {
        setError(res.message);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRelaunching(false);
    }
  };

  return (
    <div className="p-4 rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/55 space-y-3">
      <div>
        <div className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
          {t('settings.a.migration.heading')}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <input
          type="text"
          value={targetDir}
          onChange={(e) => setTargetDir(e.target.value)}
          placeholder={t('settings.a.migration.pathPlaceholder')}
          aria-label={t('settings.a.migration.pathLabel')}
          className="flex-1 min-w-[220px] px-3 py-1.5 rounded-[var(--radius-control)] bg-[var(--bg-elevated)] border border-[var(--border-hairline)] font-[family-name:var(--font-mono)] text-[length:var(--fs-xs)] text-[var(--text-primary)] focus:border-[var(--border-strong)] focus:outline-none"
        />
        <Button
          size="sm"
          variant="ghost"
          leftIcon={<FolderOpen className="icon-14" aria-hidden="true" />}
          onClick={() => void handlePickTargetDir()}
          disabled={previewLoading || migrating}
        >
          {t('settings.a.data.chooseFolder')}
        </Button>
        <Button
          ref={previewButtonRef}
          size="sm"
          variant="primary"
          onClick={() => void handlePreview()}
          loading={previewLoading}
          disabled={!targetDir.trim() || migrating}
        >
          {t('settings.a.migration.checkAndMove')}
        </Button>
      </div>

      {error ? (
        <div className="text-[length:var(--fs-xs)] text-[var(--status-danger)]">{error}</div>
      ) : null}

      {result ? (
        <div className="p-3 rounded-[var(--radius-control)] border border-[var(--status-auto)]/35 bg-[var(--status-auto)]/8 space-y-2 text-[length:var(--fs-xs)]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-semibold text-[var(--text-primary)]">
              {t('settings.a.migration.finished')}
            </span>
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[var(--status-auto)]/15 text-[var(--status-auto)] font-medium">
              <ShieldCheck className="icon-14" aria-hidden="true" />
              {result.dbVerified ? t('settings.a.migration.verified') : t('settings.a.migration.copied')}
            </span>
          </div>
          <div className="space-y-1 text-[var(--text-secondary)]">
            <div>
              {t('settings.a.migration.copySummary', { count: result.copiedFileCount, size: formatBytes(result.copiedBytes) })}{' '}
              <span className="font-[family-name:var(--font-mono)] break-all">
                {result.targetDataDir}
              </span>
            </div>
            {result.dbSha256 ? (
              <details className="text-[var(--text-muted)]">
                <summary className="cursor-pointer">{t('settings.a.migration.details')}</summary>
                <div className="mt-1 break-all font-[family-name:var(--font-mono)]">
                  SHA-256 {result.dbSha256}
                </div>
              </details>
            ) : null}
            <div>
              {t('settings.a.migration.backup')}
              <span className="font-[family-name:var(--font-mono)] break-all">
                {result.previousDataDir}
              </span>
            </div>
          </div>
          {result.warnings.length > 0 ? (
            <ul className="m-0 pl-4 text-[var(--text-muted)] space-y-0.5">
              {result.warnings.map((w, i) => (
                <li key={i}>{w}</li>
              ))}
            </ul>
          ) : null}
          <div className="pt-1">
            <Button
              size="sm"
              variant="primary"
              onClick={() => void handleRelaunch()}
              loading={relaunching}
            >
              {t('settings.a.migration.restart')}
            </Button>
          </div>
        </div>
      ) : null}

      <ModalDialog
        open={preview !== null}
        onOpenChange={(isOpen) => {
          if (!isOpen && !migrating) {
            setPreview(null);
            setError(null);
          }
        }}
        title={t('settings.a.migration.preflight')}
        description={t('settings.a.migration.preflightHint')}
        maxWidthClass="max-w-[540px]"
        getReturnFocus={() => previewButtonRef.current}
        footer={
          <>
            <Button
              variant="ghost"
              onClick={() => {
                setPreview(null);
                setError(null);
              }}
              disabled={migrating}
            >
              {t('settings.a.cancel')}
            </Button>
            <Button
              variant="primary"
              disabled={!preview?.canMigrate || migrating}
              loading={migrating}
              onClick={() => void handleConfirmMigrate()}
            >
              {t('settings.a.migration.confirm')}
            </Button>
          </>
        }
      >
        {preview ? (
          <div className="space-y-3 text-[length:var(--fs-xs)]">
            <div className="p-3 rounded-[var(--radius-control)] bg-[var(--bg-subtle)] border border-[var(--border-hairline)] space-y-1.5">
              <div className="flex justify-between gap-3">
                <span className="text-[var(--text-secondary)] shrink-0">{t('settings.a.migration.current')}</span>
                <span className="font-[family-name:var(--font-mono)] text-right break-all">
                  {preview.currentDataDir}
                </span>
              </div>
              <div className="flex justify-between gap-3">
                <span className="text-[var(--text-secondary)] shrink-0">{t('settings.a.migration.target')}</span>
                <span className="font-[family-name:var(--font-mono)] text-right break-all">
                  {preview.targetDataDir}
                </span>
              </div>
              <div className="flex justify-between gap-3">
                <span className="text-[var(--text-secondary)] shrink-0">{t('settings.a.migration.size')}</span>
                <span className="font-[family-name:var(--font-mono)]">
                  {t('settings.a.migration.sizeSummary', { count: preview.fileCount, size: formatBytes(preview.totalBytes) })}
                </span>
              </div>
            </div>

            {!preview.canMigrate && preview.blockedReasons.length > 0 ? (
              <div className="p-3 rounded-[var(--radius-control)] border border-[var(--status-danger)]/45 bg-[var(--status-danger)]/10 text-[var(--status-danger)] space-y-1">
                <div className="font-semibold">{t('settings.a.migration.blocked')}</div>
                <ul className="m-0 pl-4 space-y-0.5">
                  {preview.blockedReasons.map((reason, idx) => (
                    <li key={idx}>{reason}</li>
                  ))}
                </ul>
              </div>
            ) : null}

            {preview.warnings.length > 0 ? (
              <div className="p-3 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/70 text-[var(--text-secondary)] space-y-1">
                <div className="font-medium text-[var(--text-primary)]">{t('settings.a.migration.notes')}</div>
                <ul className="m-0 pl-4 space-y-0.5">
                  {preview.warnings.map((w, idx) => (
                    <li key={idx}>{w}</li>
                  ))}
                </ul>
              </div>
            ) : null}

            {error ? (
              <div className="p-3 rounded-[var(--radius-control)] border border-[var(--status-danger)]/45 bg-[var(--status-danger)]/10 text-[var(--status-danger)] break-words">
                {error}
              </div>
            ) : null}
          </div>
        ) : null}
      </ModalDialog>
    </div>
  );
};
