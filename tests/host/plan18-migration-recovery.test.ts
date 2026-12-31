import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { TEST_DIR_MARKER_FILE } from '../../src/core/paths.js';
import { createTestHostRuntime } from '../../src/host/app-runtime.js';
import {
  MIGRATION_COMMITTED_FILE_NAME, MIGRATION_LOCK_FILE_NAME, MIGRATION_PENDING_FILE_NAME,
  assertDataDirWritableForRuntime, ensureHostDirectories, inspectMigrationPendingMarker,
  readKernelObjectIdentity, readMigrationLock, readMigrationPendingMarker,
  resolveHostDataLayout,
} from '../../src/host/data-dir.js';
import { createIsolatedDir, trackRuntime } from './plan18-migration-harness.js';
import { runHandleBoundRollback, runQuarantineRollback } from './plan18-migration-handle-rollback.js';
import { runMigrationParentAndTargetPins } from './plan18-migration-parent-pin.js';
import { runMigrationWorkspaceAndWriterPins } from './plan18-migration-writer-pin.js';
import { runMigrationCommitAndRecovery } from './plan18-migration-commit-recovery.js';

describe('Plan 18 Batch 1C: S05 schedule freeze & S29 new-session draft persistence', () => {

  // 只共享本次套件从当前源码严格编译出的子进程入口。迁移数据与配置仍逐例隔离。
  let compiledDir: string;
  beforeAll(() => {
    const workspaceRoot = path.resolve(import.meta.dirname, '..', '..');
    compiledDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-s06-compiled-'));
    const tscEntry = path.join(workspaceRoot, 'node_modules', 'typescript', 'bin', 'tsc');
    const compileSources = [
      path.join(workspaceRoot, 'src', 'core', 'errors.ts'),
      path.join(workspaceRoot, 'src', 'core', 'paths.ts'),
      path.join(workspaceRoot, 'src', 'shared', 'contracts.ts'),
      path.join(workspaceRoot, 'src', 'shared', 'desktop.ts'),
      path.join(workspaceRoot, 'src', 'host', 'data-dir.ts'),
      path.join(workspaceRoot, 'src', 'host', 'data-dir-migration.ts'),
    ];
    execFileSync(
      process.execPath,
      [
        tscEntry,
        ...compileSources,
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
        '--strict',
        '--esModuleInterop',
        '--declaration',
        'false',
        '--sourceMap',
        'false',
      ],
      { cwd: workspaceRoot, stdio: ['ignore', 'pipe', 'pipe'] },
    );
  }, 120_000);

  afterAll(() => {
    if (compiledDir) fs.rmSync(compiledDir, { recursive: true, force: true, maxRetries: 5 });
  });

  test('S06 true child process: permanentReadOnly .migration.lock persists across process exit and blocks new Node processes even when creator PID is dead', () => {
    const { root, sourceDir, targetDir } = createIsolatedDir('jsll-s06-child-');
    const childEnv = {
      PATH: process.env.PATH ?? '',
      Path: process.env.Path ?? process.env.PATH ?? '',
      SystemRoot: process.env.SystemRoot ?? '',
      SYSTEMROOT: process.env.SYSTEMROOT ?? process.env.SystemRoot ?? '',
      TEMP: process.env.TEMP ?? '',
      TMP: process.env.TMP ?? '',
      PATHEXT: process.env.PATHEXT ?? '',
      WINDIR: process.env.WINDIR ?? '',
      ProgramFiles: process.env.ProgramFiles ?? '',
      'ProgramFiles(x86)': process.env['ProgramFiles(x86)'] ?? '',
      SystemDrive: process.env.SystemDrive ?? root.slice(0, 2),
      USERPROFILE: process.env.USERPROFILE ?? '',
      ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
      ...(process.env.HOME ? { HOME: process.env.HOME } : {}),
    };

    // Part 1: Fault-inject in HostAppRuntime, verify .migration.lock sealed with permanentReadOnly=true,
    // and verify a fresh Node child process is permanently rejected.
    const runtime = trackRuntime(
      createTestHostRuntime({
        kind: 'desktop',
        explicitDataDir: sourceDir,
      }),
    );
    fs.mkdirSync(path.join(sourceDir, MIGRATION_COMMITTED_FILE_NAME), { recursive: true });
    expect(() => runtime.migrateDataDir(targetDir)).toThrow(/已切换.*只读|重启/);

    const lockPath = path.join(sourceDir, MIGRATION_LOCK_FILE_NAME);
    expect(fs.existsSync(lockPath)).toBe(true);
    const lockData = readMigrationLock(sourceDir);
    expect(lockData?.permanentReadOnly).toBe(true);
    expect(lockData?.targetDataDir).toBe(path.resolve(targetDir));

    const verifyChildScript = `
import {
  acquireMigrationLock,
  acquireRuntimeWriterLease,
  assertDataDirWritableForRuntime,
  readMigrationLock,
} from './host/data-dir.js';

const sourceDir = process.argv[1];
const lock = readMigrationLock(sourceDir);
let blocked = 0;
const errors = [];
for (const [label, fn] of [
  ['assert', () => assertDataDirWritableForRuntime(sourceDir, 'Child check')],
  ['lease', () => acquireRuntimeWriterLease(sourceDir, 'CLI run')],
  ['lock', () => acquireMigrationLock(sourceDir)],
]) {
  try {
    fn();
  } catch (err) {
    blocked += 1;
    errors.push(label + ':' + (err instanceof Error ? err.message : String(err)));
  }
}
process.stdout.write(JSON.stringify({ pid: process.pid, permanentReadOnly: lock?.permanentReadOnly === true, blocked, errors }) + '\\n');
process.exit(blocked === 3 ? 42 : 0);
`;

    const child1Res = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', verifyChildScript, sourceDir],
      {
        cwd: compiledDir,
        encoding: 'utf8',
        timeout: 30_000,
        windowsHide: true,
        env: childEnv,
      },
    );
    expect(child1Res.status).toBe(42);
    // S06：独立调用 HostAppRuntime.create 尝试重新打开永久只读旧目录也必须被直接拒启，且不改写旧库
    expect(() =>
      createTestHostRuntime({
        kind: 'desktop',
        explicitDataDir: sourceDir,
      }),
    ).toThrow(/永久只读|已迁移|迁移/);
    const child1Json = JSON.parse(String(child1Res.stdout ?? '').trim()) as {
      pid: number;
      permanentReadOnly: boolean;
      blocked: number;
      errors: string[];
    };
    expect(child1Json.pid).not.toBe(process.pid);
    expect(child1Json.permanentReadOnly).toBe(true);
    expect(child1Json.blocked).toBe(3);
    expect(child1Json.errors.every((e) => e.includes('永久锁定为只读') && e.includes(path.resolve(targetDir)))).toBe(true);

    // Part 2: Fault-inject in Child Process A (which then exits so its PID is DEAD), then spawn Child Process B
    // to prove permanentReadOnly lock is NEVER reclaimed even after the migrating process exits.
    const { sourceDir: sourceDir2, targetDir: targetDir2 } = createIsolatedDir('jsll-s06-deadpid-');
    const localConfig2 = path.join(root, 'local-config-2.json');
    fs.mkdirSync(path.join(sourceDir2, MIGRATION_COMMITTED_FILE_NAME), { recursive: true });

    const faultChildScript = `
import path from 'node:path';
import { resolveHostDataLayout, ensureHostDirectories } from './host/data-dir.js';
import { executeDataDirMigration } from './host/data-dir-migration.js';

const sourceDir = process.argv[1];
const targetDir = process.argv[2];
const localConfigPath = process.argv[3];
const layout = resolveHostDataLayout({ explicitDataDir: sourceDir, testMode: true });
ensureHostDirectories(layout);
try {
  executeDataDirMigration({
    layout: { ...layout, source: 'test-isolated' },
    targetDir,
    localConfigPath,
    workspaceRoots: [layout.defaultWorkspaceDir],
    activeTaskCount: 0,
    walCheckpoint: () => ({ busy: 0, log: 0, checkpointed: 0 }),
  });
  process.exit(0);
} catch (err) {
  process.stdout.write(JSON.stringify({ childAPid: process.pid, error: err instanceof Error ? err.message : String(err) }) + '\\n');
  process.exit(17);
}
`;
    const childARes = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', faultChildScript, sourceDir2, targetDir2, localConfig2],
      {
        cwd: compiledDir,
        encoding: 'utf8',
        timeout: 30_000,
        windowsHide: true,
        env: childEnv,
      },
    );
    expect(childARes.status).toBe(17);
    const childAJson = JSON.parse(String(childARes.stdout ?? '').trim()) as { childAPid: number };
    const lock2Path = path.join(sourceDir2, MIGRATION_LOCK_FILE_NAME);
    expect(fs.existsSync(lock2Path)).toBe(true);
    const diskLock2 = JSON.parse(fs.readFileSync(lock2Path, 'utf8')) as {
      pid: number;
      permanentReadOnly?: boolean;
      targetDataDir?: string;
    };
    expect(diskLock2.pid).toBe(childAJson.childAPid);
    expect(diskLock2.permanentReadOnly).toBe(true);
    expect(diskLock2.targetDataDir).toBe(path.resolve(targetDir2));

    const childBRes = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', verifyChildScript, sourceDir2],
      {
        cwd: compiledDir,
        encoding: 'utf8',
        timeout: 30_000,
        windowsHide: true,
        env: childEnv,
      },
    );
    expect(childBRes.status).toBe(42);
    const childBJson = JSON.parse(String(childBRes.stdout ?? '').trim()) as {
      pid: number;
      permanentReadOnly: boolean;
      blocked: number;
      errors: string[];
    };
    expect(childBJson.pid).not.toBe(process.pid);
    expect(childBJson.pid).not.toBe(childAJson.childAPid);
    expect(childBJson.permanentReadOnly).toBe(true);
    expect(childBJson.blocked).toBe(3);
    expect(fs.existsSync(lock2Path)).toBe(true);

    // Part 3 (S06 Write-Ahead Seal): Simulate process crash right AFTER local-config.json switched
    // and BEFORE writeMigrationCommittedMarker runs -> pre-sealed permanentReadOnly lock on disk blocks all new processes.
    const { sourceDir: sourceDir3, targetDir: targetDir3 } = createIsolatedDir('jsll-s06-was-crash-');
    const localConfig3 = path.join(root, 'local-config-3.json');
    const crashAfterConfigScript = `
import { resolveHostDataLayout, ensureHostDirectories } from './host/data-dir.js';
import { executeDataDirMigration } from './host/data-dir-migration.js';

const sourceDir = process.argv[1];
const targetDir = process.argv[2];
const localConfigPath = process.argv[3];
const layout = resolveHostDataLayout({ explicitDataDir: sourceDir, testMode: true });
ensureHostDirectories(layout);
executeDataDirMigration({
  layout: { ...layout, source: 'test-isolated' },
  targetDir,
  localConfigPath,
  workspaceRoots: [layout.defaultWorkspaceDir],
  activeTaskCount: 0,
  walCheckpoint: () => ({ busy: 0, log: 0, checkpointed: 0 }),
  onLocalConfigSwitched: () => {
    process.stdout.write(JSON.stringify({ crashedPid: process.pid }) + '\\n');
    process.exit(23);
  },
});
`;
    const crashRes = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', crashAfterConfigScript, sourceDir3, targetDir3, localConfig3],
      {
        cwd: compiledDir,
        encoding: 'utf8',
        timeout: 30_000,
        windowsHide: true,
        env: childEnv,
      },
    );
    expect(crashRes.status).toBe(23);
    const crashJson = JSON.parse(String(crashRes.stdout ?? '').trim()) as { crashedPid: number };
    expect(fs.existsSync(path.join(sourceDir3, MIGRATION_COMMITTED_FILE_NAME))).toBe(false);
    const cfg3 = JSON.parse(fs.readFileSync(localConfig3, 'utf8')) as { dataDir: string };
    expect(cfg3.dataDir).toBe(path.resolve(targetDir3));
    const lock3Path = path.join(sourceDir3, MIGRATION_LOCK_FILE_NAME);
    expect(fs.existsSync(lock3Path)).toBe(true);
    const diskLock3 = JSON.parse(fs.readFileSync(lock3Path, 'utf8')) as {
      pid: number;
      permanentReadOnly?: boolean;
      targetDataDir?: string;
    };
    expect(diskLock3.pid).toBe(crashJson.crashedPid);
    expect(diskLock3.permanentReadOnly).toBe(true);
    expect(diskLock3.targetDataDir).toBe(path.resolve(targetDir3));

    const childCRes = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', verifyChildScript, sourceDir3],
      {
        cwd: compiledDir,
        encoding: 'utf8',
        timeout: 30_000,
        windowsHide: true,
        env: childEnv,
      },
    );
    expect(childCRes.status).toBe(42);
    expect(() =>
      createTestHostRuntime({
        kind: 'desktop',
        explicitDataDir: sourceDir3,
      }),
    ).toThrow(/永久只读|已迁移|迁移/);

    // Part 4 (S06 Pre-Switch Crash Recovery): Run real executeDataDirMigration in child process,
    // complete copy + .migration.pending + fs.renameSync(stagingDir, targetDir) + sealMigrationLockPermanentReadOnly,
    // and crash right BEFORE writeLocalConfigAtomically switches local-config.json:
    // (a) targetDir did not pre-exist -> restart reclaims lock, rolls back target copy, and retry succeeds;
    // (b) targetDir pre-existed as empty dir -> restart restores empty shell, and retry succeeds;
    // (c) unowned target dir without matching .migration.pending is NEVER deleted on recovery.
    const crashBeforeConfigScript = `
import { resolveHostDataLayout, ensureHostDirectories } from './host/data-dir.js';
import { executeDataDirMigration } from './host/data-dir-migration.js';

const sourceDir = process.argv[1];
const targetDir = process.argv[2];
const localConfigPath = process.argv[3];
const layout = resolveHostDataLayout({ explicitDataDir: sourceDir, testMode: true });
ensureHostDirectories(layout);
executeDataDirMigration({
  layout: { ...layout, source: 'test-isolated' },
  targetDir,
  localConfigPath,
  workspaceRoots: [layout.defaultWorkspaceDir],
  activeTaskCount: 0,
  walCheckpoint: () => ({ busy: 0, log: 0, checkpointed: 0 }),
  onAfterSealBeforeConfigSwitch: () => {
    process.stdout.write(JSON.stringify({ crashedPid: process.pid }) + '\\n');
    process.exit(24);
  },
});
`;

    // Case 4a: non-existent targetDir -> renamed copy + .migration.pending -> crash before config switch ->
    // direct open of uncommitted target rejected -> restart on source reclaims lock, rolls back target copy ->
    // retry migration to SAME targetDir4b succeeds with full SQLite state preserved.
    const { sourceDir: sourceDir4b, targetDir: targetDir4b } = createIsolatedDir('jsll-s06-pre-switch-crash-b-');
    const localConfig4b = path.join(root, 'local-config-4b.json');
    const seedRuntime4b = createTestHostRuntime({ kind: 'desktop', explicitDataDir: sourceDir4b });
    seedRuntime4b.saveNewSessionDraft('s06-crash-recovery-draft');
    seedRuntime4b.dispose();

    const crashPreResB = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', crashBeforeConfigScript, sourceDir4b, targetDir4b, localConfig4b],
      {
        cwd: compiledDir,
        encoding: 'utf8',
        timeout: 30_000,
        windowsHide: true,
        env: childEnv,
      },
    );
    expect(crashPreResB.status, crashPreResB.stderr).toBe(24);
    const lock4bPath = path.join(sourceDir4b, MIGRATION_LOCK_FILE_NAME);
    expect(fs.existsSync(localConfig4b)).toBe(false);
    expect(fs.existsSync(lock4bPath)).toBe(true);
    const rawLock4b = JSON.parse(fs.readFileSync(lock4bPath, 'utf8')) as {
      nonce: string;
      permanentReadOnly?: boolean;
    };
    expect(rawLock4b.permanentReadOnly).toBe(true);
    // Target directory ALREADY exists on disk with copied DB + verified .migration.pending
    expect(fs.existsSync(targetDir4b)).toBe(true);
    expect(fs.existsSync(path.join(targetDir4b, 'storage', 'jiushililu.db'))).toBe(true);
    const pending4b = readMigrationPendingMarker(targetDir4b);
    expect(pending4b).not.toBeNull();
    expect(pending4b?.migrationNonce).toBe(rawLock4b.nonce);
    expect(pending4b?.targetPreExisted).toBe(false);

    // Direct open of uncommitted targetDir4b must be rejected fail-closed
    expect(() =>
      createTestHostRuntime({
        kind: 'desktop',
        explicitDataDir: targetDir4b,
      }),
    ).toThrow(/未完成配置切换|迁移/);

    // Restarting on sourceDir4b reclaims pre-switch seal, rolls back uncommitted targetDir4b, and opens source cleanly
    const recoveredRuntime = trackRuntime(
      createTestHostRuntime({
        kind: 'desktop',
        explicitDataDir: sourceDir4b,
        localConfigPath: localConfig4b,
      }),
    );
    expect(fs.existsSync(lock4bPath)).toBe(false);
    expect(recoveredRuntime.layout.baseDataDir).toBe(path.resolve(sourceDir4b));

    if (process.platform === 'win32') {
      expect(fs.existsSync(targetDir4b)).toBe(false);
      // Retrying migration to the SAME targetDir4b must now preview canMigrate=true and succeed!
      const retryPreview = recoveredRuntime.previewDataDirMigration(targetDir4b);
      expect(retryPreview.canMigrate, retryPreview.blockedReasons.join('; ')).toBe(true);
      const retryResult = recoveredRuntime.migrateDataDir(targetDir4b);
      expect(retryResult.migrated).toBe(true);
      expect(fs.existsSync(path.join(targetDir4b, MIGRATION_PENDING_FILE_NAME))).toBe(false);
      expect(fs.existsSync(path.join(targetDir4b, 'storage', 'jiushililu.db'))).toBe(true);
      recoveredRuntime.dispose();

      const migratedRuntime = trackRuntime(
        createTestHostRuntime({
          kind: 'desktop',
          explicitDataDir: targetDir4b,
          localConfigPath: localConfig4b,
        }),
      );
      expect(migratedRuntime.getNewSessionDraft()).toBe('s06-crash-recovery-draft');
      migratedRuntime.dispose();
    } else {
      expect(fs.existsSync(targetDir4b)).toBe(true);
      expect(fs.existsSync(path.join(targetDir4b, 'storage', 'jiushililu.db'))).toBe(true);
      expect(fs.existsSync(path.join(targetDir4b, MIGRATION_PENDING_FILE_NAME))).toBe(true);
      expect(() => assertDataDirWritableForRuntime(targetDir4b, '启动宿主运行时')).toThrow(
        /尚未完成配置切换的迁移暂存目标副本/,
      );
      expect(recoveredRuntime.previewDataDirMigration(targetDir4b).canMigrate).toBe(false);
      recoveredRuntime.dispose();
    }

    // Case 4b: pre-existing empty targetDir -> crash before switch -> Win32 restores empty shell / POSIX fails closed preserving target & pending
    const { sourceDir: sourceDir4c, targetDir: targetDir4c } = createIsolatedDir('jsll-s06-pre-switch-empty-');
    const localConfig4c = path.join(root, 'local-config-4c.json');
    fs.mkdirSync(targetDir4c, { recursive: true });
    const seedRuntime4c = createTestHostRuntime({ kind: 'desktop', explicitDataDir: sourceDir4c });
    seedRuntime4c.dispose();

    const crashPreResC = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', crashBeforeConfigScript, sourceDir4c, targetDir4c, localConfig4c],
      {
        cwd: compiledDir,
        encoding: 'utf8',
        timeout: 30_000,
        windowsHide: true,
        env: childEnv,
      },
    );
    expect(crashPreResC.status, crashPreResC.stderr).toBe(24);
    expect(readMigrationPendingMarker(targetDir4c)?.targetPreExisted).toBe(true);

    const recoveredRuntimeC = trackRuntime(
      createTestHostRuntime({
        kind: 'desktop',
        explicitDataDir: sourceDir4c,
        localConfigPath: localConfig4c,
      }),
    );
    expect(fs.existsSync(targetDir4c)).toBe(true);
    if (process.platform === 'win32') {
      expect(fs.readdirSync(targetDir4c)).toEqual([]);
      expect(recoveredRuntimeC.previewDataDirMigration(targetDir4c).canMigrate).toBe(true);
      expect(recoveredRuntimeC.migrateDataDir(targetDir4c).migrated).toBe(true);
    } else {
      expect(fs.existsSync(path.join(targetDir4c, 'storage', 'jiushililu.db'))).toBe(true);
      expect(fs.existsSync(path.join(targetDir4c, MIGRATION_PENDING_FILE_NAME))).toBe(true);
      expect(() => assertDataDirWritableForRuntime(targetDir4c, '启动宿主运行时')).toThrow(
        /尚未完成配置切换的迁移暂存目标副本/,
      );
      expect(recoveredRuntimeC.previewDataDirMigration(targetDir4c).canMigrate).toBe(false);
    }
    recoveredRuntimeC.dispose();

    // Case 4c: mismatch/unowned target dir without matching v2 .migration.pending is NEVER deleted during lock recovery
    const { sourceDir: sourceDir4d, targetDir: targetDir4d } = createIsolatedDir('jsll-s06-unowned-target-');
    const layout4d = resolveHostDataLayout({ explicitDataDir: sourceDir4d, testMode: true });
    ensureHostDirectories(layout4d);
    fs.mkdirSync(targetDir4d, { recursive: true });
    fs.writeFileSync(path.join(targetDir4d, 'user-keep.txt'), 'precious-user-file', 'utf8');
    fs.writeFileSync(
      path.join(targetDir4d, MIGRATION_PENDING_FILE_NAME),
      JSON.stringify(
        {
          schemaVersion: 2,
          migrationNonce: 'wrong-nonce-must-not-delete',
          sourceDataDir: sourceDir4d,
          targetDataDir: targetDir4d,
          localConfigPath: path.join(root, 'local-config-4d.json'),
          previousConfigDataDir: null,
          targetPreExisted: false,
          targetDirIdentity: readKernelObjectIdentity(targetDir4d),
          pid: 999999,
          createdAt: new Date().toISOString(),
          files: [],
          directories: [],
        },
        null,
        2,
      ),
      'utf8',
    );
    fs.writeFileSync(
      path.join(sourceDir4d, MIGRATION_LOCK_FILE_NAME),
      JSON.stringify(
        {
          pid: 999999,
          nonce: 'lock-nonce-4d',
          acquiredAt: new Date().toISOString(),
          permanentReadOnly: true,
          targetDataDir: targetDir4d,
          targetDir: targetDir4d,
          localConfigPath: path.join(root, 'local-config-4d.json'),
          previousConfigDataDir: null,
        },
        null,
        2,
      ),
      'utf8',
    );
    const recoveredRuntimeD = trackRuntime(
      createTestHostRuntime({
        kind: 'desktop',
        explicitDataDir: sourceDir4d,
      }),
    );
    expect(fs.readFileSync(path.join(targetDir4d, 'user-keep.txt'), 'utf8')).toBe('precious-user-file');
    // Unowned non-empty target dir still blocks accidental overwrite
    expect(recoveredRuntimeD.previewDataDirMigration(targetDir4d).canMigrate).toBe(false);
    recoveredRuntimeD.dispose();

    // Case 4d: post-crash user additions & modifications in targetDir MUST be preserved during manifest-scoped rollback
    const { sourceDir: sourceDir4e, targetDir: targetDir4e } = createIsolatedDir('jsll-s06-preserve-user-delta-');
    const localConfig4e = path.join(root, 'local-config-4e.json');
    const seedRuntime4e = createTestHostRuntime({ kind: 'desktop', explicitDataDir: sourceDir4e });
    seedRuntime4e.saveNewSessionDraft('s06-preserve-delta');
    seedRuntime4e.dispose();
    fs.mkdirSync(path.join(sourceDir4e, 'default-workspace'), { recursive: true });
    fs.writeFileSync(path.join(sourceDir4e, 'default-workspace', 'migrated-note.txt'), 'original-note-v1', 'utf8');

    const crashPreResE = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', crashBeforeConfigScript, sourceDir4e, targetDir4e, localConfig4e],
      {
        cwd: compiledDir,
        encoding: 'utf8',
        timeout: 30_000,
        windowsHide: true,
        env: childEnv,
      },
    );
    expect(crashPreResE.status, crashPreResE.stderr).toBe(24);
    const pending4e = readMigrationPendingMarker(targetDir4e);
    expect(pending4e).not.toBeNull();
    expect(pending4e?.schemaVersion).toBe(2);
    expect(pending4e?.files.some((f) => f.relativePath === 'storage/jiushililu.db')).toBe(true);
    expect(pending4e?.files.some((f) => f.relativePath === 'default-workspace/migrated-note.txt')).toBe(true);
    expect(pending4e?.directories.some((d) => d.relativePath === 'storage')).toBe(true);

    // Simulate user activity inside targetDir after pre-switch crash:
    // 1) new user file at root & in subdir, 2) new user empty folder, 3) post-crash modification to migrated note
    fs.writeFileSync(path.join(targetDir4e, 'user-added-after-crash.txt'), 'post-crash-user-data', 'utf8');
    fs.mkdirSync(path.join(targetDir4e, 'storage'), { recursive: true });
    fs.writeFileSync(path.join(targetDir4e, 'storage', 'user-note.txt'), 'keep-inside-storage', 'utf8');
    fs.mkdirSync(path.join(targetDir4e, 'user-empty-folder'), { recursive: true });
    fs.writeFileSync(
      path.join(targetDir4e, 'default-workspace', 'migrated-note.txt'),
      'modified-by-user-after-crash',
      'utf8',
    );

    const recoveredRuntimeE = trackRuntime(
      createTestHostRuntime({
        kind: 'desktop',
        explicitDataDir: sourceDir4e,
        localConfigPath: localConfig4e,
      }),
    );
    expect(fs.existsSync(path.join(sourceDir4e, MIGRATION_LOCK_FILE_NAME))).toBe(false);
    // Win32 cleans unmodified migrated artifacts while partial rollback retains .migration.pending;
    // POSIX fails closed preserving both migrated DB and .migration.pending.
    if (process.platform === 'win32') {
      expect(fs.existsSync(path.join(targetDir4e, 'storage', 'jiushililu.db'))).toBe(false);
    } else {
      expect(fs.existsSync(path.join(targetDir4e, 'storage', 'jiushililu.db'))).toBe(true);
    }
    expect(fs.existsSync(path.join(targetDir4e, MIGRATION_PENDING_FILE_NAME))).toBe(true);
    // Post-crash user additions & modified files survive intact
    expect(fs.readFileSync(path.join(targetDir4e, 'user-added-after-crash.txt'), 'utf8')).toBe('post-crash-user-data');
    expect(fs.readFileSync(path.join(targetDir4e, 'storage', 'user-note.txt'), 'utf8')).toBe('keep-inside-storage');
    expect(fs.existsSync(path.join(targetDir4e, 'user-empty-folder'))).toBe(true);
    expect(fs.readFileSync(path.join(targetDir4e, 'default-workspace', 'migrated-note.txt'), 'utf8')).toBe(
      'modified-by-user-after-crash',
    );
    // Partial rollback leaves targetDir4e strictly write-blocked via retained .migration.pending
    expect(() => assertDataDirWritableForRuntime(targetDir4e, '启动宿主运行时')).toThrow(
      /尚未完成配置切换的迁移暂存目标副本/,
    );
    // Retrying migration into targetDir4e still refuses to overwrite preserved user content
    expect(recoveredRuntimeE.previewDataDirMigration(targetDir4e).canMigrate).toBe(false);
    recoveredRuntimeE.dispose();
    fs.writeFileSync(path.join(targetDir4e, TEST_DIR_MARKER_FILE), 'isolated-test-storage\n', 'utf8');
    expect(() =>
      createTestHostRuntime({
        kind: 'desktop',
        explicitDataDir: targetDir4e,
        localConfigPath: localConfig4e,
      }),
    ).toThrow(/尚未完成配置切换的迁移暂存目标副本/);

    // Case 4e: inspectMigrationPendingMarker & assertDataDirWritableForRuntime distinguish missing vs invalid (fail-closed)
    const { sourceDir: cleanDir4f } = createIsolatedDir('jsll-s06-pending-status-');
    expect(inspectMigrationPendingMarker(cleanDir4f)).toEqual({ status: 'missing' });

    const { sourceDir: corruptJsonDir } = createIsolatedDir('jsll-s06-pending-corrupt-');
    fs.writeFileSync(path.join(corruptJsonDir, MIGRATION_PENDING_FILE_NAME), '{corrupt-json', 'utf8');
    expect(inspectMigrationPendingMarker(corruptJsonDir).status).toBe('invalid');
    expect(() =>
      createTestHostRuntime({ kind: 'desktop', explicitDataDir: corruptJsonDir }),
    ).toThrow(/标记异常|fail-closed/);

    const { sourceDir: invalidSchemaDir } = createIsolatedDir('jsll-s06-pending-schema-');
    fs.writeFileSync(
      path.join(invalidSchemaDir, MIGRATION_PENDING_FILE_NAME),
      JSON.stringify({ schemaVersion: 2, migrationNonce: 'n1', files: 'bad' }),
      'utf8',
    );
    expect(inspectMigrationPendingMarker(invalidSchemaDir).status).toBe('invalid');
    expect(() =>
      createTestHostRuntime({ kind: 'desktop', explicitDataDir: invalidSchemaDir }),
    ).toThrow(/标记异常|fail-closed/);

    const { sourceDir: dirSquattedPending } = createIsolatedDir('jsll-s06-pending-dir-');
    fs.mkdirSync(path.join(dirSquattedPending, MIGRATION_PENDING_FILE_NAME), { recursive: true });
    expect(inspectMigrationPendingMarker(dirSquattedPending).status).toBe('invalid');
    expect(() =>
      createTestHostRuntime({ kind: 'desktop', explicitDataDir: dirSquattedPending }),
    ).toThrow(/标记异常|fail-closed/);
  }, 120_000);


  test('S06 handle-bound rollback: preserves swapped file/dir identities, open handles, swapped roots, and rejects v1 markers', () => {
    runHandleBoundRollback(compiledDir);
  }, 120_000);

  test('S06 handle-bound rollback: preserves untracked residue, guards quarantine and restores empty shells', async () => {
    await runQuarantineRollback(compiledDir);
  }, 120_000);


  test('S06 migration pin & commit-bound rollback: locks parent/target across commit and catch rollback, blocks POSIX pre-mkdir/boundary escapes', async () => {
    const root = await runMigrationParentAndTargetPins();
    await runMigrationWorkspaceAndWriterPins(root);
    await runMigrationCommitAndRecovery(root);
  }, 120_000);
});
