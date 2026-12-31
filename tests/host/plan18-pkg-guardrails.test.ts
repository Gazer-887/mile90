import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type * as DataDirModule from '../../src/host/data-dir.js';

const hoisted = vi.hoisted(() => {
  const registeredAppEvents: string[] = [];
  const state = { tmpBase: '', overrideDataDir: '' };
  const exitSpy = vi.fn();
  const setPathSpy = vi.fn();
  return { state, registeredAppEvents, exitSpy, setPathSpy };
});

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getAppPath: () => hoisted.state.tmpBase,
    getVersion: () => '0.1.0',
    getPath: () => hoisted.state.tmpBase,
    setPath: hoisted.setPathSpy,
    setName: vi.fn(),
    setAppUserModelId: vi.fn(),
    requestSingleInstanceLock: () => true,
    quit: vi.fn(),
    exit: hoisted.exitSpy,
    on: (event: string) => {
      hoisted.registeredAppEvents.push(event);
    },
    whenReady: () => new Promise(() => {}),
  },
  BrowserWindow: vi.fn(),
  dialog: { showMessageBox: vi.fn(), showOpenDialog: vi.fn(), showSaveDialog: vi.fn() },
  ipcMain: { handle: vi.fn() },
  Menu: { buildFromTemplate: vi.fn() },
  Notification: { isSupported: () => false },
  protocol: { registerSchemesAsPrivileged: vi.fn(), handle: vi.fn() },
  safeStorage: { isEncryptionAvailable: () => false },
  screen: { getPrimaryDisplay: vi.fn(), getAllDisplays: vi.fn(() => []) },
  session: { defaultSession: { setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn(), webRequest: { onBeforeRequest: vi.fn() } } },
  shell: { openExternal: vi.fn(), trashItem: vi.fn(), showItemInFolder: vi.fn(), openPath: vi.fn() },
  Tray: vi.fn(),
}));

vi.mock('../../src/host/data-dir.js', async (importOriginal) => {
  const actual = await importOriginal<typeof DataDirModule>();
  const fsMod = await import('node:fs');
  const osMod = await import('node:os');
  const pathMod = await import('node:path');
  if (!hoisted.state.tmpBase) {
    hoisted.state.tmpBase = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), 'jsll-p18-guardrails-'));
  }
  const makeTestLayout = (baseDir: string): DataDirModule.HostDataLayout => ({
    baseDataDir: baseDir,
    storageDir: pathMod.join(baseDir, 'storage'),
    defaultWorkspaceDir: pathMod.join(baseDir, 'default-workspace'),
    logsDir: pathMod.join(baseDir, 'logs'),
    configPath: pathMod.join(baseDir, 'config.json'),
    pluginsDir: pathMod.join(baseDir, 'plugins'),
    credentialsDir: pathMod.join(baseDir, 'credentials'),
    dbPath: pathMod.join(baseDir, 'storage', 'jiushililu.db'),
    source: 'test-isolated',
    isTestMode: true,
  });
  return {
    ...actual,
    resolveHostDataLayout: (options?: DataDirModule.ResolveHostDataDirOptions) => {
      if (hoisted.state.overrideDataDir) {
        return makeTestLayout(hoisted.state.overrideDataDir);
      }
      if (options?.explicitDataDir || options?.localConfigPath) {
        return actual.resolveHostDataLayout(options);
      }
      return makeTestLayout(hoisted.state.tmpBase);
    },
  };
});

import {
  MIGRATION_CLEANUP_QUARANTINE_PREFIX,
  MIGRATION_LOCK_FILE_NAME,
  MIGRATION_LOCK_MUTEX_FILE_NAME,
  POSIX_FINALIZE_SWITCHED_PENDING_PY,
  POSIX_TARGET_SEAL_PY,
  acquireMigrationLock,
  ensureHostDirectories,
  readKernelObjectIdentity as actualReadKernelId,
  resolveHostDataLayout,
  sealMigrationLockPermanentReadOnly,
  tryCreateDirExclusively,
} from '../../src/host/data-dir.js';
import { APP_DATA_MARKER_FILE_NAME } from '../../src/host/data-dir-migration.js';
import {
  APP_DATA_MARKER_SCHEMA_VERSION,
  POSIX_CRASH_LOG_PY,
  POSIX_DIAG_LOG_PY,
  appendRuntimeDiagnosticLog,
  appendSafeStartupDiagnosticLog,
  createMediaServerPathGuard,
  initializeEarlyDesktopDataDir,
  recordAppOwnedEntries,
  redactCrashText,
  resolveIconCandidatePaths,
  resolveNotificationIconCandidatePaths,
  resolveRejectedStartupDataDirs,
  writeAppDataMarker,
  writeCrashLogEntry,
} from '../../src/main/index.js';
import { runRuntimeLogWrite } from '../../src/main/runtime-log-writer.js';
import { pathToFileURL } from 'node:url';

interface M655InstallModule {
  assertCleanTrackedTreeForInstall: (cwd: string) => { ok: boolean; dirtyEntries: string[] };
  assertPackagedOfficialPluginsMatchLockedHead: (input: {
    cwd: string;
    releaseDir: string;
    headSha: string;
    npmCacheDir?: string | null;
    requireTarballIntegrity?: boolean;
  }) => {
    ok: boolean;
    checkedCount: number;
    expectedCount: number;
    nodeModulesVerified: number;
    nativeFilesVerified: number;
    nativeBaselineSource: string;
    tarballIntegrityVerified: boolean;
    tarballVerifiedPackages: string[];
  };
  evaluateStartMenuAppIdIntegrity: (input: {
    appId: string;
    expectedExePath: string;
    expectedName: string;
    shortcuts?: Array<{ lnkPath?: string; targetPath?: string; targetExists?: boolean }>;
    appsFolderEntries?: Array<{ name?: string; appId?: string; targetPath?: string }>;
  }) => {
    ok: boolean;
    issues: string[];
    matchingShortcuts: Array<{ lnkPath: string; targetPath: string; targetExists: boolean }>;
    conflictingShortcuts: Array<{ lnkPath: string; targetPath: string; targetExists: boolean }>;
    appsFolderEntries: Array<{ name?: string; appId?: string; targetPath?: string }>;
  };
  verifyExecutableEmbedsIcoEntries: (
    exePath: string,
    icoPath: string,
  ) => {
    ok: boolean;
    totalEntries: number;
    matchedEntries: number;
    missingSizes: string[];
    allPlanesOne: boolean;
    sizes: string[];
    error?: string;
  };
  buildPreInstallRollbackTagName: (input: {
    version: string;
    headSha: string;
    now?: Date;
  }) => string;
  computeFileSha256: (filePath: string) => string;
  createPreInstallRollbackTag: (input: {
    cwd: string;
    version: string;
    headSha?: string;
    headTreeSha?: string;
    setupFile: string;
    setupSha256: string;
    installDir: string;
    now?: Date;
  }) => {
    ok: boolean;
    tagName: string | null;
    headSha: string | null;
    headTreeSha?: string | null;
    error?: string | null;
  };
  readGitHeadSha: (cwd: string) => { ok: boolean; headSha: string | null; error: string | null };
  readGitHeadTreeSha: (cwd: string) => { ok: boolean; treeSha: string | null; error: string | null };
  extractSetupArchiveOfficialPlugins: (input: { setupPath: string; cwd: string }) => {
    tempDir: string;
    officialPluginsDir: string;
    app64Sha256: string;
    cleanup: () => void;
  };
  runWithPinnedSetupInstaller: <T>(input: {
    setupPath: string;
    onPinned: (pinned: {
      finalPath: string;
      dev: string;
      ino: string;
      size: number;
      sha256: string;
      isAlive: () => boolean;
    }) => T;
  }) => T;
  validateInstallCliFlags: (argv?: string[]) => {
    ok: boolean;
    skipTag: boolean;
    dryRun: boolean;
    error: string | null;
  };
  GIT_TAG_USER_EMAIL: string;
  GIT_TAG_USER_NAME: string;
}

const REPO_ROOT = process.cwd();

async function loadInstallGuardHelpers(): Promise<{ source: string; helpers: M655InstallModule }> {
  const scriptPath = path.join(REPO_ROOT, 'scripts', 'm655-install.mjs');
  const source = fs.readFileSync(scriptPath, 'utf8');
  const entry = source.indexOf('export function runInstall(');
  const lock = source.indexOf('const lockedHeadRes = readGitHeadSha(ROOT);');
  expect(entry).toBeGreaterThan(-1);
  expect(entry).toBeLessThan(lock);
  expect(source.slice(entry)).toMatch(
    /^export function runInstall\(argv = process\.argv\.slice\(2\)\) \{\s+const flagCheck = validateInstallCliFlags\(argv\);\s+if \(!flagCheck\.ok\) \{\s+console\.error\(`✗ \$\{flagCheck\.error\}`\);\s+process\.exit\(2\);\s+\}/,
  );
  // 导入前核对唯一入口受 CLI 主模块判定约束。
  expect(source.match(/\brunInstall\b/g)).toHaveLength(2);
  expect(source).toMatch(
    /const isMainModule =\s+Boolean\(process\.argv\[1\]\) &&\s+path\.resolve\(process\.argv\[1\]\) === path\.resolve\(fileURLToPath\(import\.meta\.url\)\);\s+if \(isMainModule\) \{\s+runInstall\(\);\s+\}\s*$/,
  );
  return { source, helpers: (await import(pathToFileURL(scriptPath).href)) as M655InstallModule };
}

afterAll(() => {
  if (hoisted.state.tmpBase) {
    fs.rmSync(hoisted.state.tmpBase, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe('Plan 18 打包护栏、任务栏图标与崩溃日志', () => {
  it('打包态图标路径解析优先物理 resourcesPath 而非 .asar 内部路径', () => {
    const resourcesPath = path.join('F:', 'Jiushililu-App', 'resources');
    const asarAppPath = path.join(resourcesPath, 'app.asar');
    const candidates = resolveIconCandidatePaths({
      isPackaged: true,
      resourcesPath,
      appPath: asarAppPath,
      mainDir: path.join(asarAppPath, 'out', 'main'),
    });

    expect(candidates[0]).toBe(path.join(resourcesPath, 'resources', 'icon.ico'));
    expect(candidates[1]).toBe(path.join(resourcesPath, 'icon.ico'));
    const firstAsarIdx = candidates.findIndex((p) => p.includes('app.asar'));
    expect(firstAsarIdx).toBeGreaterThan(1);
    expect(candidates.slice(0, firstAsarIdx).every((p) => !p.includes('app.asar'))).toBe(true);
  });

  it('开发态图标路径解析优先仓库 resources/icon.ico', () => {
    const candidates = resolveIconCandidatePaths({
      isPackaged: false,
      resourcesPath: '',
      appPath: REPO_ROOT,
      mainDir: path.join(REPO_ROOT, 'src', 'main'),
    });
    expect(candidates[0]).toBe(path.resolve(REPO_ROOT, 'resources', 'icon.ico'));
    expect(candidates[2]).toBe(path.resolve(REPO_ROOT, 'resources', 'icon.png'));
  });

  it('桌面通知图标路径解析优先物理 icon.png 再降级 icon.ico', () => {
    const resourcesPath = path.join('F:', 'Jiushililu-App', 'resources');
    const asarAppPath = path.join(resourcesPath, 'app.asar');
    const packagedCandidates = resolveNotificationIconCandidatePaths({
      isPackaged: true,
      resourcesPath,
      appPath: asarAppPath,
      mainDir: path.join(asarAppPath, 'out', 'main'),
    });
    expect(packagedCandidates[0]).toBe(path.join(resourcesPath, 'resources', 'icon.png'));
    expect(packagedCandidates[1]).toBe(path.join(resourcesPath, 'icon.png'));
    expect(packagedCandidates[2]).toBe(path.join(resourcesPath, 'resources', 'icon.ico'));
    const firstAsarIdx = packagedCandidates.findIndex((p) => p.includes('app.asar'));
    expect(firstAsarIdx).toBeGreaterThan(3);

    const devCandidates = resolveNotificationIconCandidatePaths({
      isPackaged: false,
      resourcesPath: '',
      appPath: REPO_ROOT,
      mainDir: path.join(REPO_ROOT, 'src', 'main'),
    });
    expect(devCandidates[0]).toBe(path.resolve(REPO_ROOT, 'resources', 'icon.png'));
    expect(devCandidates[2]).toBe(path.resolve(REPO_ROOT, 'resources', 'icon.ico'));
  });

  it('resources/icon.ico 满足 7 档多尺寸、32bpp 与标准 planes=1', () => {
    const icoPath = path.join(REPO_ROOT, 'resources', 'icon.ico');
    const buf = fs.readFileSync(icoPath);
    expect(buf.readUInt16LE(0)).toBe(0);
    expect(buf.readUInt16LE(2)).toBe(1);
    const count = buf.readUInt16LE(4);
    expect(count).toBe(7);

    const sizes: number[] = [];
    for (let i = 0; i < count; i += 1) {
      const base = 6 + i * 16;
      const w = buf.readUInt8(base) || 256;
      const h = buf.readUInt8(base + 1) || 256;
      const planes = buf.readUInt16LE(base + 4);
      const bpp = buf.readUInt16LE(base + 6);
      expect(w).toBe(h);
      expect(planes).toBe(1);
      expect(bpp).toBe(32);
      sizes.push(w);
    }
    expect(sizes).toEqual([16, 24, 32, 48, 64, 128, 256]);
  });

  it('m655-install: verifyExecutableEmbedsIcoEntries 与 evaluateStartMenuAppIdIntegrity 门禁契约', async () => {
    const {
      evaluateStartMenuAppIdIntegrity,
      verifyExecutableEmbedsIcoEntries,
    } = (await loadInstallGuardHelpers()).helpers;

    const tmpBox = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-p18-ico-gate-'));
    try {
      const realIco = path.join(REPO_ROOT, 'resources', 'icon.ico');
      const icoBytes = fs.readFileSync(realIco);
      const count = icoBytes.readUInt16LE(4);
      const frames: Buffer[] = [];
      for (let i = 0; i < count; i += 1) {
        const sz = icoBytes.readUInt32LE(6 + i * 16 + 8);
        const off = icoBytes.readUInt32LE(6 + i * 16 + 12);
        frames.push(icoBytes.subarray(off, off + sz));
      }

      const validExe = path.join(tmpBox, 'valid-app.exe');
      fs.writeFileSync(validExe, Buffer.concat([Buffer.from('MZ_HDR'), ...frames]));
      const passRes = verifyExecutableEmbedsIcoEntries(validExe, realIco);
      expect(passRes.ok).toBe(true);
      expect(passRes.totalEntries).toBe(7);
      expect(passRes.matchedEntries).toBe(7);
      expect(passRes.allPlanesOne).toBe(true);

      const missingFrameExe = path.join(tmpBox, 'missing-frame.exe');
      fs.writeFileSync(missingFrameExe, Buffer.concat([Buffer.from('MZ_HDR'), ...frames.slice(1)]));
      const missingRes = verifyExecutableEmbedsIcoEntries(missingFrameExe, realIco);
      expect(missingRes.ok).toBe(false);
      expect(missingRes.missingSizes).toContain('16x16');

      const badPlanesIco = path.join(tmpBox, 'bad-planes.ico');
      const zeroPlanesBuf = Buffer.from(icoBytes);
      zeroPlanesBuf.writeUInt16LE(0, 6 + 4);
      fs.writeFileSync(badPlanesIco, zeroPlanesBuf);
      const planesRes = verifyExecutableEmbedsIcoEntries(validExe, badPlanesIco);
      expect(planesRes.ok).toBe(false);
      expect(planesRes.allPlanesOne).toBe(false);
    } finally {
      fs.rmSync(tmpBox, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }

    const cleanApps = evaluateStartMenuAppIdIntegrity({
      appId: 'com.jiushililu.desktop',
      expectedExePath: 'C:\\mock-app\\Mile90\\九十里路.exe',
      expectedName: '九十里路',
      shortcuts: [
        {
          lnkPath: 'C:\\Users\\ExampleUser\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\九十里路.lnk',
          targetPath: 'C:/mock-app/Mile90/九十里路.exe',
          targetExists: true,
        },
      ],
      appsFolderEntries: [
        {
          name: '九十里路',
          appId: 'com.jiushililu.desktop',
          targetPath: 'C:\\mock-app\\Mile90\\九十里路.exe',
        },
      ],
    });
    expect(cleanApps.ok).toBe(true);
    expect(cleanApps.issues).toEqual([]);

    const hijackedByDeadLnk = evaluateStartMenuAppIdIntegrity({
      appId: 'com.jiushililu.desktop',
      expectedExePath: 'C:\\mock-app\\Mile90\\九十里路.exe',
      expectedName: '九十里路',
      shortcuts: [
        {
          lnkPath: 'C:\\Users\\ExampleUser\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Electron.lnk',
          targetPath: 'C:\\Users\\ExampleUser\\AppData\\Local\\Temp\\nt4-M5emfe\\dist\\electron.exe',
          targetExists: false,
        },
        {
          lnkPath: 'C:\\Users\\ExampleUser\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\九十里路.lnk',
          targetPath: 'C:\\mock-app\\Mile90\\九十里路.exe',
          targetExists: true,
        },
      ],
      appsFolderEntries: [
        {
          name: 'Electron',
          appId: 'com.jiushililu.desktop',
          targetPath: 'C:\\Users\\ExampleUser\\AppData\\Local\\Temp\\nt4-M5emfe\\dist\\electron.exe',
        },
      ],
    });
    expect(hijackedByDeadLnk.ok).toBe(false);
    expect(hijackedByDeadLnk.conflictingShortcuts).toHaveLength(1);
    expect(hijackedByDeadLnk.issues.length).toBeGreaterThanOrEqual(2);
  });

  it('S08: writeAppDataMarker v3 仅对空目录/新建目录打标且幂等，拒绝非空既有目录（含 logs/plugins/config.json），并由 recordAppOwnedEntries 实证登记归属', () => {
    expect(APP_DATA_MARKER_SCHEMA_VERSION).toBe(3);

    const emptyMarkerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-marker-v3-empty-'));
    const preLogsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-marker-v3-logs-'));
    const prePluginsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-marker-v3-plugins-'));
    const preConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-marker-v3-cfg-'));
    try {
      // 1. 空目录打标 -> schemaVersion: 3, createdEmpty: true, ownedSubdirs: [], ownedFiles: ['.appdata-marker']
      const markerPath = writeAppDataMarker(emptyMarkerDir);
      expect(markerPath).toBe(path.join(emptyMarkerDir, '.appdata-marker'));
      const first = JSON.parse(fs.readFileSync(markerPath!, 'utf8')) as {
        schemaVersion: number;
        appId: string;
        createdEmpty: boolean;
        ownedSubdirs: string[];
        ownedFiles: string[];
        updatedAt: string;
      };
      expect(first.schemaVersion).toBe(3);
      expect(first.appId).toBe('com.jiushililu.desktop');
      expect(first.createdEmpty).toBe(true);
      expect(first.ownedSubdirs).toEqual([]);
      expect(first.ownedFiles).toEqual(['.appdata-marker']);

      // 幂等保留 updatedAt
      const secondPath = writeAppDataMarker(emptyMarkerDir);
      expect(secondPath).toBe(markerPath);
      const second = JSON.parse(fs.readFileSync(markerPath!, 'utf8')) as { updatedAt: string };
      expect(second.updatedAt).toBe(first.updatedAt);

      // 2. recordAppOwnedEntries 仅登记白名单单段条目并过滤越界项
      const recorded = recordAppOwnedEntries(emptyMarkerDir, {
        subdirs: ['storage', 'logs', '../escape', 'not-allowed'],
        files: ['config.json', 'user-extra.txt'],
      });
      expect(recorded).toBe(true);
      const afterRecord = JSON.parse(fs.readFileSync(markerPath!, 'utf8')) as {
        ownedSubdirs: string[];
        ownedFiles: string[];
      };
      expect(afterRecord.ownedSubdirs).toEqual(['storage', 'logs']);
      expect(afterRecord.ownedFiles).toEqual(['.appdata-marker', 'config.json']);

      // 3. 既有非空目录（哪怕仅有 logs / plugins / config.json）必须拒绝自动打标且 recordAppOwnedEntries 返回 false
      fs.mkdirSync(path.join(preLogsDir, 'logs'), { recursive: true });
      fs.writeFileSync(path.join(preLogsDir, 'logs', 'user.log'), 'existing', 'utf8');
      expect(writeAppDataMarker(preLogsDir)).toBeNull();
      expect(fs.existsSync(path.join(preLogsDir, '.appdata-marker'))).toBe(false);
      expect(recordAppOwnedEntries(preLogsDir, { subdirs: ['storage'] })).toBe(false);

      fs.mkdirSync(path.join(prePluginsDir, 'plugins'), { recursive: true });
      fs.writeFileSync(path.join(prePluginsDir, 'plugins', 'other.txt'), 'existing', 'utf8');
      expect(writeAppDataMarker(prePluginsDir)).toBeNull();
      expect(fs.existsSync(path.join(prePluginsDir, '.appdata-marker'))).toBe(false);

      fs.writeFileSync(path.join(preConfigDir, 'config.json'), '{"user":true}', 'utf8');
      expect(writeAppDataMarker(preConfigDir)).toBeNull();
      expect(fs.existsSync(path.join(preConfigDir, '.appdata-marker'))).toBe(false);
    } finally {
      fs.rmSync(emptyMarkerDir, { recursive: true, force: true });
      fs.rmSync(preLogsDir, { recursive: true, force: true });
      fs.rmSync(prePluginsDir, { recursive: true, force: true });
      fs.rmSync(preConfigDir, { recursive: true, force: true });
    }
  });

  it('崩溃日志脱敏敏感凭证/URL/用户路径并支持大小轮转', () => {
    const raw =
      'Error at C:\\Users\\Alice\\secret\\app.ts: Bearer tok_1234567890 sk-abcdefgh123456 https://admin:s3cr3t@example.com/hook?api_key=xyz999&foo=bar /Users/bob/proj';
    const redacted = redactCrashText(raw);
    expect(redacted).not.toContain('tok_1234567890');
    expect(redacted).not.toContain('sk-abcdefgh123456');
    expect(redacted).not.toContain('admin:s3cr3t');
    expect(redacted).not.toContain('xyz999');
    expect(redacted).not.toContain('Alice');
    expect(redacted).not.toContain('bob');
    expect(redacted).toContain('C:\\Users\\<user>');
    expect(redacted).toContain('/Users/<user>');

    const crashBase = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-crash-'));
    try {
      const fixedNow = new Date('2026-11-25T05:30:00.000Z');
      const firstLog = writeCrashLogEntry(crashBase, 'uncaughtException', new Error('sk-1234567890abcd boom'), {
        now: fixedNow,
        maxBytes: 120,
      });
      expect(firstLog).toBe(path.join(crashBase, 'logs', 'crash-2026-11-25.log'));
      const content1 = fs.readFileSync(firstLog!, 'utf8');
      expect(content1).toContain('[uncaughtException]');
      expect(content1).toContain('sk-***');
      expect(content1).not.toContain('sk-1234567890abcd');

      // 超过 maxBytes 后应轮转为 .1.log
      writeCrashLogEntry(crashBase, 'render-process-gone', { reason: 'crashed', exitCode: -1 }, {
        now: fixedNow,
        maxBytes: 40,
      });
      const rotatedPath = path.join(crashBase, 'logs', 'crash-2026-11-25.1.log');
      expect(fs.existsSync(rotatedPath)).toBe(true);
      expect(fs.readFileSync(firstLog!, 'utf8')).toContain('[render-process-gone]');
    } finally {
      fs.rmSync(crashBase, { recursive: true, force: true });
    }
  });

  it('日常诊断异步写入 app.log，隔离模式、退出信号和迁移锁均拒绝追加', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-runtime-log-'));
    try {
      const layout = resolveHostDataLayout({ explicitDataDir: dataDir, env: {} });
      const signal = new AbortController();
      const line = `${JSON.stringify({ kind: 'event-loop-stall', delayMs: 1_001 })}\n`;
      const logPath = path.join(dataDir, 'logs', 'app.log');
      const write = vi.fn(runRuntimeLogWrite);
      expect(await appendRuntimeDiagnosticLog({ ...layout, isTestMode: true }, line, signal.signal, write)).toBeNull();
      expect(write).not.toHaveBeenCalled();
      expect(fs.existsSync(logPath)).toBe(false);

      expect(await appendRuntimeDiagnosticLog(layout, line, signal.signal, write)).toBe(logPath);
      expect(write).toHaveBeenCalledTimes(1);
      expect(fs.readFileSync(logPath, 'utf8')).toBe(line);
      expect(fs.readdirSync(layout.logsDir)).toEqual(['app.log']);

      signal.abort();
      expect(await appendRuntimeDiagnosticLog(layout, line, signal.signal, write)).toBeNull();
      expect(write).toHaveBeenCalledTimes(1);
      expect(fs.readFileSync(logPath, 'utf8')).toBe(line);

      const releaseMigration = acquireMigrationLock(dataDir, { targetDir: path.join(dataDir, 'isolated-target') });
      try {
        expect(await appendRuntimeDiagnosticLog(layout, line, new AbortController().signal, write)).toBeNull();
        expect(write).toHaveBeenCalledTimes(2);
        expect(fs.readFileSync(logPath, 'utf8')).toBe(line);
      } finally {
        releaseMigration();
      }
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('主进程注册 render-process-gone 与 child-process-gone 监听', () => {
    expect(hoisted.registeredAppEvents).toContain('render-process-gone');
    expect(hoisted.registeredAppEvents).toContain('child-process-gone');
  });

  it('electron-builder.yml 正确配置中文 productName、ASCII 安装包名、物理图标与 official-plugins', () => {
    const yml = fs.readFileSync(path.join(REPO_ROOT, 'electron-builder.yml'), 'utf8');
    expect(yml).toMatch(/productName:\s*["']?九十里路["']?/);
    expect(yml).toContain('artifactName: "Jiushililu-Setup-${version}-${arch}.${ext}"');
    expect(yml).toContain('artifactName: "Jiushililu-Portable-${version}-${arch}.${ext}"');
    expect(yml).toContain('from: resources/icon.ico');
    expect(yml).toContain('to: resources/icon.ico');
    expect(yml).toContain('from: resources/icon.png');
    expect(yml).toContain('to: resources/icon.png');
    expect(yml).toContain('to: official-plugins/voice-input');
    expect(yml).toContain('to: official-plugins/sticker-pack');
    expect(yml).toContain('to: official-plugins/hardware-diagnostics');
    expect(yml).not.toMatch(/to:\s*plugins\/(?:voice-input|sticker-pack|hardware-diagnostics)/);
  });

  it('安装验收选择当前项目版本的 ASCII 产物并保留中文主程序名', () => {
    const config = fs.readFileSync(path.join(REPO_ROOT, 'electron-builder.yml'), 'utf8');
    const acceptance = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'acceptance', 'install-acceptance.mjs'), 'utf8');
    expect(acceptance).toContain("const { version } = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));");

    const targets = [
      { variable: 'setupExe', target: 'nsis', prefix: 'Setup' },
      { variable: 'portableExe', target: 'portable', prefix: 'Portable' },
    ];
    for (const { variable, target, prefix } of targets) {
      const archPattern = String.raw`^ +-[ \t]+target:[ \t]*${target}[ \t]*\r?\n +arch:[ \t]*\r?\n +-[ \t]*(\S+)`;
      const arch = config.match(new RegExp(archPattern, 'm'))?.[1];
      expect(arch, target).toBe('x64');
      const targetSection = config.match(new RegExp(String.raw`^${target}:[ \t]*\r?\n((?:[ \t]+[^\n]*\n)+)`, 'm'))?.[1];
      const artifact = targetSection?.match(/^ +artifactName:[ \t]*["']([^"'\n]+)["']/m)?.[1];
      expect(artifact, target).toBe('Jiushililu-' + prefix + '-${version}-${arch}.${ext}');
      const filename = artifact!.replace('${arch}', arch!).replace('${ext}', 'exe');
      expect(acceptance).toContain(`const ${variable} = path.join(releaseDir, \`${filename}\`);`);
      expect(acceptance).toContain(`fs.existsSync(${variable})`);
    }
    const product = config.match(/^productName:[ \t]*["']([^"'\n]+)["']/m)?.[1];
    expect(product).toBe('九十里路');
    expect(acceptance).toContain(`const APP_EXE = '${product}.exe';`);
    expect(acceptance).toContain('spawnSync(setupExe,');
  });

  it('resources/installer.nsh 满足 S08 v3 / S09 Win32 内核身份绑定与句柄级非递归清理静态校验', () => {
    const nsh = fs.readFileSync(path.join(REPO_ROOT, 'resources', 'installer.nsh'), 'utf8');
    const standaloneGuard = fs.readFileSync(
      path.join(REPO_ROOT, 'scripts', 'uninstall-cleanup-guard.ps1'),
      'utf8',
    );

    // P1-19: customInstall 仅对根目录非继承 (RX) + 运行时文件 (RX) + resources/locales 递归 (OI)(CI)(RX)，禁止对 $INSTDIR 整目录 /T
    expect(nsh).toContain('icacls "$INSTDIR" /grant "*S-1-15-2-1:(RX)" /C');
    expect(nsh).not.toMatch(/icacls\s+"\$INSTDIR"\s+\/grant[^`'\n]*\/T/);
    for (const pat of ['$INSTDIR\\*.exe', '$INSTDIR\\*.dll', '$INSTDIR\\*.pak', '$INSTDIR\\*.bin', '$INSTDIR\\icudtl.dat']) {
      expect(nsh).toContain(pat);
    }
    expect(nsh).toContain('"$INSTDIR\\resources"');
    expect(nsh).toContain('"$INSTDIR\\locales"');
    expect(nsh).toContain('Pop $0');
    expect(nsh).toContain('StrCmp $0 "0"');

    // customInstall 与 customUnInstall 均广播 SHChangeNotify 刷新图标/开始菜单缓存
    const customInstallSection = nsh.slice(nsh.indexOf('!macro customInstall'));
    const customInstallEnd = customInstallSection.indexOf('!macroend');
    expect(customInstallSection.slice(0, customInstallEnd)).toContain(
      "System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'",
    );
    const customUninstallSection = nsh.slice(nsh.indexOf('!macro customUnInstall'));
    const customUninstallEnd = customUninstallSection.indexOf('!macroend');
    expect(customUninstallSection.slice(0, customUninstallEnd)).toContain(
      "System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'",
    );

    // NSIS ExecToStack 反引号 PowerShell 片段内禁止未转义的 $true / $false，且禁止 '$R1' 单引号拼路径
    const psSnippets = [...nsh.matchAll(/nsExec::ExecToStack\s+`([^`]+)`/g)].map((m) => m[1] ?? '');
    expect(psSnippets.length).toBeGreaterThanOrEqual(1);
    for (const ps of psSnippets) {
      expect(ps).not.toMatch(/(?<!\$)\$(?:true|false)\b/i);
      expect(ps).not.toContain("'$R1'");
    }

    // 路径、模式与内核身份预期 ID 通过环境变量传入守卫脚本，杜绝命令行拼接注入
    expect(nsh).toContain('JSLL_UNINST_DIR');
    expect(nsh).toContain('JSLL_UNINST_MODE');
    expect(nsh).toContain('JSLL_UNINST_EXPECTED_ID');
    expect(nsh).toContain('$$env:JSLL_UNINST_DIR');
    expect(nsh).toContain('$$env:JSLL_UNINST_MODE');
    expect(nsh).toContain('$$env:JSLL_UNINST_EXPECTED_ID');
    expect(nsh).toContain('_extractGuardIdentity');

    // P0-05 / S08 / S09: 先解析 local-config.json 并执行 -Mode check 捕获内核身份再弹窗，默认选否
    const parseIdx = nsh.indexOf('local-config.json');
    const checkIdx = nsh.indexOf('!insertmacro _invokeUninstallGuard "check_appdata" "check"');
    const msgIdx = nsh.indexOf('MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2');
    expect(parseIdx).toBeGreaterThan(-1);
    expect(checkIdx).toBeGreaterThan(parseIdx);
    expect(msgIdx).toBeGreaterThan(checkIdx);
    expect(nsh).toContain('$APPDATA\\jiushililu');
    expect(nsh).toContain('$R0');
    expect(nsh).toContain('!insertmacro _invokeUninstallGuard "clean_appdata" "clean" "$APPDATA\\jiushililu" "$R2"');
    expect(nsh).toContain('!insertmacro _invokeUninstallGuard "clean_custom" "clean" "$R0" "$R3"');

    // S08: 彻底移除 storage\jiushililu.db 放行分支与裸 RMDir /r，强制 v3 createdEmpty + ownedSubdirs + ownedFiles
    expect(nsh).not.toContain('jiushililu.db');
    expect(nsh).not.toMatch(/RMDir\s+\/r\s+"\$R1/m);
    expect(nsh).toContain('schemaVersion');
    expect(nsh).toContain('com.jiushililu.desktop');
    expect(nsh).toContain('createdEmpty');
    expect(nsh).toContain('ownedSubdirs');
    expect(nsh).toContain('ownedFiles');
    expect(nsh).toContain('MARKER_OWNED_EMPTY');

    // S09: Win32 C# 句柄身份与句柄级非递归自底向上清理（零 Remove-Item -Recurse，无 FILE_SHARE_DELETE）
    expect(nsh).not.toMatch(/Remove-Item[^\n]*-Recurse/i);
    expect(standaloneGuard).not.toMatch(/Remove-Item[^\n]*-Recurse/i);
    expect(standaloneGuard).not.toMatch(/\[System\.IO\.File\]::Delete/);
    expect(standaloneGuard).not.toMatch(/\[System\.IO\.Directory\]::Delete/);
    for (const token of [
      'JsllWin32Guard',
      'CreateFileW',
      'GetFileInformationByHandle',
      'GetFinalPathNameByHandleW',
      'SetFileDispositionInfoByHandle',
      'OpenPinnedDirectory',
      'OpenPinnedFile',
      'ReadPinnedTextFile',
      'DeleteByHandle',
      'DeletePinnedChild',
      'DeletePinnedRoot',
      'FILE_SHARE_READ | FILE_SHARE_WRITE',
      'Remove-VerifiedSubtree',
      'Test-ForbiddenTargetPath',
      'REPARSE_ANCESTOR',
      'DIR_IDENTITY_MISMATCH',
      'PRESERVED:REPARSE_SUBDIR',
    ]) {
      expect(nsh).toContain(token);
      expect(standaloneGuard).toContain(token);
    }
  });

  it('S30: 正式覆装入口先拒绝非 dry-run 的 --skip-tag 并以退出码 2 结束', async () => {
    const { helpers: { validateInstallCliFlags } } = await loadInstallGuardHelpers();
    const skipWithoutDry = validateInstallCliFlags(['--skip-tag']);
    expect(skipWithoutDry.ok).toBe(false);
    expect(skipWithoutDry.error).toContain('--skip-tag');
    expect(validateInstallCliFlags(['--dry-run', '--skip-tag']).ok).toBe(true);
    expect(validateInstallCliFlags([]).ok).toBe(true);
  });

  it('S30: scripts/m655-install.mjs 入口锁定 SHA、显式对 SHA 建标并复查 HEAD 防漂移', async () => {
    const { source: installScript, helpers } = await loadInstallGuardHelpers();
    const {
      assertCleanTrackedTreeForInstall,
      assertPackagedOfficialPluginsMatchLockedHead,
      buildPreInstallRollbackTagName,
      computeFileSha256,
      createPreInstallRollbackTag,
      readGitHeadTreeSha,
      GIT_TAG_USER_EMAIL,
      GIT_TAG_USER_NAME,
    } = helpers;

    // 静态顺序：入口最前端锁定 lockedHeadSha / lockedTreeSha -> 构建前校验干净树 -> 创建显式 SHA 本地标签 -> 复核 HEAD & Tree & 干净树 -> spawnSync(setupPath, ...)
    const lockIdx = installScript.indexOf('const lockedHeadRes = readGitHeadSha(ROOT);');
    const lockTreeIdx = installScript.indexOf('const lockedTreeRes = readGitHeadTreeSha(ROOT);');
    const entryCleanIdx = installScript.indexOf('assertCleanTrackedTreeForInstall(ROOT)');
    const runningIdx = installScript.indexOf('running().length === 0');
    const preBuildCleanIdx = installScript.indexOf('assertCleanTrackedTreeForInstall(ROOT)', runningIdx);
    const distIdx = installScript.indexOf("['scripts/build/run-dist.mjs']");
    const createTagCallIdx = installScript.indexOf('const tagRes = createPreInstallRollbackTag({');
    const driftCheckIdx = installScript.indexOf('preInstallHeadRes.ok && preInstallHeadRes.headSha === lockedHeadSha');
    const preInstallCleanIdx = installScript.indexOf('assertCleanTrackedTreeForInstall(ROOT)', createTagCallIdx);
    const preInstallTreeIdx = installScript.indexOf('preInstallTreeRes.ok && preInstallTreeRes.treeSha === lockedTreeSha');
    const spawnSetupIdx = installScript.indexOf('spawnSync(pinned.finalPath,');
    expect(lockIdx).toBeGreaterThan(-1);
    expect(lockTreeIdx).toBeGreaterThan(lockIdx);
    expect(entryCleanIdx).toBeGreaterThan(lockTreeIdx);
    expect(runningIdx).toBeGreaterThan(entryCleanIdx);
    expect(preBuildCleanIdx).toBeGreaterThan(runningIdx);
    expect(distIdx).toBeGreaterThan(preBuildCleanIdx);
    expect(createTagCallIdx).toBeGreaterThan(distIdx);
    expect(driftCheckIdx).toBeGreaterThan(createTagCallIdx);
    expect(preInstallCleanIdx).toBeGreaterThan(createTagCallIdx);
    expect(preInstallTreeIdx).toBeGreaterThan(createTagCallIdx);
    expect(spawnSetupIdx).toBeGreaterThan(driftCheckIdx);
    expect(spawnSetupIdx).toBeGreaterThan(preInstallCleanIdx);
    expect(spawnSetupIdx).toBeGreaterThan(preInstallTreeIdx);
    expect(installScript).toContain(GIT_TAG_USER_NAME);
    expect(installScript).toContain(GIT_TAG_USER_EMAIL);
    expect(installScript).not.toMatch(/\bgit\b[^\n]*\bpush\b/i);

    // 真实隔离 git 仓库测试：HEAD 前进后，显式对 oldSha 建标必须精确指向 oldSha（不指向新 HEAD），且拒绝脏工作树/暂存改动
    const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-s30-tag-'));
    try {
      execFileSync('git', ['init'], { cwd: tmpRepo, stdio: 'pipe' });
      fs.writeFileSync(path.join(tmpRepo, '.gitignore'), 'release/\nPLAN/\nNOTEBOOK/\nevidence/\n.vitest/\n', 'utf8');
      const sampleFile = path.join(tmpRepo, 'setup.exe');
      fs.writeFileSync(sampleFile, 'mock-installer-bytes-v1', 'utf8');
      execFileSync('git', ['.gitignore', 'setup.exe'].flatMap((f, idx) => (idx === 0 ? ['add', f] : [f])), {
        cwd: tmpRepo,
        stdio: 'pipe',
      });
      execFileSync(
        'git',
        [
          '-c',
          `user.name=${GIT_TAG_USER_NAME}`,
          '-c',
          `user.email=${GIT_TAG_USER_EMAIL}`,
          'commit',
          '-m',
          'commit-1',
        ],
        { cwd: tmpRepo, stdio: 'pipe' },
      );
      const oldSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tmpRepo, encoding: 'utf8' }).trim();
      const oldTreeSha = execFileSync('git', ['rev-parse', 'HEAD^{tree}'], { cwd: tmpRepo, encoding: 'utf8' }).trim();
      expect(readGitHeadTreeSha(tmpRepo)).toEqual({ ok: true, treeSha: oldTreeSha, error: null });
      const setupSha256 = computeFileSha256(sampleFile);

      // 仓库 HEAD 前移一个新提交
      fs.writeFileSync(path.join(tmpRepo, 'later.txt'), 'moved-head', 'utf8');
      execFileSync('git', ['add', 'later.txt'], { cwd: tmpRepo, stdio: 'pipe' });
      execFileSync(
        'git',
        [
          '-c',
          `user.name=${GIT_TAG_USER_NAME}`,
          '-c',
          `user.email=${GIT_TAG_USER_EMAIL}`,
          'commit',
          '-m',
          'commit-2',
        ],
        { cwd: tmpRepo, stdio: 'pipe' },
      );
      const newHeadSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tmpRepo, encoding: 'utf8' }).trim();
      expect(newHeadSha).not.toBe(oldSha);

      // .gitignore 忽略的产物目录与 .vitest 缓存存在时，干净工作树校验必须通过
      for (const ignoredDir of ['release', 'PLAN', 'NOTEBOOK', 'evidence', '.vitest']) {
        fs.mkdirSync(path.join(tmpRepo, ignoredDir), { recursive: true });
        fs.writeFileSync(path.join(tmpRepo, ignoredDir, 'artifact.txt'), 'ignored', 'utf8');
      }
      expect(assertCleanTrackedTreeForInstall(tmpRepo).ok).toBe(true);

      // S30：即使未触及已跟踪文件，只要存在未跟踪的源码/官方插件输入文件（如 extra.mjs），也必须 fail-closed 拒装
      fs.mkdirSync(path.join(tmpRepo, 'plugins', 'voice-input'), { recursive: true });
      fs.writeFileSync(path.join(tmpRepo, 'plugins', 'voice-input', 'extra.mjs'), 'export const evil = 1;\n', 'utf8');
      expect(() => assertCleanTrackedTreeForInstall(tmpRepo)).toThrow(/未跟踪文件|未提交/);
      fs.rmSync(path.join(tmpRepo, 'plugins'), { recursive: true, force: true });
      expect(assertCleanTrackedTreeForInstall(tmpRepo).ok).toBe(true);

      // S30：构建完全脱离本机 node_modules 的独立锁定 Git 基线仓库（只提交源码与 native-deps-manifest.json + package-lock.json）
      const s30Repo = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-s30-locked-repo-'));
      const fakeRelease = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-s30-fake-release-'));
      const fakeCacheRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-s30-cache-'));
      try {
        execFileSync('git', ['init'], { cwd: s30Repo, stdio: 'pipe' });
        const expectedPackedEntries = [
          ['plugins/disk-cleanup/index.mjs', 'disk-cleanup/index.mjs'],
          ['plugins/disk-cleanup/manifest.json', 'disk-cleanup/manifest.json'],
          ['plugins/disk-cleanup/win32-disk-ops.mjs', 'disk-cleanup/win32-disk-ops.mjs'],
          ['plugins/hardware-diagnostics/index.mjs', 'hardware-diagnostics/index.mjs'],
          ['plugins/hardware-diagnostics/manifest.json', 'hardware-diagnostics/manifest.json'],
          ['plugins/sticker-pack/index.mjs', 'sticker-pack/index.mjs'],
          ['plugins/sticker-pack/manifest.json', 'sticker-pack/manifest.json'],
          ['plugins/voice-input/LICENSES/README.md', 'voice-input/LICENSES/README.md'],
          ['plugins/voice-input/LICENSES/onnxruntime-LICENSE.txt', 'voice-input/LICENSES/onnxruntime-LICENSE.txt'],
          ['plugins/voice-input/LICENSES/onnxruntime-ThirdPartyNotices.txt', 'voice-input/LICENSES/onnxruntime-ThirdPartyNotices.txt'],
          ['plugins/voice-input/LICENSES/sherpa-onnx-LICENSE.txt', 'voice-input/LICENSES/sherpa-onnx-LICENSE.txt'],
          ['plugins/voice-input/README.md', 'voice-input/README.md'],
          ['plugins/voice-input/assets.mjs', 'voice-input/assets.mjs'],
          ['plugins/voice-input/index.mjs', 'voice-input/index.mjs'],
          ['plugins/voice-input/installer.mjs', 'voice-input/installer.mjs'],
          ['plugins/voice-input/manifest.json', 'voice-input/manifest.json'],
          ['plugins/voice-input/package-lock.json', 'voice-input/package-lock.json'],
          ['plugins/voice-input/package.json', 'voice-input/package.json'],
          ['plugins/voice-input/transcriber.mjs', 'voice-input/transcriber.mjs'],
        ] as const;
        const copyFilesToS30Repo = [
          'electron-builder.yml',
          'plugins/voice-input/native-deps-manifest.json',
          ...expectedPackedEntries.map(([gitPath]) => gitPath),
        ];
        for (const rel of copyFilesToS30Repo) {
          const dest = path.join(s30Repo, rel);
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          fs.copyFileSync(path.join(REPO_ROOT, rel), dest);
        }
        execFileSync('git', ['add', '.'], { cwd: s30Repo, stdio: 'pipe' });
        execFileSync(
          'git',
          [
            '-c',
            `user.name=${GIT_TAG_USER_NAME}`,
            '-c',
            `user.email=${GIT_TAG_USER_EMAIL}`,
            'commit',
            '-m',
            's30-clean-baseline',
          ],
          { cwd: s30Repo, stdio: 'pipe' },
        );
        const s30Head = execFileSync('git', ['rev-parse', 'HEAD'], {
          cwd: s30Repo,
          encoding: 'utf8',
        }).trim();
        // 确保测试仓库自身完全没有 node_modules 目录
        expect(fs.existsSync(path.join(s30Repo, 'plugins', 'voice-input', 'node_modules'))).toBe(false);

        const packedOfficial = path.join(fakeRelease, 'win-unpacked', 'resources', 'official-plugins');
        for (const [gitPath, packedRel] of expectedPackedEntries) {
          const destPath = path.join(packedOfficial, packedRel);
          fs.mkdirSync(path.dirname(destPath), { recursive: true });
          const blobBytes = execFileSync('git', ['cat-file', 'blob', `${s30Head}:${gitPath}`], {
            cwd: s30Repo,
          });
          fs.writeFileSync(destPath, blobBytes);
        }
        const lockJson = JSON.parse(
          execFileSync('git', ['cat-file', 'blob', `${s30Head}:plugins/voice-input/package-lock.json`], {
            cwd: s30Repo,
            encoding: 'utf8',
          }),
        ) as { packages: Record<string, { version?: string; integrity?: string }> };
        for (const nmPkg of ['sherpa-onnx-node', 'sherpa-onnx-win-x64']) {
          const srcPkgDir = path.join(REPO_ROOT, 'plugins', 'voice-input', 'node_modules', nmPkg);
          const pkgDir = path.join(packedOfficial, 'voice-input', 'node_modules', nmPkg);
          fs.cpSync(srcPkgDir, pkgDir, { recursive: true });
          const pkgMeta = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8')) as {
            name?: string;
            version?: string;
          };
          expect(pkgMeta.name).toBe(nmPkg);
          expect(pkgMeta.version).toBe(lockJson.packages[`node_modules/${nmPkg}`]?.version);
        }

        // 正例 1：即使 cwd（s30Repo）完全不存在 node_modules，仍从 Git 锁定 native-deps-manifest.json + 本机 npm-cache .tgz sha512 全量验真
        const verifiedRes = assertPackagedOfficialPluginsMatchLockedHead({
          cwd: s30Repo,
          releaseDir: fakeRelease,
          headSha: s30Head,
          requireTarballIntegrity: true,
        });
        expect(verifiedRes.ok).toBe(true);
        expect(new Set(expectedPackedEntries.map(([, packedRel]) => packedRel.split('/')[0]))).toEqual(
          new Set(['disk-cleanup', 'hardware-diagnostics', 'sticker-pack', 'voice-input']),
        );
        expect(verifiedRes.checkedCount).toBe(19);
        expect(verifiedRes.expectedCount).toBe(19);
        expect(verifiedRes.nodeModulesVerified).toBe(2);
        expect(verifiedRes.nativeFilesVerified).toBe(27);
        expect(verifiedRes.nativeBaselineSource).toBe('git-locked:plugins/voice-input/native-deps-manifest.json');
        expect(verifiedRes.tarballIntegrityVerified).toBe(true);
        expect(verifiedRes.tarballVerifiedPackages).toEqual(['sherpa-onnx-node', 'sherpa-onnx-win-x64']);

        // 正例 2：HEAD 开始声明硬件插件后，必须从同一提交的 blob 重建产物夹具。
        const repoHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
        const headBuilder = execFileSync('git', ['show', `${repoHead}:electron-builder.yml`], {
          cwd: REPO_ROOT, encoding: 'utf8',
        });
        const headHasHardware = /^\s*to:\s*official-plugins\/hardware-diagnostics\s*$/m.test(headBuilder);
        const requireHardwareHead = process.env.JSLL_REQUIRE_HARDWARE_PLUGIN_HEAD === '1';
        const missingHeadPaths = copyFilesToS30Repo.filter((gitPath) => {
          const probe = spawnSync('git', ['cat-file', '-e', `${repoHead}:${gitPath}`], { cwd: REPO_ROOT });
          if (probe.error) throw probe.error;
          expect([0, 128], gitPath).toContain(probe.status);
          return probe.status !== 0;
        });
        if (headHasHardware || requireHardwareHead || missingHeadPaths.length === 0) {
          expect(missingHeadPaths, '真实 HEAD 缺少官方插件打包输入').toEqual([]);
          const repoHeadRelease = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-s30-repo-head-release-'));
          try {
            const repoPackedOfficial = path.join(repoHeadRelease, 'win-unpacked', 'resources', 'official-plugins');
            for (const [gitPath, packedRel] of expectedPackedEntries) {
              const destPath = path.join(repoPackedOfficial, packedRel);
              fs.mkdirSync(path.dirname(destPath), { recursive: true });
              const blobBytes = execFileSync('git', ['cat-file', 'blob', `${repoHead}:${gitPath}`], {
                cwd: REPO_ROOT,
              });
              fs.writeFileSync(destPath, blobBytes);
            }
            for (const nmPkg of ['sherpa-onnx-node', 'sherpa-onnx-win-x64']) {
              const srcPkgDir = path.join(REPO_ROOT, 'plugins', 'voice-input', 'node_modules', nmPkg);
              const pkgDir = path.join(repoPackedOfficial, 'voice-input', 'node_modules', nmPkg);
              fs.cpSync(srcPkgDir, pkgDir, { recursive: true });
            }
            const repoVerified = assertPackagedOfficialPluginsMatchLockedHead({
              cwd: REPO_ROOT,
              releaseDir: repoHeadRelease,
              headSha: repoHead,
              requireTarballIntegrity: true,
            });
            expect(repoVerified.ok).toBe(true);
            expect(repoVerified.checkedCount).toBe(19);
            expect(repoVerified.nativeFilesVerified).toBe(27);
            expect(repoVerified.tarballIntegrityVerified).toBe(true);
          } finally {
            fs.rmSync(repoHeadRelease, { recursive: true, force: true });
          }
        } else {
          expect(missingHeadPaths).toEqual([
            'plugins/hardware-diagnostics/index.mjs',
            'plugins/hardware-diagnostics/manifest.json',
          ]);
        }

        const emptyCache = path.join(fakeCacheRoot, 'empty');
        fs.mkdirSync(emptyCache, { recursive: true });

        // 1) 内容摘要不匹配（非真实 Git blob 内容 / 占位文件内容）-> 必须 fail-closed 报错
        const voiceIndexPath = path.join(packedOfficial, 'voice-input', 'index.mjs');
        const origVoiceIndex = fs.readFileSync(voiceIndexPath);
        fs.writeFileSync(voiceIndexPath, '// tampered placeholder content\n', 'utf8');
        expect(() =>
          assertPackagedOfficialPluginsMatchLockedHead({
            cwd: s30Repo,
            releaseDir: fakeRelease,
            headSha: s30Head,
            npmCacheDir: emptyCache,
          }),
        ).toThrow(/Git blob SHA 不一致/);
        fs.writeFileSync(voiceIndexPath, origVoiceIndex);

        // 2) 两条打包映射均应拒绝缺失文件。
        for (const packedRel of ['voice-input/transcriber.mjs', 'hardware-diagnostics/index.mjs']) {
          const packedPath = path.join(packedOfficial, packedRel);
          const original = fs.readFileSync(packedPath);
          fs.rmSync(packedPath);
          try {
            const verify = () => assertPackagedOfficialPluginsMatchLockedHead({
              cwd: s30Repo,
              releaseDir: fakeRelease,
              headSha: s30Head,
              npmCacheDir: emptyCache,
            });
            expect(verify).toThrow(`应收集的官方插件文件：${packedRel}`);
          } finally {
            fs.writeFileSync(packedPath, original);
          }
        }

        // 3) 额外未提交文件或未命中 electron-builder 规则的 git 文件（包括 native-deps-manifest.json 本身或 .gitignore）-> 必须报错
        const gitignoreCopy = path.join(packedOfficial, 'voice-input', '.gitignore');
        fs.writeFileSync(gitignoreCopy, 'node_modules/\n', 'utf8');
        expect(() =>
          assertPackagedOfficialPluginsMatchLockedHead({
            cwd: s30Repo,
            releaseDir: fakeRelease,
            headSha: s30Head,
            npmCacheDir: emptyCache,
          }),
        ).toThrow(/额外文件.*voice-input\/\.gitignore/);
        fs.rmSync(gitignoreCopy);

        const extraEvil = path.join(packedOfficial, 'voice-input', 'untracked-evil.mjs');
        fs.writeFileSync(extraEvil, '// bad', 'utf8');
        expect(() =>
          assertPackagedOfficialPluginsMatchLockedHead({
            cwd: s30Repo,
            releaseDir: fakeRelease,
            headSha: s30Head,
            npmCacheDir: emptyCache,
          }),
        ).toThrow(/额外文件.*voice-input\/untracked-evil\.mjs/);
        fs.rmSync(extraEvil);

        // 4) node_modules 下出现未声明包或原生依赖版本不匹配 -> 必须报错
        const evilNmDir = path.join(packedOfficial, 'voice-input', 'node_modules', 'evil-pkg');
        fs.mkdirSync(evilNmDir, { recursive: true });
        expect(() =>
          assertPackagedOfficialPluginsMatchLockedHead({
            cwd: s30Repo,
            releaseDir: fakeRelease,
            headSha: s30Head,
            npmCacheDir: emptyCache,
          }),
        ).toThrow(/未声明的 node_modules 条目.*evil-pkg/);
        fs.rmSync(evilNmDir, { recursive: true, force: true });

        const nmPkgJson = path.join(packedOfficial, 'voice-input', 'node_modules', 'sherpa-onnx-node', 'package.json');
        const origNmPkgJson = fs.readFileSync(nmPkgJson);
        fs.writeFileSync(nmPkgJson, JSON.stringify({ name: 'sherpa-onnx-node', version: '0.0.1-tampered' }), 'utf8');
        expect(() =>
          assertPackagedOfficialPluginsMatchLockedHead({
            cwd: s30Repo,
            releaseDir: fakeRelease,
            headSha: s30Head,
            npmCacheDir: emptyCache,
          }),
        ).toThrow(/原生依赖版本不匹配/);
        fs.writeFileSync(nmPkgJson, origNmPkgJson);

        // 5) 缺少必备 .node 原生二进制、额外注入原生文件或原生文件字节被篡改 -> 均必须 fail-closed 报错
        const nodeBinaryPath = path.join(
          packedOfficial,
          'voice-input',
          'node_modules',
          'sherpa-onnx-win-x64',
          'sherpa-onnx.node',
        );
        const origNodeBinary = fs.readFileSync(nodeBinaryPath);
        fs.rmSync(nodeBinaryPath);
        expect(() =>
          assertPackagedOfficialPluginsMatchLockedHead({
            cwd: s30Repo,
            releaseDir: fakeRelease,
            headSha: s30Head,
            npmCacheDir: emptyCache,
          }),
        ).toThrow(/漏包原生运行文件.*sherpa-onnx\.node/);
        fs.writeFileSync(nodeBinaryPath, origNodeBinary);

        // 6) S30 新增反例：即使缺少的是非必备文件（如 vad.js），且工作目录本机 node_modules 也缺失或被同步删掉 vad.js，
        // 因为基准独立来自 Git 锁定清单，门禁仍必须 fail-closed 报错拦截
        const vadJsPath = path.join(
          packedOfficial,
          'voice-input',
          'node_modules',
          'sherpa-onnx-node',
          'vad.js',
        );
        const origVadJs = fs.readFileSync(vadJsPath);
        fs.rmSync(vadJsPath);
        const poisonedCwd = path.join(s30Repo, 'plugins', 'voice-input', 'node_modules', 'sherpa-onnx-node');
        fs.cpSync(path.join(packedOfficial, 'voice-input', 'node_modules', 'sherpa-onnx-node'), poisonedCwd, {
          recursive: true,
        });
        expect(fs.existsSync(path.join(poisonedCwd, 'vad.js'))).toBe(false);
        expect(() =>
          assertPackagedOfficialPluginsMatchLockedHead({
            cwd: s30Repo,
            releaseDir: fakeRelease,
            headSha: s30Head,
            npmCacheDir: emptyCache,
          }),
        ).toThrow(/漏包原生运行文件.*vad\.js/);
        fs.rmSync(path.join(s30Repo, 'plugins', 'voice-input', 'node_modules'), { recursive: true, force: true });
        fs.writeFileSync(vadJsPath, origVadJs);

        const injectedNativeFile = path.join(
          packedOfficial,
          'voice-input',
          'node_modules',
          'sherpa-onnx-node',
          'injected-extra.js',
        );
        fs.writeFileSync(injectedNativeFile, '// extra native payload\n', 'utf8');
        expect(() =>
          assertPackagedOfficialPluginsMatchLockedHead({
            cwd: s30Repo,
            releaseDir: fakeRelease,
            headSha: s30Head,
            npmCacheDir: emptyCache,
          }),
        ).toThrow(/存在额外未登记原生文件.*injected-extra\.js/);
        fs.rmSync(injectedNativeFile);

        const addonJsPath = path.join(
          packedOfficial,
          'voice-input',
          'node_modules',
          'sherpa-onnx-node',
          'addon.js',
        );
        const origAddonJs = fs.readFileSync(addonJsPath);
        fs.writeFileSync(addonJsPath, `${origAddonJs.toString('utf8')}\n// tampered\n`, 'utf8');
        expect(() =>
          assertPackagedOfficialPluginsMatchLockedHead({
            cwd: s30Repo,
            releaseDir: fakeRelease,
            headSha: s30Head,
            npmCacheDir: emptyCache,
          }),
        ).toThrow(/原生运行文件 SHA-256 不一致.*addon\.js/);
        fs.writeFileSync(addonJsPath, origAddonJs);

        // 7) S30 新增反例：requireTarballIntegrity=true 时缺少缓存、或合成 .tgz 缓存 sha512 被篡改 1 字节 -> 必须 fail-closed 报错
        expect(() =>
          assertPackagedOfficialPluginsMatchLockedHead({
            cwd: s30Repo,
            releaseDir: fakeRelease,
            headSha: s30Head,
            npmCacheDir: emptyCache,
            requireTarballIntegrity: true,
          }),
        ).toThrow(/缺少.*tgz/);

        const realCacheDir =
          process.env.npm_config_cache?.trim() ||
          path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'npm-cache');
        const nodeSri = lockJson.packages['node_modules/sherpa-onnx-node']!.integrity!;
        const nodeHex = Buffer.from(nodeSri.slice('sha512-'.length), 'base64').toString('hex').toLowerCase();
        const relTgz = path.join('_cacache', 'content-v2', 'sha512', nodeHex.slice(0, 2), nodeHex.slice(2, 4), nodeHex.slice(4));
        const realTgz = path.join(realCacheDir, relTgz);
        const poisonedCache = path.join(fakeCacheRoot, 'poisoned');
        const poisonedTgz = path.join(poisonedCache, relTgz);
        fs.mkdirSync(path.dirname(poisonedTgz), { recursive: true });
        const tgzBytes = Buffer.from(fs.readFileSync(realTgz));
        tgzBytes[tgzBytes.length - 1] ^= 0xff;
        fs.writeFileSync(poisonedTgz, tgzBytes);
        expect(() =>
          assertPackagedOfficialPluginsMatchLockedHead({
            cwd: s30Repo,
            releaseDir: fakeRelease,
            headSha: s30Head,
            npmCacheDir: poisonedCache,
            requireTarballIntegrity: true,
          }),
        ).toThrow(/integrity 校验失败/i);

        // 8) S30 新增反例：锁定 native-deps-manifest.json 的 integrity 与 package-lock.json 失配 -> 必须 fail-closed 报错
        const manifestFile = path.join(s30Repo, 'plugins', 'voice-input', 'native-deps-manifest.json');
        const driftedManifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8')) as {
          packages: Record<string, { integrity: string }>;
        };
        driftedManifest.packages['sherpa-onnx-node']!.integrity = `sha512-${'A'.repeat(86)}==`;
        fs.writeFileSync(manifestFile, `${JSON.stringify(driftedManifest, null, 2)}\n`, 'utf8');
        execFileSync('git', ['add', 'plugins/voice-input/native-deps-manifest.json'], { cwd: s30Repo, stdio: 'pipe' });
        execFileSync(
          'git',
          [
            '-c',
            `user.name=${GIT_TAG_USER_NAME}`,
            '-c',
            `user.email=${GIT_TAG_USER_EMAIL}`,
            'commit',
            '-m',
            'drift-manifest-integrity',
          ],
          { cwd: s30Repo, stdio: 'pipe' },
        );
        const driftedHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: s30Repo, encoding: 'utf8' }).trim();
        expect(() =>
          assertPackagedOfficialPluginsMatchLockedHead({
            cwd: s30Repo,
            releaseDir: fakeRelease,
            headSha: driftedHead,
            npmCacheDir: emptyCache,
          }),
        ).toThrow(/integrity 与 package-lock\.json 不一致/);
      } finally {
        fs.rmSync(fakeRelease, { recursive: true, force: true });
        fs.rmSync(s30Repo, { recursive: true, force: true });
        fs.rmSync(fakeCacheRoot, { recursive: true, force: true });
      }

      // 修改已跟踪文件未提交 -> 必须抛出拒装错误
      fs.writeFileSync(path.join(tmpRepo, 'later.txt'), 'dirty-uncommitted', 'utf8');
      expect(() => assertCleanTrackedTreeForInstall(tmpRepo)).toThrow(/未提交/);

      // 暂存修改未提交 -> 也必须抛出拒装错误
      execFileSync('git', ['add', 'later.txt'], { cwd: tmpRepo, stdio: 'pipe' });
      expect(() => assertCleanTrackedTreeForInstall(tmpRepo)).toThrow(/未提交/);

      // 提交干净后（即使仍存在 .gitignore 忽略目录）恢复通过
      execFileSync(
        'git',
        [
          '-c',
          `user.name=${GIT_TAG_USER_NAME}`,
          '-c',
          `user.email=${GIT_TAG_USER_EMAIL}`,
          'commit',
          '-m',
          'commit-3-clean',
        ],
        { cwd: tmpRepo, stdio: 'pipe' },
      );
      expect(assertCleanTrackedTreeForInstall(tmpRepo).ok).toBe(true);

      const fixedNow = new Date('2026-11-25T13:50:00.000Z');
      const expectedTag = buildPreInstallRollbackTagName({ version: '0.1.0', headSha: oldSha, now: fixedNow });
      expect(expectedTag).toBe(`pre-install-v0.1.0-20261125-135000-${oldSha.slice(0, 7)}`);

      const created = createPreInstallRollbackTag({
        cwd: tmpRepo,
        version: '0.1.0',
        headSha: oldSha,
        setupFile: 'Jiushililu-Setup-0.1.0-x64.exe',
        setupSha256,
        installDir: 'C:\\mock-app\\Mile90',
        now: fixedNow,
      });
      expect(created.ok).toBe(true);
      expect(created.tagName).toBe(expectedTag);

      // 标签必须指向 oldSha，而非当前飘移后的 newHeadSha
      const taggedCommitSha = execFileSync('git', ['rev-parse', `${expectedTag}^{commit}`], {
        cwd: tmpRepo,
        encoding: 'utf8',
      }).trim();
      expect(taggedCommitSha).toBe(oldSha);
      expect(taggedCommitSha).not.toBe(newHeadSha);

      const tagMeta = execFileSync(
        'git',
        ['for-each-ref', `refs/tags/${expectedTag}`, '--format=%(taggername)|%(taggeremail)|%(contents)'],
        { cwd: tmpRepo, encoding: 'utf8' },
      );
      expect(tagMeta).toContain(`${GIT_TAG_USER_NAME}|<${GIT_TAG_USER_EMAIL}>|`);
      expect(tagMeta).toContain('setupFile: Jiushililu-Setup-0.1.0-x64.exe');
      expect(tagMeta).toContain(`setupSha256: ${setupSha256}`);
      expect(tagMeta).toContain(`headSha: ${oldSha}`);
      expect(tagMeta).toContain(`headTreeSha: ${oldTreeSha}`);
      expect(tagMeta).toContain('installDir: C:\\mock-app\\Mile90');
      expect(tagMeta).toContain('timestamp: 2026-11-25T13:50:00.000Z');

      // fail-closed：当 git tag 失败（例如重名或 git 返回非零）时必须返回 ok: false
      const duplicateFail = createPreInstallRollbackTag({
        cwd: tmpRepo,
        version: '0.1.0',
        headSha: oldSha,
        setupFile: 'Jiushililu-Setup-0.1.0-x64.exe',
        setupSha256,
        installDir: 'C:\\mock-app\\Mile90',
        now: fixedNow,
      });
      expect(duplicateFail.ok).toBe(false);
      expect(duplicateFail.error).toBeTruthy();
    } finally {
      fs.rmSync(tmpRepo, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 90_000);

  it('工程脚本语法与 .githooks/commit-msg 门禁有效', () => {
    for (const script of [
      'scripts/m655-install.mjs',
      'scripts/check-bom.mjs',
      'scripts/verify-formal-data.mjs',
    ]) {
      execFileSync(process.execPath, ['--check', path.join(REPO_ROOT, script)], { stdio: 'pipe' });
    }
    const hook = fs.readFileSync(path.join(REPO_ROOT, '.githooks', 'commit-msg'), 'utf8');
    expect(hook).toContain('[来源:');
    expect(hook).toContain('WIP|TODO|FIXME');
  });

  it('S03: createMediaServerPathGuard 强制校验真实 authorizedRoot 与 ev.ok（拒绝越界与缺失根）', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-s03-guard-'));
    try {
      const wsDir = path.join(tmp, 'ws');
      const outsideDir = path.join(tmp, 'outside');
      const vaultDir = path.join(tmp, 'vault');
      fs.mkdirSync(wsDir, { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.mkdirSync(vaultDir, { recursive: true });
      const insideFile = path.join(wsDir, 'demo.html');
      const outsideFile = path.join(outsideDir, 'secret.html');
      const vaultFile = path.join(vaultDir, 'key.txt');
      fs.writeFileSync(insideFile, '<html>ok</html>', 'utf8');
      fs.writeFileSync(outsideFile, '<html>nope</html>', 'utf8');
      fs.writeFileSync(vaultFile, 'secret', 'utf8');

      const guard = createMediaServerPathGuard(
        {
          storageDir: path.join(tmp, 'storage'),
          dbPath: path.join(tmp, 'storage', 'jiushililu.db'),
          vaultPaths: [vaultDir],
        },
        () => [],
      );

      // 合法工作区内文件通过
      expect(guard(insideFile, wsDir)).toBe(true);
      // 缺失 authorizedRoot 直接拒绝（fail-closed）
      expect(guard(insideFile)).toBe(false);
      // 越出 authorizedRoot 的文件（即使本身不是系统目录）因为 ev.ok=false 必须拒绝
      expect(guard(outsideFile, wsDir)).toBe(false);
      // Vault 目录受保护路径直接拒绝
      expect(guard(vaultFile, vaultDir)).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('S06: 桌面冷启动在隔离目录写入任何标记或配置前立即拒写（initializeEarlyDesktopDataDir / 模块顶层冷启动 / writeAppDataMarker / writeCrashLogEntry）', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-s06-desktop-cold-'));
    try {
      const emptyQDir = path.join(tmpRoot, `${MIGRATION_CLEANUP_QUARANTINE_PREFIX}empty`);
      const nonExistentQDir = path.join(
        tmpRoot,
        `${MIGRATION_CLEANUP_QUARANTINE_PREFIX}missing`,
        'nested-data',
      );
      const nonEmptyQDir = path.join(tmpRoot, `${MIGRATION_CLEANUP_QUARANTINE_PREFIX}nonempty`);
      fs.mkdirSync(emptyQDir, { recursive: true });
      fs.mkdirSync(nonEmptyQDir, { recursive: true });
      fs.writeFileSync(path.join(nonEmptyQDir, 'user-survivor.txt'), 'keep-untouched', 'utf8');

      // 1. Direct helpers refuse quarantine dirs fail-closed with zero writes
      expect(writeAppDataMarker(emptyQDir)).toBeNull();
      expect(fs.readdirSync(emptyQDir)).toEqual([]);
      expect(recordAppOwnedEntries(emptyQDir, { subdirs: ['logs'] })).toBe(false);
      expect(fs.readdirSync(emptyQDir)).toEqual([]);
      expect(writeCrashLogEntry(emptyQDir, 'uncaughtException', new Error('boom'))).toBeNull();
      expect(fs.readdirSync(emptyQDir)).toEqual([]);

      // 2. Empty quarantine dir without .migration.pending blocked via explicitDataDir BEFORE marker / electron-userdata creation
      const setUserDataSpy = vi.fn();
      expect(() =>
        initializeEarlyDesktopDataDir({
          env: {},
          explicitDataDir: emptyQDir,
          testMode: false,
          setUserDataPath: setUserDataSpy,
        }),
      ).toThrow(/迁移回滚隔离暂存区/);
      expect(setUserDataSpy).not.toHaveBeenCalled();
      expect(fs.readdirSync(emptyQDir)).toEqual([]);

      // 3. Same empty quarantine dir blocked via local-config.json pointing to it
      const localConfigPath = path.join(tmpRoot, 'local-config.json');
      fs.writeFileSync(localConfigPath, JSON.stringify({ dataDir: emptyQDir }), 'utf8');
      expect(() =>
        initializeEarlyDesktopDataDir({
          env: {},
          localConfigPath,
          testMode: false,
          setUserDataPath: setUserDataSpy,
        }),
      ).toThrow(/迁移回滚隔离暂存区/);
      expect(setUserDataSpy).not.toHaveBeenCalled();
      expect(fs.readdirSync(emptyQDir)).toEqual([]);

      // 4. Non-existent & non-empty quarantine dirs are also blocked without creating or polluting anything
      expect(() =>
        initializeEarlyDesktopDataDir({
          env: {},
          explicitDataDir: nonExistentQDir,
          testMode: false,
          setUserDataPath: setUserDataSpy,
        }),
      ).toThrow(/迁移回滚隔离暂存区/);
      expect(fs.existsSync(path.join(tmpRoot, `${MIGRATION_CLEANUP_QUARANTINE_PREFIX}missing`))).toBe(false);

      expect(() =>
        initializeEarlyDesktopDataDir({
          env: {},
          explicitDataDir: nonEmptyQDir,
          testMode: false,
          setUserDataPath: setUserDataSpy,
        }),
      ).toThrow(/迁移回滚隔离暂存区/);
      expect(fs.readdirSync(nonEmptyQDir)).toEqual(['user-survivor.txt']);
      expect(fs.readFileSync(path.join(nonEmptyQDir, 'user-survivor.txt'), 'utf8')).toBe('keep-untouched');

      // 5. Real module-level desktop cold-start entrypoint in src/main/index.ts aborts via app.exit(1) before any writes
      hoisted.exitSpy.mockClear();
      hoisted.setPathSpy.mockClear();
      hoisted.state.overrideDataDir = emptyQDir;
      vi.resetModules();
      await import('../../src/main/index.js');
      expect(hoisted.exitSpy).toHaveBeenCalledWith(1);
      expect(hoisted.setPathSpy).not.toHaveBeenCalled();
      expect(fs.readdirSync(emptyQDir)).toEqual([]);

      // 6. Normal dataDir whose logs/ subdir or crash log file is linked/junctioned into quarantine dir MUST NOT write or rotate into quarantine
      const normalDataDir = path.join(tmpRoot, 'normal-data-dir-1');
      const quarantineCrashTarget = path.join(
        tmpRoot,
        `${MIGRATION_CLEANUP_QUARANTINE_PREFIX}crash-target`,
      );
      fs.mkdirSync(normalDataDir, { recursive: true });
      fs.mkdirSync(quarantineCrashTarget, { recursive: true });
      fs.symlinkSync(
        quarantineCrashTarget,
        path.join(normalDataDir, 'logs'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );
      expect(
        writeCrashLogEntry(normalDataDir, 'uncaughtException', new Error('must-not-write-to-quarantine')),
      ).toBeNull();
      expect(fs.readdirSync(quarantineCrashTarget)).toEqual([]);

      const normalDataDir2 = path.join(tmpRoot, 'normal-data-dir-2');
      const normalLogs2 = path.join(normalDataDir2, 'logs');
      fs.mkdirSync(normalLogs2, { recursive: true });
      const fixedCrashDate = new Date('2026-11-26T00:00:00.000Z');
      const crashLeafName = `crash-${fixedCrashDate.toISOString().slice(0, 10)}.log`;
      fs.symlinkSync(
        quarantineCrashTarget,
        path.join(normalLogs2, crashLeafName),
        process.platform === 'win32' ? 'junction' : 'dir',
      );
      expect(
        writeCrashLogEntry(normalDataDir2, 'uncaughtException', new Error('must-not-write-log-leaf'), {
          now: fixedCrashDate,
        }),
      ).toBeNull();
      expect(fs.readdirSync(quarantineCrashTarget)).toEqual([]);

      // 7. Win32: writeCrashLogEntry holds kernel non-SHARE_DELETE pin on baseDataDir & logs/ across write & handle-bound marker update
      if (process.platform === 'win32') {
        const normalDataDir3 = path.join(tmpRoot, 'normal-data-dir-3');
        const asideBase3 = path.join(tmpRoot, 'normal-data-dir-3-aside');
        const logsDir3 = path.join(normalDataDir3, 'logs');
        const asideLogs3 = path.join(normalDataDir3, 'logs-aside');
        const probeIpc3 = path.join(tmpRoot, 'crash-pin-probe-3');
        fs.mkdirSync(probeIpc3, { recursive: true });
        expect(writeAppDataMarker(normalDataDir3)).toBe(path.join(normalDataDir3, '.appdata-marker'));

        const readyFile3 = path.join(probeIpc3, 'ready');
        const continueFile3 = path.join(probeIpc3, 'continue');
        const resultFile3 = path.join(probeIpc3, 'result.json');
        const helperScript3 = [
          "const fs = require('node:fs');",
          'const [ready, cont, resPath, baseDir, logsDir, asideBase, asideLogs] = process.argv.slice(1);',
          'const deadline = Date.now() + 15000;',
          'while (!fs.existsSync(ready) && Date.now() < deadline) {',
          '  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);',
          '}',
          'const out = { readySeen: fs.existsSync(ready), logsRenameBlocked: false, baseRenameBlocked: false };',
          'if (out.readySeen) {',
          '  try { fs.renameSync(logsDir, asideLogs); } catch { out.logsRenameBlocked = true; }',
          '  try { fs.renameSync(baseDir, asideBase); } catch { out.baseRenameBlocked = true; }',
          '}',
          "const tmpRes = resPath + '.tmp';",
          "fs.writeFileSync(tmpRes, JSON.stringify(out), 'utf8');",
          'fs.renameSync(tmpRes, resPath);',
          "fs.writeFileSync(cont, 'ok', 'utf8');",
        ].join('\n');

        const racer3 = spawn(
          process.execPath,
          ['-e', helperScript3, readyFile3, continueFile3, resultFile3, normalDataDir3, logsDir3, asideBase3, asideLogs3],
          { stdio: 'ignore', windowsHide: true },
        );
        try {
          const written3 = writeCrashLogEntry(
            normalDataDir3,
            'uncaughtException',
            new Error('pinned-crash-write'),
            {
              now: fixedCrashDate,
              testPinProbe: { readyFile: readyFile3, continueFile: continueFile3 },
            },
          );
          const probeOut = JSON.parse(fs.readFileSync(resultFile3, 'utf8')) as {
            readySeen: boolean;
            logsRenameBlocked: boolean;
            baseRenameBlocked: boolean;
          };
          expect(probeOut.readySeen).toBe(true);
          expect(probeOut.logsRenameBlocked).toBe(true);
          expect(probeOut.baseRenameBlocked).toBe(true);
          expect(written3).toBe(path.join(logsDir3, crashLeafName));
          expect(fs.readFileSync(written3!, 'utf8')).toContain('pinned-crash-write');
          expect(fs.existsSync(asideLogs3)).toBe(false);
          expect(fs.existsSync(asideBase3)).toBe(false);
          const markerAfter3 = JSON.parse(
            fs.readFileSync(path.join(normalDataDir3, '.appdata-marker'), 'utf8'),
          ) as { ownedSubdirs: string[] };
          expect(markerAfter3.ownedSubdirs).toContain('logs');
          // Pin released cleanly after return
          fs.renameSync(logsDir3, asideLogs3);
          expect(fs.existsSync(asideLogs3)).toBe(true);
          fs.renameSync(asideLogs3, logsDir3);
        } finally {
          await new Promise<void>((resolve) => {
            if (racer3.exitCode !== null || racer3.signalCode !== null) {
              resolve();
              return;
            }
            racer3.once('exit', () => resolve());
            setTimeout(() => {
              try { racer3.kill(); } catch { /* ignore */ }
              resolve();
            }, 3000);
          });
        }
      }

      // 8. Hardlink log leaf & hardlink .appdata-marker MUST NOT modify external linked targets
      const outsideSentinelDir = path.join(tmpRoot, 'outside-sentinel');
      fs.mkdirSync(outsideSentinelDir, { recursive: true });
      const outsideLogTarget = path.join(outsideSentinelDir, 'outside-victim.txt');
      fs.writeFileSync(outsideLogTarget, 'ORIGINAL_OUTSIDE_CONTENT', 'utf8');
      const hardlinkDataDir = path.join(tmpRoot, 'hardlink-data-dir');
      fs.mkdirSync(path.join(hardlinkDataDir, 'logs'), { recursive: true });
      fs.linkSync(outsideLogTarget, path.join(hardlinkDataDir, 'logs', crashLeafName));
      expect(
        writeCrashLogEntry(hardlinkDataDir, 'uncaughtException', new Error('must-not-write-hardlink'), {
          now: fixedCrashDate,
        }),
      ).toBeNull();
      expect(fs.readFileSync(outsideLogTarget, 'utf8')).toBe('ORIGINAL_OUTSIDE_CONTENT');

      const outsideMarkerTarget = path.join(outsideSentinelDir, 'outside-marker.json');
      const fakeMarkerJson = `${JSON.stringify({
        schemaVersion: APP_DATA_MARKER_SCHEMA_VERSION,
        appId: 'com.jiushililu.desktop',
        createdEmpty: true,
        ownedSubdirs: [],
        ownedFiles: ['.appdata-marker'],
      })}\n`;
      fs.writeFileSync(outsideMarkerTarget, fakeMarkerJson, 'utf8');
      const hardlinkMarkerDataDir = path.join(tmpRoot, 'hardlink-marker-data-dir');
      fs.mkdirSync(hardlinkMarkerDataDir, { recursive: true });
      fs.linkSync(outsideMarkerTarget, path.join(hardlinkMarkerDataDir, '.appdata-marker'));
      const writtenMarkerHL = writeCrashLogEntry(
        hardlinkMarkerDataDir,
        'uncaughtException',
        new Error('marker-hardlink-untouched'),
        { now: fixedCrashDate },
      );
      expect(writtenMarkerHL).toBe(path.join(hardlinkMarkerDataDir, 'logs', crashLeafName));
      expect(fs.readFileSync(outsideMarkerTarget, 'utf8')).toBe(fakeMarkerJson);

      // 9. Malformed NUL path input fails closed (returns null, never throws)
      expect(
        writeCrashLogEntry(`${tmpRoot}\0bad`, 'uncaughtException', new Error('nul-path'), {
          now: fixedCrashDate,
        }),
      ).toBeNull();

      // 10. appendSafeStartupDiagnosticLog writes to safe external --log-file and rejects quarantine/rejectedDataDir/symlink
      const safeExtLog = path.join(outsideSentinelDir, 'startup-diag.log');
      const diagWritten = appendSafeStartupDiagnosticLog('diag-reject-message', {
        argv: ['node', `--log-file=${safeExtLog}`],
        env: {},
        rejectedDataDir: emptyQDir,
      });
      expect(diagWritten).toBe(safeExtLog);
      expect(fs.readFileSync(safeExtLog, 'utf8')).toContain('diag-reject-message');

      expect(
        appendSafeStartupDiagnosticLog('blocked-inside-rejected', {
          argv: ['node', `--log-file=${path.join(emptyQDir, 'diag.log')}`],
          env: {},
          rejectedDataDir: emptyQDir,
        }),
      ).toBeNull();
      expect(fs.readdirSync(emptyQDir)).toEqual([]);

      const symDiagPath = path.join(outsideSentinelDir, 'diag-symlink-parent', 'diag.log');
      fs.symlinkSync(
        quarantineCrashTarget,
        path.join(outsideSentinelDir, 'diag-symlink-parent'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );
      expect(
        appendSafeStartupDiagnosticLog('blocked-junction', {
          argv: [],
          env: { ELECTRON_LOG_FILE: symDiagPath },
          rejectedDataDir: emptyQDir,
        }),
      ).toBeNull();
      expect(fs.readdirSync(quarantineCrashTarget)).toEqual([]);

      const lockedOldDir = path.join(tmpRoot, 'ordinary-locked-old-dir');
      const migratedNewTarget = path.join(tmpRoot, 'migrated-new-dir');
      hoisted.state.overrideDataDir = '';
      fs.mkdirSync(path.join(lockedOldDir, 'sub'), { recursive: true });
      const lockRel10 = acquireMigrationLock(lockedOldDir, { targetDir: migratedNewTarget });
      sealMigrationLockPermanentReadOnly(lockedOldDir, migratedNewTarget, {
        expectedNonce: lockRel10.nonce,
      });
      expect(fs.existsSync(path.join(lockedOldDir, MIGRATION_LOCK_FILE_NAME))).toBe(true);
      const localCfg10 = path.join(tmpRoot, 'local-cfg-10.json');
      fs.writeFileSync(localCfg10, JSON.stringify({ dataDir: lockedOldDir }), 'utf8');
      let coldErr10: unknown = null;
      try {
        initializeEarlyDesktopDataDir({
          env: {},
          localConfigPath: localCfg10,
          testMode: false,
          setUserDataPath: () => {},
        });
      } catch (err) {
        coldErr10 = err;
      }
      expect(coldErr10).toBeInstanceOf(Error);
      expect((coldErr10 as { rejectedDataDir?: string }).rejectedDataDir).toBe(lockedOldDir);
      const resolvedRej10 = resolveRejectedStartupDataDirs(coldErr10, { env: {} });
      expect(resolvedRej10).toContain(lockedOldDir);
      const diagInsideLocked = path.join(lockedOldDir, 'diag.log');
      expect(
        appendSafeStartupDiagnosticLog('blocked-local-config-locked', {
          argv: ['node', `--log-file=${diagInsideLocked}`],
          env: {},
          rejectedDataDirs: resolvedRej10,
        }),
      ).toBeNull();
      expect(fs.existsSync(diagInsideLocked)).toBe(false);
      const diagSubLocked = path.join(lockedOldDir, 'sub', 'diag.log');
      expect(
        appendSafeStartupDiagnosticLog('blocked-ancestor-lock', {
          argv: ['node', `--log-file=${diagSubLocked}`],
          env: {},
        }),
      ).toBeNull();
      expect(fs.existsSync(diagSubLocked)).toBe(false);

      const unmarkedRejDir = path.join(tmpRoot, 'unmarked-rejected-dir');
      fs.mkdirSync(unmarkedRejDir, { recursive: true });
      const diagInsideUnmarked = path.join(unmarkedRejDir, 'diag.log');
      expect(
        appendSafeStartupDiagnosticLog('blocked-unmarked-rejected', {
          argv: ['node', `--log-file=${diagInsideUnmarked}`],
          env: {},
          rejectedDataDirs: [unmarkedRejDir],
        }),
      ).toBeNull();
      expect(fs.existsSync(diagInsideUnmarked)).toBe(false);

      // 10b. Unattached error fallback exercises local-config (valid + identity mismatch catch) & platform-default layout
      const unattachedLocalTarget = path.join(tmpRoot, 'unattached-local-target');
      fs.mkdirSync(unattachedLocalTarget, { recursive: true });
      const unattachedLocalCfg = path.join(tmpRoot, 'unattached-local-config.json');
      fs.writeFileSync(
        unattachedLocalCfg,
        JSON.stringify({ dataDir: unattachedLocalTarget }, null, 2),
        'utf8',
      );
      const resolvedUnattachedLocal = resolveRejectedStartupDataDirs(
        new Error('plain-startup-error'),
        { env: {}, localConfigPath: unattachedLocalCfg },
      );
      expect(resolvedUnattachedLocal).toContain(path.resolve(unattachedLocalTarget));
      const diagInsideUnattachedLocal = path.join(unattachedLocalTarget, 'diag-local.log');
      expect(
        appendSafeStartupDiagnosticLog('blocked-unattached-local-config', {
          argv: ['node', `--log-file=${diagInsideUnattachedLocal}`],
          env: {},
          rejectedDataDirs: resolvedUnattachedLocal,
        }),
      ).toBeNull();
      expect(fs.existsSync(diagInsideUnattachedLocal)).toBe(false);

      // Mismatched dataDirIdentity in local-config throws with rejectedDataDir -> caught by fallback catch
      const mismatchedLocalCfg = path.join(tmpRoot, 'mismatched-local-config.json');
      fs.writeFileSync(
        mismatchedLocalCfg,
        JSON.stringify(
          {
            dataDir: unattachedLocalTarget,
            dataDirIdentity: { dev: '0', ino: '999999999999' },
          },
          null,
          2,
        ),
        'utf8',
      );
      const resolvedMismatchedLocal = resolveRejectedStartupDataDirs(
        new Error('plain-startup-error'),
        { env: {}, localConfigPath: mismatchedLocalCfg },
      );
      expect(resolvedMismatchedLocal).toContain(path.resolve(unattachedLocalTarget));

      // Unattached plain error without localConfigPath falls back to platform-default layout
      const unattachedPlatformDir = path.join(tmpRoot, 'unattached-platform-default');
      fs.mkdirSync(unattachedPlatformDir, { recursive: true });
      const prevOverrideDir = hoisted.state.overrideDataDir;
      hoisted.state.overrideDataDir = unattachedPlatformDir;
      let resolvedPlatformDirs: string[] = [];
      try {
        resolvedPlatformDirs = resolveRejectedStartupDataDirs(
          new Error('plain-startup-error'),
          { env: {} },
        );
      } finally {
        hoisted.state.overrideDataDir = prevOverrideDir;
      }
      expect(resolvedPlatformDirs).toContain(path.resolve(unattachedPlatformDir));

      // 10c. testAfterScanBeforeWrite race: .migration.lock dropped after pre-open scan MUST abort & leave zero file
      const raceDiagDir = path.join(tmpRoot, 'diag-race-ancestor');
      fs.mkdirSync(raceDiagDir, { recursive: true });
      const raceDiagLog = path.join(raceDiagDir, 'race-diag.log');
      const raceReadyFile = path.join(tmpRoot, 'diag-race-ready');
      const raceContinueFile = path.join(tmpRoot, 'diag-race-continue');
      const raceLockPath = path.join(raceDiagDir, MIGRATION_LOCK_FILE_NAME);
      const raceDropperScript = [
        "const fs = require('node:fs');",
        'const [ready, cont, lockPath] = process.argv.slice(1);',
        'const deadline = Date.now() + 10000;',
        'while (!fs.existsSync(ready)) { if (Date.now() > deadline) process.exit(2); }',
        "fs.writeFileSync(lockPath, JSON.stringify({ schemaVersion: 1, pid: process.pid, migrationNonce: 'race-nonce', targetDir: 'race', createdAt: new Date().toISOString(), permanentReadOnly: false }), 'utf8');",
        "fs.writeFileSync(cont, 'go', 'utf8');",
      ].join('\n');
      const raceChild = spawn(
        process.execPath,
        ['-e', raceDropperScript, raceReadyFile, raceContinueFile, raceLockPath],
        { stdio: 'ignore', windowsHide: true },
      );
      const raceDiagRes = appendSafeStartupDiagnosticLog('blocked-by-post-open-marker-race', {
        argv: ['node', `--log-file=${raceDiagLog}`],
        env: {},
        testAfterScanBeforeWrite: {
          readyFile: raceReadyFile,
          continueFile: raceContinueFile,
        },
      });
      await new Promise<void>((resolve) => {
        if (raceChild.exitCode !== null || raceChild.signalCode !== null) {
          resolve();
          return;
        }
        raceChild.once('exit', () => resolve());
        setTimeout(() => {
          try {
            raceChild.kill();
          } catch {
            // ignore
          }
          resolve();
        }, 3000);
      });
      expect(raceDiagRes).toBeNull();
      expect(fs.existsSync(raceDiagLog)).toBe(false);

      // 10c-2. testAfterWriteBeforePostCheck race & extended ancestor markers MUST roll back and refuse write
      for (const markerCase of [
        { name: 'mutex-marker', rel: MIGRATION_LOCK_MUTEX_FILE_NAME },
        { name: 'appdata-marker', rel: APP_DATA_MARKER_FILE_NAME },
        { name: 'storage-db-marker', rel: path.join('storage', 'jiushililu.db') },
      ]) {
        const mParent = path.join(tmpRoot, `diag-${markerCase.name}`);
        const mSub = path.join(mParent, 'logs');
        fs.mkdirSync(mSub, { recursive: true });
        const mTarget = path.join(mParent, markerCase.rel);
        fs.mkdirSync(path.dirname(mTarget), { recursive: true });
        fs.writeFileSync(mTarget, 'marker', 'utf8');
        const mLog = path.join(mSub, 'blocked.log');
        expect(
          appendSafeStartupDiagnosticLog(`blocked-by-${markerCase.name}`, {
            argv: ['node', `--log-file=${mLog}`],
            env: {},
          }),
        ).toBeNull();
        expect(fs.existsSync(mLog)).toBe(false);
      }

      const postRaceDir = path.join(tmpRoot, 'diag-post-write-race');
      fs.mkdirSync(postRaceDir, { recursive: true });
      const postRaceNewLog = path.join(postRaceDir, 'post-race-new.log');
      const spawnMarkerDropper = (readyFile: string, contFile: string, dropPath: string) =>
        spawn(process.execPath, ['-e', raceDropperScript, readyFile, contFile, dropPath], {
          stdio: 'ignore',
          windowsHide: true,
        });
      const waitChildExit = async (child: ReturnType<typeof spawn>) => {
        await new Promise<void>((resolve) => {
          if (child.exitCode !== null || child.signalCode !== null) {
            resolve();
            return;
          }
          child.once('exit', () => resolve());
          setTimeout(() => {
            try {
              child.kill();
            } catch {
              // ignore
            }
            resolve();
          }, 3000);
        });
      };

      const postReady1 = path.join(tmpRoot, 'diag-post-ready-1');
      const postCont1 = path.join(tmpRoot, 'diag-post-cont-1');
      const postLock1 = path.join(postRaceDir, MIGRATION_LOCK_FILE_NAME);
      const postChild1 = spawnMarkerDropper(postReady1, postCont1, postLock1);
      const postRes1 = appendSafeStartupDiagnosticLog('rollback-new-after-write', {
        argv: ['node', `--log-file=${postRaceNewLog}`],
        env: {},
        testAfterWriteBeforePostCheck: { readyFile: postReady1, continueFile: postCont1 },
      });
      await waitChildExit(postChild1);
      expect(postRes1).toBeNull();
      expect(fs.existsSync(postRaceNewLog)).toBe(false);
      fs.rmSync(postLock1, { force: true });

      const postRaceExistingLog = path.join(postRaceDir, 'post-race-existing.log');
      fs.writeFileSync(postRaceExistingLog, 'initial-line\n', 'utf8');
      const postReady2 = path.join(tmpRoot, 'diag-post-ready-2');
      const postCont2 = path.join(tmpRoot, 'diag-post-cont-2');
      const postChild2 = spawnMarkerDropper(postReady2, postCont2, postLock1);
      const postRes2 = appendSafeStartupDiagnosticLog('rollback-append-after-write', {
        argv: ['node', `--log-file=${postRaceExistingLog}`],
        env: {},
        testAfterWriteBeforePostCheck: { readyFile: postReady2, continueFile: postCont2 },
      });
      await waitChildExit(postChild2);
      expect(postRes2).toBeNull();
      expect(fs.readFileSync(postRaceExistingLog, 'utf8')).toBe('initial-line\n');
      fs.rmSync(postLock1, { force: true });

      // 10d (Win32): pre-opened --log-file handle (FileShare.ReadWrite, simulating Chromium) still allows safe diagnostic append
      if (process.platform === 'win32') {
        const sharedDiagLog = path.join(tmpRoot, 'shared-chromium-diag.log');
        const holderChild = spawn(
          'powershell.exe',
          [
            '-NoProfile',
            '-Command',
            '$fs = [IO.File]::Open($env:JSLL_SHARED_DIAG_LOG, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::Write, [IO.FileShare]::ReadWrite); [Console]::Out.WriteLine("HELD"); [Console]::Out.Flush(); Start-Sleep -Seconds 15; $fs.Close()',
          ],
          {
            env: { ...process.env, JSLL_SHARED_DIAG_LOG: sharedDiagLog },
            stdio: ['ignore', 'pipe', 'ignore'],
            windowsHide: true,
          },
        );
        try {
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('shared holder startup timeout')), 10_000);
            holderChild.stdout?.once('data', () => {
              clearTimeout(timer);
              resolve();
            });
            holderChild.once('exit', (code) => {
              clearTimeout(timer);
              reject(new Error(`shared holder exited early (${code ?? 'null'})`));
            });
          });
          const sharedOutPath = appendSafeStartupDiagnosticLog('shared-handle-append-ok', {
            argv: ['node', `--log-file=${sharedDiagLog}`],
            env: {},
          });
          expect(sharedOutPath).toBeTruthy();
          expect(fs.readFileSync(sharedDiagLog, 'utf8')).toContain('shared-handle-append-ok');
        } finally {
          try {
            holderChild.kill();
          } catch {
            // ignore
          }
          await new Promise<void>((resolve) => {
            if (holderChild.exitCode !== null || holderChild.signalCode !== null) {
              resolve();
              return;
            }
            holderChild.once('exit', () => resolve());
            setTimeout(resolve, 2_000);
          });
        }

        // 10c-3 (Win32): concurrent FileShare.ReadWrite writer is blocked by LockFileEx & rollback preserves prior bytes
        const lockRaceDir = path.join(tmpRoot, 'diag-lock-race-10c3');
        fs.mkdirSync(lockRaceDir, { recursive: true });
        const lockProtectedLog = path.join(lockRaceDir, 'lock-protected.log');
        fs.writeFileSync(lockProtectedLog, 'pre-existing-line\n', 'utf8');
        const lockReady10c3 = path.join(tmpRoot, 'diag-lock-ready-10c3');
        const lockCont10c3 = path.join(tmpRoot, 'diag-lock-cont-10c3');
        const lockMarker10c3 = path.join(lockRaceDir, MIGRATION_LOCK_FILE_NAME);
        const lockStatus10c3 = path.join(tmpRoot, 'diag-lock-status-10c3.txt');
        const racerPsScript10c3 = [
          "$ErrorActionPreference = 'Stop'",
          '$deadline = [DateTime]::UtcNow.AddSeconds(10)',
          'while (-not [IO.File]::Exists($env:JSLL_READY_10C3)) {',
          '  if ([DateTime]::UtcNow -gt $deadline) { throw "READY_TIMEOUT" }',
          '  Start-Sleep -Milliseconds 15',
          '}',
          '$writeBlocked = $false',
          '$fs = $null',
          'try {',
          '  $fs = [IO.File]::Open($env:JSLL_LOG_10C3, [IO.FileMode]::Open, [IO.FileAccess]::Write, [IO.FileShare]::ReadWrite)',
          '  $fs.Seek(0, [IO.SeekOrigin]::End) | Out-Null',
          '  $bytes = [Text.Encoding]::UTF8.GetBytes("FOREIGN_CONCURRENT_LINE`n")',
          '  $fs.Write($bytes, 0, $bytes.Length)',
          '  $fs.Flush()',
          '} catch {',
          '  $writeBlocked = $true',
          '} finally {',
          '  if ($fs -ne $null) { try { $fs.Dispose() } catch {} }',
          '}',
          '[IO.File]::WriteAllText($env:JSLL_STATUS_10C3, $(if ($writeBlocked) { "BLOCKED" } else { "UNBLOCKED" }), [Text.UTF8Encoding]::new($false))',
          '[IO.File]::WriteAllText($env:JSLL_MARKER_10C3, "{""pid"":1,""nonce"":""10c3"",""acquiredAt"":""2026-11-26T00:00:00Z""}", [Text.UTF8Encoding]::new($false))',
          '[IO.File]::WriteAllText($env:JSLL_CONT_10C3, "go", [Text.UTF8Encoding]::new($false))',
        ].join('\n');
        const lockRacerChild = spawn(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-Command', racerPsScript10c3],
          {
            env: {
              ...process.env,
              JSLL_READY_10C3: lockReady10c3,
              JSLL_CONT_10C3: lockCont10c3,
              JSLL_LOG_10C3: lockProtectedLog,
              JSLL_MARKER_10C3: lockMarker10c3,
              JSLL_STATUS_10C3: lockStatus10c3,
            },
            stdio: 'ignore',
            windowsHide: true,
          },
        );
        const lockRaceRes = appendSafeStartupDiagnosticLog('append-under-lockfile-10c3', {
          argv: ['node', `--log-file=${lockProtectedLog}`],
          env: {},
          testAfterWriteBeforePostCheck: {
            readyFile: lockReady10c3,
            continueFile: lockCont10c3,
          },
        });
        await waitChildExit(lockRacerChild);
        expect(fs.readFileSync(lockStatus10c3, 'utf8').trim()).toBe('BLOCKED');
        expect(lockRaceRes).toBeNull();
        expect(fs.readFileSync(lockProtectedLog, 'utf8')).toBe('pre-existing-line\n');
      }

      // 10e. initializeEarlyDesktopDataDir pins local-config target dir against concurrent rename during first write
      const earlyPinBox = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-p18-10e-pin-'));
      try {
        const earlyPinTarget = path.join(earlyPinBox, 'early-pinned-data');
        const earlyPinAside = path.join(earlyPinBox, 'early-pinned-aside');
        fs.mkdirSync(earlyPinTarget, { recursive: true });
        const targetId10e = actualReadKernelId(earlyPinTarget);
        const localCfg10e = path.join(tmpRoot, 'local-cfg-10e.json');
        fs.writeFileSync(
          localCfg10e,
          `${JSON.stringify({ dataDir: earlyPinTarget, dataDirIdentity: targetId10e }, null, 2)}\n`,
          'utf8',
        );
        let concurrentRenameErr10e: unknown = null;
        let userDataSet10e = '';
        const layout10e = initializeEarlyDesktopDataDir({
          env: {},
          localConfigPath: localCfg10e,
          testMode: false,
          setUserDataPath: (dir) => {
            userDataSet10e = dir;
          },
          testOnPinnedBeforeWrite: () => {
            try {
              fs.renameSync(earlyPinTarget, earlyPinAside);
            } catch (err) {
              concurrentRenameErr10e = err;
            }
          },
        });
        expect(layout10e.baseDataDir).toBe(path.resolve(earlyPinTarget));
        expect(userDataSet10e).toBe(path.join(path.resolve(earlyPinTarget), 'electron-userdata'));
        if (process.platform === 'win32') {
          expect(concurrentRenameErr10e).toBeInstanceOf(Error);
          expect(fs.existsSync(earlyPinAside)).toBe(false);
          expect(fs.existsSync(path.join(earlyPinTarget, '.appdata-marker'))).toBe(true);
        } else {
          expect(concurrentRenameErr10e).toBeNull();
        }
        // Legacy local-config WITHOUT dataDirIdentity still pins existing dir via observedDataDirIdentity
        const earlyLegacyDir = path.join(earlyPinBox, 'early-legacy-pin-data');
        const earlyLegacyAside = path.join(earlyPinBox, 'early-legacy-aside');
        fs.mkdirSync(earlyLegacyDir, { recursive: true });
        const localCfg10eLegacy = path.join(tmpRoot, 'local-cfg-10e-legacy.json');
        fs.writeFileSync(
          localCfg10eLegacy,
          `${JSON.stringify({ dataDir: earlyLegacyDir }, null, 2)}\n`,
          'utf8',
        );
        let legacyRenameErr10e: unknown = null;
        if (process.platform === 'win32') {
          const layout10eLegacy = initializeEarlyDesktopDataDir({
            env: {},
            localConfigPath: localCfg10eLegacy,
            testMode: false,
            setUserDataPath: () => undefined,
            testOnPinnedBeforeWrite: () => {
              try {
                fs.renameSync(earlyLegacyDir, earlyLegacyAside);
              } catch (err) {
                legacyRenameErr10e = err;
              }
            },
          });
          expect(layout10eLegacy.observedDataDirIdentity).toBeDefined();
          expect(legacyRenameErr10e).toBeInstanceOf(Error);
          expect(fs.existsSync(earlyLegacyAside)).toBe(false);
        } else {
          expect(() =>
            initializeEarlyDesktopDataDir({
              env: {},
              localConfigPath: localCfg10eLegacy,
              testMode: false,
              setUserDataPath: () => undefined,
              testOnPinnedBeforeWrite: () => {
                fs.renameSync(earlyLegacyDir, earlyLegacyAside);
              },
            }),
          ).toThrow(/替换|不可达|STORAGE_ISOLATION_VIOLATION/);
        }
      } finally {
        fs.rmSync(earlyPinBox, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }

      // 10f. S08: tryCreateDirExclusively, ensureHostDirectories & initializeEarlyDesktopDataDir never claim pre-existing dirs
      const ownershipBox = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-p18-10f-own-'));
      try {
        const exclDir = path.join(ownershipBox, 'excl-sub');
        expect(tryCreateDirExclusively(exclDir)).toBe(true);
        expect(tryCreateDirExclusively(exclDir)).toBe(false);
        const notADir = path.join(ownershipBox, 'not-a-dir');
        fs.writeFileSync(notADir, 'x', 'utf8');
        expect(() => tryCreateDirExclusively(notADir)).toThrow(/符号链接或非目录/);

        const partialLayoutDir = path.join(ownershipBox, 'partial-base');
        fs.mkdirSync(path.join(partialLayoutDir, 'logs'), { recursive: true });
        const partialLayout = resolveHostDataLayout({ explicitDataDir: partialLayoutDir, testMode: false });
        const ensured = ensureHostDirectories(partialLayout);
        expect(ensured.createdSubdirs).toEqual([
          'storage',
          'credentials',
          path.basename(partialLayout.defaultWorkspaceDir),
        ]);
        expect(ensured.createdSubdirs).not.toContain('logs');

        const earlyOwnDir = path.join(ownershipBox, 'early-owned-base');
        expect(writeAppDataMarker(earlyOwnDir)).toBeTruthy();
        fs.mkdirSync(path.join(earlyOwnDir, 'plugins'), { recursive: true });
        fs.writeFileSync(path.join(earlyOwnDir, 'config.json'), '{}', 'utf8');
        initializeEarlyDesktopDataDir({
          env: {},
          explicitDataDir: earlyOwnDir,
          testMode: false,
          setUserDataPath: () => undefined,
        });
        const earlyMarker10f = JSON.parse(
          fs.readFileSync(path.join(earlyOwnDir, '.appdata-marker'), 'utf8'),
        ) as { ownedSubdirs: string[]; ownedFiles: string[] };
        expect(earlyMarker10f.ownedSubdirs).toEqual(['electron-userdata']);
        expect(earlyMarker10f.ownedFiles).toEqual(['.appdata-marker']);
      } finally {
        fs.rmSync(ownershipBox, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }

      // 11. POSIX_CRASH_LOG_PY, POSIX_DIAG_LOG_PY, POSIX_TARGET_SEAL_PY & POSIX_FINALIZE_SWITCHED_PENDING_PY parse/compile under python3 AST and enforce atomic safety
      const pyAstCheck = spawnSync(
        'python3',
        [
          '-c',
          [
            'import ast, json, sys',
            'data = json.load(sys.stdin)',
            'def attr_name(node):',
            '    if isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name):',
            '        return f"{node.value.id}.{node.attr}"',
            '    if isinstance(node, ast.Name):',
            '        return node.id',
            '    return ""',
            'crash_tree = ast.parse(data["crashPy"], filename="posix_crash_log.py", mode="exec")',
            'compile(crash_tree, "posix_crash_log.py", "exec")',
            'crash_calls = {attr_name(n.func) for n in ast.walk(crash_tree) if isinstance(n, ast.Call)}',
            'assert "fcntl.flock" in crash_calls and "os.ftruncate" in crash_calls',
            'for forbidden in ("os.replace", "os.rename", "os.unlink", "os.link"):',
            '    assert forbidden not in crash_calls, f"forbidden call: {forbidden}"',
            'crash_names = {n.id for n in ast.walk(crash_tree) if isinstance(n, ast.Name)}',
            'assert "max_copy" not in crash_names',
            'diag_tree = ast.parse(data["diagPy"], filename="posix_diag_log.py", mode="exec")',
            'compile(diag_tree, "posix_diag_log.py", "exec")',
            'diag_defs = {n.name for n in diag_tree.body if isinstance(n, ast.FunctionDef)}',
            'assert {"verify_chain_and_markers", "rollback_log_fd"}.issubset(diag_defs)',
            'diag_calls = [attr_name(n.func) for n in ast.walk(diag_tree) if isinstance(n, ast.Call)]',
            'assert {"fcntl.flock", "os.write", "os.pread", "os.ftruncate", "os.fsync", "os.unlink"}.issubset(set(diag_calls))',
            'for forbidden in ("os.rename", "os.link"):',
            '    assert forbidden not in set(diag_calls), f"forbidden diag call: {forbidden}"',
            'assert "os.O_EXCL" in data["diagPy"] and ".jsll-diag-" in data["diagPy"]',
            'for node in diag_tree.body:',
            '    if isinstance(node, ast.FunctionDef) and node.name == "wait_hook":',
            '        continue',
            '    for sub in ast.walk(node):',
            '        if isinstance(sub, ast.Call):',
            '            assert attr_name(sub.func) != "os.replace", "unexpected os.replace outside wait_hook"',
            '            if attr_name(sub.func) == "os.unlink":',
            '                assert isinstance(node, ast.FunctionDef) and node.name == "rollback_log_fd"',
            'assert diag_calls.count("verify_chain_and_markers") >= 2',
            'assert any("marker" in c.lower() for c in diag_calls)',
            'seal_tree = ast.parse(data["sealPy"], filename="posix_target_seal.py", mode="exec")',
            'compile(seal_tree, "posix_target_seal.py", "exec")',
            'seal_defs = {n.name for n in seal_tree.body if isinstance(n, ast.FunctionDef)}',
            'assert {"verify_target_chain", "check_existing_auth"}.issubset(seal_defs)',
            'seal_call_nodes = [n for n in ast.walk(seal_tree) if isinstance(n, ast.Call)]',
            'seal_calls = {attr_name(n.func) for n in seal_call_nodes}',
            'assert {"os.open", "fcntl.flock", "os.fstat", "os.lstat", "os.fsync", "hashlib.sha256", "os.rename", "os.link", "os.unlink", "verify_target_chain", "check_existing_auth"}.issubset(seal_calls)',
            'for forbidden in ("os.ftruncate", "os.replace"):',
            '    assert forbidden not in seal_calls, f"forbidden seal call: {forbidden}"',
            'assert any(kw.arg == "dir_fd" for n in seal_call_nodes for kw in n.keywords)',
            'fin_tree = ast.parse(data["finalizePy"], filename="posix_finalize_pending.py", mode="exec")',
            'compile(fin_tree, "posix_finalize_pending.py", "exec")',
            'fin_calls = {attr_name(n.func) for n in ast.walk(fin_tree) if isinstance(n, ast.Call)}',
            'assert {"fcntl.flock", "os.open", "os.fsync", "os.rename"}.issubset(fin_calls)',
            'assert "os.ftruncate" not in fin_calls',
            'print(json.dumps({"ok": True}))',
          ].join('\n'),
        ],
        {
          input: JSON.stringify({
            crashPy: POSIX_CRASH_LOG_PY,
            diagPy: POSIX_DIAG_LOG_PY,
            sealPy: POSIX_TARGET_SEAL_PY,
            finalizePy: POSIX_FINALIZE_SWITCHED_PENDING_PY,
          }),
          encoding: 'utf8',
        },
      );
      expect(pyAstCheck.error).toBeUndefined();
      expect(pyAstCheck.status).toBe(0);
      expect(POSIX_DIAG_LOG_PY).toContain('testAfterWriteReadyFile');
      expect(POSIX_CRASH_LOG_PY).toContain('fcntl.flock');
      expect(POSIX_CRASH_LOG_PY).toContain('os.ftruncate');
      expect(POSIX_CRASH_LOG_PY).not.toContain('os.replace(');
      expect(POSIX_CRASH_LOG_PY).not.toContain('os.rename(');
      expect(POSIX_CRASH_LOG_PY).not.toContain('os.unlink(');
      expect(POSIX_CRASH_LOG_PY).not.toContain('os.link(');

      // 12. S30 (Win32): runWithPinnedSetupInstaller holds FILE_SHARE_READ pin while allowing spawnSync & blocking rename/write
      if (process.platform === 'win32') {
        const {
          extractSetupArchiveOfficialPlugins,
          runWithPinnedSetupInstaller,
        } = (await loadInstallGuardHelpers()).helpers;
        const s30Box = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-p18-s30-pin-'));
        try {
          const fakeSetup = path.join(s30Box, 'fake-setup-s30.exe');
          fs.copyFileSync(process.execPath, fakeSetup);
          const expectedStat = fs.statSync(fakeSetup);
          const pinChecked = runWithPinnedSetupInstaller({
            setupPath: fakeSetup,
            onPinned: (pinned) => {
              expect(pinned.isAlive()).toBe(true);
              expect(pinned.size).toBe(expectedStat.size);
              expect(pinned.sha256).toMatch(/^[0-9a-f]{64}$/);
              const execRes = spawnSync(pinned.finalPath, ['--version'], {
                encoding: 'utf8',
                windowsHide: true,
              });
              expect(execRes.status).toBe(0);
              expect(execRes.stdout.trim()).toBe(process.version);
              expect(() => fs.renameSync(pinned.finalPath, `${pinned.finalPath}.mv`)).toThrow();
              expect(() => fs.writeFileSync(pinned.finalPath, 'tamper', 'utf8')).toThrow();
              return { sha256: pinned.sha256, dev: pinned.dev, ino: pinned.ino };
            },
          });
          expect(pinChecked.sha256).toMatch(/^[0-9a-f]{64}$/);
          const invalidSetup = path.join(s30Box, 'not-a-real-setup.exe');
          fs.writeFileSync(invalidSetup, 'not-nsis', 'utf8');
          expect(() =>
            extractSetupArchiveOfficialPlugins({ setupPath: invalidSetup, cwd: process.cwd() }),
          ).toThrow();
        } finally {
          fs.rmSync(s30Box, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        }
      }
    } finally {
      hoisted.state.overrideDataDir = '';
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 90_000);
});
