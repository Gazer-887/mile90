import { useEffect, useState } from 'react';
import { Globe, Plus, Search, X } from 'lucide-react';
import { useI18n } from '@renderer/i18n';
import { BrandIcon } from '../common/BrandIcon';
import { Button } from '../ui/Button';
import { IconButton } from '../ui/IconButton';
import { normalizeBrowserStartShortcut, recentLocalServices } from './browser-pane-logic';

const SHORTCUT_KEY = 'jiushililu.browser.start-shortcuts';
const SHORTCUT_CHANGED = 'jsll:browser-start-shortcuts';
const DEFAULT_SHORTCUTS = ['https://github.com/', 'https://developer.mozilla.org/', 'https://www.npmjs.com/'];
const COMMON_PORTS = [3000, 5173, 8080];
const SHORTCUT_LIMIT = 12;

function readShortcuts(): string[] {
  try {
    const raw = window.localStorage.getItem(SHORTCUT_KEY);
    if (raw === null) return DEFAULT_SHORTCUTS;
    const values: unknown = JSON.parse(raw);
    if (!Array.isArray(values)) return DEFAULT_SHORTCUTS;
    return [...new Set(values.flatMap((value) =>
      typeof value === 'string' ? normalizeBrowserStartShortcut(value) ?? [] : []))].slice(0, SHORTCUT_LIMIT);
  } catch {
    return DEFAULT_SHORTCUTS;
  }
}

interface BrowserStartPageProps {
  address: string;
  busy: boolean;
  recentUrls: string[];
  onChangeAddress: (value: string) => void;
  onSubmitAddress: () => void;
  onNavigate: (url: string) => void;
  onRemoveRecent: (url: string) => void;
  onClearHistory: () => void;
}

export function BrowserStartPage({
  address, busy, recentUrls, onChangeAddress, onSubmitAddress, onNavigate, onRemoveRecent, onClearHistory,
}: BrowserStartPageProps) {
  const { t } = useI18n();
  const [shortcuts, setShortcuts] = useState(readShortcuts);
  const [shortcutDraft, setShortcutDraft] = useState<string | null>(null);
  const [shortcutError, setShortcutError] = useState(false);
  const recentServices = recentLocalServices(recentUrls).slice(0, 5);
  const services = [
    ...recentServices,
    ...COMMON_PORTS.filter((port) => !recentServices.some((item) => item.port === port))
      .map((port) => ({ port, url: `http://localhost:${port}` })),
  ];

  useEffect(() => {
    const sync = () => setShortcuts(readShortcuts());
    const onStorage = (event: StorageEvent) => {
      if (event.key === SHORTCUT_KEY || event.key === null) sync();
    };
    window.addEventListener('storage', onStorage);
    window.addEventListener(SHORTCUT_CHANGED, sync);
    return () => {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener(SHORTCUT_CHANGED, sync);
    };
  }, []);

  const save = (next: string[]) => {
    setShortcuts(next);
    try {
      window.localStorage.setItem(SHORTCUT_KEY, JSON.stringify(next));
      window.dispatchEvent(new Event(SHORTCUT_CHANGED));
    } catch {
      // 无本地存储时，当前页仍可使用这些快捷入口。
    }
  };

  const closeShortcut = () => {
    setShortcutDraft(null);
    setShortcutError(false);
  };

  return (
    <div className="absolute inset-0 overflow-auto px-4 py-7 @[520px]/browser-pane:px-8 @[520px]/browser-pane:py-10" data-testid="browser-start-page">
      <div className="mx-auto w-full max-w-lg space-y-5">
        <div className="flex flex-col items-center gap-4">
          <BrandIcon size={42} />
          <form className="flex w-full items-center gap-2 rounded-[var(--radius-control)] border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-3 py-2.5 focus-within:border-[var(--accent)]" onSubmit={(event) => {
            event.preventDefault();
            if (!busy) onSubmitAddress();
          }}>
            <Search className="icon-16 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
            <input value={address} onChange={(event) => onChangeAddress(event.target.value)}
              aria-label={t('workbench.browserOmnibox')} placeholder={t('workbench.browserOmnibox')}
              className="min-w-0 flex-1 bg-transparent text-[var(--text-primary)] outline-none" />
          </form>
        </div>

        <section className="space-y-2 border-t border-[var(--border-hairline)] pt-3">
          <div className="flex flex-wrap items-center justify-between gap-1">
            <h3 className="text-[length:var(--fs-xs)] font-medium text-[var(--text-secondary)]">{t('workbench.browserShortcuts')}</h3>
            <IconButton label={t('workbench.browserAddShortcut')} size="sm" disabled={shortcuts.length >= SHORTCUT_LIMIT}
              onClick={() => { setShortcutDraft(''); setShortcutError(false); }}>
              <Plus className="icon-14" aria-hidden="true" />
            </IconButton>
          </div>
          {shortcutDraft !== null ? (
            <form className="flex flex-wrap items-center gap-2" onSubmit={(event) => {
              event.preventDefault();
              const next = normalizeBrowserStartShortcut(shortcutDraft);
              if (!next) { setShortcutError(true); return; }
              if (!shortcuts.includes(next) && shortcuts.length < SHORTCUT_LIMIT) save([...shortcuts, next]);
              closeShortcut();
            }}>
              <input value={shortcutDraft} onChange={(event) => { setShortcutDraft(event.target.value); setShortcutError(false); }}
                aria-label={t('workbench.browserShortcutAddress')} aria-invalid={shortcutError || undefined}
                placeholder="example.com" maxLength={2048}
                className="min-w-[100px] flex-1 rounded-[var(--radius-control)] border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-2 py-1 text-[length:var(--fs-xs)]" />
              <Button type="submit" size="sm">{t('workbench.browserAddShortcut')}</Button>
              <IconButton label={t('settings.a.cancel')} size="sm" onClick={closeShortcut}><X className="icon-14" aria-hidden="true" /></IconButton>
              {shortcutError ? <p role="alert" className="w-full text-[length:var(--fs-xs)] text-[var(--status-danger)]">{t('workbench.browserInvalidAddress')}</p> : null}
            </form>
          ) : null}
          <ul className="grid grid-cols-1 gap-1.5 @[300px]/browser-pane:grid-cols-2">
            {shortcuts.map((url) => (
              <li key={url} className="flex min-w-0 items-center rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-canvas)]">
                <button type="button" disabled={busy} onClick={() => onNavigate(url)} title={url}
                  className="flex min-w-0 flex-1 items-center gap-2 px-2 py-1.5 text-left text-[length:var(--fs-xs)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]">
                  <Globe className="icon-14 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
                  <span className="truncate">{new URL(url).host}</span>
                </button>
                <IconButton label={t('workbench.browserRemoveShortcut', { site: new URL(url).host })} size="sm"
                  onClick={() => save(shortcuts.filter((item) => item !== url))}>
                  <X className="icon-12" aria-hidden="true" />
                </IconButton>
              </li>
            ))}
          </ul>
        </section>

        <section className="space-y-2 border-t border-[var(--border-hairline)] pt-3">
          <h3 className="text-[length:var(--fs-xs)] font-medium text-[var(--text-secondary)]">{t('workbench.browserLocalLaunch')}</h3>
          <div className="flex flex-wrap gap-1.5">
            {services.map(({ port, url }) => (
              <Button key={port} size="sm" variant="secondary" title={url} disabled={busy} onClick={() => onNavigate(url)}>
                {new URL(url).host}
              </Button>
            ))}
          </div>
        </section>

        {recentUrls.length > 0 ? (
          <section className="space-y-2 border-t border-[var(--border-hairline)] pt-3">
            <div className="flex flex-wrap items-center justify-between gap-1">
              <h3 className="text-[length:var(--fs-xs)] font-medium text-[var(--text-secondary)]">{t('workbench.browserRecent')}</h3>
              <Button size="sm" variant="ghost" onClick={onClearHistory}>{t('workbench.browserClearRecent')}</Button>
            </div>
            <ul className="grid gap-1">
              {recentUrls.map((url) => (
                <li key={url} className="flex min-w-0 items-center">
                  <button type="button" disabled={busy} title={url} onClick={() => onNavigate(url)}
                    className="min-w-0 flex-1 truncate rounded px-2 py-1 text-left text-[length:var(--fs-xs)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]">{url}</button>
                  <IconButton label={t('workbench.browserRemoveRecent', { site: new URL(url).host })} size="sm" onClick={() => onRemoveRecent(url)}>
                    <X className="icon-12" aria-hidden="true" />
                  </IconButton>
                </li>
              ))}
            </ul>
          </section>
        ) : null}
      </div>
    </div>
  );
}
