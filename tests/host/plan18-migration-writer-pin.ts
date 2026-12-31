import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect } from 'vitest';
import { TEST_DIR_MARKER_FILE, isRelativePathEscapingParent } from '../../src/core/paths.js';
import { HostAppRuntime, createTestHostRuntime } from '../../src/host/app-runtime.js';
import { runCli } from '../../src/cli/index.js';
import {
  MIGRATION_CLEANUP_QUARANTINE_PREFIX, MIGRATION_PENDING_FILE_NAME,
  acquireRuntimeWriterLease, assertDataDirWritableForRuntime, getDefaultLocalConfigPath,
  listLiveRuntimeWriterLeases, readKernelObjectIdentity, readMigrationLock,
  resolveHostDataLayout, withPinnedLocalConfigDataDir,
} from '../../src/host/data-dir.js';
import {
  executeDataDirMigration, previewDataDirMigration,
} from '../../src/host/data-dir-migration.js';
import { tempRoots, createIsolatedDir, trackRuntime } from './plan18-migration-harness.js';

export async function runMigrationWorkspaceAndWriterPins(root: string) {
    // Case 4r-4 (cross-platform via testParentPinPlatformOverride='linux'):
    // blocks pre-mkdir ancestor escape to quarantine (4r-4a), ancestor escape to workspace (4r-4b),
    // target escape to tmpdir root (4r-4c), and direct target junction to workspace bypassing ancestor walk (4r-4d)
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';

    // 4r-4a: nested deep/nested/target-data where parent is redirected to quarantine -> zero deep dir creation
    const { sourceDir: sourceR4a } = createIsolatedDir('jsll-s06-posix-r4a-');
    const localCfgR4a = path.join(root, 'local-cfg-r4a.json');
    const boxR4a = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-s06-r4a-box-'));
    tempRoots.push(boxR4a);
    const normalParentR4a = path.join(boxR4a, 'normal-parent');
    const asideParentR4a = path.join(boxR4a, 'aside-parent');
    const qDestR4a = path.join(boxR4a, `${MIGRATION_CLEANUP_QUARANTINE_PREFIX}r4a-dest`);
    const targetR4a = path.join(normalParentR4a, 'deep', 'nested', 'target-data');
    fs.mkdirSync(normalParentR4a, { recursive: true });
    fs.mkdirSync(qDestR4a, { recursive: true });
    const seedR4a = createTestHostRuntime({ kind: 'desktop', explicitDataDir: sourceR4a });
    seedR4a.saveNewSessionDraft('s06-posix-r4a');
    seedR4a.dispose();
    const layoutR4a = resolveHostDataLayout({ explicitDataDir: sourceR4a, testMode: true });
    let errR4a: unknown = null;
    try {
      executeDataDirMigration({
        layout: { ...layoutR4a, source: 'test-isolated' },
        targetDir: targetR4a,
        localConfigPath: localCfgR4a,
        workspaceRoots: [layoutR4a.defaultWorkspaceDir],
        activeTaskCount: 0,
        walCheckpoint: () => ({ busy: 0, log: 0, checkpointed: 0 }),
        testParentPinPlatformOverride: 'linux',
        onAfterPreviewBeforeStaging: () => {
          fs.renameSync(normalParentR4a, asideParentR4a);
          fs.symlinkSync(qDestR4a, normalParentR4a, linkType);
        },
      });
    } catch (err) {
      errR4a = err;
    } finally {
      try {
        if (fs.lstatSync(normalParentR4a).isSymbolicLink()) fs.unlinkSync(normalParentR4a);
      } catch {
        // ignore
      }
    }
    expect(errR4a).toBeInstanceOf(Error);
    expect((errR4a as { code?: string }).code).toBe('STORAGE_ISOLATION_VIOLATION');
    expect(fs.readdirSync(qDestR4a)).toEqual([]);
    expect(fs.existsSync(path.join(qDestR4a, 'deep'))).toBe(false);

    // 4r-4b: parent redirected to non-quarantine workspace subdir -> zero writes inside workspace
    const { sourceDir: sourceR4b } = createIsolatedDir('jsll-s06-posix-r4b-');
    const localCfgR4b = path.join(root, 'local-cfg-r4b.json');
    const boxR4b = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-s06-r4b-box-'));
    tempRoots.push(boxR4b);
    const normalParentR4b = path.join(boxR4b, 'normal-parent');
    const asideParentR4b = path.join(boxR4b, 'aside-parent');
    const externalWsR4b = path.join(boxR4b, 'external-ws');
    const seedR4b = createTestHostRuntime({ kind: 'desktop', explicitDataDir: sourceR4b });
    seedR4b.saveNewSessionDraft('s06-posix-r4b');
    seedR4b.dispose();
    const layoutR4b = resolveHostDataLayout({ explicitDataDir: sourceR4b, testMode: true });
    const wsEscapeDestR4b = path.join(externalWsR4b, 'escaped-ws-sub');
    fs.mkdirSync(normalParentR4b, { recursive: true });
    fs.mkdirSync(wsEscapeDestR4b, { recursive: true });
    const targetR4b = path.join(normalParentR4b, 'deep', 'nested', 'target-data');
    let errR4b: unknown = null;
    try {
      executeDataDirMigration({
        layout: { ...layoutR4b, source: 'test-isolated' },
        targetDir: targetR4b,
        localConfigPath: localCfgR4b,
        workspaceRoots: [layoutR4b.defaultWorkspaceDir, externalWsR4b],
        activeTaskCount: 0,
        walCheckpoint: () => ({ busy: 0, log: 0, checkpointed: 0 }),
        testParentPinPlatformOverride: 'linux',
        onAfterPreviewBeforeStaging: () => {
          fs.renameSync(normalParentR4b, asideParentR4b);
          fs.symlinkSync(wsEscapeDestR4b, normalParentR4b, linkType);
        },
      });
    } catch (err) {
      errR4b = err;
    } finally {
      try {
        if (fs.lstatSync(normalParentR4b).isSymbolicLink()) fs.unlinkSync(normalParentR4b);
      } catch {
        // ignore
      }
    }
    expect(errR4b).toBeInstanceOf(Error);
    expect((errR4b as { code?: string }).code).toBe('STORAGE_ISOLATION_VIOLATION');
    expect(fs.readdirSync(wsEscapeDestR4b)).toEqual([]);

    // 4r-4c: target dir whose parent redirects to os.tmpdir() root -> rejected by testMode boundary check
    const { sourceDir: sourceR4c } = createIsolatedDir('jsll-s06-posix-r4c-');
    const localCfgR4c = path.join(root, 'local-cfg-r4c.json');
    const boxR4c = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-s06-r4c-box-'));
    tempRoots.push(boxR4c);
    const parentHolderR4c = path.join(boxR4c, 'parent-holder');
    const normalChildR4c = path.join(parentHolderR4c, 'target-sub');
    fs.mkdirSync(parentHolderR4c, { recursive: true });
    const seedR4c = createTestHostRuntime({ kind: 'desktop', explicitDataDir: sourceR4c });
    seedR4c.saveNewSessionDraft('s06-posix-r4c');
    seedR4c.dispose();
    const layoutR4c = resolveHostDataLayout({ explicitDataDir: sourceR4c, testMode: true });
    const targetR4c = path.join(normalChildR4c, 'inner');
    let errR4c: unknown = null;
    try {
      executeDataDirMigration({
        layout: { ...layoutR4c, source: 'test-isolated' },
        targetDir: targetR4c,
        localConfigPath: localCfgR4c,
        workspaceRoots: [layoutR4c.defaultWorkspaceDir],
        activeTaskCount: 0,
        walCheckpoint: () => ({ busy: 0, log: 0, checkpointed: 0 }),
        testParentPinPlatformOverride: 'linux',
        onAfterPreviewBeforeStaging: () => {
          fs.symlinkSync(os.tmpdir(), normalChildR4c, linkType);
        },
      });
    } catch (err) {
      errR4c = err;
    } finally {
      try {
        if (fs.lstatSync(normalChildR4c).isSymbolicLink()) fs.unlinkSync(normalChildR4c);
      } catch {
        // ignore
      }
    }
    expect(errR4c).toBeInstanceOf(Error);
    expect((errR4c as { code?: string }).code).toBe('STORAGE_ISOLATION_VIOLATION');

    // 4r-4d: parent dir is real/unredirected (passes parentPin), but targetDir leaf is symlinked to external workspace before commit -> rejected by validateTargetPathBoundaries(effectiveTarget) with STORAGE_ISOLATION_VIOLATION before staging
    const { sourceDir: sourceR4d } = createIsolatedDir('jsll-s06-posix-r4d-');
    const localCfgR4d = path.join(root, 'local-cfg-r4d.json');
    const boxR4d = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-s06-r4d-box-'));
    tempRoots.push(boxR4d);
    const cleanParentR4d = path.join(boxR4d, 'clean-parent');
    const externalWsR4d = path.join(boxR4d, 'external-ws');
    fs.mkdirSync(cleanParentR4d, { recursive: true });
    const targetR4d = path.join(cleanParentR4d, 'target-leaf-link');
    const seedR4d = createTestHostRuntime({ kind: 'desktop', explicitDataDir: sourceR4d });
    seedR4d.saveNewSessionDraft('s06-posix-r4d');
    seedR4d.dispose();
    const layoutR4d = resolveHostDataLayout({ explicitDataDir: sourceR4d, testMode: true });
    const wsTargetR4d = path.join(externalWsR4d, 'leaf-escape-ws');
    fs.mkdirSync(wsTargetR4d, { recursive: true });
    let errR4d: unknown = null;
    try {
      executeDataDirMigration({
        layout: { ...layoutR4d, source: 'test-isolated' },
        targetDir: targetR4d,
        localConfigPath: localCfgR4d,
        workspaceRoots: [layoutR4d.defaultWorkspaceDir, externalWsR4d],
        activeTaskCount: 0,
        walCheckpoint: () => ({ busy: 0, log: 0, checkpointed: 0 }),
        testParentPinPlatformOverride: 'linux',
        onAfterPreviewBeforeStaging: () => {
          fs.symlinkSync(wsTargetR4d, targetR4d, linkType);
        },
      });
    } catch (err) {
      errR4d = err;
    } finally {
      try {
        if (fs.lstatSync(targetR4d).isSymbolicLink()) fs.unlinkSync(targetR4d);
      } catch {
        // ignore
      }
    }
    expect(errR4d).toBeInstanceOf(Error);
    expect((errR4d as { code?: string }).code).toBe('STORAGE_ISOLATION_VIOLATION');
    expect((errR4d as Error).message).toMatch(/工作区重合/);

    // Case 4r-5 (Win32): parentPin MUST stay held during catch staging cleanup and empty-shell restore, and only release in finally
    if (process.platform === 'win32') {
      const { sourceDir: sourceR5 } = createIsolatedDir('jsll-s06-catch-pin-hold-');
      const localCfgR5 = path.join(root, 'local-cfg-r5.json');
      const boxR5 = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-s06-r5-box-'));
      tempRoots.push(boxR5);
      const parentR5 = path.join(boxR5, 'catch-pinned-parent');
      const asideParentR5 = path.join(boxR5, 'catch-pinned-parent-renamed');
      const targetR5 = path.join(parentR5, 'target-data');
      fs.mkdirSync(targetR5, { recursive: true });
      const seedR5 = createTestHostRuntime({ kind: 'desktop', explicitDataDir: sourceR5 });
      seedR5.saveNewSessionDraft('s06-catch-pin-hold-r5');
      seedR5.dispose();
      const layoutR5 = resolveHostDataLayout({ explicitDataDir: sourceR5, testMode: true });
      let renameErrDuringCatch: unknown = null;
      let errR5: unknown = null;
      try {
        executeDataDirMigration({
          layout: { ...layoutR5, source: 'test-isolated' },
          targetDir: targetR5,
          localConfigPath: localCfgR5,
          workspaceRoots: [layoutR5.defaultWorkspaceDir],
          activeTaskCount: 0,
          walCheckpoint: () => ({ busy: 0, log: 0, checkpointed: 0 }),
          onAfterRemoveEmptyTargetBeforeRename: () => {
            throw new Error('simulated-catch-pin-failure');
          },
          onBeforeCatchCleanup: () => {
            try {
              fs.renameSync(parentR5, asideParentR5);
            } catch (err) {
              renameErrDuringCatch = err;
            }
          },
        });
      } catch (err) {
        errR5 = err;
      }
      expect(errR5).toBeInstanceOf(Error);
      expect((errR5 as Error).message).toMatch(/simulated-catch-pin-failure/);
      expect(renameErrDuringCatch).toBeInstanceOf(Error);
      expect(fs.existsSync(asideParentR5)).toBe(false);
      expect(fs.lstatSync(targetR5).isDirectory()).toBe(true);
      expect(fs.readdirSync(targetR5)).toEqual([]);
      // Only released in finally after catch finishes
      fs.renameSync(parentR5, asideParentR5);
      expect(fs.existsSync(asideParentR5)).toBe(true);
      fs.renameSync(asideParentR5, parentR5);
    }

    // Case 4r-4e: legal '..data' directory inside external workspace MUST be caught by workspace boundary check
    const { sourceDir: sourceR4e } = createIsolatedDir('jsll-s06-dotdot-name-');
    const localCfgR4e = path.join(root, 'local-cfg-r4e.json');
    const wsBoxR4e = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-s06-r4e-box-'));
    tempRoots.push(wsBoxR4e);
    const externalWsR4e = path.join(wsBoxR4e, 'workspace-root');
    fs.mkdirSync(externalWsR4e, { recursive: true });
    const targetDotDotR4e = path.join(externalWsR4e, '..data');
    const seedR4e = createTestHostRuntime({ kind: 'desktop', explicitDataDir: sourceR4e });
    seedR4e.saveNewSessionDraft('s06-dotdot-r4e');
    seedR4e.dispose();
    const layoutR4e = resolveHostDataLayout({ explicitDataDir: sourceR4e, testMode: true });
    const previewR4e = previewDataDirMigration({
      layout: layoutR4e,
      targetDir: targetDotDotR4e,
      localConfigPath: localCfgR4e,
      workspaceRoots: [layoutR4e.defaultWorkspaceDir, externalWsR4e],
      activeTaskCount: 0,
    });
    expect(previewR4e.canMigrate).toBe(false);
    expect(previewR4e.blockedReasons[0]).toMatch(/工作区/);
    expect(() =>
      executeDataDirMigration({
        layout: { ...layoutR4e, source: 'test-isolated' },
        targetDir: targetDotDotR4e,
        localConfigPath: localCfgR4e,
        workspaceRoots: [layoutR4e.defaultWorkspaceDir, externalWsR4e],
        activeTaskCount: 0,
        walCheckpoint: () => ({ busy: 0, log: 0, checkpointed: 0 }),
      }),
    ).toThrow(/工作区/);
    expect(fs.existsSync(targetDotDotR4e)).toBe(false);
    expect(isRelativePathEscapingParent('..\\data', 'linux')).toBe(false);
    expect(isRelativePathEscapingParent('..\\data', 'darwin')).toBe(false);
    expect(isRelativePathEscapingParent('..\\data', 'win32')).toBe(true);
    expect(isRelativePathEscapingParent('../outside', 'linux')).toBe(true);
    expect(isRelativePathEscapingParent('..', 'linux')).toBe(true);
    expect(isRelativePathEscapingParent('..data', 'win32')).toBe(false);

    // Case 4r-4f: swapping target between seal/config-switch and commit fails with target identity mismatch, preserves .migration.pending & keeps permanentReadOnly lock
    const { sourceDir: sourceR4fPre } = createIsolatedDir('jsll-s06-pre-cfg-swap-');
    const localCfgR4fPre = path.join(root, 'local-cfg-r4f-pre.json');
    const boxR4fPre = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-s06-r4f-pre-box-'));
    tempRoots.push(boxR4fPre);
    const targetR4fPre = path.join(boxR4fPre, 'target-r4f-pre');
    const displacedR4fPre = path.join(boxR4fPre, 'displaced-r4f-pre');
    const seedR4fPre = createTestHostRuntime({ kind: 'desktop', explicitDataDir: sourceR4fPre });
    seedR4fPre.saveNewSessionDraft('s06-r4f-pre');
    seedR4fPre.dispose();
    const layoutR4fPre = resolveHostDataLayout({ explicitDataDir: sourceR4fPre, testMode: true });
    let errR4fPre: unknown = null;
    try {
      executeDataDirMigration({
        layout: { ...layoutR4fPre, source: 'test-isolated' },
        targetDir: targetR4fPre,
        localConfigPath: localCfgR4fPre,
        workspaceRoots: [layoutR4fPre.defaultWorkspaceDir],
        activeTaskCount: 0,
        walCheckpoint: () => ({ busy: 0, log: 0, checkpointed: 0 }),
        testParentPinPlatformOverride: 'linux',
        onAfterSealBeforeConfigSwitch: () => {
          fs.renameSync(targetR4fPre, displacedR4fPre);
          fs.mkdirSync(targetR4fPre, { recursive: true });
        },
      });
    } catch (err) {
      errR4fPre = err;
    }
    expect(errR4fPre).toBeInstanceOf(Error);
    expect((errR4fPre as { code?: string }).code).toBe('STORAGE_ISOLATION_VIOLATION');
    expect((errR4fPre as Error).message).toMatch(/发生内核身份变化/);
    expect(fs.existsSync(localCfgR4fPre)).toBe(false);
    expect(fs.existsSync(path.join(displacedR4fPre, MIGRATION_PENDING_FILE_NAME))).toBe(true);

    const { sourceDir: sourceR4f } = createIsolatedDir('jsll-s06-commit-swap-');
    const localCfgR4f = path.join(root, 'local-cfg-r4f.json');
    const boxR4f = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-s06-r4f-box-'));
    tempRoots.push(boxR4f);
    const targetR4f = path.join(boxR4f, 'target-r4f');
    const displacedTargetR4f = path.join(boxR4f, 'displaced-target-r4f');
    const seedR4f = createTestHostRuntime({ kind: 'desktop', explicitDataDir: sourceR4f });
    seedR4f.saveNewSessionDraft('s06-commit-swap-r4f');
    seedR4f.dispose();
    const layoutR4f = resolveHostDataLayout({ explicitDataDir: sourceR4f, testMode: true });
    let errR4f: unknown = null;
    let resR4f: ReturnType<typeof executeDataDirMigration> | null = null;
    try {
      resR4f = executeDataDirMigration({
        layout: { ...layoutR4f, source: 'test-isolated' },
        targetDir: targetR4f,
        localConfigPath: localCfgR4f,
        workspaceRoots: [layoutR4f.defaultWorkspaceDir],
        activeTaskCount: 0,
        walCheckpoint: () => ({ busy: 0, log: 0, checkpointed: 0 }),
        testParentPinPlatformOverride: 'linux',
        testOnAfterConfigWriteBeforeFinishCommit: () => {
          fs.renameSync(targetR4f, displacedTargetR4f);
          fs.mkdirSync(targetR4f, { recursive: true });
        },
      });
    } catch (err) {
      errR4f = err;
    }
    expect(resR4f).toBeNull();
    expect(errR4f).toBeInstanceOf(Error);
    expect((errR4f as { code?: string }).code).toBe('STORAGE_ISOLATION_VIOLATION');
    expect((errR4f as Error).message).toMatch(/目标目录身份发生变化/);
    expect((errR4f as Error).message).not.toMatch(/请立即重启应用以切换至新目录/);
    expect(fs.existsSync(path.join(displacedTargetR4f, MIGRATION_PENDING_FILE_NAME))).toBe(true);
    expect(readMigrationLock(sourceR4f)?.permanentReadOnly).toBe(true);
    expect(() => resolveHostDataLayout({ localConfigPath: localCfgR4f })).toThrow(
      /内核身份.*(不符|不一致)|STORAGE_ISOLATION_VIOLATION/,
    );
    expect(() =>
      assertDataDirWritableForRuntime(targetR4f, '启动宿主运行时', { localConfigPath: localCfgR4f }),
    ).toThrow(/内核身份.*(不符|不一致)|拒绝写入/);
    fs.writeFileSync(path.join(targetR4f, TEST_DIR_MARKER_FILE), 'isolated-test-storage\n', 'utf8');
    expect(() =>
      HostAppRuntime.create({
        kind: 'desktop',
        localConfigPath: localCfgR4f,
        testMode: false,
      }),
    ).toThrow(/内核身份.*(不符|不一致)|STORAGE_ISOLATION_VIOLATION/);
    const preResolvedR4f = {
      ...resolveHostDataLayout({ explicitDataDir: targetR4f, testMode: true }),
      source: 'local-config' as const,
    };
    expect(() =>
      HostAppRuntime.create({
        kind: 'desktop',
        preResolvedLayout: preResolvedR4f,
        localConfigPath: localCfgR4f,
        testMode: true,
      }),
    ).toThrow(/内核身份.*(不符|不一致)|STORAGE_ISOLATION_VIOLATION/);

    // Case 4r-4f-2: Read-1 -> Read-2 local-config bypass attempts (delete / strip dataDirIdentity / repoint) MUST fail closed
    const validTargetR4f2 = path.join(boxR4f, 'valid-local-cfg-dir-r4f2');
    fs.mkdirSync(validTargetR4f2, { recursive: true });
    const otherTargetR4f2 = path.join(boxR4f, 'other-local-cfg-dir-r4f2');
    fs.mkdirSync(otherTargetR4f2, { recursive: true });
    const validIdR4f2 = readKernelObjectIdentity(validTargetR4f2);
    const otherIdR4f2 = readKernelObjectIdentity(otherTargetR4f2);
    const localCfgR4f2 = path.join(root, 'local-cfg-r4f2.json');
    fs.writeFileSync(
      localCfgR4f2,
      JSON.stringify({ dataDir: validTargetR4f2, dataDirIdentity: validIdR4f2 }, null, 2),
      'utf8',
    );
    const layoutR4f2Valid = resolveHostDataLayout({ localConfigPath: localCfgR4f2 });
    expect(layoutR4f2Valid.source).toBe('local-config');
    expect(layoutR4f2Valid.localConfigIdentity).toEqual(validIdR4f2);

    fs.rmSync(localCfgR4f2, { force: true });
    expect(() =>
      assertDataDirWritableForRuntime(layoutR4f2Valid.baseDataDir, '启动宿主运行时', {
        localConfigPath: layoutR4f2Valid.localConfigPath,
        expectedLocalConfigIdentity: layoutR4f2Valid.localConfigIdentity,
        requireLocalConfigMatch: true,
      }),
    ).toThrow(/消失或清空|STORAGE_ISOLATION_VIOLATION/);
    expect(() =>
      HostAppRuntime.create({
        kind: 'desktop',
        preResolvedLayout: layoutR4f2Valid,
        localConfigPath: localCfgR4f2,
        testMode: false,
      }),
    ).toThrow(/消失或清空|STORAGE_ISOLATION_VIOLATION/);

    fs.writeFileSync(localCfgR4f2, JSON.stringify({ dataDir: validTargetR4f2 }, null, 2), 'utf8');
    expect(() =>
      assertDataDirWritableForRuntime(layoutR4f2Valid.baseDataDir, '启动宿主运行时', {
        localConfigPath: layoutR4f2Valid.localConfigPath,
        expectedLocalConfigIdentity: layoutR4f2Valid.localConfigIdentity,
        requireLocalConfigMatch: true,
      }),
    ).toThrow(/被移除或篡改|STORAGE_ISOLATION_VIOLATION/);
    expect(() =>
      HostAppRuntime.create({
        kind: 'desktop',
        preResolvedLayout: layoutR4f2Valid,
        localConfigPath: localCfgR4f2,
        testMode: false,
      }),
    ).toThrow(/被移除或篡改|STORAGE_ISOLATION_VIOLATION/);

    fs.writeFileSync(
      localCfgR4f2,
      JSON.stringify({ dataDir: otherTargetR4f2, dataDirIdentity: otherIdR4f2 }, null, 2),
      'utf8',
    );
    expect(() =>
      assertDataDirWritableForRuntime(layoutR4f2Valid.baseDataDir, '启动宿主运行时', {
        localConfigPath: layoutR4f2Valid.localConfigPath,
        expectedLocalConfigIdentity: layoutR4f2Valid.localConfigIdentity,
        requireLocalConfigMatch: true,
      }),
    ).toThrow(/不一致|STORAGE_ISOLATION_VIOLATION/);
    expect(() =>
      HostAppRuntime.create({
        kind: 'desktop',
        preResolvedLayout: layoutR4f2Valid,
        localConfigPath: localCfgR4f2,
        testMode: false,
      }),
    ).toThrow(/不一致|STORAGE_ISOLATION_VIOLATION/);

    // Case 4r-4f-3: CLI lease localConfigCheck & HostAppRuntime.create dir pin protect first write before lease/DB creation
    const validTargetR4f3 = path.join(root, 'valid-local-target-r4f3');
    const otherTargetR4f3 = path.join(root, 'other-local-target-r4f3');
    fs.mkdirSync(validTargetR4f3, { recursive: true });
    fs.mkdirSync(otherTargetR4f3, { recursive: true });
    fs.writeFileSync(path.join(validTargetR4f3, TEST_DIR_MARKER_FILE), 'isolated-test-storage\n', 'utf8');
    const validIdR4f3 = readKernelObjectIdentity(validTargetR4f3);
    const otherIdR4f3 = readKernelObjectIdentity(otherTargetR4f3);
    const localCfgR4f3 = path.join(root, 'local-cfg-r4f3.json');
    fs.writeFileSync(
      localCfgR4f3,
      `${JSON.stringify({ dataDir: validTargetR4f3, dataDirIdentity: validIdR4f3 }, null, 2)}\n`,
      'utf8',
    );
    const localCfgCheckR4f3 = {
      localConfigPath: localCfgR4f3,
      expectedLocalConfigIdentity: validIdR4f3,
      requireLocalConfigMatch: true,
    };
    const leasesDirR4f3 = path.join(validTargetR4f3, '.runtime-writer-leases');

    // (a) Between pin and lease write, local-config disappearing/stripping/repointing aborts BEFORE creating .runtime-writer-leases
    expect(() =>
      acquireRuntimeWriterLease(validTargetR4f3, 'CLI status', {
        localConfigCheck: localCfgCheckR4f3,
        testOnPinnedBeforeWrite: () => {
          fs.rmSync(localCfgR4f3, { force: true });
        },
      }),
    ).toThrow(/消失|被移除|STORAGE_ISOLATION_VIOLATION/);
    expect(fs.existsSync(leasesDirR4f3)).toBe(false);

    fs.writeFileSync(localCfgR4f3, JSON.stringify({ dataDir: validTargetR4f3 }, null, 2), 'utf8');
    expect(() =>
      acquireRuntimeWriterLease(validTargetR4f3, 'CLI status', {
        localConfigCheck: localCfgCheckR4f3,
        testOnPinnedBeforeWrite: () => undefined,
      }),
    ).toThrow(/被移除|篡改|STORAGE_ISOLATION_VIOLATION/);
    expect(fs.existsSync(leasesDirR4f3)).toBe(false);

    fs.writeFileSync(
      localCfgR4f3,
      `${JSON.stringify({ dataDir: validTargetR4f3, dataDirIdentity: validIdR4f3 }, null, 2)}\n`,
      'utf8',
    );
    expect(() =>
      acquireRuntimeWriterLease(validTargetR4f3, 'CLI status', {
        localConfigCheck: localCfgCheckR4f3,
        testOnPinnedBeforeWrite: () => {
          fs.writeFileSync(
            localCfgR4f3,
            `${JSON.stringify({ dataDir: otherTargetR4f3, dataDirIdentity: otherIdR4f3 }, null, 2)}\n`,
            'utf8',
          );
        },
      }),
    ).toThrow(/不一致|STORAGE_ISOLATION_VIOLATION/);
    expect(fs.existsSync(leasesDirR4f3)).toBe(false);

    // (b) HostAppRuntime.create pins local-config target dir against concurrent rename during first write/DB open
    fs.writeFileSync(
      localCfgR4f3,
      `${JSON.stringify({ dataDir: validTargetR4f3, dataDirIdentity: validIdR4f3 }, null, 2)}\n`,
      'utf8',
    );
    const layoutR4f3Valid = resolveHostDataLayout({ localConfigPath: localCfgR4f3, testMode: false });
    const asideTargetR4f3 = path.join(root, 'aside-local-target-r4f3');
    let concurrentRenameErrR4f3: unknown = null;
    const pinnedRuntimeR4f3 = trackRuntime(
      HostAppRuntime.create({
        kind: 'desktop',
        preResolvedLayout: layoutR4f3Valid,
        localConfigPath: localCfgR4f3,
        testMode: false,
        testOnPinnedLocalConfigBeforeWrite: () => {
          try {
            fs.renameSync(validTargetR4f3, asideTargetR4f3);
          } catch (err) {
            concurrentRenameErrR4f3 = err;
          }
        },
      }),
    );
    expect(concurrentRenameErrR4f3).toBeInstanceOf(Error);
    expect(fs.existsSync(asideTargetR4f3)).toBe(false);
    pinnedRuntimeR4f3.dispose();

    // (b2) Legacy local-config WITHOUT dataDirIdentity still pins via observedDataDirIdentity on HostAppRuntime.create
    const legacyTargetR4f3 = path.join(root, 'legacy-local-target-r4f3');
    fs.mkdirSync(legacyTargetR4f3, { recursive: true });
    const legacyLocalCfgR4f3 = path.join(root, 'legacy-local-cfg-r4f3.json');
    fs.writeFileSync(
      legacyLocalCfgR4f3,
      `${JSON.stringify({ dataDir: legacyTargetR4f3 }, null, 2)}\n`,
      'utf8',
    );
    const layoutR4f3Legacy = resolveHostDataLayout({ localConfigPath: legacyLocalCfgR4f3, testMode: false });
    expect(layoutR4f3Legacy.localConfigIdentity).toBeUndefined();
    expect(layoutR4f3Legacy.observedDataDirIdentity).toBeDefined();
    const legacyAsideR4f3 = path.join(root, 'aside-legacy-target-r4f3');
    let legacyRenameErrR4f3: unknown = null;
    if (process.platform === 'win32') {
      const legacyRuntimeR4f3 = trackRuntime(
        HostAppRuntime.create({
          kind: 'desktop',
          preResolvedLayout: layoutR4f3Legacy,
          localConfigPath: legacyLocalCfgR4f3,
          testMode: false,
          testOnPinnedLocalConfigBeforeWrite: () => {
            try {
              fs.renameSync(legacyTargetR4f3, legacyAsideR4f3);
            } catch (err) {
              legacyRenameErrR4f3 = err;
            }
          },
        }),
      );
      expect(legacyRenameErrR4f3).toBeInstanceOf(Error);
      expect(fs.existsSync(legacyAsideR4f3)).toBe(false);
      legacyRuntimeR4f3.dispose();
    } else {
      let postCheckClosed = false;
      expect(() =>
        withPinnedLocalConfigDataDir(
          legacyTargetR4f3,
          layoutR4f3Legacy.observedDataDirIdentity,
          'legacy-posix-postcheck',
          () => ({ ok: true }),
          {
            pinIfExistingWithoutConfigIdentity: true,
            testOnPinnedBeforeWrite: () => {
              fs.renameSync(legacyTargetR4f3, legacyAsideR4f3);
            },
            onPostCheckError: () => {
              postCheckClosed = true;
            },
          },
        ),
      ).toThrow(/替换|不可达|STORAGE_ISOLATION_VIOLATION/);
      expect(postCheckClosed).toBe(true);
    }

    // (c) Real runCli rejects mismatched local-config BEFORE creating .runtime-writer-leases and succeeds when matching
    const cliTargetR4f3 = path.join(root, 'cli-local-target-r4f3');
    fs.mkdirSync(cliTargetR4f3, { recursive: true });
    fs.writeFileSync(path.join(cliTargetR4f3, TEST_DIR_MARKER_FILE), 'isolated-test-storage\n', 'utf8');
    const cliTargetIdR4f3 = readKernelObjectIdentity(cliTargetR4f3);
    const cliAppDataR4f3 = path.join(root, 'cli-appdata-r4f3');
    const cliEnvR4f3 = {
      ...process.env,
      APPDATA: cliAppDataR4f3,
      XDG_CONFIG_HOME: cliAppDataR4f3,
      HOME: cliAppDataR4f3,
    };
    const cliLocalCfgR4f3 = getDefaultLocalConfigPath({ env: cliEnvR4f3 });
    fs.mkdirSync(path.dirname(cliLocalCfgR4f3), { recursive: true });
    fs.writeFileSync(
      cliLocalCfgR4f3,
      `${JSON.stringify({ dataDir: cliTargetR4f3, dataDirIdentity: { dev: '0', ino: '0' } }, null, 2)}\n`,
      'utf8',
    );
    const cliErrLogsR4f3: string[] = [];
    const cliBadCodeR4f3 = await runCli(['status'], {
      env: cliEnvR4f3,
      testMode: false,
      io: { stdout: () => undefined, stderr: (t) => cliErrLogsR4f3.push(t), isTTY: false },
    });
    expect(cliBadCodeR4f3).toBe(1);
    expect(cliErrLogsR4f3.join('')).toMatch(/不一致|数据目录/);
    expect(fs.existsSync(path.join(cliTargetR4f3, '.runtime-writer-leases'))).toBe(false);

    fs.writeFileSync(
      cliLocalCfgR4f3,
      `${JSON.stringify({ dataDir: cliTargetR4f3, dataDirIdentity: cliTargetIdR4f3 }, null, 2)}\n`,
      'utf8',
    );
    const cliOkErrR4f3: string[] = [];
    const cliOkCodeR4f3 = await runCli(['status'], {
      env: cliEnvR4f3,
      testMode: false,
      io: { stdout: () => undefined, stderr: (t) => cliOkErrR4f3.push(t), isTTY: false },
    });
    expect(cliOkErrR4f3.join('')).toBe('');
    expect(cliOkCodeR4f3).toBe(0);

    // Case 4r-4f-4: acquireRuntimeWriterLease & listLiveRuntimeWriterLeases fail-closed on swapped leasesDir or mismatched base identity (P1 #1)
    const boxR4f4 = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-s06-r4f4-box-'));
    tempRoots.push(boxR4f4);
    const leaseTargetR4f4 = path.join(boxR4f4, 'lease-target-r4f4');
    fs.mkdirSync(leaseTargetR4f4, { recursive: true });
    const leaseTargetIdR4f4 = readKernelObjectIdentity(leaseTargetR4f4);
    const foreignBaseR4f4 = path.join(boxR4f4, 'foreign-base-r4f4');
    fs.mkdirSync(foreignBaseR4f4, { recursive: true });
    expect(() =>
      listLiveRuntimeWriterLeases(foreignBaseR4f4, {
        expectedBaseIdentity: leaseTargetIdR4f4,
      }),
    ).toThrow(/内核身份异常|被替换/);
    const leaseAsideDirR4f4 = path.join(leaseTargetR4f4, '.runtime-writer-leases-aside');
    const realLeasesR4f4 = path.join(leaseTargetR4f4, '.runtime-writer-leases');
    let swappedAfterPublish = false;
    let leaseSwapErr: unknown = null;
    try {
      const hR4f4 = acquireRuntimeWriterLease(leaseTargetR4f4, 'swap-test-r4f4', {
        onAfterPublishBeforeRecheck: () => {
          if (swappedAfterPublish) return;
          swappedAfterPublish = true;
          try {
            fs.renameSync(realLeasesR4f4, leaseAsideDirR4f4);
            fs.mkdirSync(realLeasesR4f4, { recursive: true });
          } catch {
            // ignore win32 rename block on pinned dir
          }
        },
      });
      // Win32 pin prevents external dir rename! Verify lease file replacement also trips recheck or clean release
      hR4f4.release();
    } catch (err) {
      leaseSwapErr = err;
    }
    if (process.platform === 'win32') {
      expect(fs.existsSync(leaseAsideDirR4f4)).toBe(false);
    } else {
      expect(leaseSwapErr).toBeInstanceOf(Error);
    }
    // Simulate lease file replacement under publish hook (works cross-platform)
    const decoyLeaseR4f4 = path.join(boxR4f4, 'decoy-lease.json');
    fs.writeFileSync(decoyLeaseR4f4, '{"pid":1,"purpose":"decoy","acquiredAt":"2026-11-27T00:00:00Z"}\n', 'utf8');
    let fileSwapErr: unknown = null;
    try {
      const h2R4f4 = acquireRuntimeWriterLease(leaseTargetR4f4, 'file-swap-r4f4', {
        onAfterPublishBeforeRecheck: () => {
          const files = fs.readdirSync(realLeasesR4f4).filter((n) => n.endsWith('.json'));
          for (const f of files) {
            const fp = path.join(realLeasesR4f4, f);
            try {
              fs.unlinkSync(fp);
              fs.copyFileSync(decoyLeaseR4f4, fp);
            } catch {
              // fallback: replace inside non-locked case
            }
          }
        },
      });
      h2R4f4.release();
    } catch (err) {
      fileSwapErr = err;
    }
    expect(fileSwapErr).toBeInstanceOf(Error);
    expect((fileSwapErr as { code?: string }).code).toBe('STORAGE_ISOLATION_VIOLATION');
    // Decoy replacement file must NOT have been deleted by safeUnlinkOwnedLease because inode changed
    const remainingJsonR4f4 = fs.readdirSync(realLeasesR4f4).filter((n) => n.endsWith('.json'));
    expect(remainingJsonR4f4.length).toBe(1);
    expect(fs.readFileSync(path.join(realLeasesR4f4, remainingJsonR4f4[0]!), 'utf8')).toContain('decoy');
}
