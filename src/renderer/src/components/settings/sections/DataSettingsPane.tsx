import { useI18n } from '@renderer/i18n';
import { useState } from 'react';
import { FolderOpen } from 'lucide-react';
import type { AppSettings, DesktopAppInfo } from '@renderer/types/bridge';
import {
  clearUsageData,
  getBridgeOrNull,
  pruneUsageRetention,
} from '@renderer/services/host-bridge';
import { Button } from '@renderer/components/ui/Button';
import { SelectMenu } from '@renderer/components/ui/SelectMenu';
import { PaneSwitch } from '@renderer/components/settings/PaneSwitch';
import { maskPath } from '@renderer/components/settings/usage/privacy-mask';
import { DataDirMigrationCard } from './DataDirMigrationCard';
import { type SettingsUpdater } from '../utils/settings-prefs';

const DATA_SOURCE_LABELS = {
  env: 'settings.a.data.sourceEnv',
  'local-config': 'settings.a.data.sourceLocalConfig',
  'platform-default': 'settings.a.data.sourcePlatformDefault',
  'test-isolated': 'settings.a.data.sourceTestIsolated',
} as const satisfies Record<DesktopAppInfo['dataDirSource'], string>;

const USAGE_RETENTION_OPTIONS = [30, 90, 365, null] as const;

interface DataSettingsProps {
  visible: boolean;
  settings: AppSettings;
  settingsError?: unknown;
  appInfo: DesktopAppInfo | null;
  newSessionDraft?: string;
  updateSettingsLatest: SettingsUpdater;
}

export function DataSettingsPane({
  visible, settings, settingsError, appInfo, newSessionDraft, updateSettingsLatest,
}: DataSettingsProps) {
  const { t } = useI18n();

  const [workspaceDirError, setWorkspaceDirError] = useState<string | null>(null);
  const [usageNotice, setUsageNotice] = useState<string | null>(null);
  const [usageBusy, setUsageBusy] = useState<'prune' | 'clear' | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);

  if (!visible) return null;
  return (
    <section className="space-y-5">
      <div>
        <h2 className="m-0 text-[length:var(--fs-lg)] font-semibold">{t('settings.a.nav.data')}</h2>
      </div>

      <div className="p-4 rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/55 space-y-2.5 text-[length:var(--fs-sm)]">
        <div className="flex justify-between gap-4">
          <span className="text-[var(--text-secondary)]">{t('settings.a.data.version')}</span>
          <span className="font-[family-name:var(--font-mono)]">
            {appInfo?.version || '—'}
          </span>
        </div>
        {appInfo?.isTestMode ? (
          <div className="flex justify-between gap-4">
            <span className="text-[var(--text-secondary)]">{t('settings.a.data.runMode')}</span>
            <span>{t('settings.a.data.testMode')}</span>
          </div>
        ) : null}
        <div className="flex justify-between gap-4">
          <span className="text-[var(--text-secondary)]">{t('settings.a.data.dataPath')}</span>
          <span className="font-[family-name:var(--font-mono)] text-right break-all">
            {maskPath(appInfo?.dataDir, settings.privacyMaskEnabled) || '—'}
          </span>
        </div>
        {appInfo?.isTestMode ? (
          <div className="flex justify-between gap-4">
            <span className="text-[var(--text-secondary)]">{t('settings.a.data.dataSource')}</span>
            <span className="font-[family-name:var(--font-mono)]">
              {DATA_SOURCE_LABELS[appInfo.dataDirSource] ? t(DATA_SOURCE_LABELS[appInfo.dataDirSource]) : '—'}
            </span>
          </div>
        ) : null}
        {appInfo?.versions ? (
          <div className="flex justify-between gap-4">
            <span className="text-[var(--text-secondary)]">{t('settings.a.data.runtime')}</span>
            <span className="font-[family-name:var(--font-mono)] text-right">
              Electron {appInfo.versions.electron || '—'} · Node {appInfo.versions.node}
            </span>
          </div>
        ) : null}
        {appInfo?.credentialBoundaryNote ? (
          <div className="pt-2 border-t border-[var(--border-hairline)] text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
            {t('settings.a.data.credentialEncryption')}
          </div>
        ) : null}
        {appInfo?.commandAvailability ? (
          <div className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
            {appInfo.commandAvailability.available && !appInfo.commandAvailability.isolated
              ? t('settings.a.data.commandPermissions')
              : appInfo.commandAvailability.reason}
          </div>
        ) : null}
      </div>

      <div className="p-4 rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/55 space-y-2.5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <div className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
              {t('settings.a.data.defaultWorkspace')}
            </div>
            <div className="mt-1 font-[family-name:var(--font-mono)] text-[length:var(--fs-xs)] text-[var(--text-secondary)] break-all">
              {maskPath(settings.defaultWorkspaceDir || appInfo?.defaultWorkspaceDir, settings.privacyMaskEnabled)
                || t('settings.a.data.unset')}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="secondary"
              leftIcon={<FolderOpen className="icon-14" aria-hidden="true" />}
              onClick={() => {
                const bridge = getBridgeOrNull();
                if (!bridge?.pickDirectory) return;
                setWorkspaceDirError(null);
                void bridge
                  .pickDirectory({ title: t('settings.a.data.pickWorkspace') })
                  .then(async (picked) => {
                    if (picked.canceled || !picked.path) return;
                    const directory = picked.path;
                    const ok = await updateSettingsLatest((current) => ({
                      ...current,
                      defaultWorkspaceDir: directory,
                    }));
                    if (ok) {
                      setWorkspaceDirError(null);
                    } else {
                      setWorkspaceDirError(
                        settingsError instanceof Error
                          ? settingsError.message
                          : typeof settingsError === 'string' && settingsError.trim()
                            ? settingsError
                            : t('settings.a.data.saveWorkspaceFailed'),
                      );
                    }
                  })
                  .catch((err: unknown) => {
                    setWorkspaceDirError(
                      err instanceof Error ? err.message : String(err),
                    );
                  });
              }}
            >
              {t('settings.a.data.chooseFolder')}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={!settings.defaultWorkspaceDir}
              onClick={() => {
                setWorkspaceDirError(null);
                void updateSettingsLatest((current) => ({
                  ...current,
                  defaultWorkspaceDir: null,
                }))
                  .then((ok) => {
                    if (!ok) setWorkspaceDirError(t('settings.a.data.resetWorkspaceFailed'));
                  })
                  .catch((err: unknown) => {
                    setWorkspaceDirError(
                      err instanceof Error ? err.message : String(err),
                    );
                  });
              }}
            >
              {t('settings.a.resetDefault')}
            </Button>
          </div>
        </div>
        {workspaceDirError ? (
          <div className="text-[length:var(--fs-xs)] text-[var(--status-danger)]">
            {workspaceDirError}
          </div>
        ) : null}
      </div>

      <div className="p-4 rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/55 space-y-2">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <div className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
              {t('settings.a.data.privacyTitle')}
            </div>
            <div className="mt-1 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
              {t('settings.a.data.privacyDesc')}
            </div>
          </div>
          <PaneSwitch
            label={t('settings.a.data.privacyTitle')}
            checked={settings.privacyMaskEnabled}
            onToggle={() => {
              void updateSettingsLatest((current) => ({
                ...current,
                privacyMaskEnabled: !current.privacyMaskEnabled,
              }));
            }}
          />
        </div>
      </div>

      <div className="p-4 rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/55 space-y-2">
        <div className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
          {t('settings.a.data.retentionTitle')}
        </div>
        <div className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
          {t('settings.a.data.retentionDesc')}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <SelectMenu
            ariaLabel={t('settings.a.data.retentionTitle')}
            value={String(settings.usageRetentionDays ?? 'forever')}
            options={USAGE_RETENTION_OPTIONS.map((days) => ({
              value: String(days ?? 'forever'),
              label: t(`settings.a.data.retention.${days ?? 'forever'}`),
            }))}
            onValueChange={(value) => {
              const next = USAGE_RETENTION_OPTIONS.find((days) => String(days ?? 'forever') === value);
              if (next === undefined) return;
              setUsageNotice(null);
              void updateSettingsLatest((current) => ({
                ...current,
                usageRetentionDays: next,
              }));
            }}
          />
          <Button
            size="sm"
            variant="secondary"
            loading={usageBusy === 'prune'}
            disabled={usageBusy !== null || settings.usageRetentionDays === null}
            onClick={() => {
              if (!settings.usageRetentionDays) return;
              setUsageBusy('prune');
              setUsageNotice(null);
              void pruneUsageRetention({ retentionDays: settings.usageRetentionDays })
                .then((result) => {
                  if (!result) {
                    setUsageNotice(t('settings.a.data.usageActionFailed'));
                  } else if (result.unsupportedInMemory) {
                    setUsageNotice(t('settings.a.data.usageUnsupported'));
                  } else if (result.deletedCount > 0) {
                    setUsageNotice(t('settings.a.data.pruneDone', { count: result.deletedCount }));
                  } else {
                    setUsageNotice(t('settings.a.data.pruneNothing'));
                  }
                })
                .catch(() => setUsageNotice(t('settings.a.data.usageActionFailed')))
                .finally(() => setUsageBusy(null));
            }}
          >
            {t('settings.a.data.prune')}
          </Button>
          <Button
            size="sm"
            variant="ghost-danger"
            loading={usageBusy === 'clear'}
            disabled={usageBusy !== null}
            onClick={() => {
              setUsageNotice(null);
              setConfirmClear(true);
            }}
          >
            {t('settings.a.data.clearAll')}
          </Button>
        </div>

        {confirmClear ? (
          <div
            role="alertdialog"
            aria-label={t('settings.a.data.clearConfirmTitle')}
            className="space-y-2 rounded-[var(--radius-tag)] border border-[var(--status-danger)]/45 bg-[var(--bg-island)] p-2.5"
          >
            <div className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
              {t('settings.a.data.clearConfirmTitle')}
            </div>
            <div className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
              {t('settings.a.data.clearConfirmDesc')}
            </div>
            <div className="flex items-center gap-2">
              <Button
                size="sm"
                variant="danger"
                loading={usageBusy === 'clear'}
                onClick={() => {
                  setUsageBusy('clear');
                  void clearUsageData()
                    .then((result) => {
                      if (!result) {
                        setUsageNotice(t('settings.a.data.usageActionFailed'));
                      } else if (result.unsupportedInMemory) {
                        setUsageNotice(t('settings.a.data.usageUnsupported'));
                      } else {
                        setUsageNotice(t('settings.a.data.clearDone', { count: result.deletedCount }));
                      }
                    })
                    .catch(() => setUsageNotice(t('settings.a.data.usageActionFailed')))
                    .finally(() => {
                      setUsageBusy(null);
                      setConfirmClear(false);
                    });
                }}
              >
                {t('settings.a.data.clearConfirm')}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={usageBusy === 'clear'}
                onClick={() => setConfirmClear(false)}
              >
                {t('settings.a.data.cancel')}
              </Button>
            </div>
          </div>
        ) : null}

        {usageNotice ? (
          <div role="status" className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
            {usageNotice}
          </div>
        ) : null}
      </div>

      <DataDirMigrationCard appInfo={appInfo} newSessionDraft={newSessionDraft} />
    </section>
  );
}
