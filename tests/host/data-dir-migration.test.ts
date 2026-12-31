import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { TEST_DIR_MARKER_FILE } from '../../src/core/paths.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { HostAppRuntime } from '../../src/host/app-runtime.js';
import {
  acquireMigrationLock,
  acquireRuntimeWriterLease,
  assertDataDirWritableForRuntime,
  ensureHostDirectories,
  getMigrationLockKernelMutexPath,
  listLiveRuntimeWriterLeases,
  MIGRATION_COMMITTED_FILE_NAME,
  MIGRATION_LOCK_FILE_NAME,
  readMigrationCommittedMarker,
  readMigrationLock,
  resolveHostDataLayout,
  RUNTIME_WRITER_LEASES_DIR,
  sealMigrationLockPermanentReadOnly,
  type HostDataLayout,
} from '../../src/host/data-dir.js';
import {
  APP_DATA_MARKER_APP_ID,
  APP_DATA_MARKER_FILE_NAME,
  APP_DATA_MARKER_SCHEMA_VERSION_V3,
  executeDataDirMigration,
  previewDataDirMigration,
} from '../../src/host/data-dir-migration.js';
import { runCli } from '../../src/cli/index.js';

const tempRoots: string[] = [];

function createMigrationFixture(options?: { sourceOverride?: 'env' | 'test-isolated' }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-migrate-'));
  tempRoots.push(root);
  const currentDataDir = path.join(root, 'current-data');
  fs.mkdirSync(currentDataDir, { recursive: true });
  fs.writeFileSync(path.join(currentDataDir, TEST_DIR_MARKER_FILE), 'test\n', 'utf8');

  const resolvedLayout = resolveHostDataLayout({
    explicitDataDir: currentDataDir,
    testMode: true,
  });
  const layout: HostDataLayout = {
    ...resolvedLayout,
    source: options?.sourceOverride ?? resolvedLayout.source,
  };
  ensureHostDirectories(layout);

  // Create real SQLite DB + credentials + plugins
  const storage = new SqliteStorage({
    dataDir: layout.storageDir,
    dbPath: layout.dbPath,
    workspaceRoots: [layout.defaultWorkspaceDir],
    requireTestMarker: true,
  });
  const proj = storage.createProject({
    name: 'TestProj',
    rootPath: layout.defaultWorkspaceDir,
  });
  storage.createSession({
    projectId: proj.id,
    title: 'Migration Session',
    workspaceRoot: layout.defaultWorkspaceDir,
    permissionMode: 'full',
  });
  const checkpoint = storage.walCheckpointTruncate();
  expect(checkpoint.busy).toBe(0);
  storage.close();

  fs.writeFileSync(path.join(layout.credentialsDir, 'secrets.json'), '{"k":"v"}\n', 'utf8');
  fs.mkdirSync(path.join(layout.pluginsDir, 'demo-plugin'), { recursive: true });
  fs.writeFileSync(
    path.join(layout.pluginsDir, 'demo-plugin', 'manifest.json'),
    '{"id":"demo-plugin"}\n',
    'utf8',
  );
  // Chromium electron-userdata: persistent Local State & Preferences vs transient locked/cache files
  const electronUserDataDir = path.join(layout.baseDataDir, 'electron-userdata');
  fs.mkdirSync(path.join(electronUserDataDir, 'Cache'), { recursive: true });
  fs.mkdirSync(path.join(electronUserDataDir, 'Local Storage', 'leveldb'), { recursive: true });
  fs.mkdirSync(path.join(electronUserDataDir, 'Network'), { recursive: true });
  fs.writeFileSync(path.join(electronUserDataDir, 'Local State'), '{"os_crypt":{"encrypted_key":"abc"}}\n', 'utf8');
  fs.writeFileSync(path.join(electronUserDataDir, 'Preferences'), '{"profile":{"name":"test"}}\n', 'utf8');
  fs.writeFileSync(path.join(electronUserDataDir, 'Cache', 'big.bin'), Buffer.alloc(4096, 1));
  fs.writeFileSync(path.join(electronUserDataDir, 'Local Storage', 'leveldb', 'LOCK'), '', 'utf8');
  fs.writeFileSync(path.join(electronUserDataDir, 'Network', 'Cookies'), 'cookie-data', 'utf8');

  // Transient files that should be ignored
  fs.writeFileSync(path.join(layout.storageDir, 'jiushililu.db-wal'), 'ignore-me', 'utf8');
  fs.writeFileSync(path.join(layout.baseDataDir, '.test-local-config.json'), '{}', 'utf8');

  const localConfigPath = path.join(root, 'local-config.json');
  const targetDir = path.join(root, 'target-data');

  return { root, layout, localConfigPath, targetDir };
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('data-dir-migration', () => {
  test('migrates DB, credentials, plugins, schedules, and package-lock.json with SHA-256, integrity_check, atomic config write, and write-freeze lock (P0-04/P1-16/P1-18)', async () => {
    const { layout, localConfigPath, targetDir } = createMigrationFixture({
      sourceOverride: 'test-isolated',
    });

    // P1-18: package-lock.json inside default workspace & schedules/tasks.json must be migrated
    fs.writeFileSync(path.join(layout.defaultWorkspaceDir, 'package-lock.json'), '{"lockfileVersion":3}\n', 'utf8');
    fs.mkdirSync(path.join(layout.baseDataDir, 'schedules'), { recursive: true });
    fs.writeFileSync(path.join(layout.baseDataDir, 'schedules', 'tasks.json'), '[]\n', 'utf8');
    // S08: app-owned source directory carries confirmed v3 .appdata-marker
    fs.writeFileSync(
      path.join(layout.baseDataDir, APP_DATA_MARKER_FILE_NAME),
      `${JSON.stringify(
        {
          schemaVersion: APP_DATA_MARKER_SCHEMA_VERSION_V3,
          appId: APP_DATA_MARKER_APP_ID,
          createdEmpty: true,
          ownedSubdirs: [
            'storage',
            'credentials',
            'plugins',
            'electron-userdata',
            'default-workspace',
            'schedules',
          ],
          ownedFiles: [APP_DATA_MARKER_FILE_NAME, TEST_DIR_MARKER_FILE],
          updatedAt: new Date().toISOString(),
        },
        null,
        2,
      )}\n`,
      'utf8',
    );
    // Runtime lock files must still be excluded
    fs.writeFileSync(path.join(layout.baseDataDir, 'SingletonLock'), 'lock', 'utf8');

    const preview = previewDataDirMigration({
      layout,
      targetDir,
      localConfigPath,
      workspaceRoots: [layout.defaultWorkspaceDir],
      activeTaskCount: 0,
    });
    expect(preview.canMigrate).toBe(true);
    expect(preview.isOverridden).toBe(false);
    expect(preview.blockedReasons).toEqual([]);
    // DB + credentials + plugins + 2x .jiushililu-test-dir + electron-userdata/{Local State, Preferences} + package-lock.json + schedules/tasks.json
    expect(preview.fileCount).toBe(9);

    const events: string[] = [];
    let unfreezeCalled = false;
    const result = executeDataDirMigration({
      layout,
      targetDir,
      localConfigPath,
      workspaceRoots: [layout.defaultWorkspaceDir],
      activeTaskCount: 0,
      freezeWrites: () => {
        events.push('freeze');
      },
      unfreezeWrites: () => {
        unfreezeCalled = true;
      },
      walCheckpoint: () => {
        events.push('checkpoint');
        return { busy: 0, log: 0, checkpointed: 0 };
      },
    });

    expect(events).toEqual(['freeze', 'checkpoint']);
    expect(unfreezeCalled).toBe(false);
    expect(result.migrated).toBe(true);
    expect(result.copiedFileCount).toBe(9);
    expect(result.needsRestart).toBe(true);
    expect(result.dbVerified).toBe(true);
    expect(result.dbSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(fs.existsSync(path.join(targetDir, 'storage', 'jiushililu.db'))).toBe(true);
    expect(fs.existsSync(path.join(targetDir, 'credentials', 'secrets.json'))).toBe(true);
    expect(fs.existsSync(path.join(targetDir, 'plugins', 'demo-plugin', 'manifest.json'))).toBe(true);
    expect(
      fs.existsSync(
        path.join(
          targetDir,
          path.relative(layout.baseDataDir, layout.defaultWorkspaceDir),
          'package-lock.json',
        ),
      ),
    ).toBe(true);
    expect(fs.existsSync(path.join(targetDir, 'schedules', 'tasks.json'))).toBe(true);
    expect(fs.existsSync(path.join(targetDir, 'SingletonLock'))).toBe(false);
    expect(fs.existsSync(path.join(targetDir, 'electron-userdata', 'Local State'))).toBe(true);
    expect(fs.existsSync(path.join(targetDir, 'electron-userdata', 'Preferences'))).toBe(true);
    expect(fs.existsSync(path.join(targetDir, 'electron-userdata', 'Cache', 'big.bin'))).toBe(false);
    expect(
      fs.existsSync(path.join(targetDir, 'electron-userdata', 'Local Storage', 'leveldb', 'LOCK')),
    ).toBe(false);
    expect(fs.existsSync(path.join(targetDir, 'electron-userdata', 'Network', 'Cookies'))).toBe(false);
    expect(fs.existsSync(path.join(targetDir, 'storage', 'jiushililu.db-wal'))).toBe(false);
    expect(fs.existsSync(path.join(targetDir, TEST_DIR_MARKER_FILE))).toBe(true);

    // S08 协同：目标目录写入精确归属清单的 v3 .appdata-marker
    const targetMarkerPath = path.join(targetDir, APP_DATA_MARKER_FILE_NAME);
    expect(fs.existsSync(targetMarkerPath)).toBe(true);
    const targetMarker = JSON.parse(fs.readFileSync(targetMarkerPath, 'utf8')) as {
      schemaVersion: number;
      appId: string;
      createdEmpty: boolean;
      ownedSubdirs: string[];
      ownedFiles: string[];
    };
    expect(targetMarker.schemaVersion).toBe(APP_DATA_MARKER_SCHEMA_VERSION_V3);
    expect(targetMarker.appId).toBe(APP_DATA_MARKER_APP_ID);
    expect(targetMarker.createdEmpty).toBe(true);
    expect(targetMarker.ownedSubdirs).toEqual([
      'storage',
      'credentials',
      'plugins',
      'electron-userdata',
      'default-workspace',
      'schedules',
    ]);
    expect(targetMarker.ownedFiles).toEqual([APP_DATA_MARKER_FILE_NAME, TEST_DIR_MARKER_FILE]);

    // P0-04: old directory is locked read-only pending restart, and marker is NOT copied to targetDir
    expect(readMigrationCommittedMarker(layout.baseDataDir)?.targetDataDir).toBe(path.resolve(targetDir));
    expect(fs.existsSync(path.join(targetDir, MIGRATION_COMMITTED_FILE_NAME))).toBe(false);
    expect(fs.existsSync(path.join(layout.baseDataDir, MIGRATION_LOCK_FILE_NAME))).toBe(false);
    expect(() => assertDataDirWritableForRuntime(layout.baseDataDir)).toThrow(/只读待重启/);

    // CLI refuses to start/write against the committed-migrated old dataDir
    let cliStderr = '';
    const cliCode = await runCli(['run', '--data-dir', layout.baseDataDir, '--test-mode', 'hello'], {
      io: {
        stdout: () => {},
        stderr: (t) => {
          cliStderr += t;
        },
        isTTY: false,
      },
    });
    expect(cliCode).toBe(1);
    expect(cliStderr).toMatch(/只读待重启|迁移/);

    // Original directory 100% preserved
    expect(fs.existsSync(layout.dbPath)).toBe(true);
    expect(fs.existsSync(path.join(layout.credentialsDir, 'secrets.json'))).toBe(true);

    const cfg = JSON.parse(fs.readFileSync(localConfigPath, 'utf8')) as {
      dataDir: string;
      migratedFrom: string;
      migratedAt: string;
    };
    expect(cfg.dataDir).toBe(path.resolve(targetDir));
    expect(cfg.migratedFrom).toBe(layout.baseDataDir);
    expect(cfg.migratedAt).toBeTruthy();
  });

  test('blocks active tasks, self-containment, workspace overlap, non-empty target, and testMode escaping tmpdir', () => {
    const { root, layout, localConfigPath, targetDir } = createMigrationFixture();

    const busyPreview = previewDataDirMigration({
      layout,
      targetDir,
      localConfigPath,
      workspaceRoots: [layout.defaultWorkspaceDir],
      activeTaskCount: 2,
    });
    expect(busyPreview.canMigrate).toBe(false);
    expect(busyPreview.blockedReasons.some((r) => r.includes('2'))).toBe(true);

    const selfInsidePreview = previewDataDirMigration({
      layout,
      targetDir: path.join(layout.baseDataDir, 'nested'),
      localConfigPath,
      workspaceRoots: [],
      activeTaskCount: 0,
    });
    expect(selfInsidePreview.canMigrate).toBe(false);

    const wsDir = path.join(root, 'my-workspace');
    fs.mkdirSync(wsDir, { recursive: true });
    const wsOverlapPreview = previewDataDirMigration({
      layout,
      targetDir: path.join(wsDir, 'sub-data'),
      localConfigPath,
      workspaceRoots: [wsDir],
      activeTaskCount: 0,
    });
    expect(wsOverlapPreview.canMigrate).toBe(false);

    const nonEmptyTarget = path.join(root, 'non-empty');
    fs.mkdirSync(nonEmptyTarget, { recursive: true });
    fs.writeFileSync(path.join(nonEmptyTarget, 'existing.txt'), 'hi', 'utf8');
    const nonEmptyPreview = previewDataDirMigration({
      layout,
      targetDir: nonEmptyTarget,
      localConfigPath,
      workspaceRoots: [],
      activeTaskCount: 0,
    });
    expect(nonEmptyPreview.canMigrate).toBe(false);

    const outsideTmpTarget = path.join(os.homedir(), 'jsll-forbidden-outside-tmp-target');
    const escapePreview = previewDataDirMigration({
      layout,
      targetDir: outsideTmpTarget,
      localConfigPath,
      workspaceRoots: [],
      activeTaskCount: 0,
    });
    expect(escapePreview.canMigrate).toBe(false);
  });

  test('aborts on WAL busy !== 0 and rolls back on SHA-256 mismatch without touching localConfigPath', () => {
    const { layout, localConfigPath, targetDir } = createMigrationFixture();

    expect(() =>
      executeDataDirMigration({
        layout,
        targetDir,
        localConfigPath,
        workspaceRoots: [layout.defaultWorkspaceDir],
        activeTaskCount: 0,
        walCheckpoint: () => ({ busy: 1, log: 4, checkpointed: 0 }),
      }),
    ).toThrow(/WAL|busy/);
    expect(fs.existsSync(localConfigPath)).toBe(false);

    expect(() =>
      executeDataDirMigration({
        layout,
        targetDir,
        localConfigPath,
        workspaceRoots: [layout.defaultWorkspaceDir],
        activeTaskCount: 0,
        walCheckpoint: () => ({ busy: 0, log: 0, checkpointed: 0 }),
        beforeCommitVerify: ({ copiedFiles }) => {
          const first = copiedFiles[0];
          if (first) {
            fs.appendFileSync(first.targetPath, 'TAMPERED', 'utf8');
          }
        },
      }),
    ).toThrow(/校验/);

    expect(fs.existsSync(localConfigPath)).toBe(false);
    expect(fs.existsSync(targetDir)).toBe(false);
    expect(fs.existsSync(layout.dbPath)).toBe(true);
  });

  test('P1-17: blocks migration when dataDir is overridden by --data-dir or env and never mutates local-config.json', () => {
    const { layout, localConfigPath, targetDir } = createMigrationFixture({
      sourceOverride: 'env',
    });

    const preview = previewDataDirMigration({
      layout,
      targetDir,
      localConfigPath,
      workspaceRoots: [layout.defaultWorkspaceDir],
      activeTaskCount: 0,
    });
    expect(preview.canMigrate).toBe(false);
    expect(preview.isOverridden).toBe(true);
    expect(preview.overrideReason).toBeTruthy();

    expect(() =>
      executeDataDirMigration({
        layout,
        targetDir,
        localConfigPath,
        workspaceRoots: [layout.defaultWorkspaceDir],
        activeTaskCount: 0,
        walCheckpoint: () => ({ busy: 0, log: 0, checkpointed: 0 }),
      }),
    ).toThrow(/覆盖/);
    expect(fs.existsSync(localConfigPath)).toBe(false);
  });

  test('P2-08: short-circuits on rejected target without writing probe files into parent dir', () => {
    const { root, layout, localConfigPath } = createMigrationFixture();
    const wsDir = path.join(root, 'ws-no-probe');
    fs.mkdirSync(wsDir, { recursive: true });
    const rejectedTarget = path.join(wsDir, 'inside-ws');

    const preview = previewDataDirMigration({
      layout,
      targetDir: rejectedTarget,
      localConfigPath,
      workspaceRoots: [wsDir],
      activeTaskCount: 0,
    });
    expect(preview.canMigrate).toBe(false);
    expect(fs.readdirSync(wsDir)).toEqual([]);
  });

  test('P0-04 & P1-16: rejects concurrent migration lock, cleans only own staging on integrity_check failure, and unfreezes writes', () => {
    const { root, layout, localConfigPath, targetDir } = createMigrationFixture();

    // Pre-create empty targetDir: failure must NOT delete existing empty targetDir, only staging
    fs.mkdirSync(targetDir, { recursive: true });

    // Corrupt DB bytes so PRAGMA integrity_check fails
    fs.writeFileSync(layout.dbPath, 'not-a-valid-sqlite-database', 'utf8');

    let unfrozen = false;
    expect(() =>
      executeDataDirMigration({
        layout,
        targetDir,
        localConfigPath,
        workspaceRoots: [layout.defaultWorkspaceDir],
        activeTaskCount: 0,
        freezeWrites: () => {},
        unfreezeWrites: () => {
          unfrozen = true;
        },
        walCheckpoint: () => ({ busy: 0, log: 0, checkpointed: 0 }),
      }),
    ).toThrow(/integrity_check|file is not a database|损坏/);
    expect(unfrozen).toBe(true);
    expect(fs.existsSync(targetDir)).toBe(true);
    expect(fs.readdirSync(root).some((name) => name.includes('.staging-'))).toBe(false);
    expect(fs.existsSync(localConfigPath)).toBe(false);

    // Active migration lock from a live pid blocks concurrent execution
    const activeLockPath = path.join(layout.baseDataDir, MIGRATION_LOCK_FILE_NAME);
    fs.writeFileSync(
      activeLockPath,
      JSON.stringify({
        pid: process.pid,
        nonce: 'live-lock',
        acquiredAt: new Date().toISOString(),
      }),
      'utf8',
    );
    expect(() =>
      executeDataDirMigration({
        layout,
        targetDir,
        localConfigPath,
        workspaceRoots: [layout.defaultWorkspaceDir],
        activeTaskCount: 0,
        walCheckpoint: () => ({ busy: 0, log: 0, checkpointed: 0 }),
      }),
    ).toThrow(/迁移中/);
  });

  test('S07: publishes migration lock atomically via linkSync, never reclaims live PID past 10min, and respects corrupt grace period', async () => {
    const { layout } = createMigrationFixture();
    const lockPath = path.join(layout.baseDataDir, MIGRATION_LOCK_FILE_NAME);

    // 1) Atomic publish via temp file + linkSync leaves no .tmp files
    const linkSpy = vi.spyOn(fs, 'linkSync');
    const release = acquireMigrationLock(layout.baseDataDir, { targetDir: 'D:/dummy' });
    try {
      expect(linkSpy).toHaveBeenCalledTimes(1);
      const rootEntries = fs.readdirSync(layout.baseDataDir);
      expect(rootEntries.some((n) => n.startsWith(`${MIGRATION_LOCK_FILE_NAME}.tmp-`))).toBe(false);
      const readBack = readMigrationLock(layout.baseDataDir);
      expect(readBack?.pid).toBe(process.pid);
      expect(readBack?.targetDir).toBe('D:/dummy');
    } finally {
      linkSpy.mockRestore();
      release();
    }
    expect(fs.existsSync(lockPath)).toBe(false);

    // 2) Live PID older than 10 minutes (e.g., 2 hours ago) MUST NEVER be reclaimed
    const twoHoursAgoIso = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    fs.writeFileSync(
      lockPath,
      JSON.stringify({
        pid: process.pid,
        nonce: 'old-but-alive',
        acquiredAt: twoHoursAgoIso,
      }),
      'utf8',
    );
    const liveOldLock = readMigrationLock(layout.baseDataDir, {
      staleAfterMs: 1000,
      nowMs: Date.now(),
    });
    expect(liveOldLock?.pid).toBe(process.pid);
    expect(liveOldLock?.nonce).toBe('old-but-alive');
    expect(fs.existsSync(lockPath)).toBe(true);
    expect(() =>
      acquireMigrationLock(layout.baseDataDir, { staleAfterMs: 1000, nowMs: Date.now() }),
    ).toThrow(/迁移中/);

    // 3) Dead PID IS reclaimed
    const deadChild = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
    const deadPid = deadChild.pid!;
    await new Promise<void>((resolve) => deadChild.once('exit', () => resolve()));
    fs.writeFileSync(
      lockPath,
      JSON.stringify({
        pid: deadPid,
        nonce: 'dead-holder',
        acquiredAt: new Date().toISOString(),
      }),
      'utf8',
    );
    const releaseAfterDead = acquireMigrationLock(layout.baseDataDir);
    try {
      expect(readMigrationLock(layout.baseDataDir)?.pid).toBe(process.pid);
    } finally {
      releaseAfterDead();
    }

    // 4) Corrupt lock within grace period is NOT reclaimed; past grace period IS reclaimed
    fs.writeFileSync(lockPath, '{partial-json', 'utf8');
    const nowMs = Date.now();
    const inGrace = readMigrationLock(layout.baseDataDir, {
      corruptGraceMs: 5000,
      nowMs,
    });
    expect(inGrace).not.toBeNull();
    expect(fs.existsSync(lockPath)).toBe(true);
    expect(() =>
      acquireMigrationLock(layout.baseDataDir, { corruptGraceMs: 5000, nowMs }),
    ).toThrow(/迁移中/);

    const afterGrace = readMigrationLock(layout.baseDataDir, {
      corruptGraceMs: 5000,
      nowMs: nowMs + 10_000,
    });
    expect(afterGrace).toBeNull();
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  test('S04: external live writer lease blocks migration before WAL checkpoint, Dekker re-check rejects concurrent lock, and CLI holds lease throughout run', async () => {
    const { layout, localConfigPath, targetDir } = createMigrationFixture();

    // 1) Dekker post-publish re-check deletes newly published lease if migration lock appears concurrently
    const raceHolder: { release: (() => void) | null } = { release: null };
    try {
      expect(() =>
        acquireRuntimeWriterLease(layout.baseDataDir, 'CLI run', {
          onAfterPublishBeforeRecheck: () => {
            raceHolder.release = acquireMigrationLock(layout.baseDataDir);
          },
        }),
      ).toThrow(/迁移中/);
    } finally {
      raceHolder.release?.();
    }
    const leasesDir = path.join(layout.baseDataDir, RUNTIME_WRITER_LEASES_DIR);
    const remainingAfterRace = fs.existsSync(leasesDir)
      ? fs.readdirSync(leasesDir).filter((f) => f.endsWith('.json'))
      : [];
    expect(remainingAfterRace).toEqual([]);

    // 2) External live process holding a writer lease blocks migration before walCheckpoint and unfreezes writes
    const externalProc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
      stdio: 'ignore',
    });
    const externalPid = externalProc.pid!;
    try {
      fs.mkdirSync(leasesDir, { recursive: true });
      const extLeasePath = path.join(leasesDir, `${externalPid}-${Date.now()}-ext.json`);
      fs.writeFileSync(
        extLeasePath,
        JSON.stringify({
          pid: externalPid,
          purpose: 'CLI run',
          acquiredAt: new Date().toISOString(),
        }),
        'utf8',
      );

      let checkpointCalled = false;
      let unfrozen = false;
      expect(() =>
        executeDataDirMigration({
          layout,
          targetDir,
          localConfigPath,
          workspaceRoots: [layout.defaultWorkspaceDir],
          activeTaskCount: 0,
          freezeWrites: () => {},
          unfreezeWrites: () => {
            unfrozen = true;
          },
          walCheckpoint: () => {
            checkpointCalled = true;
            return { busy: 0, log: 0, checkpointed: 0 };
          },
        }),
      ).toThrow(new RegExp(`pid=${externalPid}.*CLI run`));
      expect(checkpointCalled).toBe(false);
      expect(unfrozen).toBe(true);
      expect(fs.existsSync(path.join(layout.baseDataDir, MIGRATION_LOCK_FILE_NAME))).toBe(false);
    } finally {
      externalProc.kill();
      await new Promise<void>((resolve) => externalProc.once('exit', () => resolve()));
    }

    // Dead external lease is auto-cleaned by listLiveRuntimeWriterLeases
    expect(listLiveRuntimeWriterLeases(layout.baseDataDir)).toEqual([]);

    // 3) CLI run acquires a cross-process writer lease for its entire run lifecycle and releases it in finally
    let leasesObservedDuringRun: ReturnType<typeof listLiveRuntimeWriterLeases> = [];
    let cliStderr = '';
    const cliCode = await runCli(
      ['run', '--data-dir', layout.baseDataDir, '--test-mode', '--provider', 'mock-p', '--model', 'mock-m', 'hello'],
      {
        io: {
          stdout: () => {},
          stderr: (t) => {
            cliStderr += t;
          },
          isTTY: false,
        },
        providerPort: {
          name: 'mock-provider',
          async *streamTurn() {
            leasesObservedDuringRun = listLiveRuntimeWriterLeases(layout.baseDataDir);
            yield { type: 'text-delta', delta: 'ok' };
            yield { type: 'finish', finishReason: 'stop' };
          },
        },
      },
    );
    expect(cliStderr).toBe('');
    expect(cliCode).toBe(0);
    expect(
      leasesObservedDuringRun.some((l) => l.pid === process.pid && l.purpose === 'CLI run'),
    ).toBe(true);
    expect(listLiveRuntimeWriterLeases(layout.baseDataDir)).toEqual([]);
  });

  test('S06: cleans up target when local-config write fails after rename, and NEVER unfreezes old runtime when committed marker fails after config switch', () => {
    // Part A: target did NOT pre-exist, local-config write fails after staging rename & write-ahead seal -> target removed, lock released & unfrozen
    {
      const { layout, localConfigPath, targetDir } = createMigrationFixture();
      // Pre-create a directory at localConfigPath so atomic renameSync to localConfigPath fails
      fs.mkdirSync(localConfigPath, { recursive: true });

      let unfrozen = false;
      expect(() =>
        executeDataDirMigration({
          layout,
          targetDir,
          localConfigPath,
          workspaceRoots: [layout.defaultWorkspaceDir],
          activeTaskCount: 0,
          freezeWrites: () => {},
          unfreezeWrites: () => {
            unfrozen = true;
          },
          walCheckpoint: () => ({ busy: 0, log: 0, checkpointed: 0 }),
        }),
      ).toThrow();
      expect(unfrozen).toBe(true);
      expect(fs.existsSync(targetDir)).toBe(false);
      expect(fs.existsSync(path.join(layout.baseDataDir, MIGRATION_LOCK_FILE_NAME))).toBe(false);
      expect(() => assertDataDirWritableForRuntime(layout.baseDataDir)).not.toThrow();
    }

    // Part B: target pre-existed as empty dir, local-config write fails after rename & write-ahead seal -> restored to empty dir, lock released & unfrozen
    {
      const { layout, localConfigPath, targetDir } = createMigrationFixture();
      fs.mkdirSync(targetDir, { recursive: true });
      fs.mkdirSync(localConfigPath, { recursive: true });

      let unfrozen = false;
      expect(() =>
        executeDataDirMigration({
          layout,
          targetDir,
          localConfigPath,
          workspaceRoots: [layout.defaultWorkspaceDir],
          activeTaskCount: 0,
          freezeWrites: () => {},
          unfreezeWrites: () => {
            unfrozen = true;
          },
          walCheckpoint: () => ({ busy: 0, log: 0, checkpointed: 0 }),
        }),
      ).toThrow();
      expect(unfrozen).toBe(true);
      expect(fs.existsSync(targetDir)).toBe(true);
      expect(fs.readdirSync(targetDir)).toEqual([]);
      expect(fs.existsSync(path.join(layout.baseDataDir, MIGRATION_LOCK_FILE_NAME))).toBe(false);
      expect(() => assertDataDirWritableForRuntime(layout.baseDataDir)).not.toThrow();
    }

    // Part C: local-config switched successfully, then writeMigrationCommittedMarker fails -> MUST NOT unfreeze old runtime
    {
      const { layout, localConfigPath, targetDir } = createMigrationFixture();
      // Pre-create a directory at .migration.committed so writeMigrationCommittedMarker renameSync fails
      fs.mkdirSync(path.join(layout.baseDataDir, MIGRATION_COMMITTED_FILE_NAME), {
        recursive: true,
      });

      let unfrozen = false;
      expect(() =>
        executeDataDirMigration({
          layout,
          targetDir,
          localConfigPath,
          workspaceRoots: [layout.defaultWorkspaceDir],
          activeTaskCount: 0,
          freezeWrites: () => {},
          unfreezeWrites: () => {
            unfrozen = true;
          },
          walCheckpoint: () => ({ busy: 0, log: 0, checkpointed: 0 }),
        }),
      ).toThrow(/已切换.*只读|重启/);

      expect(unfrozen).toBe(false);
      const cfg = JSON.parse(fs.readFileSync(localConfigPath, 'utf8')) as { dataDir: string };
      expect(cfg.dataDir).toBe(path.resolve(targetDir));
      expect(fs.existsSync(path.join(targetDir, 'storage', 'jiushililu.db'))).toBe(true);
    }
  });

  test('S06 write-ahead seal: .migration.lock is already permanentReadOnly=true before local-config.json switches, and seal failure never swallows errors or switches config', () => {
    // 1) Observe exact disk state at the moment writeLocalConfigAtomically replaces localConfigPath
    {
      const { layout, localConfigPath, targetDir } = createMigrationFixture();
      const lockPath = path.join(layout.baseDataDir, MIGRATION_LOCK_FILE_NAME);
      const resolvedLocalConfig = path.resolve(localConfigPath);
      const origRenameSync = fs.renameSync.bind(fs);
      const observed: {
        lockState: { permanentReadOnly?: boolean; targetDataDir?: string } | null;
      } = { lockState: null };

      const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation(((src: fs.PathLike, dest: fs.PathLike) => {
        if (path.resolve(String(dest)) === resolvedLocalConfig) {
          observed.lockState = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as {
            permanentReadOnly?: boolean;
            targetDataDir?: string;
          };
          expect(fs.existsSync(localConfigPath)).toBe(false);
          expect(fs.existsSync(path.join(layout.baseDataDir, MIGRATION_COMMITTED_FILE_NAME))).toBe(false);
        }
        origRenameSync(src, dest);
      }) as typeof fs.renameSync);

      try {
        const res = executeDataDirMigration({
          layout,
          targetDir,
          localConfigPath,
          workspaceRoots: [layout.defaultWorkspaceDir],
          activeTaskCount: 0,
          walCheckpoint: () => ({ busy: 0, log: 0, checkpointed: 0 }),
        });
        expect(res.migrated).toBe(true);
      } finally {
        renameSpy.mockRestore();
      }

      expect(observed.lockState).not.toBeNull();
      expect(observed.lockState?.permanentReadOnly).toBe(true);
      expect(observed.lockState?.targetDataDir).toBe(path.resolve(targetDir));
    }

    // 2) sealMigrationLockPermanentReadOnly validates lock ownership & never swallows write errors
    {
      const { layout, targetDir } = createMigrationFixture();
      const lockPath = path.join(layout.baseDataDir, MIGRATION_LOCK_FILE_NAME);
      expect(() => sealMigrationLockPermanentReadOnly(layout.baseDataDir, targetDir)).toThrow(
        /未持有有效迁移锁/,
      );

      const release = acquireMigrationLock(layout.baseDataDir, { targetDir });
      try {
        expect(() =>
          sealMigrationLockPermanentReadOnly(layout.baseDataDir, targetDir, {
            expectedNonce: 'wrong-nonce',
          }),
        ).toThrow(/nonce 不匹配/);

        const origRenameSync = fs.renameSync.bind(fs);
        const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation(((src: fs.PathLike, dest: fs.PathLike) => {
          if (path.resolve(String(dest)) === path.resolve(lockPath)) {
            const err = new Error('EACCES: seal rename denied') as NodeJS.ErrnoException;
            err.code = 'EACCES';
            throw err;
          }
          origRenameSync(src, dest);
        }) as typeof fs.renameSync);
        try {
          expect(() =>
            sealMigrationLockPermanentReadOnly(layout.baseDataDir, targetDir, {
              expectedNonce: release.nonce,
            }),
          ).toThrow(/封锁旧数据目录永久只读锁写入失败/);
        } finally {
          renameSpy.mockRestore();
        }
        expect(
          fs.readdirSync(layout.baseDataDir).some((n) => n.startsWith(`${MIGRATION_LOCK_FILE_NAME}.tmp-`)),
        ).toBe(false);
        expect(readMigrationLock(layout.baseDataDir)?.permanentReadOnly).not.toBe(true);
      } finally {
        release();
      }
    }

    // 3) Stage-1 seal failure inside executeDataDirMigration aborts before local-config write, rolls back target, and unfreezes writes
    {
      const { layout, localConfigPath, targetDir } = createMigrationFixture();
      const lockPath = path.join(layout.baseDataDir, MIGRATION_LOCK_FILE_NAME);
      const origRenameSync = fs.renameSync.bind(fs);
      const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation(((src: fs.PathLike, dest: fs.PathLike) => {
        if (path.resolve(String(dest)) === path.resolve(lockPath)) {
          const err = new Error('EIO: simulated seal disk failure') as NodeJS.ErrnoException;
          err.code = 'EIO';
          throw err;
        }
        origRenameSync(src, dest);
      }) as typeof fs.renameSync);

      let unfrozen = false;
      try {
        expect(() =>
          executeDataDirMigration({
            layout,
            targetDir,
            localConfigPath,
            workspaceRoots: [layout.defaultWorkspaceDir],
            activeTaskCount: 0,
            freezeWrites: () => {},
            unfreezeWrites: () => {
              unfrozen = true;
            },
            walCheckpoint: () => ({ busy: 0, log: 0, checkpointed: 0 }),
          }),
        ).toThrow(/封锁旧数据目录永久只读锁写入失败/);
      } finally {
        renameSpy.mockRestore();
      }

      expect(unfrozen).toBe(true);
      expect(fs.existsSync(localConfigPath)).toBe(false);
      expect(fs.existsSync(targetDir)).toBe(false);
      expect(fs.existsSync(lockPath)).toBe(false);
    }
  });

  test('S28: migrates user workspace lock/lockfile/tmp files while excluding only known runtime relative paths', () => {
    const { layout, localConfigPath, targetDir } = createMigrationFixture();

    // User files with names that were previously dropped by generic basename matching
    fs.writeFileSync(path.join(layout.defaultWorkspaceDir, 'lock'), 'user-lock-content\n', 'utf8');
    fs.writeFileSync(path.join(layout.defaultWorkspaceDir, 'lockfile'), 'user-lockfile\n', 'utf8');
    fs.mkdirSync(path.join(layout.defaultWorkspaceDir, 'nested'), { recursive: true });
    fs.writeFileSync(path.join(layout.defaultWorkspaceDir, 'nested', 'LOCK'), 'nested-lock\n', 'utf8');
    fs.writeFileSync(path.join(layout.defaultWorkspaceDir, 'draft.tmp'), 'user-draft-tmp\n', 'utf8');
    fs.writeFileSync(path.join(layout.pluginsDir, 'demo-plugin', 'lock'), 'plugin-lock\n', 'utf8');

    // Known runtime transient paths that MUST still be excluded
    fs.mkdirSync(path.join(layout.baseDataDir, RUNTIME_WRITER_LEASES_DIR), { recursive: true });
    fs.writeFileSync(
      path.join(layout.baseDataDir, RUNTIME_WRITER_LEASES_DIR, 'stale.json'),
      '{"pid":99999999,"purpose":"old","acquiredAt":"2020-01-01T00:00:00Z"}\n',
      'utf8',
    );
    fs.writeFileSync(path.join(layout.storageDir, 'jiushililu.db-wal'), 'wal', 'utf8');
    fs.writeFileSync(path.join(layout.storageDir, 'jiushililu.db-shm'), 'shm', 'utf8');
    fs.writeFileSync(path.join(layout.baseDataDir, 'electron-userdata', 'SingletonLock'), 'sl', 'utf8');
    fs.writeFileSync(path.join(layout.baseDataDir, 'electron-userdata', 'lockfile'), 'lf', 'utf8');

    let copiedRelPaths: string[] = [];
    const result = executeDataDirMigration({
      layout,
      targetDir,
      localConfigPath,
      workspaceRoots: [layout.defaultWorkspaceDir],
      activeTaskCount: 0,
      walCheckpoint: () => ({ busy: 0, log: 0, checkpointed: 0 }),
      beforeCommitVerify: ({ copiedFiles }) => {
        copiedRelPaths = copiedFiles.map((f) => f.relativePath.replace(/\\/g, '/'));
      },
    });
    expect(result.migrated).toBe(true);
    expect(copiedRelPaths).not.toContain('storage/jiushililu.db-wal');
    expect(copiedRelPaths).not.toContain('storage/jiushililu.db-shm');

    const wsRel = path.relative(layout.baseDataDir, layout.defaultWorkspaceDir);
    expect(fs.readFileSync(path.join(targetDir, wsRel, 'lock'), 'utf8')).toBe('user-lock-content\n');
    expect(fs.readFileSync(path.join(targetDir, wsRel, 'lockfile'), 'utf8')).toBe('user-lockfile\n');
    expect(fs.readFileSync(path.join(targetDir, wsRel, 'nested', 'LOCK'), 'utf8')).toBe('nested-lock\n');
    expect(fs.readFileSync(path.join(targetDir, wsRel, 'draft.tmp'), 'utf8')).toBe('user-draft-tmp\n');
    expect(fs.readFileSync(path.join(targetDir, 'plugins', 'demo-plugin', 'lock'), 'utf8')).toBe(
      'plugin-lock\n',
    );

    expect(fs.existsSync(path.join(targetDir, RUNTIME_WRITER_LEASES_DIR))).toBe(false);
    expect(fs.existsSync(path.join(targetDir, 'storage', 'jiushililu.db-wal'))).toBe(false);
    expect(fs.existsSync(path.join(targetDir, 'storage', 'jiushililu.db-shm'))).toBe(false);
    expect(fs.existsSync(path.join(targetDir, 'electron-userdata', 'SingletonLock'))).toBe(false);
    expect(fs.existsSync(path.join(targetDir, 'electron-userdata', 'lockfile'))).toBe(false);
  });

  test('S32: skips write probe when reading existing target directory fails', () => {
    const { layout, localConfigPath, targetDir } = createMigrationFixture();
    fs.mkdirSync(targetDir, { recursive: true });
    const resolvedTarget = path.resolve(targetDir);

    const origReaddirSync = fs.readdirSync.bind(fs);
    const readdirSpy = vi.spyOn(fs, 'readdirSync').mockImplementation(((p: fs.PathLike, opts?: unknown) => {
      if (path.resolve(String(p)) === resolvedTarget) {
        const err = new Error('EACCES: permission denied') as NodeJS.ErrnoException;
        err.code = 'EACCES';
        throw err;
      }
      return origReaddirSync(p, opts as never);
    }) as typeof fs.readdirSync);
    const writeSpy = vi.spyOn(fs, 'writeFileSync');

    try {
      const preview = previewDataDirMigration({
        layout,
        targetDir,
        localConfigPath,
        workspaceRoots: [layout.defaultWorkspaceDir],
        activeTaskCount: 0,
      });
      expect(preview.canMigrate).toBe(false);
      expect(preview.blockedReasons.some((r) => r.includes('无法读取目标目录内容'))).toBe(true);

      const probeWrites = writeSpy.mock.calls.filter(([filePath]) =>
        String(filePath).includes('.jsll-write-probe-'),
      );
      expect(probeWrites).toEqual([]);
    } finally {
      readdirSpy.mockRestore();
      writeSpy.mockRestore();
    }
  });

  test('S04 fail-closed & single layout: listLiveRuntimeWriterLeases fails closed on non-ENOENT/dir-squat and CLI passes preResolvedLayout once', async () => {
    const { root, layout, localConfigPath, targetDir } = createMigrationFixture();

    // 1) Missing leasesDir -> []
    const leasesDir = path.join(layout.baseDataDir, RUNTIME_WRITER_LEASES_DIR);
    fs.rmSync(leasesDir, { recursive: true, force: true });
    expect(listLiveRuntimeWriterLeases(layout.baseDataDir)).toEqual([]);

    // 2) Directory squatting on a .json lease entry -> fail-closed throw (never skip) and abort migration
    fs.mkdirSync(path.join(leasesDir, 'squat.json'), { recursive: true });
    expect(() => listLiveRuntimeWriterLeases(layout.baseDataDir)).toThrow(/不是普通文件|STORAGE_ISOLATION/);
    expect(() =>
      executeDataDirMigration({
        layout,
        targetDir,
        localConfigPath,
        workspaceRoots: [layout.defaultWorkspaceDir],
        activeTaskCount: 0,
        walCheckpoint: () => ({ busy: 0, log: 0, checkpointed: 0 }),
      }),
    ).toThrow(/不是普通文件|写租约/);
    fs.rmSync(leasesDir, { recursive: true, force: true });

    // 3) readdirSync / readFileSync non-ENOENT error -> fail-closed throw (never return [])
    fs.mkdirSync(leasesDir, { recursive: true });
    const realLeaseFile = path.join(leasesDir, 'real.json');
    fs.writeFileSync(
      realLeaseFile,
      JSON.stringify({ pid: process.pid, purpose: 'test', acquiredAt: new Date().toISOString() }),
      'utf8',
    );
    const origReaddirSync = fs.readdirSync.bind(fs);
    const readdirSpy = vi.spyOn(fs, 'readdirSync').mockImplementation(((p: fs.PathLike, opts?: unknown) => {
      if (path.resolve(String(p)) === path.resolve(leasesDir)) {
        const err = new Error('EACCES: permission denied') as NodeJS.ErrnoException;
        err.code = 'EACCES';
        throw err;
      }
      return origReaddirSync(p, opts as never);
    }) as typeof fs.readdirSync);
    try {
      expect(() => listLiveRuntimeWriterLeases(layout.baseDataDir)).toThrow(/无法枚举运行时写租约目录/);
    } finally {
      readdirSpy.mockRestore();
    }

    const origOpenSync = fs.openSync.bind(fs);
    const openSpy = vi.spyOn(fs, 'openSync').mockImplementation(((p: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
      if (path.resolve(String(p)) === path.resolve(realLeaseFile)) {
        const err = new Error('EACCES: cannot read lease') as NodeJS.ErrnoException;
        err.code = 'EACCES';
        throw err;
      }
      return origOpenSync(p, flags, mode);
    }) as typeof fs.openSync);
    try {
      expect(() => listLiveRuntimeWriterLeases(layout.baseDataDir)).toThrow(/无法读取运行时写租约文件/);
    } finally {
      openSpy.mockRestore();
    }
    fs.rmSync(leasesDir, { recursive: true, force: true });

    // 4) Single layout resolution: HostAppRuntime.create honors preResolvedLayout without re-reading localConfigPath,
    //    and runCli passes preResolvedLayout matching the lease directory
    const invalidCfgDir = path.join(root, 'invalid-cfg-as-dir');
    fs.mkdirSync(invalidCfgDir, { recursive: true });
    const preRt = HostAppRuntime.create({
      kind: 'cli',
      preResolvedLayout: layout,
      localConfigPath: invalidCfgDir,
      testMode: true,
    });
    try {
      expect(preRt.layout.baseDataDir).toBe(layout.baseDataDir);
      expect(preRt.layout.source).toBe(layout.source);
    } finally {
      preRt.dispose();
    }

    const createSpy = vi.spyOn(HostAppRuntime, 'create');
    try {
      const code = await runCli(['sessions', '--data-dir', layout.baseDataDir, '--test-mode'], {
        io: {
          stdout: () => {},
          stderr: () => {},
          isTTY: false,
        },
      });
      expect(code).toBe(0);
      expect(createSpy).toHaveBeenCalledTimes(1);
      const passedOpts = createSpy.mock.calls[0]?.[0];
      expect(passedOpts?.preResolvedLayout?.baseDataDir).toBe(layout.baseDataDir);
      expect(passedOpts?.preResolvedLayout?.source).toBe(layout.source);
    } finally {
      createSpy.mockRestore();
    }
  });

  test('S07: readMigrationLock fails closed on non-ENOENT IO errors and serializes stale reclaim via kernel LockFileEx mutex without deleting successor lock', async () => {
    const { layout } = createMigrationFixture();
    const lockPath = path.join(layout.baseDataDir, MIGRATION_LOCK_FILE_NAME);
    const legacyReclaimPath = path.join(layout.baseDataDir, '.migration.lock.reclaim');
    const kernelMutexPath = getMigrationLockKernelMutexPath(layout.baseDataDir);
    expect(path.dirname(path.resolve(kernelMutexPath)).toLowerCase()).toBe(
      path.resolve(layout.baseDataDir).toLowerCase(),
    );

    // 1) Directory at .migration.lock or readFileSync EACCES -> fail-closed throw (never null)
    fs.mkdirSync(lockPath, { recursive: true });
    expect(() => readMigrationLock(layout.baseDataDir)).toThrow(/不是普通文件/);
    expect(() => assertDataDirWritableForRuntime(layout.baseDataDir)).toThrow(/不是普通文件/);
    fs.rmSync(lockPath, { recursive: true, force: true });

    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: process.pid, nonce: 'locked', acquiredAt: new Date().toISOString() }),
      'utf8',
    );
    const origReadFileSync = fs.readFileSync.bind(fs);
    const readSpy = vi.spyOn(fs, 'readFileSync').mockImplementation(((p: fs.PathOrFileDescriptor, opts?: unknown) => {
      if (typeof p === 'string' && path.resolve(p) === path.resolve(lockPath)) {
        const err = new Error('EACCES: lock read denied') as NodeJS.ErrnoException;
        err.code = 'EACCES';
        throw err;
      }
      return origReadFileSync(p, opts as never);
    }) as typeof fs.readFileSync);
    try {
      expect(() => readMigrationLock(layout.baseDataDir)).toThrow(/无法读取数据目录迁移锁/);
      expect(() => assertDataDirWritableForRuntime(layout.baseDataDir)).toThrow(/无法读取数据目录迁移锁/);
    } finally {
      readSpy.mockRestore();
    }
    fs.rmSync(lockPath, { force: true });

    // 2) Concurrent stale lock reclaim race: successor acquires before competitor enters kernel mutex ->
    //    competitor detects identity mismatch and NEVER unlinks successor's lock; no .migration.lock.reclaim is ever created
    const deadChild = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
    const deadPid = deadChild.pid!;
    await new Promise<void>((resolve) => deadChild.once('exit', () => resolve()));

    fs.writeFileSync(
      lockPath,
      JSON.stringify({
        pid: deadPid,
        nonce: 'stale-dead-nonce',
        acquiredAt: new Date(Date.now() - 60_000).toISOString(),
      }),
      'utf8',
    );

    const successorHolder: { release: (() => void) | null } = { release: null };
    try {
      expect(() =>
        acquireMigrationLock(layout.baseDataDir, {
          targetDir: 'D:/competitor',
          onBeforeStaleReclaim: () => {
            successorHolder.release = acquireMigrationLock(layout.baseDataDir, {
              targetDir: 'D:/successor',
            });
          },
        }),
      ).toThrow(/迁移中/);

      expect(fs.existsSync(lockPath)).toBe(true);
      const currentLock = readMigrationLock(layout.baseDataDir);
      expect(currentLock?.pid).toBe(process.pid);
      expect(currentLock?.targetDir).toBe('D:/successor');
      expect(path.dirname(path.resolve(kernelMutexPath)).toLowerCase()).toBe(
      path.resolve(layout.baseDataDir).toLowerCase(),
    );
    expect(fs.existsSync(legacyReclaimPath)).toBe(false);
      expect(fs.existsSync(kernelMutexPath)).toBe(true);
    } finally {
      successorHolder.release?.();
    }
    expect(fs.existsSync(lockPath)).toBe(false);
    // Kernel mutex file in os.tmpdir() is NEVER unlinked (eliminates inode-reuse ABA)
    expect(fs.existsSync(kernelMutexPath)).toBe(true);
  });

  test('S07 real multi-process race: 6 child processes racing to reclaim stale dead lock elect exactly 1 winner and never delete winner lock', async () => {
    const workspaceRoot = path.resolve(import.meta.dirname, '..', '..');
    const { root, layout } = createMigrationFixture();
    const lockPath = path.join(layout.baseDataDir, MIGRATION_LOCK_FILE_NAME);
    const legacyReclaimPath = path.join(layout.baseDataDir, '.migration.lock.reclaim');
    const kernelMutexPath = getMigrationLockKernelMutexPath(layout.baseDataDir);
    expect(path.dirname(path.resolve(kernelMutexPath)).toLowerCase()).toBe(
      path.resolve(layout.baseDataDir).toLowerCase(),
    );

    const compiledDir = path.join(root, 'compiled-s07-race');
    const tscEntry = path.join(workspaceRoot, 'node_modules', 'typescript', 'bin', 'tsc');
    execFileSync(
      process.execPath,
      [
        tscEntry,
        path.join(workspaceRoot, 'src', 'core', 'errors.ts'),
        path.join(workspaceRoot, 'src', 'core', 'paths.ts'),
        path.join(workspaceRoot, 'src', 'shared', 'contracts.ts'),
        path.join(workspaceRoot, 'src', 'shared', 'desktop.ts'),
        path.join(workspaceRoot, 'src', 'host', 'data-dir.ts'),
        '--outDir',
        compiledDir,
        '--module',
        'NodeNext',
        '--moduleResolution',
        'NodeNext',
        '--target',
        'ES2022',
        '--lib',
        'ES2022',
        '--types',
        'node',
        '--skipLibCheck',
        '--noCheck',
        '--strict',
        '--esModuleInterop',
        '--declaration',
        'false',
        '--sourceMap',
        'false',
      ],
      { cwd: workspaceRoot, stdio: ['ignore', 'pipe', 'pipe'] },
    );

    const deadChild = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
    const deadPid = deadChild.pid!;
    await new Promise<void>((resolve) => deadChild.once('exit', () => resolve()));

    fs.writeFileSync(
      lockPath,
      JSON.stringify({
        pid: deadPid,
        nonce: 'dead-race-nonce',
        acquiredAt: new Date(Date.now() - 60_000).toISOString(),
      }),
      'utf8',
    );

    const racerScript = `
import { acquireMigrationLock } from './host/data-dir.js';
const baseDataDir = process.argv[1];
const label = process.argv[2];
process.stdout.write('READY\\n');
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  if (!buf.includes('GO')) return;
  try {
    const release = acquireMigrationLock(baseDataDir, { targetDir: label });
    process.stdout.write('WON:' + process.pid + ':' + label + '\\n');
    setTimeout(() => {
      release();
      process.exit(0);
    }, 600);
  } catch (err) {
    process.stdout.write('LOST:' + process.pid + ':' + (err instanceof Error ? err.message : String(err)) + '\\n');
    process.exit(1);
  }
});
`;

    const isolatedTmpDirs = Array.from({ length: 6 }, (_, idx) => {
      const dir = path.join(root, `child-tmp-${idx}`);
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    });
    const children = Array.from({ length: 6 }, (_, idx) =>
      spawn(
        process.execPath,
        ['--input-type=module', '-e', racerScript, layout.baseDataDir, `racer-${idx}`],
        {
          cwd: compiledDir,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
          env: {
            ...process.env,
            TEMP: isolatedTmpDirs[idx],
            TMP: isolatedTmpDirs[idx],
            TMPDIR: isolatedTmpDirs[idx],
          },
        },
      ),
    );

    const outputs = children.map(() => '');
    const readyPromises = children.map(
      (child, idx) =>
        new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(`racer-${idx} ready timeout`)), 15_000);
          child.stdout!.setEncoding('utf8');
          child.stdout!.on('data', (chunk: string) => {
            outputs[idx] += chunk;
            if (outputs[idx]!.includes('READY')) {
              clearTimeout(timer);
              resolve();
            }
          });
          child.once('error', (err) => {
            clearTimeout(timer);
            reject(err);
          });
        }),
    );

    await Promise.all(readyPromises);
    for (const child of children) {
      child.stdin!.write('GO\n');
      child.stdin!.end();
    }

    const results = await Promise.all(
      children.map(
        (child, idx) =>
          new Promise<{ code: number | null; out: string }>((resolve) => {
            child.once('exit', (code) => resolve({ code, out: outputs[idx]! }));
          }),
      ),
    );

    const winners = results.filter((r) => r.code === 0 && r.out.includes('WON:'));
    const losers = results.filter((r) => r.code === 1 && r.out.includes('LOST:'));
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(5);
    expect(losers.every((l) => l.out.includes('正在迁移中'))).toBe(true);
    expect(path.dirname(path.resolve(kernelMutexPath)).toLowerCase()).toBe(
      path.resolve(layout.baseDataDir).toLowerCase(),
    );
    expect(fs.existsSync(legacyReclaimPath)).toBe(false);
    expect(fs.existsSync(lockPath)).toBe(false);
    expect(fs.existsSync(kernelMutexPath)).toBe(true);
    for (const dir of isolatedTmpDirs) {
      expect(fs.readdirSync(dir)).toEqual([]);
    }
  }, 30_000);

  test('S08: never synthesizes v3 .appdata-marker for unowned/invalid source directories, and strictly intersects confirmed v3 ownership without claiming unowned logs/plugins/config.json', () => {
    // Case 1: Source directory WITHOUT .appdata-marker, containing user logs/user.log, plugins/foo, config.json
    {
      const { layout, localConfigPath, targetDir } = createMigrationFixture();
      fs.mkdirSync(layout.logsDir, { recursive: true });
      fs.writeFileSync(path.join(layout.logsDir, 'user.log'), 'user-log-line\n', 'utf8');
      fs.mkdirSync(path.join(layout.pluginsDir, 'foo'), { recursive: true });
      fs.writeFileSync(path.join(layout.pluginsDir, 'foo', 'index.js'), '// user plugin\n', 'utf8');
      fs.writeFileSync(path.join(layout.baseDataDir, 'config.json'), '{"userCustom":true}\n', 'utf8');

      const result = executeDataDirMigration({
        layout,
        targetDir,
        localConfigPath,
        workspaceRoots: [layout.defaultWorkspaceDir],
        activeTaskCount: 0,
        walCheckpoint: () => ({ busy: 0, log: 0, checkpointed: 0 }),
      });
      expect(result.migrated).toBe(true);

      // All user entries preserved in targetDir, and NO .appdata-marker created
      expect(fs.readFileSync(path.join(targetDir, 'logs', 'user.log'), 'utf8')).toBe('user-log-line\n');
      expect(fs.readFileSync(path.join(targetDir, 'plugins', 'foo', 'index.js'), 'utf8')).toBe('// user plugin\n');
      expect(fs.readFileSync(path.join(targetDir, 'config.json'), 'utf8')).toBe('{"userCustom":true}\n');
      expect(fs.existsSync(path.join(targetDir, APP_DATA_MARKER_FILE_NAME))).toBe(false);
    }

    // Case 2: Source directory with legacy v2 .appdata-marker (plus simulated stale marker in stagingDir) ->
    // stale marker removed, target directory remains unmarked
    {
      const { layout, localConfigPath, targetDir } = createMigrationFixture();
      fs.mkdirSync(layout.logsDir, { recursive: true });
      fs.writeFileSync(path.join(layout.logsDir, 'user.log'), 'keep-v2\n', 'utf8');
      fs.writeFileSync(
        path.join(layout.baseDataDir, APP_DATA_MARKER_FILE_NAME),
        JSON.stringify({
          schemaVersion: 2,
          appId: APP_DATA_MARKER_APP_ID,
          ownedSubdirs: ['storage', 'logs'],
        }),
        'utf8',
      );

      const result = executeDataDirMigration({
        layout,
        targetDir,
        localConfigPath,
        workspaceRoots: [layout.defaultWorkspaceDir],
        activeTaskCount: 0,
        walCheckpoint: () => ({ busy: 0, log: 0, checkpointed: 0 }),
        beforeCommitVerify: ({ targetDataDir }) => {
          // Simulate an old marker somehow copied into stagingDir
          fs.writeFileSync(
            path.join(targetDataDir, APP_DATA_MARKER_FILE_NAME),
            JSON.stringify({ schemaVersion: 2, appId: APP_DATA_MARKER_APP_ID }),
            'utf8',
          );
        },
      });
      expect(result.migrated).toBe(true);
      expect(fs.readFileSync(path.join(targetDir, 'logs', 'user.log'), 'utf8')).toBe('keep-v2\n');
      expect(fs.existsSync(path.join(targetDir, APP_DATA_MARKER_FILE_NAME))).toBe(false);
    }

    // Case 3: Source directory with valid v3 .appdata-marker (ONLY storage confirmed; cache/settings.json absent)
    // alongside unowned logs/user.log, plugins/foo & config.json -> target marker strictly inherits intersection
    {
      const { layout, localConfigPath, targetDir } = createMigrationFixture();
      fs.mkdirSync(layout.logsDir, { recursive: true });
      fs.writeFileSync(path.join(layout.logsDir, 'user.log'), 'unowned-log\n', 'utf8');
      fs.mkdirSync(path.join(layout.pluginsDir, 'foo'), { recursive: true });
      fs.writeFileSync(path.join(layout.pluginsDir, 'foo', 'plugin.json'), '{"user":1}\n', 'utf8');
      fs.writeFileSync(path.join(layout.baseDataDir, 'config.json'), '{"keep":1}\n', 'utf8');
      fs.writeFileSync(
        path.join(layout.baseDataDir, APP_DATA_MARKER_FILE_NAME),
        `${JSON.stringify(
          {
            schemaVersion: APP_DATA_MARKER_SCHEMA_VERSION_V3,
            appId: APP_DATA_MARKER_APP_ID,
            createdEmpty: true,
            ownedSubdirs: ['storage', 'cache'],
            ownedFiles: [APP_DATA_MARKER_FILE_NAME, 'settings.json'],
            updatedAt: new Date().toISOString(),
          },
          null,
          2,
        )}\n`,
        'utf8',
      );

      const result = executeDataDirMigration({
        layout,
        targetDir,
        localConfigPath,
        workspaceRoots: [layout.defaultWorkspaceDir],
        activeTaskCount: 0,
        walCheckpoint: () => ({ busy: 0, log: 0, checkpointed: 0 }),
      });
      expect(result.migrated).toBe(true);

      // Unowned user entries are migrated intact
      expect(fs.readFileSync(path.join(targetDir, 'logs', 'user.log'), 'utf8')).toBe('unowned-log\n');
      expect(fs.readFileSync(path.join(targetDir, 'plugins', 'foo', 'plugin.json'), 'utf8')).toBe('{"user":1}\n');
      expect(fs.readFileSync(path.join(targetDir, 'config.json'), 'utf8')).toBe('{"keep":1}\n');

      // Target v3 marker strictly keeps intersection: only 'storage' & '.appdata-marker' (never logs, plugins, config.json, cache, settings.json)
      const targetMarker = JSON.parse(
        fs.readFileSync(path.join(targetDir, APP_DATA_MARKER_FILE_NAME), 'utf8'),
      ) as {
        schemaVersion: number;
        appId: string;
        createdEmpty: boolean;
        ownedSubdirs: string[];
        ownedFiles: string[];
      };
      expect(targetMarker.schemaVersion).toBe(APP_DATA_MARKER_SCHEMA_VERSION_V3);
      expect(targetMarker.appId).toBe(APP_DATA_MARKER_APP_ID);
      expect(targetMarker.createdEmpty).toBe(true);
      expect(targetMarker.ownedSubdirs).toEqual(['storage']);
      expect(targetMarker.ownedFiles).toEqual([APP_DATA_MARKER_FILE_NAME]);
    }
  });

  test('S28: migrates root lockfile/ dir and storage/.tmp-* user files while excluding only SQLite transient regular files', () => {
    const { layout, localConfigPath, targetDir } = createMigrationFixture();

    // Root-level lockfile directory MUST be preserved (only electron-userdata/lockfile is excluded)
    fs.mkdirSync(path.join(layout.baseDataDir, 'lockfile'), { recursive: true });
    fs.writeFileSync(path.join(layout.baseDataDir, 'lockfile', 'user-notes.txt'), 'root-lockfile-dir\n', 'utf8');

    // Non-runtime regular .tmp, .tmp-* files and .tmp directories inside storage/ MUST be preserved
    fs.writeFileSync(path.join(layout.storageDir, '.tmp-user-note'), 'keep-dot-tmp-user-note\n', 'utf8');
    fs.writeFileSync(path.join(layout.storageDir, '.tmp-atomic-write'), 'keep-dot-tmp-atomic\n', 'utf8');
    fs.writeFileSync(path.join(layout.storageDir, 'user-notes.tmp'), 'keep-user-tmp\n', 'utf8');
    fs.mkdirSync(path.join(layout.storageDir, 'custom.tmp'), { recursive: true });
    fs.writeFileSync(path.join(layout.storageDir, 'custom.tmp', 'keep.txt'), 'keep-inside-tmp-dir\n', 'utf8');

    // Directory with a runtime temp/WAL name must NOT be skipped blindly (entryKind.isFile check)
    fs.mkdirSync(path.join(layout.storageDir, 'model-cache.json.1234.tmp'), { recursive: true });
    fs.writeFileSync(
      path.join(layout.storageDir, 'model-cache.json.1234.tmp', 'nested.txt'),
      'keep-dir-entry\n',
      'utf8',
    );

    // Known SQLite transient regular files inside storage/ MUST be excluded
    fs.writeFileSync(path.join(layout.storageDir, 'jiushililu.db-wal'), 'wal', 'utf8');
    fs.writeFileSync(path.join(layout.storageDir, 'jiushililu.db-shm'), 'shm', 'utf8');
    fs.writeFileSync(path.join(layout.storageDir, 'jiushililu.db-journal'), 'journal', 'utf8');
    fs.writeFileSync(path.join(layout.baseDataDir, 'electron-userdata', 'lockfile'), 'chromium-lf', 'utf8');

    const result = executeDataDirMigration({
      layout,
      targetDir,
      localConfigPath,
      workspaceRoots: [layout.defaultWorkspaceDir],
      activeTaskCount: 0,
      walCheckpoint: () => ({ busy: 0, log: 0, checkpointed: 0 }),
    });
    expect(result.migrated).toBe(true);

    expect(fs.readFileSync(path.join(targetDir, 'lockfile', 'user-notes.txt'), 'utf8')).toBe('root-lockfile-dir\n');
    expect(fs.readFileSync(path.join(targetDir, 'storage', '.tmp-user-note'), 'utf8')).toBe(
      'keep-dot-tmp-user-note\n',
    );
    expect(fs.readFileSync(path.join(targetDir, 'storage', '.tmp-atomic-write'), 'utf8')).toBe(
      'keep-dot-tmp-atomic\n',
    );
    expect(fs.readFileSync(path.join(targetDir, 'storage', 'user-notes.tmp'), 'utf8')).toBe('keep-user-tmp\n');
    expect(fs.readFileSync(path.join(targetDir, 'storage', 'custom.tmp', 'keep.txt'), 'utf8')).toBe(
      'keep-inside-tmp-dir\n',
    );
    expect(
      fs.readFileSync(path.join(targetDir, 'storage', 'model-cache.json.1234.tmp', 'nested.txt'), 'utf8'),
    ).toBe('keep-dir-entry\n');

    expect(fs.existsSync(path.join(targetDir, 'storage', 'jiushililu.db-wal'))).toBe(false);
    expect(fs.existsSync(path.join(targetDir, 'storage', 'jiushililu.db-shm'))).toBe(false);
    expect(fs.existsSync(path.join(targetDir, 'storage', 'jiushililu.db-journal'))).toBe(false);
    expect(fs.existsSync(path.join(targetDir, 'electron-userdata', 'lockfile'))).toBe(false);
  });
});
