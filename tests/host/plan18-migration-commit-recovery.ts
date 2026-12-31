import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect } from 'vitest';
import { createTestHostRuntime } from '../../src/host/app-runtime.js';
import {
  MIGRATION_PENDING_FILE_NAME, POSIX_FINALIZE_SWITCHED_PENDING_PY,
  assertDataDirWritableForRuntime, ensureHostDirectories, inspectMigrationPendingMarker,
  readKernelObjectIdentity, readMigrationLock, resolveHostDataLayout,
} from '../../src/host/data-dir.js';
import { POSIX_PARENT_PIN_PY, executeDataDirMigration } from '../../src/host/data-dir-migration.js';
import { IPC_CHANNELS, type IpcEnvelope } from '../../src/host/ipc-channels.js';
import {
  registerDesktopIpcHandlers, type DesktopHostActions, type IpcMainLike,
  type IpcTargetWebContents,
} from '../../src/host/ipc-router.js';
import type { IpcInvokeEventLike } from '../../src/host/ipc-security.js';
import { tempRoots, createIsolatedDir, trackRuntime } from './plan18-migration-harness.js';

export async function runMigrationCommitAndRecovery(root: string) {
    // Case 4r-6a (Win32): failure deleting .migration.pending in cmdFinishCommitFile MUST NOT be swallowed or return migrated:true
    if (process.platform === 'win32') {
      const { sourceDir: sourceR6a } = createIsolatedDir('jsll-s06-commit-fail-');
      const localCfgR6a = path.join(root, 'local-cfg-r6a.json');
      const boxR6a = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-s06-r6a-box-'));
      tempRoots.push(boxR6a);
      const targetR6a = path.join(boxR6a, 'target-r6a');
      const seedR6a = createTestHostRuntime({ kind: 'desktop', explicitDataDir: sourceR6a });
      seedR6a.saveNewSessionDraft('s06-commit-fail-r6a');
      seedR6a.dispose();
      const layoutR6a = resolveHostDataLayout({ explicitDataDir: sourceR6a, testMode: true });
      let errR6a: unknown = null;
      let resultR6a: unknown = null;
      try {
        resultR6a = executeDataDirMigration({
          layout: { ...layoutR6a, source: 'test-isolated' },
          targetDir: targetR6a,
          localConfigPath: localCfgR6a,
          workspaceRoots: [layoutR6a.defaultWorkspaceDir],
          activeTaskCount: 0,
          walCheckpoint: () => ({ busy: 0, log: 0, checkpointed: 0 }),
          testFailFinishCommitPendingDelete: true,
        });
      } catch (err) {
        errR6a = err;
      }
      expect(resultR6a).toBeNull();
      expect(errR6a).toBeInstanceOf(Error);
      expect((errR6a as { code?: string }).code).toBe('STORAGE_ISOLATION_VIOLATION');
      expect((errR6a as Error).message).toMatch(/TEST_INJECTED_FINISH_COMMIT_FAILURE|迁移提交收尾/);
      expect(readMigrationLock(sourceR6a)?.permanentReadOnly).toBe(true);

      // Case 4r-6b (Win32): corrupt/timeout ack after rename MUST still trigger rollback of targetDir
      const { sourceDir: sourceR6b } = createIsolatedDir('jsll-s06-corrupt-ack-');
      const localCfgR6b = path.join(root, 'local-cfg-r6b.json');
      const boxR6b = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-s06-r6b-box-'));
      tempRoots.push(boxR6b);
      const targetR6b = path.join(boxR6b, 'target-r6b');
      const seedR6b = createTestHostRuntime({ kind: 'desktop', explicitDataDir: sourceR6b });
      seedR6b.saveNewSessionDraft('s06-corrupt-ack-r6b');
      seedR6b.dispose();
      const layoutR6b = resolveHostDataLayout({ explicitDataDir: sourceR6b, testMode: true });
      let errR6b: unknown = null;
      try {
        executeDataDirMigration({
          layout: { ...layoutR6b, source: 'test-isolated' },
          targetDir: targetR6b,
          localConfigPath: localCfgR6b,
          workspaceRoots: [layoutR6b.defaultWorkspaceDir],
          activeTaskCount: 0,
          walCheckpoint: () => ({ busy: 0, log: 0, checkpointed: 0 }),
          testSimulateRenameAckCorrupt: true,
        });
      } catch (err) {
        errR6b = err;
      }
      expect(errR6b).toBeInstanceOf(Error);
      expect((errR6b as { code?: string }).code).toBe('STORAGE_ISOLATION_VIOLATION');
      expect(fs.existsSync(targetR6b)).toBe(false);
      const recoveredR6b = trackRuntime(
        createTestHostRuntime({
          kind: 'desktop',
          explicitDataDir: sourceR6b,
          localConfigPath: localCfgR6b,
        }),
      );
      expect(recoveredR6b.getNewSessionDraft()).toBe('s06-corrupt-ack-r6b');
      recoveredR6b.dispose();

      // Case 4r-6b-2 (Win32): valid JSON missing boolean ok field MUST trigger pinUnresponsive rollback
      const { sourceDir: sourceR6b2 } = createIsolatedDir('jsll-s06-invalid-schema-ack-');
      const localCfgR6b2 = path.join(root, 'local-cfg-r6b2.json');
      const boxR6b2 = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-s06-r6b2-box-'));
      tempRoots.push(boxR6b2);
      const targetR6b2 = path.join(boxR6b2, 'target-r6b2');
      const seedR6b2 = createTestHostRuntime({ kind: 'desktop', explicitDataDir: sourceR6b2 });
      seedR6b2.saveNewSessionDraft('s06-invalid-schema-r6b2');
      seedR6b2.dispose();
      const layoutR6b2 = resolveHostDataLayout({ explicitDataDir: sourceR6b2, testMode: true });
      let errR6b2: unknown = null;
      try {
        executeDataDirMigration({
          layout: { ...layoutR6b2, source: 'test-isolated' },
          targetDir: targetR6b2,
          localConfigPath: localCfgR6b2,
          workspaceRoots: [layoutR6b2.defaultWorkspaceDir],
          activeTaskCount: 0,
          walCheckpoint: () => ({ busy: 0, log: 0, checkpointed: 0 }),
          testSimulateRenameAckMode: 'invalid-schema',
        });
      } catch (err) {
        errR6b2 = err;
      }
      expect(errR6b2).toBeInstanceOf(Error);
      expect((errR6b2 as { code?: string }).code).toBe('STORAGE_ISOLATION_VIOLATION');
      expect(fs.existsSync(targetR6b2)).toBe(false);
      const recoveredR6b2 = trackRuntime(
        createTestHostRuntime({
          kind: 'desktop',
          explicitDataDir: sourceR6b2,
          localConfigPath: localCfgR6b2,
        }),
      );
      expect(recoveredR6b2.getNewSessionDraft()).toBe('s06-invalid-schema-r6b2');
      recoveredR6b2.dispose();

      // Case 4r-6b-3 (Win32): missing lockSealed, contradictory ok=true, AND contradictory quarantined=true without renamedToTarget MUST all fail-closed
      for (const ackMode of ['missing-lock-sealed', 'contradictory-ok-true', 'contradictory-quarantined'] as const) {
        const { sourceDir: sourceR6b3 } = createIsolatedDir(`jsll-s06-${ackMode}-`);
        const localCfgR6b3 = path.join(root, `local-cfg-r6b3-${ackMode}.json`);
        const boxR6b3 = fs.mkdtempSync(path.join(os.tmpdir(), `jsll-s06-r6b3-${ackMode}-`));
        tempRoots.push(boxR6b3);
        const targetR6b3 = path.join(boxR6b3, `target-r6b3-${ackMode}`);
        const seedR6b3 = createTestHostRuntime({ kind: 'desktop', explicitDataDir: sourceR6b3 });
        seedR6b3.saveNewSessionDraft(`s06-${ackMode}`);
        seedR6b3.dispose();
        const layoutR6b3 = resolveHostDataLayout({ explicitDataDir: sourceR6b3, testMode: true });
        let errR6b3: unknown = null;
        try {
          executeDataDirMigration({
            layout: { ...layoutR6b3, source: 'test-isolated' },
            targetDir: targetR6b3,
            localConfigPath: localCfgR6b3,
            workspaceRoots: [layoutR6b3.defaultWorkspaceDir],
            activeTaskCount: 0,
            walCheckpoint: () => ({ busy: 0, log: 0, checkpointed: 0 }),
            testSimulateRenameAckMode: ackMode,
          });
        } catch (err) {
          errR6b3 = err;
        }
        expect(errR6b3).toBeInstanceOf(Error);
        expect((errR6b3 as { code?: string }).code).toBe('STORAGE_ISOLATION_VIOLATION');
        expect((errR6b3 as { pinUnresponsive?: boolean }).pinUnresponsive).toBe(true);
        if (ackMode === 'missing-lock-sealed') {
          expect((errR6b3 as Error).message).toMatch(/缺少.*lockSealed/);
        } else {
          expect((errR6b3 as Error).message).toMatch(/自相矛盾|已隔离/);
        }
        expect(fs.existsSync(targetR6b3)).toBe(false);
        const recoveredR6b3 = trackRuntime(
          createTestHostRuntime({
            kind: 'desktop',
            explicitDataDir: sourceR6b3,
            localConfigPath: localCfgR6b3,
          }),
        );
        expect(recoveredR6b3.getNewSessionDraft()).toBe(`s06-${ackMode}`);
        recoveredR6b3.dispose();
      }

      // Case 4r-6c (Win32): ack timeout followed by late rename MUST stop daemon BEFORE probing & still roll back targetDir
      const { sourceDir: sourceR6c } = createIsolatedDir('jsll-s06-timeout-late-ren-');
      const localCfgR6c = path.join(root, 'local-cfg-r6c.json');
      const boxR6c = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-s06-r6c-box-'));
      tempRoots.push(boxR6c);
      const targetR6c = path.join(boxR6c, 'target-r6c');
      const seedR6c = createTestHostRuntime({ kind: 'desktop', explicitDataDir: sourceR6c });
      seedR6c.saveNewSessionDraft('s06-timeout-late-r6c');
      seedR6c.dispose();
      const layoutR6c = resolveHostDataLayout({ explicitDataDir: sourceR6c, testMode: true });
      let errR6c: unknown = null;
      try {
        executeDataDirMigration({
          layout: { ...layoutR6c, source: 'test-isolated' },
          targetDir: targetR6c,
          localConfigPath: localCfgR6c,
          workspaceRoots: [layoutR6c.defaultWorkspaceDir],
          activeTaskCount: 0,
          walCheckpoint: () => ({ busy: 0, log: 0, checkpointed: 0 }),
          testSimulateRenameAckMode: 'timeout-late-rename',
          testRenameAckTimeoutMs: 120,
        });
      } catch (err) {
        errR6c = err;
      }
      expect(errR6c).toBeInstanceOf(Error);
      expect((errR6c as { code?: string }).code).toBe('STORAGE_ISOLATION_VIOLATION');
      expect(fs.existsSync(targetR6c)).toBe(false);
      const recoveredR6c = trackRuntime(
        createTestHostRuntime({
          kind: 'desktop',
          explicitDataDir: sourceR6c,
          localConfigPath: localCfgR6c,
        }),
      );
      expect(recoveredR6c.getNewSessionDraft()).toBe('s06-timeout-late-r6c');
      recoveredR6c.dispose();

      // Case 4r-6d (Win32): failure to confirm pin daemon stop MUST abort before target/staging probing or cleanup
      const { sourceDir: sourceR6d } = createIsolatedDir('jsll-s06-kill-fail-');
      const localCfgR6d = path.join(root, 'local-cfg-r6d.json');
      const boxR6d = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-s06-r6d-box-'));
      tempRoots.push(boxR6d);
      const targetR6d = path.join(boxR6d, 'target-r6d');
      const seedR6d = createTestHostRuntime({ kind: 'desktop', explicitDataDir: sourceR6d });
      seedR6d.saveNewSessionDraft('s06-kill-fail-r6d');
      seedR6d.dispose();
      const layoutR6d = resolveHostDataLayout({ explicitDataDir: sourceR6d, testMode: true });
      let errR6d: unknown = null;
      try {
        executeDataDirMigration({
          layout: { ...layoutR6d, source: 'test-isolated' },
          targetDir: targetR6d,
          localConfigPath: localCfgR6d,
          workspaceRoots: [layoutR6d.defaultWorkspaceDir],
          activeTaskCount: 0,
          walCheckpoint: () => ({ busy: 0, log: 0, checkpointed: 0 }),
          testSimulateRenameAckMode: 'timeout-late-rename',
          testRenameAckTimeoutMs: 80,
          testPinStopTimeoutMs: 50,
          testSimulatePinKillFail: true,
        });
      } catch (err) {
        errR6d = err;
      }
      expect(errR6d).toBeInstanceOf(Error);
      expect((errR6d as { code?: string }).code).toBe('STORAGE_ISOLATION_VIOLATION');
      expect((errR6d as Error).message).toMatch(/无法确认锁定守护进程已停止/);
      expect(fs.existsSync(localCfgR6d)).toBe(false);
      expect(fs.readdirSync(boxR6d).some((entry) => entry.startsWith('target-r6d.staging-'))).toBe(
        true,
      );
      const recoveredR6d = trackRuntime(
        createTestHostRuntime({
          kind: 'desktop',
          explicitDataDir: sourceR6d,
          localConfigPath: localCfgR6d,
        }),
      );
      expect(recoveredR6d.getNewSessionDraft()).toBe('s06-kill-fail-r6d');
      recoveredR6d.dispose();

      // Case 4r-6e (Win32): pinUnresponsive during removeEmptyTargetDir OR unpinTarget MUST stop daemon & skip cleanup before confirmation
      const { sourceDir: sourceR6e1 } = createIsolatedDir('jsll-s06-rem-unresp-');
      const localCfgR6e1 = path.join(root, 'local-cfg-r6e1.json');
      const boxR6e1 = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-s06-r6e1-box-'));
      tempRoots.push(boxR6e1);
      const targetR6e1 = path.join(boxR6e1, 'target-r6e1');
      fs.mkdirSync(targetR6e1, { recursive: true });
      const seedR6e1 = createTestHostRuntime({ kind: 'desktop', explicitDataDir: sourceR6e1 });
      seedR6e1.saveNewSessionDraft('s06-rem-unresp-r6e1');
      seedR6e1.dispose();
      const layoutR6e1 = resolveHostDataLayout({ explicitDataDir: sourceR6e1, testMode: true });
      let errR6e1: unknown = null;
      try {
        executeDataDirMigration({
          layout: { ...layoutR6e1, source: 'test-isolated' },
          targetDir: targetR6e1,
          localConfigPath: localCfgR6e1,
          workspaceRoots: [layoutR6e1.defaultWorkspaceDir],
          activeTaskCount: 0,
          walCheckpoint: () => ({ busy: 0, log: 0, checkpointed: 0 }),
          testSimulateRemoveEmptyPinUnresponsive: true,
          testPinStopTimeoutMs: 50,
          testSimulatePinKillFail: true,
        });
      } catch (err) {
        errR6e1 = err;
      }
      expect(errR6e1).toBeInstanceOf(Error);
      expect((errR6e1 as { code?: string }).code).toBe('STORAGE_ISOLATION_VIOLATION');
      expect((errR6e1 as Error).message).toMatch(/无法确认锁定守护进程已停止/);
      expect(fs.existsSync(localCfgR6e1)).toBe(false);
      expect(
        fs.readdirSync(boxR6e1).some((entry) => entry.startsWith('target-r6e1.staging-')),
      ).toBe(true);
      expect(fs.existsSync(targetR6e1)).toBe(true);

      const { sourceDir: sourceR6e2 } = createIsolatedDir('jsll-s06-unpin-unresp-');
      const localCfgR6e2 = path.join(root, 'local-cfg-r6e2.json');
      const boxR6e2 = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-s06-r6e2-box-'));
      tempRoots.push(boxR6e2);
      const targetR6e2 = path.join(boxR6e2, 'target-r6e2');
      const seedR6e2 = createTestHostRuntime({ kind: 'desktop', explicitDataDir: sourceR6e2 });
      seedR6e2.saveNewSessionDraft('s06-unpin-unresp-r6e2');
      seedR6e2.dispose();
      const layoutR6e2 = resolveHostDataLayout({ explicitDataDir: sourceR6e2, testMode: true });
      let errR6e2: unknown = null;
      try {
        executeDataDirMigration({
          layout: { ...layoutR6e2, source: 'test-isolated' },
          targetDir: targetR6e2,
          localConfigPath: localCfgR6e2,
          workspaceRoots: [layoutR6e2.defaultWorkspaceDir],
          activeTaskCount: 0,
          walCheckpoint: () => ({ busy: 0, log: 0, checkpointed: 0 }),
          onAfterSealBeforeConfigSwitch: () => {
            throw new Error('abort-before-commit-r6e2');
          },
          testSimulateUnpinPinUnresponsive: true,
          testPinStopTimeoutMs: 50,
          testSimulatePinKillFail: true,
        });
      } catch (err) {
        errR6e2 = err;
      }
      expect(errR6e2).toBeInstanceOf(Error);
      expect((errR6e2 as { code?: string }).code).toBe('STORAGE_ISOLATION_VIOLATION');
      expect((errR6e2 as Error).message).toMatch(/无法确认锁定守护进程已停止/);
      expect(fs.existsSync(localCfgR6e2)).toBe(false);
      expect(fs.existsSync(path.join(targetR6e2, MIGRATION_PENDING_FILE_NAME))).toBe(true);

      // Case 4r-6e-2: post-delete pinUnresponsive timeout AFTER empty target removal restores empty shell once daemon stop confirms
      const { sourceDir: sourceR6e3 } = createIsolatedDir('jsll-s06-rem-after-del-');
      const localCfgR6e3 = path.join(root, 'local-cfg-r6e3.json');
      const boxR6e3 = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-s06-r6e3-box-'));
      tempRoots.push(boxR6e3);
      const targetR6e3 = path.join(boxR6e3, 'target-r6e3');
      fs.mkdirSync(targetR6e3, { recursive: true });
      const seedR6e3 = createTestHostRuntime({ kind: 'desktop', explicitDataDir: sourceR6e3 });
      seedR6e3.saveNewSessionDraft('s06-rem-after-del-r6e3');
      seedR6e3.dispose();
      const layoutR6e3 = resolveHostDataLayout({ explicitDataDir: sourceR6e3, testMode: true });
      let errR6e3: unknown = null;
      try {
        executeDataDirMigration({
          layout: { ...layoutR6e3, source: 'test-isolated' },
          targetDir: targetR6e3,
          localConfigPath: localCfgR6e3,
          workspaceRoots: [layoutR6e3.defaultWorkspaceDir],
          activeTaskCount: 0,
          walCheckpoint: () => ({ busy: 0, log: 0, checkpointed: 0 }),
          testSimulateRemoveEmptyAfterDeletePinUnresponsive: true,
        });
      } catch (err) {
        errR6e3 = err;
      }
      expect(errR6e3).toBeInstanceOf(Error);
      expect((errR6e3 as { code?: string }).code).toBe('STORAGE_ISOLATION_VIOLATION');
      expect((errR6e3 as Error).message).toMatch(/移除空目录后应答无响应/);
      expect(fs.existsSync(localCfgR6e3)).toBe(false);
      expect(fs.existsSync(targetR6e3)).toBe(true);
      expect(fs.lstatSync(targetR6e3).isDirectory()).toBe(true);
      expect(fs.readdirSync(targetR6e3)).toEqual([]);
    }

    // Case 4r-6e-3: parent directory identity swap after daemon exit refuses blind mkdirSync empty-shell recreate (P2 #4)
    const { sourceDir: sourceR6e4 } = createIsolatedDir('jsll-s06-parent-swap-shell-');
    const localCfgR6e4 = path.join(root, 'local-cfg-r6e4.json');
    const boxR6e4Outer = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-s06-r6e4-outer-'));
    tempRoots.push(boxR6e4Outer);
    const parentR6e4 = path.join(boxR6e4Outer, 'parent-r6e4');
    const parentSwappedAsideR6e4 = path.join(boxR6e4Outer, 'parent-r6e4-aside');
    const targetR6e4 = path.join(parentR6e4, 'target-r6e4');
    fs.mkdirSync(targetR6e4, { recursive: true });
    const seedR6e4 = createTestHostRuntime({ kind: 'desktop', explicitDataDir: sourceR6e4 });
    seedR6e4.saveNewSessionDraft('s06-parent-swap-r6e4');
    seedR6e4.dispose();
    const layoutR6e4 = resolveHostDataLayout({ explicitDataDir: sourceR6e4, testMode: true });
    let errR6e4: unknown = null;
    try {
      executeDataDirMigration({
        layout: { ...layoutR6e4, source: 'test-isolated' },
        targetDir: targetR6e4,
        localConfigPath: localCfgR6e4,
        workspaceRoots: [layoutR6e4.defaultWorkspaceDir],
        activeTaskCount: 0,
        walCheckpoint: () => ({ busy: 0, log: 0, checkpointed: 0 }),
        testSimulateRemoveEmptyPinUnresponsive: true,
        onBeforeCatchCleanup: () => {
          fs.renameSync(parentR6e4, parentSwappedAsideR6e4);
          fs.mkdirSync(parentR6e4, { recursive: true });
        },
      });
    } catch (err) {
      errR6e4 = err;
    }
    expect(errR6e4).toBeInstanceOf(Error);
    expect((errR6e4 as { code?: string }).code).toBe('STORAGE_ISOLATION_VIOLATION');
    expect((errR6e4 as Error).message).toMatch(/内核身份发生变化|重建.*失败/);
    expect(fs.existsSync(targetR6e4)).toBe(false);

    // Case 4r-6f: local-config switched + finishCommitAndDeletePending failure MUST already lock SQLite query_only against IPC & direct DB writes
    const { sourceDir: sourceR6f } = createIsolatedDir('jsll-s06-cfg-queryonly-');
    const boxR6f = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-s06-r6f-box-'));
    tempRoots.push(boxR6f);
    const targetR6f = path.join(boxR6f, 'target-r6f');
    const runtimeR6f = trackRuntime(
      createTestHostRuntime({ kind: 'desktop', explicitDataDir: sourceR6f }),
    );
    const sessR6f = runtimeR6f.service.createSession({
      title: 'before-config-switch-r6f',
      workspaceRoot: runtimeR6f.layout.defaultWorkspaceDir,
      permissionMode: 'full',
    });
    const handlersR6f = new Map<
      string,
      (event: IpcInvokeEventLike, ...args: unknown[]) => Promise<unknown> | unknown
    >();
    const ipcMainR6f: IpcMainLike = {
      handle(channel, listener) {
        handlersR6f.set(channel, listener);
      },
      removeHandler(channel) {
        handlersR6f.delete(channel);
      },
    };
    const allowedUrlR6f = 'http://127.0.0.1:5173/';
    const mainFrameR6f = { url: allowedUrlR6f };
    const wcR6f: IpcTargetWebContents = {
      id: 2,
      mainFrame: mainFrameR6f,
      getURL: () => allowedUrlR6f,
      send: () => undefined,
    };
    const hostActionsR6f: DesktopHostActions = {
      getAppInfo: () => runtimeR6f.getAppInfo(),
      pickDirectory: async () => ({ canceled: true, path: null }),
      pickWallpaperVideo: async () => ({ canceled: true, token: null }),
      getSettings: () => runtimeR6f.getSettings(),
      updateSettings: (patch) => runtimeR6f.updateSettings(patch),
      listAvailableShells: () => ['powershell'],
      listModelMetadata: async () => [],
      refreshProviderModels: async () => ({ ok: false, models: [], message: 'stub' }),
      testProviderConnection: async () => ({
        ok: false,
        status: 'unsupported',
        providerId: 'deepseek',
        modelId: null,
        message: 'stub',
        latencyMs: null,
        checkedAt: new Date().toISOString(),
      }),
      probeProviderProtocols: async () => ({ ok: false, message: 'stub', faces: [] }),
      getPendingApprovals: () => [],
      copyText: () => undefined,
      copyImage: () => undefined,
      openExternal: () => undefined,
      pickAttachmentFiles: async () => ({ canceled: true, paths: [] }),
      savePastedImage: async () => ({ path: null, error: 'stub' }),
      minimizeWindow: () => undefined,
      toggleMaximizeWindow: () => false,
      closeWindow: () => undefined,
      isWindowMaximized: () => false,
      setTitleBarOverlayColors: () => undefined,
      pathPolicy: runtimeR6f.pathPolicy,
      getExtraRoots: () => [],
      getNewSessionDraft: () => runtimeR6f.getNewSessionDraft(),
      saveNewSessionDraft: (input) => runtimeR6f.saveNewSessionDraft(input.text),
      migrateDataDir: (input) =>
        runtimeR6f.migrateDataDir(input.targetDir, { newSessionDraft: input.newSessionDraft }),
      registerMediaFile: () => 'jiushililu-media://file/stub',
      registerInlineMediaFile: () => 'jiushililu-media://file/stub',
    };
    const routerR6f = registerDesktopIpcHandlers({
      ipcMain: ipcMainR6f,
      service: runtimeR6f.service,
      hostActions: hostActionsR6f,
      getWindowWebContents: () => wcR6f,
      allowedOriginConfig: { devServerUrl: allowedUrlR6f },
    });
    let errR6f: unknown = null;
    try {
      runtimeR6f.migrateDataDir(targetR6f, { testFailFinishCommitPendingDelete: true });
    } catch (err) {
      errR6f = err;
    }
    expect(errR6f).toBeInstanceOf(Error);
    expect((errR6f as { code?: string }).code).toBe('STORAGE_ISOLATION_VIOLATION');
    expect((errR6f as Error).message).toMatch(/TEST_INJECTED_FINISH_COMMIT_FAILURE|迁移提交收尾/);
    expect(readMigrationLock(sourceR6f)?.permanentReadOnly).toBe(true);
    const renameFnR6f = handlersR6f.get(IPC_CHANNELS.SESSION_RENAME);
    expect(renameFnR6f).toBeDefined();
    const renameIpcResR6f = (await renameFnR6f!(
      { sender: wcR6f, senderFrame: mainFrameR6f },
      { sessionId: sessR6f.id, title: 'blocked-ipc-rename-r6f' },
    )) as IpcEnvelope<unknown>;
    expect(renameIpcResR6f.ok).toBe(false);
    expect(JSON.stringify(renameIpcResR6f)).toMatch(/readonly/i);
    expect(() =>
      (
        runtimeR6f as unknown as {
          storage: { renameSession: (id: string, title: string) => unknown };
        }
      ).storage.renameSession(sessR6f.id, 'blocked-direct-rename-r6f'),
    ).toThrow(/readonly/);
    expect(runtimeR6f.service.getSessionDetail(sessR6f.id)?.session.title).toBe(
      'before-config-switch-r6f',
    );
    routerR6f.dispose();

    // Case 4r-6g: committed receipt validation is identity/path-bound & unconfirmed finish-commit daemon stop never reports migrated=true
    const boxR6g = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-s06-r6g-box-'));
    tempRoots.push(boxR6g);
    const committedDirR6g = path.join(boxR6g, 'committed-target-r6g');
    fs.mkdirSync(committedDirR6g, { recursive: true });
    const committedIdR6g = readKernelObjectIdentity(committedDirR6g);
    const committedPendingPathR6g = path.join(committedDirR6g, MIGRATION_PENDING_FILE_NAME);
    const writeCommittedReceiptR6g = (override: Partial<{ targetDataDir: string; ino: string }>) => {
      fs.writeFileSync(
        committedPendingPathR6g,
        `${JSON.stringify(
          {
            schemaVersion: 2,
            status: 'committed',
            migrationNonce: 'nonce-r6g-committed',
            targetDataDir: override.targetDataDir ?? committedDirR6g,
            targetDirIdentity: {
              dev: committedIdR6g.dev,
              ino: override.ino ?? committedIdR6g.ino,
            },
            committedAt: new Date().toISOString(),
          },
          null,
          2,
        )}\n`,
        'utf8',
      );
    };
    writeCommittedReceiptR6g({});
    expect(inspectMigrationPendingMarker(committedDirR6g).status).toBe('committed');
    expect(() => assertDataDirWritableForRuntime(committedDirR6g, '启动宿主运行时')).not.toThrow();

    writeCommittedReceiptR6g({ ino: '999999999999999' });
    expect(inspectMigrationPendingMarker(committedDirR6g).status).toBe('invalid');
    expect(() => assertDataDirWritableForRuntime(committedDirR6g, '启动宿主运行时')).toThrow(/异常|拒绝/);

    writeCommittedReceiptR6g({ targetDataDir: path.join(boxR6g, 'different-target-r6g') });
    expect(inspectMigrationPendingMarker(committedDirR6g).status).toBe('invalid');
    expect(() => assertDataDirWritableForRuntime(committedDirR6g, '启动宿主运行时')).toThrow(/异常|拒绝/);

    const { sourceDir: sourceR6gStop } = createIsolatedDir('jsll-s06-fin-stop-fail-');
    const localCfgR6gStop = path.join(root, 'local-cfg-r6g-stop.json');
    const targetR6gStop = path.join(boxR6g, 'target-r6g-stop');
    const seedR6gStop = createTestHostRuntime({ kind: 'desktop', explicitDataDir: sourceR6gStop });
    seedR6gStop.saveNewSessionDraft('s06-fin-stop-fail-r6g');
    seedR6gStop.dispose();
    const layoutR6gStop = resolveHostDataLayout({ explicitDataDir: sourceR6gStop, testMode: true });
    let errR6gStop: unknown = null;
    let resR6gStop: unknown = null;
    try {
      resR6gStop = executeDataDirMigration({
        layout: { ...layoutR6gStop, source: 'test-isolated' },
        targetDir: targetR6gStop,
        localConfigPath: localCfgR6gStop,
        workspaceRoots: [layoutR6gStop.defaultWorkspaceDir],
        activeTaskCount: 0,
        walCheckpoint: () => ({ busy: 0, log: 0, checkpointed: 0 }),
        testSimulateFinishCommitStopFail: true,
      });
    } catch (err) {
      errR6gStop = err;
    }
    expect(resR6gStop).toBeNull();
    expect(errR6gStop).toBeInstanceOf(Error);
    expect((errR6gStop as { code?: string }).code).toBe('STORAGE_ISOLATION_VIOLATION');
    expect((errR6gStop as Error).message).toMatch(/PIN_DAEMON_STOP_UNCONFIRMED|无法确认/);
    expect(fs.existsSync(localCfgR6gStop)).toBe(true);
    expect(readMigrationLock(sourceR6gStop)?.permanentReadOnly).toBe(true);

    // P2 #1: ACK timeout at finishCommitAndDeletePending + release failure MUST route to PIN_DAEMON_STOP_UNCONFIRMED (never '请立即重启应用以切换至新目录')
    const { sourceDir: sourceR6gAck } = createIsolatedDir('jsll-s06-fin-ack-timeout-');
    const localCfgR6gAck = path.join(root, 'local-cfg-r6g-ack.json');
    const targetR6gAck = path.join(boxR6g, 'target-r6g-ack');
    const seedR6gAck = createTestHostRuntime({ kind: 'desktop', explicitDataDir: sourceR6gAck });
    seedR6gAck.saveNewSessionDraft('s06-fin-ack-timeout-r6g');
    seedR6gAck.dispose();
    const layoutR6gAck = resolveHostDataLayout({ explicitDataDir: sourceR6gAck, testMode: true });
    let errR6gAck: unknown = null;
    try {
      executeDataDirMigration({
        layout: { ...layoutR6gAck, source: 'test-isolated' },
        targetDir: targetR6gAck,
        localConfigPath: localCfgR6gAck,
        workspaceRoots: [layoutR6gAck.defaultWorkspaceDir],
        activeTaskCount: 0,
        walCheckpoint: () => ({ busy: 0, log: 0, checkpointed: 0 }),
        testSimulateFinishCommitAckTimeout: true,
        testPinStopTimeoutMs: 50,
        testSimulatePinKillFail: true,
      });
    } catch (err) {
      errR6gAck = err;
    }
    expect(errR6gAck).toBeInstanceOf(Error);
    expect((errR6gAck as { code?: string }).code).toBe('STORAGE_ISOLATION_VIOLATION');
    expect((errR6gAck as Error).message).toMatch(/PIN_DAEMON_STOP_UNCONFIRMED|无法确认/);
    expect((errR6gAck as Error).message).not.toContain('请立即重启应用以切换至新目录');

    // Case 4r-6h: switchedHere startup rejects live daemonPid OR locked .migration.pending, and atomically finalizes when unlocked & dead (P1 #6)
    const { sourceDir: sourceR6h } = createIsolatedDir('jsll-s06-switched-r6h-');
    const boxR6h = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-s06-r6h-box-'));
    tempRoots.push(boxR6h);
    const targetR6h = path.join(boxR6h, 'target-r6h');
    const localCfgR6h = path.join(root, 'local-cfg-r6h.json');
    const layoutR6h = resolveHostDataLayout({ explicitDataDir: sourceR6h, testMode: true });
    ensureHostDirectories(layoutR6h);
    const resR6h = executeDataDirMigration({
      layout: { ...layoutR6h, source: 'test-isolated' },
      targetDir: targetR6h,
      localConfigPath: localCfgR6h,
      workspaceRoots: [layoutR6h.defaultWorkspaceDir],
      activeTaskCount: 0,
      walCheckpoint: () => ({ busy: 0, log: 0, checkpointed: 0 }),
    });
    expect(resR6h.migrated).toBe(true);
    const targetIdR6h = readKernelObjectIdentity(targetR6h);
    const pendingPathR6h = path.join(targetR6h, MIGRATION_PENDING_FILE_NAME);
    const writePendingR6h = (pids: { pid: number; daemonPid?: number }) => {
      fs.writeFileSync(
        pendingPathR6h,
        `${JSON.stringify(
          {
            schemaVersion: 2,
            migrationNonce: 'nonce-r6h-switched',
            sourceDataDir: sourceR6h,
            targetDataDir: targetR6h,
            localConfigPath: localCfgR6h,
            previousConfigDataDir: null,
            targetPreExisted: false,
            targetDirIdentity: targetIdR6h,
            pid: pids.pid,
            ...(pids.daemonPid !== undefined ? { daemonPid: pids.daemonPid } : {}),
            createdAt: new Date().toISOString(),
            files: [],
            directories: [],
          },
          null,
          2,
        )}\n`,
        'utf8',
      );
    };
    writePendingR6h({ pid: 999999, daemonPid: process.pid });
    expect(() =>
      assertDataDirWritableForRuntime(targetR6h, '启动宿主运行时', { localConfigPath: localCfgR6h }),
    ).toThrow(/仍在执行最终提交|禁止抢先清理/);
    expect(fs.existsSync(pendingPathR6h)).toBe(true);

    writePendingR6h({ pid: 999999, daemonPid: 999998 });
    const holderReadyR6h = path.join(boxR6h, 'holder-ready-r6h');
    const holderProcR6h =
      process.platform === 'win32'
        ? spawn(
            'powershell.exe',
            [
              '-NoProfile',
              '-NonInteractive',
              '-Command',
              '$fs=[IO.File]::Open($env:P,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read); [IO.File]::WriteAllText($env:R,"ok",[Text.UTF8Encoding]::new($false)); Start-Sleep -Seconds 15; $fs.Dispose()',
            ],
            {
              env: { ...process.env, P: pendingPathR6h, R: holderReadyR6h },
              stdio: 'ignore',
              windowsHide: true,
            },
          )
        : spawn(
            'python3',
            [
              '-c',
              'import fcntl,os,sys,time; fd=os.open(sys.argv[1],os.O_RDWR); fcntl.flock(fd,fcntl.LOCK_EX); open(sys.argv[2],"w").write("ok"); time.sleep(15)',
              pendingPathR6h,
              holderReadyR6h,
            ],
            { stdio: 'ignore' },
          );
    try {
      const waitDeadline = Date.now() + 10_000;
      while (!fs.existsSync(holderReadyR6h) && Date.now() < waitDeadline) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
      }
      expect(fs.existsSync(holderReadyR6h)).toBe(true);
      expect(() =>
        assertDataDirWritableForRuntime(targetR6h, '启动宿主运行时', { localConfigPath: localCfgR6h }),
      ).toThrow(/无法在.*核身/);
      expect(fs.existsSync(pendingPathR6h)).toBe(true);
    } finally {
      try {
        holderProcR6h.kill();
      } catch {
        // ignore
      }
      await new Promise<void>((resolve) => {
        if (holderProcR6h.exitCode !== null || holderProcR6h.signalCode !== null) {
          resolve();
          return;
        }
        holderProcR6h.once('exit', () => resolve());
        setTimeout(resolve, 2_000);
      });
    }
    expect(() =>
      assertDataDirWritableForRuntime(targetR6h, '启动宿主运行时', { localConfigPath: localCfgR6h }),
    ).not.toThrow();
    if (process.platform === 'win32') {
      expect(fs.existsSync(pendingPathR6h)).toBe(false);
    } else {
      expect(inspectMigrationPendingMarker(targetR6h).status).toBe('committed');
    }

    // POSIX_PARENT_PIN_PY & POSIX_FINALIZE_SWITCHED_PENDING_PY parse & compile under python3 AST and enforce atomic zero-truncate safety
    const pyPinAst = spawnSync(
      'python3',
      [
        '-c',
        [
          'import ast, json, sys',
          'data = json.load(sys.stdin)',
          'src = data["parentPy"]',
          'tree = ast.parse(src, filename="posix_parent_pin.py", mode="exec")',
          'compile(tree, "posix_parent_pin.py", "exec")',
          'funcs = {n.name: n for n in tree.body if isinstance(n, ast.FunctionDef)}',
          'assert {"is_lock_authorized", "seal_lock_in_dir_fd", "write_new_exclusive_file"}.issubset(funcs.keys())',
          'assert "write_or_replace_regular_file_at" not in funcs',
          'gated_ifs = [n for n in ast.walk(tree) if isinstance(n, ast.If) and "target_identity_verified" in ast.unparse(n.test)]',
          'assert len(gated_ifs) >= 1 and any("os.rename(tname, qname" in ast.unparse(node) for node in gated_ifs)',
          'assert "chk_q = os.lstat(qname, dir_fd=parent_fd)" in src and "post_stg = os.fstat(stg_fd)" in src',
          'assert "os.rename(qname, tname" not in src',
          'assert "os.unlink(pname, dir_fd=stg_fd)" not in src',
          'assert "os.ftruncate(" not in src',
          'assert \'"status": "committed"\' in src and "os.rename(tmp_commit_name, pname" in src and "PENDING_COMMIT_REWRITE_FAILED" in src',
          'assert "seal_error" in src and "seal_reason" in src',
          'assert "fcntl.flock(tmp_pend_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)" in src',
          'assert "except OSError as te:" in src and "testSimulatePinUnresponsive" in src and "testSimulateAfterDeletePinUnresponsive" in src',
          'fin_src = data["finalizePy"]',
          'fin_tree = ast.parse(fin_src, filename="posix_finalize_pending.py", mode="exec")',
          'compile(fin_tree, "posix_finalize_pending.py", "exec")',
          'fin_calls = {n.func.attr if isinstance(n.func, ast.Attribute) else "" for n in ast.walk(fin_tree) if isinstance(n, ast.Call)}',
          'assert {"flock", "rename"}.issubset(fin_calls)',
          'assert not [n for n in ast.walk(fin_tree) if isinstance(n, ast.Call) and isinstance(n.func, ast.Attribute) and n.func.attr == "unlink" and not (len(n.args) > 0 and isinstance(n.args[0], ast.Name) and n.args[0].id == "tmp_cname")]',
          'print(json.dumps({"ok": True, "gated": len(gated_ifs)}))',
        ].join('\n'),
      ],
      {
        input: JSON.stringify({
          parentPy: POSIX_PARENT_PIN_PY,
          finalizePy: POSIX_FINALIZE_SWITCHED_PENDING_PY,
        }),
        encoding: 'utf8',
      },
    );
    expect(pyPinAst.error).toBeUndefined();
    expect(pyPinAst.status).toBe(0);
    expect(POSIX_PARENT_PIN_PY).toContain('TARGET_IDENTITY_OR_PATH_MISMATCH_AT_COMMIT');
    expect(POSIX_PARENT_PIN_PY).toContain('post-rename-quarantine-failed-');
}
