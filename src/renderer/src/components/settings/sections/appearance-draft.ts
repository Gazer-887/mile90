import { outputMotionEqual, resolveOutputMotion } from '@shared/desktop.js';
import type { AppSettings } from '../../../types/bridge.js';

const TOP_LEVEL_KEYS = [
  'theme',
  'fontSize',
  'reasoningSliderEffect',
  'workingStatusStyle',
  'outputMotion',
  'accentColor',
] as const satisfies ReadonlyArray<keyof AppSettings>;

const CUSTOM_THEME_KEYS = [
  'enabled',
  'packId',
  'accentColor',
  'surfaceColor',
  'foregroundColor',
  'wallpaperAccentColor',
  'wallpaperSurfaceColor',
  'lightSurfaceColor',
  'darkSurfaceColor',
  'lightForegroundColor',
  'darkForegroundColor',
  'backgroundImageUrl',
  'backgroundVideoToken',
  'wallpaperPositionX',
  'wallpaperPositionY',
  'wallpaperZoom',
  'autoThemeFromWallpaper',
  'wallpaperVariant',
  'overlayOpacity',
  'blurPx',
  'saturation',
  'surfaceOpacity',
  'surfaceStyle',
] as const satisfies ReadonlyArray<keyof AppSettings['customTheme']>;

export function appearanceDraftEqual(a: AppSettings, b: AppSettings): boolean {
  return TOP_LEVEL_KEYS.every((key) => key === 'outputMotion'
    ? outputMotionEqual(a.outputMotion, b.outputMotion) : a[key] === b[key]) &&
    CUSTOM_THEME_KEYS.every((key) => (a.customTheme[key] ?? null) === (b.customTheme[key] ?? null));
}

/** 只把外观页拥有的字段合并到最新存档，避免草稿覆盖其它设置页的并发修改。 */
export function mergeAppearanceDraft(current: AppSettings, draft: AppSettings): AppSettings {
  const next: AppSettings = { ...current, customTheme: { ...current.customTheme } };
  for (const key of TOP_LEVEL_KEYS) Object.assign(next, {
    [key]: key === 'outputMotion' ? resolveOutputMotion(draft.outputMotion) : draft[key],
  });
  for (const key of CUSTOM_THEME_KEYS) Object.assign(next.customTheme, { [key]: draft.customTheme[key] });
  return next;
}

export interface AppearanceDraftGuard {
  dirty: boolean;
  apply: () => Promise<boolean>;
  discard: () => void;
}
