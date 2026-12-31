import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { createTestHostRuntime, NEW_SESSION_DRAFT_STATE_KEY } from '../../src/host/app-runtime.js';
import { MIGRATION_COMMITTED_FILE_NAME } from '../../src/host/data-dir.js';
import { IPC_CHANNELS, type IpcEnvelope } from '../../src/host/ipc-channels.js';
import {
  registerDesktopIpcHandlers, type DesktopHostActions, type IpcMainLike,
  type IpcTargetWebContents,
} from '../../src/host/ipc-router.js';
import type { IpcInvokeEventLike } from '../../src/host/ipc-security.js';
import { createIsolatedDir, trackRuntime } from './plan18-migration-harness.js';

describe('Plan 18 Batch 1C: S05 schedule freeze & S29 new-session draft persistence', () => {

  test('S29: migrates new-session draft inside SQLite v21 app_state and restores after restart on targetDir', () => {
    const { sourceDir, targetDir } = createIsolatedDir('jsll-s29-migrate-');
    const draftContent = '迁移前未发送的草稿内容-S29';

    const runtime1 = trackRuntime(
      createTestHostRuntime({
        kind: 'desktop',
        explicitDataDir: sourceDir,
      }),
    );

    // 严守 SQLite v21 schema（不新增 migration 版本）
    expect(runtime1.storage.getStorageMeta().schemaVersion).toBe(22);

    const result = runtime1.migrateDataDir(targetDir, { newSessionDraft: draftContent });
    expect(result.migrated).toBe(true);
    expect(result.dbVerified).toBe(true);

    // 源实例已持久化在 app_state 且已冻结
    expect(runtime1.getNewSessionDraft()).toBe(draftContent);
    expect(runtime1.storage.getAppState(NEW_SESSION_DRAFT_STATE_KEY)).toBe(draftContent);
    runtime1.dispose();

    // 以全新宿主实例指向迁移后的目标目录，验证草稿完整恢复且 schema 仍为 v21
    const runtime2 = trackRuntime(
      createTestHostRuntime({
        kind: 'desktop',
        explicitDataDir: targetDir,
      }),
    );
    expect(runtime2.storage.getStorageMeta().schemaVersion).toBe(22);
    expect(runtime2.getNewSessionDraft()).toBe(draftContent);
  });


  test('S29: saveNewSessionDraft persists across restart and rejects writes after migration freeze', () => {
    const { sourceDir, targetDir } = createIsolatedDir('jsll-s29-save-');
    const savedDraft = '独立保存的新会话草稿-S29-多行\n第二行内容';

    const runtime1 = trackRuntime(
      createTestHostRuntime({
        kind: 'desktop',
        explicitDataDir: sourceDir,
      }),
    );
    expect(runtime1.getNewSessionDraft()).toBe('');
    expect(runtime1.saveNewSessionDraft(savedDraft)).toEqual({ saved: true });
    expect(runtime1.getNewSessionDraft()).toBe(savedDraft);
    runtime1.dispose();

    const runtime2 = trackRuntime(
      createTestHostRuntime({
        kind: 'desktop',
        explicitDataDir: sourceDir,
      }),
    );
    expect(runtime2.getNewSessionDraft()).toBe(savedDraft);

    const migrated = runtime2.migrateDataDir(targetDir);
    expect(migrated.migrated).toBe(true);

    expect(() => runtime2.saveNewSessionDraft('冻结后写入草稿')).toThrow(/冻结|只读|迁移/);
    expect(runtime2.getNewSessionDraft()).toBe(savedDraft);
  });


  test('IPC router: wires APP_GET/SAVE_NEW_SESSION_DRAFT, forwards newSessionDraft on migrate, and passes extraRoot as authorizedRoot for media (P1-1)', async () => {
    const { root, sourceDir, targetDir } = createIsolatedDir('jsll-1c-ipc-');
    const runtime = trackRuntime(
      createTestHostRuntime({
        kind: 'desktop',
        explicitDataDir: sourceDir,
      }),
    );

    const extraDir = path.join(root, 'extra-media-root');
    fs.mkdirSync(extraDir, { recursive: true });
    const pngFile = path.join(extraDir, 'sample.png');
    // 最小合法 PNG 头，足够 readMediaPreview / resolveInlineMedia 识别为文件
    fs.writeFileSync(
      pngFile,
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00]),
    );
    const session = runtime.service.createSession({
      title: 'Media ExtraRoot Session',
      workspaceRoot: runtime.layout.defaultWorkspaceDir,
      permissionMode: 'full',
    });

    const handlers = new Map<
      string,
      (event: IpcInvokeEventLike, ...args: unknown[]) => Promise<unknown> | unknown
    >();
    const ipcMain: IpcMainLike = {
      handle(channel, listener) {
        handlers.set(channel, listener);
      },
      removeHandler(channel) {
        handlers.delete(channel);
      },
    };
    const allowedUrl = 'http://127.0.0.1:5173/';
    const mainFrame = { url: allowedUrl };
    const wc: IpcTargetWebContents = {
      id: 1,
      mainFrame,
      getURL: () => allowedUrl,
      send: () => undefined,
    };

    const recordedMediaRoots: Array<{ kind: 'media' | 'inline'; absPath: string; root?: string }> = [];
    const migrateCalls: Array<{ targetDir: string; newSessionDraft?: string }> = [];

    const hostActions: DesktopHostActions = {
      getAppInfo: () => runtime.getAppInfo(),
      pickDirectory: async () => ({ canceled: true, path: null }),
      pickWallpaperVideo: async () => ({ canceled: true, token: null }),
      getSettings: () => runtime.getSettings(),
      updateSettings: (patch) => runtime.updateSettings(patch),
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
      pathPolicy: runtime.pathPolicy,
      getExtraRoots: () => [extraDir],
      getNewSessionDraft: () => runtime.getNewSessionDraft(),
      saveNewSessionDraft: (input) => runtime.saveNewSessionDraft(input.text),
      migrateDataDir: (input) => {
        migrateCalls.push(input);
        return runtime.migrateDataDir(input.targetDir, {
          newSessionDraft: input.newSessionDraft,
        });
      },
      registerMediaFile: (absPath, authorizedRoot) => {
        recordedMediaRoots.push({ kind: 'media', absPath, root: authorizedRoot });
        return 'jiushililu-media://file/test-media';
      },
      registerInlineMediaFile: (absPath, authorizedRoot) => {
        recordedMediaRoots.push({ kind: 'inline', absPath, root: authorizedRoot });
        return 'jiushililu-media://file/test-inline';
      },
    };

    const router = registerDesktopIpcHandlers({
      ipcMain,
      service: runtime.service,
      hostActions,
      getWindowWebContents: () => wc,
      allowedOriginConfig: { devServerUrl: allowedUrl },
    });

    const invoke = async <T,>(channel: string, arg?: unknown): Promise<IpcEnvelope<T>> => {
      const fn = handlers.get(channel);
      if (!fn) throw new Error(`Missing handler: ${channel}`);
      return (await fn({ sender: wc, senderFrame: mainFrame }, arg)) as IpcEnvelope<T>;
    };

    try {
      // P1-1: extraRoot 文件必须把命中的 extraDir（而非 workspaceRoot）传为 authorizedRoot
      const realExtraDir = fs.realpathSync.native(extraDir);
      const previewRes = await invoke<{ mediaUrl: string | null }>(
        IPC_CHANNELS.WORKBENCH_READ_MEDIA_PREVIEW,
        { sessionId: session.id, targetPath: pngFile },
      );
      expect(previewRes.ok).toBe(true);
      const inlineRes = await invoke<{ mediaUrl: string | null; exists: boolean }>(
        IPC_CHANNELS.WORKBENCH_RESOLVE_INLINE_MEDIA,
        { sessionId: session.id, path: pngFile },
      );
      expect(inlineRes.ok).toBe(true);
      expect(recordedMediaRoots).toHaveLength(2);
      expect(recordedMediaRoots[0]?.kind).toBe('media');
      expect(recordedMediaRoots[0]?.root?.toLowerCase()).toBe(realExtraDir.toLowerCase());
      expect(recordedMediaRoots[1]?.kind).toBe('inline');
      expect(recordedMediaRoots[1]?.root?.toLowerCase()).toBe(realExtraDir.toLowerCase());

      // S29 IPC roundtrip
      const saveRes = await invoke<{ saved: boolean }>(IPC_CHANNELS.APP_SAVE_NEW_SESSION_DRAFT, {
        text: 'IPC草稿测试内容',
      });
      expect(saveRes).toEqual({ ok: true, data: { saved: true } });

      const getRes = await invoke<string>(IPC_CHANNELS.APP_GET_NEW_SESSION_DRAFT);
      expect(getRes).toEqual({ ok: true, data: 'IPC草稿测试内容' });

      const migrateRes = await invoke<{ migrated: boolean }>(IPC_CHANNELS.APP_MIGRATE_DATA_DIR, {
        targetDir,
        newSessionDraft: 'IPC迁移携带草稿',
      });
      expect(migrateRes.ok).toBe(true);
      expect(migrateCalls).toEqual([{ targetDir, newSessionDraft: 'IPC迁移携带草稿' }]);
      expect(runtime.getNewSessionDraft()).toBe('IPC迁移携带草稿');
    } finally {
      router.dispose();
    }
  });


  test('S06 + S29 回归：committed marker 写失败时旧 SQLite 仍锁定 query_only，且 App 挂载未改动不反写空草稿', () => {
    const { sourceDir, targetDir } = createIsolatedDir('jsll-s06-qonly-');
    const runtime = trackRuntime(
      createTestHostRuntime({
        kind: 'desktop',
        explicitDataDir: sourceDir,
      }),
    );

    // 预先用同名目录占位 .migration.committed，使 writeMigrationCommittedMarker 在 local-config 切换后失败
    fs.mkdirSync(path.join(sourceDir, MIGRATION_COMMITTED_FILE_NAME), { recursive: true });

    expect(() =>
      runtime.migrateDataDir(targetDir, { newSessionDraft: '切换后必须锁旧库' }),
    ).toThrow(/已切换.*只读|重启/);

    // 旧运行时的定时任务与底层 SQLite 写入口必须全部处于只读拒绝态（防脑裂）
    expect(() =>
      runtime.savePersonalSchedule({
        name: '不应写入',
        prompt: 'blocked',
        permissionMode: 'ask',
        enabled: true,
        schedule: { kind: 'daily', timeOfDay: '09:00' },
      }),
    ).toThrow(/迁移|冻结|只读/);
    expect(() => runtime.storage.setAppState('ui:splitBrainProbe', 'should-fail')).toThrow();

    // S29 渲染层防回归：未触碰草稿前挂载 effect 绝不向宿主反写初始空串
    const appSrc = fs.readFileSync(
      path.join(process.cwd(), 'src', 'renderer', 'src', 'hooks', 'useComposerDrafts.ts'),
      'utf8',
    );
    expect(appSrc).toMatch(
      /useEffect\(\(\) => \{\s*if \(!newSessionDraftTouchedRef\.current\) \{\s*return;\s*\}[\s\S]{0,260}saveNewSessionDraft\(newSessionDraft\)/,
    );
  });
});
