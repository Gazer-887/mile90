import type { VaultRequestCoordinator } from '../host/vault-requests.js';
import { app, BrowserWindow, dialog, ipcMain, nativeImage, shell } from 'electron';
import type { WebContents } from 'electron';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AppUpdater } from './app-updater.js';
import type { createSystemIntegration } from './system-integration.js';
import {
  exportJsllPack, inspectJsllPack, installJsllPack, uninstallUserPlugin,
} from '../core/plugins/index.js';
import type { HostAppRuntime } from '../host/app-runtime.js';
import { HardwareMonitor } from '../host/ipc/hardware.js';
import {
  registerDesktopIpcHandlers,
  type DesktopAutomationActions,
  type DesktopExternalCliActions,
  type RegisteredIpcRouter,
} from '../host/ipc-router.js';
import { isAllowedRendererUrl, type AllowedRendererOriginConfig } from '../host/ipc-security.js';
import type {
  PickAttachmentFilesInput, PickAttachmentFilesResult, SavePastedImageInput,
  SavePastedImageResult,
} from '../shared/contracts.js';
import { getLocale, resolveLocale, setActiveLocale, t } from '../shared/i18n/index.js';
import type { PickDirectoryInput, PickDirectoryResult } from '../shared/desktop.js';
import type { DesktopAutomationSettings } from '../shared/desktop.js';
import { DISK_CLEANUP_PLUGIN_ID } from '../shared/plugin.js';
import { vaultLayoutScopeForCommand } from '../shared/workbench-window.js';
import type {
  WorkbenchMediaServer} from './workbench-media-server.js';
import { dispatchWorkbenchLayoutWithMediaBinding,
} from './workbench-media-server.js';
import type { WorkbenchWindowRegistry } from './window-registry.js';
import { TITLE_BAR_OVERLAY_HEIGHT } from './window-chrome.js';
import type { BrowserService } from './browser-service.js';
import type { createRuntimeDiagnostics } from './runtime-diagnostics.js';
import type { WorkbenchDragStager } from '../host/workbench-drag-stage.js';
import { createRuntimeUsageHostActions } from '../host/runtime/usage-host-actions.js';
import type { ScopedMediaPermissionController } from './window-security-and-icons.js';
import {
  saveWallpaperVideoMapAtomic,
  validateWallpaperVideoFile,
} from './wallpaper-video-store.js';

interface DesktopActionState {
  mainWindow: BrowserWindow | null;
  runtime: HostAppRuntime | null;
  dragStager: WorkbenchDragStager | null;
  appUpdater: AppUpdater | null;
  isQuitting: boolean;
}

const HARDWARE_DIAGNOSTICS_ID = 'hardware-diagnostics';
const DEFAULT_UI_PLUGIN_INVOKE_TIMEOUT_MS = 60_000;
const DISK_CLEANUP_LONG_METHODS = new Set(['scanDisk', 'scanDirectory', 'executeCleanup']);

/**
 * 安装/启用硬件体检插件后自动点亮底栏硬件状态芯片。
 * 设置写盘失败（例如迁移冻结期）绝不能反过来阻断插件启停，故此处只做尽力而为。
 */
function autoEnableHardwareStatusBar(runtime: HostAppRuntime, hardware: HardwareMonitor, pluginId: string, enabled: boolean): void {
  if (!enabled || pluginId !== HARDWARE_DIAGNOSTICS_ID) return;
  try {
    runtime.updateSettings({ showHardwareStatusBar: true });
    hardware.setEnabled(true);
  } catch {
    // 自动联动的偏好写入失败时保持用户原设置，不阻断插件启用。
  }
}

export function registerDesktopHostActions(live: DesktopActionState, input: {
  activeRuntime: HostAppRuntime;
  vaultRequests?: VaultRequestCoordinator | null;
  getPipWebContents?: () => WebContents | null;
  notifyPipSettings?: () => void;
  registry: WorkbenchWindowRegistry;
  allowedOriginConfig: AllowedRendererOriginConfig;
  queueSessionShortcutsRefresh: () => void;
  refreshLocalizedShortcuts: () => void;
  iconPath: string | undefined;
  wallpaperVideoFiles: Map<string, string>;
  mediaPermission: ScopedMediaPermissionController;
  activeMediaServer: WorkbenchMediaServer;
  diagnostics: ReturnType<typeof createRuntimeDiagnostics>;
  isTestMode: boolean;
  browser: BrowserService;
  externalCli?: DesktopExternalCliActions;
  desktopAutomation?: DesktopAutomationActions;
  onDesktopAutomationSettingsChanged?: (next: DesktopAutomationSettings | undefined) => void;
  system: ReturnType<typeof createSystemIntegration>;
  markVisibleSessionRead: () => void;
}): RegisteredIpcRouter {
  const {
    vaultRequests, activeRuntime, registry, allowedOriginConfig, queueSessionShortcutsRefresh, refreshLocalizedShortcuts, iconPath,
    wallpaperVideoFiles, mediaPermission, activeMediaServer, diagnostics, isTestMode,
    browser, externalCli, desktopAutomation, onDesktopAutomationSettingsChanged, markVisibleSessionRead, system,
  } = input;
  const hardware = new HardwareMonitor({
    enabled: activeRuntime.getSettings().showHardwareStatusBar,
    isWindowVisible: (webContentsId) => {
      const contents = registry.getAuthorizedWebContents().find((wc) => wc.id === webContentsId) as WebContents | undefined;
      if (!contents || contents.isDestroyed() || !isAllowedRendererUrl(contents.getURL(), allowedOriginConfig)) return false;
      const window = BrowserWindow.fromWebContents(contents);
      return !!window && !window.isDestroyed() && window.isVisible() && !window.isMinimized();
    },
  });
  const wallpaperMapPath = path.join(activeRuntime.layout.storageDir, 'wallpaper-video-map.json');
  const saveWallpaperMap = (): void => {
    saveWallpaperVideoMapAtomic(wallpaperMapPath, wallpaperVideoFiles);
  };
  return registerDesktopIpcHandlers({
    ipcMain,
    hardware,
    service: activeRuntime.service,
    // 团队能力（M4 切片 6）：宿主装配在 app-runtime，这里只是把门面接上。
    team: activeRuntime.teamIpc,
    mcp: activeRuntime.mcpManager,
    externalCli,
    desktopAutomation,
    // 受控窗口集合：主窗 + 所有拖出窗口；鉴权与布局都以这一份为准。
    getWindowWebContents: () => {
      const targets = registry.getAuthorizedWebContents().filter(wc => !wc.isDestroyed?.());
      const pip = input.getPipWebContents?.();
      if (pip && !pip.isDestroyed() && !targets.some(wc => wc.id === pip.id)) targets.push(pip);
      return targets;
    },
    allowedOriginConfig,
    onSessionListChanged: queueSessionShortcutsRefresh,
    hostActions: {
      ...(process.platform === 'win32' && live.dragStager ? {
        dragStagingDir: live.dragStager.rootReal,
        stageWorkbenchDragFile: async (input) => {
          if (live.isQuitting || !live.dragStager) throw new Error(t('main.dragStagingStopped'));
          return (
            await live.dragStager.stageFile({
              targetCanonical: input.canonicalPath,
              workspaceRootReal: input.workspaceRootReal,
            })
          ).stagedPath;
        },
        releaseWorkbenchDragFile: async (stagedPath) => {
          await live.dragStager?.releaseStagedPath(stagedPath);
        },
        resolveWorkbenchDragSourcePath: (stagedPath) =>
          live.dragStager?.resolveStagedSourcePath(stagedPath)?.sourceCanonical ?? null,
        startWorkbenchDrag: (sender, realFilePath) => {
          if (live.isQuitting || !live.dragStager) return;
          const appIcon = iconPath ? nativeImage.createFromPath(iconPath) : null;
          const icon = appIcon && !appIcon.isEmpty()
            ? appIcon.resize({ width: 32, height: 32 })
            : nativeImage.createFromBitmap(
                Buffer.alloc(16 * 16 * 4, Buffer.from([0xc0, 0x76, 0x46, 0xff])),
                { width: 16, height: 16 },
              );
          (sender as WebContents).startDrag({ file: realFilePath, icon });
        },
      } : {}),
      runEcosystemDoctor: (sessionId) => activeRuntime.runEcosystemDoctor(sessionId),
      getAppInfo: () => ({
        ...activeRuntime.getAppInfo(),
        systemLocale: app.getLocale(),
        effectiveLocale: getLocale(),
        openAtLoginSupported: system.loginSupported,
        nativeWorkbenchDragAvailable: process.platform === 'win32' && live.dragStager !== null,
      }),
      pickDirectory: async (
        input?: PickDirectoryInput,
      ): Promise<PickDirectoryResult> => {
        if (!live.mainWindow || live.mainWindow.isDestroyed()) {
          return { canceled: true, path: null, error: t('main.mainWindowClosed') };
        }
        const res = await dialog.showOpenDialog(live.mainWindow, {
          title: input?.title ?? t('main.pickProjectDirectory'),
          defaultPath:
            input?.defaultPath ?? activeRuntime.getDefaultWorkspaceDir(),
          properties: ['openDirectory'],
        });
        if (res.canceled || res.filePaths.length === 0) {
          return { canceled: true, path: null };
        }
        return { canceled: false, path: res.filePaths[0] ?? null };
      },
      pickWallpaperVideo: async (): Promise<{
        canceled: boolean;
        token: string | null;
        error?: string;
      }> => {
        if (!live.mainWindow || live.mainWindow.isDestroyed()) {
          return { canceled: true, token: null };
        }
        const res = await dialog.showOpenDialog(live.mainWindow, {
          title: t('main.pickWallpaperVideo'),
          properties: ['openFile'],
          filters: [{ name: t('main.videoFiles'), extensions: ['mp4', 'webm', 'ogv'] }],
        });
        const picked = res.canceled ? undefined : res.filePaths[0];
        if (!picked) {
          return { canceled: true, token: null };
        }
        const validation = validateWallpaperVideoFile(picked);
        if (!validation.ok) {
          return {
            canceled: false,
            token: null,
            error: t(validation.reason === 'too_large' ? 'main.wallpaperVideoTooLarge' : 'main.wallpaperVideoUnreadable'),
          };
        }
        // 每次选择生成新令牌并替换映射：旧令牌立即失效，不会越选越多。
        const token = crypto.randomBytes(16).toString('hex');
        wallpaperVideoFiles.clear();
        wallpaperVideoFiles.set(token, picked);
        saveWallpaperMap();
        return { canceled: false, token };
      },
      getSettings: () => system.getSettings(activeRuntime),
      getProxyStatus: system.getProxyStatus,
      testProxyConnection: system.testProxyConnection,
      hasFirecrawlKey: () => activeRuntime.hasFirecrawlKey(),
      setFirecrawlKey: (key) => activeRuntime.setFirecrawlKey(key),
      updateSettings: async (patch) => {
        const saved = await system.updateSettings(activeRuntime, patch);
        if (patch.desktopAutomation !== undefined) {
          onDesktopAutomationSettingsChanged?.(saved.desktopAutomation);
        }
        if (patch.customTheme?.backgroundVideoToken === null) {
          wallpaperVideoFiles.clear();
          saveWallpaperMap();
        }
        if (patch.showHardwareStatusBar !== undefined) hardware.setEnabled(saved.showHardwareStatusBar);
        const locale = resolveLocale(saved.locale, app.getLocale());
        if (locale !== getLocale()) {
          setActiveLocale(locale);
          registry.notifyLocaleChanged(locale);
          refreshLocalizedShortcuts();
          live.appUpdater?.notifyLocaleChanged();
        } else if (
          // 外观字段任一变化都要广播给副窗（3.0-SWM-5）：主题、基底、强调色、自定义外观、
          // 正文字体/等宽字体、减弱动效。漏一个字段，独立对话窗与独立工作台窗就只同步一部分。
          patch.theme !== undefined || patch.customTheme !== undefined ||
          patch.fontSize !== undefined || patch.reducedMotion !== undefined ||
          patch.accentColor !== undefined || patch.fontFamily !== undefined ||
          patch.monoFontFamily !== undefined || patch.reasoningSliderEffect !== undefined ||
          patch.privacyMaskEnabled !== undefined || patch.modelRouteGroups !== undefined ||
          patch.showHardwareStatusBar !== undefined || patch.shortcutOverrides !== undefined ||
          patch.browser !== undefined
        ) {
          registry.notifyDetachedThemeSettingsChanged();
        }
        input.notifyPipSettings?.();
        return saved;
      },
      listAvailableShells: () => activeRuntime.listAvailableShells(),
      listModelMetadata: (providerId) =>
        activeRuntime.listModelMetadata(providerId),
      refreshProviderModels: (providerId) =>
        activeRuntime.refreshProviderModels(providerId),
      testProviderConnection: (input) =>
        activeRuntime.testProviderConnection(input),
      probeProviderProtocols: (input) =>
        activeRuntime.probeProviderProtocols(input),
      getPendingApprovals: (sessionId) =>
        activeRuntime.getPendingApprovals(sessionId),
      sessionPathPermissions: activeRuntime,
      copyText: (text) => activeRuntime.copyText(text),
      copyImage: (input) => activeRuntime.copyImage(input),
      // Markdown 链接：渲染层已按 safeHref 过滤，主进程再校验一次协议后交给系统浏览器。
      openExternal: async (url: string) => {
        let parsed: URL;
        try {
          parsed = new URL(url);
        } catch {
          return;
        }
        if (
          parsed.protocol !== 'http:' &&
          parsed.protocol !== 'https:' &&
          parsed.protocol !== 'mailto:'
        ) {
          return;
        }
        await shell.openExternal(url);
      },
      // 附件选择：只回路径，不复制、不读取；真正的读取与校验在核心 attachments 里做。
      pickAttachmentFiles: async (
        input?: PickAttachmentFilesInput,
      ): Promise<PickAttachmentFilesResult> => {
        if (!live.mainWindow || live.mainWindow.isDestroyed()) {
          return { canceled: true, paths: [], error: t('main.mainWindowClosed') };
        }
        const res = await dialog.showOpenDialog(live.mainWindow, {
          title: input?.title ?? t('main.pickAttachments'),
          defaultPath: input?.defaultPath,
          properties: ['openFile', 'multiSelections'],
          filters: [
            { name: t('main.imageFiles'), extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif'] },
            { name: t('main.pdfFiles'), extensions: ['pdf'] },
            { name: t('main.videoMetadataOnly'), extensions: ['mp4', 'm4v', 'mov', 'webm', 'mkv', 'avi'] },
            {
              name: t('main.textAndCodeFiles'),
              extensions: [
                'txt', 'md', 'markdown', 'json', 'jsonc', 'yaml', 'yml', 'toml', 'ini',
                'csv', 'log', 'xml', 'html', 'css', 'scss', 'less', 'js', 'jsx', 'ts',
                'tsx', 'mjs', 'cjs', 'py', 'go', 'rs', 'java', 'kt', 'c', 'h', 'cpp',
                'hpp', 'cs', 'php', 'rb', 'sh', 'ps1', 'bat', 'sql', 'lua', 'swift',
              ],
            },
            { name: t('main.allFiles'), extensions: ['*'] },
          ],
        });
        if (res.canceled || res.filePaths.length === 0) {
          return { canceled: true, paths: [] };
        }
        const mediaUrls: Record<string, string> = {};
        for (const filePath of res.filePaths) {
          if (!/\.(?:mp4|m4v|mov|webm|ogv|mkv|avi)$/iu.test(filePath)) continue;
          try {
            mediaUrls[filePath] = activeMediaServer.registerMediaFile(filePath, { authorizedRoot: path.dirname(filePath) });
          } catch {
            // 文件仍走附件预检，无法安全预览时由输入台显示视频占位。
          }
        }
        return { canceled: false, paths: res.filePaths, mediaUrls };
      },
      // 粘贴的图片没有文件路径（Chromium 只给 Blob），落到应用私有临时目录后再走统一校验。
      savePastedImage: async (
        input: SavePastedImageInput,
      ): Promise<SavePastedImageResult> => {
        const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,(.+)$/i.exec(
          input.dataUrl.trim(),
        );
        if (!match) {
          return { path: null, error: t('main.unsupportedPastedImage') };
        }
        const mime = match[1]!.toLowerCase();
        const ext =
          mime === 'image/png'
            ? 'png'
            : mime === 'image/jpeg'
              ? 'jpg'
              : mime === 'image/webp'
                ? 'webp'
                : 'gif';
        const dir = path.join(activeRuntime.layout.storageDir, 'pasted-images');
        try {
          fs.mkdirSync(dir, { recursive: true });
          const base =
            (input.suggestedName ?? 'pasted')
              .replace(/[^a-zA-Z0-9._-]+/g, '_')
              .replace(/^_+|_+$/g, '')
              .slice(0, 48) || 'pasted';
          const filePath = path.join(
            dir,
            `${base}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.${ext}`,
          );
          fs.writeFileSync(filePath, Buffer.from(match[2]!, 'base64'));
          return { path: filePath };
        } catch (err) {
          return {
            path: null,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      },
      // 多窗：三键作用在发起调用的窗口（拖出窗口也能最小化/最大化/关闭自己）。
      windowControls: {
        minimize: (webContentsId) => registry.minimize(webContentsId),
        toggleMaximize: (webContentsId) => registry.toggleMaximize(webContentsId),
        close: (webContentsId) => registry.close(webContentsId),
        isMaximized: (webContentsId) => registry.isMaximized(webContentsId),
        setTitleBarOverlayColors: (webContentsId, colors) =>
          registry.setTitleBarOverlayColors(webContentsId, colors),
      },
      // 单窗回退：`windowControls` 已提供时不会走到这里。
      minimizeWindow: () => {
        if (live.mainWindow && !live.mainWindow.isDestroyed()) live.mainWindow.minimize();
      },
      toggleMaximizeWindow: () => {
        if (!live.mainWindow || live.mainWindow.isDestroyed()) return false;
        if (live.mainWindow.isMaximized()) {
          live.mainWindow.unmaximize();
          return false;
        }
        live.mainWindow.maximize();
        return true;
      },
      closeWindow: () => {
        if (live.mainWindow && !live.mainWindow.isDestroyed()) live.mainWindow.close();
      },
      isWindowMaximized: () =>
        Boolean(live.mainWindow && !live.mainWindow.isDestroyed() && live.mainWindow.isMaximized()),
      setTitleBarOverlayColors: ({ color, symbolColor }) => {
        if (process.platform !== 'win32' || !live.mainWindow || live.mainWindow.isDestroyed()) return;
        live.mainWindow.setTitleBarOverlay({ color, symbolColor, height: TITLE_BAR_OVERLAY_HEIGHT.main });
      },
      grantMicrophone: (webContentsId) => mediaPermission.grantMicrophone(webContentsId),
      revokeMicrophone: (webContentsId) => mediaPermission.revokeMicrophone(webContentsId),
      getVoiceEngineStatus: async () => {
        await activeRuntime.waitForPluginsReady();
        const host = activeRuntime.pluginHost;
        if (!host) {
          return {
            installed: false,
            engineId: null,
            engineLabel: null,
            message: t('main.voicePluginUnavailable'),
          };
        }
        // 启动初期插件可能仍在异步激活：先幂等等待一次，避免冷启动首击误报未安装。
        if (!host.isActivated('voice-input')) {
          await host.activateEnabled();
        }
        if (!host.isActivated('voice-input')) {
          const entry = host.list().find((p) => p.manifest.id === 'voice-input');
          return {
            installed: false,
            engineId: null,
            engineLabel: null,
            message: entry?.loadError
              ? t('main.voicePluginLoadFailed', { error: entry.loadError })
              : t('main.voicePluginDisabled'),
          };
        }
        try {
          const raw = (await host.invoke('voice-input', 'status')) as {
            installed?: unknown;
            engineId?: unknown;
            engineLabel?: unknown;
            message?: unknown;
          };
          return {
            installed: raw?.installed === true,
            engineId: typeof raw?.engineId === 'string' ? raw.engineId : null,
            engineLabel: typeof raw?.engineLabel === 'string' ? raw.engineLabel : null,
            message: typeof raw?.message === 'string' ? raw.message : '',
          };
        } catch (err) {
          return {
            installed: false,
            engineId: null,
            engineLabel: null,
            message: err instanceof Error ? err.message : String(err),
          };
        }
      },
      listPlugins: async (input) => {
        await activeRuntime.waitForPluginsReady();
        const host = activeRuntime.pluginHost;
        if (!host) return { plugins: [], pluginsDir: '', workspacePluginsDir: null };
        const ws =
          input && Object.prototype.hasOwnProperty.call(input, 'workspaceRoot')
            ? (input.workspaceRoot ?? null)
            : undefined;
        return {
          plugins: host.list(ws),
          pluginsDir: host.getPluginsDir(),
          workspacePluginsDir: host.getWorkspacePluginsDir(ws ?? null),
        };
      },
      setPluginEnabled: async (input) => {
        await activeRuntime.waitForPluginsReady();
        const host = activeRuntime.pluginHost;
        if (!host) throw new Error(t('main.pluginHostUnavailable'));
        if (!input.expectedScope || !input.expectedDir?.trim()) {
          throw new Error(t('main.pluginInstanceRequired'));
        }
        if (input.expectedScope === 'project' && !input.expectedWorkspaceRoot?.trim()) {
          throw new Error(t('main.pluginWorkspaceRequired'));
        }
        const summary = await host.setEnabled(input.pluginId, input.enabled, {
          scope: input.expectedScope,
          workspaceRoot: input.expectedWorkspaceRoot,
          dir: input.expectedDir,
        });
        autoEnableHardwareStatusBar(activeRuntime, hardware, input.pluginId, input.enabled);
        return summary;
      },
      invokePlugin: async (input) => {
        await activeRuntime.waitForPluginsReady();
        if (input.pluginId === 'sticker-pack' && input.method === 'aiTagStickers') {
          return activeRuntime.runStickerAiTagging(
            (input.args as { limit?: number; onlyUntagged?: boolean } | undefined) ?? undefined,
          );
        }
        const host = activeRuntime.pluginHost;
        if (!host) throw new Error(t('main.pluginHostUnavailable'));
        if (input.pluginId === DISK_CLEANUP_PLUGIN_ID && DISK_CLEANUP_LONG_METHODS.has(input.method)) {
          // 磁盘插件已有单步超时和扫描取消。批量清理须等完整回执，避免将已完成的操作显示为超时。
          return host.invoke(input.pluginId, input.method, input.args);
        }
        return host.invoke(input.pluginId, input.method, input.args, {
          timeoutMs: DEFAULT_UI_PLUGIN_INVOKE_TIMEOUT_MS,
        });
      },
      setPluginTrust: async (input) => {
        await activeRuntime.waitForPluginsReady();
        const host = activeRuntime.pluginHost;
        if (!host) throw new Error(t('main.pluginHostUnavailable'));
        return host.setTrust(input.pluginId, input.contentSha256, input.trusted);
      },
      getPluginConfig: async (input) => {
        await activeRuntime.waitForPluginsReady();
        const host = activeRuntime.pluginHost;
        if (!host) throw new Error(t('main.pluginHostUnavailable'));
        return host.getPluginConfig(input.pluginId);
      },
      savePluginConfig: async (input) => {
        await activeRuntime.waitForPluginsReady();
        const host = activeRuntime.pluginHost;
        if (!host) throw new Error(t('main.pluginHostUnavailable'));
        return host.savePluginConfigAsync(input.pluginId, input.values);
      },
      setPluginRevoked: async (input) => {
        await activeRuntime.waitForPluginsReady();
        const host = activeRuntime.pluginHost;
        if (!host) throw new Error(t('main.pluginHostUnavailable'));
        return host.setRevoked(input);
      },
      exportPluginPack: async (input) => {
        await activeRuntime.waitForPluginsReady();
        const host = activeRuntime.pluginHost;
        if (!host) throw new Error(t('main.pluginHostUnavailable'));
        const plugin = host.list().find((p) => p.manifest.id === input.pluginId);
        if (!plugin) throw new Error(t('main.pluginNotFound', { id: input.pluginId }));
        return exportJsllPack({
          pluginDir: plugin.dir,
          outputPath: input.outputPath,
          sign: input.sign,
          signingStore: activeRuntime.pluginSigningStore,
          pathPolicy: {
            ...activeRuntime.pathPolicy,
            extraProtectedPaths: [
              ...(activeRuntime.pathPolicy.extraProtectedPaths ?? []),
              activeRuntime.layout.baseDataDir,
            ],
          },
        });
      },
      inspectPluginPack: async (input) => {
        await activeRuntime.waitForPluginsReady();
        const host = activeRuntime.pluginHost;
        const signingStore = activeRuntime.pluginSigningStore;
        if (!host || !signingStore) throw new Error(t('main.pluginHostUnavailable'));
        return inspectJsllPack({
          packPath: input.packPath,
          pluginHost: host,
          signingStore,
          extraRevocations: activeRuntime.localMarketplace?.collectAllRevocations(),
        });
      },
      installPluginPack: async (input) => {
        await activeRuntime.waitForPluginsReady();
        const host = activeRuntime.pluginHost;
        const signingStore = activeRuntime.pluginSigningStore;
        if (!host || !signingStore) throw new Error(t('main.pluginHostUnavailable'));
        return installJsllPack({
          packPath: input.packPath,
          previewToken: input.previewToken,
          pluginHost: host,
          signingStore,
          hookEngine: activeRuntime.hookEngine,
          mcpManager: activeRuntime.mcpManager,
          trustCapability: input.trustCapability,
          trustBundleHooksMcp: input.trustBundleHooksMcp,
          enableAfterInstall: input.enableAfterInstall,
          extraRevocations: activeRuntime.localMarketplace?.collectAllRevocations(),
        });
      },
      uninstallPlugin: async (input) => {
        await activeRuntime.waitForPluginsReady();
        const host = activeRuntime.pluginHost;
        if (!host) throw new Error(t('main.pluginHostUnavailable'));
        return uninstallUserPlugin({
          pluginId: input.pluginId,
          pluginHost: host,
          pluginDataRoot: path.join(activeRuntime.layout.baseDataDir, 'plugin-data'),
          removeData: input.removeData,
        });
      },
      getPluginSigningStatus: () => {
        const signingStore = activeRuntime.pluginSigningStore;
        if (!signingStore) throw new Error(t('main.pluginSigningUnavailable'));
        return signingStore.getStatus();
      },
      generatePluginSigningKeypair: () => {
        const signingStore = activeRuntime.pluginSigningStore;
        if (!signingStore) throw new Error(t('main.pluginSigningUnavailable'));
        return signingStore.generateKeypair();
      },
      trustPluginSigner: (input) => {
        const signingStore = activeRuntime.pluginSigningStore;
        if (!signingStore) throw new Error(t('main.pluginSigningUnavailable'));
        return signingStore.trustSigner(input);
      },
      listPluginMarket: () => {
        const market = activeRuntime.localMarketplace;
        if (!market) throw new Error(t('main.pluginMarketUnavailable'));
        return market.listOverview();
      },
      addPluginMarketSource: (input) => {
        const market = activeRuntime.localMarketplace;
        if (!market) throw new Error(t('main.pluginMarketUnavailable'));
        return market.addSource(input);
      },
      removePluginMarketSource: (input) => {
        const market = activeRuntime.localMarketplace;
        if (!market) throw new Error(t('main.pluginMarketUnavailable'));
        return market.removeSource(input.sourceId);
      },
      pickPluginPackFile: async () => {
        if (!live.mainWindow || live.mainWindow.isDestroyed()) {
          return { canceled: true, path: null, error: t('main.mainWindowClosed') };
        }
        const res = await dialog.showOpenDialog(live.mainWindow, {
          title: t('main.pickPluginPack'),
          properties: ['openFile'],
          filters: [
            { name: t('main.pluginPackFiles'), extensions: ['jsllpack'] },
            { name: t('main.allFiles'), extensions: ['*'] },
          ],
        });
        if (res.canceled || res.filePaths.length === 0) {
          return { canceled: true, path: null };
        }
        return { canceled: false, path: res.filePaths[0] ?? null };
      },
      pickPluginExportPath: async (input) => {
        if (!live.mainWindow || live.mainWindow.isDestroyed()) {
          return { canceled: true, path: null, error: t('main.mainWindowClosed') };
        }
        const defaultName = input?.defaultFileName?.trim() || 'plugin.jsllpack';
        const res = await dialog.showSaveDialog(live.mainWindow, {
          title: t('main.exportPluginPack'),
          defaultPath: defaultName,
          filters: [{ name: t('main.pluginPackFiles'), extensions: ['jsllpack'] }],
        });
        if (res.canceled || !res.filePath) {
          return { canceled: true, path: null };
        }
        return { canceled: false, path: res.filePath };
      },
      listOfficialPlugins: async () => {
        await activeRuntime.waitForPluginsReady();
        const catalog = activeRuntime.officialCatalog;
        return catalog ? catalog.listCatalog() : [];
      },
      installOfficialPlugin: async (input) => {
        await activeRuntime.waitForPluginsReady();
        const catalog = activeRuntime.officialCatalog;
        if (!catalog) throw new Error(t('main.officialPluginCatalogUnavailable'));
        const res = await catalog.installOfficialPlugin(input.pluginId);
        autoEnableHardwareStatusBar(activeRuntime, hardware, input.pluginId, res.plugin.enabled);
        return {
          plugin: res.plugin,
          preservedDataDir: res.preservedDataDir,
          cleanupWarnings: res.cleanupWarnings,
          trustedCapability:
            res.plugin.trustState === 'trusted' ||
            res.plugin.trustState === 'builtin' ||
            res.plugin.trustState === 'not-required',
          trustTier: 'green',
        };
      },
      uninstallOfficialPlugin: async (input) => {
        await activeRuntime.waitForPluginsReady();
        const catalog = activeRuntime.officialCatalog;
        if (!catalog) throw new Error(t('main.officialPluginCatalogUnavailable'));
        return catalog.uninstallOfficialPlugin(input.pluginId);
      },
      resolveStickerMedia: async (input) => {
        await activeRuntime.waitForPluginsReady();
        const host = activeRuntime.pluginHost;
        if (!host || !host.isActivated(input.pluginId)) {
          return { url: null, label: null };
        }
        try {
          const resolved = (await host.invoke(input.pluginId, 'resolveStickerFile', {
            id: input.stickerId,
          })) as { filePath?: string; mimeType?: string; id?: string; pack?: string } | null;
          if (!resolved?.filePath) {
            return { url: null, label: null };
          }
          const url = activeMediaServer.registerStickerFile(resolved.filePath, {
            fileName: path.basename(resolved.filePath),
            authorizedRoot: path.dirname(resolved.filePath),
          });
          return {
            url,
            label: path.basename(resolved.filePath, path.extname(resolved.filePath)),
          };
        } catch {
          return { url: null, label: null };
        }
      },
      scheduleList: () => activeRuntime.personalScheduleService.getOverview(),
      scheduleSave: (input) => activeRuntime.savePersonalSchedule(input),
      scheduleDelete: (input) => activeRuntime.deletePersonalSchedule(input.id),
      scheduleToggle: (input) => activeRuntime.togglePersonalSchedule(input.id, input.enabled),
      scheduleRunNow: (input) => activeRuntime.runPersonalScheduleNow(input.id),
      pathPolicy: activeRuntime.pathPolicy,
      // 额外可访问目录（设置页「可访问目录范围」）：现读设置，保存即生效。
      getExtraRoots: () => activeRuntime.getExtraRoots(),
      getPathPolicy: () => activeRuntime.getPathPolicy(),
      sessionWorktree: {
        inspectProjectGit: (projectId) => activeRuntime.inspectProjectGit(projectId),
        createSessionInWorktree: (input) => activeRuntime.createSessionInWorktree(input),
        cleanupSessionWorktree: (input) => activeRuntime.cleanupSessionWorktree(input),
        getSessionWorktree: (sessionId) => activeRuntime.getSessionWorktree(sessionId),
      },
      backgroundTasks: {
        listScopedBackgroundTasks: id => activeRuntime.listScopedBackgroundTasks(id),
        getBackgroundTaskTail: input => activeRuntime.getBackgroundTaskTail(input),
        subscribeBackgroundTasks: listener => activeRuntime.subscribeBackgroundTasks(listener),
      },
      pickMemoryImportFile: async (sender) => {
        const parent = BrowserWindow.fromWebContents(sender as WebContents);
        if (!parent || parent.isDestroyed()) return null;
        const result = await dialog.showOpenDialog(parent, {
          title: t('main.pickMemoryImport'), properties: ['openFile'],
          filters: [{ name: t('main.memoryImportFiles'), extensions: ['txt', 'md', 'json'] }],
        });
        const file = result.canceled ? undefined : result.filePaths[0];
        return file && !parent.isDestroyed() ? activeRuntime.readMemoryImportFile(file) : null;
      },
      search: {
        searchMessages: (input) => activeRuntime.searchMessages(input),
      },
      scratchpad: {
        listScratchpadNotes: (archived) => activeRuntime.listScratchpadNotes(archived),
        saveScratchpadNote: (input) => activeRuntime.saveScratchpadNote(input),
        deleteScratchpadNote: (noteId) => activeRuntime.deleteScratchpadNote(noteId),
      },
      sessionTimers: {
        listSessionTimers: (sessionId) => activeRuntime.listSessionTimers(sessionId),
        cancelSessionTimer: (timerId) => activeRuntime.cancelSessionTimer(timerId),
        wakeSessionNow: (timerId) => activeRuntime.wakeSessionNow(timerId),
      },
      timeTravel: {
        previewTimeTravel: (input) => activeRuntime.previewTimeTravel(input),
        applyTimeTravel: (input) => activeRuntime.applyTimeTravel(input),
        rewriteSessionMessage: (input) => activeRuntime.rewriteSessionMessage(input),
      },
      trashPath: (absPath) => shell.trashItem(absPath),
      revealInFolder: (absPath) => {
        shell.showItemInFolder(absPath);
      },
      openExternalPath: (absPath) => shell.openPath(absPath),
      getUsageStatsOverview: (input) =>
        activeRuntime.getUsageStatsOverview(input?.rangeDays),
      ...createRuntimeUsageHostActions(activeRuntime),
      getProjectSessionCounts: () => activeRuntime.getProjectSessionCounts(),
      getNewSessionDraft: () => activeRuntime.getNewSessionDraft(),
      saveNewSessionDraft: (input) => activeRuntime.saveNewSessionDraft(input.text),
      previewDataDirMigration: (input) =>
        activeRuntime.previewDataDirMigration(input.targetDir),
      migrateDataDir: (input) => diagnostics.withWritesPaused(() => {
        if (live.isQuitting || live.runtime !== activeRuntime) throw new Error(t('main.migrationAppClosing'));
        const result = activeRuntime.migrateDataDir(input.targetDir, {
          newSessionDraft: input.newSessionDraft,
        });
        if (result.migrated) diagnostics.stop();
        return result;
      }),
      relaunchApp: (input) => {
        if (isTestMode) {
          return {
            relaunched: false,
            message: t('main.relaunchDisabledInTest'),
          };
        }
        if (live.runtime !== activeRuntime || live.isQuitting) return { relaunched: false };
        return {
          relaunched: activeRuntime.relaunchAfterQuit(() => app.quit(), () => app.relaunch(), input?.continueActiveRuns === true),
        };
      },
      registerMediaFile: (absPath, authorizedRoot) =>
        activeMediaServer.registerMediaFile(absPath, { authorizedRoot }),
      registerInlineMediaFile: (absPath, authorizedRoot) =>
        activeMediaServer.registerInlineMediaFile(absPath, { authorizedRoot }),
      serveHtmlForBrowser: (input) => activeMediaServer.serveHtmlFile(input),
      updater: live.appUpdater ?? undefined,
      onWorkbenchFileRenamed: (rename) => registry.renameFilePaths(rename),
      workbenchLayout: {
        getSnapshot: () => registry.getSnapshot(),
        dispatch: (command, senderWebContentsId) => {
          const info = registry.getWindowInfoById(senderWebContentsId);
          if (!info) {
            throw new Error(t('main.windowNotInWorkbench'));
          }
          const wasDetached = command.type === 'detach-conversation' &&
            Boolean(registry.getSnapshot().conversationWindows?.[command.sessionId]);
          const snapshot = dispatchWorkbenchLayoutWithMediaBinding({
            command,
            getSnapshot: () => registry.getSnapshot(),
            dispatch: (cmd) =>
              registry.dispatch(cmd, {
                windowId: info.windowId,
                role: info.role,
              }),
            mediaServer: activeMediaServer,
            closePane: (tabId) => {
              void browser.closePane(tabId).catch((error: unknown) => {
                console.error('[browser]', t('main.logBrowserCloseFailed'), error);
              });
            },
          });
          const vaultScope = vaultLayoutScopeForCommand(command, info, wasDetached);
          if (vaultScope?.target === 'session') {
            vaultRequests?.cancelBySession(vaultScope.id, 'window_changed');
            activeRuntime.vault?.revokeSession(vaultScope.id);
          } else if (vaultScope?.target === 'window') {
            vaultRequests?.cancelByWindow(vaultScope.id, 'window_changed');
            activeRuntime.vault?.revokeWindow(vaultScope.id);
          }
          markVisibleSessionRead();
          return snapshot;
        },
        getWindowInfo: (webContentsId) => registry.getWindowInfoById(webContentsId),
      },
    },
  });
}
