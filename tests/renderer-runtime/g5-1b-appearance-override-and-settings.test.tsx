import {
  FakeBrowserEnv,
  activeUnmounts,
  browserFixture,
  extractNodeText,
  findElements,
  mountReactTree,
} from './plan18-stage2-ui-harness';
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import en from '../../src/shared/i18n/locales/en-US/settings.js';
import zh from '../../src/shared/i18n/locales/zh-CN/settings.js';
import { setActiveLocale, t } from '../../src/shared/i18n/index.js';
import {
  DEFAULT_HOST_APP_SETTINGS,
  type AppSettings,
  type AppSettingsPatch,
} from '../../src/shared/desktop.js';
import { applyAppearanceSettings } from '../../src/renderer/src/hooks/useThemeAndWindowSync.js';
import { DropdownItem } from '../../src/renderer/src/components/ui/DropdownMenu.js';
import { AppearanceSettingsPane } from '../../src/renderer/src/components/settings/sections/AppearanceSettingsPane.js';
import * as wallpaper from '../../src/renderer/src/utils/wallpaper.js';
import {
  persistSettingsOrThrow,
  sanitizeSettings,
} from '../../src/renderer/src/services/host-bridge.js';
import {
  __resetEffectiveThemeVersionForTests,
  getEffectiveThemeVersion,
  subscribeEffectiveThemeVersion,
} from '../../src/renderer/src/utils/theme-version.js';
import type { AppearanceDraftGuard } from '../../src/renderer/src/components/settings/sections/appearance-draft.js';

vi.mock('@renderer/components/ui/Slider', () => ({
  Slider: ({ ariaLabel, value }: { ariaLabel?: string; value?: number }) => (
    <input type="range" aria-label={ariaLabel} value={value} readOnly />
  ),
}));

beforeEach(() => {
  setActiveLocale('zh-CN');
  __resetEffectiveThemeVersionForTests();
});

afterEach(() => {
  for (const fn of activeUnmounts.splice(0)) fn();
  browserFixture.activeEnv?.restore();
  browserFixture.activeEnv = null;
  vi.restoreAllMocks();
  setActiveLocale('zh-CN');
});

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

function surfaceRoot() {
  const css = new Map<string, string>();
  const root: {
    dataset: Record<string, string>;
    style: { setProperty: (k: string, v: string) => void; removeProperty: (k: string) => void };
    ownerDocument?: { documentElement: unknown };
  } = {
    dataset: {},
    style: {
      setProperty: (key, value) => { css.set(key, value); },
      removeProperty: (key) => { css.delete(key); },
    },
  };
  root.ownerDocument = { documentElement: root };
  return { css, root: root as unknown as HTMLElement };
}

function hueDistance(aHex: string, bHex: string): number {
  const a = wallpaper.hexToRgb(aHex)!;
  const b = wallpaper.hexToRgb(bHex)!;
  const ha = wallpaper.rgbToHsl(a.r, a.g, a.b).h;
  const hb = wallpaper.rgbToHsl(b.r, b.g, b.b).h;
  const raw = Math.abs(ha - hb);
  return Math.min(raw, 360 - raw);
}

function baseSettings(patch: Partial<AppSettings> = {}): AppSettings {
  return {
    ...structuredClone(DEFAULT_HOST_APP_SETTINGS),
    ...patch,
    customTheme: {
      ...structuredClone(DEFAULT_HOST_APP_SETTINGS.customTheme),
      ...patch.customTheme,
    },
  };
}

const richSettings = baseSettings({
  theme: 'light',
  fontSize: 19,
  fontFamily: 'Segoe UI',
  defaultShell: 'git-bash',
  workingStatusStyle: 'minimal',
  accentColor: '#1255cd',
  customTheme: {
    ...DEFAULT_HOST_APP_SETTINGS.customTheme,
    enabled: true,
    autoThemeFromWallpaper: true,
    accentColor: '#1255cd',
    wallpaperAccentColor: '#ffac00',
    wallpaperSurfaceColor: '#ffeeee',
    lightSurfaceColor: '#ffeedd',
    darkSurfaceColor: '#223344',
    lightForegroundColor: '#331122',
    darkForegroundColor: '#eeddcc',
    surfaceColor: '#ddffff',
    foregroundColor: '#123123',
    backgroundImageUrl: 'data:image/png;base64,AA==',
    blurPx: 18,
  },
});

function clickButton(tree: React.ReactNode, label: string) {
  const matches = findElements(tree, (el) =>
    el.type === 'button' && typeof el.props.onClick === 'function' &&
    extractNodeText(el).trim() === label);
  expect(matches, `button ${label}`).toHaveLength(1);
  (matches[0]!.props.onClick as (event?: unknown) => void)({
    preventDefault() {},
    stopPropagation() {},
  });
}

function clickAria(tree: React.ReactNode, ariaLabel: string) {
  const matches = findElements(tree, (el) =>
    el.type === 'button' && typeof el.props.onClick === 'function' &&
    el.props['aria-label'] === ariaLabel);
  expect(matches, `aria button ${ariaLabel}`).toHaveLength(1);
  (matches[0]!.props.onClick as (event?: unknown) => void)({
    preventDefault() {},
    stopPropagation() {},
  });
}

function chooseRadio(tree: React.ReactNode, groupLabel: string, optionLabel: string) {
  const groups = findElements(tree, (el) =>
    el.type === 'div' && el.props.role === 'radiogroup' && el.props['aria-label'] === groupLabel);
  expect(groups, `radiogroup ${groupLabel}`).toHaveLength(1);
  const radios = findElements(groups[0]!, (el) => el.type === 'button' && el.props.role === 'radio');
  const target = radios.find((el) => extractNodeText(el).trim() === optionLabel);
  expect(target, `${groupLabel}/${optionLabel}`).toBeTruthy();
  (target!.props.onClick as () => void)();
}

function controlInput(tree: React.ReactNode, ariaLabel: string, value: string) {
  const inputs = findElements(tree, (el) => el.type === 'input' && el.props['aria-label'] === ariaLabel);
  expect(inputs, `input ${ariaLabel}`).toHaveLength(1);
  (inputs[0]!.props.onChange as (event: unknown) => void)({ target: { value } });
}

function previewAccent(tree: React.ReactNode): string {
  const bars = findElements(tree, (el) =>
    el.type === 'span' && el.props.className === 'h-1 w-3/4 rounded-full');
  expect(bars).toHaveLength(1);
  return (bars[0]!.props.style as React.CSSProperties).backgroundColor!;
}

interface HostProps {
  initial: AppSettings;
  onPersist: (next: AppSettings, prev: AppSettings) => Promise<AppSettings | null>;
  guardRef: { current: AppearanceDraftGuard | null };
}

function SettingsHost({ initial, onPersist, guardRef }: HostProps) {
  const [settings, setSettings] = React.useState(initial);
  const latestRef = React.useRef(settings);
  const propRef = React.useRef(settings);
  const saveRef = React.useRef<Promise<boolean> | null>(null);
  if (propRef.current !== settings) {
    propRef.current = settings;
    if (!saveRef.current) latestRef.current = settings;
  }

  const updateSettingsLatest = React.useCallback((updater: (current: AppSettings) => AppSettings) => {
    const save = async () => {
      const prev = latestRef.current;
      const next = updater(prev);
      try {
        const saved = await onPersist(next, prev);
        if (!saved) return false;
        latestRef.current = saved;
        setSettings(saved);
        return true;
      } catch {
        return false;
      }
    };
    const pending = saveRef.current;
    const result = pending ? pending.then(save) : save();
    saveRef.current = result;
    return result.finally(() => {
      if (saveRef.current === result) saveRef.current = null;
    });
  }, [onPersist]);

  return (
    <AppearanceSettingsPane
      visible
      open
      initialSection="general"
      settings={settings}
      updateSettingsLatest={updateSettingsLatest}
      onDraftGuardChange={(next) => { guardRef.current = next; }}
    />
  );
}

function mountPane(initialInput: AppSettings) {
  const hostState = { current: structuredClone(initialInput) };
  const initial = sanitizeSettings(initialInput);

  let failNext = false;
  const updateSettingsIpc = vi.fn(async (patch: AppSettingsPatch) => {
    if (failNext) {
      failNext = false;
      throw new Error('fixture save failed');
    }
    const customTheme = { ...hostState.current.customTheme };
    for (const [key, value] of Object.entries(patch.customTheme ?? {})) {
      if (value !== undefined) (customTheme as Record<string, unknown>)[key] = value;
    }
    const merged = structuredClone(hostState.current);
    Object.assign(merged, patch);
    merged.customTheme = customTheme;
    merged.updatedAt = new Date().toISOString();
    hostState.current = merged;
    return structuredClone(merged);
  });
  const pickWallpaperVideo = vi.fn(async () => ({ canceled: true, token: null }));
  const removeWallpaper = vi.fn();
  const deleteWallpaperFile = vi.fn();
  const bridge = { updateSettings: updateSettingsIpc, pickWallpaperVideo, removeWallpaper, deleteWallpaperFile };
  expect(Object.keys(bridge)).toEqual([
    'updateSettings', 'pickWallpaperVideo', 'removeWallpaper', 'deleteWallpaperFile',
  ]);
  const env = new FakeBrowserEnv(bridge);
  browserFixture.activeEnv = env;
  const guardRef: { current: AppearanceDraftGuard | null } = { current: null };
  const mounted = mountReactTree(
    <SettingsHost
      initial={initial}
      onPersist={(next, prev) => persistSettingsOrThrow(next, prev)}
      guardRef={guardRef}
    />,
  );
  activeUnmounts.push(() => mounted.unmount());
  const tree = () => {
    mounted.flush();
    return mounted.tree;
  };
  const guard = () => {
    expect(guardRef.current).toBeTruthy();
    return guardRef.current!;
  };
  return {
    env,
    mounted,
    tree,
    guard,
    readHost: () => structuredClone(hostState.current),
    hostSnapshot: () => JSON.stringify(hostState.current),
    initial,
    updateSettingsIpc,
    pickWallpaperVideo,
    removeWallpaper,
    deleteWallpaperFile,
    failNextSave: () => { failNext = true; },
  };
}

async function flushAsync(mounted: { flush: () => void }) {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  mounted.flush();
}

it.each(['light', 'dark'] as const)('%s 校准保留色相守恒与双 4.5:1 对比度，不改动原始 hex', (base) => {
  const island = base === 'light' ? '#fcfbfa' : '#19171c';
  for (const hex of ['#ffe099', '#143273', '#00ffff', '#f90045', '#7148b0', '#ff3b1f', '#00d4ff', '#1255cd']) {
    const input = deepFreeze(baseSettings({ accentColor: hex }));
    applyAppearanceSettings(surfaceRoot().root, input, { resolvedBaseTheme: base });
    const result = wallpaper.calibrateAccentForTheme(hex, base);
    expect(result).toMatch(/^#[0-9a-f]{6}$/);
    expect(hueDistance(result, hex)).toBeLessThan(3.5);
    expect(wallpaper.contrastRatio(result, wallpaper.getAccentForeground(result))).toBeGreaterThanOrEqual(4.5);
    expect(wallpaper.contrastRatio(result, island)).toBeGreaterThanOrEqual(4.5);
    expect(input.accentColor).toBe(hex);
  }
  const official = base === 'dark' ? '#b09ba9' : '#3f5359';
  expect(wallpaper.calibrateAccentForTheme('red', base)).toBe(official);
  expect(wallpaper.calibrateAccentForTheme('#123', base)).toBe(official);
  expect(wallpaper.calibrateAccentForTheme(official, base)).toBe(official);
});

it('无彩色中灰只调明度收敛到同一可读阈值，深浅默认色同步第五代', () => {
  for (const base of ['light', 'dark'] as const) {
    const island = base === 'light' ? '#fcfbfa' : '#19171c';
    for (const gray of ['#777777', '#888888', '#ffffff', '#000000']) {
      const out = wallpaper.calibrateAccentForTheme(gray, base);
      const rgb = wallpaper.hexToRgb(out)!;
      expect(rgb.r).toBe(rgb.g);
      expect(rgb.g).toBe(rgb.b);
      expect(wallpaper.contrastRatio(out, island)).toBeGreaterThanOrEqual(4.5);
      expect(wallpaper.contrastRatio(out, wallpaper.getAccentForeground(out))).toBeGreaterThanOrEqual(4.5);
    }
  }
  expect(wallpaper.calibrateAccentForTheme('#777777', 'light'))
    .toBe(wallpaper.calibrateAccentForTheme('#888888', 'light'));
  expect(wallpaper.deriveThemePaletteFromRgb([], 'balanced', true))
    .toEqual({ accentColor: '#b09ba9', surfaceColor: '#19171c', foregroundColor: '#f2eeee' });
  expect(wallpaper.deriveThemePaletteFromRgb([{ r: 230, g: 40, b: 10 }], 'balanced', false).foregroundColor)
    .toBe('#1f1c1e');
  expect(wallpaper.deriveThemePaletteFromRgb([{ r: 230, g: 40, b: 10 }], 'balanced', true).foregroundColor)
    .toBe('#f2eeee');
});

it('关闭自定义外观暂停壁纸/面板/正文/材质且深冻结配置零改动，重开完整恢复，语义色不被写入', () => {
  for (const base of ['light', 'dark'] as const) {
    const frozen = deepFreeze(structuredClone(richSettings));
    const snapshot = structuredClone(frozen);
    const { css, root } = surfaceRoot();
    css.set('--status-danger', '#b54249');
    css.set('--chart-series-1', '#257474');
    css.set('--stamp-info', '#2f5d9f');
    const apply = (enabled: boolean) => applyAppearanceSettings(
      root,
      { ...frozen, customTheme: { ...frozen.customTheme, enabled } },
      { resolvedBaseTheme: base },
    );

    apply(true);
    expect(root.dataset.hasWallpaper).toBe('true');
    expect(root.dataset.theme).toBe('custom');
    expect(css.get('--custom-blur-px')).toBe('18px');
    expect(css.get('--accent')).toBe(wallpaper.calibrateAccentForTheme(frozen.customTheme.wallpaperAccentColor!, base));
    const enabledAccent = css.get('--accent');
    const enabledSurface = css.get('--custom-surface-base');

    apply(false);
    expect(root.dataset.hasWallpaper, '关闭自定义外观暂停壁纸').toBe('false');
    expect(root.dataset.theme).toBe(base);
    expect(
      wallpaper.resolveAppearanceColors({ ...frozen, customTheme: { ...frozen.customTheme, enabled: false } }, base).surfaceColor,
      '停用态解析面板色为空',
    ).toBeNull();
    expect(css.get('--accent')).toBe(wallpaper.calibrateAccentForTheme(frozen.accentColor!, base));
    expect(css.has('--custom-surface-base'), '关闭自定义外观移除自定义面板色').toBe(false);
    expect([...css.keys()].filter((key) => key.startsWith('--custom-'))).toEqual([]);

    apply(true);
    expect(css.get('--accent')).toBe(enabledAccent);
    expect(css.get('--custom-surface-base')).toBe(enabledSurface);
    expect(css.get('--status-danger')).toBe('#b54249');
    expect(css.get('--chart-series-1')).toBe('#257474');
    expect(css.get('--stamp-info')).toBe('#2f5d9f');
    expect(frozen).toEqual(snapshot);

    const noManual = deepFreeze(baseSettings({
      accentColor: null,
      customTheme: { ...DEFAULT_HOST_APP_SETTINGS.customTheme, enabled: false },
    }));
    applyAppearanceSettings(root, noManual, { resolvedBaseTheme: base });
    expect(css.has('--accent')).toBe(false);
    expect(css.has('--accent-fg')).toBe(false);
    expect(css.has('--accent-press-shade')).toBe(false);
  }
});

it('面板与正文按浅深分套优先、旧单值回退、壁纸面板色兜底，跨基底残留壁纸面板色被拒绝', () => {
  const { css, root } = surfaceRoot();
  const apply = (ct: Partial<AppSettings['customTheme']>, base: 'light' | 'dark') => {
    applyAppearanceSettings(root, baseSettings({
      accentColor: '#1255cd',
      customTheme: { ...richSettings.customTheme, ...ct },
    }), { resolvedBaseTheme: base });
  };

  apply({}, 'light');
  expect(css.get('--custom-surface-base'), '当前基底分套面板色优先').toBe('#ffeedd');
  expect(css.get('--custom-fg')).toBe('#331122');
  apply({}, 'dark');
  expect(css.get('--custom-surface-base')).toBe('#223344');
  expect(css.get('--custom-fg')).toBe('#eeddcc');

  apply({ lightSurfaceColor: null, lightForegroundColor: null }, 'light');
  expect(css.get('--custom-surface-base')).toBe('#ddffff');
  expect(css.get('--custom-fg')).toBe('#123123');

  apply({
    lightSurfaceColor: null, surfaceColor: null,
    lightForegroundColor: null, foregroundColor: null,
  }, 'light');
  expect(css.get('--custom-surface-base')).toBe('#ffeeee');
  expect(css.has('--custom-fg')).toBe(false);
  expect(css.get('--accent')).toBe(wallpaper.calibrateAccentForTheme('#ffac00', 'light'));
  expect(css.get('--accent')).not.toBe(wallpaper.calibrateAccentForTheme('#1255cd', 'light'));

  apply({ wallpaperSurfaceColor: '#f5eeee', darkSurfaceColor: null, surfaceColor: null }, 'dark');
  expect(css.has('--custom-surface-base'), '跨基底残留壁纸面板色不生效').toBe(false);
  expect(css.has('--custom-elevated-base')).toBe(false);

  apply({ wallpaperSurfaceColor: '#221e2a', lightSurfaceColor: null, surfaceColor: null }, 'light');
  expect(css.has('--custom-surface-base')).toBe(false);

  applyAppearanceSettings(root, richSettings, { resolvedBaseTheme: 'light', detached: true });
  expect(root.dataset.hasWallpaper).toBe('false');
  expect(css.get('--custom-surface-base')).toBe(richSettings.customTheme.lightSurfaceColor);
});

it('主题签名只对实际生效颜色推进版本，独立窗与主窗读取同一组生效令牌', () => {
  const main = surfaceRoot();
  const listener = vi.fn();
  const stop = subscribeEffectiveThemeVersion(listener);
  try {
    applyAppearanceSettings(main.root, richSettings, { resolvedBaseTheme: 'light' });
    expect(getEffectiveThemeVersion()).toBe(1);
    applyAppearanceSettings(main.root, {
      ...richSettings,
      customTheme: { ...richSettings.customTheme, darkSurfaceColor: '#000001' },
    }, { resolvedBaseTheme: 'light' });
    expect(getEffectiveThemeVersion()).toBe(1);
    applyAppearanceSettings(main.root, {
      ...richSettings,
      customTheme: { ...richSettings.customTheme, lightSurfaceColor: '#efe9dd' },
    }, { resolvedBaseTheme: 'light' });
    expect(getEffectiveThemeVersion()).toBe(2);
    expect(listener).toHaveBeenCalledTimes(2);

    const detached = surfaceRoot();
    applyAppearanceSettings(detached.root, {
      ...richSettings,
      customTheme: { ...richSettings.customTheme, lightSurfaceColor: '#efe9dd' },
    }, { resolvedBaseTheme: 'light', detached: true });
    expect(detached.root.dataset.themeVersion).toBe('3');
    for (const key of ['--accent', '--accent-fg', '--custom-surface-base', '--custom-fg']) {
      expect(detached.css.get(key)).toBe(main.css.get(key));
    }
  } finally {
    stop();
  }
});

it('清洗与分享保留六色并拒绝非法色值，停用时不误造手选 accentColor，分享不含壁纸引用', () => {
  expect(sanitizeSettings(richSettings).customTheme).toMatchObject(richSettings.customTheme);
  expect(sanitizeSettings({
    ...richSettings,
    customTheme: { ...richSettings.customTheme, enabled: false },
  }).accentColor, '停用自定义外观保留手选 accentColor').toBe('#1255cd');
  expect(sanitizeSettings({
    accentColor: undefined,
    customTheme: { ...richSettings.customTheme, enabled: false, accentColor: '#654321' },
  }).accentColor).toBeNull();
  const dirtyColors = sanitizeSettings({
    customTheme: { ...DEFAULT_HOST_APP_SETTINGS.customTheme, lightSurfaceColor: '#abc', darkSurfaceColor: 'red' },
  });
  expect(dirtyColors.customTheme.lightSurfaceColor).toBeNull();
  expect(dirtyColors.customTheme.darkSurfaceColor).toBeNull();

  const raw = wallpaper.serializeAppearanceConfig(richSettings.customTheme, 'light');
  expect(raw).not.toMatch(/data:image|backgroundImageUrl|backgroundVideoToken/);
  const parsed = wallpaper.parseAppearanceConfig(raw);
  expect(parsed.ok).toBe(true);
  if (parsed.ok) {
    for (const key of [
      'wallpaperAccentColor', 'wallpaperSurfaceColor', 'lightSurfaceColor',
      'darkSurfaceColor', 'lightForegroundColor', 'darkForegroundColor',
      'accentColor', 'surfaceColor', 'foregroundColor',
    ] as const) {
      expect(parsed.customTheme[key]).toBe(richSettings.customTheme[key]);
    }
    expect(parsed.customTheme).not.toHaveProperty('backgroundImageUrl');
    expect(parsed.customTheme).not.toHaveProperty('backgroundVideoToken');
  }
  for (const key of [
    'wallpaperAccentColor', 'wallpaperSurfaceColor', 'lightSurfaceColor',
    'darkSurfaceColor', 'lightForegroundColor', 'darkForegroundColor',
  ] as const) {
    expect(wallpaper.parseAppearanceConfig(raw.replace(richSettings.customTheme[key]!, '#abc')).ok).toBe(false);
  }
});

it('字体下拉真实展开/点选/放弃走绝对像素样本，主题色样与焦点环合规且不波及其他 DropdownItem 调用点', () => {
  const env = mountPane(richSettings);
  const fontLabel = t('settings.a.appearance.fontSize');
  expect(findElements(env.tree(), (el) => el.props.role === 'menuitem')).toHaveLength(0);
  const trigger = findElements(env.tree(), (el) => el.type === 'button' && el.props['aria-label'] === fontLabel);
  expect(trigger).toHaveLength(1);
  (trigger[0]!.props.onClick as (event?: unknown) => void)({});
  env.mounted.flush();

  const items = findElements(env.tree(), (el) => el.type === 'button' && el.props.role === 'menuitem');
  expect(items).toHaveLength(9);
  for (let i = 0; i < items.length; i += 1) {
    const size = 12 + i;
    const sample = `中文 Aa 123 · ${size} px`;
    const styled = findElements(items[i]!, (el) =>
      el.type === 'div' && (el.props.style as React.CSSProperties | undefined)?.fontSize !== undefined);
    expect(styled, sample).toHaveLength(1);
    expect(styled[0]!.props.style, `字号 ${size}px 绝对像素样本`).toEqual({ fontSize: `${size}px`, lineHeight: 1.35 });
    expect(extractNodeText(styled[0]!)).toBe(sample);
    expect(String(items[i]!.props.className)).toContain('min-h-[32px]');
  }

  (items[items.length - 1]!.props.onClick as () => void)();
  env.mounted.flush();
  expect(env.guard().dirty).toBe(true);
  expect(env.updateSettingsIpc).not.toHaveBeenCalled();
  expect(findElements(env.tree(), (el) => el.props.role === 'menuitem')).toHaveLength(0);
  clickButton(env.tree(), t('settings.a.appearance.discardDraft'));
  env.mounted.flush();
  expect(env.guard().dirty).toBe(false);
  const triggerAfter = findElements(env.tree(), (el) => el.type === 'button' && el.props['aria-label'] === fontLabel);
  expect(extractNodeText(triggerAfter[0]!)).toContain('19 px');

  const themeGroup = findElements(env.tree(), (el) =>
    el.type === 'div' && el.props.role === 'radiogroup' && el.props['aria-label'] === t('settings.a.appearance.theme'));
  const themeButtons = findElements(themeGroup[0]!, (el) => el.type === 'button' && el.props.role === 'radio');
  expect(themeButtons).toHaveLength(3);
  const backgrounds = new Set<string>();
  for (const button of themeButtons) {
    const dots = findElements(button, (el) =>
      el.type === 'span' && String(el.props['aria-hidden']) === 'true' &&
      (el.props.style as React.CSSProperties | undefined)?.width === 12);
    expect(dots).toHaveLength(1);
    const dot = dots[0]!;
    expect(dot.props.style).toMatchObject({ width: 12, height: 12 });
    expect(String(dot.props.className).split(' ')).toContain('border');
    expect(String(dot.props.className)).toContain('border-[var(--border-strong)]');
    backgrounds.add(String((dot.props.style as React.CSSProperties).background));
  }
  expect(backgrounds.size).toBe(3);

  const hexInput = findElements(env.tree(), (el) =>
    el.type === 'input' && el.props['aria-label'] === t('settings.a.appearance.accentHexValue'))[0]!;
  expect(String(hexInput.props.className)).not.toContain('focus:outline-none');
  expect(String(hexInput.props.className)).toContain('focus:outline-2');

  const plainSelect = vi.fn();
  const plain = mountReactTree(<DropdownItem title="普通项" onSelect={plainSelect} />);
  activeUnmounts.push(() => plain.unmount());
  const plainRow = findElements(plain.tree, (el) => el.type === 'button')[0]!;
  expect(String(plainRow.props.className)).not.toContain('min-h-[32px]');
  const plainTitle = findElements(plain.tree, (el) => el.type === 'div' && extractNodeText(el) === '普通项')[0]!;
  expect(plainTitle.props.style).toBeUndefined();
  (plainRow.props.onClick as () => void)();
  expect(plainSelect).toHaveBeenCalledTimes(1);
});

it('面板与正文浅深分套在真实页面各自记忆，切回已应用状态再放弃不退回最初存档，单项重置只清当前基底与旧字段', async () => {
  const env = mountPane(baseSettings({
    ...richSettings,
    customTheme: { ...richSettings.customTheme, autoThemeFromWallpaper: false },
  }));
  clickButton(env.tree(), t('settings.a.appearance.surfaces'));

  controlInput(env.tree(), t('settings.a.appearance.backgroundPicker'), '#ffeedd');
  controlInput(env.tree(), t('settings.a.appearance.foregroundPicker'), '#331122');
  chooseRadio(env.tree(), t('settings.a.appearance.theme'), t('settings.a.appearance.dark'));
  env.mounted.flush();
  controlInput(env.tree(), t('settings.a.appearance.backgroundPicker'), '#223344');
  controlInput(env.tree(), t('settings.a.appearance.foregroundPicker'), '#eeddcc');
  chooseRadio(env.tree(), t('settings.a.appearance.theme'), t('settings.a.appearance.light'));
  env.mounted.flush();
  chooseRadio(env.tree(), t('settings.a.appearance.theme'), t('settings.a.appearance.dark'));
  await env.guard().apply();
  env.mounted.flush();

  const stored = env.readHost();
  expect(stored.customTheme).toMatchObject({
    lightSurfaceColor: '#ffeedd', darkSurfaceColor: '#223344',
    lightForegroundColor: '#331122', darkForegroundColor: '#eeddcc',
    surfaceColor: '#ddffff', foregroundColor: '#123123',
  });
  expect(stored.accentColor).toBe('#1255cd');
  expect(stored.fontSize).toBe(19);

  chooseRadio(env.tree(), t('settings.a.appearance.theme'), t('settings.a.appearance.light'));
  env.mounted.flush();
  expect(env.guard().dirty).toBe(true);
  clickButton(env.tree(), t('settings.a.appearance.discardDraft'));
  env.mounted.flush();
  expect(env.guard().dirty).toBe(false);
  expect(env.readHost().theme).toBe('dark');

  const cssLight = surfaceRoot();
  applyAppearanceSettings(cssLight.root, stored, { resolvedBaseTheme: 'light' });
  expect(cssLight.css.get('--custom-surface-base')).toBe('#ffeedd');
  const cssDark = surfaceRoot();
  applyAppearanceSettings(cssDark.root, stored, { resolvedBaseTheme: 'dark' });
  expect(cssDark.css.get('--custom-surface-base')).toBe('#223344');
  expect(cssDark.css.get('--custom-fg')).toBe('#eeddcc');

  chooseRadio(env.tree(), t('settings.a.appearance.theme'), t('settings.a.appearance.dark'));
  env.mounted.flush();
  clickAria(env.tree(), t('settings.a.appearance.resetBackground'));
  clickAria(env.tree(), t('settings.a.appearance.resetForeground'));
  expect(env.updateSettingsIpc).toHaveBeenCalledTimes(1);
  await env.guard().apply();
  const resetStored = env.readHost();
  expect(resetStored.customTheme).toMatchObject({
    lightSurfaceColor: '#ffeedd', lightForegroundColor: '#331122',
    darkSurfaceColor: null, darkForegroundColor: null,
    surfaceColor: null, foregroundColor: null,
  });
  expect(resetStored.accentColor).toBe('#1255cd');
});

it('恢复默认只进草稿、可放弃、保存失败保留草稿可重试，成功后只经 updateSettings 落库且零删除接口调用', async () => {
  const env = mountPane(richSettings);
  const hostBefore = env.hostSnapshot();

  clickButton(env.tree(), t('settings.a.appearance.resetAppearance'));
  env.mounted.flush();
  expect(env.guard().dirty).toBe(true);
  expect(env.updateSettingsIpc, '恢复默认未点应用不写宿主').not.toHaveBeenCalled();
  expect(env.hostSnapshot()).toBe(hostBefore);

  clickButton(env.tree(), t('settings.a.appearance.discardDraft'));
  env.mounted.flush();
  expect(env.guard().dirty).toBe(false);
  expect(env.hostSnapshot()).toBe(hostBefore);

  clickButton(env.tree(), t('settings.a.appearance.resetAppearance'));
  env.mounted.flush();
  env.failNextSave();
  expect(await env.guard().apply()).toBe(false);
  env.mounted.flush();
  expect(env.guard().dirty).toBe(true);
  expect(env.hostSnapshot(), '保存失败宿主数据不变').toBe(hostBefore);

  expect(await env.guard().apply()).toBe(true);
  env.mounted.flush();
  expect(env.guard().dirty).toBe(false);
  expect(env.updateSettingsIpc).toHaveBeenCalledTimes(2);

  const stored = env.readHost();
  expect(stored.customTheme, '恢复默认应用后六色与壁纸材质回默认').toEqual(DEFAULT_HOST_APP_SETTINGS.customTheme);
  expect(stored.accentColor).toBeNull();
  expect(stored.theme).toBe(richSettings.theme);
  expect(stored.fontSize).toBe(19);
  expect(stored.fontFamily).toBe(richSettings.fontFamily);
  expect(stored.defaultShell).toBe('git-bash');
  expect(stored.workingStatusStyle).toBe('minimal');
  expect(env.pickWallpaperVideo).not.toHaveBeenCalled();
  expect(env.removeWallpaper).not.toHaveBeenCalled();
  expect(env.deleteWallpaperFile).not.toHaveBeenCalled();
  for (const call of env.updateSettingsIpc.mock.calls) {
    expect(call[0]).not.toHaveProperty('updatedAt');
  }
});

it('壁纸取色只写两个派生字段且不覆写手选；手调面板保持自动取色；候选色点选中/暂停/重选状态真实', async () => {
  const initial = baseSettings({
    ...richSettings,
    customTheme: { ...richSettings.customTheme, autoThemeFromWallpaper: false, wallpaperAccentColor: null, wallpaperSurfaceColor: null },
  });
  const env = mountPane(initial);
  const derived = [
    { accentColor: '#2f6f58', surfaceColor: '#eaf4ef', foregroundColor: '#000000' },
    { accentColor: '#7c4dff', surfaceColor: '#f1ecff', foregroundColor: '#000000' },
  ];
  const reply = Promise.withResolvers<wallpaper.DerivedWallpaperPalette[]>();
  const sample = vi.spyOn(wallpaper, 'extractWallpaperPaletteCandidates').mockReturnValueOnce(reply.promise);

  chooseRadio(env.tree(), t('settings.a.appearance.accent'), t('settings.a.appearance.accentWallpaper'));
  clickButton(env.tree(), t('settings.a.appearance.surfaces'));
  controlInput(env.tree(), t('settings.a.appearance.backgroundPicker'), '#bb9988');
  expect(sample).toHaveBeenCalledTimes(1);

  reply.resolve(derived);
  await flushAsync(env.mounted);
  await env.guard().apply();
  expect(env.updateSettingsIpc).toHaveBeenCalledTimes(1);
  const firstPatch = env.updateSettingsIpc.mock.calls[0]![0];
  expect(firstPatch).not.toHaveProperty('updatedAt');
  expect(firstPatch.customTheme).toMatchObject({
    wallpaperAccentColor: derived[0]!.accentColor,
    wallpaperSurfaceColor: derived[0]!.surfaceColor,
    lightSurfaceColor: '#bb9988',
    darkSurfaceColor: richSettings.customTheme.darkSurfaceColor,
    lightForegroundColor: richSettings.customTheme.lightForegroundColor,
    darkForegroundColor: richSettings.customTheme.darkForegroundColor,
  });
  const saved = env.readHost();
  expect(saved.customTheme.wallpaperAccentColor).toBe(derived[0]!.accentColor);
  expect(saved.customTheme.wallpaperSurfaceColor).toBe(derived[0]!.surfaceColor);
  expect(saved.customTheme.lightSurfaceColor).toBe('#bb9988');
  expect(saved.customTheme.darkSurfaceColor).toBe(richSettings.customTheme.darkSurfaceColor);
  expect(saved.customTheme.lightForegroundColor).toBe(richSettings.customTheme.lightForegroundColor);
  expect(saved.customTheme.foregroundColor, '壁纸取色不覆写正文色').toBe(richSettings.customTheme.foregroundColor);
  expect(saved.customTheme.autoThemeFromWallpaper).toBe(true);
  expect(saved.accentColor).toBe(richSettings.accentColor);
  expect(saved.customTheme.accentColor).toBe(richSettings.customTheme.accentColor);

  const applied = surfaceRoot();
  applyAppearanceSettings(applied.root, saved, { resolvedBaseTheme: 'light' });
  expect(applied.css.get('--custom-surface-base')).toBe('#bb9988');
  expect(applied.css.get('--accent')).toBe(wallpaper.calibrateAccentForTheme(derived[0]!.accentColor, 'light'));

  const secondLabel = t('settings.a.appearance.chooseAccent', { color: derived[1]!.accentColor });
  const chip = findElements(env.tree(), (el) => el.type === 'button' && el.props['aria-label'] === secondLabel);
  expect(chip).toHaveLength(1);
  expect(chip[0]!.props['aria-pressed']).toBe(false);
  (chip[0]!.props.onClick as () => void)();
  env.mounted.flush();
  expect(findElements(env.tree(), (el) => el.type === 'button' && el.props['aria-label'] === secondLabel)[0]!.props['aria-pressed']).toBe(true);
  expect(previewAccent(env.tree())).toBe(wallpaper.calibrateAccentForTheme(derived[1]!.accentColor, 'light'));

  const switchBtn = findElements(env.tree(), (el) =>
    el.type === 'button' && el.props.role === 'switch' &&
    el.props['aria-label'] === t('settings.a.appearance.customAppearance'))[0]!;
  (switchBtn.props.onClick as () => void)();
  env.mounted.flush();
  const pausedChip = findElements(env.tree(), (el) => el.type === 'button' && el.props['aria-label'] === secondLabel)[0]!;
  expect(pausedChip.props['aria-pressed']).toBe(false);

  (pausedChip.props.onClick as () => void)();
  await env.guard().apply();
  const reChosen = env.readHost();
  expect(reChosen.customTheme.enabled).toBe(true);
  expect(reChosen.customTheme.autoThemeFromWallpaper).toBe(true);
  expect(reChosen.customTheme.wallpaperAccentColor).toBe(derived[1]!.accentColor);
  expect(reChosen.customTheme.lightSurfaceColor).toBe('#bb9988');
  expect(reChosen.accentColor).toBe(richSettings.accentColor);
});

it('paletteRequestRef 丢弃过期基底/变体回包与已切回手选预设后的迟到回包', async () => {
  const initial = baseSettings({
    ...richSettings,
    customTheme: {
      ...richSettings.customTheme, wallpaperAccentColor: null, wallpaperSurfaceColor: null,
      lightSurfaceColor: null, surfaceColor: null,
    },
  });
  const env = mountPane(initial);
  const slow = Promise.withResolvers<wallpaper.DerivedWallpaperPalette[]>();
  const fast = Promise.withResolvers<wallpaper.DerivedWallpaperPalette[]>();
  const late = Promise.withResolvers<wallpaper.DerivedWallpaperPalette[]>();
  const paletteSlow = [{ accentColor: '#aa3355', surfaceColor: '#f9eef1', foregroundColor: '#111111' }];
  const paletteFast = [{ accentColor: '#2266bb', surfaceColor: '#eef3fb', foregroundColor: '#111111' }];
  const paletteLate = [{ accentColor: '#22aa66', surfaceColor: '#ebf9f1', foregroundColor: '#111111' }];
  const spy = vi.spyOn(wallpaper, 'extractWallpaperPaletteCandidates')
    .mockReturnValueOnce(slow.promise)
    .mockReturnValueOnce(fast.promise)
    .mockReturnValueOnce(late.promise);

  clickButton(env.tree(), t('settings.a.appearance.surfaces'));
  clickButton(env.tree(), t('settings.a.appearance.compositionEffects'));
  const variantGroup = t('settings.a.appearance.matchWallpaper');
  chooseRadio(env.tree(), variantGroup, t('settings.a.appearance.muted'));
  chooseRadio(env.tree(), variantGroup, t('settings.a.appearance.vibrant'));
  expect(spy).toHaveBeenCalledTimes(2);

  fast.resolve(paletteFast);
  await flushAsync(env.mounted);
  expect(previewAccent(env.tree()), '快请求先回先生效').toBe(wallpaper.calibrateAccentForTheme(paletteFast[0]!.accentColor, 'light'));
  slow.resolve(paletteSlow);
  await flushAsync(env.mounted);
  expect(previewAccent(env.tree()), '过期慢请求回包被丢弃').toBe(wallpaper.calibrateAccentForTheme(paletteFast[0]!.accentColor, 'light'));

  chooseRadio(env.tree(), variantGroup, t('settings.a.appearance.muted'));
  expect(spy).toHaveBeenCalledTimes(3);
  chooseRadio(env.tree(), t('settings.a.appearance.accent'), t('settings.a.appearance.accentPreset'));
  env.mounted.flush();
  late.resolve(paletteLate);
  await flushAsync(env.mounted);

  await env.guard().apply();
  const saved = env.readHost();
  expect(saved.customTheme.autoThemeFromWallpaper).toBe(false);
  expect(saved.customTheme.wallpaperVariant).toBe('neutral');
  expect(saved.customTheme.wallpaperAccentColor).toBe(paletteFast[0]!.accentColor);
  expect(saved.accentColor).not.toBe(paletteLate[0]!.accentColor);
  expect(saved.accentColor).toBe(saved.customTheme.accentColor);
});

it('语言自称与真实挂载树无 dark 死类、导入框与 Hex 框焦点环可见', () => {
  expect(en.languageZhCN).toBe('简体中文');
  expect(en.languageEnUS).toBe('English');
  expect(zh.languageZhCN).toBe('简体中文');
  expect(zh.languageEnUS).toBe('English');

  const env = mountPane(richSettings);
  clickButton(env.tree(), t('settings.a.appearance.surfaces'));
  clickButton(env.tree(), t('settings.a.appearance.importSettings'));
  const textareas = findElements(env.tree(), (el) => el.type === 'textarea');
  expect(textareas).toHaveLength(1);
  expect(String(textareas[0]!.props.className)).not.toContain('focus:outline-none');
  expect(String(textareas[0]!.props.className)).toContain('focus:outline-2');

  const allClasses = findElements(env.tree(), (el) => typeof el.props.className === 'string')
    .map((el) => String(el.props.className));
  expect(allClasses.length).toBeGreaterThan(30);
  expect(allClasses.filter((cls) => /(?:^|\s)dark:[a-z0-9-]+/.test(cls))).toEqual([]);
});
