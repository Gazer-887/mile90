import {
  DEFAULT_DESKTOP_AUTOMATION_SETTINGS,
  type AppSettings,
  type DesktopAutomationAllowedWindow,
  type DesktopAutomationDriverStatus,
  type DesktopAutomationSelfCheckResult,
  type DesktopAutomationSettings,
  type DesktopAutomationWindowInfo,
} from '@shared/desktop';
import {
  buildAllowedWindowId,
  normalizeEmergencyHotkey,
  normalizeWindowProcessName,
  normalizeWindowTitle,
  td,
} from '@shared/i18n/desktop-automation.js';
import { getLocale, subscribeLocale } from '@shared/i18n/index.js';
import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Lock,
  Monitor,
  Plus,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import { Button } from '@renderer/components/ui/Button';
import { SelectMenu } from '@renderer/components/ui/SelectMenu';
import { getBridgeOrNull, getDesktopDriverControls } from '@renderer/services/host-bridge';
import { PaneSwitch } from '../PaneSwitch';
import {
  FIELD_INPUT,
  ISLAND_CARD,
  SECTION_LABEL,
  type SettingsUpdater,
} from '../utils/settings-prefs';

export interface DesktopAutomationSettingsPaneProps {
  settings: AppSettings;
  activeSessionId?: string | null;
  onUpdateSettings: SettingsUpdater;
}

const HARD_BLOCKED_PREVIEW_APPS: readonly string[] = [
  '1password.exe',
  'bitwarden.exe',
  'keepass.exe',
  'keepassxc.exe',
  'lastpass.exe',
  'dashlane.exe',
  'consent.exe',
  'credentialuibroker.exe',
];

export function resolveDesktopAutomationSettings(settings: AppSettings): DesktopAutomationSettings {
  const raw = settings.desktopAutomation;
  if (!raw) {
    return {
      ...DEFAULT_DESKTOP_AUTOMATION_SETTINGS,
      allowedWindows: [],
      customBlockedApps: [],
    };
  }
  return {
    ...DEFAULT_DESKTOP_AUTOMATION_SETTINGS,
    ...raw,
    allowedWindows: Array.isArray(raw.allowedWindows) ? raw.allowedWindows : [],
    customBlockedApps: Array.isArray(raw.customBlockedApps) ? raw.customBlockedApps : [],
  };
}

export { normalizeEmergencyHotkey as normalizeEmergencyHotkeyDraft };

function normalizeCustomBlockedToken(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || /[\s/\\]/.test(trimmed)) return null;
  return trimmed.toLowerCase();
}

export function DesktopAutomationSettingsPane({
  settings,
  activeSessionId = null,
  onUpdateSettings,
}: DesktopAutomationSettingsPaneProps): React.ReactElement {
  useSyncExternalStore(subscribeLocale, getLocale, getLocale);

  const bridge = getBridgeOrNull();
  const desktopSettings = useMemo(() => resolveDesktopAutomationSettings(settings), [settings]);

  const controls = useMemo(() => getDesktopDriverControls(bridge), [bridge]);
  const [driver, setDriver] = useState<DesktopAutomationDriverStatus | null>(null);
  const [changing, setChanging] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [confirmPath, setConfirmPath] = useState<string | null>(null);
  const driverMutationLock = useRef(false);
  const driverCancelLock = useRef(false);
  const installing = driver?.state === 'installing';

  useEffect(() => {
    setConfirmPath(null);
  }, [driver?.source, driver?.executablePath]);

  const [saving, setSaving] = useState(false);
  const [selfCheckResult, setSelfCheckResult] = useState<DesktopAutomationSelfCheckResult | null>(null);
  const [selfChecking, setSelfChecking] = useState(false);
  const busy = changing || installing || selfChecking;
  const [scanningWindows, setScanningWindows] = useState(false);
  const [scannedWindows, setScannedWindows] = useState<DesktopAutomationWindowInfo[]>([]);
  const [hostAuthorizedWindows, setHostAuthorizedWindows] = useState<DesktopAutomationAllowedWindow[] | null>(null);
  const [customBlockedInput, setCustomBlockedInput] = useState('');
  const [hotkeyDraft, setHotkeyDraft] = useState(desktopSettings.emergencyHotkey);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

  useEffect(() => {
    setHotkeyDraft(desktopSettings.emergencyHotkey);
  }, [desktopSettings.emergencyHotkey]);

  useEffect(() => {
    if (!bridge) return undefined;
    let active = true;
    void bridge
      .desktopAutomationGetStatus?.()
      .then((status) => {
        if (active && Array.isArray(status?.authorizedWindows)) {
          setHostAuthorizedWindows(status.authorizedWindows);
        }
      })
      .catch(() => undefined);
    let receivedDriver = false;
    void controls?.status().then(status => {
      if (active && !receivedDriver) setDriver(status);
    }).catch(err => {
      if (active) setNotice({ kind: 'error', text: String(err) });
    });
    const unsub = bridge.onDesktopAutomationEvent?.((status) => {
      if (active && status.driverStatus) {
        receivedDriver = true;
        setDriver(status.driverStatus);
      }
      if (active && Array.isArray(status?.authorizedWindows)) {
        setHostAuthorizedWindows(status.authorizedWindows);
      }
    });
    return () => {
      active = false;
      unsub?.();
    };
  }, [bridge, controls]);

  const commitDesktopPatch = useCallback(
    async (
      transform: (current: DesktopAutomationSettings) => DesktopAutomationSettings,
      successText?: string,
    ): Promise<boolean> => {
      setSaving(true);
      try {
        const ok = await onUpdateSettings((current) => ({
          ...current,
          desktopAutomation: transform(resolveDesktopAutomationSettings(current)),
        }));
        if (!ok) {
          setNotice({ kind: 'error', text: td('saveFailed') });
          return false;
        }
        if (successText) {
          setNotice({ kind: 'ok', text: successText });
        }
        return true;
      } catch (err) {
        setNotice({
          kind: 'error',
          text: err instanceof Error ? err.message : td('saveFailed'),
        });
        return false;
      } finally {
        setSaving(false);
      }
    },
    [onUpdateSettings],
  );

  const handleRunSelfCheck = useCallback(async () => {
    if (!bridge?.desktopAutomationSelfCheck) {
      setNotice({ kind: 'error', text: td('bridgeUnavailable') });
      return;
    }
    setSelfChecking(true);
    setNotice(null);
    try {
      if (controls) setDriver(await controls.status());
      const result = await bridge.desktopAutomationSelfCheck();
      setSelfCheckResult(result);
    } catch (err) {
      setSelfCheckResult({
        available: false,
        runtimeVersion: null,
        executablePath: null,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setSelfChecking(false);
    }
  }, [bridge, controls]);

  async function changeDriver(action: 'install' | 'uninstall' | 'cancel') {
    if (!controls) return;
    const lock = action === 'cancel' ? driverCancelLock : driverMutationLock;
    if (lock.current || (action === 'cancel' ? cancelling : busy)) return;
    lock.current = true;
    setConfirmPath(null);
    setNotice(null);
    const toggle = action === 'cancel' ? setCancelling : setChanging;
    toggle(true);
    try {
      if (action === 'cancel') {
        await controls.cancel();
      } else {
        setSelfCheckResult(null);
        setDriver(await controls[action]());
      }
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
      await controls.status().then(setDriver).catch(() => undefined);
    } finally {
      lock.current = false;
      toggle(false);
    }
  }

  useEffect(() => {
    if (!bridge?.desktopAutomationSelfCheck) return;
    let active = true;
    setSelfChecking(true);
    void bridge
      .desktopAutomationSelfCheck()
      .then((res) => {
        if (active) setSelfCheckResult(res);
      })
      .catch(() => {
        // Auto check failure stays silent until the user triggers a manual check.
      })
      .finally(() => {
        if (active) setSelfChecking(false);
      });
    return () => {
      active = false;
    };
  }, [bridge]);

  const handleScanWindows = useCallback(async () => {
    if (!desktopSettings.enabled) return;
    if (!bridge?.desktopAutomationListWindows) {
      setNotice({ kind: 'error', text: td('bridgeUnavailable') });
      return;
    }
    setScanningWindows(true);
    setNotice(null);
    try {
      const list = await bridge.desktopAutomationListWindows(activeSessionId);
      setScannedWindows(Array.isArray(list) ? list : []);
    } catch (err) {
      setNotice({
        kind: 'error',
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setScanningWindows(false);
    }
  }, [activeSessionId, bridge, desktopSettings.enabled]);

  const handleGrantWindow = useCallback(
    async (win: DesktopAutomationWindowInfo, scope: 'session' | 'persistent') => {
      setNotice(null);
      const trimmedSessionId = typeof activeSessionId === 'string' ? activeSessionId.trim() : '';
      if (scope === 'session' && !trimmedSessionId) {
        setNotice({ kind: 'error', text: td('allowlistSessionRequired') });
        return;
      }
      if (!bridge?.desktopAutomationAuthorizeWindow) {
        setNotice({ kind: 'error', text: td('bridgeUnavailable') });
        return;
      }
      const processName = normalizeWindowProcessName(win.processName);
      const title = normalizeWindowTitle(win.title);
      try {
        const res = await bridge.desktopAutomationAuthorizeWindow({
          processName,
          title,
          scope,
          ...(scope === 'session' ? { sessionId: trimmedSessionId } : {}),
          hwnd: win.hwnd,
          pid: win.pid,
          ...(win.className ? { className: win.className } : {}),
        });
        if (!res || res.ok === false) {
          setNotice({
            kind: 'error',
            text: res?.error ?? td('saveFailed'),
          });
          return;
        }
        if (Array.isArray(res.allowedWindows)) {
          setHostAuthorizedWindows(res.allowedWindows);
        } else {
          const refreshed = await bridge.desktopAutomationGetStatus?.().catch(() => null);
          if (!Array.isArray(refreshed?.authorizedWindows)) {
            setNotice({ kind: 'error', text: td('saveFailed') });
            return;
          }
          setHostAuthorizedWindows(refreshed.authorizedWindows);
        }
        setScannedWindows((prev) =>
          prev.map((item) => (item.hwnd === win.hwnd ? { ...item, allowed: true } : item)),
        );
        setNotice({
          kind: 'ok',
          text: td('allowlistGrantOk', { title: title || processName }),
        });
      } catch (err) {
        setNotice({
          kind: 'error',
          text: err instanceof Error ? err.message : td('saveFailed'),
        });
      }
    },
    [activeSessionId, bridge],
  );

  const handleRevokeWindow = useCallback(
    async (idOrProcessName: string) => {
      setNotice(null);
      if (!bridge?.desktopAutomationRevokeWindow) {
        setNotice({ kind: 'error', text: td('bridgeUnavailable') });
        return;
      }
      const needleLower = idOrProcessName.trim().toLowerCase();
      try {
        const res = await bridge.desktopAutomationRevokeWindow(idOrProcessName);
        if (!res || res.ok === false) {
          setNotice({
            kind: 'error',
            text: res?.error ?? td('saveFailed'),
          });
          return;
        }
        if (Array.isArray(res.allowedWindows)) {
          setHostAuthorizedWindows(res.allowedWindows);
        } else {
          const refreshed = await bridge.desktopAutomationGetStatus?.().catch(() => null);
          if (!Array.isArray(refreshed?.authorizedWindows)) {
            setNotice({ kind: 'error', text: td('saveFailed') });
            return;
          }
          setHostAuthorizedWindows(refreshed.authorizedWindows);
        }
        setScannedWindows((prev) =>
          prev.map((item) => {
            const composedId = buildAllowedWindowId(item.processName, item.title);
            if (
              composedId === idOrProcessName ||
              item.hwnd === idOrProcessName ||
              item.processName.trim().toLowerCase() === needleLower
            ) {
              return { ...item, allowed: false };
            }
            return item;
          }),
        );
        setNotice({ kind: 'ok', text: td('allowlistRevokeOk') });
      } catch (err) {
        setNotice({
          kind: 'error',
          text: err instanceof Error ? err.message : td('saveFailed'),
        });
      }
    },
    [bridge],
  );

  const mergedAuthorizedEntries = useMemo<DesktopAutomationAllowedWindow[]>(() => {
    const byId = new Map<string, DesktopAutomationAllowedWindow>();
    const sourceList = hostAuthorizedWindows ?? desktopSettings.allowedWindows;
    for (const item of sourceList) {
      byId.set(item.id, item);
    }
    for (const win of scannedWindows) {
      if (!win.allowed) continue;
      const composedId = buildAllowedWindowId(win.processName, win.title);
      if (!byId.has(composedId)) {
        byId.set(composedId, {
          id: composedId,
          processName: normalizeWindowProcessName(win.processName),
          title: normalizeWindowTitle(win.title),
          scope: 'session',
          grantedAt: '',
        });
      }
    }
    return [...byId.values()];
  }, [desktopSettings.allowedWindows, hostAuthorizedWindows, scannedWindows]);

  const handleAddCustomBlocked = useCallback(async () => {
    const token = normalizeCustomBlockedToken(customBlockedInput);
    if (!token) {
      setNotice({ kind: 'error', text: td('customBlockedInvalid') });
      return;
    }
    if (desktopSettings.customBlockedApps.some((item) => item.toLowerCase() === token)) {
      setCustomBlockedInput('');
      return;
    }
    const ok = await commitDesktopPatch((cur) => ({
      ...cur,
      customBlockedApps: [...cur.customBlockedApps, token],
    }));
    if (ok) {
      setCustomBlockedInput('');
    }
  }, [commitDesktopPatch, customBlockedInput, desktopSettings.customBlockedApps]);

  const handleRemoveCustomBlocked = useCallback(
    async (app: string) => {
      const target = app.toLowerCase();
      await commitDesktopPatch((cur) => ({
        ...cur,
        customBlockedApps: cur.customBlockedApps.filter((item) => item.toLowerCase() !== target),
      }));
    },
    [commitDesktopPatch],
  );

  const handleApplyHotkey = useCallback(async () => {
    const valid = normalizeEmergencyHotkey(hotkeyDraft);
    if (!valid) {
      setNotice({ kind: 'error', text: td('hotkeyInvalid') });
      return;
    }
    if (bridge?.desktopAutomationTestHotkey) {
      try {
        const probe = await bridge.desktopAutomationTestHotkey(valid);
        if (!probe.ok) {
          setNotice({ kind: 'error', text: probe.error ?? td('hotkeyOccupied', { hotkey: valid }) });
          return;
        }
      } catch (err) {
        setNotice({ kind: 'error', text: err instanceof Error ? err.message : td('hotkeyOccupied', { hotkey: valid }) });
        return;
      }
    }
    await commitDesktopPatch(
      (cur) => ({ ...cur, emergencyHotkey: valid }),
      td('hotkeySaved', { hotkey: valid }),
    );
  }, [bridge, commitDesktopPatch, hotkeyDraft]);

  const fpsOptions = useMemo(
    () => [
      { value: '5', label: td('pipFpsOption', { fps: 5 }) },
      { value: '10', label: td('pipFpsOption', { fps: 10 }) },
      { value: '15', label: td('pipFpsOption', { fps: 15 }) },
    ],
    [],
  );

  const fallbackOptions = useMemo(
    () => [
      { value: 'pause', label: td('fallbackPause') },
      { value: 'prompt', label: td('fallbackPrompt') },
    ],
    [],
  );

  return (
    <div className="space-y-4">
      <div className="space-y-1">
        <div className="flex items-center gap-2">
          <Monitor className="h-4 w-4 text-[var(--text-secondary)]" aria-hidden="true" />
          <h3 className="text-[length:var(--fs-md)] font-semibold text-[var(--text-primary)]">
            {td('sectionTitle')}
          </h3>
        </div>
        <p className="text-[length:var(--fs-xs)] leading-relaxed text-[var(--text-muted)]">
          {td('sectionDescription')}
        </p>
      </div>

      {notice ? (
        <div
          role={notice.kind === 'error' ? 'alert' : 'status'}
          className={`flex items-start gap-2 rounded-[var(--radius-control)] border px-3 py-2 text-[length:var(--fs-xs)] ${
            notice.kind === 'error'
              ? 'border-[var(--status-error-border,var(--border-hairline))] bg-[var(--bg-subtle)] text-[var(--status-error,var(--text-primary))]'
              : 'border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[var(--text-secondary)]'
          }`}
        >
          {notice.kind === 'error' ? (
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          ) : (
            <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          )}
          <span className="min-w-0 flex-1 break-words">{notice.text}</span>
        </div>
      ) : null}

      {/* 总开关、驱动管理与自检 */}
      <section className={`${ISLAND_CARD} space-y-3`}>
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <div className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
              {td('masterToggleLabel')}
            </div>
            <p className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
              {td('masterToggleHint')}
            </p>
          </div>
          <PaneSwitch
            checked={desktopSettings.enabled}
            disabled={saving}
            label={td('masterToggleLabel')}
            onToggle={() => {
              setNotice(null);
              void commitDesktopPatch((cur) => ({ ...cur, enabled: !cur.enabled }));
            }}
          />
        </div>

        {controls && (
          <div className="min-w-0 space-y-2 border-t border-[var(--border-hairline)] pt-3 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
            <div className="flex flex-wrap items-center gap-2" aria-live="polite">
              <span className={SECTION_LABEL}>cua-driver {driver?.version}</span>
              <span className="rounded-[var(--radius-badge)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[var(--text-secondary)]">
                {driver ? td(driver.state) : td('driverLoading')}
              </span>
              {driver?.signatureValid != null && <span>{td(driver.signatureValid ? 'driverSigned' : 'driverUnsigned')}</span>}
              {driver?.telemetryDisabled != null && <span>{td(driver.telemetryDisabled ? 'driverPrivate' : 'driverTracking')}</span>}
            </div>
            {driver?.executablePath && <p className="truncate" title={driver.executablePath}>{driver.executablePath}</p>}
            {driver?.error && driver.state !== 'unsupported' && <p className="break-all" role="alert">{driver.error}</p>}
            {installing && (
              <div className="flex flex-wrap items-center gap-2">
                <progress className="max-w-full" aria-label={td('installing')} max={100} value={driver.progress?.percent ?? undefined} />
                {driver.progress && (driver.progress.percent == null
                  ? Math.ceil(driver.progress.downloadedBytes / 1024) + ' KiB' : driver.progress.percent + '%')}
              </div>
            )}
            <div className="flex flex-wrap gap-2">
              {installing ? (
                <Button type="button" variant="secondary" size="sm" loading={cancelling} disabled={cancelling}
                  onClick={() => void changeDriver('cancel')}>{td('driverCancel')}</Button>
              ) : (
                <Button type="button" variant="primary" size="sm" disabled={busy || !driver || driver.state === 'unsupported'}
                  onClick={() => void changeDriver('install')}>{td('driverInstall')}</Button>
              )}
              {driver?.source === 'managed' && !installing && (confirmPath && confirmPath === driver.executablePath ? (
                <>
                  <Button type="button" size="sm" variant="ghost-danger" disabled={busy}
                    onClick={() => void changeDriver('uninstall')}>{td('driverConfirm')}</Button>
                  <Button type="button" size="sm" variant="secondary" onClick={() => setConfirmPath(null)}>{td('driverCancel')}</Button>
                </>
              ) : (
                <Button type="button" size="sm" variant="ghost-danger" disabled={busy}
                  onClick={() => setConfirmPath(driver.executablePath)}>{td('driverRemove')}</Button>
              ))}
            </div>
          </div>
        )}

        <div className="border-t border-[var(--border-hairline)] pt-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0 space-y-0.5">
              <div className="flex items-center gap-2">
                <span className={SECTION_LABEL}>{td('bridgeStatusTitle')}</span>
                <span className="rounded-[var(--radius-badge)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[length:var(--fs-count)] text-[var(--text-secondary)]">
                  {selfChecking
                    ? td('bridgeSelfCheckRunning')
                    : selfCheckResult?.available
                      ? td('bridgeStatusReady')
                      : selfCheckResult
                        ? td('bridgeStatusMissing')
                        : td('bridgeStatusMissing')}
                </span>
              </div>
              {selfCheckResult ? (
                <p className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                  {selfCheckResult.available
                    ? td('bridgeSelfCheckOk', {
                        runtime: selfCheckResult.runtimeVersion ?? 'cua-driver',
                        pid: selfCheckResult.pid ?? '-',
                      })
                    : td('bridgeSelfCheckFail', {
                        reason: selfCheckResult.error ?? td('bridgeStatusMissing'),
                      })}
                </p>
              ) : null}
            </div>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={busy}
              leftIcon={<ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />}
              onClick={() => void handleRunSelfCheck()}
            >
              {selfChecking ? td('bridgeSelfCheckRunning') : td('bridgeSelfCheckButton')}
            </Button>
          </div>
        </div>
      </section>

      {/* Card 2: Window allowlist & live desktop window scan */}
      <section className={`${ISLAND_CARD} space-y-3`}>
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 space-y-1">
            <div className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
              {td('allowlistTitle')}
            </div>
            <p className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
              {td('allowlistHint')}
            </p>
          </div>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={!desktopSettings.enabled || scanningWindows}
            leftIcon={<RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />}
            onClick={() => void handleScanWindows()}
          >
            {scanningWindows ? td('allowlistRefreshing') : td('allowlistRefreshButton')}
          </Button>
        </div>

        {mergedAuthorizedEntries.length === 0 ? (
          <p className="rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3 py-2 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
            {td('allowlistEmpty')}
          </p>
        ) : (
          <ul className="space-y-1.5">
            {mergedAuthorizedEntries.map((entry) => (
              <li
                key={entry.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3 py-2"
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[length:var(--fs-xs)] font-medium text-[var(--text-primary)]">
                    {entry.title || entry.processName}
                  </div>
                  <div className="truncate text-[length:var(--fs-count)] text-[var(--text-muted)]">
                    {entry.processName}
                  </div>
                </div>
                <span className="rounded-[var(--radius-badge)] border border-[var(--border-hairline)] px-1.5 py-0.5 text-[length:var(--fs-count)] text-[var(--text-secondary)]">
                  {entry.scope === 'persistent'
                    ? td('allowlistScopePersistent')
                    : td('allowlistScopeSession')}
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={saving}
                  onClick={() => void handleRevokeWindow(entry.id)}
                >
                  {td('allowlistRevoke')}
                </Button>
              </li>
            ))}
          </ul>
        )}

        <div className="space-y-2 border-t border-[var(--border-hairline)] pt-3">
          <div className={SECTION_LABEL}>{td('allowlistOpenWindowsTitle')}</div>
          {!desktopSettings.enabled ? (
            <p className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
              {td('allowlistOpenWindowsDisabled')}
            </p>
          ) : scannedWindows.length === 0 ? (
            <p className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
              {td('allowlistOpenWindowsEmpty')}
            </p>
          ) : (
            <ul className="space-y-1.5">
              {scannedWindows.map((win) => (
                <li
                  key={win.hwnd}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3 py-2"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-[length:var(--fs-xs)] font-medium text-[var(--text-primary)]">
                        {win.title || win.processName}
                      </span>
                      {win.isMinimized ? (
                        <span className="shrink-0 rounded-[var(--radius-badge)] border border-[var(--border-hairline)] px-1 text-[length:var(--fs-count)] text-[var(--text-muted)]">
                          {td('allowlistMinimizedBadge')}
                        </span>
                      ) : null}
                    </div>
                    <div className="truncate text-[length:var(--fs-count)] text-[var(--text-muted)]">
                      {win.processName} · {win.hwnd}
                    </div>
                  </div>
                  {win.allowed ? (
                    <span className="rounded-[var(--radius-badge)] border border-[var(--border-hairline)] px-2 py-0.5 text-[length:var(--fs-count)] text-[var(--text-secondary)]">
                      {td('allowlistAuthorizedBadge')}
                    </span>
                  ) : (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        disabled={saving || !activeSessionId?.trim()}
                        title={!activeSessionId?.trim() ? td('allowlistSessionRequired') : undefined}
                        onClick={() => void handleGrantWindow(win, 'session')}
                      >
                        {td('allowlistGrantSession')}
                      </Button>
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        disabled={saving}
                        onClick={() => void handleGrantWindow(win, 'persistent')}
                      >
                        {td('allowlistGrantPersistent')}
                      </Button>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>

      {/* Card 3: Hard blocklist, IsPassword protection & custom blocklist */}
      <section className={`${ISLAND_CARD} space-y-3`}>
        <div className="space-y-1">
          <div className="flex items-center gap-1.5">
            <ShieldAlert className="h-3.5 w-3.5 text-[var(--text-secondary)]" aria-hidden="true" />
            <span className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
              {td('blocklistTitle')}
            </span>
          </div>
          <p className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
            {td('blocklistHint')}
          </p>
        </div>

        <div className="rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3 py-2 space-y-1">
          <div className="flex items-center gap-1.5 text-[length:var(--fs-xs)] font-medium text-[var(--text-primary)]">
            <Lock className="h-3.5 w-3.5 shrink-0 text-[var(--text-secondary)]" aria-hidden="true" />
            <span>{td('passwordLockBadge')}</span>
          </div>
          <p className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
            {td('passwordLockHint')}
          </p>
        </div>

        <div className="space-y-1.5">
          <div className={SECTION_LABEL}>{td('hardBlockedTitle')}</div>
          <div className="flex flex-wrap gap-1.5">
            <span className="rounded-[var(--radius-badge)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2 py-0.5 text-[length:var(--fs-count)] text-[var(--text-secondary)]">
              {td('hardBlockedOwnApp')}
            </span>
            {HARD_BLOCKED_PREVIEW_APPS.map((proc) => (
              <span
                key={proc}
                className="rounded-[var(--radius-badge)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2 py-0.5 font-mono text-[length:var(--fs-count)] text-[var(--text-muted)]"
              >
                {proc}
              </span>
            ))}
          </div>
        </div>

        <div className="space-y-2 border-t border-[var(--border-hairline)] pt-3">
          <label
            htmlFor="desktop-automation-custom-block-input"
            className={`block ${SECTION_LABEL}`}
          >
            {td('customBlockedTitle')}
          </label>
          <div className="flex items-center gap-2">
            <input
              id="desktop-automation-custom-block-input"
              type="text"
              value={customBlockedInput}
              placeholder={td('customBlockedPlaceholder')}
              className={FIELD_INPUT}
              onChange={(e) => setCustomBlockedInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void handleAddCustomBlocked();
                }
              }}
            />
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={saving}
              leftIcon={<Plus className="h-3.5 w-3.5" aria-hidden="true" />}
              onClick={() => void handleAddCustomBlocked()}
            >
              {td('customBlockedAdd')}
            </Button>
          </div>
          {desktopSettings.customBlockedApps.length === 0 ? (
            <p className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
              {td('customBlockedEmpty')}
            </p>
          ) : (
            <div className="flex flex-wrap gap-1.5">
              {desktopSettings.customBlockedApps.map((app) => (
                <span
                  key={app}
                  className="inline-flex items-center gap-1 rounded-[var(--radius-badge)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2 py-0.5 text-[length:var(--fs-xs)] text-[var(--text-primary)]"
                >
                  <span className="font-mono">{app}</span>
                  <button
                    type="button"
                    aria-label={td('customBlockedRemove', { app })}
                    className="rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    disabled={saving}
                    onClick={() => void handleRemoveCustomBlocked(app)}
                  >
                    <Trash2 className="h-3 w-3" aria-hidden="true" />
                  </button>
                </span>
              ))}
            </div>
          )}
        </div>
      </section>

      {/* Card 4: PiP live viewer */}
      <section className={`${ISLAND_CARD} space-y-3`}>
        <div className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
          {td('pipSettingsTitle')}
        </div>

        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 space-y-0.5">
            <div className="text-[length:var(--fs-xs)] font-medium text-[var(--text-primary)]">
              {td('pipAutoOpenLabel')}
            </div>
            <p className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
              {td('pipAutoOpenHint')}
            </p>
          </div>
          <PaneSwitch
            checked={desktopSettings.pipAutoOpen}
            disabled={saving}
            label={td('pipAutoOpenLabel')}
            onToggle={() => {
              void commitDesktopPatch((cur) => ({ ...cur, pipAutoOpen: !cur.pipAutoOpen }));
            }}
          />
        </div>

        <div className="flex items-start justify-between gap-3 border-t border-[var(--border-hairline)] pt-3">
          <div className="min-w-0 space-y-0.5">
            <div className="text-[length:var(--fs-xs)] font-medium text-[var(--text-primary)]">
              {td('pipHighlightLabel')}
            </div>
            <p className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
              {td('pipHighlightHint')}
            </p>
          </div>
          <PaneSwitch
            checked={desktopSettings.pipHighlightControls}
            disabled={saving}
            label={td('pipHighlightLabel')}
            onToggle={() => {
              void commitDesktopPatch((cur) => ({
                ...cur,
                pipHighlightControls: !cur.pipHighlightControls,
              }));
            }}
          />
        </div>

        <div className="space-y-1 border-t border-[var(--border-hairline)] pt-3">
          <span className={`block ${SECTION_LABEL}`}>{td('pipFpsLabel')}</span>
          <SelectMenu
            ariaLabel={td('pipFpsLabel')}
            options={fpsOptions}
            value={String(desktopSettings.pipFps)}
            disabled={saving}
            onValueChange={(nextValue) => {
              const parsed = Number(nextValue);
              const fps: 5 | 10 | 15 = parsed === 5 || parsed === 15 ? parsed : 10;
              void commitDesktopPatch((cur) => ({ ...cur, pipFps: fps }));
            }}
          />
        </div>
      </section>

      {/* Card 5: Runtime emergency-stop hotkey */}
      <section className={`${ISLAND_CARD} space-y-2`}>
        <label
          htmlFor="desktop-automation-hotkey-input"
          className="block text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]"
        >
          {td('hotkeySectionTitle')}
        </label>
        <div className="flex items-center gap-2">
          <input
            id="desktop-automation-hotkey-input"
            type="text"
            value={hotkeyDraft}
            placeholder={td('hotkeyPlaceholder')}
            className={`${FIELD_INPUT} font-mono`}
            onChange={(e) => setHotkeyDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                void handleApplyHotkey();
              }
            }}
          />
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={saving}
            onClick={() => void handleApplyHotkey()}
          >
            {td('hotkeyApply')}
          </Button>
        </div>
        <p className="text-[length:var(--fs-count)] text-[var(--text-muted)]">
          {td('hotkeyHint')}
        </p>
      </section>

      {/* Card 6: Non-UIA fallback strategy */}
      <section className={`${ISLAND_CARD} space-y-2`}>
        <div className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
          {td('fallbackSectionTitle')}
        </div>
        <SelectMenu
          ariaLabel={td('fallbackLabel')}
          options={fallbackOptions}
          value={desktopSettings.nonUiaFallback}
          disabled={saving}
          onValueChange={(nextValue) => {
            const fallback = nextValue === 'prompt' ? 'prompt' : 'pause';
            void commitDesktopPatch((cur) => ({ ...cur, nonUiaFallback: fallback }));
          }}
        />
        <p className="text-[length:var(--fs-count)] text-[var(--text-muted)]">
          {td('fallbackHint')}
        </p>
      </section>
    </div>
  );
}
