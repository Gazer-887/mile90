import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type * as DataDirModule from '../../src/host/data-dir.js';

const hoisted = vi.hoisted(() => {
  const state = { tmpBase: '' };
  return { state };
});

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getAppPath: () => hoisted.state.tmpBase,
    getVersion: () => '0.1.0',
    getPath: () => hoisted.state.tmpBase,
    setPath: vi.fn(),
    setName: vi.fn(),
    setAppUserModelId: vi.fn(),
    requestSingleInstanceLock: () => true,
    quit: vi.fn(),
    exit: vi.fn(),
    on: vi.fn(),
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
  session: {
    defaultSession: {
      setPermissionRequestHandler: vi.fn(),
      setPermissionCheckHandler: vi.fn(),
      webRequest: { onBeforeRequest: vi.fn() },
    },
  },
  shell: { openExternal: vi.fn(), trashItem: vi.fn(), showItemInFolder: vi.fn(), openPath: vi.fn() },
  Tray: vi.fn(),
}));

vi.mock('../../src/host/data-dir.js', async (importOriginal) => {
  const actual = await importOriginal<typeof DataDirModule>();
  const fsMod = await import('node:fs');
  const osMod = await import('node:os');
  const pathMod = await import('node:path');
  if (!hoisted.state.tmpBase) {
    hoisted.state.tmpBase = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), 'jsll-mic-perm-'));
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
    resolveHostDataLayout: () => makeTestLayout(hoisted.state.tmpBase),
  };
});

import {
  MEDIA_GRANT_WINDOW_MS,
  createScopedMediaPermissionController,
  registerScopedMediaPermissionHandlers,
} from '../../src/main/index.js';

afterAll(() => {
  if (hoisted.state.tmpBase) {
    fs.rmSync(hoisted.state.tmpBase, { recursive: true, force: true });
  }
});

describe('P0-01 麦克风按窗口作用域权限控制', () => {
  it('Electron 两条权限入口仅在受控主帧的临时音频授权期间放行', () => {
    const url = 'http://127.0.0.1:5173/';
    const wc = { id: 101, getURL: () => url } as Electron.WebContents;
    const controller = createScopedMediaPermissionController({
      isAuthorizedWebContents: (candidate) => candidate === wc,
    });
    const targetSession = {
      setPermissionRequestHandler: vi.fn<Electron.Session['setPermissionRequestHandler']>(),
      setPermissionCheckHandler: vi.fn<Electron.Session['setPermissionCheckHandler']>(),
    };
    registerScopedMediaPermissionHandlers(targetSession, controller, { devServerUrl: url });
    const request = targetSession.setPermissionRequestHandler.mock.calls[0]![0]!;
    const check = targetSession.setPermissionCheckHandler.mock.calls[0]![0]!;
    const details = { requestingUrl: url, isMainFrame: true, mediaType: 'audio' } as const;
    const callback = vi.fn();
    request(wc, 'media', callback, { ...details, mediaTypes: ['audio'] });
    expect(callback).toHaveBeenLastCalledWith(false);

    controller.grantMicrophone(wc.id);
    request(wc, 'media', callback, { ...details, mediaTypes: ['audio'] });
    expect(callback).toHaveBeenLastCalledWith(true);
    expect(check(wc, 'media', url, details)).toBe(true);
    request(wc, 'media', callback, { ...details, mediaTypes: ['audio', 'video'] });
    expect(callback).toHaveBeenLastCalledWith(false);
    expect(check(wc, 'media', url, { ...details, mediaType: 'video' })).toBe(false);
    expect(check(wc, 'media', url, { ...details, isMainFrame: false })).toBe(false);
    expect(check(wc, 'media', url, { ...details, requestingUrl: '' })).toBe(false);
    expect(check(null, 'media', url, details)).toBe(false);
    controller.handleWebContentsDestroyed(wc.id);
    expect(check(wc, 'media', url, details)).toBe(false);
  });

  it('仅放行已授权窗口自身的 media 权限，拒绝未授权窗口、其他窗口、非 media 权限与过期/销毁窗口', () => {
    let now = 1_000_000;
    const win1 = { id: 101, isDestroyed: () => false, getURL: () => 'file:///app/index.html' };
    const win2 = { id: 102, isDestroyed: () => false, getURL: () => 'file:///app/index.html?jsllWindow=detached' };
    const rogueSameId = { id: 101, isDestroyed: () => false, getURL: () => 'https://evil.example/' };
    const rogueOtherId = { id: 999, isDestroyed: () => false, getURL: () => 'https://evil.example/' };
    const authorized = new Set<object>([win1, win2]);

    const controller = createScopedMediaPermissionController({
      nowMs: () => now,
      isAuthorizedWebContents: (wc) => Boolean(wc && authorized.has(wc)),
    });

    // 初始无授信：全部拒绝
    expect(controller.isMediaPermissionAllowed(win1, 'media')).toBe(false);
    expect(controller.isMediaPermissionAllowed(null, 'media')).toBe(false);
    expect(controller.isMediaPermissionAllowed(undefined, 'media')).toBe(false);

    // 仅给 win1 授信
    const grantRes = controller.grantMicrophone(win1.id);
    expect(grantRes).toEqual({ granted: true, expiresInMs: MEDIA_GRANT_WINDOW_MS });
    expect(controller.getActiveGrantCount()).toBe(1);

    // win1 仅允许 media，不允许其他权限
    expect(controller.isMediaPermissionAllowed(win1, 'media')).toBe(true);
    expect(controller.isMediaPermissionAllowed(win1, 'geolocation')).toBe(false);
    expect(controller.isMediaPermissionAllowed(win1, 'notifications')).toBe(false);

    // 另一受控窗口 win2 未获授信时必须被拒
    expect(controller.isMediaPermissionAllowed(win2, 'media')).toBe(false);
    // 伪造相同数字 id 或未知 webContents 必须被拒（绝不 _wc 盲放行）
    expect(controller.isMediaPermissionAllowed(rogueSameId, 'media')).toBe(false);
    expect(controller.isMediaPermissionAllowed(rogueOtherId, 'media')).toBe(false);

    // 过期后自动失效并清理映射
    now += MEDIA_GRANT_WINDOW_MS;
    expect(controller.isMediaPermissionAllowed(win1, 'media')).toBe(false);
    expect(controller.getActiveGrantCount()).toBe(0);

    // 重新给 win1、win2 授信后：撤销 win1 不影响 win2
    controller.grantMicrophone(win1.id);
    controller.grantMicrophone(win2.id);
    expect(controller.getActiveGrantCount()).toBe(2);
    expect(controller.revokeMicrophone(win1.id)).toEqual({ revoked: true });
    expect(controller.isMediaPermissionAllowed(win1, 'media')).toBe(false);
    expect(controller.isMediaPermissionAllowed(win2, 'media')).toBe(true);

    // webContents destroyed 必须清理对应授权
    controller.handleWebContentsDestroyed(win2.id);
    expect(controller.isMediaPermissionAllowed(win2, 'media')).toBe(false);
    expect(controller.getActiveGrantCount()).toBe(0);

    // 已销毁对象即使仍留在授信表里也要立即拒批并清理
    controller.grantMicrophone(win1.id);
    const destroyedWin1 = { id: win1.id, isDestroyed: () => true };
    authorized.add(destroyedWin1);
    expect(controller.isMediaPermissionAllowed(destroyedWin1, 'media')).toBe(false);
    expect(controller.getActiveGrantCount()).toBe(0);
  });

  it('主进程只在受鉴权的桌面动作中接入麦克风通道', () => {
    const readMain = (file: string) => fs.readFileSync(path.resolve(process.cwd(), 'src/main', file), 'utf8');
    const actions = readMain('desktop-host-actions.ts');
    const source = [readMain('index.ts'), readMain('desktop-lifecycle.ts'), actions].join('\n');
    assert.equal(source.includes('ipcMain.handle(IPC_CHANNELS.APP_GRANT_MICROPHONE'), false);
    assert.equal(source.includes('ipcMain.handle(IPC_CHANNELS.APP_REVOKE_MICROPHONE'), false);
    assert.equal(actions.includes('grantMicrophone: (webContentsId) =>'), true);
    assert.equal(actions.includes('revokeMicrophone: (webContentsId) =>'), true);
  });
});
