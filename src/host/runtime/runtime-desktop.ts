import { t } from '../../shared/i18n/index.js';
import fs from 'node:fs';
import os from 'node:os';
import { createRequire } from 'node:module';
import path from 'node:path';
import { unsupported, validationError } from '../../core/errors.js';
import { isPathSameOrInside } from '../../core/paths.js';
import { classifyProtectedPath } from '../../core/security/path-guard.js';
import { resolveSandboxHelperPath } from '../../core/security/sandbox-backend.js';
import type { DesktopAppInfo } from '../../shared/desktop.js';
import { validateHostLayoutSeparation } from '../data-dir.js';
import { CLIPBOARD_TEXT_MAX } from '../ipc-schemas.js';
import { toDesktopShellDetails } from '../shells.js';
import { getDesktopCredentialBoundaryNote, getUnisolatedCommandAvailability } from './runtime-options.js';
import type { HostAppRuntime } from '../app-runtime.js';

/** 图片剪贴板单张上限：超过它意味着截图流程本身出了问题，不做静默截断。 */
const CLIPBOARD_IMAGE_MAX_BYTES = 24 * 1024 * 1024;

/**
 * Electron 44 的剪贴板是新 API（W3C 风格）：`write(ClipboardItem[])`。
 * 旧版的 `clipboard.writeImage()` 已不存在——实测 44.9.3 上 typeof 为 undefined。
 */
interface SystemClipboardLike {
  writeText(text: string): void | Promise<void>;
  write?(data: unknown[]): Promise<void>;
}

interface NativeImageLike {
  isEmpty(): boolean;
  toPNG(): Buffer;
}

interface ElectronClipboardBundle {
  clipboard: SystemClipboardLike;
  nativeImage: { createFromPath(filePath: string): NativeImageLike };
  ClipboardItemCtor: new (items: Record<string, unknown>) => unknown;
}

function resolveSystemClipboardBundle(): ElectronClipboardBundle | null {
  if (!process.versions.electron) {
    return null;
  }
  try {
    const requireModule = createRequire(import.meta.url);
    const electron = requireModule('electron') as {
      clipboard?: SystemClipboardLike;
      nativeImage?: { createFromPath(filePath: string): NativeImageLike };
      ClipboardItem?: new (items: Record<string, unknown>) => unknown;
    };
    const clipboard = electron?.clipboard;
    const nativeImage = electron?.nativeImage;
    const ClipboardItemCtor = electron?.ClipboardItem;
    if (
      !clipboard ||
      typeof clipboard.writeText !== 'function' ||
      !nativeImage ||
      !ClipboardItemCtor
    ) {
      return null;
    }
    return { clipboard, nativeImage, ClipboardItemCtor };
  } catch {
    return null;
  }
}

function resolveSystemClipboard(): SystemClipboardLike | null {
  return resolveSystemClipboardBundle()?.clipboard ?? null;
}

export function validateDefaultWorkspaceDir(
  host: HostAppRuntime, rawDir: string,
): string {
  if (!path.isAbsolute(rawDir.trim())) {
    throw validationError(t('errors.desktop.workspaceAbsolute'));
  }
  const resolved = path.resolve(rawDir.trim());
  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolved);
  } catch {
    throw validationError(t('errors.desktop.workspaceMissing', { path: resolved }));
  }
  if (!stat.isDirectory()) {
    throw validationError(t('errors.desktop.workspaceNotFolder', { path: resolved }));
  }

  const parsedRoot = path.parse(resolved).root;
  const norm = (p: string) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  const normTarget = norm(resolved);
  if (normTarget === norm(parsedRoot)) {
    throw validationError(t('errors.desktop.workspaceDriveRoot'));
  }

  const forbiddenExact = [
    os.homedir(),
    process.env.WINDIR,
    process.env.SystemRoot,
    process.env.PROGRAMFILES,
    process.env['PROGRAMFILES(X86)'],
    process.env.APPDATA,
    process.env.LOCALAPPDATA,
    process.env.USERPROFILE,
    host.layout.baseDataDir,
  ].filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
  for (const item of forbiddenExact) {
    if (normTarget === norm(item)) {
      throw validationError(t('errors.desktop.workspaceSystemOrDataRoot', { path: resolved }));
    }
  }

  const systemSubtreeRoots = [
    process.env.WINDIR,
    process.env.SystemRoot,
    process.env.PROGRAMFILES,
    process.env['PROGRAMFILES(X86)'],
  ].filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
  for (const sysRoot of systemSubtreeRoots) {
    if (isPathSameOrInside(resolved, sysRoot)) {
      throw validationError(t('errors.desktop.workspaceSystemProtected', { path: resolved }));
    }
  }

  validateHostLayoutSeparation(host.layout, [resolved]);

  const realTarget = fs.realpathSync(resolved);
  const classification = classifyProtectedPath(realTarget, host.pathPolicy);
  if (classification.isProtected) {
    throw validationError(
      t('errors.ipcHost.workspaceDefaultProtected', { reason: classification.reason ?? t('errors.hostStage.protectedPath'), path: resolved }),
    );
  }
  return resolved;
}

export function getAppInfo(
  host: HostAppRuntime, appVersion: string, electronVersion: string | null,
  chromeVersion: string | null,
): DesktopAppInfo {
  const shells = host.ptyHost
    ? toDesktopShellDetails(host.ptyHost.getDetectedShells())
    : [];
  const defaultWorkspaceDir = host.getDefaultWorkspaceDir();
  const usesWorkspaceSandbox = process.platform === 'win32' && host.getSettings().commandSandboxMode === 'workspace';
  const sandboxAvailable = usesWorkspaceSandbox && resolveSandboxHelperPath() !== null;
  return {
    name: t('common.brandName'),
    version: appVersion,
    dataDir: host.layout.baseDataDir,
    dataDirSource: host.layout.source,
    defaultWorkspace: defaultWorkspaceDir,
    defaultWorkspaceDir,
    isTestMode: host.layout.isTestMode,
    shells,
    versions: {
      app: appVersion,
      node: process.versions.node,
      electron: electronVersion,
      chrome: chromeVersion,
      v8: process.versions.v8,
    },
    commandAvailability: usesWorkspaceSandbox
      ? {
          available: sandboxAvailable,
          isolated: sandboxAvailable,
          reason: t(sandboxAvailable ? 'errors.hostStage.workspaceCommandBoundary' : 'errors.hostStage.workspaceCommandUnavailable'),
          capabilities: {
            processTreeTermination: sandboxAvailable,
            blocksCrossDriveFs: false,
            blocksNetwork: false,
          },
        }
      : getUnisolatedCommandAvailability(),
    credentialBoundaryNote:
      host.kind === 'desktop'
        ? getDesktopCredentialBoundaryNote()
        : t('errors.hostStage.cliCredentialBoundary'),
  };
}

export async function copyText(
  text: string,
): Promise<void> {
  if (typeof text !== 'string' || text.length === 0) {
    throw validationError(t('errors.desktop.clipboardEmpty'));
  }
  if (text.length > CLIPBOARD_TEXT_MAX) {
    throw validationError(t('errors.desktop.clipboardLength', { limit: CLIPBOARD_TEXT_MAX }));
  }
  const clipboard = resolveSystemClipboard();
  if (!clipboard) {
    throw unsupported(t('errors.desktop.clipboardUnavailable'));
  }
  await clipboard.writeText(text);
}

export async function copyImage(
  host: HostAppRuntime, input: { path: string },
): Promise<void> {
  const bundle = resolveSystemClipboardBundle();
  if (!bundle || typeof bundle.clipboard.write !== 'function') {
    throw unsupported(t('errors.desktop.clipboardImageUnavailable'));
  }
  const capturesRoot = path.join(host.layout.storageDir, 'browser', 'captures');
  const resolved = path.resolve(input.path);
  const relative = path.relative(capturesRoot, resolved);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw validationError(t('errors.desktop.screenshotNotOwned'));
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolved);
  } catch {
    throw validationError(t('errors.desktop.screenshotMissing'));
  }
  if (!stat.isFile()) {
    throw validationError(t('errors.desktop.screenshotNotFile'));
  }
  if (stat.size > CLIPBOARD_IMAGE_MAX_BYTES) {
    throw validationError(
      t('errors.desktop.screenshotLength', { limit: Math.round(CLIPBOARD_IMAGE_MAX_BYTES / 1024 / 1024) }),
    );
  }
  const image = bundle.nativeImage.createFromPath(resolved);
  if (!image || image.isEmpty()) {
    throw validationError(t('errors.desktop.screenshotInvalid'));
  }
  // 统一转成 PNG 字节再写：剪贴板只接受标准 PNG，原始文件可能带别的编码。
  const blob = new Blob([image.toPNG()], { type: 'image/png' });
  const item = new bundle.ClipboardItemCtor({ 'image/png': blob });
  await bundle.clipboard.write([item]);
}
