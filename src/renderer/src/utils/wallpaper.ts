import { t } from '@shared/i18n/index.js';
import type {
  AppSettings,
  AppearancePackId,
  CustomThemeConfig,
  ThemeMode,
  WallpaperPaletteVariant,
} from '../types/bridge.js';
import { getContrastForeground } from './format.js';

export interface PackThemeSwatches {
  canvas: string;
  island: string;
  subtle: string;
  text: string;
  accent: string;
}

export interface ThemePackMeta {
  id: AppearancePackId;
  name: string;
  description: string;
  light: PackThemeSwatches;
  dark: PackThemeSwatches;
}

const HUAXIN_NEUTRAL_SWATCHES: Pick<ThemePackMeta, 'light' | 'dark'> = {
  light: {
    canvas: '#f3efed',
    island: '#fcfbfa',
    subtle: '#f5f1ef',
    text: '#1f1c1e',
    accent: '#3f5359',
  },
  dark: {
    canvas: '#111013',
    island: '#19171c',
    subtle: '#221f26',
    text: '#f2eeee',
    accent: '#b09ba9',
  },
};

export const THEME_PACKS: Record<AppearancePackId, ThemePackMeta> = {
  neutral: {
    id: 'neutral',
    get name() { return t('workbench.wallpaperBaseName'); },
    get description() { return t('workbench.wallpaperBaseDescription'); },
    ...HUAXIN_NEUTRAL_SWATCHES,
  },
  graphite: {
    id: 'neutral',
    get name() { return t('workbench.wallpaperBaseName'); },
    get description() { return t('workbench.wallpaperLegacyDescription'); },
    ...HUAXIN_NEUTRAL_SWATCHES,
  },
  'warm-clay': {
    id: 'neutral',
    get name() { return t('workbench.wallpaperBaseName'); },
    get description() { return t('workbench.wallpaperLegacyDescription'); },
    ...HUAXIN_NEUTRAL_SWATCHES,
  },
};

export interface RgbColor {
  r: number;
  g: number;
  b: number;
}

export function hexToRgb(hex: string): RgbColor | null {
  const clean = hex.trim().replace('#', '');
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return null;
  return {
    r: parseInt(clean.slice(0, 2), 16),
    g: parseInt(clean.slice(2, 4), 16),
    b: parseInt(clean.slice(4, 6), 16),
  };
}

function clampByte(v: number): number {
  return Math.min(255, Math.max(0, Math.round(v)));
}

export function rgbToHex(r: number, g: number, b: number): string {
  const toHex = (n: number) => clampByte(n).toString(16).padStart(2, '0');
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

export function mixHex(hexA: string, hexB: string, ratioB: number): string {
  const a = hexToRgb(hexA);
  const b = hexToRgb(hexB);
  if (!a || !b) return hexA;
  const t = Math.min(1, Math.max(0, ratioB));
  return rgbToHex(
    a.r * (1 - t) + b.r * t,
    a.g * (1 - t) + b.g * t,
    a.b * (1 - t) + b.b * t,
  );
}

export function relativeLuminance(rgb: RgbColor): number {
  const toLin = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * toLin(rgb.r) + 0.7152 * toLin(rgb.g) + 0.0722 * toLin(rgb.b);
}

export function contrastRatio(hexA: string, hexB: string): number {
  const a = hexToRgb(hexA);
  const b = hexToRgb(hexB);
  if (!a || !b) return 1;
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const lighter = Math.max(la, lb);
  const darker = Math.min(la, lb);
  return (lighter + 0.05) / (darker + 0.05);
}

export function getAccentForeground(accent: string): string {
  if (contrastRatio(accent, '#ffffff') >= 4.5) return '#ffffff';
  return contrastRatio(accent, '#111827') >= 4.5 ? '#111827' : '#000000';
}

export function rgbToHsl(r: number, g: number, b: number): { h: number; s: number; l: number } {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  if (max === min) {
    return { h: 0, s: 0, l };
  }
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h: number;
  if (max === rn) {
    h = (gn - bn) / d + (gn < bn ? 6 : 0);
  } else if (max === gn) {
    h = (bn - rn) / d + 2;
  } else {
    h = (rn - gn) / d + 4;
  }
  return { h: (h / 6) * 360, s, l };
}

export function hslToRgb(h: number, s: number, l: number): RgbColor {
  const hn = ((h % 360) + 360) % 360 / 360;
  if (s === 0) {
    const v = Math.round(l * 255);
    return { r: v, g: v, b: v };
  }
  const hue2rgb = (p: number, q: number, t: number) => {
    let tn = t;
    if (tn < 0) tn += 1;
    if (tn > 1) tn -= 1;
    if (tn < 1 / 6) return p + (q - p) * 6 * tn;
    if (tn < 1 / 2) return q;
    if (tn < 2 / 3) return p + (q - p) * (2 / 3 - tn) * 6;
    return p;
  };
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  return {
    r: Math.round(hue2rgb(p, q, hn + 1 / 3) * 255),
    g: Math.round(hue2rgb(p, q, hn) * 255),
    b: Math.round(hue2rgb(p, q, hn - 1 / 3) * 255),
  };
}

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const OFFICIAL_ACCENT_FG = { light: '#f8f5f3', dark: '#141216' } as const;

export function calibrateAccentForTheme(hex: string, resolvedBaseTheme: 'light' | 'dark'): string {
  const { island, accent } = HUAXIN_NEUTRAL_SWATCHES[resolvedBaseTheme];
  const rgb = HEX_COLOR_RE.test(hex) && hexToRgb(hex);
  if (!rgb) return accent;
  const dark = resolvedBaseTheme === 'dark';
  const foreground = OFFICIAL_ACCENT_FG[resolvedBaseTheme];
  const readable = (color: string) =>
    contrastRatio(color, island) >= 4.5 && contrastRatio(color, foreground) >= 4.5;
  if (readable(hex)) return hex;

  // 固定色相和饱和度，在量化后的 RGB 上二分找最接近原色的合格明度。
  const { h, s, l } = rgbToHsl(rgb.r, rgb.g, rgb.b);
  let near = l;
  let far = dark ? 1 : 0;
  let result = dark ? '#ffffff' : '#000000';
  for (let i = 0; i < 12; i++) {
    const mid = (near + far) / 2;
    const { r, g, b } = hslToRgb(h, s, mid);
    const candidate = rgbToHex(r, g, b);
    if (readable(candidate)) {
      far = mid;
      result = candidate;
    } else {
      near = mid;
    }
  }
  return result;
}

export function resolveAppearanceColors(
  settings: Pick<AppSettings, 'accentColor' | 'customTheme'>,
  base: 'light' | 'dark',
  manualAccent: string | null = resolveAccentColor(settings),
) {
  const ct = settings.customTheme;
  const dark = base === 'dark';
  const manualSurface = (dark ? ct.darkSurfaceColor : ct.lightSurfaceColor) ?? ct.surfaceColor;
  const manualForeground = (dark ? ct.darkForegroundColor : ct.lightForegroundColor) ?? ct.foregroundColor;
  const auto = ct.enabled && ct.autoThemeFromWallpaper;
  const source = auto && ct.wallpaperAccentColor && HEX_COLOR_RE.test(ct.wallpaperAccentColor)
    ? ct.wallpaperAccentColor
    : ct.enabled ? manualAccent : settings.accentColor;
  // 壁纸面板色按基底抽取；跟随系统切明暗或跨窗沿用旧缓存时，不把另一基底的面板色压进当前正文。
  const wallpaperSurface = auto && ct.wallpaperSurfaceColor &&
    HEX_COLOR_RE.test(ct.wallpaperSurfaceColor) &&
    contrastRatio(ct.wallpaperSurfaceColor, HUAXIN_NEUTRAL_SWATCHES[base].island) < 1.5
    ? ct.wallpaperSurfaceColor
    : null;
  return {
    manualSurface,
    manualForeground,
    accentColor: source ? calibrateAccentForTheme(source, base) : null,
    surfaceColor: ct.enabled ? manualSurface ?? wallpaperSurface : null,
    foregroundColor: ct.enabled ? manualForeground : null,
  };
}

export interface DerivedWallpaperPalette {
  accentColor: string;
  surfaceColor: string;
  foregroundColor: string;
}

/** 强调色唯一解析入口：新配置读顶层，旧配置回退自定义外观字段。 */
export function resolveAccentColor(settings: Pick<AppSettings, 'accentColor' | 'customTheme'>): string {
  return settings.accentColor ?? settings.customTheme.accentColor;
}

/** 所有强调色写入都同时更新顶层真源与旧字段镜像，避免永久遮蔽。 */
export function withAccentColor<T extends Pick<AppSettings, 'accentColor' | 'customTheme'>>(
  settings: T,
  accentColor: string,
): T {
  const normalized = accentColor.trim().toLowerCase();
  return {
    ...settings,
    accentColor: normalized,
    customTheme: { ...settings.customTheme, accentColor: normalized },
  };
}

export function deriveThemePaletteFromRgb(
  samples: RgbColor[],
  variant: WallpaperPaletteVariant,
  isDark: boolean,
  hueOffset = 0,
): DerivedWallpaperPalette {
  if (samples.length === 0) {
    const swatches = isDark ? HUAXIN_NEUTRAL_SWATCHES.dark : HUAXIN_NEUTRAL_SWATCHES.light;
    return { accentColor: swatches.accent, surfaceColor: swatches.island, foregroundColor: swatches.text };
  }

  const BUCKETS = 12;
  const bucketWeight = new Array<number>(BUCKETS).fill(0);
  const bucketSin = new Array<number>(BUCKETS).fill(0);
  const bucketCos = new Array<number>(BUCKETS).fill(0);
  const bucketSatSum = new Array<number>(BUCKETS).fill(0);

  let totalWeight = 0;
  let fallbackR = 0;
  let fallbackG = 0;
  let fallbackB = 0;

  for (const px of samples) {
    fallbackR += px.r;
    fallbackG += px.g;
    fallbackB += px.b;
    const { h, s, l } = rgbToHsl(px.r, px.g, px.b);
    if (l < 0.08 || l > 0.94 || s < 0.12) continue;
    const midScore = 1 - Math.abs(l - 0.5) * 1.35;
    const w = Math.max(0.05, s * s * Math.max(0.15, midScore));
    const idx = Math.floor(((h % 360) + 360) % 360 / (360 / BUCKETS)) % BUCKETS;
    const rad = (h * Math.PI) / 180;
    bucketWeight[idx] += w;
    bucketSin[idx] += Math.sin(rad) * w;
    bucketCos[idx] += Math.cos(rad) * w;
    bucketSatSum[idx] += s * w;
    totalWeight += w;
  }

  let dominantHue: number;
  let avgSat: number;

  if (totalWeight > 0) {
    let bestIdx = 0;
    for (let i = 1; i < BUCKETS; i += 1) {
      if (bucketWeight[i]! > bucketWeight[bestIdx]!) {
        bestIdx = i;
      }
    }
    const bw = bucketWeight[bestIdx] ?? 1;
    const angle = Math.atan2(bucketSin[bestIdx] ?? 0, bucketCos[bestIdx] ?? 1);
    dominantHue = ((angle * 180) / Math.PI + 360) % 360;
    avgSat = (bucketSatSum[bestIdx] ?? 0) / bw;
  } else {
    const n = samples.length;
    const hsl = rgbToHsl(fallbackR / n, fallbackG / n, fallbackB / n);
    dominantHue = hsl.h;
    avgSat = Math.min(0.25, hsl.s);
  }

  dominantHue = ((dominantHue + hueOffset) % 360 + 360) % 360;

  const isMonochrome = avgSat < 0.1;

  let targetSat: number;
  let surfaceMixRatio: number;
  if (variant === 'neutral') {
    targetSat = isMonochrome ? 0.04 : Math.min(0.28, Math.max(0.14, avgSat * 0.45));
    surfaceMixRatio = 0.025;
  } else if (variant === 'vibrant') {
    targetSat = isMonochrome ? 0.08 : Math.min(0.62, Math.max(0.5, avgSat * 1.05));
    surfaceMixRatio = 0.075;
  } else {
    targetSat = isMonochrome ? 0.06 : Math.min(0.56, Math.max(0.3, avgSat * 0.85));
    surfaceMixRatio = 0.045;
  }
  if (!isMonochrome) targetSat = Math.min(0.62, Math.max(0.16, targetSat));

  let accentLightness = Math.min(
    isDark ? 0.82 : 0.46,
    Math.max(isDark ? 0.58 : 0.26,
      isDark
        ? variant === 'vibrant'
          ? 0.68
          : variant === 'neutral'
            ? 0.78
            : 0.72
        : variant === 'vibrant'
          ? 0.42
          : variant === 'neutral'
            ? 0.28
            : 0.36),
  );

  // 构造柔和表面色，确保与文字有高对比
  const surfaceBase = isDark ? '#19171c' : '#fcfbfa';
  const tintRgb = hslToRgb(dominantHue, Math.min(0.55, targetSat), isDark ? 0.38 : 0.62);
  const tintHex = rgbToHex(tintRgb.r, tintRgb.g, tintRgb.b);
  const surfaceColor = isMonochrome
    ? surfaceBase
    : mixHex(surfaceBase, tintHex, surfaceMixRatio);

  const foregroundColor = (isDark ? HUAXIN_NEUTRAL_SWATCHES.dark : HUAXIN_NEUTRAL_SWATCHES.light).text;

  // 确保强调色与其按钮前景，以及与表面色都保持清晰辨识
  let accentRgb = hslToRgb(dominantHue, targetSat, accentLightness);
  let accentColor = rgbToHex(accentRgb.r, accentRgb.g, accentRgb.b);
  for (let step = 0; step < 10; step += 1) {
    const fg = getContrastForeground(accentColor);
    const btnContrast = contrastRatio(accentColor, fg);
    const surfContrast = contrastRatio(accentColor, surfaceColor);
    if (btnContrast >= 4.5 && surfContrast >= 4.5) break;
    accentLightness = Math.min(
      isDark ? 0.86 : 0.5,
      Math.max(isDark ? 0.54 : 0.2, accentLightness + (isDark ? 0.035 : -0.035)),
    );
    accentRgb = hslToRgb(dominantHue, targetSat, accentLightness);
    accentColor = rgbToHex(accentRgb.r, accentRgb.g, accentRgb.b);
  }

  return {
    accentColor,
    surfaceColor,
    foregroundColor,
  };
}

export function deriveThemePaletteCandidatesFromRgb(
  samples: RgbColor[],
  variant: WallpaperPaletteVariant,
  isDark: boolean,
): DerivedWallpaperPalette[] {
  const offsets = [0, -24, 24, 48];
  const seen = new Set<string>();
  const candidates: DerivedWallpaperPalette[] = [];
  for (const offset of offsets) {
    const palette = deriveThemePaletteFromRgb(samples, variant, isDark, offset);
    if (seen.has(palette.accentColor)) continue;
    seen.add(palette.accentColor);
    candidates.push(palette);
  }
  return candidates;
}

function sampleCanvas(canvas: HTMLCanvasElement): RgbColor[] {
  const size = 32;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return [];
  const data = ctx.getImageData(0, 0, size, size).data;
  const samples: RgbColor[] = [];
  for (let i = 0; i < data.length; i += 4) {
    const alpha = data[i + 3] ?? 255;
    if (alpha < 128) continue;
    samples.push({ r: data[i] ?? 0, g: data[i + 1] ?? 0, b: data[i + 2] ?? 0 });
  }
  return samples;
}

export async function extractWallpaperPaletteCandidates(
  imageUrl: string,
  variant: WallpaperPaletteVariant,
  isDark: boolean,
): Promise<DerivedWallpaperPalette[] | null> {
  if (typeof document === 'undefined' || typeof Image === 'undefined') return null;
  const trimmed = imageUrl.trim();
  if (!trimmed.startsWith('data:image/')) return null;

  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = 32;
        canvas.height = 32;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) return resolve(null);
        ctx.drawImage(img, 0, 0, 32, 32);
        const samples = sampleCanvas(canvas);
        resolve(samples.length > 0 ? deriveThemePaletteCandidatesFromRgb(samples, variant, isDark) : null);
      } catch {
        resolve(null);
      }
    };
    img.onerror = () => resolve(null);
    img.src = trimmed;
  });
}

export async function extractWallpaperPalette(
  imageUrl: string,
  variant: WallpaperPaletteVariant,
  isDark: boolean,
): Promise<DerivedWallpaperPalette | null> {
  return (await extractWallpaperPaletteCandidates(imageUrl, variant, isDark))?.[0] ?? null;
}

/** 视频壁纸只采首帧：不播放、不保留路径，令牌 URL 由宿主按登记映射解析。 */
export async function extractWallpaperVideoPaletteCandidates(
  videoUrl: string,
  variant: WallpaperPaletteVariant,
  isDark: boolean,
): Promise<DerivedWallpaperPalette[] | null> {
  if (typeof document === 'undefined' || typeof window === 'undefined' || typeof HTMLVideoElement === 'undefined') return null;
  const trimmed = videoUrl.trim();
  if (!trimmed.startsWith('jiushililu-wallpaper://video/')) return null;

  return new Promise((resolve) => {
    const video = document.createElement('video');
    let settled = false;
    const finish = (value: DerivedWallpaperPalette[] | null) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      video.onloadeddata = null;
      video.onerror = null;
      video.removeAttribute('src');
      video.load();
      resolve(value);
    };
    const timer = window.setTimeout(() => finish(null), 8000);
    video.muted = true;
    video.playsInline = true;
    video.preload = 'auto';
    video.crossOrigin = 'anonymous';
    video.onloadeddata = () => {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = 32;
        canvas.height = 32;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) return finish(null);
        ctx.drawImage(video, 0, 0, 32, 32);
        const samples = sampleCanvas(canvas);
        finish(samples.length > 0 ? deriveThemePaletteCandidatesFromRgb(samples, variant, isDark) : null);
      } catch {
        finish(null);
      }
    };
    video.onerror = () => finish(null);
    video.src = trimmed;
  });
}

export const APPEARANCE_EXPORT_PREFIX = 'jsll-appearance-v1:';
const MAX_APPEARANCE_IMPORT_LENGTH = 4096;

const OPTIONAL_COLORS = [
  'wallpaperAccentColor',
  'wallpaperSurfaceColor',
  'lightSurfaceColor',
  'darkSurfaceColor',
  'lightForegroundColor',
  'darkForegroundColor',
] as const;

export function serializeAppearanceConfig(
  customTheme: CustomThemeConfig,
  theme?: ThemeMode,
): string {
  const payload = {
    v: 1,
    ...(theme ? { theme } : {}),
    packId: customTheme.packId,
    accentColor: customTheme.accentColor,
    surfaceColor: customTheme.surfaceColor,
    foregroundColor: customTheme.foregroundColor,
    ...Object.fromEntries(OPTIONAL_COLORS.map((key) => {
      const color = customTheme[key];
      if (color != null && !HEX_COLOR_RE.test(color)) throw new Error(t('settings.validationHex'));
      return [key, color ?? null];
    })),
    wallpaperPositionX: customTheme.wallpaperPositionX,
    wallpaperPositionY: customTheme.wallpaperPositionY,
    wallpaperZoom: customTheme.wallpaperZoom,
    autoThemeFromWallpaper: customTheme.autoThemeFromWallpaper,
    wallpaperVariant: customTheme.wallpaperVariant,
    overlayOpacity: customTheme.overlayOpacity,
    blurPx: customTheme.blurPx,
    saturation: customTheme.saturation,
    surfaceOpacity: customTheme.surfaceOpacity,
    surfaceStyle: customTheme.surfaceStyle,
  };
  return `${APPEARANCE_EXPORT_PREFIX}${JSON.stringify(payload)}`;
}

export type ParseAppearanceResult =
  | {
      ok: true;
      theme?: ThemeMode;
      customTheme: Partial<CustomThemeConfig>;
    }
  | {
      ok: false;
      error: string;
    };

export function parseAppearanceConfig(raw: string): ParseAppearanceResult {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: t('workbench.wallpaperConfigEmpty') };
  }
  if (trimmed.length > MAX_APPEARANCE_IMPORT_LENGTH) {
    return { ok: false, error: t('workbench.wallpaperConfigTooLong') };
  }
  if (!trimmed.startsWith(APPEARANCE_EXPORT_PREFIX)) {
    return {
      ok: false,
      error: t('workbench.wallpaperConfigMissingPrefix', { prefix: APPEARANCE_EXPORT_PREFIX }),
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed.slice(APPEARANCE_EXPORT_PREFIX.length));
  } catch {
    return { ok: false, error: t('workbench.wallpaperConfigInvalidJson') };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: t('workbench.wallpaperConfigInvalidShape') };
  }

  const obj = parsed as Record<string, unknown>;
  if ('backgroundImageUrl' in obj && obj.backgroundImageUrl !== null) {
    return { ok: false, error: t('workbench.wallpaperConfigImageUnsupported') };
  }

  const customTheme: Partial<CustomThemeConfig> = { enabled: true };
  for (const key of OPTIONAL_COLORS) {
    const color = obj[key];
    if (color != null && (typeof color !== 'string' || !HEX_COLOR_RE.test(color))) {
      return { ok: false, error: t('settings.validationHex') };
    }
    customTheme[key] = color?.toLowerCase() ?? null;
  }
  let theme: ThemeMode | undefined;

  if (obj.theme === 'light' || obj.theme === 'dark' || obj.theme === 'system') {
    theme = obj.theme;
  }
  if (obj.packId === 'neutral' || obj.packId === 'graphite' || obj.packId === 'warm-clay') {
    customTheme.packId = 'neutral';
  }
  if (typeof obj.accentColor === 'string' && HEX_COLOR_RE.test(obj.accentColor)) {
    customTheme.accentColor = obj.accentColor.toLowerCase();
  }
  if (obj.surfaceColor === null) {
    customTheme.surfaceColor = null;
  } else if (typeof obj.surfaceColor === 'string' && HEX_COLOR_RE.test(obj.surfaceColor)) {
    customTheme.surfaceColor = obj.surfaceColor.toLowerCase();
  }
  if (obj.foregroundColor === null) {
    customTheme.foregroundColor = null;
  } else if (typeof obj.foregroundColor === 'string' && HEX_COLOR_RE.test(obj.foregroundColor)) {
    customTheme.foregroundColor = obj.foregroundColor.toLowerCase();
  }
  if (typeof obj.wallpaperPositionX === 'number' && Number.isFinite(obj.wallpaperPositionX)) {
    customTheme.wallpaperPositionX = Math.min(100, Math.max(0, Math.round(obj.wallpaperPositionX)));
  }
  if (typeof obj.wallpaperPositionY === 'number' && Number.isFinite(obj.wallpaperPositionY)) {
    customTheme.wallpaperPositionY = Math.min(100, Math.max(0, Math.round(obj.wallpaperPositionY)));
  }
  if (typeof obj.wallpaperZoom === 'number' && Number.isFinite(obj.wallpaperZoom)) {
    customTheme.wallpaperZoom = Math.min(10, Math.max(1, Math.round(obj.wallpaperZoom * 100) / 100));
  }
  if (typeof obj.autoThemeFromWallpaper === 'boolean') {
    customTheme.autoThemeFromWallpaper = obj.autoThemeFromWallpaper;
  }
  if (
    obj.wallpaperVariant === 'neutral' ||
    obj.wallpaperVariant === 'balanced' ||
    obj.wallpaperVariant === 'vibrant'
  ) {
    customTheme.wallpaperVariant = obj.wallpaperVariant;
  }
  if (typeof obj.overlayOpacity === 'number' && Number.isFinite(obj.overlayOpacity)) {
    customTheme.overlayOpacity = Math.min(0.95, Math.max(0, obj.overlayOpacity));
  }
  if (typeof obj.blurPx === 'number' && Number.isFinite(obj.blurPx)) {
    customTheme.blurPx = Math.min(30, Math.max(0, Math.round(obj.blurPx)));
  }
  if (typeof obj.saturation === 'number' && Number.isFinite(obj.saturation)) {
    customTheme.saturation = Math.min(140, Math.max(40, Math.round(obj.saturation)));
  }
  if (typeof obj.surfaceOpacity === 'number' && Number.isFinite(obj.surfaceOpacity)) {
    customTheme.surfaceOpacity = Math.min(1, Math.max(0.45, Math.round(obj.surfaceOpacity * 100) / 100));
  }
  if (obj.surfaceStyle === 'solid' || obj.surfaceStyle === 'frosted') {
    customTheme.surfaceStyle = obj.surfaceStyle;
  }

  return { ok: true, theme, customTheme };
}
