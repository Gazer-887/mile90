import React, { useEffect, useState } from 'react';
import { DEFAULT_DESKTOP_AUTOMATION_SETTINGS, type DesktopAutomationRunState } from '@shared/desktop';
import { getLocale, resolveLocale } from '@shared/i18n/index.js';
import { applyAppearanceSettings } from '@renderer/hooks/useThemeAndWindowSync';
import { getBridgeOrNull } from '@renderer/services/host-bridge';
import { DesktopAutomationPipViewer } from './DesktopAutomationPipViewer';

export function DetachedDesktopPipWindow() {
  const bridge = getBridgeOrNull();
  const [state, setState] = useState<DesktopAutomationRunState | null>(null);
  const [settings, setSettings] = useState(DEFAULT_DESKTOP_AUTOMATION_SETTINGS);

  useEffect(() => {
    if (!bridge) return;
    let alive = true;
    let received = false;
    let revision = 0;
    const applyState = (next: DesktopAutomationRunState) => {
      setState(next);
      if (!next.active && !next.paused) {
        void bridge.desktopAutomationSetPipDetached?.(false)?.catch(() => undefined);
      }
    };
    const unsubscribe = bridge.onDesktopAutomationEvent?.(next => {
      received = true;
      applyState(next);
    });
    void bridge.desktopAutomationGetStatus?.().then(next => {
      if (alive && !received) applyState(next);
    }).catch(() => {
      if (alive && !received) void bridge.desktopAutomationSetPipDetached?.(false)?.catch(() => undefined);
    });
    const scheme = window.matchMedia('(prefers-color-scheme: dark)');
    const refresh = () => {
      const current = ++revision;
      void bridge.getSettings?.().then(next => {
        if (!alive || revision !== current) return;
        setSettings(next.desktopAutomation ?? DEFAULT_DESKTOP_AUTOMATION_SETTINGS);
        applyAppearanceSettings(document.documentElement, next, {
          resolvedBaseTheme: next.theme === 'system' ? (scheme.matches ? 'dark' : 'light') : next.theme,
          locale: next.locale === 'auto' ? getLocale() : resolveLocale(next.locale),
          detached: true,
        });
      }).catch(() => undefined);
    };
    const stop = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.repeat) return;
      event.preventDefault();
      void bridge.desktopAutomationEmergencyStop?.()?.catch(() => undefined);
    };
    const unsubscribeSettings = bridge.onThemeSettingsChanged?.(refresh);
    scheme.addEventListener('change', refresh);
    window.addEventListener('keydown', stop);
    refresh();
    return () => {
      alive = false;
      unsubscribe?.();
      unsubscribeSettings?.();
      scheme.removeEventListener('change', refresh);
      window.removeEventListener('keydown', stop);
    };
  }, [bridge]);

  return (
    <DesktopAutomationPipViewer mode="detached" state={state}
      enabled={settings.enabled} pipAutoOpen={settings.pipAutoOpen}
      pipFps={settings.pipFps} highlightControls={settings.pipHighlightControls}
      onTakeover={() => void bridge?.desktopAutomationTakeover?.(state?.sessionId ?? undefined)?.catch(() => undefined)}
      onHandback={resume => void bridge?.desktopAutomationHandback?.({ resume })?.catch(() => undefined)}
      onEmergencyStop={() => void bridge?.desktopAutomationEmergencyStop?.()?.catch(() => undefined)}
      onToggleDetached={detached => void bridge?.desktopAutomationSetPipDetached?.(detached)?.catch(() => undefined)}
    />
  );
}
