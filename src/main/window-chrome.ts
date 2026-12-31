import { nativeTheme, type BrowserWindowConstructorOptions } from 'electron';
import type { AppSettings, ThemeMode } from '../shared/desktop.js';

type BaseTheme = Exclude<ThemeMode, 'system'>;

export type InitialThemeQuery = { theme: ThemeMode | 'custom'; baseTheme: BaseTheme };

// 比内容顶栏少 1px，为主窗 40px 与副窗 38px 顶栏留出底部细线。
export const TITLE_BAR_OVERLAY_HEIGHT = { main: 39, detached: 37 } as const;

// 主窗首屏取新建页的 --pack-island，副窗取 --pack-workbench。
const TITLE_BAR_OVERLAY_COLOR = {
  main: { light: '#fcfbfa', dark: '#19171c' },
  detached: { light: '#f8f5f3', dark: '#16141a' },
} as const;

export function resolveInitialThemeQuery(
  { theme, customTheme }: Pick<AppSettings, 'theme' | 'customTheme'>,
): InitialThemeQuery {
  const baseTheme = theme === 'system'
    ? (nativeTheme.shouldUseDarkColors ? 'dark' : 'light')
    : theme;
  return { theme: customTheme.enabled ? 'custom' : theme, baseTheme };
}

export function getWindowChromeOptions(
  role: keyof typeof TITLE_BAR_OVERLAY_HEIGHT,
  baseTheme: BaseTheme,
): Pick<BrowserWindowConstructorOptions, 'backgroundColor' | 'titleBarOverlay'> {
  const dark = baseTheme === 'dark';
  const backgroundColor = dark ? '#111013' : '#f3efed';
  if (process.platform !== 'win32') return { backgroundColor };
  return {
    backgroundColor,
    titleBarOverlay: {
      color: TITLE_BAR_OVERLAY_COLOR[role][baseTheme],
      symbolColor: dark ? '#f2eeee' : '#1f1c1e',
      height: TITLE_BAR_OVERLAY_HEIGHT[role],
    },
  };
}

export function withWindowQuery(baseUrl: string, query: Record<string, string>): string {
  const url = new URL(baseUrl);
  for (const [key, value] of Object.entries(query)) {
    url.searchParams.set(key, value);
  }
  return url.toString();
}
