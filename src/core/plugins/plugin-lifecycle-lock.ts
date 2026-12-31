import { t } from '../../shared/i18n/index.js';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import type { PluginSummary } from '../../shared/plugin.js';
import { storageIsolationError, validationError } from '../errors.js';
import { isPathSameOrInside } from '../paths.js';
import { computePluginContentSha256 } from './plugin-trust.js';

const lifecycleLocks = new Map<string, Promise<void>>();

function normalizeLockKey(installRoot: string, pluginId: string): string {
  let rootKey: string;
  try {
    rootKey = fs.realpathSync.native(path.resolve(installRoot));
  } catch {
    rootKey = path.resolve(installRoot);
  }
  if (process.platform === 'win32') {
    rootKey = rootKey.toLowerCase();
  }
  return `${rootKey}::${pluginId.trim().toLowerCase()}`;
}

/**
 * 按规范化 `(installRoot, pluginId)` 串行化插件安装、升级、官方装卸与通用卸载，
 * 避免同 ID 的并发操作交错切换 `.active.json` 或清理 `.versions/`（S10）。
 */
export async function withPluginLifecycleLock<T>(
  installRoot: string,
  pluginId: string,
  task: () => Promise<T>,
): Promise<T> {
  const key = normalizeLockKey(installRoot, pluginId);
  const prev = lifecycleLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => gate, () => gate);
  lifecycleLocks.set(key, chained);
  await prev;
  try {
    return await task();
  } finally {
    release();
    if (lifecycleLocks.get(key) === chained) {
      lifecycleLocks.delete(key);
    }
  }
}

function tryLstatSync(targetPath: string): fs.Stats | null {
  try {
    return fs.lstatSync(targetPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') return null;
    throw err;
  }
}

function assertNotSymlinkAndInside(
  targetPath: string,
  expectedParentReal: string,
  label: string,
  requireDirectoryIfExists: boolean,
): void {
  const resolved = path.resolve(targetPath);
  const st = tryLstatSync(resolved);
  if (st) {
    if (st.isSymbolicLink()) {
      throw storageIsolationError(t('errors.coreExt.lifecycle.symlink', { label, path: targetPath }));
    }
    if (requireDirectoryIfExists && !st.isDirectory()) {
      throw storageIsolationError(t('errors.coreExt.lifecycle.invalidDirectory', { label, path: targetPath }));
    }
    const real = fs.realpathSync.native(resolved);
    if (!isPathSameOrInside(real, expectedParentReal)) {
      throw storageIsolationError(t('errors.coreExt.lifecycle.realPathEscape', { label, path: real }));
    }
    return;
  }
  if (!isPathSameOrInside(resolved, expectedParentReal)) {
    throw storageIsolationError(t('errors.coreExt.lifecycle.pathEscape', { label, path: targetPath }));
  }
}

export interface SafeVersionedPluginPaths {
  globalRootReal: string;
  pluginBaseDir: string;
  versionsRoot: string;
  activeMarkerPath: string;
  versionDir: string | null;
}

/**
 * 校验 `<globalPluginsDir>/<pluginId>`、`.versions`、`.active.json` 与可选 `<versionDir>`
 * 的真实路径边界，拒绝任何符号链接/重解析点或越界路径（S11）。
 */
export function assertSafeVersionedPluginPaths(
  globalPluginsDir: string,
  pluginId: string,
  versionDirName?: string,
): SafeVersionedPluginPaths {
  const cleanId = pluginId.trim();
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(cleanId)) {
    throw validationError(t('errors.coreExt.lifecycle.invalidId', { id: pluginId }));
  }

  const rootResolved = path.resolve(globalPluginsDir);
  const rootLstat = tryLstatSync(rootResolved);
  if (rootLstat?.isSymbolicLink()) {
    throw storageIsolationError(t('errors.coreExt.lifecycle.rootSymlink', { path: globalPluginsDir }));
  }
  fs.mkdirSync(rootResolved, { recursive: true });
  const globalRootReal = fs.realpathSync.native(rootResolved);

  const pluginBaseDir = path.join(globalRootReal, cleanId);
  assertNotSymlinkAndInside(pluginBaseDir, globalRootReal, t('errors.coreExt.lifecycle.pluginDirectory'), true);

  const versionsRoot = path.join(pluginBaseDir, '.versions');
  assertNotSymlinkAndInside(versionsRoot, pluginBaseDir, t('errors.coreExt.lifecycle.versionsDirectory'), true);

  const activeMarkerPath = path.join(pluginBaseDir, '.active.json');
  assertNotSymlinkAndInside(activeMarkerPath, pluginBaseDir, t('errors.coreExt.lifecycle.activeMarker'), false);

  let versionDir: string | null = null;
  if (versionDirName !== undefined) {
    const cleanVer = versionDirName.trim();
    if (
      !cleanVer ||
      cleanVer === '.' ||
      cleanVer === '..' ||
      cleanVer.includes('/') ||
      cleanVer.includes('\\') ||
      cleanVer.includes('\0')
    ) {
      throw validationError(t('errors.coreExt.lifecycle.invalidVersionDirectory', { name: versionDirName }));
    }
    versionDir = path.join(versionsRoot, cleanVer);
    assertNotSymlinkAndInside(versionDir, versionsRoot, t('errors.coreExt.lifecycle.targetVersionDirectory'), true);
  }

  return {
    globalRootReal,
    pluginBaseDir,
    versionsRoot,
    activeMarkerPath,
    versionDir,
  };
}

/**
 * 写入前先验边界、再创建 `<pluginBaseDir>` 与 `.versions`、创建后二次复验，
 * 杜绝沿符号链接写入或清理外部目录（S11）。
 */
export function ensureSafeVersionedPluginDirs(
  globalPluginsDir: string,
  pluginId: string,
  versionDirName?: string,
): SafeVersionedPluginPaths {
  const checked = assertSafeVersionedPluginPaths(globalPluginsDir, pluginId, versionDirName);
  fs.mkdirSync(checked.pluginBaseDir, { recursive: true });
  fs.mkdirSync(checked.versionsRoot, { recursive: true });
  return assertSafeVersionedPluginPaths(globalPluginsDir, pluginId, versionDirName);
}

interface PluginStagingDirectory {
  dir: string;
  dev: bigint;
  ino: bigint;
}

export function createPluginStaging(dir: string): PluginStagingDirectory {
  fs.mkdirSync(dir);
  const { dev, ino } = fs.lstatSync(dir, { bigint: true });
  return { dir, dev, ino };
}

function isOriginalStaging(staging: PluginStagingDirectory): boolean {
  const stat = fs.lstatSync(staging.dir, { bigint: true, throwIfNoEntry: false });
  return Boolean(stat?.isDirectory() && stat.dev === staging.dev && stat.ino === staging.ino);
}

/** 短时共享句柄可能让 Windows 暂时拒绝目录重命名。等待期间旧版继续可用。 */
export function publishNewPluginVersion(input: {
  staging: PluginStagingDirectory;
  globalRootReal: string;
  pluginId: string;
  versionDirName: string;
  versionDir: string;
  contentSha256: string;
  activeMarkerBefore: string | null;
  previous: PluginSummary | undefined;
  readCurrent: () => PluginSummary | undefined;
  revalidate: (current: PluginSummary | undefined) => void;
}): void | Promise<void> {
  const { staging, globalRootReal, pluginId, versionDirName, versionDir, contentSha256 } = input;
  const stagingDir = staging.dir;
  const canRetry = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code === 'EPERM';
  try {
    fs.renameSync(stagingDir, versionDir);
  } catch (error) {
    if (process.platform !== 'win32' || !canRetry(error)) throw error;
    return retry(error);
  }

  async function retry(lastError: unknown): Promise<void> {
    for (const delay of [40, 120, 240]) {
      await wait(delay);
      // 等待后重新确认已校验的暂存内容与原发布位置。若有其他写方则终止本次安装。
      if (!tryLstatSync(globalRootReal)?.isDirectory() || !tryLstatSync(path.dirname(versionDir))?.isDirectory()) {
        throw lastError;
      }
      const checked = assertSafeVersionedPluginPaths(globalRootReal, pluginId, versionDirName);
      if (checked.versionDir !== versionDir || tryLstatSync(versionDir) || !isOriginalStaging(staging)) throw lastError;
      assertNotSymlinkAndInside(stagingDir, globalRootReal, t('errors.coreExt.lifecycle.stagingDirectory'), true);
      if (computePluginContentSha256(stagingDir) !== contentSha256) {
        throw validationError(t('errors.coreExt.lifecycle.stagingChanged'));
      }
      const marker = tryLstatSync(checked.activeMarkerPath) ? fs.readFileSync(checked.activeMarkerPath, 'utf8') : null;
      const previous = input.previous;
      const current = input.readCurrent();
      if (marker !== input.activeMarkerBefore || current?.dir !== previous?.dir || current?.scope !== previous?.scope ||
        current?.enabled !== previous?.enabled || current?.trustState !== previous?.trustState ||
        current?.contentSha256 !== previous?.contentSha256) {
        throw validationError(t('errors.coreExt.lifecycle.originalChanged'));
      }
      input.revalidate(current);
      try {
        fs.renameSync(stagingDir, versionDir);
        return;
      } catch (error) {
        if (!canRetry(error)) throw error;
        lastError = error;
      }
    }
    throw lastError;
  }
}

export function discardPluginStaging(staging: PluginStagingDirectory | undefined, globalRootReal: string): void {
  if (!staging) return;
  try {
    if (fs.realpathSync.native(globalRootReal) !== globalRootReal || !isOriginalStaging(staging)) return;
    assertNotSymlinkAndInside(staging.dir, globalRootReal, t('errors.coreExt.lifecycle.stagingDirectory'), true);
    fs.rmSync(staging.dir, { recursive: true, force: true });
  } catch {
    // 暂存目录被替换或仍占用时保留安装失败的原始原因。
  }
}
