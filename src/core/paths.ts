import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { storageIsolationError, validationError } from './errors.js';

export const TEST_DIR_MARKER_FILE = '.jiushililu-test-dir';

export interface AppDataLayout {
  baseDataDir: string;
  storageDir: string;
  defaultWorkspaceDir: string;
  logsDir: string;
  configPath: string;
  /** 本地插件目录：`<baseDataDir>/plugins/<id>/manifest.json`。 */
  pluginsDir: string;
}

export function resolveAppDataSubdirs(baseDataDir: string): AppDataLayout {
  if (typeof baseDataDir !== 'string' || baseDataDir.trim().length === 0) {
    throw validationError('baseDataDir 必须为非空路径字符串');
  }
  const resolvedBase = path.resolve(baseDataDir);
  return {
    baseDataDir: resolvedBase,
    storageDir: path.join(resolvedBase, 'storage'),
    defaultWorkspaceDir: path.join(resolvedBase, 'default-workspace'),
    logsDir: path.join(resolvedBase, 'logs'),
    configPath: path.join(resolvedBase, 'settings.json'),
    pluginsDir: path.join(resolvedBase, 'plugins'),
  };
}

export function resolveCanonicalPath(targetPath: string): string {
  const abs = path.resolve(targetPath);
  const pending: string[] = [];
  let cursor = abs;

  while (true) {
    if (fs.existsSync(cursor)) {
      const real = fs.realpathSync.native(cursor);
      const joined = pending.length > 0 ? path.join(real, ...pending.reverse()) : real;
      return process.platform === 'win32' ? joined.toLowerCase() : joined;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return process.platform === 'win32' ? abs.toLowerCase() : abs;
    }
    pending.push(path.basename(cursor));
    cursor = parent;
  }
}

export function isRelativePathEscapingParent(
  rel: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (rel === '..' || rel.startsWith('../')) {
    return true;
  }
  return platform === 'win32' && rel.startsWith('..\\');
}

export function isPathSameOrInside(candidatePath: string, containerPath: string): boolean {
  const normCandidate = resolveCanonicalPath(candidatePath);
  const normContainer = resolveCanonicalPath(containerPath);
  const rel = path.relative(normContainer, normCandidate);
  const isParentEscape = isRelativePathEscapingParent(rel, process.platform);
  return rel === '' || (!isParentEscape && !path.isAbsolute(rel));
}

export function assertStorageWorkspaceSeparation(
  storageDir: string,
  dbPath: string,
  workspaceRoots: readonly string[],
): void {
  const dbDir = path.dirname(dbPath);
  for (const root of workspaceRoots) {
    if (typeof root !== 'string' || root.trim().length === 0) {
      continue;
    }
    if (
      isPathSameOrInside(storageDir, root) ||
      isPathSameOrInside(root, storageDir) ||
      isPathSameOrInside(dbDir, root) ||
      isPathSameOrInside(root, dbDir)
    ) {
      throw storageIsolationError(
        `存储目录与工作区目录不得互相包含或重合：storageDir=${storageDir}, dbDir=${dbDir}, workspaceRoot=${root}`,
      );
    }
  }
}

export function assertTestDataDir(storageDir: string, dbPath?: string): void {
  if (typeof storageDir !== 'string' || storageDir.trim().length === 0) {
    throw storageIsolationError('测试隔离目录不能为空');
  }
  const tmpRoot = os.tmpdir();
  if (
    !isPathSameOrInside(storageDir, tmpRoot) ||
    resolveCanonicalPath(storageDir) === resolveCanonicalPath(tmpRoot)
  ) {
    throw storageIsolationError(
      `拒绝打开非临时目录的存储位置（测试模式仅允许 os.tmpdir() 下隔离目录）：${storageDir}`,
    );
  }
  const markerPath = path.join(storageDir, TEST_DIR_MARKER_FILE);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(markerPath);
  } catch {
    throw storageIsolationError(
      `拒绝打开未包含测试标记文件（${TEST_DIR_MARKER_FILE}）的目录：${storageDir}`,
    );
  }
  if (!stat.isFile()) {
    throw storageIsolationError(`测试标记路径不是普通文件：${markerPath}`);
  }

  if (dbPath !== undefined) {
    if (typeof dbPath !== 'string' || dbPath.trim().length === 0) {
      throw storageIsolationError('测试模式下数据库路径不能为空');
    }
    const resolvedDb = path.resolve(dbPath);
    if (
      !isPathSameOrInside(resolvedDb, storageDir) ||
      resolveCanonicalPath(resolvedDb) === resolveCanonicalPath(storageDir)
    ) {
      throw storageIsolationError(
        `拒绝在隔离测试目录之外打开数据库文件：dbPath=${dbPath}, dataDir=${storageDir}`,
      );
    }
    if (fs.existsSync(resolvedDb)) {
      const dbStat = fs.lstatSync(resolvedDb);
      if (dbStat.isSymbolicLink() || dbStat.isDirectory()) {
        throw storageIsolationError(`拒绝打开非普通文件或符号链接数据库路径：${dbPath}`);
      }
    }
  }
}
