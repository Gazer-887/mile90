import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { AppSettingsStore, appSettingsPatchSchema } from '../../src/host/app-settings-schema.js';
import { DEFAULT_HOST_APP_SETTINGS, type AppSettingsPatch } from '../../src/shared/desktop.js';

it('旧存档按多页签加载且不写盘，两种模式跨实例保存并保留无关字段', () => {
  const dir = mkdtempSync(join(tmpdir(), 'g5-2a-'));
  try {
    const file = join(dir, 'settings.json');
    const { sessionOpenMode, ...legacy } = DEFAULT_HOST_APP_SETTINGS;
    expect(sessionOpenMode).toBe('tabs');
    writeFileSync(file, JSON.stringify(legacy));
    const legacyBytes = readFileSync(file);
    const store = new AppSettingsStore(file);
    expect(store.load().sessionOpenMode).toBe('tabs');
    expect(readFileSync(file)).toEqual(legacyBytes);

    store.update({ sessionOpenMode: 'single' });
    expect(new AppSettingsStore(file).load().sessionOpenMode).toBe('single');
    expect(readFileSync(file)).not.toEqual(legacyBytes);

    store.update({ reducedMotion: true });
    expect(new AppSettingsStore(file).load()).toMatchObject({ sessionOpenMode: 'single', reducedMotion: true });

    store.update({ sessionOpenMode: 'tabs' });
    expect(new AppSettingsStore(file).load().sessionOpenMode).toBe('tabs');
    expect(readdirSync(dir)).toEqual(['settings.json']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('非法 sessionOpenMode 与未知键被 strict schema 拒绝，update 抛错且磁盘逐字节不变、无临时文件残留', () => {
  const dir = mkdtempSync(join(tmpdir(), 'g5-2a-bad-'));
  try {
    const file = join(dir, 'settings.json');
    const store = new AppSettingsStore(file);
    store.update({ sessionOpenMode: 'single' });
    const before = readFileSync(file);
    const badPatches = [
      { sessionOpenMode: 'stack' },
      { sessionOpenMode: 'grid' },
      { sessionOpenMode: 'SINGLE' },
      { sessionOpenMode: '' },
      { sessionOpenMode: null },
      { sessionOpenMode: 1 },
      { sessionOpenMode: 'single', unknownKey: true },
      { unknownKey: true },
    ];
    for (const bad of badPatches) {
      expect(appSettingsPatchSchema.safeParse(bad).success).toBe(false);
      expect(() => store.update(bad as AppSettingsPatch)).toThrow();
      expect(readFileSync(file)).toEqual(before);
      expect(readdirSync(dir)).toEqual(['settings.json']);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('磁盘被外部篡改为非法模式或未知键时 load 抛错且原字节不变；patch 字段 optional', () => {
  const dir = mkdtempSync(join(tmpdir(), 'g5-2a-tamper-'));
  try {
    const file = join(dir, 'settings.json');
    const store = new AppSettingsStore(file);
    store.update({ sessionOpenMode: 'single' });
    const valid = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;

    const tampered = JSON.stringify({ ...valid, sessionOpenMode: 'grid' });
    writeFileSync(file, tampered);
    const tamperedBytes = readFileSync(file);
    expect(() => store.load()).toThrow();
    expect(readFileSync(file)).toEqual(tamperedBytes);

    const extraKey = JSON.stringify({ ...valid, rogueField: 1 });
    writeFileSync(file, extraKey);
    expect(() => store.load()).toThrow();
    expect(readFileSync(file, 'utf8')).toBe(extraKey);

    expect(appSettingsPatchSchema.safeParse({}).success).toBe(true);
    expect(appSettingsPatchSchema.safeParse({ sessionOpenMode: 'single' }).success).toBe(true);
    expect(appSettingsPatchSchema.safeParse({ sessionOpenMode: 'tabs' }).success).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
