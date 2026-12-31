import fs from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { AppSettingsStore, appSettingsPatchSchema } from '../../src/host/app-settings-schema.js';
import { DEFAULT_HOST_APP_SETTINGS, type AppSettings, type AppSettingsPatch } from '../../src/shared/desktop.js';

// 宿主测试的 TypeScript 工程不含 DOM，运行时用 Vitest 加载真实渲染桥。
const { sanitizeSettings, persistSettingsOrThrow } = await vi.importActual<{
  sanitizeSettings(raw: Partial<AppSettings>): AppSettings;
  persistSettingsOrThrow(next: AppSettings, previous: AppSettings): Promise<AppSettings>;
}>('../../src/renderer/src/services/host-bridge');

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// 将宿主的临时写入和原子替换都限制在内存中。
function storeWith(fields: Record<string, unknown>) {
  const file = path.resolve('settings.json');
  const raw: Record<string, unknown> = { ...DEFAULT_HOST_APP_SETTINGS };
  delete raw.stepDisplayLevel;
  delete raw.stepAutoCollapse;
  delete raw.collapsedReplyRetention;
  let disk = JSON.stringify({ ...raw, ...fields });
  let pending = '';
  vi.spyOn(fs, 'existsSync').mockReturnValue(true);
  vi.spyOn(fs, 'readFileSync').mockImplementation(() => disk);
  vi.spyOn(fs, 'mkdirSync').mockImplementation(() => undefined);
  vi.spyOn(fs, 'writeFileSync').mockImplementation((_name, value) => { pending = String(value); });
  vi.spyOn(fs, 'renameSync').mockImplementation((_from, to) => {
    expect(to).toBe(file);
    disk = pending;
  });
  return new AppSettingsStore(file);
}

const defaults = { stepDisplayLevel: 'standard', stepAutoCollapse: 'on-complete', collapsedReplyRetention: 'conclusions' };

it('旧存档缺字段，保存无关项后仍按档推导，明确选择后跨档保留', () => {
  const store = storeWith({});
  expect(store.load()).toMatchObject(defaults);
  store.update({ sessionOpenMode: 'single' });
  expect(store.update({ stepDisplayLevel: 'expanded' }).stepAutoCollapse).toBe('manual');
  store.update({ stepAutoCollapse: 'on-complete', collapsedReplyRetention: 'final-only' });
  store.update({ stepDisplayLevel: 'standard' });
  store.update({ stepDisplayLevel: 'expanded' });
  expect(store.load()).toMatchObject({ stepDisplayLevel: 'expanded', stepAutoCollapse: 'on-complete', collapsedReplyRetention: 'final-only' });
});

it('磁盘与渲染端宽容解析，补丁严格拒收非法枚举', () => {
  const bad = { stepDisplayLevel: 1, stepAutoCollapse: 'always', collapsedReplyRetention: false };
  for (const [key, value] of Object.entries(bad)) {
    expect(appSettingsPatchSchema.safeParse({ [key]: value }).success).toBe(false);
  }
  expect(storeWith(bad).load()).toMatchObject(defaults);
  expect(sanitizeSettings(bad as unknown as Partial<AppSettings>)).toMatchObject(defaults);
});

it('完全展开未声明时机时默认手动', () => {
  expect(storeWith({ stepDisplayLevel: 'expanded' }).load().stepAutoCollapse).toBe('manual');
  expect(sanitizeSettings({ stepDisplayLevel: 'expanded' }).stepAutoCollapse).toBe('manual');
});

it('跨窗保存只发送改过的步骤偏好', async () => {
  const previous = sanitizeSettings({});
  const updateSettings = vi.fn(async (patch: AppSettingsPatch) => ({ ...previous, ...patch }));
  vi.stubGlobal('window', { jiushililu: { updateSettings } });
  await persistSettingsOrThrow({ ...previous, sessionOpenMode: 'single' }, previous);
  const patch = updateSettings.mock.calls[0]![0];
  for (const key of Object.keys(defaults)) expect(patch).not.toHaveProperty(key);
  const changed = { stepDisplayLevel: 'expanded', stepAutoCollapse: 'manual', collapsedReplyRetention: 'final-only' } as const;
  await persistSettingsOrThrow({ ...previous, ...changed }, previous);
  expect(updateSettings.mock.calls[1]![0]).toMatchObject(changed);
});

it('同文件部分步骤字段脏值只收敛自身，不清空其他合法设置', () => {
  const store = storeWith({ stepDisplayLevel: 1, stepAutoCollapse: 'always', collapsedReplyRetention: false, sessionOpenMode: 'single' });
  expect(store.load()).toMatchObject({ ...defaults, sessionOpenMode: 'single' });
});

it('仅切详细度且时机未显式给值时不发时机补丁，显式改时机才发送', async () => {
  const previous = sanitizeSettings({});
  const updateSettings = vi.fn(async (patch: AppSettingsPatch) => ({ ...previous, ...patch }));
  vi.stubGlobal('window', { jiushililu: { updateSettings } });
  await persistSettingsOrThrow({ ...previous, stepDisplayLevel: 'expanded', stepAutoCollapse: undefined }, previous);
  const levelOnly = updateSettings.mock.calls[0]![0];
  expect(levelOnly).toHaveProperty('stepDisplayLevel', 'expanded');
  expect(levelOnly).not.toHaveProperty('stepAutoCollapse');
  await persistSettingsOrThrow({ ...previous, stepAutoCollapse: 'manual' }, previous);
  expect(updateSettings.mock.calls[1]![0]).toMatchObject({ stepAutoCollapse: 'manual' });
});
