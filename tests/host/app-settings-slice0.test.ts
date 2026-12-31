import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HostAppRuntime } from '../../src/host/app-runtime.js';
import { AppSettingsStore, appSettingsPatchSchema } from '../../src/host/app-settings-schema.js';
import { setActiveLocale } from '../../src/shared/i18n/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'jsll-settings-slice0-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Slice 0 AppSettings & defaultWorkspaceDir', () => {
  it('旧设置补齐审批默认时限，严格校验并保存可选时限和重开引导', () => {
    const settingsPath = path.join(makeTempDir(), 'settings.json');
    const store = new AppSettingsStore(settingsPath);
    store.update({ fontSize: 16 });
    const oldSettings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    delete oldSettings.approvalTimeoutMs;
    fs.writeFileSync(settingsPath, JSON.stringify(oldSettings), 'utf8');

    expect(store.load()).toMatchObject({ approvalTimeoutMs: 300_000, fontSize: 16 });
    for (const approvalTimeoutMs of [120_000, 300_000, 900_000, 1_800_000, null]) {
      store.update({ approvalTimeoutMs, onboardingReopened: true });
      expect(new AppSettingsStore(settingsPath).load()).toMatchObject({ approvalTimeoutMs, onboardingReopened: true });
    }
    expect(() => store.update({ approvalTimeoutMs: 60_000 })).toThrow();
    expect(appSettingsPatchSchema.safeParse({ onboardingReopened: 'true' }).success).toBe(false);
    expect(store.update({ onboardingReopened: false })).toMatchObject({ approvalTimeoutMs: null, onboardingReopened: false });
  });

  it('AppSettingsStore 完整放行并持久化 4 个新字段且拦截非法 updateFeedUrl', () => {
    const dir = makeTempDir();
    const configPath = path.join(dir, 'config.json');
    const store = new AppSettingsStore(configPath);

    const customWs = path.join(dir, 'ws');
    fs.mkdirSync(customWs, { recursive: true });

    const updated = store.update({
      defaultWorkspaceDir: customWs,
      closeToTray: false,
      autoDownloadUpdate: true,
      updateFeedUrl: 'https://releases.example.com/latest.json',
    });

    expect(updated.defaultWorkspaceDir).toBe(customWs);
    expect(updated.closeToTray).toBe(false);
    expect(updated.autoDownloadUpdate).toBe(true);
    expect(updated.updateFeedUrl).toBe('https://releases.example.com/latest.json');

    const reloaded = store.load();
    expect(reloaded.defaultWorkspaceDir).toBe(customWs);
    expect(reloaded.closeToTray).toBe(false);
    expect(reloaded.autoDownloadUpdate).toBe(true);
    expect(reloaded.updateFeedUrl).toBe('https://releases.example.com/latest.json');

    expect(() =>
      store.update({ updateFeedUrl: 'ftp://invalid.example.com/latest.json' }),
    ).toThrow();
  });

  it('同一设置校验器在每次解析时使用当前语言', () => {
    const readIssue = () => appSettingsPatchSchema.safeParse({ defaultWorkspaceDir: '' }).error?.issues[0].message;
    expect(readIssue()).toBe('默认工作区路径不能为空');
    setActiveLocale('en-US');
    try {
      expect(readIssue()).toBe('The default workspace path is required.');
    } finally {
      setActiveLocale('zh-CN');
    }
  });

  it('旧设置默认跟随系统，英文偏好持久化且严格校验取值', () => {
    const settingsPath = path.join(makeTempDir(), 'settings.json');
    const store = new AppSettingsStore(settingsPath);
    store.update({ fontSize: 16 });
    const legacySettings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    delete legacySettings.locale;
    fs.writeFileSync(settingsPath, JSON.stringify(legacySettings), 'utf8');

    expect(store.load()).toMatchObject({ locale: 'auto', fontSize: 16 });
    expect(store.update({ locale: 'en-US' }).locale).toBe('en-US');
    expect(appSettingsPatchSchema.safeParse({ locale: 'fr-FR' }).success).toBe(false);
    expect(new AppSettingsStore(settingsPath).load()).toMatchObject({ locale: 'en-US', fontSize: 16 });
  });

  it('自动压缩以 settings.json 为真源，并读回旧版 config.json 的设置', () => {
    const dir = makeTempDir();
    const legacy = new AppSettingsStore(path.join(dir, 'config.json'));
    legacy.update({ fontSize: 16 });
    const settingsPath = path.join(dir, 'settings.json');
    const store = new AppSettingsStore(settingsPath);
    expect(store.load()).toMatchObject({ fontSize: 16, autoCompact: { enabled: true, thresholdRatio: 0.8, softTokenCap: null, prune: true, background: true }, compressionModelOverride: null });
    expect(() => store.update({ autoCompact: { enabled: true, thresholdRatio: 0.75, softTokenCap: 3999 } })).toThrow();
    expect(fs.existsSync(settingsPath)).toBe(false);
    store.update({ autoCompact: { enabled: false, thresholdRatio: 1, softTokenCap: 5000 }, compressionModelOverride: { providerId: 'p', modelId: 'summary' } });
    expect(new AppSettingsStore(settingsPath).load()).toMatchObject({ fontSize: 16, autoCompact: { enabled: false, thresholdRatio: 0.95, softTokenCap: 5000, prune: true, background: true }, compressionModelOverride: { providerId: 'p', modelId: 'summary' } });
    const partial = store.update({ autoCompact: { prune: false } });
    expect(partial.autoCompact).toEqual({ enabled: false, thresholdRatio: 0.95, softTokenCap: 5000, prune: false, background: true });
    expect(store.update({ autoCompact: { background: false } }).autoCompact).toEqual({ enabled: false, thresholdRatio: 0.95, softTokenCap: 5000, prune: false, background: false });
    expect(fs.readFileSync(settingsPath, 'utf8')).toContain('compressionModelOverride');
  });

  it('HostAppRuntime.updateSettings 校验 defaultWorkspaceDir 并动态反映到 getAppInfo()', () => {
    const root = makeTempDir();
    const dataDir = path.join(root, 'data');
    const validWs = path.join(root, 'my-workspace');
    const filePath = path.join(root, 'not-a-dir.txt');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, '.jiushililu-test-dir'), 'test\n', 'utf8');
    fs.mkdirSync(validWs, { recursive: true });
    fs.writeFileSync(filePath, 'hello', 'utf8');

    const runtime = HostAppRuntime.create({
      kind: 'cli',
      explicitDataDir: dataDir,
      testMode: true,
    });

    try {
      expect(() =>
        runtime.updateSettings({ defaultWorkspaceDir: path.join(root, 'missing-dir') }),
      ).toThrow();
      expect(() =>
        runtime.updateSettings({ defaultWorkspaceDir: filePath }),
      ).toThrow();
      expect(() =>
        runtime.updateSettings({ defaultWorkspaceDir: dataDir }),
      ).toThrow();
      expect(() =>
        runtime.updateSettings({ defaultWorkspaceDir: runtime.layout.storageDir }),
      ).toThrow();
      expect(() =>
        runtime.updateSettings({ defaultWorkspaceDir: path.parse(root).root }),
      ).toThrow();
      if (process.platform === 'win32' && process.env.WINDIR && fs.existsSync(process.env.WINDIR)) {
        expect(() =>
          runtime.updateSettings({ defaultWorkspaceDir: process.env.WINDIR! }),
        ).toThrow();
      }

      const next = runtime.updateSettings({ defaultWorkspaceDir: validWs });
      expect(next.defaultWorkspaceDir).toBe(validWs);

      const info = runtime.getAppInfo();
      expect(info.defaultWorkspaceDir).toBe(validWs);
      expect(info.defaultWorkspace).toBe(validWs);
    } finally {
      runtime.dispose();
    }
  });
});
