import { app } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import {
  classifyProtectedPath, evaluatePath, type PathPolicyConfig,
} from '../core/security/index.js';
import { isAllowedRendererUrl, type AllowedRendererOriginConfig } from '../host/ipc-security.js';
import type { PathPolicyGuard } from './workbench-media-server.js';

/**
 * S03（P0-03）：构造媒体与本地 HTML 静态服务的真实 PathGuard。
 * 强制以签发令牌时绑定的 `authorizedRoot` 为工作区根调用 `evaluatePath` 并检查 `ev.ok`，
 * 缺失授权根或判定失败一律 fail-closed 拒绝。
 */
export function createMediaServerPathGuard(
  policySource: PathPolicyConfig | (() => PathPolicyConfig),
  getExtraRoots?: () => readonly string[],
): PathPolicyGuard {
  return (absPath: string, authorizedRoot?: string): boolean => {
    if (!authorizedRoot || !authorizedRoot.trim()) {
      return false;
    }
    const policy = typeof policySource === 'function' ? policySource() : {
      ...policySource,
      extraRoots: getExtraRoots?.() ?? policySource.extraRoots,
    };
    const cls = classifyProtectedPath(absPath, policy);
    if (cls.isProtected) return false;
    const ev = evaluatePath(absPath, authorizedRoot, policy);
    return (
      ev.ok &&
      !ev.isCrossWorkspace &&
      !ev.isProtectedPath &&
      !ev.isVaultPath &&
      !ev.isHardHostBoundary
    );
  };
}

export function resolveIconCandidatePaths(options: {
  isPackaged: boolean;
  resourcesPath?: string;
  appPath: string;
  mainDir: string;
}): string[] {
  const { isPackaged, resourcesPath, appPath, mainDir } = options;
  if (isPackaged) {
    const resRoot = resourcesPath?.trim() ?? '';
    return [
      ...(resRoot
        ? [
            path.join(resRoot, 'resources', 'icon.ico'),
            path.join(resRoot, 'icon.ico'),
            path.join(resRoot, 'resources', 'icon.png'),
            path.join(resRoot, 'icon.png'),
          ]
        : []),
      path.join(appPath, 'resources', 'icon.ico'),
      path.join(appPath, 'resources', 'icon.png'),
    ];
  }
  return [
    path.resolve(mainDir, '../../resources/icon.ico'),
    path.join(appPath, 'resources', 'icon.ico'),
    path.resolve(mainDir, '../../resources/icon.png'),
    path.join(appPath, 'resources', 'icon.png'),
  ];
}

function findFirstExistingPath(candidates: string[]): string | undefined {
  for (const p of candidates) {
    if (p && fs.existsSync(p)) {
      return p;
    }
  }
  return undefined;
}

export function resolveAppIconPath(): string | undefined {
  const candidates = resolveIconCandidatePaths({
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    appPath: app.getAppPath(),
    mainDir: import.meta.dirname,
  });
  return findFirstExistingPath(candidates);
}

export function resolveNotificationIconCandidatePaths(options: {
  isPackaged: boolean;
  resourcesPath?: string;
  appPath: string;
  mainDir: string;
}): string[] {
  const { isPackaged, resourcesPath, appPath, mainDir } = options;
  if (isPackaged) {
    const resRoot = resourcesPath?.trim() ?? '';
    return [
      ...(resRoot
        ? [
            path.join(resRoot, 'resources', 'icon.png'),
            path.join(resRoot, 'icon.png'),
            path.join(resRoot, 'resources', 'icon.ico'),
            path.join(resRoot, 'icon.ico'),
          ]
        : []),
      path.join(appPath, 'resources', 'icon.png'),
      path.join(appPath, 'resources', 'icon.ico'),
    ];
  }
  return [
    path.resolve(mainDir, '../../resources/icon.png'),
    path.join(appPath, 'resources', 'icon.png'),
    path.resolve(mainDir, '../../resources/icon.ico'),
    path.join(appPath, 'resources', 'icon.ico'),
  ];
}

export function resolveAppNotificationIconPath(): string | undefined {
  const candidates = resolveNotificationIconCandidatePaths({
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    appPath: app.getAppPath(),
    mainDir: import.meta.dirname,
  });
  return findFirstExistingPath(candidates);
}

export function isAllowedNetworkSubresourceUrl(
  url: string,
  allowedOriginConfig: AllowedRendererOriginConfig,
): boolean {
  const lower = url.toLowerCase();
  if (
    lower.startsWith('file://') ||
    lower.startsWith('data:') ||
    lower.startsWith('blob:') ||
    // 视频壁纸：只服务设置里登记过的那一个本地文件（令牌映射在主进程）。
    lower.startsWith('jiushililu-wallpaper://') ||
    lower.startsWith('jiushililu-media://') ||
    lower.startsWith('chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/') ||
    lower.startsWith('chrome://resources/') ||
    lower.startsWith('chrome://theme/') ||
    lower.startsWith('devtools://')
  ) {
    return true;
  }
  if (allowedOriginConfig.devServerUrl) {
    if (
      isAllowedRendererUrl(url, {
        devServerUrl: allowedOriginConfig.devServerUrl,
      })
    ) {
      return true;
    }
    // 开发期额外放行开发服务器同主机的 ws/wss（Vite HMR）；仅当配置了 devServerUrl（即开发模式）生效，
    // 生产环境 devServerUrl 为空，此分支不进入。IPC 来源校验仍走严格的 isAllowedRendererUrl，不受影响。
    try {
      const dev = new URL(allowedOriginConfig.devServerUrl);
      const actual = new URL(url);
      const allowedProtocols = new Set(['http:', 'https:', 'ws:', 'wss:']);
      if (
        actual.host.toLowerCase() === dev.host.toLowerCase() &&
        allowedProtocols.has(actual.protocol)
      ) {
        return true;
      }
    } catch {
      return false;
    }
  }
  return false;
}

export const MEDIA_GRANT_WINDOW_MS = 60_000;

export interface ScopedMediaPermissionWebContents {
  readonly id: number;
  isDestroyed?: () => boolean;
  getURL?: () => string;
}

export interface ScopedMediaPermissionOptions {
  ttlMs?: number;
  nowMs?: () => number;
  isAuthorizedWebContents: (
    webContents: ScopedMediaPermissionWebContents | null | undefined,
  ) => boolean;
}

export interface ScopedMediaPermissionController {
  grantMicrophone(webContentsId: number): { granted: true; expiresInMs: number };
  revokeMicrophone(webContentsId: number): { revoked: true };
  handleWebContentsDestroyed(webContentsId: number): void;
  isMediaPermissionAllowed(
    wc: ScopedMediaPermissionWebContents | null | undefined,
    permission: string,
  ): boolean;
  getActiveGrantCount(): number;
}

/**
 * 麦克风按窗口独立临时放行控制器（P0-01）：
 * 仅对已登记且通过来源校验的桌面窗口 webContentsId 单独授信并计时（默认 60s），
 * 任一窗口销毁或过期即清理，绝不全局放行未知 webContents。
 */
export function createScopedMediaPermissionController(
  options: ScopedMediaPermissionOptions,
): ScopedMediaPermissionController {
  const ttlMs = options.ttlMs ?? MEDIA_GRANT_WINDOW_MS;
  const nowMs = options.nowMs ?? (() => Date.now());
  const grants = new Map<number, number>();

  const pruneExpired = (now: number): void => {
    for (const [wcId, expiresAt] of grants.entries()) {
      if (now >= expiresAt) {
        grants.delete(wcId);
      }
    }
  };

  return {
    grantMicrophone(webContentsId: number): { granted: true; expiresInMs: number } {
      const now = nowMs();
      pruneExpired(now);
      grants.set(webContentsId, now + ttlMs);
      return { granted: true, expiresInMs: ttlMs };
    },
    revokeMicrophone(webContentsId: number): { revoked: true } {
      grants.delete(webContentsId);
      return { revoked: true };
    },
    handleWebContentsDestroyed(webContentsId: number): void {
      grants.delete(webContentsId);
    },
    isMediaPermissionAllowed(
      wc: ScopedMediaPermissionWebContents | null | undefined,
      permission: string,
    ): boolean {
      if (permission !== 'media' || wc == null) {
        return false;
      }
      if (wc.isDestroyed?.()) {
        grants.delete(wc.id);
        return false;
      }
      if (!options.isAuthorizedWebContents(wc)) {
        return false;
      }
      const now = nowMs();
      const expiresAt = grants.get(wc.id);
      if (expiresAt === undefined) {
        return false;
      }
      if (now >= expiresAt) {
        grants.delete(wc.id);
        return false;
      }
      return true;
    },
    getActiveGrantCount(): number {
      pruneExpired(nowMs());
      return grants.size;
    },
  };
}

export function registerScopedMediaPermissionHandlers(
  targetSession: Pick<Electron.Session, 'setPermissionRequestHandler' | 'setPermissionCheckHandler'>,
  controller: ScopedMediaPermissionController,
  allowedOriginConfig: AllowedRendererOriginConfig,
): void {
  targetSession.setPermissionRequestHandler((wc, permission, callback, details) => {
    const mediaTypes = 'mediaTypes' in details ? details.mediaTypes : undefined;
    callback(
      details.isMainFrame &&
        isAllowedRendererUrl(details.requestingUrl, allowedOriginConfig) &&
        mediaTypes?.length === 1 && mediaTypes[0] === 'audio' &&
        controller.isMediaPermissionAllowed(wc, permission),
    );
  });
  targetSession.setPermissionCheckHandler((wc, permission, origin, details) => {
    const requestUrl = details.requestingUrl;
    if (!requestUrl || !details.isMainFrame || details.mediaType !== 'audio' ||
        !isAllowedRendererUrl(requestUrl, allowedOriginConfig)) return false;
    const url = new URL(requestUrl);
    if (url.protocol !== 'file:' && !isAllowedRendererUrl(origin, { devServerUrl: url.origin })) {
      return false;
    }
    return controller.isMediaPermissionAllowed(wc, permission);
  });
}
