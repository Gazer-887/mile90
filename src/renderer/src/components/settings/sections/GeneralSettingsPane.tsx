import { useEffect, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import type { AppSettings, DesktopAppInfo, DesktopShellId } from '@renderer/types/bridge';
import type { AppUpdateStatus } from '@shared/desktop';
import { resolveStepAutoCollapse } from '@shared/desktop';
import { detectAvailableShells, getBridgeOrNull } from '@renderer/services/host-bridge';
import { useI18n } from '@renderer/i18n';
import { Button } from '@renderer/components/ui/Button';
import { ModalDialog } from '@renderer/components/ui/Dialog';
import { DropdownItem, DropdownMenu } from '@renderer/components/ui/DropdownMenu';
import { SelectMenu } from '@renderer/components/ui/SelectMenu';
import { PaneSwitch } from '@renderer/components/settings/PaneSwitch';
import { type SettingsUpdater } from '../utils/settings-prefs';
import { SystemSettingsCards } from './SystemSettingsCards';

const SHELL_LABEL: Record<DesktopShellId, string> = {
  powershell: 'PowerShell',
  'git-bash': 'Git Bash',
};

const LANGUAGE_OPTIONS = [
  ['auto', 'settings.languageAuto'],
  ['zh-CN', 'settings.languageZhCN'],
  ['en-US', 'settings.languageEnUS'],
] as const satisfies readonly [AppSettings['locale'], string][];

interface GeneralSettingsProps {
  visible: boolean;
  open: boolean;
  settings: AppSettings;
  appInfo: DesktopAppInfo | null;
  updateSettingsLatest: SettingsUpdater;
}

export function GeneralSettingsPane({ visible, open, settings, appInfo, updateSettingsLatest }: GeneralSettingsProps) {
  const { t } = useI18n();
  const [availableShells, setAvailableShells] = useState<DesktopShellId[]>(['powershell']);

  const [updateStatus, setUpdateStatus] = useState<AppUpdateStatus | null>(null);
  const [updateBusy, setUpdateBusy] = useState(false);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const [confirmForceApply, setConfirmForceApply] = useState<{
    activeTaskCount: number;
    message: string;
  } | null>(null);

  useEffect(() => {
    if (!open) return;
    const bridge = getBridgeOrNull();
    let active = true;
    void bridge?.updaterGetStatus?.().then((status) => {
      if (active) setUpdateStatus(status);
    }).catch(() => undefined);
    const unsub = bridge?.onUpdaterStatus?.((status) => {
      if (active) setUpdateStatus(status);
    });
    return () => {
      active = false;
      unsub?.();
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    if (appInfo?.shells && appInfo.shells.length > 0) {
      setAvailableShells(appInfo.shells.map((s) => s.id));
      return;
    }
    let active = true;
    void detectAvailableShells()
      .then((res) => {
        if (active) setAvailableShells(res.shells);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [open, appInfo]);

  if (!visible) return null;
  const languageLabel = t('settings.language');
  const updateInProgress = updateStatus?.state === 'checking' || updateStatus?.state === 'downloading' ||
    updateStatus?.state === 'installing' || updateStatus?.state === 'restart-required';
  const canCancelUpdate = updateStatus?.state === 'downloading' && updateStatus.canCancelDownload !== false &&
    Boolean(getBridgeOrNull()?.updaterCancelDownload);
  const selectedLanguage = LANGUAGE_OPTIONS.find(([locale]) => locale === settings.locale) ?? LANGUAGE_OPTIONS[0];

  return (
    <section className="space-y-6">
      <div>
        <h2 className="m-0 text-[length:var(--fs-lg)] font-semibold">{t('settings.a.nav.general')}</h2>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-island)] px-4 py-3.5">
        <div className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
          {languageLabel}
        </div>
        <SelectMenu
          ariaLabel={languageLabel}
          value={selectedLanguage[0]}
          onValueChange={(value) => {
            const option = LANGUAGE_OPTIONS.find(([locale]) => locale === value);
            if (option) void updateSettingsLatest((current) => ({ ...current, locale: option[0] }));
          }}
          options={LANGUAGE_OPTIONS.map(([locale, key]) => ({ value: locale, label: t(key) }))}
          className="min-w-[130px] max-w-full"
        />
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-island)] px-4 py-3.5">
        <div className="min-w-0 flex-auto basis-48">
          <div className="text-[length:var(--fs-sm)] font-medium">{t('settings.sessionOpenMode')}</div>
          <div className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">{t('settings.sessionOpenHint')}</div>
        </div>
        <SelectMenu
          ariaLabel={t('settings.sessionOpenMode')}
          value={settings.sessionOpenMode ?? 'tabs'}
          onValueChange={(value) => {
            if (value === 'tabs' || value === 'single') {
              void updateSettingsLatest(current => ({ ...current, sessionOpenMode: value }));
            }
          }}
          options={[
            { value: 'tabs', label: t('settings.sessionTabs') },
            { value: 'single', label: t('settings.sessionSingle') },
          ]}
          className="min-w-[150px] max-w-full"
        />
      </div>

      <div className="space-y-2.5">
        <div className="text-[length:var(--fs-xs)] font-medium text-[var(--text-secondary)]">
          {t('settings.a.general.terminal')}
        </div>
        <div className="rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-island)] px-4 py-3.5">
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
            <div className="min-w-0">
              <div className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
                {t('settings.a.general.defaultTerminal')}
              </div>
            </div>
            {availableShells.length > 1 ? (
              <DropdownMenu
                align="end"
                trigger={
                  <button
                    type="button"
                    className="inline-flex items-center justify-between gap-2 min-w-[130px] px-3 py-1.5 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[length:var(--fs-sm)] cursor-pointer hover:border-[var(--border-strong)] shrink-0"
                  >
                    <span>{SHELL_LABEL[settings.defaultShell]}</span>
                    <ChevronDown className="icon-14 text-[var(--text-muted)]" aria-hidden="true" />
                  </button>
                }
              >
                {availableShells.map((sh) => (
                  <DropdownItem
                    key={sh}
                    title={SHELL_LABEL[sh]}
                    selected={settings.defaultShell === sh}
                    onSelect={() =>
                      void updateSettingsLatest((cur) => ({ ...cur, defaultShell: sh }))
                    }
                  />
                ))}
              </DropdownMenu>
            ) : (
              <span className="text-[length:var(--fs-sm)] text-[var(--text-secondary)] shrink-0">
                {SHELL_LABEL[availableShells[0] ?? settings.defaultShell]}
              </span>
            )}
          </div>
        </div>
      </div>

      <div className="space-y-2.5">
        <div className="text-[length:var(--fs-xs)] font-medium text-[var(--text-secondary)]">
          {t('settings.a.general.motion')}
        </div>
        <div className="rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-island)] px-4 py-3.5">
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
            <div className="min-w-0">
              <div className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
                {t('settings.a.general.reduceMotion')}
              </div>
            </div>
            <PaneSwitch
              label={t('settings.a.general.reduceMotion')}
              checked={settings.reducedMotion}
              onToggle={() =>
                void updateSettingsLatest((cur) => ({
                  ...cur,
                  reducedMotion: !cur.reducedMotion,
                }))
              }
            />
          </div>
        </div>
      </div>

      <div className="space-y-2.5">
        <div className="text-[length:var(--fs-xs)] font-medium text-[var(--text-secondary)]">
          {t('settings.a.general.messageStream')}
        </div>
        <div className="rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-island)] px-4 py-3.5">
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
            <div className="min-w-0">
              <div className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
                {t('settings.a.general.showTasks')}
              </div>
            </div>
            <PaneSwitch
              label={t('settings.a.general.showTasks')}
              checked={settings.showTodoCardInTimeline}
              onToggle={() =>
                void updateSettingsLatest((cur) => ({
                  ...cur,
                  showTodoCardInTimeline: !cur.showTodoCardInTimeline,
                }))
              }
            />
          </div>
        </div>
      </div>

      <div className="space-y-2.5">
        <div className="text-[length:var(--fs-xs)] font-medium text-[var(--text-secondary)]">
          {t('settings.stepsReplies')}
        </div>
        <div className="space-y-3 rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-island)] px-4 py-3.5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span className="text-[length:var(--fs-sm)] font-medium">{t('settings.stepDisplayLevel')}</span>
            <SelectMenu
              ariaLabel={t('settings.stepDisplayLevel')}
              value={settings.stepDisplayLevel ?? 'standard'}
              options={[
                { value: 'concise', label: t('settings.stepConcise') },
                { value: 'standard', label: t('settings.stepStandard') },
                { value: 'detailed', label: t('settings.stepDetailed') },
                { value: 'expanded', label: t('settings.stepExpanded') },
              ]}
              onValueChange={value => {
                if (value !== 'concise' && value !== 'standard' && value !== 'detailed' && value !== 'expanded') return;
                // 置空时机交宿主按磁盘原始选择推导；若传推导值会被补丁当显式选择固化到磁盘。
                void updateSettingsLatest(current => ({
                  ...current, stepDisplayLevel: value, stepAutoCollapse: undefined,
                }));
              }}
              className="min-w-[150px] max-w-full"
            />
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span className="text-[length:var(--fs-sm)] font-medium">{t('settings.stepAutoCollapse')}</span>
            <SelectMenu
              ariaLabel={t('settings.stepAutoCollapse')}
              value={resolveStepAutoCollapse(settings.stepDisplayLevel ?? 'standard', settings.stepAutoCollapse)}
              options={[
                { value: 'on-complete', label: t('settings.stepOnComplete') },
                { value: 'manual', label: t('settings.stepManual') },
              ]}
              onValueChange={value => {
                if (value !== 'on-complete' && value !== 'manual') return;
                void updateSettingsLatest(current => ({
                  ...current, stepAutoCollapse: value,
                }));
              }}
              className="min-w-[150px] max-w-full"
            />
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span className="text-[length:var(--fs-sm)] font-medium">{t('settings.stepCollapsedReplyRetention')}</span>
            <SelectMenu
              ariaLabel={t('settings.stepCollapsedReplyRetention')}
              value={settings.collapsedReplyRetention ?? 'conclusions'}
              options={[
                { value: 'conclusions', label: t('settings.stepConclusions') },
                { value: 'final-only', label: t('settings.stepFinalOnly') },
              ]}
              onValueChange={value => {
                if (value !== 'conclusions' && value !== 'final-only') return;
                void updateSettingsLatest(current => ({
                  ...current, collapsedReplyRetention: value,
                }));
              }}
              className="min-w-[150px] max-w-full"
            />
          </div>
        </div>
      </div>

      <div className="space-y-2.5">
        <div className="text-[length:var(--fs-xs)] font-medium text-[var(--text-secondary)]">{t('settings.a.general.statusBar')}</div>
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-island)] px-4 py-3.5">
          <div className="min-w-0">
            <div className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">{t('settings.a.general.showHardware')}</div>
            <div className="mt-0.5 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
              {t('settings.a.general.hardwareHint')}
            </div>
          </div>
          <PaneSwitch
            label={t('settings.a.general.showHardware')}
            checked={settings.showHardwareStatusBar}
            onToggle={() => void updateSettingsLatest((current) => ({
              ...current,
              showHardwareStatusBar: !current.showHardwareStatusBar,
            }))}
          />
        </div>
      </div>

      <SystemSettingsCards settings={settings} loginSupported={appInfo?.openAtLoginSupported === true} update={updateSettingsLatest} />

      {/* M6-5：窗口不在前台时的系统通知 */}
      <div className="space-y-2.5">
        <div className="text-[length:var(--fs-xs)] font-medium text-[var(--text-secondary)]">
          {t('settings.a.general.desktopNotifications')}
        </div>
        <div className="rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-island)] px-4 py-3.5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
            <div className="min-w-0">
              <div className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
                {t('settings.a.general.notifyInBackground')}
              </div>
              <div className="mt-0.5 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                {t('settings.a.general.notificationHint')}
              </div>
            </div>
            <PaneSwitch
              label={t('settings.a.general.desktopNotifications')}
              checked={settings.desktopNotifications !== false}
              onToggle={() => {
                void updateSettingsLatest((current) => ({
                  ...current,
                  desktopNotifications: current.desktopNotifications === false,
                }));
              }}
            />
          </div>
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
            <div className="min-w-0">
              <div className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
                {t('settings.a.general.sound')}
              </div>
              {settings.desktopNotifications === false ? (
                <div className="mt-0.5 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                  {t('settings.a.general.notificationsDisabled')}
                </div>
              ) : null}
            </div>
            <PaneSwitch
              label={t('settings.a.general.notificationSound')}
              checked={settings.desktopNotificationSound !== false}
              disabled={settings.desktopNotifications === false}
              disabledClassName="opacity-50 cursor-not-allowed"
              onToggle={() => {
                void updateSettingsLatest((current) => current.desktopNotifications === false
                  ? current
                  : { ...current, desktopNotificationSound: current.desktopNotificationSound === false });
              }}
            />
          </div>
        </div>
      </div>

      <div className="space-y-2.5">
        <div className="text-[length:var(--fs-xs)] font-medium text-[var(--text-secondary)]">
          {t('settings.a.general.updates')}
        </div>
        <div className="rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-island)] px-4 py-3.5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
            <div className="min-w-0">
              <div className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
                {t('settings.a.general.autoUpdate')}
              </div>
              <div className="mt-0.5 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                {t('settings.a.general.autoUpdateHint')}
              </div>
            </div>
            <PaneSwitch
              label={t('settings.a.general.autoUpdate')}
              checked={settings.autoDownloadUpdate ?? false}
              onToggle={() => {
                void updateSettingsLatest((current) => ({
                  ...current,
                  autoDownloadUpdate: !(current.autoDownloadUpdate ?? false),
                }));
              }}
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-[var(--border-hairline)]">
            <div role="status" className="min-w-0 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
              {updateStatus?.message}
              {updateStatus?.state === 'downloading' && typeof updateStatus.downloadProgress === 'number'
                ? ` · ${Math.round(updateStatus.downloadProgress)}%`
                : null}
            </div>
            {updateStatus?.state === 'downloading' && typeof updateStatus.downloadProgress === 'number' ? (
              <div
                role="progressbar"
                aria-label={t('settings.a.general.downloadUpdate')}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.round(updateStatus.downloadProgress)}
                className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-subtle)]"
              >
                <div
                  className="h-full rounded-full bg-[var(--accent)] transition-[width] duration-200 motion-reduce:transition-none"
                  style={{ width: `${Math.max(0, Math.min(100, updateStatus.downloadProgress))}%` }}
                />
              </div>
            ) : null}
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <Button
                size="sm"
                variant="ghost"
                disabled={updateBusy || updateInProgress}
                onClick={() => {
                  const bridge = getBridgeOrNull();
                  if (!bridge?.updaterCheck) return;
                  setUpdateBusy(true);
                  setUpdateError(null);
                  void bridge
                    .updaterCheck()
                    .then((status) => setUpdateStatus(status))
                    .catch((err: unknown) =>
                      setUpdateError(err instanceof Error ? err.message : String(err)),
                    )
                    .finally(() => setUpdateBusy(false));
                }}
              >
                {t('settings.a.general.checkUpdates')}
              </Button>
              {updateStatus?.state === 'available' || updateStatus?.state === 'cancelled' ||
              (updateStatus?.state === 'error' && updateStatus.availableVersion) ? (
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={updateBusy}
                  onClick={() => {
                    const bridge = getBridgeOrNull();
                    if (!bridge?.updaterDownload) return;
                    setUpdateBusy(true);
                    setUpdateError(null);
                    void bridge
                      .updaterDownload()
                      .then((status) => setUpdateStatus(status))
                      .catch((err: unknown) =>
                        setUpdateError(err instanceof Error ? err.message : String(err)),
                      )
                      .finally(() => setUpdateBusy(false));
                  }}
                >
                  {updateStatus.state === 'cancelled' || updateStatus.state === 'error'
                    ? t('settings.a.retry')
                    : t('settings.a.general.downloadUpdate')}
                </Button>
              ) : null}
              {canCancelUpdate ? (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    const bridge = getBridgeOrNull();
                    if (!bridge?.updaterCancelDownload) return;
                    setUpdateError(null);
                    void bridge
                      .updaterCancelDownload()
                      .then((status) => setUpdateStatus(status))
                      .catch((err: unknown) =>
                        setUpdateError(err instanceof Error ? err.message : String(err)),
                      );
                  }}
                >
                  {t('settings.a.cancel')}
                </Button>
              ) : null}
              {updateStatus?.state === 'downloaded' ? (
                <Button
                  size="sm"
                  variant="primary"
                  disabled={updateBusy}
                  onClick={() => {
                    const bridge = getBridgeOrNull();
                    if (!bridge?.updaterApply) return;
                    setUpdateBusy(true);
                    setUpdateError(null);
                    void bridge
                      .updaterApply()
                      .then((res) => {
                        if (!res.started && res.blockedReason === 'busy') {
                          setConfirmForceApply({
                            activeTaskCount: res.activeTaskCount,
                            message: res.message,
                          });
                        } else if (!res.started && res.message) {
                          setUpdateError(res.message);
                        }
                      })
                      .catch((err: unknown) =>
                        setUpdateError(err instanceof Error ? err.message : String(err)),
                      )
                      .finally(() => setUpdateBusy(false));
                  }}
                >
                  {t('settings.a.general.restartInstall')}
                </Button>
              ) : null}
            </div>
          </div>
          {updateError ? (
            <div className="text-[length:var(--fs-xs)] text-[var(--status-danger)]">
              {updateError}
            </div>
          ) : null}
        </div>
      </div>

      <div className="space-y-2.5">
        <div className="text-[length:var(--fs-xs)] font-medium text-[var(--text-secondary)]">
          {t('settings.a.general.windowTray')}
        </div>
        <div className="rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-island)] px-4 py-3.5">
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
            <div className="min-w-0">
              <div className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
                {t('settings.a.general.closeToTray')}
              </div>
              <div className="mt-0.5 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                {t('settings.a.general.trayHint')}
              </div>
            </div>
            <PaneSwitch
              label={t('settings.a.general.closeToTray')}
              checked={settings.closeToTray ?? true}
              onToggle={() => {
                void updateSettingsLatest((current) => ({
                  ...current,
                  closeToTray: !(current.closeToTray ?? true),
                }));
              }}
            />
          </div>
        </div>
      </div>

      <ModalDialog
        open={confirmForceApply !== null}
        onOpenChange={(isOpen) => {
          if (!isOpen) setConfirmForceApply(null);
        }}
        title={t('settings.a.general.activeTasks')}
        description={
          confirmForceApply
            ? t('settings.a.general.activeTasksHint', { count: confirmForceApply.activeTaskCount })
            : ''
        }
        footer={
          <>
            <Button variant="ghost" size="sm" onClick={() => setConfirmForceApply(null)}>
              {t('settings.a.general.later')}
            </Button>
            <Button
              variant="danger"
              size="sm"
              loading={updateBusy}
              onClick={() => {
                const bridge = getBridgeOrNull();
                if (!bridge?.updaterApply) return;
                setUpdateBusy(true);
                void bridge
                  .updaterApply({ force: true })
                  .then((res) => {
                    setConfirmForceApply(null);
                    if (!res.started && res.message) {
                      setUpdateError(res.message);
                    }
                  })
                  .catch((err: unknown) =>
                    setUpdateError(err instanceof Error ? err.message : String(err)),
                  )
                  .finally(() => setUpdateBusy(false));
              }}
            >
              {t('settings.a.general.forceRestart')}
            </Button>
          </>
        }
      >
        <div className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
          {confirmForceApply?.message || t('settings.a.general.confirmRestart')}
        </div>
      </ModalDialog>
    </section>
  );
}
