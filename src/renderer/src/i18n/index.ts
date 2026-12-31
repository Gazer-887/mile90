import { useSyncExternalStore } from 'react';
import { getLocale, setActiveLocale, subscribeLocale, t, type Locale } from '@shared/i18n/index.js';
import type { DesktopAppInfo, DesktopBridge } from '@shared/desktop.js';

export function observeDocumentLocale(
  bridge: (Pick<DesktopBridge, 'onThemeSettingsChanged'> & {
    getAppInfo?(): Promise<Pick<DesktopAppInfo, 'effectiveLocale'>>;
  }) | null,
  detached: boolean,
): void {
  let receivedLocale = false;
  bridge?.onThemeSettingsChanged?.((locale) => {
    if (!locale) return;
    receivedLocale = true;
    applyDocumentLocale(locale, detached);
  });
  void bridge?.getAppInfo?.().then(({ effectiveLocale }) => {
    if (!receivedLocale && effectiveLocale) applyDocumentLocale(effectiveLocale, detached);
  }).catch(() => undefined);
}

export function applyDocumentLocale(locale: Locale, detached = false): void {
  setActiveLocale(locale);
  document.documentElement.lang = locale;
  document.documentElement.dataset.locale = locale;
  document.title = t(detached ? 'main.detachedWindowTitle' : 'common.brandName');
}

export function useI18n() {
  const locale = useSyncExternalStore(subscribeLocale, getLocale, getLocale);
  return { locale, t };
}
