import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect } from 'vitest';
import { TEST_DIR_MARKER_FILE } from '../../src/core/paths.js';
import { createTestHostRuntime } from '../../src/host/app-runtime.js';
import {
  MIGRATION_CLEANUP_QUARANTINE_PREFIX, MIGRATION_LOCK_FILE_NAME,
  MIGRATION_PENDING_FILE_NAME, acquireMigrationLock, assertDataDirWritableForRuntime,
  readKernelObjectIdentity, readMigrationLock, resolveHostDataLayout,
  rollbackOwnedMigrationTargetByPendingManifest,
} from '../../src/host/data-dir.js';
import {
  executeDataDirMigration, previewDataDirMigration,
} from '../../src/host/data-dir-migration.js';
import { tempRoots, createIsolatedDir, trackRuntime } from './plan18-migration-harness.js';

export async function runMigrationParentAndTargetPins(): Promise<string> {

    // Case 4r-1: pre-staging parent directory redirected to quarantine dir via junction/symlink MUST be rejected BEFORE staging creation
    const { root, sourceDir: sourceR1 } = createIsolatedDir('jsll-s06-parent-redirect-');
    const localCfgR1 = path.join(root, 'local-cfg-r1.json');
    const redirectBoxR1 = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-s06-r1-box-'));
    tempRoots.push(redirectBoxR1);
    const normalParentR1 = path.join(redirectBoxR1, 'normal-parent');
    const asideParentR1 = path.join(redirectBoxR1, 'normal-parent-aside');
    const quarantineRedirectR1 = path.join(redirectBoxR1, `${MIGRATION_CLEANUP_QUARANTINE_PREFIX}redirect-target`);
    const targetR1 = path.join(normalParentR1, 'target-data');
    fs.mkdirSync(normalParentR1, { recursive: true });
    fs.mkdirSync(quarantineRedirectR1, { recursive: true });
    const seedR1 = createTestHostRuntime({ kind: 'desktop', explicitDataDir: sourceR1 });
    seedR1.saveNewSessionDraft('s06-parent-redirect-r1');
    seedR1.dispose();
    const layoutR1 = resolveHostDataLayout({ explicitDataDir: sourceR1, testMode: true });
    expect(
      previewDataDirMigration({
        layout: layoutR1,
        targetDir: targetR1,
        localConfigPath: localCfgR1,
        workspaceRoots: [layoutR1.defaultWorkspaceDir],
        activeTaskCount: 0,
      }).canMigrate,
    ).toBe(true);
    let redirectErr: unknown = null;
    try {
      executeDataDirMigration({
        layout: { ...layoutR1, source: 'test-isolated' },
        targetDir: targetR1,
        localConfigPath: localCfgR1,
        workspaceRoots: [layoutR1.defaultWorkspaceDir],
        activeTaskCount: 0,
        walCheckpoint: () => ({ busy: 0, log: 0, checkpointed: 0 }),
        onAfterPreviewBeforeStaging: () => {
          fs.renameSync(normalParentR1, asideParentR1);
          fs.symlinkSync(
            quarantineRedirectR1,
            normalParentR1,
            process.platform === 'win32' ? 'junction' : 'dir',
          );
        },
      });
    } catch (err) {
      redirectErr = err;
    } finally {
      try {
        if (fs.lstatSync(normalParentR1).isSymbolicLink()) {
          fs.unlinkSync(normalParentR1);
        }
      } catch {
        // ignore cleanup error
      }
    }
    expect(redirectErr).toBeInstanceOf(Error);
    expect((redirectErr as { code?: string }).code).toBe('STORAGE_ISOLATION_VIOLATION');
    expect((redirectErr as Error).message).toMatch(/隔离暂存区|符号链接|联接点|reparse|重定向/i);
    expect(fs.readdirSync(quarantineRedirectR1)).toEqual([]);
    expect(fs.existsSync(localCfgR1)).toBe(false);
    expect(fs.existsSync(path.join(sourceR1, MIGRATION_LOCK_FILE_NAME))).toBe(false);
    const recoveredR1 = trackRuntime(
      createTestHostRuntime({
        kind: 'desktop',
        explicitDataDir: sourceR1,
        localConfigPath: localCfgR1,
      }),
    );
    expect(recoveredR1.getNewSessionDraft()).toBe('s06-parent-redirect-r1');
    recoveredR1.dispose();

    // Case 4r-1b & 4r-1c (Win32): benign sibling junction triggers exact C# REPARSE_POINT_OR_JUNCTION_DETECTED (no IPC timeout),
    // and missing pin executable surfaces spawn-error cleanly without unhandled error crash
    if (process.platform === 'win32') {
      const { sourceDir: sourceR1b } = createIsolatedDir('jsll-s06-benign-junc-');
      const localCfgR1b = path.join(root, 'local-cfg-r1b.json');
      const boxR1b = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-s06-r1b-box-'));
      tempRoots.push(boxR1b);
      const normalParentR1b = path.join(boxR1b, 'normal-parent');
      const asideParentR1b = path.join(boxR1b, 'aside-parent');
      const benignDestR1b = path.join(boxR1b, 'benign-non-quarantine-dest');
      const targetR1b = path.join(normalParentR1b, 'target-data');
      fs.mkdirSync(normalParentR1b, { recursive: true });
      fs.mkdirSync(benignDestR1b, { recursive: true });
      const seedR1b = createTestHostRuntime({ kind: 'desktop', explicitDataDir: sourceR1b });
      seedR1b.saveNewSessionDraft('s06-benign-junc-r1b');
      seedR1b.dispose();
      const layoutR1b = resolveHostDataLayout({ explicitDataDir: sourceR1b, testMode: true });
      let benignErr: unknown = null;
      try {
        executeDataDirMigration({
          layout: { ...layoutR1b, source: 'test-isolated' },
          targetDir: targetR1b,
          localConfigPath: localCfgR1b,
          workspaceRoots: [layoutR1b.defaultWorkspaceDir],
          activeTaskCount: 0,
          walCheckpoint: () => ({ busy: 0, log: 0, checkpointed: 0 }),
          onAfterPreviewBeforeStaging: () => {
            fs.renameSync(normalParentR1b, asideParentR1b);
            fs.symlinkSync(benignDestR1b, normalParentR1b, 'junction');
          },
        });
      } catch (err) {
        benignErr = err;
      } finally {
        try {
          if (fs.lstatSync(normalParentR1b).isSymbolicLink()) fs.unlinkSync(normalParentR1b);
        } catch {
          // ignore
        }
      }
      expect(benignErr).toBeInstanceOf(Error);
      expect((benignErr as { code?: string }).code).toBe('STORAGE_ISOLATION_VIOLATION');
      expect((benignErr as Error).message).toMatch(/REPARSE_POINT_OR_JUNCTION_DETECTED/);
      expect((benignErr as Error).message).not.toMatch(/status=timeout/i);
      expect(fs.readdirSync(benignDestR1b)).toEqual([]);

      // Case 4r-1c: invalid pin executable path triggers spawn-error without uncaught error event
      const { sourceDir: sourceR1c, targetDir: targetR1c } = createIsolatedDir('jsll-s06-spawn-err-');
      const localCfgR1c = path.join(root, 'local-cfg-r1c.json');
      const seedR1c = createTestHostRuntime({ kind: 'desktop', explicitDataDir: sourceR1c });
      seedR1c.saveNewSessionDraft('s06-spawn-err-r1c');
      seedR1c.dispose();
      const layoutR1c = resolveHostDataLayout({ explicitDataDir: sourceR1c, testMode: true });
      let spawnFailErr: unknown = null;
      try {
        executeDataDirMigration({
          layout: { ...layoutR1c, source: 'test-isolated' },
          targetDir: targetR1c,
          localConfigPath: localCfgR1c,
          workspaceRoots: [layoutR1c.defaultWorkspaceDir],
          activeTaskCount: 0,
          walCheckpoint: () => ({ busy: 0, log: 0, checkpointed: 0 }),
          testPinExecutablePath: path.join(root, 'definitely-missing-powershell.exe'),
        });
      } catch (err) {
        spawnFailErr = err;
      }
      expect(spawnFailErr).toBeInstanceOf(Error);
      expect((spawnFailErr as { code?: string }).code).toBe('STORAGE_ISOLATION_VIOLATION');
      expect((spawnFailErr as Error).message).toMatch(/spawn-error:/);
    }

    // Case 4r-2 (Win32): concurrent rename of pinned target parent mid-migration is blocked by kernel non-SHARE_DELETE lock & migration completes cleanly
    if (process.platform === 'win32') {
      const { sourceDir: sourceR2 } = createIsolatedDir('jsll-s06-parent-kernel-pin-');
      const localCfgR2 = path.join(root, 'local-cfg-r2.json');
      const pinBoxR2 = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-s06-r2-box-'));
      tempRoots.push(pinBoxR2);
      const normalParentR2 = path.join(pinBoxR2, 'pinned-parent');
      const asideParentR2 = path.join(pinBoxR2, 'pinned-parent-renamed');
      const targetR2 = path.join(normalParentR2, 'target-data');
      fs.mkdirSync(normalParentR2, { recursive: true });
      const seedR2 = createTestHostRuntime({ kind: 'desktop', explicitDataDir: sourceR2 });
      seedR2.saveNewSessionDraft('s06-parent-kernel-pin-r2');
      seedR2.dispose();
      const layoutR2 = resolveHostDataLayout({ explicitDataDir: sourceR2, testMode: true });
      let concurrentRenameErr: unknown = null;
      let migErrR2: unknown = null;
      let resR2: ReturnType<typeof executeDataDirMigration> | null = null;
      try {
        resR2 = executeDataDirMigration({
          layout: { ...layoutR2, source: 'test-isolated' },
          targetDir: targetR2,
          localConfigPath: localCfgR2,
          workspaceRoots: [layoutR2.defaultWorkspaceDir],
          activeTaskCount: 0,
          walCheckpoint: () => ({ busy: 0, log: 0, checkpointed: 0 }),
          beforeCommitVerify: () => {
            try {
              fs.renameSync(normalParentR2, asideParentR2);
            } catch (err) {
              concurrentRenameErr = err;
            }
          },
        });
      } catch (err) {
        migErrR2 = err;
      }
      expect(concurrentRenameErr).toBeInstanceOf(Error);
      expect(migErrR2).toBeNull();
      expect(resR2?.migrated).toBe(true);
      expect(fs.existsSync(asideParentR2)).toBe(false);
      expect(fs.existsSync(path.join(targetR2, 'storage', 'jiushililu.db'))).toBe(true);
      fs.renameSync(normalParentR2, asideParentR2);
      expect(fs.existsSync(asideParentR2)).toBe(true);
      fs.renameSync(asideParentR2, normalParentR2);
    }

    // Case 4r-3 (Win32): target dir & .migration.pending remain kernel-pinned across seal -> config switch -> handle-bound deletion
    if (process.platform === 'win32') {
      const { sourceDir: sourceR3 } = createIsolatedDir('jsll-s06-commit-target-pin-');
      const localCfgR3 = path.join(root, 'local-cfg-r3.json');
      const pinBoxR3 = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-s06-r3-box-'));
      tempRoots.push(pinBoxR3);
      const targetR3 = path.join(pinBoxR3, 'pinned-target');
      const asideTargetR3 = path.join(pinBoxR3, 'pinned-target-renamed');
      const seedR3 = createTestHostRuntime({ kind: 'desktop', explicitDataDir: sourceR3 });
      seedR3.saveNewSessionDraft('s06-commit-target-pin-r3');
      seedR3.dispose();
      const layoutR3 = resolveHostDataLayout({ explicitDataDir: sourceR3, testMode: true });
      let targetDeleteOpenBlocked = false;
      let targetRenameBlockedErr: unknown = null;
      let pendingUnlinkBlockedErr: unknown = null;
      let migErrR3: unknown = null;
      let resR3: ReturnType<typeof executeDataDirMigration> | null = null;
      try {
        resR3 = executeDataDirMigration({
          layout: { ...layoutR3, source: 'test-isolated' },
          targetDir: targetR3,
          localConfigPath: localCfgR3,
          workspaceRoots: [layoutR3.defaultWorkspaceDir],
          activeTaskCount: 0,
          walCheckpoint: () => ({ busy: 0, log: 0, checkpointed: 0 }),
          onAfterSealBeforeConfigSwitch: () => {
            const probeCs = [
              'using System;',
              'using System.Runtime.InteropServices;',
              'using Microsoft.Win32.SafeHandles;',
              'public static class JsllProbeTargetDel {',
              '  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]',
              '  private static extern SafeFileHandle CreateFileW(string p, uint a, uint s, IntPtr sa, uint d, uint f, IntPtr t);',
              '  public static int OpenDel(string dir) {',
              '    using (var h = CreateFileW(dir, 0x00010000u, 7u, IntPtr.Zero, 3u, 0x02200000u, IntPtr.Zero)) {',
              '      if (h.IsInvalid) return Marshal.GetLastWin32Error();',
              '      return 0;',
              '    }',
              '  }',
              '}',
            ].join('\n');
            const probeRes = spawnSync(
              path.join(
                process.env.SystemRoot || process.env.SYSTEMROOT || 'C:\\Windows',
                'System32',
                'WindowsPowerShell',
                'v1.0',
                'powershell.exe',
              ),
              [
                '-NoProfile',
                '-NonInteractive',
                '-Command',
                `$ErrorActionPreference='Stop'; Add-Type -TypeDefinition @'\n${probeCs}\n'@ -Language CSharp; [Console]::Out.WriteLine([JsllProbeTargetDel]::OpenDel('${targetR3.replace(/'/g, "''")}'))`,
              ],
              { encoding: 'utf8', windowsHide: true },
            );
            if (!probeRes.error && probeRes.status === 0 && (probeRes.stdout || '').trim() === '32') {
              targetDeleteOpenBlocked = true;
            }
            try {
              fs.renameSync(targetR3, asideTargetR3);
            } catch (err) {
              targetRenameBlockedErr = err;
            }
            try {
              fs.unlinkSync(path.join(targetR3, MIGRATION_PENDING_FILE_NAME));
            } catch (err) {
              pendingUnlinkBlockedErr = err;
            }
          },
        });
      } catch (err) {
        migErrR3 = err;
      }
      expect(targetDeleteOpenBlocked).toBe(true);
      expect(targetRenameBlockedErr).toBeInstanceOf(Error);
      expect(pendingUnlinkBlockedErr).toBeInstanceOf(Error);
      expect(migErrR3).toBeNull();
      expect(resR3?.migrated).toBe(true);
      expect(fs.existsSync(asideTargetR3)).toBe(false);
      expect(fs.existsSync(path.join(targetR3, MIGRATION_PENDING_FILE_NAME))).toBe(false);
      expect(fs.existsSync(path.join(targetR3, 'storage', 'jiushililu.db'))).toBe(true);
      fs.renameSync(targetR3, asideTargetR3);
      expect(fs.existsSync(asideTargetR3)).toBe(true);
      fs.renameSync(asideTargetR3, targetR3);

      // Case 4r-3b (Win32): tampering/deleting .migration.pending right after rename & BEFORE pending handle pin
      // triggers instant handle-bound quarantine of target (never leaving an unprotected DB at targetDir)
      const { sourceDir: sourceR3b } = createIsolatedDir('jsll-s06-post-rename-quarantine-');
      const localCfgR3b = path.join(root, 'local-cfg-r3b.json');
      const boxR3b = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-s06-r3b-box-'));
      tempRoots.push(boxR3b);
      const targetR3b = path.join(boxR3b, 'tampered-target');
      const afterRenReadyR3b = path.join(boxR3b, 'after-rename-ready.json');
      const afterRenContR3b = path.join(boxR3b, 'after-rename-continue');
      const seedR3b = createTestHostRuntime({ kind: 'desktop', explicitDataDir: sourceR3b });
      seedR3b.saveNewSessionDraft('s06-post-rename-r3b');
      seedR3b.dispose();
      const layoutR3b = resolveHostDataLayout({ explicitDataDir: sourceR3b, testMode: true });
      const racerScriptR3b = [
        "const fs = require('node:fs');",
        "const path = require('node:path');",
        'const [readyF, contF, targetDir, pendName] = process.argv.slice(1);',
        'const deadline = Date.now() + 15000;',
        'while (!fs.existsSync(readyF) && Date.now() < deadline) {',
        '  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);',
        '}',
        'if (fs.existsSync(readyF)) {',
        '  try { fs.rmSync(path.join(targetDir, pendName), { force: true }); } catch {}',
        '}',
        "fs.writeFileSync(contF, 'go', 'utf8');",
      ].join('\n');
      const racerR3b = spawn(
        process.execPath,
        ['-e', racerScriptR3b, afterRenReadyR3b, afterRenContR3b, targetR3b, MIGRATION_PENDING_FILE_NAME],
        { stdio: 'ignore', windowsHide: true },
      );
      let errR3b: unknown = null;
      try {
        executeDataDirMigration({
          layout: { ...layoutR3b, source: 'test-isolated' },
          targetDir: targetR3b,
          localConfigPath: localCfgR3b,
          workspaceRoots: [layoutR3b.defaultWorkspaceDir],
          activeTaskCount: 0,
          walCheckpoint: () => ({ busy: 0, log: 0, checkpointed: 0 }),
          testAfterRenameBeforePendingOpen: {
            readyFile: afterRenReadyR3b,
            continueFile: afterRenContR3b,
          },
        });
      } catch (err) {
        errR3b = err;
      } finally {
        await new Promise<void>((resolve) => {
          if (racerR3b.exitCode !== null || racerR3b.signalCode !== null) {
            resolve();
            return;
          }
          racerR3b.once('exit', () => resolve());
          setTimeout(() => {
            try { racerR3b.kill(); } catch { /* ignore */ }
            resolve();
          }, 3000);
        });
      }
      expect(errR3b).toBeInstanceOf(Error);
      expect((errR3b as { code?: string }).code).toBe('STORAGE_ISOLATION_VIOLATION');
      expect(fs.existsSync(targetR3b)).toBe(false);
      const qEntriesR3b = fs
        .readdirSync(boxR3b)
        .filter((name) => name.startsWith(MIGRATION_CLEANUP_QUARANTINE_PREFIX));
      expect(qEntriesR3b.length).toBe(1);
      expect(() =>
        assertDataDirWritableForRuntime(path.join(boxR3b, qEntriesR3b[0]!), 's06-post-rename-quarantine'),
      ).toThrow(/迁移回滚隔离暂存区/);

      // Case 4r-3c: strictImmediateRollback refuses silent pass-through AND seals writable target permanently read-only
      const { sourceDir: sourceR3c, targetDir: targetR3c } = createIsolatedDir('jsll-s06-strict-imm-');
      fs.mkdirSync(targetR3c, { recursive: true });
      const targetIdR3c = readKernelObjectIdentity(targetR3c);
      expect(() =>
        rollbackOwnedMigrationTargetByPendingManifest({
          sourceDataDir: sourceR3c,
          targetDataDir: targetR3c,
          expectedNonce: 'nonexistent-nonce',
          strictImmediateRollback: { expectedTargetIdentity: targetIdR3c },
        }),
      ).toThrow(/即时回滚拒绝静默放过/);
      expect(() => assertDataDirWritableForRuntime(targetR3c, '启动宿主运行时')).toThrow(
        /永久锁定为只读状态|拒绝写入/,
      );

      // Case 4r-3c-2: reclaimable non-permanent .migration.lock is atomically upgraded to permanentReadOnly
      const { sourceDir: sourceR3c2, targetDir: targetR3c2 } = createIsolatedDir('jsll-s06-reclaim-upgrade-');
      fs.mkdirSync(targetR3c2, { recursive: true });
      const lockR3c2Path = path.join(targetR3c2, MIGRATION_LOCK_FILE_NAME);
      const releaseSeedLockR3c2 = acquireMigrationLock(targetR3c2, {
        targetDir: path.join(root, 'dummy-target-r3c2'),
        localConfigPath: path.join(root, 'dummy-cfg-r3c2.json'),
      });
      const seededLockR3c2 = JSON.parse(fs.readFileSync(lockR3c2Path, 'utf8')) as Record<string, unknown>;
      seededLockR3c2.pid = 999999;
      seededLockR3c2.permanentReadOnly = false;
      fs.writeFileSync(lockR3c2Path, `${JSON.stringify(seededLockR3c2, null, 2)}\n`, 'utf8');
      void releaseSeedLockR3c2;
      const targetIdR3c2 = readKernelObjectIdentity(targetR3c2);
      expect(() =>
        rollbackOwnedMigrationTargetByPendingManifest({
          sourceDataDir: sourceR3c2,
          targetDataDir: targetR3c2,
          expectedNonce: 'nonexistent-nonce-r3c2',
          strictImmediateRollback: { expectedTargetIdentity: targetIdR3c2 },
        }),
      ).toThrow(/即时回滚拒绝静默放过/);
      expect(readMigrationLock(targetR3c2)?.permanentReadOnly).toBe(true);
      expect(() => assertDataDirWritableForRuntime(targetR3c2, '启动宿主运行时')).toThrow(
        /永久锁定为只读状态|拒绝写入/,
      );

      // Case 4r-3c-3: dir-squatted .migration.lock causes explicit TARGET_PERMANENT_SEAL_FAILED & targetSealFailed=true
      const { sourceDir: sourceR3c3, targetDir: targetR3c3 } = createIsolatedDir('jsll-s06-seal-fail-dir-');
      fs.mkdirSync(targetR3c3, { recursive: true });
      fs.mkdirSync(path.join(targetR3c3, MIGRATION_LOCK_FILE_NAME), { recursive: true });
      const targetIdR3c3 = readKernelObjectIdentity(targetR3c3);
      let errR3c3: unknown = null;
      try {
        rollbackOwnedMigrationTargetByPendingManifest({
          sourceDataDir: sourceR3c3,
          targetDataDir: targetR3c3,
          expectedNonce: 'nonexistent-nonce-r3c3',
          strictImmediateRollback: { expectedTargetIdentity: targetIdR3c3 },
        });
      } catch (err) {
        errR3c3 = err;
      }
      expect(errR3c3).toBeInstanceOf(Error);
      expect((errR3c3 as { code?: string }).code).toBe('STORAGE_ISOLATION_VIOLATION');
      expect((errR3c3 as { targetSealFailed?: boolean }).targetSealFailed).toBe(true);
      expect((errR3c3 as Error).message).toMatch(/TARGET_PERMANENT_SEAL_FAILED/);

      // Case 4r-3c-4: unauthorized or live-foreign-PID existing .migration.lock blocks overwrite & leaves bytes intact
      const { sourceDir: sourceR3c4a, targetDir: targetR3c4a } = createIsolatedDir('jsll-s06-unauth-lock-');
      fs.mkdirSync(targetR3c4a, { recursive: true });
      const garbageLockR3c4a = '{unauthorized-non-json-placeholder\n';
      const lockPathR3c4a = path.join(targetR3c4a, MIGRATION_LOCK_FILE_NAME);
      fs.writeFileSync(lockPathR3c4a, garbageLockR3c4a, 'utf8');
      const targetIdR3c4a = readKernelObjectIdentity(targetR3c4a);
      let errR3c4a: unknown = null;
      try {
        rollbackOwnedMigrationTargetByPendingManifest({
          sourceDataDir: sourceR3c4a,
          targetDataDir: targetR3c4a,
          expectedNonce: 'nonexistent-nonce-r3c4a',
          strictImmediateRollback: { expectedTargetIdentity: targetIdR3c4a },
        });
      } catch (err) {
        errR3c4a = err;
      }
      expect(errR3c4a).toBeInstanceOf(Error);
      expect((errR3c4a as { code?: string }).code).toBe('STORAGE_ISOLATION_VIOLATION');
      expect((errR3c4a as { targetSealFailed?: boolean }).targetSealFailed).toBe(true);
      expect((errR3c4a as Error).message).toMatch(/TARGET_PERMANENT_SEAL_FAILED/);
      expect(fs.readFileSync(lockPathR3c4a, 'utf8')).toBe(garbageLockR3c4a);

      const { sourceDir: sourceR3c4b, targetDir: targetR3c4b } = createIsolatedDir('jsll-s06-live-foreign-lock-');
      fs.mkdirSync(targetR3c4b, { recursive: true });
      const liveForeignLockJson = `${JSON.stringify(
        {
          pid: process.pid,
          nonce: 'foreign-live-owner-nonce',
          acquiredAt: new Date().toISOString(),
          permanentReadOnly: false,
        },
        null,
        2,
      )}\n`;
      const lockPathR3c4b = path.join(targetR3c4b, MIGRATION_LOCK_FILE_NAME);
      fs.writeFileSync(lockPathR3c4b, liveForeignLockJson, 'utf8');
      const targetIdR3c4b = readKernelObjectIdentity(targetR3c4b);
      let errR3c4b: unknown = null;
      try {
        rollbackOwnedMigrationTargetByPendingManifest({
          sourceDataDir: sourceR3c4b,
          targetDataDir: targetR3c4b,
          expectedNonce: 'my-own-rollback-nonce',
          strictImmediateRollback: { expectedTargetIdentity: targetIdR3c4b },
        });
      } catch (err) {
        errR3c4b = err;
      }
      expect(errR3c4b).toBeInstanceOf(Error);
      expect((errR3c4b as { code?: string }).code).toBe('STORAGE_ISOLATION_VIOLATION');
      expect((errR3c4b as { targetSealFailed?: boolean }).targetSealFailed).toBe(true);
      expect((errR3c4b as Error).message).toMatch(/TARGET_PERMANENT_SEAL_FAILED:existing_lock_/);
      expect(fs.readFileSync(lockPathR3c4b, 'utf8')).toBe(liveForeignLockJson);

      // Case 4r-3c-4c: wrong CLR field types (string/bool pid, numeric nonce) MUST fail unauthorized without coercion
      const { sourceDir: sourceR3c4c, targetDir: targetR3c4c } = createIsolatedDir('jsll-s06-wrong-types-lock-');
      fs.mkdirSync(targetR3c4c, { recursive: true });
      const wrongTypesLockJson = `${JSON.stringify(
        {
          pid: '999999',
          nonce: 12345,
          acquiredAt: new Date().toISOString(),
          permanentReadOnly: false,
        },
        null,
        2,
      )}\n`;
      const lockPathR3c4c = path.join(targetR3c4c, MIGRATION_LOCK_FILE_NAME);
      fs.writeFileSync(lockPathR3c4c, wrongTypesLockJson, 'utf8');
      const targetIdR3c4c = readKernelObjectIdentity(targetR3c4c);
      let errR3c4c: unknown = null;
      try {
        rollbackOwnedMigrationTargetByPendingManifest({
          sourceDataDir: sourceR3c4c,
          targetDataDir: targetR3c4c,
          expectedNonce: 'my-own-rollback-nonce',
          strictImmediateRollback: { expectedTargetIdentity: targetIdR3c4c },
        });
      } catch (err) {
        errR3c4c = err;
      }
      expect(errR3c4c).toBeInstanceOf(Error);
      expect((errR3c4c as { targetSealFailed?: boolean }).targetSealFailed).toBe(true);
      expect((errR3c4c as Error).message).toMatch(/TARGET_PERMANENT_SEAL_FAILED:existing_lock_unauthorized/);
      expect(fs.readFileSync(lockPathR3c4c, 'utf8')).toBe(wrongTypesLockJson);

      // Case 4r-3c-4d (Win32): zero-truncate seal preserves dead-PID .migration.lock verbatim on temp-create denial and surfaces specific reason
      if (process.platform === 'win32') {
        const { sourceDir: sourceR3c4d, targetDir: targetR3c4d } = createIsolatedDir('jsll-s06-zero-trunc-lock-');
        fs.mkdirSync(targetR3c4d, { recursive: true });
        const deadLockJson = `${JSON.stringify(
          {
            pid: 999999,
            nonce: 'dead-owner-nonce-r3c4d',
            acquiredAt: new Date().toISOString(),
            permanentReadOnly: false,
          },
          null,
          2,
        )}\n`;
        const lockPathR3c4d = path.join(targetR3c4d, MIGRATION_LOCK_FILE_NAME);
        fs.writeFileSync(lockPathR3c4d, deadLockJson, 'utf8');
        const targetIdR3c4d = readKernelObjectIdentity(targetR3c4d);
        const currentUser = `${os.userInfo().username}`;
        execFileSync('icacls', [targetR3c4d, '/deny', `${currentUser}:(WD,AD)`], {
          windowsHide: true,
        });
        let errR3c4d: unknown = null;
        try {
          rollbackOwnedMigrationTargetByPendingManifest({
            sourceDataDir: sourceR3c4d,
            targetDataDir: targetR3c4d,
            expectedNonce: 'my-own-rollback-nonce-r3c4d',
            strictImmediateRollback: { expectedTargetIdentity: targetIdR3c4d },
          });
        } catch (err) {
          errR3c4d = err;
        } finally {
          execFileSync('icacls', [targetR3c4d, '/remove:d', currentUser], {
            windowsHide: true,
          });
        }
        expect(errR3c4d).toBeInstanceOf(Error);
        expect((errR3c4d as { targetSealFailed?: boolean }).targetSealFailed).toBe(true);
        expect((errR3c4d as Error).message).toMatch(/TARGET_PERMANENT_SEAL_FAILED:temp_lock_/);
        expect(fs.readFileSync(lockPathR3c4d, 'utf8')).toBe(deadLockJson);
      }

      // Case 4r-3d (Win32): post-rename .migration.pending missing AND quarantine rename fails MUST fail-closed seal target
      const { sourceDir: sourceR3d } = createIsolatedDir('jsll-s06-post-ren-qfail-');
      const localCfgR3d = path.join(root, 'local-cfg-r3d.json');
      const boxR3d = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-s06-r3d-box-'));
      tempRoots.push(boxR3d);
      const targetR3d = path.join(boxR3d, 'quarantine-fail-target');
      const afterRenReadyR3d = path.join(boxR3d, 'after-rename-ready.json');
      const afterRenContR3d = path.join(boxR3d, 'after-rename-continue');
      const seedR3d = createTestHostRuntime({ kind: 'desktop', explicitDataDir: sourceR3d });
      seedR3d.saveNewSessionDraft('s06-post-rename-qfail-r3d');
      seedR3d.dispose();
      const layoutR3d = resolveHostDataLayout({ explicitDataDir: sourceR3d, testMode: true });
      const racerR3d = spawn(
        process.execPath,
        ['-e', racerScriptR3b, afterRenReadyR3d, afterRenContR3d, targetR3d, MIGRATION_PENDING_FILE_NAME],
        { stdio: 'ignore', windowsHide: true },
      );
      let errR3d: unknown = null;
      try {
        executeDataDirMigration({
          layout: { ...layoutR3d, source: 'test-isolated' },
          targetDir: targetR3d,
          localConfigPath: localCfgR3d,
          workspaceRoots: [layoutR3d.defaultWorkspaceDir],
          activeTaskCount: 0,
          walCheckpoint: () => ({ busy: 0, log: 0, checkpointed: 0 }),
          testAfterRenameBeforePendingOpen: {
            readyFile: afterRenReadyR3d,
            continueFile: afterRenContR3d,
          },
          testFailPostRenameQuarantine: true,
        });
      } catch (err) {
        errR3d = err;
      } finally {
        await new Promise<void>((resolve) => {
          if (racerR3d.exitCode !== null || racerR3d.signalCode !== null) {
            resolve();
            return;
          }
          racerR3d.once('exit', () => resolve());
          setTimeout(() => {
            try { racerR3d.kill(); } catch { /* ignore */ }
            resolve();
          }, 3000);
        });
      }
      expect(errR3d).toBeInstanceOf(Error);
      expect((errR3d as { code?: string }).code).toBe('STORAGE_ISOLATION_VIOLATION');
      expect(fs.existsSync(targetR3d)).toBe(true);
      expect(fs.existsSync(path.join(targetR3d, MIGRATION_PENDING_FILE_NAME))).toBe(true);
      expect(() => assertDataDirWritableForRuntime(targetR3d, '启动宿主运行时')).toThrow(
        /尚未完成配置切换|永久锁定为只读状态|拒绝写入/,
      );
      expect(readMigrationLock(targetR3d)?.permanentReadOnly).toBe(true);
      fs.writeFileSync(path.join(targetR3d, TEST_DIR_MARKER_FILE), 'isolated-test-storage\n', 'utf8');
      expect(() =>
        createTestHostRuntime({
          kind: 'desktop',
          explicitDataDir: targetR3d,
          localConfigPath: localCfgR3d,
        }),
      ).toThrow(/尚未完成配置切换|永久锁定为只读状态|拒绝写入/);
    }
  return root;
}
