import { spawn } from 'node:child_process';
import type * as ChildProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { expect, test, vi } from 'vitest';
import {
  NativeVaultPromptDriver, resolveVaultPromptTheme, resolveVaultPromptThemeFromSettings,
  vaultPromptThemeSchema, type VaultPromptTheme,
} from '../../src/host/vault-prompt.js';

vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof ChildProcess>(), spawn: vi.fn(),
}));

const light = {
  mode: 'light', canvas: '#f3efed', surface: '#fcfbfa', inputBg: '#f6f1ef', fg: '#1f1c1e',
  fgMuted: '#6b6167', border: '#82757e', accent: '#3f5359', accentFg: '#f8f5f3', danger: '#8e3b38',
} as const;
const dark = {
  mode: 'dark', canvas: '#111013', surface: '#19171c', inputBg: '#201d24', fg: '#f2eeee',
  fgMuted: '#938b91', border: '#817683', accent: '#b09ba9', accentFg: '#141216', danger: '#df807d',
} as const;

test.each([light, dark])('$mode 默认色板与非法色回退', expected => {
  expect(resolveVaultPromptTheme(expected.mode)).toEqual(expected);
  for (const bad of ['#abc', 'red', '#12345g', '#12345678', '#123456\n', 'javascript:', null]) {
    expect(resolveVaultPromptTheme(expected.mode, bad, { fg: bad, surface: bad })).toEqual(expected);
  }
});

test('保留可读自定义色，极端灰阶校正后按钮文字对比度至少为 4.5:1', () => {
  expect(resolveVaultPromptTheme('dark', '#AABBCC', { surface: '#141414', fg: '#EEEEEE' }))
    .toEqual({ ...dark, accent: '#AABBCC', surface: '#141414', fg: '#EEEEEE' });
  const gray = (color: string) => {
    expect(color).toMatch(/^#([0-9a-f]{2})\1\1$/i);
    const v = parseInt(color.slice(1, 3), 16) / 255;
    return (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4) + 0.05;
  };
  // 取浅色文字最暗通道、深色文字最亮通道，验证对比度下界。
  expect(gray('#f3f3f3') / gray(resolveVaultPromptTheme('light', '#ffffff').accent)).toBeGreaterThanOrEqual(4.5);
  expect(gray(resolveVaultPromptTheme('dark', '#000000').accent) / gray('#161616')).toBeGreaterThanOrEqual(4.5);
});

function contrastRatio(a: string, b: string) {
  const lum = (hex: string) => {
    const ch = (i: number) => {
      const v = parseInt(hex.slice(i, i + 2), 16) / 255;
      return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * ch(1) + 0.7152 * ch(3) + 0.0722 * ch(5);
  };
  const x = lum(a), y = lum(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

const seedColors = [
  '#000000', '#ffffff', '#777777', '#808080', '#ff0000', '#00ff00', '#0000ff', '#ffff00', '#00ffff', '#ff00ff',
  '#123456', '#AABBCC', '#3f5359', '#b09ba9', '#7f7f7f', '#fef9e7', '#1a1a2e',
  ...Array.from({ length: 60 }, (_, i) => '#' + ((i * 2654435761) >>> 0).toString(16).slice(0, 6).padStart(6, '0')),
];

test('合法 accentHex 校准后 accent 与 accentFg 实际对比度恒 >= 4.5:1 且通过 strict schema', () => {
  for (const mode of ['light', 'dark'] as const) {
    for (const accent of seedColors) {
      const result = resolveVaultPromptTheme(mode, accent);
      expect(vaultPromptThemeSchema.safeParse(result).success, `${mode} ${accent}`).toBe(true);
      expect(contrastRatio(result.accent, result.accentFg), `${mode} ${accent} accent/accentFg`).toBeGreaterThanOrEqual(4.5);
    }
  }
});

test('fg/surface 覆盖在最终返回色板上成对满足对比度，冲突色值被拒且不回退破坏可读性', () => {
  for (const mode of ['light', 'dark'] as const) {
    for (const fg of seedColors.slice(0, 25)) {
      for (const surface of seedColors.slice(10, 25)) {
        const result = resolveVaultPromptTheme(mode, null, { fg, surface });
        expect(contrastRatio(result.fg, result.surface), `${mode} fg=${fg} surface=${surface}`).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio(result.fg, result.canvas)).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio(result.fg, result.inputBg)).toBeGreaterThanOrEqual(4.5);
      }
    }
  }
  expect(resolveVaultPromptTheme('light', null, { fg: '#222222', surface: '#222222' }))
    .toMatchObject({ fg: '#222222', surface: light.surface });
});

test('vaultPromptThemeSchema 严格拒绝多余字段、非 6 位 hex 与非法 mode', () => {
  expect(vaultPromptThemeSchema.safeParse(dark).success).toBe(true);
  for (const bad of [
    { ...dark, extra: '#123456' }, { ...dark, wallpaperPath: 'C:/x.png' },
    { ...dark, mode: 'system' }, { ...dark, accentFg: '#fff' }, { ...dark, danger: '#123456 ' },
  ]) expect(vaultPromptThemeSchema.safeParse(bad).success).toBe(false);
});

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const v of Object.values(value)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}

test('settings 主题解析：enabled=false 仅用顶层手选 accent 或默认，不读自定义面板/正文/壁纸字段', () => {
  const settings = deepFreeze({
    accentColor: null,
    customTheme: {
      enabled: false, accentColor: '#ff0000', surfaceColor: '#101010', foregroundColor: '#fafafa',
      lightSurfaceColor: '#222222', darkSurfaceColor: '#333333',
      lightForegroundColor: '#fafafa', darkForegroundColor: '#eeeeee',
      wallpaperAccentColor: '#00ff00', wallpaperSurfaceColor: '#123123',
      backgroundImageUrl: 'data:image/png;base64,SECRETWALLPAPER',
      backgroundVideoToken: 'wallpaper-token-secret', wallpaperPath: 'C:/Users/private/wall.jpg',
    },
  });
  for (const mode of ['light', 'dark'] as const) {
    expect(resolveVaultPromptThemeFromSettings(mode, settings)).toEqual(mode === 'dark' ? dark : light);
    const manual = resolveVaultPromptThemeFromSettings(mode, { ...settings, accentColor: '#2f6f58' });
    expect(manual.surface).toBe((mode === 'dark' ? dark : light).surface);
    expect(manual.fg).toBe((mode === 'dark' ? dark : light).fg);
    expect(contrastRatio(manual.accent, manual.accentFg)).toBeGreaterThanOrEqual(4.5);
    expect(JSON.stringify(manual)).not.toMatch(/wallpaper|SECRETWALLPAPER|Users|data:|#00ff00/i);
    expect(vaultPromptThemeSchema.safeParse(manual).success).toBe(true);
  }
});

test('settings 主题解析：enabled=true 对齐 G5-1B 分套优先、旧单值回退与手选 accent 回退', () => {
  const darkOverrides = resolveVaultPromptThemeFromSettings('dark', {
    accentColor: null,
    customTheme: {
      enabled: true, accentColor: '#2f6f58', surfaceColor: '#333333', foregroundColor: '#eeeeee',
      darkSurfaceColor: '#141414', lightSurfaceColor: '#fafafa', darkForegroundColor: '#dddddd',
    },
  });
  expect(darkOverrides).toMatchObject({
    surface: '#141414', fg: '#dddddd', accent: resolveVaultPromptTheme('dark', '#2f6f58').accent,
  });
  const lightLegacy = resolveVaultPromptThemeFromSettings('light', {
    accentColor: null,
    customTheme: {
      enabled: true, accentColor: '#2f6f58', surfaceColor: '#fdfcfb', foregroundColor: '#202020',
      darkSurfaceColor: '#141414', lightSurfaceColor: null, darkForegroundColor: '#dddddd', lightForegroundColor: null,
    },
  });
  expect(lightLegacy).toMatchObject({ surface: '#fdfcfb', fg: '#202020' });
  expect(contrastRatio(lightLegacy.fg, lightLegacy.surface)).toBeGreaterThanOrEqual(4.5);
  expect(lightLegacy.accent).toBe(resolveVaultPromptTheme('light', '#2f6f58').accent);
  // 顶层手选 accent 优先于旧字段，非法自定义色回退基底默认而不抛错
  const topFirst = resolveVaultPromptThemeFromSettings('light', {
    accentColor: '#5b529c',
    customTheme: { enabled: true, accentColor: '#ff0000', surfaceColor: 'red', foregroundColor: 'javascript:alert(1)' },
  });
  expect(topFirst.accent).toBe(resolveVaultPromptTheme('light', '#5b529c').accent);
  expect(topFirst.surface).toBe(light.surface);
  expect(topFirst.fg).toBe(light.fg);
});

async function capture(theme: unknown) {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
  vi.mocked(spawn).mockReturnValueOnce(child as unknown as ReturnType<typeof spawn>);
  const driver = new NativeVaultPromptDriver();
  vi.spyOn(driver, 'available').mockReturnValue(true);
  const pending = driver.prompt({ mode: 'add', theme: theme as VaultPromptTheme });
  const line = child.stdin.read();
  child.stdout.write('{"status":"cancelled"}');
  child.emit('close', 0);
  expect(await pending).toEqual({ status: 'cancelled' });
  return JSON.parse(line.toString());
}

test('stdin 透传合法主题，非法主题整项剥离仍发送请求', async () => {
  const request = { mode: 'add', timeoutMs: 120000 };
  expect(await capture(dark)).toEqual({ ...request, theme: dark });
  for (const bad of [
    { ...light, accent: 'javascript:' }, { ...light, fg: '#fff' }, { ...light, mode: 'system' },
    { ...light, wallpaperPath: 'private' }, { ...dark, canvas: '#123456\n' },
  ]) expect(await capture(bad)).toEqual(request);
});

const source = readFileSync('resources/vault-prompt/vault-prompt.cs', 'utf8');
test('原生解析仅接受六位颜色，标题栏使用 DWM', () => {
  expect(source).toContain('Regex.IsMatch(raw, "^#[0-9a-fA-F]{6}$")');
  expect(source).toContain('raw.Length != 7');
  expect(source).toContain('DwmSetWindowAttribute');
});

test('原生密码默认遮掩，失活重掩，禁止日志输出', () => {
  expect(source).toContain('password.UseSystemPasswordChar = true');
  expect(source).toContain('form.Deactivate += delegate { reveal.Checked = false; }');
  expect(source).not.toMatch(/\b(?:Console\.(?:Write|Error)|Debug\.|Trace\.|File\.(?:Write|Append|Create)|EventLog\.|Logger?\.)/i);
  expect(source.match(/output\.WriteLine\(/g)).toHaveLength(4);
});
