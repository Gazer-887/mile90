import { redactSecrets } from '../core/provider/config.js';
import { createMainWindowRecoveryCoordinator } from './main-window-recovery.js';
import { VaultRequestCoordinator } from '../host/vault-requests.js';
import {
  app, BrowserWindow, dialog, globalShortcut, ipcMain, Menu, Notification, protocol, safeStorage, screen,
  session, shell, Tray, powerSaveBlocker,
} from 'electron';
import type { JumpListCategory, MenuItemConstructorOptions } from 'electron';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { CuaDriverManager } from './cua-driver-manager.js';
import { Readable } from 'node:stream';
import { AppUpdater, PRODUCTION_UPDATE_SIGNER_PUBLIC_KEYS } from './app-updater.js';
import { AppUpdateInstallStateStore } from './app-update-install-state.js';
import {
  buildTrayMenu, desktopSessionArg, formatSessionMenuTitle, parseDesktopSessionArgs,
  sortRecentTraySessions, type TrayAction,
} from './tray-menu.js';
import type { DesktopSessionAction } from '../shared/desktop-session-action.js';
import { listProviderPresets } from '../shared/provider-presets.js';
import { disposeWin32HandleWorker } from '../core/security/index.js';
import { HostAppRuntime, type NetworkConnectionApprovalRequest } from '../host/app-runtime.js';
import type { HostDataLayout } from '../host/data-dir.js';
import { IPC_CHANNELS } from '../host/ipc-channels.js';
import type { RegisteredIpcRouter } from '../host/ipc-router.js';
import { isAllowedRendererUrl, type AllowedRendererOriginConfig } from '../host/ipc-security.js';
import { WorkbenchLayoutStore } from './workbench-layout-store.js';
import { WorkbenchMediaServer } from './workbench-media-server.js';
import { WorkbenchWindowRegistry } from './window-registry.js';
import { clampBoundsToWorkArea, resolveDefaultWindowSize } from './window-bounds.js';
import { BrowserService } from './browser-service.js';
import { ExternalCliService } from './external-cli-service.js';
import { wireExternalCliWorkerWakeup } from '../host/external-cli-wakeup.js';
import { createVaultActions, vaultBindings } from '../host/ipc/vault.js';
import { NativeVaultPromptDriver, resolveDefaultVaultPromptPath, resolveVaultPromptTheme, resolveVaultPromptThemeFromSettings } from '../host/vault-prompt.js';
import { DesktopAutomationService } from './desktop-automation-service.js';
import { DEFAULT_DESKTOP_AUTOMATION_SETTINGS, DEFAULT_EXTERNAL_CLI_SETTINGS } from '../shared/desktop.js';
import { td } from '../shared/i18n/desktop-automation.js';
import { te } from '../shared/i18n/external-cli.js';
import type { ExternalCliToolPorts } from '../core/tools/external-cli-tools.js';
import type { DesktopToolPorts } from '../core/tools/desktop-tools.js';
import type { HarnessActionPort } from '../core/tools/harness-action-tools.js';
import { MAIN_WINDOW_ID, workbenchTabTitle, type WorkbenchTabKind } from '../shared/workbench-window.js';
import type { DesktopExternalCliActions } from '../host/ipc/external-cli.js';
import { DesktopPipWindowController } from './desktop-pip-window.js';
import type { DesktopAutomationActions } from '../host/ipc/desktop-automation.js';
import { createDesktopNotifier } from './desktop-notifier.js';
import { createRuntimeDiagnostics } from './runtime-diagnostics.js';
import { registerBrowserIpcHandlers, type RegisteredBrowserIpc } from '../host/browser-ipc.js';
import { WorkbenchDragStager } from '../host/workbench-drag-stage.js';
import { UnsupportedBrowserPort, type BrowserPort } from '../core/browser-port.js';
import {
  redactCrashText, writeCrashLogEntry, appendRuntimeDiagnosticLog,
} from './crash-log-writer.js';
import { loadWallpaperVideoMap } from './wallpaper-video-store.js';
import { recordAppOwnedEntries } from './startup-data-dir.js';
import {
  createMediaServerPathGuard, resolveAppIconPath, resolveAppNotificationIconPath,
  isAllowedNetworkSubresourceUrl, createScopedMediaPermissionController,
  registerScopedMediaPermissionHandlers,
} from './window-security-and-icons.js';
import { registerDesktopHostActions } from './desktop-host-actions.js';
import { createSystemIntegration } from './system-integration.js';
import { AppSettingsStore } from '../host/app-settings-schema.js';
import { getLocale, resolveLocale, setActiveLocale, t } from '../shared/i18n/index.js';
import type { AppSettings } from '../shared/desktop.js';
import { getWindowChromeOptions, resolveInitialThemeQuery, withWindowQuery } from './window-chrome.js';

/** 视频壁纸支持的容器类型；只认这几个扩展名，其它一律当不可播放。 */
function guessVideoMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.webm') return 'video/webm';
  if (ext === '.ogv') return 'video/ogg';
  return 'video/mp4';
}

/** 跨进程传字符串形式的原生窗口句柄（十进制），32/64 位都按实际缓冲长度读取。 */
function nativeWindowHandle(win: BrowserWindow): string | undefined {
  if (win.isDestroyed()) return undefined;
  const handle = win.getNativeWindowHandle();
  if (handle.length >= 8) return handle.readBigUInt64LE().toString();
  if (handle.length >= 4) return String(handle.readUInt32LE(0));
  return undefined;
}

export async function streamWallpaperVideo(filePath: string, request: Request): Promise<Response> {
  const stat = await fs.promises.stat(filePath);
  if (!stat.isFile()) return new Response('not found', { status: 404 });
  const { size } = stat;
  const range = request.headers.get('range');
  const headers = new Headers({ 'Content-Type': guessVideoMimeType(filePath), 'Accept-Ranges': 'bytes' });
  let start = 0;
  let end = size - 1;
  if (range !== null) {
    const invalid = () => new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}`, 'Accept-Ranges': 'bytes' } });
    const match = /^bytes=(\d*)-(\d*)$/i.exec(range.trim());
    if (!match || (!match[1] && !match[2]) || size === 0) return invalid();
    if (match[1]) {
      start = Number(match[1]);
      if (match[2]) end = Math.min(end, Number(match[2]));
    } else {
      start = Math.max(0, size - Number(match[2]));
    }
    if (start >= size || start > end) return invalid();
    headers.set('Content-Range', `bytes ${start}-${end}/${size}`);
  }
  const length = end - start + 1;
  headers.set('Content-Length', String(length));
  const response = { status: range === null ? 200 : 206, headers };
  if (request.method === 'HEAD' || length === 0) return new Response(null, response);

  // 文件句柄和响应体同寿命。取消响应也会退出迭代并关闭文件。
  async function* readVideo() {
    const stream = fs.createReadStream(filePath, { start, end, signal: request.signal });
    try { yield* stream; }
    finally { stream.destroy(); }
  }
  const body = Readable.toWeb(Readable.from(readVideo(), { objectMode: false }));
  return new Response(body as unknown as ConstructorParameters<typeof Response>[0], response);
}

export function createDesktopQuitHandler(options: {
  beginShutdown: () => boolean;
  cleanup: () => Promise<void>;
  quit: () => void;
  onError: (error: unknown) => void;
}): (event: { preventDefault(): void }) => void {
  let phase: 'idle' | 'closing' | 'ready' = 'idle';
  return (event) => {
    if (phase === 'ready') return;
    event.preventDefault();
    if (phase === 'closing') return;
    phase = 'closing';
    if (!options.beginShutdown()) {
      phase = 'idle';
      return;
    }
    void options.cleanup().catch(options.onError).finally(() => {
      phase = 'ready';
      options.quit();
    });
  };
}

export function startDesktopLifecycle(
  isTestMode: boolean,
  explicitDataDir: string | undefined,
  earlyLayout: HostDataLayout | null,
  gotSingleInstanceLock: boolean,
  crashLogBaseDir: string | null,
  wallpaperVideoFiles: Map<string, string>,
): void {
  const live: Parameters<typeof registerDesktopHostActions>[0] = {
    mainWindow: null, runtime: null, dragStager: null, appUpdater: null, isQuitting: false,
  };
  let ipcRouter: RegisteredIpcRouter | null = null;
  let layoutStore: WorkbenchLayoutStore | null = null;
  let windowRegistry: WorkbenchWindowRegistry | null = null;
  let vaultRequests: VaultRequestCoordinator | null = null;
  let browserService: BrowserService | null = null;
  let browserIpc: RegisteredBrowserIpc | null = null;
  let externalCliService: ExternalCliService | null = null;
  let disposeExternalCliWakeup: (() => void) | null = null;
  let desktopPipWindow: DesktopPipWindowController | null = null;
  let disposeDesktopPip: (() => void) | undefined;
  let desktopAutomationService: DesktopAutomationService | null = null;
  let mediaServer: WorkbenchMediaServer | null = null;
  let runtimeDiagnostics: ReturnType<typeof createRuntimeDiagnostics> | null = null;
  let tray: Tray | null = null;
  let trayReady = false;
  let pendingDesktopAction = isTestMode ? null : parseDesktopSessionArgs(process.argv);
  let desktopNavigationReady = false;
  const unreadSessions = new Set<string>();
  let onShortcutsDirty: (() => void) | null = null;
  let diagnosticsShutdown: Promise<void> | null = null;
  let windowsMayClose = false;
  /** 浏览器服务尚未创建时的占位端口：可用性为 false，浏览器工具因此不暴露。 */
  const unsupportedBrowserPort: BrowserPort = new UnsupportedBrowserPort();

  function stopRuntimeDiagnostics(): Promise<void> | null {
    const pending = runtimeDiagnostics?.stop();
    runtimeDiagnostics = null;
    if (pending) {
      diagnosticsShutdown = pending.finally(() => { diagnosticsShutdown = null; });
    }
    return diagnosticsShutdown;
  }

  function cleanupRuntime(): void {
    void stopRuntimeDiagnostics();
    if (live.dragStager) {
      const activeStager = live.dragStager;
      live.dragStager = null;
      void activeStager.disposeAsync().catch(() => undefined);
    }
    if (tray) {
      tray.destroy();
      tray = null;
      trayReady = false;
    }
    if (browserIpc) {
      browserIpc.dispose();
      browserIpc = null;
    }
    vaultRequests?.dispose();
    vaultRequests = null;
    if (browserService) {
      // 关闭全部页签并清空各自分区的站点数据；不等 Promise 完成才退出进程。
      void browserService.dispose().catch(() => undefined);
      browserService = null;
    }
    if (disposeExternalCliWakeup) {
      disposeExternalCliWakeup();
      disposeExternalCliWakeup = null;
    }
    if (externalCliService) {
      void externalCliService.dispose().catch(() => undefined);
      externalCliService = null;
    }
    disposeDesktopPip?.();
    if (desktopAutomationService) {
      desktopAutomationService.dispose();
      desktopAutomationService = null;
    }
    if (mediaServer) {
      void mediaServer.dispose().catch(() => undefined);
      mediaServer = null;
    }
    if (windowRegistry) {
      windowRegistry = null;
    }
    if (layoutStore) {
      layoutStore.dispose();
      layoutStore = null;
    }
    if (ipcRouter) {
      ipcRouter.dispose();
      ipcRouter = null;
    }
    if (live.runtime) {
      live.runtime.dispose();
      live.runtime = null;
    }
  }

  function showMainWindow(): void {
    if (!live.mainWindow || live.mainWindow.isDestroyed()) return;
    if (live.mainWindow.isMinimized()) live.mainWindow.restore();
    if (!live.mainWindow.isVisible()) live.mainWindow.show();
    live.mainWindow.focus();
  }

  function flushDesktopAction(): void {
    if (!pendingDesktopAction || !desktopNavigationReady || !live.mainWindow || live.mainWindow.isDestroyed()) return;
    const action = pendingDesktopAction;
    pendingDesktopAction = null;
    if (action.kind === 'open-session') {
      const target = live.runtime?.storage.getSession(action.sessionId);
      if (!target || target.deletedAt || target.kind !== 'main') return;
    }
    live.mainWindow.webContents.send(IPC_CHANNELS.APP_SESSION_ACTION_EVENT, action);
  }

  function dispatchDesktopAction(action: DesktopSessionAction): void {
    if (action.kind === 'open-session' && unreadSessions.delete(action.sessionId)) {
      onShortcutsDirty?.();
    }
    showMainWindow();
    pendingDesktopAction = action;
    flushDesktopAction();
  }

  app.on('second-instance', (_event, commandLine) => {
    const action = isTestMode ? null : parseDesktopSessionArgs(commandLine);
    if (action) dispatchDesktopAction(action);
    else showMainWindow();
  });

  app.on('before-quit', createDesktopQuitHandler({
    beginShutdown: () => {
      live.isQuitting = windowRegistry?.beginShutdown() !== false;
      return live.isQuitting;
    },
    cleanup: async () => {
      const diagnosticWrites = stopRuntimeDiagnostics();
      const activeStager = live.dragStager?.hasPendingCleanupWork() ? live.dragStager : null;
      if (activeStager) live.dragStager = null;
      try { await live.runtime?.flushBeforeDispose(1500); } finally { cleanupRuntime(); }
      await Promise.allSettled([diagnosticWrites, activeStager?.disposeAsync()]);
    },
    quit: () => {
      windowsMayClose = true;
      app.quit();
    },
    onError: (error) => console.error('[main] Desktop shutdown cleanup failed', error),
  }));

  app.on('will-quit', () => {
    cleanupRuntime();
    disposeWin32HandleWorker();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
      return;
    }
    void live.runtime?.flushBeforeDispose(1500).finally(cleanupRuntime).catch((error) => {
      console.error('[main] Desktop shutdown cleanup failed', error);
    });
  });

  app.on('render-process-gone', (_event, webContents, details) => {
    const secrets = live.runtime?.vault?.getAllSessionSecrets() ?? [];
    const payload = {
      webContentsId: webContents?.id ?? null,
      reason: redactSecrets(details.reason, secrets),
      exitCode: details.exitCode,
    };
    writeCrashLogEntry(crashLogBaseDir, 'render-process-gone', payload);
    console.error('[main]', t('main.logRendererExited'), JSON.stringify(payload));
  });

  app.on('child-process-gone', (_event, details) => {
    const secrets = live.runtime?.vault?.getAllSessionSecrets() ?? [];
    const payload = {
      type: details.type,
      reason: redactSecrets(details.reason, secrets),
      exitCode: details.exitCode,
      serviceName: details.serviceName ? redactSecrets(details.serviceName, secrets) : null,
      name: details.name ? redactSecrets(details.name, secrets) : null,
    };
    writeCrashLogEntry(crashLogBaseDir, 'child-process-gone', payload);
    console.error('[main]', t('main.logChildExited'), JSON.stringify(payload));
  });

  app.whenReady().then(async () => {
    if (!gotSingleInstanceLock || !earlyLayout) {
      return;
    }
    const rendererHtmlPath = path.resolve(
      import.meta.dirname,
      '../renderer/index.html',
    );
    const devServerUrl =
      !app.isPackaged && process.env.ELECTRON_RENDERER_URL
        ? process.env.ELECTRON_RENDERER_URL
        : undefined;

    const allowedOriginConfig: AllowedRendererOriginConfig = {
      rendererHtmlPath,
      devServerUrl,
    };

    /**
     * 麦克风按窗口临时放行控制器：只有已登记的受控窗口通过认证 IPC 触发时才按 wc.id 授信，
     * 录音结束、窗口销毁或超时即回收；其余权限永远拒绝。
     */
    const mediaPermission = createScopedMediaPermissionController({
      isAuthorizedWebContents: (wc) => {
        if (!wc || wc.isDestroyed?.()) return false;
        const authorized = windowRegistry?.getAuthorizedWebContents() ?? [];
        const matched = authorized.find(
          (candidate) => candidate === (wc as unknown) && candidate.id === wc.id,
        );
        if (!matched) return false;
        const pageUrl = typeof wc.getURL === 'function' ? wc.getURL() : '';
        return isAllowedRendererUrl(pageUrl, allowedOriginConfig);
      },
    });

    app.on('browser-window-created', (_event, window) => {
      const refreshHardware = () => ipcRouter?.refreshHardwareVisibility();
      window.on('minimize', refreshHardware);
      window.on('restore', refreshHardware);
      window.on('hide', refreshHardware);
      window.on('show', refreshHardware);
    });

    app.on('web-contents-created', (_event, contents) => {
      const id = contents.id;
      const revoke = () => {
        mediaPermission.handleWebContentsDestroyed(id);
        ipcRouter?.cleanupHardwareSubscription(id);
      };
      contents.once('destroyed', revoke);
      contents.on('render-process-gone', revoke);
      contents.on('did-start-navigation', (details) => {
        if (details.isMainFrame && !details.isSameDocument) mediaPermission.handleWebContentsDestroyed(id);
      });
      contents.on('did-navigate', () => {
        // 被拦下的顶层导航仍保留旧文档和它的订阅。
        ipcRouter?.cleanupHardwareSubscription(id);
      });
    });

    registerScopedMediaPermissionHandlers(session.defaultSession, mediaPermission, allowedOriginConfig);

    // 视频壁纸：按令牌流式返回登记过的本地文件；未登记的令牌一律 404。
    protocol.handle('jiushililu-wallpaper', async (request) => {
      const url = new URL(request.url);
      if (url.hostname !== 'video') {
        return new Response('not found', { status: 404 });
      }
      const token = url.pathname.replace(/^\/+/, '');
      const filePath = wallpaperVideoFiles.get(token);
      if (!filePath) {
        return new Response('not found', { status: 404 });
      }
      try {
        return await streamWallpaperVideo(filePath, request);
      } catch {
        return new Response('not found', { status: 404 });
      }
    });

    const activeMediaServer = new WorkbenchMediaServer();
    mediaServer = activeMediaServer;
    protocol.handle('jiushililu-media', (request) => activeMediaServer.handleMediaRequest(request));

    session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
      if (isAllowedNetworkSubresourceUrl(details.url, allowedOriginConfig)) {
        callback({ cancel: false });
        return;
      }
      callback({ cancel: true });
    });

    const system = createSystemIntegration({
      app, platform: process.platform, execPath: process.execPath, testMode: isTestMode,
      defaultSession: session.defaultSession, outboundSession: session.fromPartition('jsll-outbound', { cache: false }),
      power: powerSaveBlocker,
    });
    const systemLocale = app.getLocale();
    setActiveLocale(resolveLocale('auto', systemLocale));
    let startupSettings: AppSettings;
    try {
      startupSettings = new AppSettingsStore(earlyLayout.configPath).load();
      setActiveLocale(resolveLocale(startupSettings.locale, systemLocale));
      await system.initialize(startupSettings);
      live.runtime = HostAppRuntime.create({
        kind: 'desktop',
        fetchImpl: system.fetch,
        scheduleWakeLock: system.scheduleWakeLock,
        appVersion: app.getVersion(),
        // Plan 18 (#4)：默认零预装内置插件；随安装包附带 official-plugins/ 供按需一键安装。
        builtinPluginsDir: undefined,
        officialPluginsDir: app.isPackaged
          ? path.join(process.resourcesPath ?? '', 'official-plugins')
          : path.resolve(import.meta.dirname, '../../plugins'),
        electronVersion: process.versions.electron ?? null,
        chromeVersion: process.versions.chrome ?? null,
        explicitDataDir,
        preResolvedLayout: earlyLayout ?? undefined,
        env: process.env,
        testMode: isTestMode,
        trashPath: (absPath) => shell.trashItem(absPath),
        // DC-1b：把宿主自身的数据边界交给插件宿主，磁盘清理等插件扫描/清理时必须跳过。
        protectedRoots: [
          ...(app.isPackaged ? [path.dirname(process.execPath)] : []),
          app.getPath('userData'),
          earlyLayout.baseDataDir,
          earlyLayout.storageDir,
          earlyLayout.dbPath,
          earlyLayout.credentialsDir,
          earlyLayout.logsDir,
          earlyLayout.configPath,
        ],
        safeStorage,
        // 浏览器服务在主窗口就绪后才创建，这里用工厂晚绑定：工具执行器每次取端口时再求值。
        vaultPort: () => vaultRequests,
        browserPort: () => browserService ?? unsupportedBrowserPort,
        externalCliPort: (): ExternalCliToolPorts | null => {
          const svc = externalCliService;
          if (!svc) return null;
          return {
            listProfiles: () => svc.scanInstalled(),
            listTasks: () => svc.listTasks(),
            dispatch: (input) => svc.dispatch(input),
            status: async (taskId) => svc.getTask(taskId),
            stop: (taskId) => svc.stop(taskId),
            followUp: (input) => svc.followUp(input),
            getDiff: (taskId) => svc.inspectDiff(taskId),
          };
        },
        desktopAutomationPort: (): DesktopToolPorts | null =>
          desktopAutomationService ? desktopAutomationService.createToolPorts() : null,
        harnessPort: (): HarnessActionPort | null => ({
          isDesktopAvailable: () => Boolean(windowRegistry && live.mainWindow && !live.mainWindow.isDestroyed()),
          getWorkbenchSnapshot: (sessionId) => {
            const reg = windowRegistry;
            if (!reg) return null;
            const { main } = reg.getSnapshot();
            const primaryTab = main.tabs.find((tab) => tab.id === main.activePrimaryTabId) ?? null;
            const secondaryTab = main.split
              ? (main.tabs.find((tab) => tab.id === main.activeSecondaryTabId) ?? null)
              : null;
            const openFiles = main.tabs
              .filter((tab) => tab.kind === 'editor' && typeof tab.selectedFilePath === 'string' && tab.selectedFilePath)
              .map((tab) => tab.selectedFilePath as string);
            const pages = browserService ? browserService.listPages() : [];
            const activePage = browserService ? browserService.getActivePage() : null;
            const browserTabActive =
              primaryTab?.kind === 'browser' || secondaryTab?.kind === 'browser';
            const matchesSession = !sessionId || !main.sessionId || main.sessionId === sessionId;
            return {
              visible: main.open && matchesSession,
              activeTab: primaryTab?.kind ?? null,
              openFiles,
              browser: {
                tabCount: pages.length,
                activePageId: activePage?.pageId ?? null,
                activeUrl: activePage?.url ?? null,
                hidden: !main.open || !browserTabActive,
              },
            };
          },
          openTab: async ({ sessionId, tab }) => {
            const reg = windowRegistry;
            if (!reg) return { workbenchVisible: false, activeTab: tab };
            const mappedKind: WorkbenchTabKind = tab === 'diff' ? 'changes' : tab;
            const next = reg.dispatch(
              {
                type: 'add-tab',
                input: {
                  kind: mappedKind,
                  pane: 'primary',
                  title: workbenchTabTitle(mappedKind),
                  sessionId,
                  reuse: 'kind',
                  open: true,
                },
              },
              { windowId: 'main', role: 'main' },
            );
            return { workbenchVisible: next.main.open, activeTab: mappedKind };
          },
          openFile: async ({ sessionId, canonicalPath, line }) => {
            const reg = windowRegistry;
            if (!reg) return { workbenchVisible: false, path: canonicalPath, ...(line !== undefined ? { line } : {}) };
            const next = reg.dispatch(
              {
                type: 'add-tab',
                input: {
                  kind: 'editor',
                  pane: 'primary',
                  title: path.basename(canonicalPath) || canonicalPath,
                  selectedFilePath: canonicalPath,
                  sessionId,
                  reuse: 'kind',
                  open: true,
                },
              },
              { windowId: 'main', role: 'main' },
            );
            for (const wc of reg.getAuthorizedWebContents()) {
              if (!wc.isDestroyed?.()) {
                wc.send(IPC_CHANNELS.HARNESS_UI_ACTION_EVENT, {
                  kind: 'open_file',
                  sessionId,
                  path: canonicalPath,
                  ...(line !== undefined ? { line } : {}),
                });
              }
            }
            return {
              workbenchVisible: next.main.open,
              path: canonicalPath,
              ...(line !== undefined ? { line } : {}),
            };
          },
          previewHtml: async ({ sessionId, canonicalPath, rootDir, mode }) => {
            const reg = windowRegistry;
            const existingBrowserTab = reg?.getSnapshot().main.tabs.find(
              (tab) => tab.kind === 'browser' && (tab.sessionId ?? reg.getSnapshot().main.sessionId) === sessionId,
            );
            const served = await activeMediaServer.serveHtmlFile({
              rootDir,
              filePath: canonicalPath,
              ...(existingBrowserTab ? { tabId: existingBrowserTab.id } : {}),
              sessionId,
              mode,
            });
            let workbenchVisible = false;
            let boundTabId = existingBrowserTab?.id;
            if (reg) {
              const next = reg.dispatch(
                {
                  type: 'add-tab',
                  input: {
                    kind: 'browser',
                    pane: existingBrowserTab?.pane ?? 'primary',
                    title: served.title || path.basename(canonicalPath),
                    initialUrl: served.url,
                    sessionId,
                    reuse: 'kind',
                    open: true,
                  },
                },
                { windowId: 'main', role: 'main' },
              );
              workbenchVisible = next.main.open;
              const targetTab =
                next.main.tabs.find((tab) => tab.id === next.main.activePrimaryTabId && tab.kind === 'browser') ??
                next.main.tabs.find((tab) => tab.kind === 'browser');
              boundTabId = targetTab?.id ?? boundTabId;
              if (boundTabId) {
                activeMediaServer.bindHtmlTokenToTab(served.url, boundTabId, sessionId);
              }
            }
            if (browserService && boundTabId) {
              const existingPage = browserService.listPages().find((p) => p.paneId === boundTabId);
              if (existingPage) {
                await browserService.navigate({ pageId: existingPage.pageId, url: served.url });
                browserService.activatePage(existingPage.pageId);
              }
            }
            return {
              workbenchVisible,
              url: served.url,
              title: served.title || path.basename(canonicalPath),
              mode,
            };
          },
          openSettings: async ({ section }) => {
            if (live.mainWindow && !live.mainWindow.isDestroyed()) {
              live.mainWindow.webContents.send(IPC_CHANNELS.HARNESS_UI_ACTION_EVENT, {
                kind: 'open_settings',
                section,
              });
            }
            return { opened: true as const, section };
          },
          revealBrowser: async ({ sessionId }) => {
            const reg = windowRegistry;
            if (!reg) return { workbenchVisible: false };
            const { main } = reg.getSnapshot();
            const existing = main.tabs.find(
              (tab) => tab.kind === 'browser' && (tab.sessionId ?? main.sessionId) === sessionId,
            );
            const next = reg.dispatch(
              {
                type: 'add-tab',
                input: {
                  kind: 'browser',
                  pane: existing?.pane ?? 'primary',
                  title: t('common.workbenchTab.browser'),
                  sessionId,
                  reuse: 'kind',
                  open: true,
                },
              },
              { windowId: 'main', role: 'main' },
            );
            return { workbenchVisible: next.main.open };
          },
          notifyUiAction: (event) => {
            const authorized = windowRegistry?.getAuthorizedWebContents() ?? [];
            for (const wc of authorized) {
              if (!wc.isDestroyed?.()) {
                wc.send(IPC_CHANNELS.HARNESS_UI_ACTION_EVENT, event);
              }
            }
          },
        }),
        networkApprover: async (req: NetworkConnectionApprovalRequest) => {
          if (!live.mainWindow || live.mainWindow.isDestroyed()) {
            return { approved: false, reason: t('main.networkWindowUnavailable') };
          }
          const purposeLabel =
            req.purpose === 'probe-protocol'
              ? t('main.networkProtocolProbe')
              : req.purpose === 'list-models'
                ? t('main.networkModelRefresh')
                : t('main.networkConnectionTest');
          const res = await dialog.showMessageBox(live.mainWindow, {
            type: 'question',
            buttons: [t('main.networkDeny'), t('main.networkAllowOnce', { purpose: purposeLabel }), t('main.networkAllowProvider')],
            defaultId: 1,
            cancelId: 0,
            noLink: true,
            title: t('main.networkConfirmTitle'),
            message: t('main.networkConfirmMessage', { provider: req.providerId, purpose: purposeLabel }),
            detail: [
              req.baseUrl ? t('main.networkTarget', { url: req.baseUrl }) : t('main.networkDefaultTarget'),
              req.modelId ? t('main.networkModel', { model: req.modelId }) : t('main.networkDefaultModel'),
              t('main.networkBillingNote'),
              t('main.networkRevokeNote'),
            ].join('\n'),
          });
          if (res.response === 2) {
            return { approved: true, remember: true };
          }
          if (res.response === 1) {
            return { approved: true };
          }
          return { approved: false, reason: t('main.networkUserDenied') };
        },
      });
    } catch (err) {
      console.error(
        '[main]', t('main.logRuntimeInitFailed'),
        err instanceof Error ? err.message : String(err),
      );
      app.exit(1);
      return;
    }

    const preloadPath = path.resolve(import.meta.dirname, '../preload/index.cjs');
    const iconPath = resolveAppIconPath();
    const notificationIconPath = resolveAppNotificationIconPath();

    const activeRuntime = live.runtime;
    if (!activeRuntime) {
      console.error('[main]', t('main.logRuntimeUnavailable'));
      app.exit(1);
      return;
    }
    // 恢复视频壁纸令牌，过期或超限文件自动丢弃。
    loadWallpaperVideoMap(
      path.join(activeRuntime.layout.storageDir, 'wallpaper-video-map.json'),
      wallpaperVideoFiles,
    );

    // S08：仅登记本次运行时通过独占 mkdirSync 实际新建的受控子目录，绝不以目录差集误认领并发外部条目
    if (
      earlyLayout &&
      activeRuntime.layout.baseDataDir === earlyLayout.baseDataDir &&
      activeRuntime.ownedCreatedSubdirs.length > 0
    ) {
      try {
        recordAppOwnedEntries(activeRuntime.layout.baseDataDir, {
          subdirs: activeRuntime.ownedCreatedSubdirs,
        });
      } catch {
        // ignore post-runtime ownership bookkeeping failure
      }
    }

    // S03（P0-03）：媒体与本地 HTML 静态服务复用宿主 PathGuard，强制使用签发时的真实授权根并检查 ev.ok
    activeMediaServer.setPathPolicyGuard(
      createMediaServerPathGuard(() => activeRuntime.getPathPolicy()),
    );

    // 布局只落应用数据目录，不进工作区：窗口位置与页签归属属于本机界面状态。
    const sessionExists = (sessionId: string): boolean => {
      try {
        return activeRuntime.storage.getSession(sessionId)?.deletedAt === null;
      } catch {
        return false;
      }
    };
    const isActiveMainSession = (sessionId: string): boolean => {
      try {
        const session = activeRuntime.storage.getSession(sessionId);
        return Boolean(session && session.kind === 'main' && session.deletedAt === null && session.archivedAt === null);
      } catch {
        return false;
      }
    };
    layoutStore = new WorkbenchLayoutStore({
      filePath: path.join(activeRuntime.layout.storageDir, 'workbench-layout.json'),
      sessionExists,
      conversationSessionExists: isActiveMainSession,
      onError: (err) => {
        console.error(
          '[main]', t('main.logLayoutFallback'),
          err instanceof Error ? err.message : String(err),
        );
      },
    });
    const activeLayoutStore = layoutStore;
    const restoredLayout = activeLayoutStore.load({ sessionExists, conversationSessionExists: isActiveMainSession });
    const restoredBounds = clampBoundsToWorkArea(restoredLayout.mainBounds, screen);
    const restoreMaximized = restoredLayout.mainMaximized === true;
    const defaultMainSize = resolveDefaultWindowSize(1280, 820, screen);
    const initialThemeQuery = resolveInitialThemeQuery(startupSettings);

    const win = new BrowserWindow({
      title: t('common.brandName'),
      icon: iconPath,
      width: restoredBounds?.width ?? defaultMainSize.width,
      height: restoredBounds?.height ?? defaultMainSize.height,
      ...(restoredBounds ? { x: restoredBounds.x, y: restoredBounds.y } : {}),
      // 下限按「单栏会话 + 图标态输入台」实测可用的尺寸定；三栏展开由窄窗浮层分支承接。
      minWidth: 560,
      minHeight: 480,
      show: false,
      autoHideMenuBar: true,
      // 窗口三键与产品同层：隐藏原生标题栏，Windows 用 titleBarOverlay 把三键画在全站纯净顶框这一层。
      frame: true,
      titleBarStyle: 'hidden',
      ...getWindowChromeOptions('main', initialThemeQuery.baseTheme),
      webPreferences: {
        preload: preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInWorker: false,
        nodeIntegrationInSubFrames: false,
        sandbox: true,
        webSecurity: true,
        webviewTag: false,
        allowRunningInsecureContent: false,
        plugins: true,
      },
    });
    live.mainWindow = win;

    const allowedExternalDocsUrls = new Set<string>(
      [...listProviderPresets()]
        .map((p) => p.helpUrl.trim())
        .filter((u) => u.startsWith('https://')),
    );

    const diagnostics = createRuntimeDiagnostics({
      enabled: !isTestMode,
      append: (line, signal) => appendRuntimeDiagnosticLog(activeRuntime.layout, line, signal),
      redact: (text) => redactCrashText(redactSecrets(text, activeRuntime.vault?.getAllSessionSecrets() ?? [])),
    });
    runtimeDiagnostics = diagnostics;

    /** 与主窗同一套硬约束：禁止开新窗口、禁止挂 webview、禁止导航出受控渲染器。 */
    const hardenWebContents = (
      target: Electron.WebContents, options?: { onRecoveryNavigate?: (url: string) => boolean },
    ): void => {
      target.setWindowOpenHandler((details) => {
        try {
          const parsed = new URL(details.url);
          if (parsed.protocol === 'https:' && allowedExternalDocsUrls.has(details.url)) {
            setImmediate(() => {
              void shell.openExternal(details.url).catch(() => {});
            });
          }
        } catch {
          // ignore invalid external url
        }
        return { action: 'deny' };
      });
      target.on('will-attach-webview', (event) => {
        event.preventDefault();
      });
      target.on('will-navigate', (event, targetUrl) => {
        if (options?.onRecoveryNavigate?.(targetUrl)) {
          event.preventDefault();
          return;
        }
        if (!isAllowedRendererUrl(targetUrl, allowedOriginConfig)) {
          event.preventDefault();
        }
      });
      target.on('console-message', (event) => {
        const message = diagnostics.captureRendererError(target, event, allowedOriginConfig);
        if (message) console.error(`[renderer] ${message}`);
      });
    };
    const currentTheme = () => {
      try {
        return resolveInitialThemeQuery(activeRuntime.getSettings());
      } catch {
        return initialThemeQuery;
      }
    };
    const loadMainRenderer = async (window: BrowserWindow, options?: { freshSession?: boolean }) => {
      const query = { ...currentTheme(), locale: getLocale(), ...(options?.freshSession ? { jsllFreshSession: '1' } : {}) };
      if (devServerUrl) await window.loadURL(withWindowQuery(devServerUrl, query));
      else await window.loadFile(rendererHtmlPath, { query });
    };
    const canLoad = () => !live.isQuitting && !win.isDestroyed() && !win.webContents.isDestroyed();
    const mainWindowRecovery = createMainWindowRecoveryCoordinator({
      loadRenderer: (options) => loadMainRenderer(win, options),
      loadUrl: (url) => win.loadURL(url),
      canLoad,
      currentUrl: () => (win.webContents.isDestroyed() ? '' : win.webContents.getURL()),
      isAllowedRendererUrl: (url) => isAllowedRendererUrl(url, allowedOriginConfig),
      redactReason: (reason) => redactSecrets(reason, activeRuntime.vault?.getAllSessionSecrets() ?? []),
      getDisplayContext: () => ({ locale: getLocale(), baseTheme: currentTheme().baseTheme }),
      isQuitting: () => live.isQuitting,
      setNavigationReady: (ready) => { desktopNavigationReady = ready; },
      onError: () => console.error('[main] Recovery navigation failed'),
    });
    hardenWebContents(win.webContents, { onRecoveryNavigate: mainWindowRecovery.onRecoveryNavigate });
    win.webContents.on('render-process-gone', (_event, details) => {
      mainWindowRecovery.onRenderProcessGone({ reason: details.reason, exitCode: details.exitCode });
    });

    // M6-5 桌面通知：窗口不在前台时，轮次完成 / 出错、等待审批、模型提问发系统通知；点通知回到对应会话。
    // 通知对象弹出后若没人引用会被回收，用户过一会儿再点就没有反应：主进程留住，设上限，主窗口重新获得焦点时收回
    const liveNotices = new Set<Notification>();
    win.on('focus', () => {
      for (const notice of liveNotices) notice.close();
      liveNotices.clear();
    });
    // 隔离测试模式下把每次发出的通知记一行，供真机脚本成对断言（正式运行不写）
    const noticeLogPath = isTestMode ? process.env.JIUSHILILU_NOTICE_LOG?.trim() || null : null;
    const desktopNotifier = createDesktopNotifier({
      isWindowFocused: () => !win.isDestroyed() && win.isFocused() && !win.isMinimized(),
      getSettings: () => {
        const current = activeRuntime.getSettings();
        return {
          desktopNotifications: current.desktopNotifications !== false,
          desktopNotificationSound: current.desktopNotificationSound !== false,
        };
      },
      getSession: (sessionId) => {
        try {
          return activeRuntime.storage.getSession(sessionId);
        } catch {
          return null;
        }
      },
      show: ({ title, body, silent, onClick }) => {
        if (!Notification.isSupported()) return;
        if (noticeLogPath) {
          try {
            fs.appendFileSync(noticeLogPath, `${JSON.stringify({ title, body, silent, supported: true, at: Date.now() })}\n`);
          } catch {
            // 测试日志写失败不影响通知
          }
        }
        const notice = new Notification({ title, body, silent, icon: notificationIconPath ?? iconPath });
        liveNotices.add(notice);
        if (liveNotices.size > 20) {
          const oldest = liveNotices.values().next().value as Notification;
          liveNotices.delete(oldest);
          oldest.close();
        }
        const release = () => liveNotices.delete(notice);
        notice.on('click', () => {
          release();
          onClick();
        });
        // 不监听 notice.on('close', release)：Windows Toast 超时收入通知中心时会触发 close，释放引用会导致用户随后点击失效；由 click、win.on('focus') 与上限 20 FIFO 兜底回收。
        notice.show();
      },
      openSession: (sessionId) => {
        dispatchDesktopAction({ kind: 'open-session', sessionId });
      },
      nowMs: () => Date.now(),
    });
    // 延后到本轮事件分发之后再判断：命中时要读设置文件，不能挡在事件转发给界面之前；'turn.failed' 已涵盖拒绝与中止的细分分类
    const unsubscribeDesktopNotifier = activeRuntime.service.subscribeAll((event) => {
      if (event.type !== 'turn.completed' && event.type !== 'turn.failed'
        && event.type !== 'approval.requested' && event.type !== 'question.requested' && event.type !== 'vault.requested'
        && event.type !== 'approval.resolved' && event.type !== 'question.resolved' && event.type !== 'vault.resolved') return;
      setImmediate(() => desktopNotifier.handle(event));
    });
    win.on('closed', unsubscribeDesktopNotifier);
    const unsubscribeTasks = activeRuntime.backgroundTasks.subscribe(event => {
      setImmediate(() => { if (!win.isDestroyed()) desktopNotifier.handleBackgroundTask(event); });
    });
    win.on('closed', unsubscribeTasks);

    const registry = new WorkbenchWindowRegistry({
      layoutStore: activeLayoutStore,
      rendererHtmlPath,
      devServerUrl,
      preloadPath,
      iconPath,
      hardenWindow: (detached) => {
        hardenWebContents(detached.webContents);
        // 主动回嵌/关页签会先摘除注册记录；在身份仍有效时捕获，关闭后仍须撤销。
        const window = registry.getWindowInfoById(detached.webContents.id);
        if (window) detached.on('closed', () => {
          vaultRequests?.cancelByWindow(window.windowId, 'window_closed');
          activeRuntime.vault?.revokeWindow(window.windowId);
        });
      },
      isMainSession: isActiveMainSession,
      reattachConversation: (sessionId) => dispatchDesktopAction({ kind: 'open-session', sessionId }),
      cleanupSubscriptions: (webContentsId) => {
        ipcRouter?.cleanupWebContentsSubscriptions(webContentsId);
        mediaPermission.handleWebContentsDestroyed(webContentsId);
      },
      focusMainWindow: () => {
        if (live.mainWindow && !live.mainWindow.isDestroyed()) {
          if (!live.mainWindow.isVisible()) live.mainWindow.show();
          if (live.mainWindow.isMinimized()) live.mainWindow.restore();
          live.mainWindow.focus();
        }
      },
      closePty: (ptyId) => {
        try {
          void activeRuntime.service.getWorkbenchPort().ptyClose(ptyId);
        } catch {
          // 页签关闭时 shell 可能已自行退出；关闭失败不影响布局收敛。
        }
      },
      getInitialThemeQuery: currentTheme,
      onError: (err) => {
        console.error(
          '[main]', t('main.logMultiWindowFailed'),
          err instanceof Error ? err.message : String(err),
        );
      },
    });
    registry.attachMainWindow(win);
    windowRegistry = registry;
    activeRuntime.service.setSessionArchivedCleanup((sessionId) => {
      registry.closeConversationWindow(sessionId);
    });
    activeRuntime.service.setSessionDeletedCleanup((sessionId) => {
      registry.closeConversationWindow(sessionId);
    });

    /**
     * 内置浏览器宿主：主窗口内容层之上的原生视图。
     * 为什么在窗口之后创建：`WebContentsView` 必须挂到具体窗口的 contentView 上；
     * 为什么用独立 partition：默认 session 的 webRequest 只放行本地/开发源，网页会被全量拦掉。
     */
    const browser = new BrowserService({
      isVaultAvailable: () => vaultRequests?.isAvailable() ?? false,
      redactForSession: (id, text) => redactSecrets(text, id ? activeRuntime.vault?.getSessionSecrets(id) : []),
      attachNetworkSession: system.attachBrowserSession,
      detachNetworkSession: system.detachBrowserSession,
      getSettings: () => activeRuntime.getSettings(),
      resolveWorkspaceRoot: (sessionId) => activeRuntime.storage.getSession(sessionId)?.workspaceRoot,
      getWindow: () => (live.mainWindow && !live.mainWindow.isDestroyed() ? live.mainWindow : null),
      dataDir: activeRuntime.layout.storageDir,
      // 页签分区位于 userData/Partitions；关闭页签后按此路径尽力删除，便于磁盘核对。
      partitionsDir: path.join(app.getPath('userData'), 'Partitions'),
      emit: (event) => browserIpc?.emit(event),
      authorizeNavigation: (info) => {
        if (activeMediaServer.isLocalHtmlPreviewUrl(info.url)) {
          return activeMediaServer.canBindHtmlTokenToPage(info.url, info.pageId, {
            tabId: info.paneId,
            sessionId: info.sessionId,
          });
        }
        return true;
      },
      onPageNavigated: (info) => {
        vaultRequests?.cancelByPage(info.pageId, 'page_navigated');
        activeRuntime.vault?.revokePage(info.pageId);
        if (activeMediaServer.isLocalHtmlPreviewUrl(info.url)) {
          activeMediaServer.bindHtmlTokenToPage(info.url, info.pageId, {
            tabId: info.paneId,
            sessionId: info.sessionId,
          });
        }
      },
      onPageClosed: (info) => {
        vaultRequests?.cancelByPage(info.pageId, 'page_closed');
        activeRuntime.vault?.revokePage(info.pageId);
        activeMediaServer.revokeHtmlTokensForPage(info.pageId);
        activeMediaServer.revokeHtmlTokensForTab(info.pageId);
      },
      resolvePaneId: (sessionId) => {
        const { main } = registry.getSnapshot();
        const tabs = main.tabs.filter((tab) => tab.kind === 'browser' && (tab.sessionId ?? main.sessionId) === sessionId);
        const browserTab = tabs.find((tab) => tab.id === main.activePrimaryTabId || tab.id === main.activeSecondaryTabId) ?? tabs[0];
        if (main.sessionId !== sessionId) return browserTab?.id;
        if (browserTab && main.open && (browserTab.id === main.activePrimaryTabId || browserTab.id === main.activeSecondaryTabId)) return browserTab.id;
        const next = registry.dispatch({
          type: 'add-tab',
          input: {
            kind: 'browser', pane: browserTab?.pane ?? 'primary', sessionId,
            title: t('common.workbenchTab.browser'), reuse: 'kind', open: true,
          },
        }, { windowId: 'main', role: 'main' });
        return next.main.tabs.find((tab) => tab.id === (browserTab?.pane === 'secondary'
          ? next.main.activeSecondaryTabId : next.main.activePrimaryTabId))?.id;
      },
      confirm: async (input) => {
        if (!live.mainWindow || live.mainWindow.isDestroyed()) return false;
        const res = await dialog.showMessageBox(live.mainWindow, {
          type: 'question',
          buttons: [t('main.browserConfirmDeny'), t('main.browserConfirmAllowOnce')],
          defaultId: 0,
          cancelId: 0,
          noLink: true,
          title: input.title,
          message: input.message,
          detail: input.detail,
        });
        return res.response === 1;
      },
    });
    browserService = browser;
    browserIpc = registerBrowserIpcHandlers({
      ipcMain,
      service: browser,
      // 原生网页视图挂在主窗口，其控件和事件也由主窗口持有。
      getWindowWebContents: () => live.mainWindow && !live.mainWindow.isDestroyed() ? live.mainWindow.webContents : null,
      canUsePane: (paneId, sessionId) => {
        const { main } = registry.getSnapshot();
        return main.tabs.some((tab) => tab.id === paneId && tab.kind === 'browser' &&
          (sessionId === undefined || (tab.sessionId ?? main.sessionId) === sessionId));
      },
      allowedOriginConfig,
    });

    externalCliService = new ExternalCliService({
      settingsProvider: () => live.runtime?.getSettings().externalCli ?? DEFAULT_EXTERNAL_CLI_SETTINGS,
      workspaceRootProvider: () => live.runtime?.getDefaultWorkspaceDir() ?? null,
      knownSecretsProvider: () => live.runtime?.getKnownSecrets() ?? [],
      worktreeRoot: path.join(activeRuntime.layout.storageDir, 'external-cli-worktrees'),
      confirmDispatch: async (req) => {
        if (!live.mainWindow || live.mainWindow.isDestroyed()) return 'deny';
        const modeLabel = req.mode === 'worktree' ? te('modeWorktree') : te('modeReadOnly');
        const enforcement =
          req.mode === 'worktree'
            ? te('modeWorktreeHint')
            : req.readOnlyEnforcement === 'unconstrained_pty'
              ? te('dispatchReadOnlyUnconstrainedPty')
              : te(
                  req.readOnlyEnforcement === 'cli_flag' ? 'readOnlyEnforcedByCli' : 'readOnlyEnforcedByPrompt',
                  { name: req.profileName },
                );
        const detail = te('dispatchApproveDetail', {
          mode: modeLabel,
          workspace: req.workspaceRoot ?? '-',
          enforcement,
          preview: req.promptPreview,
        });
        if (req.mode === 'read_only' && req.readOnlyEnforcement === 'unconstrained_pty') {
          const res = await dialog.showMessageBox(live.mainWindow, {
            type: 'warning',
            title: te('dispatchApproveTitle'),
            message: te('dispatchApproveReadOnlyMessage', { name: req.profileName }),
            detail,
            buttons: [te('dispatchApproveAllowOnce'), te('dispatchApproveDeny')],
            defaultId: 0,
            cancelId: 1,
            noLink: true,
          });
          return res.response === 0 ? 'once' : 'deny';
        }
        if (req.mode === 'read_only') {
          const res = await dialog.showMessageBox(live.mainWindow, {
            type: 'question',
            title: te('dispatchApproveTitle'),
            message: te('dispatchApproveReadOnlyMessage', { name: req.profileName }),
            detail,
            buttons: [
              te('dispatchApproveAllowSession'),
              te('dispatchApproveAllowOnce'),
              te('dispatchApproveDeny'),
            ],
            defaultId: 0,
            cancelId: 2,
            noLink: true,
          });
          if (res.response === 0) return 'session';
          if (res.response === 1) return 'once';
          return 'deny';
        }
        const res = await dialog.showMessageBox(live.mainWindow, {
          type: 'question',
          title: te('dispatchApproveTitle'),
          message: te('dispatchApproveWorktreeMessage', { name: req.profileName }),
          detail,
          buttons: [te('dispatchApproveConfirmWorktree'), te('dispatchApproveDeny')],
          defaultId: 0,
          cancelId: 1,
          noLink: true,
        });
        return res.response === 0 ? 'once' : 'deny';
      },
    });
    disposeExternalCliWakeup = wireExternalCliWorkerWakeup(
      externalCliService,
      (input) => live.runtime?.service.dispatchInternalWakeup(input) ?? false,
    );
    const externalCliActions: DesktopExternalCliActions = {
      scanInstalled: async () => externalCliService?.scanInstalled() ?? [],
      listTasks: async () => externalCliService?.listTasks() ?? [],
      getTaskOutput: async (taskId) => externalCliService?.getTaskOutput(taskId) ?? [],
      dispatch: (input) => externalCliService!.dispatch(input),
      stop: (taskId) => externalCliService!.stop(taskId),
      followUp: (input) => externalCliService!.followUp(input),
      getDiff: (taskId) => externalCliService!.getDiff(taskId),
      applyDiff: (input) => externalCliService!.applyDiff(input),
      togglePty: (input) => externalCliService!.togglePty(input),
      writePty: async (input) => externalCliService!.writePty(input),
      resizePty: async (input) => externalCliService!.resizePty(input),
      subscribe: (listener) => externalCliService!.subscribe(listener),
    };

    desktopAutomationService = new DesktopAutomationService({
      onVaultRevoked: hwnd => {
        vaultRequests?.cancelByDesktop('vault_unavailable', hwnd);
        if (hwnd) activeRuntime.vault?.revokePage('desktop:' + hwnd.toLowerCase());
        else activeRuntime.vault?.revokePagePrefix('desktop:');
      },
      driverManager: new CuaDriverManager({ driverRootDir: path.join(activeRuntime.layout.storageDir, 'desktop-driver') }),
      confirmForegroundEscalation: async (prompt) => {
        if (!live.mainWindow || live.mainWindow.isDestroyed()) return 'deny';
        const { response } = await dialog.showMessageBox(live.mainWindow, {
          type: 'warning', noLink: true, defaultId: 0, cancelId: 2,
          title: td('confirmForegroundTitle'),
          message: td('confirmForegroundMessage', { title: prompt.title || prompt.processName,
            processName: prompt.processName, action: prompt.action }),
          detail: td('confirmForegroundDetail', { hotkey: prompt.hotkey }),
          buttons: [td('confirmForegroundTakeover'), td('confirmForegroundAllowOnce'), td('confirmForegroundDeny')],
        });
        return response === 1 ? 'allow_once' : response === 0 ? 'takeover' : 'deny';
      },
      globalShortcut: {
        register: (accelerator, callback) => globalShortcut.register(accelerator, callback),
        unregister: (accelerator) => globalShortcut.unregister(accelerator),
      },
      getOwnPids: () => {
        const pids = new Set<number>([process.pid]);
        for (const metric of app.getAppMetrics()) {
          if (typeof metric.pid === 'number' && metric.pid > 0) {
            pids.add(metric.pid);
          }
        }
        for (const w of BrowserWindow.getAllWindows()) {
          if (!w.isDestroyed()) {
            const rendererPid = w.webContents.getOSProcessId();
            if (rendererPid > 0) pids.add(rendererPid);
          }
        }
        return [...pids];
      },
      settingsProvider: () =>
        live.runtime?.getSettings().desktopAutomation ?? DEFAULT_DESKTOP_AUTOMATION_SETTINGS,
      persistSettings: (next) => {
        live.runtime?.updateSettings({ desktopAutomation: next });
      },
      confirmWindowAuthorization: async (prompt) => {
        if (!live.mainWindow || live.mainWindow.isDestroyed()) return 'deny';
        const res = await dialog.showMessageBox(live.mainWindow, {
          type: 'question',
          title: td('confirmAuthorizeTitle'),
          message: td('confirmAuthorizeMessage', {
            title: prompt.title || prompt.processName,
            processName: prompt.processName,
          }),
          detail: td('confirmAuthorizeDetail', { hotkey: prompt.hotkey }),
          buttons: [
            td('confirmAuthorizeAllowSession'),
            td('confirmAuthorizeAllowPersistent'),
            td('confirmAuthorizeDeny'),
          ],
          defaultId: 0,
          cancelId: 2,
          noLink: true,
        });
        if (res.response === 0) return 'session';
        if (res.response === 1) return 'persistent';
        return 'deny';
      },
    });
    const pip = new DesktopPipWindowController({
      storageDir: activeRuntime.layout.storageDir, preloadPath, iconPath, screenApi: screen,
      createWindow: options => new BrowserWindow(options),
      loadWindow: (window, query) => devServerUrl
        ? window.loadURL(withWindowQuery(devServerUrl, query))
        : window.loadFile(rendererHtmlPath, { query }),
      getInitialThemeQuery: () => resolveInitialThemeQuery(activeRuntime.getSettings()),
      hardenWindow: window => hardenWebContents(window.webContents),
      cleanupSubscriptions: id => ipcRouter?.cleanupWebContentsSubscriptions(id),
      onClosed: () => desktopAutomationService?.setPipDetached(false),
    });
    desktopPipWindow = pip;
    const unsubscribePip = desktopAutomationService.subscribe(state => pip.onStateChanged(state));
    const unsubscribeContinue = desktopAutomationService.subscribeHandbackContinue(event => {
      const main = live.mainWindow;
      if (!main || main.isDestroyed()) return;
      const wc = main.webContents;
      if (!wc.isDestroyed()) wc.send(IPC_CHANNELS.DESKTOP_AUTOMATION_HANDBACK_CONTINUE, event);
    });
    let pipDisposed = false;
    disposeDesktopPip = () => {
      if (pipDisposed) return;
      pipDisposed = true;
      unsubscribePip();
      unsubscribeContinue();
      pip.dispose();
      if (desktopPipWindow === pip) desktopPipWindow = null;
    };
    win.once('closed', disposeDesktopPip);

    const desktopAutomationActions: DesktopAutomationActions = {
      getDriverStatus: () => desktopAutomationService!.getDriverStatus(),
      installDriver: (options) => desktopAutomationService!.installDriver(options),
      cancelDriverInstall: () => desktopAutomationService!.cancelDriverInstall(),
      uninstallDriver: () => desktopAutomationService!.uninstallDriver(),
      selfCheck: () => desktopAutomationService!.selfCheck(),
      listWindows: (sessionId) => desktopAutomationService!.listWindows(sessionId),
      getStatus: () => desktopAutomationService!.getStatus(),
      authorizeWindow: (input) => desktopAutomationService!.authorizeWindow(input),
      revokeWindow: (idOrProcessName) => desktopAutomationService!.revokeWindow(idOrProcessName),
      takeover: sessionId => desktopAutomationService!.takeover(sessionId),
      handback: options => desktopAutomationService!.handback(options),
      setPipDetached: detached => {
        try {
          desktopAutomationService!.setPipDetached(detached);
          if (desktopAutomationService!.getStatus().pipDetached) {
            if (desktopPipWindow) desktopPipWindow.show();
            else desktopAutomationService!.setPipDetached(false);
          } else {
            desktopPipWindow?.close();
          }
        } catch {
          desktopAutomationService?.setPipDetached(false);
        }
        return desktopAutomationService!.getStatus();
      },
      emergencyStop: () => desktopAutomationService!.emergencyStop(),
      testHotkey: (hotkey) => desktopAutomationService!.testHotkey(hotkey),
      subscribe: (listener) => desktopAutomationService!.subscribe(listener),
    };

    const updateDownloadDir = path.join(activeRuntime.layout.storageDir, 'updates');
    const testUpdateSigner = isTestMode
      ? process.env.JIUSHILILU_TEST_UPDATE_SIGNER_PUBLIC_KEY?.trim()
      : undefined;
    live.appUpdater = new AppUpdater({
      currentVersion: app.getVersion(),
      downloadDir: updateDownloadDir,
      installStateStore: new AppUpdateInstallStateStore(updateDownloadDir),
      signerPublicKeys: testUpdateSigner
        ? [testUpdateSigner]
        : PRODUCTION_UPDATE_SIGNER_PUBLIC_KEYS,
      getSettings: () => activeRuntime.getSettings(),
      getActiveTaskCount: () => {
        const activeSessions = activeRuntime.storage
          .listSessions()
          .filter((s) => Boolean(s.activeTurnId) || s.status === 'running').length;
        const runningSubagents = activeRuntime.storage.listRunningSubagentRuns().length;
        const activeTeams = activeRuntime.storage
          .listTeams(false)
          .filter(
            (t) =>
              !t.archivedAt &&
              activeRuntime.teamService
                .getStatus(t.id)
                .members.some((m) => m.state === 'working'),
          ).length;
        return activeSessions + runningSubagents + activeTeams;
      },
      spawnInstaller: (installerPath) => new Promise<void>((resolve, reject) => {
        const child = spawn(installerPath, [], {
          detached: true,
          stdio: 'ignore',
          windowsHide: false,
        });
        child.once('spawn', () => {
          child.unref();
          resolve();
        });
        child.once('error', reject);
      }),
      quitApp: () => {
        live.isQuitting = true;
        app.quit();
      },
    });
    await live.appUpdater.initialize();

    function activateTrayAction(action: TrayAction): void {
      switch (action.kind) {
        case 'new-session':
        case 'open-session':
          dispatchDesktopAction(action);
          queueSessionShortcutsRefresh();
          break;
        case 'show':
          showMainWindow();
          break;
        case 'update':
          showMainWindow();
          void live.appUpdater?.checkForUpdates();
          break;
        case 'quit':
          live.isQuitting = true;
          app.quit();
          break;
      }
    }

    const getShortcutSessions = () => activeRuntime.storage.listSessions().map((item) => {
      const active = Boolean(item.activeTurnId) || item.status === 'running';
      return {
        id: item.id,
        title: item.title,
        updatedAt: item.updatedAt,
        unread: unreadSessions.has(item.id),
        active,
        approval: active && activeRuntime.service.listPendingApprovals(item.id).length > 0,
        question: active && activeRuntime.service.listPendingQuestions(item.id).length > 0,
      };
    });
    type ShortcutSession = ReturnType<typeof getShortcutSessions>[number];
    function createTrayMenu(shortcutSessions: readonly ShortcutSession[]): Menu {
      const toElectronMenu = (item: ReturnType<typeof buildTrayMenu>[number]): MenuItemConstructorOptions => {
        if (item.type === 'separator') return { type: 'separator' };
        return {
          label: item.label,
          enabled: Boolean(item.action || item.submenu),
          submenu: item.submenu?.map(toElectronMenu),
          click: item.action ? activateTrayAction.bind(null, item.action) : undefined,
        };
      };
      return Menu.buildFromTemplate(buildTrayMenu(shortcutSessions).map(toElectronMenu));
    }

    let lastJumpList = '';
    function updateJumpList(shortcutSessions: readonly ShortcutSession[]): void {
      if (process.platform !== 'win32') return;
      const appArg = app.isPackaged ? '' : `"${app.getAppPath()}" `;
      const launchTask = (action: DesktopSessionAction, title: string) => ({
        type: 'task' as const,
        program: process.execPath,
        args: appArg + desktopSessionArg(action),
        title,
        iconPath: process.execPath,
        iconIndex: 0,
      });
      const recent = sortRecentTraySessions(shortcutSessions).slice(0, 3)
        .map((item) => launchTask({ kind: 'open-session', sessionId: item.id }, formatSessionMenuTitle(item.title, false)));
      const newTask = launchTask({ kind: 'new-session' }, t('main.trayNewSession'));
      const recentName = t('main.trayRecentSessions');
      const signature = JSON.stringify({ locale: getLocale(), newTask, recentName, recent });
      if (signature === lastJumpList) return;
      try {
        const removed = new Set(app.getJumpListSettings().removedItems.map((item) => item.args));
        const items = recent.filter((item) => !removed.has(item.args));
        const categories: JumpListCategory[] = [{ type: 'tasks', items: [newTask] }];
        if (items.length) categories.push({ type: 'custom', name: recentName, items });
        if (app.setJumpList(categories) === 'ok') lastJumpList = signature;
        else if (app.setUserTasks([newTask, ...items].map((item) => ({
          program: item.program,
          arguments: item.args,
          title: item.title,
          description: item.title,
          iconPath: item.iconPath,
          iconIndex: item.iconIndex,
        })))) lastJumpList = signature;
      } catch {
        // 当前 Windows 会话可能不提供任务栏接口。
      }
    }

    let shortcutsTimer: ReturnType<typeof setTimeout> | undefined;
    const refreshSessionShortcuts = () => {
      if (win.isDestroyed() || live.isQuitting) return;
      const shortcutSessions = getShortcutSessions();
      const validIds = new Set(shortcutSessions.map((item) => item.id));
      for (const id of unreadSessions) {
        if (!validIds.has(id)) unreadSessions.delete(id);
      }
      if (tray && process.platform !== 'win32') tray.setContextMenu(createTrayMenu(shortcutSessions));
      updateJumpList(shortcutSessions);
    };
    function queueSessionShortcutsRefresh(): void {
      if (isTestMode || shortcutsTimer || live.isQuitting || (!tray && process.platform !== 'win32')) return;
      shortcutsTimer = setTimeout(() => {
        shortcutsTimer = undefined;
        refreshSessionShortcuts();
      }, 120);
    }
    onShortcutsDirty = queueSessionShortcutsRefresh;

    const markVisibleSessionRead = () => {
      if (!win.isVisible() || !win.isFocused()) return;
      const sessionId = registry.getSnapshot().main.sessionId;
      if (sessionId && unreadSessions.delete(sessionId)) queueSessionShortcutsRefresh();
    };
    if (!isTestMode) {
      if (iconPath) {
        try {
          tray = new Tray(iconPath);
          tray.setToolTip(t('common.brandName'));
          tray.on('double-click', showMainWindow);
          if (process.platform === 'win32') {
            tray.on('right-click', () => tray?.popUpContextMenu(createTrayMenu(getShortcutSessions())));
          }
          trayReady = true;
        } catch {
          tray?.destroy();
          tray = null;
          trayReady = false;
        }
      }
      win.on('focus', markVisibleSessionRead);
      const unsubscribe = activeRuntime.service.subscribeAll((event) => {
        switch (event.type) {
          case 'message.completed':
            if (!('message' in event.payload) || event.payload.message.role !== 'assistant') return;
            break;
          case 'turn.completed':
          case 'turn.failed':
          case 'turn.started':
          case 'turn.stopped':
          case 'approval.requested':
          case 'approval.resolved':
          case 'question.requested':
          case 'question.resolved':
            break;
          default:
            return;
        }
        if ((event.type === 'message.completed' || event.type === 'turn.completed' || event.type === 'turn.failed') &&
            (!win.isFocused() || registry.getSnapshot().main.sessionId !== event.sessionId) &&
            activeRuntime.storage.getSession(event.sessionId)?.kind === 'main') {
          unreadSessions.add(event.sessionId);
        }
        queueSessionShortcutsRefresh();
      });
      win.on('closed', () => {
        clearTimeout(shortcutsTimer);
        unsubscribe();
        onShortcutsDirty = null;
        unreadSessions.clear();
      });
      refreshSessionShortcuts();
    }

    if (process.platform === 'win32') {
      try {
        live.dragStager = new WorkbenchDragStager(
          path.join(activeRuntime.layout.storageDir, 'drag-staging'),
        );
      } catch (err) {
        console.warn(
          '[main]', t('main.logDragStagingFailed'),
          err instanceof Error ? err.message : String(err),
        );
        live.dragStager = null;
      }
    }

    if (activeRuntime.vault) {
      const driver = new NativeVaultPromptDriver(resolveDefaultVaultPromptPath(app.getAppPath()));
      const promptOptions = (windowId?: string) => {
        const mode = currentTheme().baseTheme;
        const options = {
          locale: getLocale(),
          ownerHwnd: nativeWindowHandle(
            (windowId && registry.getBrowserWindowById(windowId)) ||
            (registry.getBrowserWindowById(MAIN_WINDOW_ID) ?? win),
          ),
        };
        try {
          return { ...options, theme: resolveVaultPromptThemeFromSettings(mode, activeRuntime.getSettings()) };
        } catch {
          return { ...options, theme: resolveVaultPromptTheme(mode) };
        }
      };
      vaultRequests = new VaultRequestCoordinator({
        desktop: desktopAutomationService,
        vault: activeRuntime.vault, driver, browser: () => browser, storage: activeRuntime.service.storage,
        emitEvent: event => activeRuntime.service.emitEvent(event), promptOptions,
        resolveSessionWindowId: id => registry.getSnapshot().conversationWindows?.[id] ?? MAIN_WINDOW_ID,
      });
      vaultBindings.set(activeRuntime.service, createVaultActions(activeRuntime.vault, driver, promptOptions, vaultRequests));
    }
    ipcRouter = registerDesktopHostActions(live, {
      vaultRequests,
      activeRuntime, registry, allowedOriginConfig, queueSessionShortcutsRefresh, iconPath,
      wallpaperVideoFiles, mediaPermission, activeMediaServer, diagnostics, isTestMode,
      getPipWebContents: () => desktopPipWindow?.getWebContents() ?? null,
      notifyPipSettings: () => desktopPipWindow?.notifyLocaleChanged(getLocale()),
      browser, externalCli: externalCliActions, desktopAutomation: desktopAutomationActions,
      onDesktopAutomationSettingsChanged: (next) => desktopAutomationService?.handleSettingsChanged(next),
      markVisibleSessionRead, system,
      refreshLocalizedShortcuts: () => {
        tray?.setToolTip(t('common.brandName'));
        queueSessionShortcutsRefresh();
      },
    });

    const winId = win.webContents.id;
    win.webContents.on('did-start-loading', () => { desktopNavigationReady = false; });
    win.webContents.on('did-finish-load', () => {
      desktopNavigationReady = mainWindowRecovery.onDidFinishLoad(
        win.webContents.isDestroyed() ? '' : win.webContents.getURL(),
      );
      if (!desktopNavigationReady) return;
      flushDesktopAction();
    });
    win.on('close', (event) => {
      if (live.isQuitting && !windowsMayClose) {
        event.preventDefault();
        return;
      }
      const closeToTray = (() => {
        try {
          return activeRuntime.getSettings().closeToTray !== false;
        } catch {
          return true;
        }
      })();
      if (
        !live.isQuitting &&
        !isTestMode &&
        closeToTray &&
        trayReady &&
        process.platform !== 'darwin'
      ) {
        event.preventDefault();
        win.hide();
        return;
      }
      if (!live.isQuitting && !event.defaultPrevented) {
        if (process.platform === 'darwin') {
          if (!registry.beginShutdown()) event.preventDefault();
        } else {
          event.preventDefault();
          app.quit();
        }
      }
    });
    win.on('closed', () => {
      vaultRequests?.cancelByWindow(MAIN_WINDOW_ID, 'window_closed');
      activeRuntime.vault?.revokeWindow(MAIN_WINDOW_ID);
      ipcRouter?.cleanupWebContentsSubscriptions(winId);
      mediaPermission.handleWebContentsDestroyed(winId);
      if (live.mainWindow === win) {
        live.mainWindow = null;
        desktopNavigationReady = false;
      }
      // 关窗前已经确认并保存拖出窗口的布局。macOS 关闭主窗口时也一起收起拖出窗口。
      for (const detachedWin of BrowserWindow.getAllWindows()) {
        if (detachedWin !== win && !detachedWin.isDestroyed()) {
          detachedWin.close();
        }
      }
    });

    win.once('ready-to-show', () => {
      if (win.isDestroyed()) return;
      if (restoreMaximized && !win.isMaximized()) {
        // maximize() 会直接显示最大化窗口；随后 show() 仅把焦点交给窗口。
        win.maximize();
      }
      win.show();
      // 主窗就绪后再还原拖出窗口：避免在渲染层还没挂好时创建空壳窗口。
      registry.restoreDetachedWindows();
    });

    if (devServerUrl || fs.existsSync(rendererHtmlPath)) {
      try {
        await loadMainRenderer(win);
      } catch (error) {
        if (mainWindowRecovery.getGeneration() === 0 && canLoad()) throw error;
      }
    } else {
      console.error(
        '[main]', t('main.logRendererEntryMissing', { path: rendererHtmlPath }),
      );
      app.exit(1);
    }
  }).catch((err) => {
    console.error(
      '[main]', t('main.logStartupFailed'),
      err instanceof Error ? err.stack || err.message : String(err),
    );
    app.exit(1);
  });
}
