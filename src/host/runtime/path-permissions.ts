import { t } from '../../shared/i18n/index.js';
import path from 'node:path';
import { validationError } from '../../core/errors.js';
import {
  anchorGrantRoot,
  classifyPathTier,
  detectDangerousPathSyntax,
  evaluatePath,
  isProhibitedGrantRoot,
  normalizeWindowsPosixDrivePath,
  type PathPolicyConfig,
} from '../../core/security/index.js';
import type { ApprovalActionIdentity, SessionPathGrantInput } from '../../shared/contracts.js';
import type { AppSettings } from '../../shared/desktop.js';

const READ_TOOLS = new Set(['read_file', 'list_dir', 'find_files', 'search_code', 'file_history']);
const WRITE_TOOLS = new Set(['write_file', 'edit_file', 'delete_file']);

export function approvalPathAccess({ toolName, actionType }: ApprovalActionIdentity): SessionPathGrantInput['access'] | null {
  if (READ_TOOLS.has(toolName) && ['read', 'sensitiveRead', 'crossWorkspace'].includes(actionType)) return 'ro';
  if (WRITE_TOOLS.has(toolName) && ['write', 'edit', 'delete', 'crossWorkspace'].includes(actionType)) return 'rw';
  return null;
}

function absoluteLocalPath(raw: string): string | null {
  const target = normalizeWindowsPosixDrivePath(raw);
  if (!path.isAbsolute(target) || detectDangerousPathSyntax(target)) return null;
  if (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(target)) return null;
  return target;
}

export function assertAbsolutePolicyPaths(paths: readonly string[]): void {
  if (paths.some((entry) => absoluteLocalPath(entry) === null)) {
    throw validationError(t('errors.hostStage.protectAbsolute'));
  }
}

function evaluateAbsolutePath(targetPath: string, workspaceRoot: string, policy: PathPolicyConfig) {
  const target = absoluteLocalPath(targetPath);
  if (target === null) return null;
  const ev = evaluatePath(target, workspaceRoot, policy);
  return ev.ok && ev.canonicalRealPath ? ev : null;
}

export function resolveExternalGrant(targetPath: string, workspaceRoot: string, policy: PathPolicyConfig) {
  const ev = evaluateAbsolutePath(targetPath, workspaceRoot, policy);
  if (!ev?.canonicalRealPath || isProhibitedGrantRoot(ev.canonicalRealPath, policy).prohibited) return null;
  const anchor = anchorGrantRoot(ev.canonicalRealPath, workspaceRoot, policy);
  if (anchor.tier !== 'L2' || !anchor.allowPermanentGrant) return null;
  const root = evaluateAbsolutePath(anchor.root, workspaceRoot, policy);
  if (!root?.targetStat?.isDirectory || isProhibitedGrantRoot(anchor.root, policy).prohibited) return null;
  return { targetPath: ev.canonicalRealPath, root: anchor.root };
}

function permanentRoot(raw: string, policy: PathPolicyConfig): string | null {
  const target = absoluteLocalPath(raw);
  if (target === null) return null;
  const ev = evaluateAbsolutePath(target, path.parse(target).root, policy);
  if (!ev?.canonicalRealPath || !ev.targetStat?.isDirectory) return null;
  const live = classifyPathTier(ev.canonicalRealPath, '', policy);
  if (live.tier !== 'L2' || isProhibitedGrantRoot(live.canonicalPath, policy).prohibited) return null;
  return live.canonicalPath;
}

export function buildPathPolicy(base: PathPolicyConfig, settings: AppSettings, validateRoots = false): PathPolicyConfig {
  const protection: PathPolicyConfig = {
    ...base,
    sensitivePaths: settings.sensitivePaths.filter((entry) => absoluteLocalPath(entry) !== null),
    deniedPaths: settings.deniedPaths.filter((entry) => absoluteLocalPath(entry) !== null),
    strictExternalReadApproval: settings.strictExternalReadApproval,
    extraRoots: undefined,
    permanentExternalRoots: undefined,
  };
  // 永久授权的磁盘条目可能在保存之后被替换成链接。每次使用时仍须经过路径守卫。
  const authorizedRoots = () => settings.permanentExternalRoots.flatMap((entry) => {
    const root = permanentRoot(entry.path, protection);
    return root === null ? [] : [{ path: root, access: entry.access }];
  });
  if (validateRoots && authorizedRoots().length !== settings.permanentExternalRoots.length) {
    throw validationError(t('errors.hostStage.grantDirectory'));
  }
  return {
    ...protection,
    get permanentExternalRoots() { return authorizedRoots(); },
    get extraRoots() { return authorizedRoots().map((entry) => entry.path); },
  };
}

export function recheckApprovalTarget(
  normalizedPath: string,
  workspaceRoot: string,
  policy: PathPolicyConfig,
) {
  const result = evaluateAbsolutePath(normalizedPath, workspaceRoot, policy);
  if (!result?.canonicalRealPath || path.relative(normalizedPath, result.canonicalRealPath) !== '') {
    throw validationError(t('errors.hostStage.approvalPathChanged'));
  }
  const live = classifyPathTier(result.canonicalRealPath, workspaceRoot, policy);
  if (live.tier === 'L0') throw validationError(t('errors.hostStage.approvalPathBlocked'));
  return live;
}
