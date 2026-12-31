import { t } from '../../shared/i18n/index.js';
import fs from 'node:fs';
import path from 'node:path';
import { validationError } from '../../core/errors.js';
import type { StoragePort } from '../../core/ports.js';
import {
  classifyProtectedPath,
  detectDangerousPathSyntax,
  type PathPolicyConfig,
} from '../../core/security/index.js';
import type { DesktopAppInfo } from '../../shared/desktop.js';

export interface WorkspaceAuthorizationContext {
  hostActions: { getAppInfo(): Promise<DesktopAppInfo> | DesktopAppInfo };
  service: { storage: Pick<StoragePort, 'listProjects' | 'listSessions'> };
  getPathPolicy: () => PathPolicyConfig;
}

function normalizeCanonicalCase(resolvedPath: string): string {
  return process.platform === 'win32' ? resolvedPath.toLowerCase() : resolvedPath;
}

function tryRealpath(candidate: string): string {
  try {
    return fs.realpathSync.native(candidate);
  } catch {
    return '';
  }
}

/**
 * 校验外部能力（MCP / Skill / Command / Hook / Subagent）传入的 `workspaceRoot`：
 * 1. 必须为绝对路径、可真实解析、且不命中任何受保护路径（Vault / 存储库 / 凭证目录等）；
 * 2. 必须匹配默认工作区、已登记项目或已登记会话的工作区之一。
 */
export async function assertAuthorizedWorkspaceRoot(
  rawRoot: string | null | undefined,
  ctx: WorkspaceAuthorizationContext,
  deniedMessage = t('errors.ipcHost.workspaceRegistered'),
): Promise<void> {
  if (!rawRoot) return;
  const trimmed = rawRoot.trim();
  if (!trimmed) return;
  if (detectDangerousPathSyntax(trimmed) || !path.isAbsolute(trimmed)) {
    throw validationError(deniedMessage);
  }
  const { defaultWorkspaceDir } = await ctx.hostActions.getAppInfo();
  const canonicalTarget = tryRealpath(trimmed);
  if (!canonicalTarget || !fs.statSync(canonicalTarget, { throwIfNoEntry: false })?.isDirectory()) {
    throw validationError(deniedMessage);
  }
  const policy = ctx.getPathPolicy();
  const protection = classifyProtectedPath(canonicalTarget, policy);
  if (protection.isProtected || protection.isVault || protection.isHardHostBoundary) {
    throw validationError(
      t('errors.ipcHost.workspaceProtected', { reason: protection.reason ?? t('errors.hostStage.protectedPath') }),
    );
  }
  const registered = [
    defaultWorkspaceDir,
    ...ctx.service.storage.listProjects().map((project) => project.rootPath),
    ...ctx.service.storage.listSessions().map((session) => session.workspaceRoot),
  ];
  const authorized = registered.some(
    (candidate) => Boolean(candidate) &&
      normalizeCanonicalCase(tryRealpath(candidate)) === normalizeCanonicalCase(canonicalTarget),
  );
  if (!authorized) {
    throw validationError(deniedMessage);
  }
}

function resolveCanonicalAllowingMissing(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  const parts: string[] = [];
  let cursor = resolved;
  while (cursor) {
    try {
      const real = fs.realpathSync.native(cursor);
      if (!fs.statSync(real).isDirectory()) throw validationError(t('errors.ipcHost.mountNotDirectory'));
      return path.join(real, ...parts);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      if (fs.lstatSync(cursor, { throwIfNoEntry: false })) {
        throw validationError(t('errors.ipcHost.mountUnresolvedLink'));
      }
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    parts.unshift(path.basename(cursor));
    cursor = parent;
  }
  throw validationError(t('errors.ipcHost.mountUnresolved'));
}

/**
 * 校验技能挂载目录等外部路径不得落入受保护目录（含符号链接目标）。
 */
export function assertSafeMountDirectory(
  rawDirPath: string,
  getPathPolicy: () => PathPolicyConfig,
): void {
  const trimmed = rawDirPath.trim();
  if (detectDangerousPathSyntax(trimmed) || !path.isAbsolute(trimmed)) {
    throw validationError(t('errors.ipcHost.mountAbsolute'));
  }
  const canonicalTarget = resolveCanonicalAllowingMissing(trimmed);
  const protection = classifyProtectedPath(canonicalTarget, getPathPolicy());
  if (protection.isProtected || protection.isVault || protection.isHardHostBoundary) {
    throw validationError(
      t('errors.ipcHost.mountProtected', { reason: protection.reason ?? t('errors.hostStage.protectedPath') }),
    );
  }
}
