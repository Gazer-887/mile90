import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, vi } from 'vitest';
import { TEST_DIR_MARKER_FILE } from '../../src/core/paths.js';
import { createTestHostRuntime } from '../../src/host/app-runtime.js';
import {
  MIGRATION_CLEANUP_QUARANTINE_PREFIX, MIGRATION_COMMITTED_FILE_NAME,
  MIGRATION_LOCK_FILE_NAME, MIGRATION_PENDING_FILE_NAME, assertDataDirWritableForRuntime,
  inspectMigrationPendingMarker, readKernelObjectIdentity, readMigrationPendingMarker,
  resolveHostDataLayout, rollbackOwnedMigrationTargetByPendingManifest,
} from '../../src/host/data-dir.js';
import { executeDataDirMigration } from '../../src/host/data-dir-migration.js';
import {
  tempRoots, retryOnWinBusy, createIsolatedDir, trackRuntime,
} from './plan18-migration-harness.js';

function rollbackFixture() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-s06-handle-'));
    tempRoots.push(root);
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
    process.exit(24);
  },
});
`;

    return { root, childEnv, crashBeforeConfigScript };
}

export function runHandleBoundRollback(compiledDir: string) {
    const { root, childEnv, crashBeforeConfigScript } = rollbackFixture();
    // Case 4f + 4g + 4h: swapped empty subdir identity, identical-bytes file swapped inode, and open write handle
    const { sourceDir: sourceA, targetDir: targetA } = createIsolatedDir('jsll-s06-handle-a-');
    const localCfgA = path.join(root, 'local-cfg-a.json');
    const seedA = createTestHostRuntime({ kind: 'desktop', explicitDataDir: sourceA });
    seedA.saveNewSessionDraft('s06-handle-draft');
    seedA.dispose();
    const wsDirSrc = path.join(sourceA, 'default-workspace');
    const swapSubSrc = path.join(wsDirSrc, 'swap-empty-dir');
    fs.mkdirSync(swapSubSrc, { recursive: true });
    fs.writeFileSync(path.join(swapSubSrc, 'seed.txt'), 'seed-to-remove', 'utf8');
    fs.writeFileSync(path.join(wsDirSrc, 'same-bytes.txt'), 'identical-payload-v1', 'utf8');
    fs.writeFileSync(path.join(wsDirSrc, 'held-open.txt'), 'locked-by-external-writer', 'utf8');

    const crashA = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', crashBeforeConfigScript, sourceA, targetA, localCfgA],
      { cwd: compiledDir, encoding: 'utf8', timeout: 30_000, windowsHide: true, env: childEnv },
    );
    expect(crashA.status, crashA.stderr).toBe(24);
    const pendingA = readMigrationPendingMarker(targetA);
    expect(pendingA).not.toBeNull();

    // 4f: replace empty dir in targetA at same relative path with brand-new kernel identity
    const targetSub = path.join(targetA, 'default-workspace', 'swap-empty-dir');
    fs.rmSync(targetSub, { recursive: true, force: true });
    fs.mkdirSync(targetSub, { recursive: true });
    const origDirEntry = pendingA!.directories.find((d) => d.relativePath === 'default-workspace/swap-empty-dir');
    expect(origDirEntry).toBeDefined();
    expect(readKernelObjectIdentity(targetSub).ino).not.toBe(origDirEntry!.ino);

    // 4g: replace file with EXACT same bytes at same relative path (new inode) -> must NOT delete
    const targetSameBytes = path.join(targetA, 'default-workspace', 'same-bytes.txt');
    const origFileEntry = pendingA!.files.find((f) => f.relativePath === 'default-workspace/same-bytes.txt');
    expect(origFileEntry).toBeDefined();
    fs.unlinkSync(targetSameBytes);
    // Recreate with slightly different name then rename so NTFS assigns a fresh file index
    const helperTmp = path.join(targetA, 'default-workspace', 'same-bytes-new.tmp');
    fs.writeFileSync(helperTmp, 'identical-payload-v1', 'utf8');
    fs.renameSync(helperTmp, targetSameBytes);
    expect(readKernelObjectIdentity(targetSameBytes).ino).not.toBe(origFileEntry!.ino);

    // 4h: hold an active write file descriptor during recovery (Windows exclusive dwShareMode=0 must back off)
    const targetHeld = path.join(targetA, 'default-workspace', 'held-open.txt');
    const heldFd = fs.openSync(targetHeld, 'r+');
    try {
      const recoveredA = trackRuntime(
        createTestHostRuntime({
          kind: 'desktop',
          explicitDataDir: sourceA,
          localConfigPath: localCfgA,
        }),
      );
      recoveredA.dispose();
    } finally {
      fs.closeSync(heldFd);
    }
    expect(fs.existsSync(targetSub)).toBe(true);
    expect(fs.readFileSync(targetSameBytes, 'utf8')).toBe('identical-payload-v1');
    if (process.platform === 'win32') {
      expect(fs.readFileSync(targetHeld, 'utf8')).toBe('locked-by-external-writer');
      // Unmodified migrated DB was cleaned up, while partial rollback retains .migration.pending write-block
      expect(fs.existsSync(path.join(targetA, 'storage', 'jiushililu.db'))).toBe(false);
    } else {
      expect(fs.existsSync(path.join(targetA, 'storage', 'jiushililu.db'))).toBe(true);
    }
    expect(fs.existsSync(path.join(targetA, MIGRATION_PENDING_FILE_NAME))).toBe(true);
    expect(() => assertDataDirWritableForRuntime(targetA, '启动宿主运行时')).toThrow(
      /尚未完成配置切换的迁移暂存目标副本/,
    );
    fs.writeFileSync(path.join(targetA, TEST_DIR_MARKER_FILE), 'isolated-test-storage\n', 'utf8');
    expect(() =>
      createTestHostRuntime({
        kind: 'desktop',
        explicitDataDir: targetA,
        localConfigPath: localCfgA,
      }),
    ).toThrow(/尚未完成配置切换的迁移暂存目标副本/);

    // Case 4i: target root directory swapped after crash -> abort rollback and preserve everything
    const { sourceDir: sourceB, targetDir: targetB } = createIsolatedDir('jsll-s06-handle-b-');
    const localCfgB = path.join(root, 'local-cfg-b.json');
    const seedB = createTestHostRuntime({ kind: 'desktop', explicitDataDir: sourceB });
    seedB.saveNewSessionDraft('s06-root-swap');
    seedB.dispose();
    const crashB = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', crashBeforeConfigScript, sourceB, targetB, localCfgB],
      { cwd: compiledDir, encoding: 'utf8', timeout: 30_000, windowsHide: true, env: childEnv },
    );
    expect(crashB.status, crashB.stderr).toBe(24);
    const rawPendingBytes = fs.readFileSync(path.join(targetB, MIGRATION_PENDING_FILE_NAME));
    const renamedOrig = `${targetB}-orig`;
    retryOnWinBusy(() => {
      fs.renameSync(targetB, renamedOrig);
    });
    fs.mkdirSync(targetB, { recursive: true });
    fs.writeFileSync(path.join(targetB, MIGRATION_PENDING_FILE_NAME), rawPendingBytes);
    fs.writeFileSync(path.join(targetB, 'keep-swapped-root.txt'), 'do-not-touch', 'utf8');

    const recoveredB = trackRuntime(
      createTestHostRuntime({
        kind: 'desktop',
        explicitDataDir: sourceB,
        localConfigPath: localCfgB,
      }),
    );
    recoveredB.dispose();
    expect(fs.readFileSync(path.join(targetB, 'keep-swapped-root.txt'), 'utf8')).toBe('do-not-touch');
    expect(fs.existsSync(path.join(targetB, MIGRATION_PENDING_FILE_NAME))).toBe(true);

    // Case 4j: legacy v1 .migration.pending (missing kernel identity) is fail-closed rejected
    const { sourceDir: legacyV1Dir } = createIsolatedDir('jsll-s06-v1-reject-');
    fs.writeFileSync(
      path.join(legacyV1Dir, MIGRATION_PENDING_FILE_NAME),
      JSON.stringify(
        {
          schemaVersion: 1,
          migrationNonce: 'old-v1-nonce',
          sourceDataDir: sourceB,
          targetDataDir: legacyV1Dir,
          localConfigPath: localCfgB,
          previousConfigDataDir: null,
          targetPreExisted: false,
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
    expect(inspectMigrationPendingMarker(legacyV1Dir).status).toBe('invalid');
    expect(() =>
      createTestHostRuntime({ kind: 'desktop', explicitDataDir: legacyV1Dir }),
    ).toThrow(/标记异常|schemaVersion|fail-closed/);

    // Case 4k: locked target main DB (storage/jiushililu.db) is preserved and retains .migration.pending so target stays blocked even after lock release
    const { sourceDir: sourceC, targetDir: targetC } = createIsolatedDir('jsll-s06-locked-db-');
    const localCfgC = path.join(root, 'local-cfg-c.json');
    const seedC = createTestHostRuntime({ kind: 'desktop', explicitDataDir: sourceC });
    seedC.saveNewSessionDraft('s06-locked-db-source');
    seedC.dispose();
    const crashC = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', crashBeforeConfigScript, sourceC, targetC, localCfgC],
      { cwd: compiledDir, encoding: 'utf8', timeout: 30_000, windowsHide: true, env: childEnv },
    );
    expect(crashC.status, crashC.stderr).toBe(24);
    const targetDbC = path.join(targetC, 'storage', 'jiushililu.db');
    expect(fs.existsSync(targetDbC)).toBe(true);
    expect(fs.existsSync(path.join(targetC, MIGRATION_PENDING_FILE_NAME))).toBe(true);

    const dbFd = fs.openSync(targetDbC, 'r+');
    try {
      const recoveredC = trackRuntime(
        createTestHostRuntime({
          kind: 'desktop',
          explicitDataDir: sourceC,
          localConfigPath: localCfgC,
        }),
      );
      recoveredC.saveNewSessionDraft('source-alive-while-target-db-locked');
      expect(recoveredC.getNewSessionDraft()).toBe('source-alive-while-target-db-locked');
      recoveredC.dispose();
    } finally {
      fs.closeSync(dbFd);
    }
    if (process.platform === 'win32') {
      expect(fs.existsSync(targetDbC)).toBe(true);
      expect(fs.existsSync(path.join(targetC, MIGRATION_PENDING_FILE_NAME))).toBe(true);
      expect(() => assertDataDirWritableForRuntime(targetC, '启动宿主运行时')).toThrow(
        /尚未完成配置切换的迁移暂存目标副本/,
      );
      fs.writeFileSync(path.join(targetC, TEST_DIR_MARKER_FILE), 'isolated-test-storage\n', 'utf8');
      expect(() =>
        createTestHostRuntime({
          kind: 'desktop',
          explicitDataDir: targetC,
          localConfigPath: localCfgC,
        }),
      ).toThrow(/尚未完成配置切换的迁移暂存目标副本/);
    }

    // Case 4l-1: replacing .migration.pending (content + inode) between authorization and execute aborts rollback and preserves replacement
    const { sourceDir: sourceD, targetDir: targetD } = createIsolatedDir('jsll-s06-pending-swap-content-');
    const localCfgD = path.join(root, 'local-cfg-d.json');
    const seedD = createTestHostRuntime({ kind: 'desktop', explicitDataDir: sourceD });
    seedD.saveNewSessionDraft('s06-pending-swap-d');
    seedD.dispose();
    const crashD = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', crashBeforeConfigScript, sourceD, targetD, localCfgD],
      { cwd: compiledDir, encoding: 'utf8', timeout: 30_000, windowsHide: true, env: childEnv },
    );
    expect(crashD.status, crashD.stderr).toBe(24);
    const pendingD = readMigrationPendingMarker(targetD)!;
    expect(pendingD).not.toBeNull();
    rollbackOwnedMigrationTargetByPendingManifest({
      sourceDataDir: sourceD,
      targetDataDir: targetD,
      expectedNonce: pendingD.migrationNonce,
      localConfigPath: localCfgD,
      onAfterPendingAuthorizedBeforeExecute: () => {
        const pendingFile = path.join(targetD, MIGRATION_PENDING_FILE_NAME);
        const swapTmp = path.join(targetD, '.migration.pending.swap-tmp');
        fs.writeFileSync(
          swapTmp,
          JSON.stringify({ schemaVersion: 2, migrationNonce: 'replacement-marker-do-not-delete' }),
          'utf8',
        );
        retryOnWinBusy(() => fs.unlinkSync(pendingFile));
        fs.renameSync(swapTmp, pendingFile);
      },
    });
    expect(fs.existsSync(path.join(targetD, 'storage', 'jiushililu.db'))).toBe(true);
    expect(fs.readFileSync(path.join(targetD, MIGRATION_PENDING_FILE_NAME), 'utf8')).toContain(
      'replacement-marker-do-not-delete',
    );

    // Case 4l-2: replacing .migration.pending with identical bytes on a brand-new inode aborts rollback and preserves target & new inode
    const { sourceDir: sourceE, targetDir: targetE } = createIsolatedDir('jsll-s06-pending-swap-inode-');
    const localCfgE = path.join(root, 'local-cfg-e.json');
    const seedE = createTestHostRuntime({ kind: 'desktop', explicitDataDir: sourceE });
    seedE.saveNewSessionDraft('s06-pending-swap-e');
    seedE.dispose();
    const crashE = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', crashBeforeConfigScript, sourceE, targetE, localCfgE],
      { cwd: compiledDir, encoding: 'utf8', timeout: 30_000, windowsHide: true, env: childEnv },
    );
    expect(crashE.status, crashE.stderr).toBe(24);
    const pendingPathE = path.join(targetE, MIGRATION_PENDING_FILE_NAME);
    const pendingE = readMigrationPendingMarker(targetE)!;
    expect(pendingE).not.toBeNull();
    const rawPendingE = fs.readFileSync(pendingPathE);
    const origPendingIno = readKernelObjectIdentity(pendingPathE).ino;
    let swappedPendingIno = '';
    rollbackOwnedMigrationTargetByPendingManifest({
      sourceDataDir: sourceE,
      targetDataDir: targetE,
      expectedNonce: pendingE.migrationNonce,
      localConfigPath: localCfgE,
      onAfterPendingAuthorizedBeforeExecute: () => {
        const swapTmp = path.join(targetE, `.migration.pending.same-bytes-${Date.now()}`);
        fs.writeFileSync(swapTmp, rawPendingE);
        expect(readKernelObjectIdentity(swapTmp).ino).not.toBe(origPendingIno);
        retryOnWinBusy(() => fs.unlinkSync(pendingPathE));
        fs.renameSync(swapTmp, pendingPathE);
        swappedPendingIno = readKernelObjectIdentity(pendingPathE).ino;
      },
    });
    expect(swappedPendingIno).not.toBe('');
    expect(swappedPendingIno).not.toBe(origPendingIno);
    expect(fs.existsSync(path.join(targetE, 'storage', 'jiushililu.db'))).toBe(true);
    expect(fs.existsSync(pendingPathE)).toBe(true);
    expect(readKernelObjectIdentity(pendingPathE).ino).toBe(swappedPendingIno);

    // Case 4l-3: in-place 1-byte SHA-256 tamper of .migration.pending (same dev/ino/size/path) must abort rollback and preserve tampered marker & target DB
    const { sourceDir: sourceF, targetDir: targetF } = createIsolatedDir('jsll-s06-pending-same-id-sha-');
    const localCfgF = path.join(root, 'local-cfg-f.json');
    const seedF = createTestHostRuntime({ kind: 'desktop', explicitDataDir: sourceF });
    seedF.saveNewSessionDraft('s06-pending-sha-f');
    seedF.dispose();
    const crashF = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', crashBeforeConfigScript, sourceF, targetF, localCfgF],
      { cwd: compiledDir, encoding: 'utf8', timeout: 30_000, windowsHide: true, env: childEnv },
    );
    expect(crashF.status, crashF.stderr).toBe(24);
    const pendingPathF = path.join(targetF, MIGRATION_PENDING_FILE_NAME);
    const pendingF = readMigrationPendingMarker(targetF)!;
    expect(pendingF).not.toBeNull();
    const rawBufF = fs.readFileSync(pendingPathF);
    const nonceOffset = rawBufF.indexOf(pendingF.migrationNonce, 0, 'utf8');
    expect(nonceOffset).toBeGreaterThan(-1);
    const tamperedBufF = Buffer.from(rawBufF);
    tamperedBufF[nonceOffset] = tamperedBufF[nonceOffset] === 0x30 ? 0x31 : 0x30;
    const origIdentityF = readKernelObjectIdentity(pendingPathF);
    const origSizeF = rawBufF.length;
    rollbackOwnedMigrationTargetByPendingManifest({
      sourceDataDir: sourceF,
      targetDataDir: targetF,
      expectedNonce: pendingF.migrationNonce,
      localConfigPath: localCfgF,
      onAfterPendingAuthorizedBeforeExecute: () => {
        const modFd = retryOnWinBusy(() => fs.openSync(pendingPathF, 'r+'));
        try {
          fs.writeSync(modFd, tamperedBufF, 0, tamperedBufF.length, 0);
          fs.fsyncSync(modFd);
        } finally {
          fs.closeSync(modFd);
        }
        const afterIdentityF = readKernelObjectIdentity(pendingPathF);
        expect(afterIdentityF.dev).toBe(origIdentityF.dev);
        expect(afterIdentityF.ino).toBe(origIdentityF.ino);
        expect(fs.statSync(pendingPathF).size).toBe(origSizeF);
      },
    });
    expect(fs.existsSync(path.join(targetF, 'storage', 'jiushililu.db'))).toBe(true);
    expect(fs.existsSync(pendingPathF)).toBe(true);
    expect(fs.readFileSync(pendingPathF).equals(tamperedBufF)).toBe(true);

}

export async function runQuarantineRollback(compiledDir: string) {
    const { root, childEnv, crashBeforeConfigScript } = rollbackFixture();
    // Case 4m-1: root-only untracked residue (all manifest files/dirs clean, non-preexisting target) MUST retain .migration.pending & keep target write-blocked
    const { sourceDir: sourceG, targetDir: targetG } = createIsolatedDir('jsll-s06-root-residue-new-');
    const localCfgG = path.join(root, 'local-cfg-g.json');
    const seedG = createTestHostRuntime({ kind: 'desktop', explicitDataDir: sourceG });
    seedG.saveNewSessionDraft('s06-root-residue-g');
    seedG.dispose();
    const crashG = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', crashBeforeConfigScript, sourceG, targetG, localCfgG],
      { cwd: compiledDir, encoding: 'utf8', timeout: 30_000, windowsHide: true, env: childEnv },
    );
    expect(crashG.status, crashG.stderr).toBe(24);
    fs.writeFileSync(path.join(targetG, 'root-only-user-note.txt'), 'root-user-file', 'utf8');
    fs.mkdirSync(path.join(targetG, 'root-only-extra-dir'), { recursive: true });
    const recoveredG = trackRuntime(
      createTestHostRuntime({
        kind: 'desktop',
        explicitDataDir: sourceG,
        localConfigPath: localCfgG,
      }),
    );
    expect(recoveredG.getNewSessionDraft()).toBe('s06-root-residue-g');
    recoveredG.dispose();
    if (process.platform === 'win32') {
      expect(fs.existsSync(path.join(targetG, 'storage', 'jiushililu.db'))).toBe(false);
    } else {
      expect(fs.existsSync(path.join(targetG, 'storage', 'jiushililu.db'))).toBe(true);
    }
    expect(fs.readFileSync(path.join(targetG, 'root-only-user-note.txt'), 'utf8')).toBe('root-user-file');
    expect(fs.existsSync(path.join(targetG, 'root-only-extra-dir'))).toBe(true);
    expect(fs.existsSync(path.join(targetG, MIGRATION_PENDING_FILE_NAME))).toBe(true);
    expect(() => assertDataDirWritableForRuntime(targetG, '启动宿主运行时')).toThrow(
      /尚未完成配置切换的迁移暂存目标副本/,
    );
    fs.writeFileSync(path.join(targetG, TEST_DIR_MARKER_FILE), 'isolated-test-storage\n', 'utf8');
    expect(() =>
      createTestHostRuntime({
        kind: 'desktop',
        explicitDataDir: targetG,
        localConfigPath: localCfgG,
      }),
    ).toThrow(/尚未完成配置切换的迁移暂存目标副本/);

    // Case 4m-2: root-only untracked residue in pre-existing empty target shell MUST also retain .migration.pending & block target
    const { sourceDir: sourceH, targetDir: targetH } = createIsolatedDir('jsll-s06-root-residue-shell-');
    const localCfgH = path.join(root, 'local-cfg-h.json');
    fs.mkdirSync(targetH, { recursive: true });
    const seedH = createTestHostRuntime({ kind: 'desktop', explicitDataDir: sourceH });
    seedH.saveNewSessionDraft('s06-root-residue-h');
    seedH.dispose();
    const crashH = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', crashBeforeConfigScript, sourceH, targetH, localCfgH],
      { cwd: compiledDir, encoding: 'utf8', timeout: 30_000, windowsHide: true, env: childEnv },
    );
    expect(crashH.status, crashH.stderr).toBe(24);
    expect(readMigrationPendingMarker(targetH)?.targetPreExisted).toBe(true);
    fs.writeFileSync(path.join(targetH, 'root-only-shell-note.txt'), 'shell-user-file', 'utf8');
    const recoveredH = trackRuntime(
      createTestHostRuntime({
        kind: 'desktop',
        explicitDataDir: sourceH,
        localConfigPath: localCfgH,
      }),
    );
    expect(recoveredH.getNewSessionDraft()).toBe('s06-root-residue-h');
    recoveredH.dispose();
    if (process.platform === 'win32') {
      expect(fs.existsSync(path.join(targetH, 'storage', 'jiushililu.db'))).toBe(false);
    } else {
      expect(fs.existsSync(path.join(targetH, 'storage', 'jiushililu.db'))).toBe(true);
    }
    expect(fs.readFileSync(path.join(targetH, 'root-only-shell-note.txt'), 'utf8')).toBe('shell-user-file');
    expect(fs.existsSync(path.join(targetH, MIGRATION_PENDING_FILE_NAME))).toBe(true);
    expect(() => assertDataDirWritableForRuntime(targetH, '启动宿主运行时')).toThrow(
      /尚未完成配置切换的迁移暂存目标副本/,
    );
    fs.writeFileSync(path.join(targetH, TEST_DIR_MARKER_FILE), 'isolated-test-storage\n', 'utf8');
    expect(() =>
      createTestHostRuntime({
        kind: 'desktop',
        explicitDataDir: targetH,
        localConfigPath: localCfgH,
      }),
    ).toThrow(/尚未完成配置切换的迁移暂存目标副本/);

    // Case 4n: Phase 2 quarantine rename blocked by external directory handle (cwd: targetI) MUST fail closed & keep .migration.pending
    const { sourceDir: sourceI, targetDir: targetI } = createIsolatedDir('jsll-s06-quarantine-lock-');
    const localCfgI = path.join(root, 'local-cfg-i.json');
    const seedI = createTestHostRuntime({ kind: 'desktop', explicitDataDir: sourceI });
    seedI.saveNewSessionDraft('s06-quarantine-lock-i');
    seedI.dispose();
    const crashI = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', crashBeforeConfigScript, sourceI, targetI, localCfgI],
      { cwd: compiledDir, encoding: 'utf8', timeout: 30_000, windowsHide: true, env: childEnv },
    );
    expect(crashI.status, crashI.stderr).toBe(24);
    expect(fs.existsSync(path.join(targetI, MIGRATION_PENDING_FILE_NAME))).toBe(true);

    const holder = spawn(
      process.execPath,
      ['-e', "process.stdout.write('READY\\n'); setInterval(() => {}, 60000);"],
      {
        cwd: targetI,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    const holderExited = new Promise<void>((resolve) => {
      holder.once('exit', () => resolve());
    });
    try {
      await new Promise<void>((resolve, reject) => {
        let out = '';
        let errOut = '';
        const timer = setTimeout(() => {
          reject(new Error(`Timed out waiting for cwd holder READY (out=${out}, err=${errOut})`));
        }, 15_000);
        holder.stdout.on('data', (chunk: Buffer) => {
          out += chunk.toString('utf8');
          if (out.includes('READY')) {
            clearTimeout(timer);
            resolve();
          }
        });
        holder.stderr.on('data', (chunk: Buffer) => {
          errOut += chunk.toString('utf8');
        });
        holder.once('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
        holder.once('exit', (code) => {
          if (!out.includes('READY')) {
            clearTimeout(timer);
            reject(new Error(`Holder exited early (code=${code}, err=${errOut})`));
          }
        });
      });

      const recoveredI = trackRuntime(
        createTestHostRuntime({
          kind: 'desktop',
          explicitDataDir: sourceI,
          localConfigPath: localCfgI,
        }),
      );
      expect(recoveredI.getNewSessionDraft()).toBe('s06-quarantine-lock-i');
      recoveredI.dispose();
      if (process.platform === 'win32') {
        expect(fs.existsSync(path.join(targetI, 'storage', 'jiushililu.db'))).toBe(false);
      } else {
        expect(fs.existsSync(path.join(targetI, 'storage', 'jiushililu.db'))).toBe(true);
      }
      expect(fs.existsSync(path.join(targetI, MIGRATION_PENDING_FILE_NAME))).toBe(true);
      expect(() => assertDataDirWritableForRuntime(targetI, '启动宿主运行时')).toThrow(
        /尚未完成配置切换的迁移暂存目标副本/,
      );
      fs.writeFileSync(path.join(targetI, TEST_DIR_MARKER_FILE), 'isolated-test-storage\n', 'utf8');
      expect(() =>
        createTestHostRuntime({
          kind: 'desktop',
          explicitDataDir: targetI,
          localConfigPath: localCfgI,
        }),
      ).toThrow(/尚未完成配置切换的迁移暂存目标副本/);
    } finally {
      if (holder.exitCode === null && holder.signalCode === null) {
        holder.kill();
      }
      await Promise.race([
        holderExited,
        new Promise<void>((resolve) => setTimeout(resolve, 5_000)),
      ]);
    }

    if (process.platform === 'win32') {
      // Case 4o-1: post-quarantine .migration.pending missing before Phase 2 re-open MUST leave isolated & never move unguarded dir back
      const { sourceDir: sourceJ1, targetDir: targetJ1 } = createIsolatedDir('jsll-s06-postq-openfail-');
      const localCfgJ1 = path.join(root, 'local-cfg-j1.json');
      const seedJ1 = createTestHostRuntime({ kind: 'desktop', explicitDataDir: sourceJ1 });
      seedJ1.saveNewSessionDraft('s06-post-quarantine-j1');
      seedJ1.dispose();
      const crashJ1 = spawnSync(
        process.execPath,
        ['--input-type=module', '-e', crashBeforeConfigScript, sourceJ1, targetJ1, localCfgJ1],
        { cwd: compiledDir, encoding: 'utf8', timeout: 30_000, windowsHide: true, env: childEnv },
      );
      expect(crashJ1.status, crashJ1.stderr).toBe(24);
      const pendingJ1 = readMigrationPendingMarker(targetJ1)!;
      expect(pendingJ1).not.toBeNull();
      rollbackOwnedMigrationTargetByPendingManifest({
        sourceDataDir: sourceJ1,
        targetDataDir: targetJ1,
        expectedNonce: pendingJ1.migrationNonce,
        localConfigPath: localCfgJ1,
        testPostQuarantineFault: 'delete_pending_before_phase2_open',
      });
      expect(fs.existsSync(targetJ1)).toBe(false);
      const parentJ1 = path.dirname(targetJ1);
      const qDirsJ1 = fs.readdirSync(parentJ1).filter((name) => name.startsWith('.jsll-mig-cleanup-'));
      expect(qDirsJ1).toHaveLength(1);
      const quarantineDirJ1 = path.join(parentJ1, qDirsJ1[0]);
      expect(fs.existsSync(path.join(quarantineDirJ1, MIGRATION_PENDING_FILE_NAME))).toBe(true);
      expect(readMigrationPendingMarker(quarantineDirJ1)?.migrationNonce).toBe(pendingJ1.migrationNonce);
      expect(() => assertDataDirWritableForRuntime(quarantineDirJ1, '启动宿主运行时')).toThrow(
        /迁移回滚隔离暂存区|尚未完成配置切换的迁移暂存目标副本/,
      );
      const recoveredJ1 = trackRuntime(
        createTestHostRuntime({
          kind: 'desktop',
          explicitDataDir: sourceJ1,
          localConfigPath: localCfgJ1,
        }),
      );
      expect(recoveredJ1.getNewSessionDraft()).toBe('s06-post-quarantine-j1');
      recoveredJ1.dispose();

      // Case 4o-2: restoreEmptyShell=true post-delete residue + blocked pending restore MUST NOT move unguarded dir back or recreate empty shell
      const { sourceDir: sourceJ2, targetDir: targetJ2 } = createIsolatedDir('jsll-s06-postq-restorefail-');
      const localCfgJ2 = path.join(root, 'local-cfg-j2.json');
      fs.mkdirSync(targetJ2, { recursive: true });
      const seedJ2 = createTestHostRuntime({ kind: 'desktop', explicitDataDir: sourceJ2 });
      seedJ2.saveNewSessionDraft('s06-post-quarantine-j2');
      seedJ2.dispose();
      const crashJ2 = spawnSync(
        process.execPath,
        ['--input-type=module', '-e', crashBeforeConfigScript, sourceJ2, targetJ2, localCfgJ2],
        { cwd: compiledDir, encoding: 'utf8', timeout: 30_000, windowsHide: true, env: childEnv },
      );
      expect(crashJ2.status, crashJ2.stderr).toBe(24);
      const pendingJ2 = readMigrationPendingMarker(targetJ2)!;
      expect(pendingJ2?.targetPreExisted).toBe(true);
      rollbackOwnedMigrationTargetByPendingManifest({
        sourceDataDir: sourceJ2,
        targetDataDir: targetJ2,
        expectedNonce: pendingJ2.migrationNonce,
        localConfigPath: localCfgJ2,
        testPostQuarantineFault: 'drop_residue_and_block_restore_after_delete',
      });
      expect(fs.existsSync(targetJ2)).toBe(false);
      const parentJ2 = path.dirname(targetJ2);
      const qDirsJ2 = fs.readdirSync(parentJ2).filter((name) => name.startsWith('.jsll-mig-cleanup-'));
      expect(qDirsJ2).toHaveLength(1);
      const quarantineDirJ2 = path.join(parentJ2, qDirsJ2[0]);
      expect(fs.readdirSync(quarantineDirJ2).sort()).toEqual([
        MIGRATION_PENDING_FILE_NAME,
        'post-delete-race.txt',
      ]);
      expect(fs.readFileSync(path.join(quarantineDirJ2, 'post-delete-race.txt'), 'utf8')).toBe('raced-user-data');
      expect(fs.lstatSync(path.join(quarantineDirJ2, MIGRATION_PENDING_FILE_NAME)).isDirectory()).toBe(true);
      expect(() => assertDataDirWritableForRuntime(quarantineDirJ2, '启动宿主运行时')).toThrow(
        /迁移回滚隔离暂存区|标记异常|fail-closed/,
      );
      const recoveredJ2 = trackRuntime(
        createTestHostRuntime({
          kind: 'desktop',
          explicitDataDir: sourceJ2,
          localConfigPath: localCfgJ2,
        }),
      );
      expect(recoveredJ2.getNewSessionDraft()).toBe('s06-post-quarantine-j2');
      recoveredJ2.dispose();

      // Case 4o-3: real kernel delete fail + ACL Deny blocking pending restore -> quarantine dir without .migration.pending MUST still be refused at startup
      const { sourceDir: sourceJ3, targetDir: targetJ3 } = createIsolatedDir('jsll-s06-postq-acl-');
      const localCfgJ3 = path.join(root, 'local-cfg-j3.json');
      fs.mkdirSync(targetJ3, { recursive: true });
      const seedJ3 = createTestHostRuntime({ kind: 'desktop', explicitDataDir: sourceJ3 });
      seedJ3.saveNewSessionDraft('s06-post-quarantine-j3');
      seedJ3.dispose();
      const crashJ3 = spawnSync(
        process.execPath,
        ['--input-type=module', '-e', crashBeforeConfigScript, sourceJ3, targetJ3, localCfgJ3],
        { cwd: compiledDir, encoding: 'utf8', timeout: 30_000, windowsHide: true, env: childEnv },
      );
      expect(crashJ3.status, crashJ3.stderr).toBe(24);
      const pendingJ3 = readMigrationPendingMarker(targetJ3)!;
      expect(pendingJ3?.targetPreExisted).toBe(true);
      rollbackOwnedMigrationTargetByPendingManifest({
        sourceDataDir: sourceJ3,
        targetDataDir: targetJ3,
        expectedNonce: pendingJ3.migrationNonce,
        localConfigPath: localCfgJ3,
        testPostQuarantineFault: 'race_before_kernel_delete_and_deny_restore',
      });
      expect(fs.existsSync(targetJ3)).toBe(false);
      const parentJ3 = path.dirname(targetJ3);
      const qDirsJ3 = fs.readdirSync(parentJ3).filter((name) => name.startsWith('.jsll-mig-cleanup-'));
      expect(qDirsJ3).toHaveLength(1);
      const quarantineDirJ3 = path.join(parentJ3, qDirsJ3[0]);
      expect(fs.existsSync(path.join(quarantineDirJ3, MIGRATION_PENDING_FILE_NAME))).toBe(false);
      expect(fs.readdirSync(quarantineDirJ3)).toEqual(['kernel-delete-race.txt']);
      expect(fs.readFileSync(path.join(quarantineDirJ3, 'kernel-delete-race.txt'), 'utf8')).toBe(
        'kernel-delete-raced',
      );
      expect(() => assertDataDirWritableForRuntime(quarantineDirJ3, '启动宿主运行时')).toThrow(
        /迁移回滚隔离暂存区/,
      );
      fs.writeFileSync(path.join(quarantineDirJ3, TEST_DIR_MARKER_FILE), 'isolated-test-storage\n', 'utf8');
      expect(() =>
        createTestHostRuntime({
          kind: 'desktop',
          explicitDataDir: quarantineDirJ3,
          localConfigPath: localCfgJ3,
        }),
      ).toThrow(/迁移回滚隔离暂存区/);
      const recoveredJ3 = trackRuntime(
        createTestHostRuntime({
          kind: 'desktop',
          explicitDataDir: sourceJ3,
          localConfigPath: localCfgJ3,
        }),
      );
      expect(recoveredJ3.getNewSessionDraft()).toBe('s06-post-quarantine-j3');
      recoveredJ3.dispose();

      // Case 4o-4: empty shell recreate CreateDirectoryW failure MUST throw explicit error rather than failing silently
      const { sourceDir: sourceJ4, targetDir: targetJ4 } = createIsolatedDir('jsll-s06-shellfail-');
      const localCfgJ4 = path.join(root, 'local-cfg-j4.json');
      fs.mkdirSync(targetJ4, { recursive: true });
      const seedJ4 = createTestHostRuntime({ kind: 'desktop', explicitDataDir: sourceJ4 });
      seedJ4.saveNewSessionDraft('s06-post-quarantine-j4');
      seedJ4.dispose();
      const crashJ4 = spawnSync(
        process.execPath,
        ['--input-type=module', '-e', crashBeforeConfigScript, sourceJ4, targetJ4, localCfgJ4],
        { cwd: compiledDir, encoding: 'utf8', timeout: 30_000, windowsHide: true, env: childEnv },
      );
      expect(crashJ4.status, crashJ4.stderr).toBe(24);
      const pendingJ4 = readMigrationPendingMarker(targetJ4)!;
      expect(pendingJ4?.targetPreExisted).toBe(true);
      expect(() =>
        rollbackOwnedMigrationTargetByPendingManifest({
          sourceDataDir: sourceJ4,
          targetDataDir: targetJ4,
          expectedNonce: pendingJ4.migrationNonce,
          localConfigPath: localCfgJ4,
          testPostQuarantineFault: 'deny_parent_for_shell_recreate',
        }),
      ).toThrow(/重建既有空目录壳失败.*win32=5/);
      expect(fs.existsSync(targetJ4)).toBe(false);
      expect(
        fs.readdirSync(path.dirname(targetJ4)).filter((name) => name.startsWith('.jsll-mig-cleanup-')),
      ).toEqual([]);
      const recoveredJ4 = trackRuntime(
        createTestHostRuntime({
          kind: 'desktop',
          explicitDataDir: sourceJ4,
          localConfigPath: localCfgJ4,
        }),
      );
      expect(recoveredJ4.getNewSessionDraft()).toBe('s06-post-quarantine-j4');
      recoveredJ4.dispose();

      // Case 4o-4b: real executeDataDirMigration immediate-failure rollback MUST surface CreateDirectoryW shell-recreate error instead of swallowing it
      const { sourceDir: sourceJ4b, targetDir: targetJ4b } = createIsolatedDir('jsll-s06-imm-shellfail-');
      const localCfgJ4b = path.join(root, 'local-cfg-j4b.json');
      fs.mkdirSync(targetJ4b, { recursive: true });
      const seedJ4b = createTestHostRuntime({ kind: 'desktop', explicitDataDir: sourceJ4b });
      seedJ4b.saveNewSessionDraft('s06-immediate-shellfail-j4b');
      seedJ4b.dispose();
      const layoutJ4b = resolveHostDataLayout({ explicitDataDir: sourceJ4b, testMode: true });
      const unfreezeSpy = vi.fn();
      let immErr: unknown = null;
      try {
        executeDataDirMigration({
          layout: { ...layoutJ4b, source: 'test-isolated' },
          targetDir: targetJ4b,
          localConfigPath: localCfgJ4b,
          workspaceRoots: [layoutJ4b.defaultWorkspaceDir],
          activeTaskCount: 0,
          walCheckpoint: () => ({ busy: 0, log: 0, checkpointed: 0 }),
          unfreezeWrites: unfreezeSpy,
          onAfterSealBeforeConfigSwitch: () => {
            throw new Error('simulated-pre-switch-failure');
          },
          testRollbackPostQuarantineFault: 'deny_parent_for_shell_recreate',
        });
      } catch (err) {
        immErr = err;
      }
      expect(immErr).toBeInstanceOf(Error);
      expect((immErr as Error).message).toMatch(/simulated-pre-switch-failure/);
      expect((immErr as Error).message).toMatch(/重建既有空目录壳失败.*win32=5/);
      expect(unfreezeSpy).toHaveBeenCalledTimes(1);
      expect(fs.existsSync(localCfgJ4b)).toBe(false);
      expect(fs.existsSync(path.join(sourceJ4b, MIGRATION_LOCK_FILE_NAME))).toBe(false);
      expect(fs.existsSync(targetJ4b)).toBe(false);
      expect(
        fs.readdirSync(path.dirname(targetJ4b)).filter((name) => name.startsWith(MIGRATION_CLEANUP_QUARANTINE_PREFIX)),
      ).toEqual([]);
      const recoveredJ4b = trackRuntime(
        createTestHostRuntime({
          kind: 'desktop',
          explicitDataDir: sourceJ4b,
          localConfigPath: localCfgJ4b,
        }),
      );
      expect(recoveredJ4b.getNewSessionDraft()).toBe('s06-immediate-shellfail-j4b');
      recoveredJ4b.dispose();
    }

    // Case 4o-4c: cross-platform pre-rename empty-shell restore (else-if mkdirSync failure) MUST surface BOTH original error and shell-recreate error
    const { sourceDir: sourceJ4c, targetDir: targetJ4c } = createIsolatedDir('jsll-s06-pre-rename-shellfail-');
    const localCfgJ4c = path.join(root, 'local-cfg-j4c.json');
    fs.mkdirSync(targetJ4c, { recursive: true });
    const seedJ4c = createTestHostRuntime({ kind: 'desktop', explicitDataDir: sourceJ4c });
    seedJ4c.saveNewSessionDraft('s06-pre-rename-shellfail-j4c');
    seedJ4c.dispose();
    const layoutJ4c = resolveHostDataLayout({ explicitDataDir: sourceJ4c, testMode: true });
    const unfreezeSpy4c = vi.fn();
    let preRenameErr: unknown = null;
    try {
      executeDataDirMigration({
        layout: { ...layoutJ4c, source: 'test-isolated' },
        targetDir: targetJ4c,
        localConfigPath: localCfgJ4c,
        workspaceRoots: [layoutJ4c.defaultWorkspaceDir],
        activeTaskCount: 0,
        walCheckpoint: () => ({ busy: 0, log: 0, checkpointed: 0 }),
        unfreezeWrites: unfreezeSpy4c,
        onAfterRemoveEmptyTargetBeforeRename: () => {
          fs.writeFileSync(targetJ4c, 'occupied-file-blocker', 'utf8');
          throw new Error('simulated-pre-rename-failure');
        },
      });
    } catch (err) {
      preRenameErr = err;
    }
    expect(preRenameErr).toBeInstanceOf(Error);
    expect((preRenameErr as Error).message).toMatch(/simulated-pre-rename-failure/);
    expect((preRenameErr as Error).message).toMatch(/重建既有空目录壳失败/);
    expect(unfreezeSpy4c).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(targetJ4c, 'utf8')).toBe('occupied-file-blocker');
    expect(fs.existsSync(localCfgJ4c)).toBe(false);
    expect(fs.existsSync(path.join(sourceJ4c, MIGRATION_LOCK_FILE_NAME))).toBe(false);
    const recoveredJ4c = trackRuntime(
      createTestHostRuntime({
        kind: 'desktop',
        explicitDataDir: sourceJ4c,
        localConfigPath: localCfgJ4c,
      }),
    );
    expect(recoveredJ4c.getNewSessionDraft()).toBe('s06-pre-rename-shellfail-j4c');
    recoveredJ4c.dispose();

    // Case 4p: POSIX fail-closed rollback proof (runs cross-platform via testPlatformOverride='linux')
    const { sourceDir: sourceP, targetDir: targetP } = createIsolatedDir('jsll-s06-posix-preserve-');
    const localCfgP = path.join(root, 'local-cfg-p.json');
    const seedP = createTestHostRuntime({ kind: 'desktop', explicitDataDir: sourceP });
    seedP.saveNewSessionDraft('s06-posix-fail-closed-p');
    seedP.dispose();
    const crashP = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', crashBeforeConfigScript, sourceP, targetP, localCfgP],
      { cwd: compiledDir, encoding: 'utf8', timeout: 30_000, windowsHide: true, env: childEnv },
    );
    expect(crashP.status, crashP.stderr).toBe(24);
    const pendingP = readMigrationPendingMarker(targetP)!;
    expect(pendingP).not.toBeNull();
    const dbPathP = path.join(targetP, 'storage', 'jiushililu.db');
    const dbSnapshotP = fs.readFileSync(dbPathP);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      rollbackOwnedMigrationTargetByPendingManifest({
        sourceDataDir: sourceP,
        targetDataDir: targetP,
        expectedNonce: pendingP.migrationNonce,
        localConfigPath: localCfgP,
        testPlatformOverride: 'linux',
      });
      const warnMsgs = warnSpy.mock.calls.map((args) => args.join(' ')).join('\n');
      expect(warnMsgs).toContain('linux');
      expect(warnMsgs).toContain(MIGRATION_PENDING_FILE_NAME);
    } finally {
      warnSpy.mockRestore();
    }
    expect(fs.existsSync(dbPathP)).toBe(true);
    expect(fs.readFileSync(dbPathP).equals(dbSnapshotP)).toBe(true);
    expect(fs.existsSync(path.join(targetP, MIGRATION_PENDING_FILE_NAME))).toBe(true);
    expect(() => assertDataDirWritableForRuntime(targetP, '启动宿主运行时')).toThrow(
      /尚未完成配置切换的迁移暂存目标副本/,
    );
    fs.writeFileSync(path.join(targetP, TEST_DIR_MARKER_FILE), 'isolated-test-storage\n', 'utf8');
    expect(() =>
      createTestHostRuntime({
        kind: 'desktop',
        explicitDataDir: targetP,
        localConfigPath: localCfgP,
      }),
    ).toThrow(/尚未完成配置切换的迁移暂存目标副本/);

    // Case 4q: migration preview & execute MUST reject .jsll-mig-cleanup-* quarantine paths (empty, new, or nested) before touching disk
    const { sourceDir: sourceQ } = createIsolatedDir('jsll-s06-reject-qtarget-');
    const localCfgQ = path.join(root, 'local-cfg-q.json');
    const qContainer = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-s06-qcontainer-'));
    tempRoots.push(qContainer);
    const emptyQTarget = path.join(qContainer, `${MIGRATION_CLEANUP_QUARANTINE_PREFIX}empty`);
    const newQTarget = path.join(qContainer, `${MIGRATION_CLEANUP_QUARANTINE_PREFIX}new`);
    const nestedQTarget = path.join(
      qContainer,
      `${MIGRATION_CLEANUP_QUARANTINE_PREFIX}parent`,
      'nested-data',
    );
    fs.mkdirSync(emptyQTarget, { recursive: true });
    const runtimeQ = trackRuntime(
      createTestHostRuntime({
        kind: 'desktop',
        explicitDataDir: sourceQ,
        localConfigPath: localCfgQ,
      }),
    );
    runtimeQ.saveNewSessionDraft('s06-reject-quarantine-target');
    for (const qTarget of [emptyQTarget, newQTarget, nestedQTarget]) {
      const previewQ = runtimeQ.previewDataDirMigration(qTarget);
      expect(previewQ.canMigrate).toBe(false);
      expect(previewQ.blockedReasons.some((r) => /迁移回滚隔离暂存区/.test(r))).toBe(true);
      expect(() => runtimeQ.migrateDataDir(qTarget)).toThrow(/迁移回滚隔离暂存区/);
    }
    expect(fs.readdirSync(emptyQTarget)).toEqual([]);
    expect(fs.existsSync(newQTarget)).toBe(false);
    expect(fs.existsSync(path.join(qContainer, `${MIGRATION_CLEANUP_QUARANTINE_PREFIX}parent`))).toBe(false);
    expect(fs.existsSync(localCfgQ)).toBe(false);
    expect(fs.existsSync(path.join(sourceQ, MIGRATION_LOCK_FILE_NAME))).toBe(false);
    expect(fs.existsSync(path.join(sourceQ, MIGRATION_COMMITTED_FILE_NAME))).toBe(false);
    runtimeQ.dispose();
  }
