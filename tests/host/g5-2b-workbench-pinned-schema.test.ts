import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { AppSettingsStore, appSettingsPatchSchema } from '../../src/host/app-settings-schema.js';
import { updateSettingsInputSchema } from '../../src/host/ipc-schemas.js';
import { DEFAULT_HOST_APP_SETTINGS, type AppSettingsPatch } from '../../src/shared/desktop.js';

it('旧设置只读回退四卡，按首次出现去重，清空后跨实例和其他设置更新仍为空', () => {
  const dir = mkdtempSync(join(tmpdir(), 'g5-2b-'));
  try {
    const file = join(dir, 'settings.json');
    const { workbenchPinnedCards, ...legacy } = DEFAULT_HOST_APP_SETTINGS;
    expect(workbenchPinnedCards).toEqual(['explorer', 'changes', 'terminal', 'browser']);
    writeFileSync(file, JSON.stringify(legacy));
    const before = readFileSync(file);
    const store = new AppSettingsStore(file);
    expect(store.load().workbenchPinnedCards).toEqual(workbenchPinnedCards);
    expect(readFileSync(file)).toEqual(before);
    store.update({ workbenchPinnedCards: ['team', 'review', 'team'] });
    expect(new AppSettingsStore(file).load().workbenchPinnedCards).toEqual(['team', 'review']);
    store.update({ workbenchPinnedCards: [] });
    expect(JSON.parse(readFileSync(file, 'utf8')).workbenchPinnedCards).toEqual([]);
    expect(new AppSettingsStore(file).load().workbenchPinnedCards).toEqual([]);
    store.update({ reducedMotion: true });
    expect(new AppSettingsStore(file).load().workbenchPinnedCards).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('拒绝未知入口、非数组、超长数组与未知字段，原文件逐字节不变', () => {
  const dir = mkdtempSync(join(tmpdir(), 'g5-2b-invalid-'));
  try {
    const file = join(dir, 'settings.json');
    const store = new AppSettingsStore(file);
    store.update({ workbenchPinnedCards: ['browser'] });
    const before = readFileSync(file);
    expect(before.length).toBeGreaterThan(0);
    for (const patch of [
      { workbenchPinnedCards: ['editor'] }, { workbenchPinnedCards: 'team' },
      { workbenchPinnedCards: Array(9).fill('review') }, { workbenchPins: [] },
    ]) {
      expect(appSettingsPatchSchema.safeParse(patch).success).toBe(false);
      expect(() => store.update(patch as AppSettingsPatch)).toThrow();
      expect(readFileSync(file)).toEqual(before);
      expect(readdirSync(dir)).toEqual(['settings.json']);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('IPC updateSettingsInputSchema 与落盘一致：拒 null/混合类型/未知项，全量 8 项与 undefined 语义稳定', () => {
  const dir = mkdtempSync(join(tmpdir(), 'g5-2b-ipc-'));
  try {
    const file = join(dir, 'settings.json');
    const store = new AppSettingsStore(file);
    for (const patch of [
      { workbenchPinnedCards: null },
      { workbenchPinnedCards: ['review', 1] },
      { workbenchPinnedCards: ['editor'] },
    ]) {
      expect(updateSettingsInputSchema.safeParse(patch).success).toBe(false);
      expect(() => store.update(patch as unknown as AppSettingsPatch)).toThrow();
    }
    expect(store.load().workbenchPinnedCards).toEqual(['explorer', 'changes', 'terminal', 'browser']);

    store.update({ workbenchPinnedCards: ['team', 'browser', 'team', 'changes'] });
    expect(JSON.parse(readFileSync(file, 'utf8')).workbenchPinnedCards).toEqual(['team', 'browser', 'changes']);
    expect(new AppSettingsStore(file).load().workbenchPinnedCards).toEqual(['team', 'browser', 'changes']);

    store.update({ workbenchPinnedCards: undefined });
    expect(new AppSettingsStore(file).load().workbenchPinnedCards).toEqual(['team', 'browser', 'changes']);

    const allEight = ['explorer', 'changes', 'review', 'terminal', 'browser', 'side-chat', 'team', 'external-cli'];
    store.update({ workbenchPinnedCards: allEight as AppSettingsPatch['workbenchPinnedCards'] });
    expect(new AppSettingsStore(file).load().workbenchPinnedCards).toEqual(allEight);
    expect(updateSettingsInputSchema.safeParse({ workbenchPinnedCards: [] }).success).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
