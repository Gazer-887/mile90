import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'vitest';
import { isCoreError } from '../../src/core/errors.js';
import { TEST_DIR_MARKER_FILE } from '../../src/core/paths.js';
import { createTestHostRuntime } from '../../src/host/app-runtime.js';
import {
  resolveHostDataLayout,
  validateHostLayoutSeparation,
} from '../../src/host/data-dir.js';
import { AppSettingsStore } from '../../src/host/app-settings-schema.js';
import { DEFAULT_HOST_APP_SETTINGS } from '../../src/shared/desktop.js';

function makeTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('数据目录解析优先级：JIUSHILILU_DATA_DIR -> local-config.json -> 平台默认目录（无 F 盘硬编码）', () => {
  const tmp = makeTmpDir('jsll-datadir-');
  try {
    const appDataDir = path.join(tmp, 'appdata');
    const localCfgDir = path.join(appDataDir, 'jiushililu');
    fs.mkdirSync(localCfgDir, { recursive: true });
    const localConfigPath = path.join(localCfgDir, 'local-config.json');
    const configuredDir = path.join(tmp, 'from-local-config');
    fs.writeFileSync(
      localConfigPath,
      JSON.stringify({ dataDir: configuredDir }),
      'utf8',
    );

    const envOverrideDir = path.join(tmp, 'from-env');
    const fromEnv = resolveHostDataLayout({
      env: { APPDATA: appDataDir, JIUSHILILU_DATA_DIR: envOverrideDir },
      platform: 'win32',
      localConfigPath,
    });
    assert.equal(fromEnv.source, 'env');
    assert.equal(fromEnv.baseDataDir, path.resolve(envOverrideDir));

    const fromLocalCfg = resolveHostDataLayout({
      env: { APPDATA: appDataDir },
      platform: 'win32',
      localConfigPath,
    });
    assert.equal(fromLocalCfg.source, 'local-config');
    assert.equal(fromLocalCfg.baseDataDir, path.resolve(configuredDir));

    const missingCfg = path.join(tmp, 'nonexistent-local-config.json');
    const fromPlatform = resolveHostDataLayout({
      env: { APPDATA: appDataDir },
      platform: 'win32',
      localConfigPath: missingCfg,
    });
    assert.equal(fromPlatform.source, 'platform-default');
    assert.equal(
      fromPlatform.baseDataDir,
      path.join(path.resolve(appDataDir), 'jiushililu'),
    );
    assert.equal(
      fromPlatform.defaultWorkspaceDir,
      path.join(fromPlatform.baseDataDir, 'default-workspace'),
    );
    assert.equal(
      fromPlatform.storageDir,
      path.join(fromPlatform.baseDataDir, 'storage'),
    );
    assert.equal(
      fromPlatform.credentialsDir,
      path.join(fromPlatform.baseDataDir, 'credentials'),
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('testMode 强制要求 os.tmpdir() 下带标记目录且拒绝真实目录', () => {
  const tmp = makeTmpDir('jsll-testmode-');
  try {
    const prodRoot = path.join(tmp, 'prod-root');
    const localCfgPath = path.join(tmp, 'local-config.json');
    fs.writeFileSync(localCfgPath, JSON.stringify({ dataDir: prodRoot }), 'utf8');

    // 1. 无测试目录参数拒绝
    assert.throws(
      () =>
        resolveHostDataLayout({
          env: {},
          localConfigPath: localCfgPath,
          testMode: true,
        }),
      (err) => isCoreError(err) && err.code === 'STORAGE_ISOLATION_VIOLATION',
    );

    // 2. 命中真实数据目录拒绝（即使带标记也不允许打开 realdata）
    fs.mkdirSync(prodRoot, { recursive: true });
    fs.writeFileSync(path.join(prodRoot, TEST_DIR_MARKER_FILE), 'x', 'utf8');
    assert.throws(
      () =>
        resolveHostDataLayout({
          env: { JIUSHILILU_DATA_DIR: prodRoot },
          localConfigPath: localCfgPath,
          testMode: true,
        }),
      (err) => isCoreError(err) && err.code === 'STORAGE_ISOLATION_VIOLATION',
    );

    // 3. 缺标记文件拒绝
    const unmarked = path.join(tmp, 'unmarked');
    fs.mkdirSync(unmarked, { recursive: true });
    assert.throws(
      () =>
        resolveHostDataLayout({
          env: { JIUSHILILU_DATA_DIR: unmarked },
          localConfigPath: localCfgPath,
          testMode: true,
        }),
      (err) => isCoreError(err) && err.code === 'STORAGE_ISOLATION_VIOLATION',
    );

    // 4. 正确隔离带标记目录放行
    const marked = path.join(tmp, 'marked-isolated');
    fs.mkdirSync(marked, { recursive: true });
    fs.writeFileSync(path.join(marked, TEST_DIR_MARKER_FILE), 'ok\n', 'utf8');

    const runtime = createTestHostRuntime({
      kind: 'cli',
      explicitDataDir: marked,
      localConfigPath: localCfgPath,
    });
    assert.equal(runtime.layout.isTestMode, true);
    assert.equal(runtime.layout.source, 'test-isolated');
    assert.ok(fs.existsSync(runtime.layout.defaultWorkspaceDir));
    assert.ok(fs.existsSync(runtime.layout.storageDir));
    assert.ok(fs.existsSync(runtime.layout.credentialsDir));
    assert.ok(fs.existsSync(runtime.layout.logsDir));
    runtime.dispose();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('启动校验拒绝工作区与 storage/credentials/logs/config 嵌套或 Junction 重合', () => {
  const tmp = makeTmpDir('jsll-sep-');
  try {
    const marked = path.join(tmp, 'app-data');
    fs.mkdirSync(marked, { recursive: true });
    fs.writeFileSync(path.join(marked, TEST_DIR_MARKER_FILE), 'ok\n', 'utf8');

    const layout = resolveHostDataLayout({
      explicitDataDir: marked,
      testMode: true,
    });

    // 正常兄弟布局放行
    validateHostLayoutSeparation(layout, [path.join(tmp, 'user-project')]);

    // 工作区包含 baseDataDir 或 storageDir 拒绝
    assert.throws(
      () => validateHostLayoutSeparation(layout, [marked]),
      (err) => isCoreError(err) && err.code === 'STORAGE_ISOLATION_VIOLATION',
    );

    // Junction 指向 credentialsDir 的工作区也拒绝
    const junctionWs = path.join(tmp, 'ws-junction');
    fs.mkdirSync(layout.credentialsDir, { recursive: true });
    fs.symlinkSync(layout.credentialsDir, junctionWs, 'junction');
    assert.throws(
      () => validateHostLayoutSeparation(layout, [junctionWs]),
      (err) => isCoreError(err) && err.code === 'STORAGE_ISOLATION_VIOLATION',
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('AppSettingsStore 原子读写、旧 theme=custom 迁移、2.7MB PNG/GIF data URL 支持与安全校验', () => {
  const tmp = makeTmpDir('jsll-settings-');
  try {
    const configPath = path.join(tmp, 'config.json');
    const store = new AppSettingsStore(configPath);

    const initial = store.load();
    assert.equal(initial.theme, 'light');
    assert.equal(initial.fontSize, 14);
    assert.equal(initial.defaultPermissionMode, 'full');
    assert.equal(initial.rememberPermissionMode, false);
    assert.equal(initial.lastPermissionMode, null);
    assert.equal(initial.customTheme.enabled, false);
    assert.equal(initial.customTheme.packId, 'neutral');
    assert.equal(initial.customTheme.overlayOpacity, 0.35);
    assert.equal(initial.customTheme.saturation, 100);
    // 默认承载面更透（0.45），有壁纸时壁纸明显铺满。
    assert.equal(initial.customTheme.surfaceOpacity, 0.45);
    assert.equal(initial.updatedAt, null);

    // 拒绝远程 https/http/svg 背景图
    assert.throws(
      () =>
        store.update({
          theme: 'light',
          customTheme: {
            enabled: true,
            backgroundImageUrl: 'https://evil.example/bg.png',
          },
        }),
      (err) => isCoreError(err) && err.code === 'VALIDATION_ERROR',
    );
    assert.throws(
      () =>
        store.update({
          customTheme: {
            backgroundImageUrl: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
          },
        }),
      (err) => isCoreError(err) && err.code === 'VALIDATION_ERROR',
    );
    assert.throws(
      () =>
        store.update({
          customTheme: {
            backgroundImageUrl: 'file:///C:/Windows/win.ini',
          },
        }),
      (err) => isCoreError(err) && err.code === 'VALIDATION_ERROR',
    );
    assert.throws(
      () =>
        store.update({
          customTheme: {
            backgroundImageUrl: 'C:/Users/Public/Pictures/bg.png',
          },
        }),
      (err) => isCoreError(err) && err.code === 'VALIDATION_ERROR',
    );

    // 合法更新持久化（含 ~2.7MB PNG data URL 与 GIF data URL）
    const largePngBase64 = 'A'.repeat(2_796_000);
    const largePngDataUrl = `data:image/png;base64,${largePngBase64}`;
    const updated = store.update({
      theme: 'dark',
      fontSize: 16,
      reducedMotion: true,
      customTheme: {
        enabled: true,
        accentColor: '#1f2937',
        backgroundImageUrl: largePngDataUrl,
        overlayOpacity: 0.15,
      },
    });
    assert.equal(updated.theme, 'dark');
    assert.equal(updated.fontSize, 16);
    assert.equal(updated.reducedMotion, true);
    assert.equal(updated.customTheme.enabled, true);
    assert.equal(updated.customTheme.overlayOpacity, 0.15);
    assert.equal(updated.customTheme.backgroundImageUrl, largePngDataUrl);
    assert.ok(updated.updatedAt !== null);

    const reloaded = store.load();
    assert.deepEqual(reloaded, updated);

    // 边界回归：overlayOpacity=0.15 写入后重开加载及再次更新（包括 0.95）不得触发 storedAppSettingsSchema 失败
    const reloadedLowOpacity = new AppSettingsStore(configPath).load();
    assert.equal(reloadedLowOpacity.customTheme.overlayOpacity, 0.15);
    const updatedHighOpacity = new AppSettingsStore(configPath).update({
      customTheme: { overlayOpacity: 0.95 },
    });
    assert.equal(updatedHighOpacity.customTheme.overlayOpacity, 0.95);

    // 支持 GIF data URL
    const gifUpdated = store.update({
      customTheme: {
        backgroundImageUrl: 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
      },
    });
    assert.ok(gifUpdated.customTheme.backgroundImageUrl?.startsWith('data:image/gif;base64,'));

    // 向后兼容迁移：磁盘旧格式 theme: 'custom' 且缺少 customTheme.enabled
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        theme: 'custom',
        fontSize: 15,
        fontFamily: null,
        monoFontFamily: null,
        reducedMotion: false,
        defaultPermissionMode: 'ask',
        defaultProviderId: null,
        defaultModelId: null,
        defaultReasoningEffort: null,
        defaultShell: 'powershell',
        customTheme: {
          accentColor: '#334155',
          backgroundImageUrl: 'data:image/png;base64,iVBORw0KGgo=',
          overlayOpacity: 0.8,
          blurPx: 10,
          surfaceStyle: 'frosted',
        },
        updatedAt: '2026-01-01T00:00:00.000Z',
      }),
      'utf8',
    );
    const migrated = store.load();
    assert.equal(migrated.theme, 'light');
    assert.equal(migrated.fontSize, 15);
    assert.equal(migrated.customTheme.enabled, true);
    assert.equal(migrated.customTheme.accentColor, '#334155');
    assert.equal(migrated.customTheme.backgroundImageUrl, 'data:image/png;base64,iVBORw0KGgo=');
    assert.equal(migrated.customTheme.packId, DEFAULT_HOST_APP_SETTINGS.customTheme.packId);
    assert.equal(migrated.customTheme.surfaceColor, null);
    assert.equal(migrated.customTheme.foregroundColor, null);
    assert.equal(migrated.customTheme.wallpaperPositionX, 50);
    assert.equal(migrated.customTheme.wallpaperPositionY, 50);
    assert.equal(migrated.customTheme.wallpaperZoom, 1);
    assert.equal(migrated.customTheme.autoThemeFromWallpaper, false);
    assert.equal(migrated.customTheme.wallpaperVariant, 'balanced');
    assert.equal(migrated.customTheme.saturation, 100);
    assert.equal(migrated.customTheme.surfaceOpacity, 0.45);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('AppSettingsStore 扩展外观字段校验、保存重开一致与旧版 config.json 平滑升级', () => {
  const tmp = makeTmpDir('jsll-settings-ext-');
  try {
    const configPath = path.join(tmp, 'config.json');
    const store = new AppSettingsStore(configPath);

    // 1. 扩展外观字段保存与重开加载一致
    const saved = store.update({
      theme: 'dark',
      reasoningSliderEffect: 'huaxin',
      customTheme: {
        enabled: true,
        packId: 'graphite',
        accentColor: '#3b82f6',
        surfaceColor: '#1e293b',
        foregroundColor: '#f8fafc',
        backgroundImageUrl: 'data:image/png;base64,iVBORw0KGgo=',
        wallpaperPositionX: 25,
        wallpaperPositionY: 75,
        wallpaperZoom: 1.85,
        autoThemeFromWallpaper: true,
        wallpaperVariant: 'vibrant',
        overlayOpacity: 0,
        blurPx: 16,
        saturation: 125,
        surfaceOpacity: 0.65,
        surfaceStyle: 'frosted',
      },
    });
    // 已废弃的 graphite 风格包平滑收敛至 neutral，但仍兼容旧输入不报错；huaxin 动效正常持久化
    assert.equal(saved.reasoningSliderEffect, 'huaxin');
    assert.equal(saved.customTheme.packId, 'neutral');
    assert.equal(saved.customTheme.surfaceColor, '#1e293b');
    assert.equal(saved.customTheme.foregroundColor, '#f8fafc');
    assert.equal(saved.customTheme.wallpaperPositionX, 25);
    assert.equal(saved.customTheme.wallpaperPositionY, 75);
    assert.equal(saved.customTheme.wallpaperZoom, 1.85);
    assert.equal(saved.customTheme.autoThemeFromWallpaper, true);
    assert.equal(saved.customTheme.wallpaperVariant, 'vibrant');
    assert.equal(saved.customTheme.overlayOpacity, 0);
    assert.equal(saved.customTheme.saturation, 125);
    assert.equal(saved.customTheme.surfaceOpacity, 0.65);

    const reopened = new AppSettingsStore(configPath).load();
    assert.deepEqual(reopened, saved);

    // 清空 surfaceColor / foregroundColor 为 null 后仍能保持其余字段并持久化
    const clearedColors = new AppSettingsStore(configPath).update({
      customTheme: {
        surfaceColor: null,
        foregroundColor: null,
      },
    });
    assert.equal(clearedColors.customTheme.surfaceColor, null);
    assert.equal(clearedColors.customTheme.foregroundColor, null);
    assert.equal(clearedColors.customTheme.packId, 'neutral');
    assert.equal(clearedColors.customTheme.saturation, 125);
    assert.deepEqual(new AppSettingsStore(configPath).load(), clearedColors);

    // 2. 非法扩展字段触发严格 Zod 校验
    const invalidPatches = [
      { customTheme: { packId: 'unknown-pack' } },
      { customTheme: { accentColor: 'not-a-hex' } },
      { customTheme: { surfaceColor: '#123' } },
      { customTheme: { wallpaperPositionX: 101 } },
      { customTheme: { wallpaperZoom: 10.5 } },
      { customTheme: { overlayOpacity: 0.96 } },
      { customTheme: { saturation: 30 } },
      { customTheme: { surfaceOpacity: 1.2 } },
      { customTheme: { wallpaperVariant: 'neon' } },
    ] as unknown[];
    for (const badPatch of invalidPatches) {
      assert.throws(
        () => store.update(badPatch as Parameters<AppSettingsStore['update']>[0]),
        (err) => isCoreError(err) && err.code === 'VALIDATION_ERROR',
      );
    }

    // 3. 缺少全部新增字段的旧版 config.json 平滑升级并保留原有壁纸与设置
    const legacyWallpaper = 'data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=';
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        theme: 'dark',
        fontSize: 15,
        fontFamily: null,
        monoFontFamily: null,
        reducedMotion: false,
        defaultPermissionMode: 'ask',
        defaultProviderId: null,
        defaultModelId: null,
        defaultReasoningEffort: null,
        defaultShell: 'powershell',
        customTheme: {
          enabled: true,
          accentColor: '#334155',
          backgroundImageUrl: legacyWallpaper,
          overlayOpacity: 0.5,
          blurPx: 12,
          surfaceStyle: 'frosted',
        },
        updatedAt: '2026-02-01T00:00:00.000Z',
      }),
      'utf8',
    );
    const upgraded = new AppSettingsStore(configPath).load();
    assert.equal(upgraded.theme, 'dark');
    assert.equal(upgraded.customTheme.enabled, true);
    assert.equal(upgraded.customTheme.accentColor, '#334155');
    assert.equal(upgraded.customTheme.backgroundImageUrl, legacyWallpaper);
    assert.equal(upgraded.customTheme.overlayOpacity, 0.5);
    assert.equal(upgraded.customTheme.blurPx, 12);
    assert.equal(upgraded.customTheme.packId, 'neutral');
    assert.equal(upgraded.customTheme.surfaceColor, null);
    assert.equal(upgraded.customTheme.foregroundColor, null);
    assert.equal(upgraded.customTheme.wallpaperPositionX, 50);
    assert.equal(upgraded.customTheme.wallpaperPositionY, 50);
    assert.equal(upgraded.customTheme.wallpaperZoom, 1);
    assert.equal(upgraded.customTheme.autoThemeFromWallpaper, false);
    assert.equal(upgraded.customTheme.wallpaperVariant, 'balanced');
    assert.equal(upgraded.customTheme.saturation, 100);
    assert.equal(upgraded.customTheme.surfaceOpacity, 0.45);

    // 4. 旧版 config.json 中 accentColor 为 3 位 hex 或不规则格式时，不炸掉已有壁纸与设置
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        theme: 'light',
        fontSize: 14,
        fontFamily: null,
        monoFontFamily: null,
        reducedMotion: false,
        defaultPermissionMode: 'ask',
        defaultProviderId: null,
        defaultModelId: null,
        defaultReasoningEffort: null,
        defaultShell: 'powershell',
        customTheme: {
          enabled: true,
          accentColor: '#abc',
          backgroundImageUrl: legacyWallpaper,
          overlayOpacity: 0.4,
          blurPx: 6,
          surfaceStyle: 'solid',
        },
        updatedAt: '2026-02-01T00:00:00.000Z',
      }),
      'utf8',
    );
    const expandedShortHex = new AppSettingsStore(configPath).load();
    assert.equal(expandedShortHex.customTheme.accentColor, '#aabbcc');
    assert.equal(expandedShortHex.customTheme.backgroundImageUrl, legacyWallpaper);

    fs.writeFileSync(
      configPath,
      JSON.stringify({
        theme: 'light',
        fontSize: 14,
        fontFamily: null,
        monoFontFamily: null,
        reducedMotion: false,
        defaultPermissionMode: 'ask',
        defaultProviderId: null,
        defaultModelId: null,
        defaultReasoningEffort: null,
        defaultShell: 'powershell',
        customTheme: {
          enabled: true,
          accentColor: 'rgb(30, 41, 59)',
          backgroundImageUrl: legacyWallpaper,
          overlayOpacity: 0.4,
          blurPx: 6,
          surfaceStyle: 'solid',
        },
        updatedAt: '2026-02-01T00:00:00.000Z',
      }),
      'utf8',
    );
    const fallbackIrregularAccent = new AppSettingsStore(configPath).load();
    assert.equal(
      fallbackIrregularAccent.customTheme.accentColor,
      DEFAULT_HOST_APP_SETTINGS.customTheme.accentColor,
    );
    assert.equal(fallbackIrregularAccent.customTheme.backgroundImageUrl, legacyWallpaper);
    assert.equal(fallbackIrregularAccent.customTheme.enabled, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('联网持久允许清单：默认空、保存重开一致、旧配置平滑迁移、非法拒绝', () => {
  const tmp = makeTmpDir('jsll-settings-net-');
  try {
    const configPath = path.join(tmp, 'config.json');
    const store = new AppSettingsStore(configPath);

    // 默认：自动允许开启、清单为空
    assert.equal(store.load().networkAutoApprove, true);
    assert.deepEqual(store.load().networkAllowedProviders, []);

    // 关闭自动允许并落盘
    assert.equal(store.update({ networkAutoApprove: false }).networkAutoApprove, false);
    assert.equal(new AppSettingsStore(configPath).load().networkAutoApprove, false);
    store.update({ networkAutoApprove: true });

    // 保存与重开一致
    const saved = store.update({ networkAllowedProviders: ['magpie', 'deepseek'] });
    assert.deepEqual(saved.networkAllowedProviders, ['magpie', 'deepseek']);
    assert.deepEqual(new AppSettingsStore(configPath).load().networkAllowedProviders, [
      'magpie',
      'deepseek',
    ]);

    // 撤销后落盘
    store.update({ networkAllowedProviders: ['magpie'] });
    assert.deepEqual(new AppSettingsStore(configPath).load().networkAllowedProviders, [
      'magpie',
    ]);

    // 非法（空字符串 / 超量）拒绝
    assert.throws(
      () => store.update({ networkAllowedProviders: [''] }),
      (err) => isCoreError(err) && err.code === 'VALIDATION_ERROR',
    );
    assert.throws(
      () => store.update({ networkAllowedProviders: Array(101).fill('p') }),
      (err) => isCoreError(err) && err.code === 'VALIDATION_ERROR',
    );

    // 旧配置（无该字段）平滑迁移为空数组
    const legacyPath = path.join(tmp, 'legacy.json');
    fs.writeFileSync(
      legacyPath,
      JSON.stringify({
        theme: 'light',
        fontSize: 14,
        fontFamily: null,
        monoFontFamily: null,
        reducedMotion: false,
        defaultPermissionMode: 'ask',
        defaultProviderId: null,
        defaultModelId: null,
        defaultReasoningEffort: null,
        defaultShell: 'powershell',
        customTheme: DEFAULT_HOST_APP_SETTINGS.customTheme,
        updatedAt: null,
      }),
      'utf8',
    );
    assert.deepEqual(new AppSettingsStore(legacyPath).load().networkAllowedProviders, []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('G1 权限模式设置：默认 full、rememberPermissionMode 与 lastPermissionMode 持久化及兼容迁移', () => {
  const tmp = makeTmpDir('jsll-settings-perm-');
  try {
    const configPath = path.join(tmp, 'config.json');
    const store = new AppSettingsStore(configPath);

    const initial = store.load();
    assert.equal(initial.defaultPermissionMode, 'full');
    assert.equal(initial.rememberPermissionMode, false);
    assert.equal(initial.lastPermissionMode, null);

    const updated = store.update({
      defaultPermissionMode: 'smart',
      rememberPermissionMode: true,
      lastPermissionMode: 'autoEdit',
    });
    assert.equal(updated.defaultPermissionMode, 'smart');
    assert.equal(updated.rememberPermissionMode, true);
    assert.equal(updated.lastPermissionMode, 'autoEdit');

    const reloaded = new AppSettingsStore(configPath).load();
    assert.equal(reloaded.defaultPermissionMode, 'smart');
    assert.equal(reloaded.rememberPermissionMode, true);
    assert.equal(reloaded.lastPermissionMode, 'autoEdit');

    const cleared = store.update({ lastPermissionMode: null });
    assert.equal(cleared.lastPermissionMode, null);

    assert.throws(
      () => store.update({ lastPermissionMode: 'invalid' as unknown as 'full' }),
      (err) => isCoreError(err) && err.code === 'VALIDATION_ERROR',
    );

    const legacyPath = path.join(tmp, 'legacy-no-perm.json');
    fs.writeFileSync(
      legacyPath,
      JSON.stringify({
        theme: 'light',
        fontSize: 14,
        fontFamily: null,
        monoFontFamily: null,
        reducedMotion: false,
        defaultProviderId: null,
        defaultModelId: null,
        defaultReasoningEffort: null,
        defaultShell: 'powershell',
        customTheme: DEFAULT_HOST_APP_SETTINGS.customTheme,
        updatedAt: null,
      }),
      'utf8',
    );
    const legacyLoaded = new AppSettingsStore(legacyPath).load();
    assert.equal(legacyLoaded.defaultPermissionMode, 'full');
    assert.equal(legacyLoaded.rememberPermissionMode, false);
    assert.equal(legacyLoaded.lastPermissionMode, null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
