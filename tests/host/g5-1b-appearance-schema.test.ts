import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { AppSettingsStore, appSettingsPatchSchema } from '../../src/host/app-settings-schema.js';
import { DEFAULT_HOST_APP_SETTINGS } from '../../src/shared/desktop.js';

const colors = {
  wallpaperAccentColor: '#123456', wallpaperSurfaceColor: '#abcdef',
  lightSurfaceColor: '#fedcba', darkSurfaceColor: '#234567',
  lightForegroundColor: '#112233', darkForegroundColor: '#ABCDEF',
};
const empty = Object.fromEntries(Object.keys(colors).map((key) => [key, null]));
const dirs: string[] = [];

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'g5-appearance-'));
  dirs.push(dir);
  const file = path.join(dir, 'settings.json');
  const old = structuredClone(DEFAULT_HOST_APP_SETTINGS);
  for (const key of Object.keys(colors)) Reflect.deleteProperty(old.customTheme, key);
  fs.writeFileSync(file, JSON.stringify(old));
  return { file, store: new AppSettingsStore(file) };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

it('旧存档缺省六色，旧补丁仍可提交', () => {
  const { store } = fixture();
  expect(store.load().customTheme).toMatchObject(empty);
  expect(store.update({ customTheme: { enabled: true } }).customTheme).toMatchObject({ ...empty, enabled: true });
});

it.each(Object.keys(colors))('%s 的非法色值在补丁和存档中均拒绝', (key) => {
  const { store, file } = fixture();
  const data = store.load();
  for (const value of ['#123', 'red', 'javascript:', ' #abcd12']) {
    expect(appSettingsPatchSchema.safeParse({ customTheme: { [key]: value } }).success).toBe(false);
    fs.writeFileSync(file, JSON.stringify({ ...data, customTheme: { ...data.customTheme, [key]: value } }));
    expect(() => store.load()).toThrow();
  }
});

it('六色写入后跨实例读回，部分更新与显式清空互不干扰', () => {
  const { store, file } = fixture();
  for (const [key, value] of Object.entries(colors)) {
    expect(appSettingsPatchSchema.safeParse({ customTheme: { [key]: value } }).success, `valid ${key}`).toBe(true);
  }
  store.update({ customTheme: colors });
  const reopened = new AppSettingsStore(file);
  expect(reopened.load().customTheme).toMatchObject(colors);
  reopened.update({ customTheme: { darkSurfaceColor: null } });
  expect(store.load().customTheme).toMatchObject({ ...colors, darkSurfaceColor: null });
});

it('非法 patch 被拒绝且磁盘原字节不变，strict 仍拒绝未知键', () => {
  const { store, file } = fixture();
  store.update({ customTheme: colors, accentColor: '#1255cd' });
  const before = fs.readFileSync(file, 'utf8');
  for (const key of Object.keys(colors)) {
    for (const value of ['#123', '#ABCDEF00', 'red', ' #abcdef', '']) {
      expect(() => store.update({ customTheme: { [key]: value } })).toThrow();
      expect(fs.readFileSync(file, 'utf8')).toBe(before);
    }
  }
  expect(appSettingsPatchSchema.safeParse({ customTheme: { rogueColor: '#123456' } }).success).toBe(false);
  expect(() => store.update({ customTheme: { rogueColor: '#123456' } as never })).toThrow();
  expect(fs.readFileSync(file, 'utf8')).toBe(before);

  const tampered = JSON.parse(before) as { customTheme: Record<string, unknown> };
  tampered.customTheme.rogueColor = '#123456';
  fs.writeFileSync(file, JSON.stringify(tampered));
  expect(() => store.load()).toThrow();
  expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(tampered);
});

it('临时停用与恢复保留六色、旧色、壁纸引用与手选强调色', () => {
  const { store, file } = fixture();
  store.update({
    accentColor: '#1255cd',
    customTheme: {
      ...colors, enabled: true, autoThemeFromWallpaper: true,
      surfaceColor: '#eeeeee', foregroundColor: '#111111',
      backgroundImageUrl: 'data:image/png;base64,AA==', blurPx: 19,
    },
  });
  const disabled = store.update({ customTheme: { enabled: false } });
  expect(disabled.accentColor).toBe('#1255cd');
  expect(disabled.customTheme).toMatchObject({
    ...colors, enabled: false, autoThemeFromWallpaper: true,
    surfaceColor: '#eeeeee', foregroundColor: '#111111',
    backgroundImageUrl: 'data:image/png;base64,AA==', blurPx: 19,
  });
  const reopened = new AppSettingsStore(file).load();
  expect(reopened.accentColor).toBe('#1255cd');
  expect(reopened.customTheme).toMatchObject(disabled.customTheme);
  expect(store.update({ customTheme: { enabled: true } }).customTheme).toMatchObject(colors);
});

it('显式 undefined 不覆盖已有六色，旧存档顶层 accentColor 缺省且停用时保持 null', () => {
  const { store } = fixture();
  store.update({ customTheme: colors });
  store.update({ customTheme: { lightSurfaceColor: undefined, enabled: false } });
  expect(store.load().customTheme).toMatchObject({ ...colors, enabled: false });
  const legacyOff = fixture();
  const data = legacyOff.store.load();
  fs.writeFileSync(legacyOff.file, JSON.stringify({
    ...data, accentColor: undefined,
    customTheme: { ...data.customTheme, enabled: false, accentColor: '#654321' },
  }), 'utf8');
  expect(legacyOff.store.load().accentColor).toBeNull();
});
