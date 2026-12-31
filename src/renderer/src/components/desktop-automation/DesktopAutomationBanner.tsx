import { resolveHandbackActions } from '@renderer/utils/recovery-semantics';
import { formatShortcutForDisplay } from '@shared/shortcuts';
import { usesMacShortcuts } from '@renderer/services/shortcut-engine';
import { getLocale, subscribeLocale } from '@shared/i18n/index.js';
import { td } from '@shared/i18n/desktop-automation.js';
import type { DesktopAutomationRunState } from '@shared/desktop';
import React, { useSyncExternalStore } from 'react';
import { AlertTriangle, Hand, Monitor, RotateCcw, Square } from 'lucide-react';
import { Button } from '@renderer/components/ui/Button';

export interface DesktopAutomationBannerProps {
  state: DesktopAutomationRunState | null;
  onTakeover: () => void | Promise<void>;
  onHandback: (resume?: boolean) => void | Promise<void>;
  onEmergencyStop: () => void | Promise<void>;
}

export function desktopAutomationButtons({
  state, onTakeover, onHandback, onEmergencyStop,
}: DesktopAutomationBannerProps) {
  const handback = resolveHandbackActions(state?.pausedReason);
  if (state?.paused && handback.kind === 'clear_emergency') {
    return (
      <Button size="sm" variant={handback.primaryVariant} leftIcon={<RotateCcw className="icon-12" aria-hidden="true" />}
        onClick={() => void onHandback(false)}>
        {td('btnClearEmergencyStop')}
      </Button>
    );
  }
  return (
    <>
      {state?.paused ? (
        <>
          <Button size="sm" variant={handback.primaryVariant} leftIcon={<RotateCcw className="icon-12" aria-hidden="true" />}
            onClick={() => void onHandback(true)}>
            {td('btnHandbackContinue')}
          </Button>
          {handback.showHandbackOnly && (
            <Button size="sm" variant="secondary" leftIcon={<Hand className="icon-12" aria-hidden="true" />}
              onClick={() => void onHandback(false)}>
              {td('btnHandbackOnly')}
            </Button>
          )}
        </>
      ) : (
        <Button size="sm" variant="secondary" leftIcon={<Hand className="icon-12" aria-hidden="true" />}
          onClick={() => void onTakeover()}>
          {td('btnTakeover')}
        </Button>
      )}
      <Button size="sm" variant="ghost-danger" leftIcon={<Square className="icon-12" aria-hidden="true" />}
        onClick={() => void onEmergencyStop()}>
        {td('btnEmergencyStop')}
      </Button>
    </>
  );
}

const EMERGENCY_MODIFIER_LABELS: Readonly<Record<string, { mac: string; win: string }>> = {
  ctrl: { mac: '⌃', win: 'Ctrl' },
  control: { mac: '⌃', win: 'Ctrl' },
  alt: { mac: '⌥', win: 'Alt' },
  option: { mac: '⌥', win: 'Alt' },
  shift: { mac: '⇧', win: 'Shift' },
  meta: { mac: '⌘', win: 'Meta' },
  cmd: { mac: '⌘', win: 'Meta' },
  command: { mac: '⌘', win: 'Meta' },
  win: { mac: '⌘', win: 'Meta' },
};

/** 全局急停允许 X 等编辑保留键，parseShortcut 会拒绝这类组合；空值兜底为聚焦 Banner 真实可用的 Esc。 */
export function formatDesktopAutomationHotkey(rawHotkey: unknown, mac: boolean): string {
  if (typeof rawHotkey !== 'string' || !rawHotkey.trim()) return 'Esc';
  const binding = rawHotkey.replace(/\bCommandOrControl\b/gi, mac ? 'Meta' : 'Ctrl');
  const parsed = formatShortcutForDisplay(binding, mac);
  if (parsed.length) return parsed.join(mac ? '' : '+');
  const parts = binding.split('+').map(part => part.trim()).filter(Boolean);
  if (!parts.length) return binding;
  const labels = parts.map((part) => {
    const modifier = EMERGENCY_MODIFIER_LABELS[part.toLowerCase()];
    if (modifier) return mac ? modifier.mac : modifier.win;
    return /^[a-z]$/i.test(part) ? part.toUpperCase() : part;
  });
  return labels.join(mac ? '' : '+') || binding;
}

export const DesktopAutomationBanner: React.FC<DesktopAutomationBannerProps> = ({
  state,
  onTakeover,
  onHandback,
  onEmergencyStop,
}) => {
  useSyncExternalStore(subscribeLocale, getLocale, getLocale);
  if (!state || (!state.active && !state.paused)) {
    return null;
  }

  const target = state.targetTitle?.trim() || state.processName?.trim() || td('bannerFallbackWindow');
  const action = state.currentAction?.trim() || td('bannerDefaultAction');
  const hotkey = formatDesktopAutomationHotkey(state.hotkey, usesMacShortcuts());
  const message = state.pausedReason === 'emergency_stop'
    ? td('bannerEmergencyStopped', { target })
    : state.nonUiaNeedTakeover
      ? td('bannerNeedTakeover', { target })
      : state.paused
        ? td('bannerPaused', { target })
        : td('bannerRunning', { target, action, hotkey });

  return (
    <div
      role="status"
      aria-live="polite"
      tabIndex={0}
      data-desktop-automation-banner=""
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          void onEmergencyStop();
        }
      }}
      className="flex flex-wrap items-center gap-2.5 border-b border-[var(--border-hairline)] bg-[var(--bg-island)] px-3 py-1.5 text-[length:var(--fs-xs)] text-[var(--text-primary)]"
    >
      {state.nonUiaNeedTakeover || state.paused ? (
        <AlertTriangle className="icon-14 shrink-0 text-[var(--status-warning)]" aria-hidden="true" />
      ) : (
        <Monitor className="icon-14 shrink-0 text-[var(--status-auto)]" aria-hidden="true" />
      )}
      <span title={message} className="min-w-0 flex-1 truncate font-medium">{message}</span>
      <span className="hidden shrink-0 rounded-[var(--radius-badge)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[length:var(--fs-count)] text-[var(--text-muted)] sm:inline-flex">
        {td('hotkeyEscHint', { hotkey })}
      </span>
      {desktopAutomationButtons({ state, onTakeover, onHandback, onEmergencyStop })}
    </div>
  );
};
