import { describe, expect, it } from 'vitest';
import {
  calibrateAccentForTheme,
  contrastRatio,
  deriveThemePaletteCandidatesFromRgb,
  resolveAccentColor,
  withAccentColor,
} from '../../src/renderer/src/utils/wallpaper.js';
import { DEFAULT_HOST_APP_SETTINGS } from '../../src/shared/desktop.js';
import { getContrastForeground } from '../../src/renderer/src/utils/format.js';
import { applyAppearanceSettings } from '../../src/renderer/src/hooks/useThemeAndWindowSync.js';

const samples = [
  { r: 42, g: 98, b: 196 },
  { r: 58, g: 120, b: 224 },
  { r: 220, g: 228, b: 240 },
  { r: 180, g: 70, b: 90 },
];

describe('壁纸矿物色候选', () => {
  it.each(['neutral', 'balanced', 'vibrant'] as const)('%s 变体给出 3–4 枚唯一且对比安全的候选', (variant) => {
    for (const isDark of [false, true]) {
      const candidates = deriveThemePaletteCandidatesFromRgb(samples, variant, isDark);
      expect(candidates.length).toBeGreaterThanOrEqual(3);
      expect(candidates.length).toBeLessThanOrEqual(4);
      expect(new Set(candidates.map((item) => item.accentColor)).size).toBe(candidates.length);
      for (const candidate of candidates) {
        expect(candidate.accentColor).toMatch(/^#[0-9a-f]{6}$/);
        expect(contrastRatio(candidate.accentColor, getContrastForeground(candidate.accentColor))).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio(candidate.accentColor, candidate.surfaceColor)).toBeGreaterThanOrEqual(3);
        expect(contrastRatio(candidate.foregroundColor, candidate.surfaceColor)).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it('高亮黄色样本的候选与纸面都有 4.5:1 对比度', () => {
    const candidates = deriveThemePaletteCandidatesFromRgb([{ r: 255, g: 230, b: 12 }], 'vibrant', false);
    expect(candidates).toHaveLength(4);
    for (const { accentColor, surfaceColor } of candidates) {
      expect(contrastRatio(accentColor, surfaceColor), accentColor).toBeGreaterThanOrEqual(4.5);
    }
  });

  it.each(['#777777', '#888888'])('手输 %s 后校准应用色且实际钢印前景与面板均至少有 4.5:1 对比度', (accent) => {
    const css = new Map<string, string>();
    const root = { dataset: {}, style: { setProperty: css.set.bind(css), removeProperty: css.delete.bind(css) } } as unknown as HTMLElement;
    const input = withAccentColor(DEFAULT_HOST_APP_SETTINGS, accent);
    applyAppearanceSettings(root, input, { resolvedBaseTheme: 'light' });
    const applied = css.get('--accent')!;
    expect(input.accentColor).toBe(accent);
    expect(input.customTheme.accentColor).toBe(accent);
    expect(contrastRatio(applied, '#fcfbfa'), '校准后应用强调色对面板对比度>=4.5').toBeGreaterThanOrEqual(4.5);
    const foreground = css.get('--accent-fg')!;
    expect(contrastRatio(applied, foreground)).toBeGreaterThanOrEqual(4.5);
    expect(css.get('--accent-press-shade')).toBe(foreground === '#ffffff' ? '#000000' : '#ffffff');
  });

  it('已满足双 4.5:1 的官方强调色不被过度改写', () => {
    expect(calibrateAccentForTheme('#3f5359', 'light')).toBe('#3f5359');
    expect(calibrateAccentForTheme('#b09ba9', 'dark')).toBe('#b09ba9');
  });

  it('强调色写入同步顶层真源与旧字段镜像，读取优先顶层', () => {
    const base = {
      ...DEFAULT_HOST_APP_SETTINGS,
      customTheme: { ...DEFAULT_HOST_APP_SETTINGS.customTheme },
    };
    const next = withAccentColor(base, '#2F5D9F');
    expect(next.accentColor).toBe('#2f5d9f');
    expect(next.customTheme.accentColor).toBe('#2f5d9f');
    expect(resolveAccentColor(next)).toBe('#2f5d9f');
    expect(resolveAccentColor({ ...next, accentColor: null })).toBe('#2f5d9f');
  });
});
