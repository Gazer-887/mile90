import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync as NodeDatabaseSync } from 'node:sqlite';
import { isCoreError, storageIsolationError, validationError } from '../core/errors.js';
import {
  TEST_DIR_MARKER_FILE,
  assertStorageWorkspaceSeparation,
  assertTestDataDir,
  isPathSameOrInside,
  resolveAppDataSubdirs,
  resolveCanonicalPath,
  type AppDataLayout,
} from '../core/paths.js';
import type { DataDirSource } from '../shared/desktop.js';

export const LOCAL_CONFIG_FILE_NAME = 'local-config.json';
export const APP_DIR_SLUG = 'jiushililu';
export const MIGRATION_LOCK_FILE_NAME = '.migration.lock';
export const MIGRATION_LOCK_MUTEX_FILE_NAME = '.migration.lock.mutex';
export const MIGRATION_PENDING_FILE_NAME = '.migration.pending';
export const MIGRATION_CLEANUP_QUARANTINE_PREFIX = '.jsll-mig-cleanup-';
export const MIGRATION_COMMITTED_FILE_NAME = '.migration.committed';
export const RUNTIME_WRITER_LEASES_DIR = '.runtime-writer-leases';
export const DEFAULT_MIGRATION_LOCK_STALE_MS = 10 * 60 * 1000;
export const DEFAULT_MIGRATION_LOCK_CORRUPT_GRACE_MS = 5 * 1000;

const sqliteRequire = createRequire(import.meta.url);

export type MigrationLockRelease = ((releaseOptions?: {
  allowPermanentReadOnly?: boolean;
}) => void) & { nonce: string };

export interface MigrationLockPayload {
  pid: number;
  nonce: string;
  acquiredAt: string;
  targetDir?: string;
  permanentReadOnly?: boolean;
  targetDataDir?: string;
  localConfigPath?: string;
  previousConfigDataDir?: string | null;
  targetPreExisted?: boolean;
}

export interface KernelObjectIdentity {
  dev: string;
  ino: string;
}

export interface MigrationPendingFileEntry {
  relativePath: string;
  size: number;
  sha256: string;
  dev: string;
  ino: string;
}

export interface MigrationPendingDirEntry {
  relativePath: string;
  dev: string;
  ino: string;
}

export interface MigrationPendingPayload {
  schemaVersion: 2;
  migrationNonce: string;
  sourceDataDir: string;
  targetDataDir: string;
  localConfigPath: string;
  previousConfigDataDir: string | null;
  targetPreExisted: boolean;
  targetDirIdentity: KernelObjectIdentity;
  pid: number;
  daemonPid?: number;
  createdAt: string;
  files: MigrationPendingFileEntry[];
  directories: MigrationPendingDirEntry[];
}

export interface MigrationPendingMarkerSnapshot {
  size: number;
  sha256: string;
  dev: string;
  ino: string;
}

export interface MigrationPendingCommittedPayload {
  schemaVersion: 2;
  status: 'committed';
  migrationNonce: string;
  targetDataDir: string;
  targetDirIdentity: KernelObjectIdentity;
  committedAt: string;
}

export type MigrationPendingInspection =
  | { status: 'missing' }
  | {
      status: 'valid';
      payload: MigrationPendingPayload;
      markerSnapshot: MigrationPendingMarkerSnapshot;
    }
  | {
      status: 'committed';
      payload: MigrationPendingCommittedPayload;
      markerSnapshot: MigrationPendingMarkerSnapshot;
    }
  | { status: 'invalid'; reason: string };

export interface AssertDataDirWritableOptions {
  localConfigPath?: string;
  expectedLocalConfigIdentity?: KernelObjectIdentity;
  requireLocalConfigMatch?: boolean;
}

export interface MigrationCommittedPayload {
  previousDataDir: string;
  targetDataDir: string;
  committedAt: string;
  pid: number;
}

export interface RuntimeWriterLeaseRecord {
  leasePath: string;
  pid: number;
  purpose: string;
  acquiredAt: string;
}

export interface RuntimeWriterLeaseHandle {
  leasePath: string;
  release: () => void;
}

export interface HostDataLayout extends AppDataLayout {
  credentialsDir: string;
  dbPath: string;
  source: DataDirSource;
  isTestMode: boolean;
  localConfigPath?: string;
  localConfigIdentity?: KernelObjectIdentity;
  observedDataDirIdentity?: KernelObjectIdentity;
}

export interface PinnedDataDirContext {
  dirFd: number | null;
  pinnedBasePath: string;
  expectedIdentity?: KernelObjectIdentity;
}

export interface ResolveHostDataDirOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
  localConfigPath?: string;
  explicitDataDir?: string;
  testMode?: boolean;
}

export function hasSymbolicLinkOrReparseAncestor(targetPath: string): boolean {
  const resolved = path.resolve(targetPath);
  const parsed = path.parse(resolved);
  const rel = resolved.slice(parsed.root.length);
  const segments = rel.split(/[\\/]+/).filter(Boolean);
  let current = parsed.root;
  for (const seg of segments) {
    current = path.join(current, seg);
    try {
      const st = fs.lstatSync(current);
      if (st.isSymbolicLink()) return true;
    } catch {
      break;
    }
  }
  return false;
}

export function getPlatformAppDataBaseDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  homeDir: string = os.homedir(),
): string {
  if (platform === 'win32') {
    const appData = env.APPDATA?.trim();
    if (appData) {
      return path.resolve(appData);
    }
    return path.join(homeDir, 'AppData', 'Roaming');
  }
  if (platform === 'darwin') {
    return path.join(homeDir, 'Library', 'Application Support');
  }
  const xdgConfig = env.XDG_CONFIG_HOME?.trim();
  if (xdgConfig) {
    return path.resolve(xdgConfig);
  }
  return path.join(homeDir, '.config');
}

export function getDefaultLocalConfigPath(
  options?: Pick<ResolveHostDataDirOptions, 'env' | 'platform' | 'homeDir'>,
): string {
  const base = getPlatformAppDataBaseDir(
    options?.env,
    options?.platform,
    options?.homeDir,
  );
  return path.join(base, APP_DIR_SLUG, LOCAL_CONFIG_FILE_NAME);
}

export interface LocalConfigEntry {
  dataDir: string;
  dataDirIdentity?: KernelObjectIdentity;
  migratedFrom?: string;
  migratedAt?: string;
}

export function readLocalConfigEntry(localConfigPath: string): LocalConfigEntry | null {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(localConfigPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') {
      return null;
    }
    throw validationError(
      `无法读取本机数据目录配置文件：${localConfigPath}`,
      err instanceof Error ? err.message : String(err),
    );
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw validationError(`本机数据目录配置文件不是普通文件：${localConfigPath}`);
  }
  let raw: string;
  try {
    raw = fs.readFileSync(localConfigPath, 'utf8');
  } catch (err) {
    throw validationError(
      `无法读取本机数据目录配置文件：${localConfigPath}`,
      err instanceof Error ? err.message : String(err),
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw validationError(
      `本机数据目录配置文件 JSON 格式无效：${localConfigPath}`,
      err instanceof Error ? err.message : String(err),
    );
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw validationError(`本机数据目录配置文件根节点必须为对象：${localConfigPath}`);
  }
  const obj = parsed as Record<string, unknown>;
  const candidate = obj.dataDir;
  if (candidate === undefined || candidate === null) {
    return null;
  }
  if (typeof candidate !== 'string' || candidate.trim().length === 0) {
    throw validationError(`本机配置文件中的 dataDir 必须为非空字符串：${localConfigPath}`);
  }
  let dataDirIdentity: KernelObjectIdentity | undefined;
  if (obj.dataDirIdentity !== undefined && obj.dataDirIdentity !== null) {
    if (typeof obj.dataDirIdentity !== 'object' || Array.isArray(obj.dataDirIdentity)) {
      const idTypeErr = storageIsolationError(
        `本机配置文件中的 dataDirIdentity 格式无效：${localConfigPath}`,
      );
      (idTypeErr as { rejectedDataDir?: string }).rejectedDataDir = path.resolve(candidate.trim());
      throw idTypeErr;
    }
    const idRec = obj.dataDirIdentity as Record<string, unknown>;
    if (!isValidKernelIdentityComponent(idRec.dev) || !isValidKernelIdentityComponent(idRec.ino)) {
      const idValErr = storageIsolationError(
        `本机配置文件中的 dataDirIdentity 身份字段非法：${localConfigPath}`,
      );
      (idValErr as { rejectedDataDir?: string }).rejectedDataDir = path.resolve(candidate.trim());
      throw idValErr;
    }
    dataDirIdentity = { dev: idRec.dev, ino: idRec.ino };
  }
  return {
    dataDir: path.resolve(candidate.trim()),
    ...(dataDirIdentity ? { dataDirIdentity } : {}),
    ...(typeof obj.migratedFrom === 'string' ? { migratedFrom: obj.migratedFrom } : {}),
    ...(typeof obj.migratedAt === 'string' ? { migratedAt: obj.migratedAt } : {}),
  };
}

export function readLocalConfigDataDir(localConfigPath: string): string | null {
  return readLocalConfigEntry(localConfigPath)?.dataDir ?? null;
}

export function assertDataDirMatchesIdentity(
  baseDataDir: string,
  expectedIdentity: KernelObjectIdentity,
  operationLabel = '数据目录身份校验',
): void {
  let stat: fs.BigIntStats;
  try {
    stat = fs.lstatSync(baseDataDir, { bigint: true });
  } catch (err) {
    const outErr = storageIsolationError(
      `${operationLabel}被拒绝：本机配置指向的数据目录无法核验内核身份（${
        err instanceof Error ? err.message : String(err)
      }）：${baseDataDir}`,
    );
    (outErr as { rejectedDataDir?: string }).rejectedDataDir = path.resolve(baseDataDir);
    throw outErr;
  }
  const actualDev = stat.dev.toString();
  const actualIno = stat.ino.toString();
  if (
    stat.isSymbolicLink() ||
    !stat.isDirectory() ||
    actualDev !== expectedIdentity.dev ||
    actualIno !== expectedIdentity.ino
  ) {
    const outErr = storageIsolationError(
      `${operationLabel}被拒绝：数据目录（${baseDataDir}）内核身份与本机配置登记不符（expected=${expectedIdentity.dev}:${expectedIdentity.ino}, actual=${actualDev}:${actualIno}），疑似目录被替换，已按 fail-closed 拒写。`,
    );
    (outErr as { rejectedDataDir?: string }).rejectedDataDir = path.resolve(baseDataDir);
    throw outErr;
  }
}

export function assertDataDirMatchesLocalConfigIdentity(
  baseDataDir: string,
  localConfigPath?: string,
  operationLabel = '数据目录身份校验',
  options?: {
    expectedIdentity?: KernelObjectIdentity;
    requireConfigMatch?: boolean;
    preloadedEntry?: LocalConfigEntry;
  },
): void {
  if (options?.expectedIdentity) {
    assertDataDirMatchesIdentity(baseDataDir, options.expectedIdentity, operationLabel);
  }
  if (typeof localConfigPath !== 'string' || localConfigPath.trim().length === 0) {
    if (options?.requireConfigMatch) {
      const outErr = storageIsolationError(
        `${operationLabel}被拒绝：缺少有效的本机配置路径以核验数据目录归属：${baseDataDir}`,
      );
      (outErr as { rejectedDataDir?: string }).rejectedDataDir = path.resolve(baseDataDir);
      throw outErr;
    }
    return;
  }
  const entry = options?.preloadedEntry ?? readLocalConfigEntry(localConfigPath);
  const mustMatchConfig =
    options?.requireConfigMatch === true || options?.expectedIdentity !== undefined;
  if (!entry) {
    if (mustMatchConfig) {
      const outErr = storageIsolationError(
        `${operationLabel}被拒绝：本机数据目录配置文件在两次校验之间消失或清空（${localConfigPath}），已按 fail-closed 拒写。`,
      );
      (outErr as { rejectedDataDir?: string }).rejectedDataDir = path.resolve(baseDataDir);
      throw outErr;
    }
    return;
  }
  let matchesTargetPath: boolean;
  try {
    matchesTargetPath =
      resolveCanonicalPath(entry.dataDir) === resolveCanonicalPath(baseDataDir);
  } catch {
    matchesTargetPath = false;
  }
  if (!matchesTargetPath) {
    if (mustMatchConfig) {
      const outErr = storageIsolationError(
        `${operationLabel}被拒绝：本机配置（${localConfigPath}）指向已变更为 ${entry.dataDir}，与当前待开目录（${baseDataDir}）不一致，已按 fail-closed 拒写。`,
      );
      (outErr as { rejectedDataDir?: string }).rejectedDataDir = path.resolve(baseDataDir);
      throw outErr;
    }
    return;
  }
  if (options?.expectedIdentity) {
    if (
      !entry.dataDirIdentity ||
      entry.dataDirIdentity.dev !== options.expectedIdentity.dev ||
      entry.dataDirIdentity.ino !== options.expectedIdentity.ino
    ) {
      const outErr = storageIsolationError(
        `${operationLabel}被拒绝：本机配置（${localConfigPath}）中的 dataDirIdentity 在校验期间被移除或篡改（expected=${options.expectedIdentity.dev}:${options.expectedIdentity.ino}, current=${
          entry.dataDirIdentity
            ? `${entry.dataDirIdentity.dev}:${entry.dataDirIdentity.ino}`
            : 'missing'
        }），已按 fail-closed 拒写。`,
      );
      (outErr as { rejectedDataDir?: string }).rejectedDataDir = path.resolve(baseDataDir);
      throw outErr;
    }
  }
  if (!entry.dataDirIdentity) {
    return;
  }
  assertDataDirMatchesIdentity(baseDataDir, entry.dataDirIdentity, operationLabel);
}

function resolveProductionCandidateDirs(options: ResolveHostDataDirOptions): string[] {
  const env = options.env ?? process.env;
  const platformBase = getPlatformAppDataBaseDir(
    env,
    options.platform,
    options.homeDir,
  );
  const candidates = [path.join(platformBase, APP_DIR_SLUG)];
  const localConfigPath =
    options.localConfigPath ??
    getDefaultLocalConfigPath({
      env,
      platform: options.platform,
      homeDir: options.homeDir,
    });
  try {
    const localDataDir = readLocalConfigDataDir(localConfigPath);
    if (localDataDir) {
      candidates.push(localDataDir);
    }
  } catch {
    // 生产候选探测失败时仍依赖 os.tmpdir + marker 兜底阻断
  }
  return candidates;
}

export function resolveHostDataLayout(
  options: ResolveHostDataDirOptions = {},
): HostDataLayout {
  const env = options.env ?? process.env;
  const testMode = options.testMode === true;

  let baseDataDir: string;
  let source: DataDirSource;
  let resolvedLocalConfigPath: string | undefined;
  let resolvedLocalConfigIdentity: KernelObjectIdentity | undefined;

  if (testMode) {
    const candidate =
      options.explicitDataDir?.trim() || env.JIUSHILILU_DATA_DIR?.trim() || '';
    if (!candidate) {
      throw storageIsolationError(
        '测试模式必须显式提供隔离数据目录（explicitDataDir 或 JIUSHILILU_DATA_DIR），禁止回退至本机或默认目录',
      );
    }
    const resolvedCandidate = path.resolve(candidate);
    for (const prodDir of resolveProductionCandidateDirs(options)) {
      if (
        isPathSameOrInside(resolvedCandidate, prodDir) ||
        isPathSameOrInside(prodDir, resolvedCandidate)
      ) {
        throw storageIsolationError(
          `测试模式拒绝打开真实数据目录或其子目录：${resolvedCandidate}`,
        );
      }
    }
    assertTestDataDir(resolvedCandidate);
    baseDataDir = resolvedCandidate;
    source = 'test-isolated';
  } else if (options.explicitDataDir?.trim()) {
    baseDataDir = path.resolve(options.explicitDataDir.trim());
    source = 'env';
  } else if (env.JIUSHILILU_DATA_DIR?.trim()) {
    baseDataDir = path.resolve(env.JIUSHILILU_DATA_DIR.trim());
    source = 'env';
  } else {
    const localConfigPath =
      options.localConfigPath ??
      getDefaultLocalConfigPath({
        env,
        platform: options.platform,
        homeDir: options.homeDir,
      });
    const configEntry = readLocalConfigEntry(localConfigPath);
    if (configEntry) {
      assertDataDirMatchesLocalConfigIdentity(
        configEntry.dataDir,
        localConfigPath,
        '解析本机配置数据目录',
        {
          preloadedEntry: configEntry,
          expectedIdentity: configEntry.dataDirIdentity,
          requireConfigMatch: true,
        },
      );
      baseDataDir = configEntry.dataDir;
      source = 'local-config';
      resolvedLocalConfigPath = localConfigPath;
      resolvedLocalConfigIdentity = configEntry.dataDirIdentity;
    } else {
      const platformBase = getPlatformAppDataBaseDir(
        env,
        options.platform,
        options.homeDir,
      );
      baseDataDir = path.join(platformBase, APP_DIR_SLUG);
      source = 'platform-default';
    }
  }

  let observedDataDirIdentity: KernelObjectIdentity | undefined;
  if (source === 'local-config' && !resolvedLocalConfigIdentity) {
    try {
      const obsStat = fs.lstatSync(baseDataDir, { bigint: true });
      if (obsStat.isSymbolicLink() || !obsStat.isDirectory()) {
        const obsErr = storageIsolationError(
          `解析本机配置数据目录被拒绝：目录为符号链接或非目录（${baseDataDir}）`,
        );
        (obsErr as { rejectedDataDir?: string }).rejectedDataDir = path.resolve(baseDataDir);
        throw obsErr;
      }
      observedDataDirIdentity = {
        dev: obsStat.dev.toString(),
        ino: obsStat.ino.toString(),
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') {
        throw err;
      }
    }
  }

  const subdirs = resolveAppDataSubdirs(baseDataDir);
  return {
    ...subdirs,
    credentialsDir: path.join(subdirs.baseDataDir, 'credentials'),
    dbPath: path.join(subdirs.storageDir, 'jiushililu.db'),
    source,
    isTestMode: testMode,
    ...(resolvedLocalConfigPath ? { localConfigPath: resolvedLocalConfigPath } : {}),
    ...(resolvedLocalConfigIdentity ? { localConfigIdentity: resolvedLocalConfigIdentity } : {}),
    ...(observedDataDirIdentity ? { observedDataDirIdentity } : {}),
  };
}

export function validateHostLayoutSeparation(
  layout: HostDataLayout,
  workspaceRoots: readonly string[] = [],
): void {
  const allWorkspaces = [layout.defaultWorkspaceDir, ...workspaceRoots].filter(
    (w) => typeof w === 'string' && w.trim().length > 0,
  );

  assertStorageWorkspaceSeparation(layout.storageDir, layout.dbPath, allWorkspaces);

  const protectedLocations: Array<{ label: string; targetPath: string }> = [
    { label: 'storageDir', targetPath: layout.storageDir },
    { label: 'credentialsDir', targetPath: layout.credentialsDir },
    { label: 'logsDir', targetPath: layout.logsDir },
    { label: 'configPath', targetPath: layout.configPath },
  ];

  for (const ws of allWorkspaces) {
    for (const item of protectedLocations) {
      if (
        isPathSameOrInside(item.targetPath, ws) ||
        isPathSameOrInside(ws, item.targetPath)
      ) {
        throw storageIsolationError(
          `宿主受保护目录与工作区不得互相包含或重合：${item.label}=${item.targetPath}, workspace=${ws}`,
        );
      }
    }
  }
}

export function tryCreateDirExclusively(dirPath: string): boolean {
  try {
    fs.mkdirSync(dirPath);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === 'EEXIST') {
      const st = fs.lstatSync(dirPath);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw storageIsolationError(`目标子目录路径为符号链接或非目录：${dirPath}`);
      }
      return false;
    }
    throw err;
  }
}

export function ensureHostDirectories(
  layout: HostDataLayout,
  options?: { pinnedBasePath?: string },
): { createdSubdirs: string[] } {
  const effectiveBase = options?.pinnedBasePath ?? layout.baseDataDir;
  if (!fs.existsSync(effectiveBase)) {
    fs.mkdirSync(effectiveBase, { recursive: true });
  }
  const createdSubdirs: string[] = [];
  for (const dirName of ['storage', 'credentials', 'logs'] as const) {
    if (tryCreateDirExclusively(path.join(effectiveBase, dirName))) {
      createdSubdirs.push(dirName);
    }
  }
  const resolvedDefaultWs = path.resolve(layout.defaultWorkspaceDir);
  const resolvedBase = path.resolve(layout.baseDataDir);
  if (path.dirname(resolvedDefaultWs) === resolvedBase) {
    const wsName = path.basename(resolvedDefaultWs);
    if (tryCreateDirExclusively(path.join(effectiveBase, wsName))) {
      createdSubdirs.push(wsName);
    }
  } else {
    fs.mkdirSync(layout.defaultWorkspaceDir, { recursive: true });
  }

  if (layout.isTestMode) {
    const storageMarkerDir = path.join(effectiveBase, 'storage');
    const storageMarker = path.join(storageMarkerDir, TEST_DIR_MARKER_FILE);
    if (!fs.existsSync(storageMarker)) {
      fs.writeFileSync(storageMarker, 'isolated-test-storage\n', 'utf8');
    }
    if (
      resolveCanonicalPath(layout.storageDir) ===
      resolveCanonicalPath(layout.defaultWorkspaceDir)
    ) {
      throw storageIsolationError('测试隔离 storageDir 与 defaultWorkspaceDir 不得重合');
    }
  }
  return { createdSubdirs };
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'EPERM') {
      return true;
    }
    return false;
  }
}

function parseMigrationLockPayload(raw: string): MigrationLockPayload | null {
  try {
    const parsed = JSON.parse(raw) as Partial<MigrationLockPayload>;
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      typeof parsed.pid !== 'number' ||
      !Number.isInteger(parsed.pid) ||
      parsed.pid <= 0 ||
      typeof parsed.acquiredAt !== 'string' ||
      parsed.acquiredAt.length === 0 ||
      typeof parsed.nonce !== 'string' ||
      parsed.nonce.length === 0
    ) {
      return null;
    }
    return {
      pid: parsed.pid,
      nonce: parsed.nonce,
      acquiredAt: parsed.acquiredAt,
      ...(typeof parsed.targetDir === 'string' ? { targetDir: parsed.targetDir } : {}),
      ...(parsed.permanentReadOnly === true ? { permanentReadOnly: true } : {}),
      ...(typeof parsed.targetDataDir === 'string' && parsed.targetDataDir.length > 0
        ? { targetDataDir: parsed.targetDataDir }
        : {}),
      ...(typeof parsed.localConfigPath === 'string' && parsed.localConfigPath.length > 0
        ? { localConfigPath: parsed.localConfigPath }
        : {}),
      ...(parsed.previousConfigDataDir === null || typeof parsed.previousConfigDataDir === 'string'
        ? { previousConfigDataDir: parsed.previousConfigDataDir }
        : {}),
      ...(typeof parsed.targetPreExisted === 'boolean'
        ? { targetPreExisted: parsed.targetPreExisted }
        : {}),
    };
  } catch {
    return null;
  }
}

function normalizeManifestKey(relPosix: string): string {
  return process.platform === 'win32' ? relPosix.toLowerCase() : relPosix;
}

export function isValidKernelIdentityComponent(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9]+$/.test(value);
}

export function readKernelObjectIdentity(targetPath: string): KernelObjectIdentity {
  const st = fs.lstatSync(targetPath, { bigint: true });
  return {
    dev: st.dev.toString(),
    ino: st.ino.toString(),
  };
}

function isSafeRelativePosixPath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0) {
    return false;
  }
  if (
    value.includes('\\') ||
    value.includes('\0') ||
    value.includes('\r') ||
    value.includes('\n') ||
    value.includes(':') ||
    value.startsWith('/') ||
    value.endsWith('/')
  ) {
    return false;
  }
  const segments = value.split('/');
  if (segments.some((seg) => seg.length === 0 || seg === '.' || seg === '..')) {
    return false;
  }
  return normalizeManifestKey(value) !== normalizeManifestKey(MIGRATION_PENDING_FILE_NAME);
}

export function computeFileSizeAndSha256(filePath: string): { size: number; sha256: string } {
  const buf = fs.readFileSync(filePath);
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex').toLowerCase();
  return { size: buf.length, sha256 };
}

export function inspectMigrationPendingMarker(
  targetDataDir: string,
): MigrationPendingInspection {
  const pendingPath = path.join(targetDataDir, MIGRATION_PENDING_FILE_NAME);
  let preStat: fs.BigIntStats;
  try {
    preStat = fs.lstatSync(pendingPath, { bigint: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') {
      return { status: 'missing' };
    }
    return {
      status: 'invalid',
      reason: `无法检查标记状态（${code ?? (err instanceof Error ? err.message : String(err))}）`,
    };
  }
  if (preStat.isSymbolicLink() || !preStat.isFile()) {
    return {
      status: 'invalid',
      reason: preStat.isSymbolicLink() ? '标记路径为符号链接或联接点' : '标记路径不是普通文件',
    };
  }

  let fd: number | null = null;
  let fstat: fs.BigIntStats;
  let rawBuf: Buffer;
  const noFollowFlag = fs.constants.O_NOFOLLOW ?? 0;
  const maxPendingBytes = 64 * 1024 * 1024;
  try {
    fd = fs.openSync(pendingPath, fs.constants.O_RDONLY | noFollowFlag);
    fstat = fs.fstatSync(fd, { bigint: true });
    if (!fstat.isFile() || fstat.dev !== preStat.dev || fstat.ino !== preStat.ino) {
      return {
        status: 'invalid',
        reason: '标记文件在检查与打开之间发生身份变化或被替换为非普通文件',
      };
    }
    const chunks: Buffer[] = [];
    const chunkBuf = Buffer.allocUnsafe(65536);
    let totalBytes = 0;
    for (;;) {
      const bytesRead = fs.readSync(fd, chunkBuf, 0, chunkBuf.length, null);
      if (bytesRead <= 0) {
        break;
      }
      totalBytes += bytesRead;
      if (totalBytes > maxPendingBytes) {
        return {
          status: 'invalid',
          reason: `标记文件体积超过安全上限（>${maxPendingBytes} 字节）`,
        };
      }
      chunks.push(Buffer.from(chunkBuf.subarray(0, bytesRead)));
    }
    rawBuf = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, totalBytes);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') {
      return { status: 'missing' };
    }
    return {
      status: 'invalid',
      reason: `无法读取标记内容（${code ?? (err instanceof Error ? err.message : String(err))}）`,
    };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }

  const markerSnapshot: MigrationPendingMarkerSnapshot = {
    size: rawBuf.length,
    sha256: crypto.createHash('sha256').update(rawBuf).digest('hex').toLowerCase(),
    dev: fstat.dev.toString(),
    ino: fstat.ino.toString(),
  };
  const raw = rawBuf.toString('utf8');

  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(raw);
  } catch (err) {
    return {
      status: 'invalid',
      reason: `JSON 解析失败（${err instanceof Error ? err.message : String(err)}）`,
    };
  }

  if (
    typeof parsedRaw === 'object' &&
    parsedRaw !== null &&
    !Array.isArray(parsedRaw) &&
    (parsedRaw as { schemaVersion?: unknown }).schemaVersion === 2 &&
    (parsedRaw as { status?: unknown }).status === 'committed'
  ) {
    const committedRaw = parsedRaw as Partial<MigrationPendingCommittedPayload>;
    if (
      typeof committedRaw.migrationNonce !== 'string' ||
      committedRaw.migrationNonce.length === 0 ||
      typeof committedRaw.targetDataDir !== 'string' ||
      committedRaw.targetDataDir.length === 0 ||
      typeof committedRaw.committedAt !== 'string' ||
      committedRaw.committedAt.length === 0 ||
      typeof committedRaw.targetDirIdentity !== 'object' ||
      committedRaw.targetDirIdentity === null ||
      Array.isArray(committedRaw.targetDirIdentity) ||
      !isValidKernelIdentityComponent(committedRaw.targetDirIdentity.dev) ||
      !isValidKernelIdentityComponent(committedRaw.targetDirIdentity.ino)
    ) {
      return {
        status: 'invalid',
        reason: '已提交迁移回执字段结构不完整或类型无效',
      };
    }
    try {
      const dirStat = fs.lstatSync(targetDataDir, { bigint: true });
      if (
        dirStat.isSymbolicLink() ||
        !dirStat.isDirectory() ||
        dirStat.dev.toString() !== committedRaw.targetDirIdentity.dev ||
        dirStat.ino.toString() !== committedRaw.targetDirIdentity.ino ||
        resolveCanonicalPath(committedRaw.targetDataDir) !== resolveCanonicalPath(targetDataDir)
      ) {
        return {
          status: 'invalid',
          reason: '已提交迁移回执与当前目录内核身份或规范路径不匹配',
        };
      }
    } catch {
      return {
        status: 'invalid',
        reason: '无法核验已提交迁移回执对应的目标目录身份',
      };
    }
    return {
      status: 'committed',
      payload: {
        schemaVersion: 2,
        status: 'committed',
        migrationNonce: committedRaw.migrationNonce,
        targetDataDir: committedRaw.targetDataDir,
        targetDirIdentity: {
          dev: committedRaw.targetDirIdentity.dev,
          ino: committedRaw.targetDirIdentity.ino,
        },
        committedAt: committedRaw.committedAt,
      },
      markerSnapshot,
    };
  }

  const parsed = parsedRaw as Partial<MigrationPendingPayload>;
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    Array.isArray(parsed) ||
    parsed.schemaVersion !== 2 ||
    typeof parsed.migrationNonce !== 'string' ||
    parsed.migrationNonce.length === 0 ||
    typeof parsed.sourceDataDir !== 'string' ||
    parsed.sourceDataDir.length === 0 ||
    typeof parsed.targetDataDir !== 'string' ||
    parsed.targetDataDir.length === 0 ||
    typeof parsed.localConfigPath !== 'string' ||
    parsed.localConfigPath.length === 0 ||
    (parsed.previousConfigDataDir !== null && typeof parsed.previousConfigDataDir !== 'string') ||
    typeof parsed.targetPreExisted !== 'boolean' ||
    typeof parsed.targetDirIdentity !== 'object' ||
    parsed.targetDirIdentity === null ||
    Array.isArray(parsed.targetDirIdentity) ||
    !isValidKernelIdentityComponent(parsed.targetDirIdentity.dev) ||
    !isValidKernelIdentityComponent(parsed.targetDirIdentity.ino) ||
    typeof parsed.pid !== 'number' ||
    !Number.isInteger(parsed.pid) ||
    parsed.pid <= 0 ||
    (parsed.daemonPid !== undefined &&
      (typeof parsed.daemonPid !== 'number' ||
        !Number.isInteger(parsed.daemonPid) ||
        parsed.daemonPid <= 0)) ||
    typeof parsed.createdAt !== 'string' ||
    parsed.createdAt.length === 0 ||
    !Array.isArray(parsed.files) ||
    !Array.isArray(parsed.directories)
  ) {
    return {
      status: 'invalid',
      reason: '标记字段结构不完整、类型无效或不支持的旧版 schemaVersion（需要 v2 内核身份清单）',
    };
  }

  const seenKeys = new Set<string>();
  const normalizedFiles: MigrationPendingFileEntry[] = [];
  for (const item of parsed.files) {
    if (
      typeof item !== 'object' ||
      item === null ||
      Array.isArray(item) ||
      !isSafeRelativePosixPath((item as Partial<MigrationPendingFileEntry>).relativePath)
    ) {
      return { status: 'invalid', reason: '标记文件清单包含非法相对路径' };
    }
    const typed = item as Partial<MigrationPendingFileEntry>;
    if (
      typeof typed.size !== 'number' ||
      !Number.isSafeInteger(typed.size) ||
      typed.size < 0 ||
      typeof typed.sha256 !== 'string' ||
      !/^[0-9a-f]{64}$/i.test(typed.sha256) ||
      !isValidKernelIdentityComponent(typed.dev) ||
      !isValidKernelIdentityComponent(typed.ino)
    ) {
      return { status: 'invalid', reason: `标记文件清单条目校验或内核身份无效（${typed.relativePath}）` };
    }
    const key = normalizeManifestKey(typed.relativePath!);
    if (seenKeys.has(key)) {
      return { status: 'invalid', reason: `标记文件清单包含重复路径（${typed.relativePath}）` };
    }
    seenKeys.add(key);
    normalizedFiles.push({
      relativePath: typed.relativePath!,
      size: typed.size,
      sha256: typed.sha256.toLowerCase(),
      dev: typed.dev,
      ino: typed.ino,
    });
  }

  const seenDirs = new Set<string>();
  const normalizedDirs: MigrationPendingDirEntry[] = [];
  for (const dirItem of parsed.directories) {
    if (
      typeof dirItem !== 'object' ||
      dirItem === null ||
      Array.isArray(dirItem) ||
      !isSafeRelativePosixPath((dirItem as Partial<MigrationPendingDirEntry>).relativePath)
    ) {
      return { status: 'invalid', reason: '标记目录清单包含非法条目或相对路径' };
    }
    const typedDir = dirItem as Partial<MigrationPendingDirEntry>;
    if (
      !isValidKernelIdentityComponent(typedDir.dev) ||
      !isValidKernelIdentityComponent(typedDir.ino)
    ) {
      return { status: 'invalid', reason: `标记目录清单内核身份无效（${typedDir.relativePath}）` };
    }
    const key = normalizeManifestKey(typedDir.relativePath!);
    if (seenKeys.has(key) || seenDirs.has(key)) {
      return { status: 'invalid', reason: `标记目录清单存在冲突或重复路径（${typedDir.relativePath}）` };
    }
    seenDirs.add(key);
    normalizedDirs.push({
      relativePath: typedDir.relativePath!,
      dev: typedDir.dev,
      ino: typedDir.ino,
    });
  }

  return {
    status: 'valid',
    payload: {
      schemaVersion: 2,
      migrationNonce: parsed.migrationNonce,
      sourceDataDir: parsed.sourceDataDir,
      targetDataDir: parsed.targetDataDir,
      localConfigPath: parsed.localConfigPath,
      previousConfigDataDir: parsed.previousConfigDataDir,
      targetPreExisted: parsed.targetPreExisted,
      targetDirIdentity: {
        dev: parsed.targetDirIdentity.dev,
        ino: parsed.targetDirIdentity.ino,
      },
      pid: parsed.pid,
      ...(parsed.daemonPid !== undefined ? { daemonPid: parsed.daemonPid } : {}),
      createdAt: parsed.createdAt,
      files: normalizedFiles,
      directories: normalizedDirs,
    },
    markerSnapshot,
  };
}

export function readMigrationPendingMarker(
  targetDataDir: string,
): MigrationPendingPayload | null {
  const inspected = inspectMigrationPendingMarker(targetDataDir);
  return inspected.status === 'valid' ? inspected.payload : null;
}

const WIN32_ROLLBACK_GUARD_CSHARP = String.raw`
using System;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using Microsoft.Win32.SafeHandles;

public sealed class JsllS06RollbackOutcome
{
  public string Status = "completed";
  public bool PreservedAny;
  public int FilesDeleted;
  public int FilesMissing;
  public int FilesPreserved;
  public int DirsDeleted;
  public int DirsMissing;
  public int DirsPreserved;
  public string PendingStatus = "deleted";
  public bool RootDeleted;
  public bool ShellRecreated;
  public int ShellRecreateError;
  public string Detail = string.Empty;
}

public static class JsllS06RollbackGuard
{
  private const uint FILE_READ_DATA = 0x00000001u;
  private const uint FILE_READ_ATTRIBUTES = 0x00000080u;
  private const uint FILE_WRITE_ATTRIBUTES = 0x00000100u;
  private const uint DELETE = 0x00010000u;
  private const uint SYNCHRONIZE = 0x00100000u;
  private const uint FILE_SHARE_NONE = 0u;
  private const uint FILE_SHARE_READ_WRITE = 0x00000003u;
  private const uint FILE_SHARE_ALL = 0x00000007u;
  private const uint OPEN_EXISTING = 3u;
  private const uint FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000u;
  private const uint FILE_FLAG_BACKUP_SEMANTICS = 0x02000000u;
  private const uint ATTR_READONLY = 0x00000001u;
  private const uint ATTR_DIRECTORY = 0x00000010u;
  private const uint ATTR_NORMAL = 0x00000080u;
  private const uint ATTR_REPARSE_POINT = 0x00000400u;
  private const int ERROR_FILE_NOT_FOUND = 2;
  private const int ERROR_PATH_NOT_FOUND = 3;
  private const int ERROR_ACCESS_DENIED = 5;
  private const int ERROR_NO_MORE_FILES = 18;
  private const int ERROR_ALREADY_EXISTS = 183;
  private static readonly IntPtr INVALID_HANDLE_VALUE = new IntPtr(-1);

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct FILETIME
  {
    public uint dwLowDateTime;
    public uint dwHighDateTime;
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct WIN32_FIND_DATAW
  {
    public uint dwFileAttributes;
    public FILETIME ftCreationTime;
    public FILETIME ftLastAccessTime;
    public FILETIME ftLastWriteTime;
    public uint nFileSizeHigh;
    public uint nFileSizeLow;
    public uint dwReserved0;
    public uint dwReserved1;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
    public string cFileName;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 14)]
    public string cAlternateFileName;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct BY_HANDLE_FILE_INFORMATION
  {
    public uint FileAttributes;
    public uint CreationTimeLow;
    public uint CreationTimeHigh;
    public uint LastAccessTimeLow;
    public uint LastAccessTimeHigh;
    public uint LastWriteTimeLow;
    public uint LastWriteTimeHigh;
    public uint VolumeSerialNumber;
    public uint FileSizeHigh;
    public uint FileSizeLow;
    public uint NumberOfLinks;
    public uint FileIndexHigh;
    public uint FileIndexLow;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct FILE_BASIC_INFO
  {
    public long CreationTime;
    public long LastAccessTime;
    public long LastWriteTime;
    public long ChangeTime;
    public uint FileAttributes;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct FILE_DISPOSITION_INFO
  {
    [MarshalAs(UnmanagedType.U1)]
    public bool DeleteFile;
  }

  [DllImport("kernel32.dll", EntryPoint = "CreateFileW", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern SafeFileHandle CreateFileW(
    string lpFileName,
    uint dwDesiredAccess,
    uint dwShareMode,
    IntPtr lpSecurityAttributes,
    uint dwCreationDisposition,
    uint dwFlagsAndAttributes,
    IntPtr hTemplateFile
  );

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool GetFileInformationByHandle(
    SafeFileHandle hFile,
    out BY_HANDLE_FILE_INFORMATION lpFileInformation
  );

  [DllImport("kernel32.dll", EntryPoint = "FindFirstFileW", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern IntPtr FindFirstFileW(
    string lpFileName,
    out WIN32_FIND_DATAW lpFindFileData
  );

  [DllImport("kernel32.dll", EntryPoint = "FindNextFileW", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool FindNextFileW(
    IntPtr hFindFile,
    out WIN32_FIND_DATAW lpFindFileData
  );

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool FindClose(
    IntPtr hFindFile
  );

  private static bool HasNonPendingRootEntries(string dirPath, string expectedPendingExactLeaf)
  {
    if (string.IsNullOrEmpty(dirPath) || string.IsNullOrEmpty(expectedPendingExactLeaf))
    {
      return true;
    }
    string searchBase = dirPath.StartsWith("\\\\?\\", StringComparison.Ordinal) ? dirPath : ToExtendedPath(dirPath);
    if (!searchBase.EndsWith("\\", StringComparison.Ordinal))
    {
      searchBase = searchBase + "\\";
    }
    string pattern = searchBase + "*";
    WIN32_FIND_DATAW findData;
    IntPtr findHandle = FindFirstFileW(pattern, out findData);
    if (findHandle == INVALID_HANDLE_VALUE)
    {
      return true;
    }
    int seenPendingCount = 0;
    try
    {
      while (true)
      {
        string name = findData.cFileName;
        if (!string.Equals(name, ".", StringComparison.Ordinal) &&
            !string.Equals(name, "..", StringComparison.Ordinal))
        {
          if (string.Equals(name, expectedPendingExactLeaf, StringComparison.Ordinal))
          {
            seenPendingCount++;
          }
          else
          {
            return true;
          }
        }
        if (!FindNextFileW(findHandle, out findData))
        {
          int nextErr = Marshal.GetLastWin32Error();
          if (nextErr != ERROR_NO_MORE_FILES)
          {
            return true;
          }
          break;
        }
      }
    }
    finally
    {
      FindClose(findHandle);
    }
    return seenPendingCount != 1;
  }

  private static bool HasAnyRootEntry(string dirPath)
  {
    if (string.IsNullOrEmpty(dirPath))
    {
      return true;
    }
    string searchBase = dirPath.StartsWith("\\\\?\\", StringComparison.Ordinal) ? dirPath : ToExtendedPath(dirPath);
    if (!searchBase.EndsWith("\\", StringComparison.Ordinal))
    {
      searchBase = searchBase + "\\";
    }
    string pattern = searchBase + "*";
    WIN32_FIND_DATAW findData;
    IntPtr findHandle = FindFirstFileW(pattern, out findData);
    if (findHandle == INVALID_HANDLE_VALUE)
    {
      return true;
    }
    try
    {
      while (true)
      {
        string name = findData.cFileName;
        if (!string.Equals(name, ".", StringComparison.Ordinal) &&
            !string.Equals(name, "..", StringComparison.Ordinal))
        {
          return true;
        }
        if (!FindNextFileW(findHandle, out findData))
        {
          int nextErr = Marshal.GetLastWin32Error();
          return nextErr != ERROR_NO_MORE_FILES;
        }
      }
    }
    finally
    {
      FindClose(findHandle);
    }
  }

  [DllImport("kernel32.dll", EntryPoint = "GetFinalPathNameByHandleW", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern uint GetFinalPathNameByHandleW(
    SafeFileHandle hFile,
    StringBuilder lpszFilePath,
    uint cchFilePath,
    uint dwFlags
  );

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool ReadFile(
    SafeFileHandle hFile,
    byte[] lpBuffer,
    uint nNumberOfBytesToRead,
    out uint lpNumberOfBytesRead,
    IntPtr lpOverlapped
  );

  [DllImport("kernel32.dll", EntryPoint = "SetFileInformationByHandle", SetLastError = true)]
  private static extern bool SetFileBasicInfoByHandle(
    SafeFileHandle hFile,
    int fileInformationClass,
    ref FILE_BASIC_INFO lpFileInformation,
    uint dwBufferSize
  );

  [DllImport("kernel32.dll", EntryPoint = "SetFileInformationByHandle", SetLastError = true)]
  private static extern bool SetFileDispositionInfoByHandle(
    SafeFileHandle hFile,
    int fileInformationClass,
    ref FILE_DISPOSITION_INFO lpFileInformation,
    uint dwBufferSize
  );

  [DllImport("kernel32.dll", EntryPoint = "SetFileInformationByHandle", SetLastError = true)]
  private static extern bool SetFileInfoRawByHandle(
    SafeFileHandle hFile,
    int fileInformationClass,
    IntPtr lpFileInformation,
    uint dwBufferSize
  );

  [DllImport("kernel32.dll", EntryPoint = "SetFilePointerEx", SetLastError = true)]
  private static extern bool SeekFileHandleEx(
    SafeFileHandle hFile,
    long liDistanceToMove,
    out long lpNewFilePointer,
    uint dwMoveMethod
  );

  [DllImport("kernel32.dll", EntryPoint = "WriteFile", SetLastError = true)]
  private static extern bool WriteFileRawBytes(
    SafeFileHandle hFile,
    byte[] lpBuffer,
    uint nNumberOfBytesToWrite,
    out uint lpNumberOfBytesWritten,
    IntPtr lpOverlapped
  );

  [DllImport("kernel32.dll", EntryPoint = "CreateDirectoryW", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CreateDirectoryW(
    string lpPathName,
    IntPtr lpSecurityAttributes
  );

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool FlushFileBuffers(SafeFileHandle hFile);

  private static string GetExtendedLeafName(string path)
  {
    if (string.IsNullOrEmpty(path))
    {
      return "";
    }
    string trimmed = path.TrimEnd('\\');
    int idx = trimmed.LastIndexOf('\\');
    if (idx >= 0 && idx + 1 < trimmed.Length)
    {
      return trimmed.Substring(idx + 1);
    }
    return "";
  }

  private static string GetExtendedParentDir(string path)
  {
    if (string.IsNullOrEmpty(path))
    {
      return "";
    }
    string trimmed = path.TrimEnd('\\');
    int idx = trimmed.LastIndexOf('\\');
    if (idx <= 0)
    {
      return "";
    }
    string parent = trimmed.Substring(0, idx);
    if (string.Equals(parent, "\\\\?", StringComparison.Ordinal) ||
        string.Equals(parent, "\\\\?\\UNC", StringComparison.OrdinalIgnoreCase))
    {
      return "";
    }
    if (parent.StartsWith("\\\\?\\UNC\\", StringComparison.OrdinalIgnoreCase))
    {
      string uncRest = parent.Substring(8);
      if (uncRest.IndexOf('\\') < 0)
      {
        return "";
      }
      return parent;
    }
    if (parent.EndsWith(":", StringComparison.Ordinal))
    {
      return parent + "\\";
    }
    return parent;
  }

  private static bool RenameHandle(SafeFileHandle handle, string destExtendedPath)
  {
    if (handle == null || handle.IsInvalid || string.IsNullOrEmpty(destExtendedPath))
    {
      return false;
    }
    byte[] nameBytes = Encoding.Unicode.GetBytes(destExtendedPath);
    int hdr = (IntPtr.Size == 8) ? 20 : 12;
    byte[] buf = new byte[hdr + nameBytes.Length + 2];
    buf[0] = 0;
    int lenOff = (IntPtr.Size == 8) ? 16 : 8;
    BitConverter.GetBytes((uint)nameBytes.Length).CopyTo(buf, lenOff);
    Array.Copy(nameBytes, 0, buf, hdr, nameBytes.Length);
    GCHandle pin = GCHandle.Alloc(buf, GCHandleType.Pinned);
    try
    {
      return SetFileInfoRawByHandle(handle, 3, pin.AddrOfPinnedObject(), (uint)buf.Length);
    }
    finally
    {
      pin.Free();
    }
  }

  private static byte[] TryVerifyAndCapturePendingContent(SafeFileHandle handle, long expectedSize, string expectedSha256)
  {
    if (handle == null || handle.IsInvalid || expectedSize < 0 || expectedSize > 64L * 1024L * 1024L || string.IsNullOrEmpty(expectedSha256))
    {
      return null;
    }
    long newPos;
    if (!SeekFileHandleEx(handle, 0L, out newPos, 0u))
    {
      return null;
    }
    using (MemoryStream ms = new MemoryStream())
    {
      byte[] buf = new byte[65536];
      long total = 0;
      while (true)
      {
        uint bytesRead = 0;
        if (!ReadFile(handle, buf, (uint)buf.Length, out bytesRead, IntPtr.Zero))
        {
          return null;
        }
        if (bytesRead == 0)
        {
          break;
        }
        total += bytesRead;
        if (total > expectedSize)
        {
          return null;
        }
        ms.Write(buf, 0, (int)bytesRead);
      }
      if (total != expectedSize)
      {
        return null;
      }
      byte[] rawBytes = ms.ToArray();
      using (System.Security.Cryptography.SHA256 sha = System.Security.Cryptography.SHA256.Create())
      {
        byte[] hash = sha.ComputeHash(rawBytes);
        string actualSha = BitConverter.ToString(hash).Replace("-", "").ToLowerInvariant();
        if (!string.Equals(actualSha, expectedSha256, StringComparison.OrdinalIgnoreCase))
        {
          return null;
        }
      }
      long resetPos;
      SeekFileHandleEx(handle, 0L, out resetPos, 0u);
      return rawBytes;
    }
  }

  private static bool TryRestorePendingFile(string dirPath, string leafName, byte[] content)
  {
    if (string.IsNullOrEmpty(dirPath) || string.IsNullOrEmpty(leafName) || content == null)
    {
      return false;
    }
    string baseDir = dirPath.StartsWith("\\\\?\\", StringComparison.Ordinal) ? dirPath : ToExtendedPath(dirPath);
    if (!baseDir.EndsWith("\\", StringComparison.Ordinal))
    {
      baseDir = baseDir + "\\";
    }
    string destPath = baseDir + leafName;
    string tempPath = baseDir + ".jsll-pending-restore-" + Guid.NewGuid().ToString("N");
    SafeFileHandle tmpHandle = CreateFileW(
      tempPath,
      0x40000000u | FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES | DELETE | SYNCHRONIZE,
      FILE_SHARE_NONE,
      IntPtr.Zero,
      1u,
      0x00000080u,
      IntPtr.Zero
    );
    if (tmpHandle.IsInvalid)
    {
      return false;
    }
    using (tmpHandle)
    {
      int offset = 0;
      while (offset < content.Length)
      {
        int chunkLen = Math.Min(65536, content.Length - offset);
        byte[] chunk = (offset == 0 && chunkLen == content.Length) ? content : new byte[chunkLen];
        if (chunk != content)
        {
          Array.Copy(content, offset, chunk, 0, chunkLen);
        }
        uint written = 0;
        if (!WriteFileRawBytes(tmpHandle, chunk, (uint)chunkLen, out written, IntPtr.Zero) || written == 0)
        {
          ClearReadOnlyAndDeleteHandle(tmpHandle, false);
          return false;
        }
        offset += (int)written;
      }
      if (offset != content.Length || !FlushFileBuffers(tmpHandle) || !RenameHandle(tmpHandle, destPath))
      {
        ClearReadOnlyAndDeleteHandle(tmpHandle, false);
        return false;
      }
      return true;
    }
  }

  private static string ToExtendedPath(string path)
  {
    if (string.IsNullOrEmpty(path)) return path;
    if (path.StartsWith("\\\\?\\", StringComparison.Ordinal)) return path;
    if (path.StartsWith("\\\\", StringComparison.Ordinal))
    {
      return "\\\\?\\UNC\\" + path.Substring(2);
    }
    if (path.Length >= 3 && char.IsLetter(path[0]) && path[1] == ':' && path[2] == '\\')
    {
      return "\\\\?\\" + path;
    }
    return path;
  }

  private static string NormalizeFinalPath(string raw)
  {
    if (string.IsNullOrEmpty(raw)) return string.Empty;
    string p = raw;
    if (p.Length >= 8 && p.StartsWith("\\\\?\\UNC\\", StringComparison.OrdinalIgnoreCase))
    {
      p = "\\\\" + p.Substring(8);
    }
    else if (p.Length >= 6 && p.StartsWith("\\\\?\\", StringComparison.Ordinal) && char.IsLetter(p[4]) && p[5] == ':')
    {
      p = p.Substring(4);
    }
    if (p.Length > 3)
    {
      p = p.TrimEnd('\\');
    }
    return p;
  }

  private static bool ToggleCurrentUserDenyRule(string extendedDirPath, FileSystemRights rights, bool add)
  {
    string normalPath = NormalizeFinalPath(extendedDirPath);
    if (string.IsNullOrEmpty(normalPath))
    {
      return false;
    }
    try
    {
      IdentityReference user = WindowsIdentity.GetCurrent().User;
      if (user == null)
      {
        return false;
      }
      FileSystemAccessRule rule = new FileSystemAccessRule(
        user,
        rights,
        InheritanceFlags.None,
        PropagationFlags.None,
        AccessControlType.Deny
      );
      DirectorySecurity sec = Directory.GetAccessControl(normalPath);
      if (add)
      {
        sec.AddAccessRule(rule);
      }
      else
      {
        sec.RemoveAccessRuleSpecific(rule);
      }
      Directory.SetAccessControl(normalPath, sec);
      return true;
    }
    catch
    {
      return false;
    }
  }

  private static string ReadFinalPath(SafeFileHandle handle)
  {
    StringBuilder sb = new StringBuilder(512);
    uint len = GetFinalPathNameByHandleW(handle, sb, (uint)sb.Capacity, 0u);
    if (len == 0u) return string.Empty;
    if (len >= (uint)sb.Capacity)
    {
      sb = new StringBuilder((int)len + 2);
      len = GetFinalPathNameByHandleW(handle, sb, (uint)sb.Capacity, 0u);
      if (len == 0u || len >= (uint)sb.Capacity) return string.Empty;
    }
    return NormalizeFinalPath(sb.ToString(0, (int)len));
  }

  private static bool IsExactFinalPathUnderRoot(string actualFinalPath, string rootFinalPath, string relPosix)
  {
    if (string.IsNullOrEmpty(actualFinalPath) || string.IsNullOrEmpty(rootFinalPath) || string.IsNullOrEmpty(relPosix))
    {
      return false;
    }
    string combined = Path.Combine(rootFinalPath, relPosix.Replace('/', Path.DirectorySeparatorChar));
    string expected = NormalizeFinalPath(combined);
    return string.Equals(actualFinalPath, expected, StringComparison.OrdinalIgnoreCase);
  }

  private static bool VerifyFileHandleContent(SafeFileHandle h, long expectedSize, string expectedSha256)
  {
    byte[] buf = new byte[65536];
    long totalRead = 0;
    bool readOk = true;
    string actualSha256;
    using (SHA256 sha = SHA256.Create())
    {
      while (true)
      {
        uint bytesRead = 0u;
        if (!ReadFile(h, buf, (uint)buf.Length, out bytesRead, IntPtr.Zero))
        {
          readOk = false;
          break;
        }
        if (bytesRead == 0u)
        {
          break;
        }
        totalRead += (long)bytesRead;
        sha.TransformBlock(buf, 0, (int)bytesRead, null, 0);
      }
      sha.TransformFinalBlock(Array.Empty<byte>(), 0, 0);
      StringBuilder hex = new StringBuilder(64);
      byte[] hash = sha.Hash;
      if (hash != null)
      {
        for (int i = 0; i < hash.Length; i++)
        {
          hex.Append(hash[i].ToString("x2", CultureInfo.InvariantCulture));
        }
      }
      actualSha256 = hex.ToString();
    }
    return readOk && totalRead == expectedSize && string.Equals(actualSha256, expectedSha256, StringComparison.OrdinalIgnoreCase);
  }

  private static bool IdentityMatches(BY_HANDLE_FILE_INFORMATION info, string expectedDev, string expectedIno)
  {
    string actualDev = info.VolumeSerialNumber.ToString(CultureInfo.InvariantCulture);
    ulong fileIndex = ((ulong)info.FileIndexHigh << 32) | (ulong)info.FileIndexLow;
    string actualIno = fileIndex.ToString(CultureInfo.InvariantCulture);
    return string.Equals(actualDev, expectedDev, StringComparison.Ordinal) &&
           string.Equals(actualIno, expectedIno, StringComparison.Ordinal);
  }

  private static bool HasTargetAncestorReparse(string targetDir)
  {
    try
    {
      DirectoryInfo cur = new DirectoryInfo(targetDir);
      while (cur != null)
      {
        string checkPath = cur.FullName;
        SafeFileHandle h = CreateFileW(
          ToExtendedPath(checkPath),
          FILE_READ_ATTRIBUTES | SYNCHRONIZE,
          FILE_SHARE_ALL,
          IntPtr.Zero,
          OPEN_EXISTING,
          FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
          IntPtr.Zero
        );
        if (h.IsInvalid)
        {
          return true;
        }
        using (h)
        {
          BY_HANDLE_FILE_INFORMATION info;
          if (!GetFileInformationByHandle(h, out info))
          {
            return true;
          }
          if ((info.FileAttributes & ATTR_REPARSE_POINT) != 0u)
          {
            return true;
          }
          if ((info.FileAttributes & ATTR_DIRECTORY) == 0u)
          {
            return true;
          }
        }
        cur = cur.Parent;
      }
      return false;
    }
    catch
    {
      return true;
    }
  }

  private static bool HasRelativeParentReparse(string targetDir, string relPosix)
  {
    string[] parts = relPosix.Split('/');
    if (parts.Length <= 1) return false;
    string cursor = targetDir;
    for (int i = 0; i < parts.Length - 1; i++)
    {
      cursor = Path.Combine(cursor, parts[i]);
      SafeFileHandle h = CreateFileW(
        ToExtendedPath(cursor),
        FILE_READ_ATTRIBUTES | SYNCHRONIZE,
        FILE_SHARE_ALL,
        IntPtr.Zero,
        OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
        IntPtr.Zero
      );
      if (h.IsInvalid)
      {
        return true;
      }
      using (h)
      {
        BY_HANDLE_FILE_INFORMATION info;
        if (!GetFileInformationByHandle(h, out info))
        {
          return true;
        }
        if ((info.FileAttributes & ATTR_REPARSE_POINT) != 0u || (info.FileAttributes & ATTR_DIRECTORY) == 0u)
        {
          return true;
        }
      }
    }
    return false;
  }

  private static bool ClearReadOnlyAndDeleteHandle(SafeFileHandle handle, bool isDir)
  {
    BY_HANDLE_FILE_INFORMATION info;
    if (!GetFileInformationByHandle(handle, out info))
    {
      return false;
    }
    if ((info.FileAttributes & ATTR_READONLY) != 0u)
    {
      uint newAttrs = info.FileAttributes & (~ATTR_READONLY);
      if (newAttrs == 0u) newAttrs = ATTR_NORMAL;
      FILE_BASIC_INFO basic = new FILE_BASIC_INFO();
      basic.FileAttributes = newAttrs;
      uint basicSize = (uint)Marshal.SizeOf(typeof(FILE_BASIC_INFO));
      if (!SetFileBasicInfoByHandle(handle, 0, ref basic, basicSize))
      {
        int roErr = Marshal.GetLastWin32Error();
        if (!isDir || roErr != ERROR_ACCESS_DENIED)
        {
          return false;
        }
      }
    }
    FILE_DISPOSITION_INFO disp = new FILE_DISPOSITION_INFO();
    disp.DeleteFile = true;
    uint dispSize = (uint)Marshal.SizeOf(typeof(FILE_DISPOSITION_INFO));
    return SetFileDispositionInfoByHandle(handle, 4, ref disp, dispSize);
  }

  private static string VerifyAndDeleteFileExclusive(
    string targetDir,
    string rootFinalPath,
    string relPosix,
    long expectedSize,
    string expectedSha256,
    string expectedDev,
    string expectedIno
  )
  {
    if (!string.IsNullOrEmpty(relPosix) && HasRelativeParentReparse(targetDir, relPosix))
    {
      return "preserved";
    }
    string fullPath = string.IsNullOrEmpty(relPosix)
      ? targetDir
      : Path.Combine(targetDir, relPosix.Replace('/', Path.DirectorySeparatorChar));
    SafeFileHandle h = CreateFileW(
      ToExtendedPath(fullPath),
      FILE_READ_DATA | FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES | DELETE | SYNCHRONIZE,
      FILE_SHARE_NONE,
      IntPtr.Zero,
      OPEN_EXISTING,
      FILE_FLAG_OPEN_REPARSE_POINT,
      IntPtr.Zero
    );
    if (h.IsInvalid)
    {
      int err = Marshal.GetLastWin32Error();
      return (err == ERROR_FILE_NOT_FOUND || err == ERROR_PATH_NOT_FOUND) ? "missing" : "preserved";
    }
    using (h)
    {
      BY_HANDLE_FILE_INFORMATION info;
      if (!GetFileInformationByHandle(h, out info))
      {
        return "preserved";
      }
      if ((info.FileAttributes & ATTR_REPARSE_POINT) != 0u || (info.FileAttributes & ATTR_DIRECTORY) != 0u)
      {
        return "preserved";
      }
      if (!IdentityMatches(info, expectedDev, expectedIno))
      {
        return "preserved";
      }
      string finalPath = ReadFinalPath(h);
      if (!IsExactFinalPathUnderRoot(finalPath, rootFinalPath, relPosix))
      {
        return "preserved";
      }

      if (!VerifyFileHandleContent(h, expectedSize, expectedSha256))
      {
        return "preserved";
      }
      return ClearReadOnlyAndDeleteHandle(h, false) ? "deleted" : "preserved";
    }
  }

  private static string VerifyAndDeleteEmptyDirExclusive(
    string targetDir,
    string rootFinalPath,
    string relPosix,
    string expectedDev,
    string expectedIno
  )
  {
    if (HasRelativeParentReparse(targetDir, relPosix))
    {
      return "preserved";
    }
    string fullPath = Path.Combine(targetDir, relPosix.Replace('/', Path.DirectorySeparatorChar));
    SafeFileHandle h = CreateFileW(
      ToExtendedPath(fullPath),
      FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES | DELETE | SYNCHRONIZE,
      FILE_SHARE_NONE,
      IntPtr.Zero,
      OPEN_EXISTING,
      FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
      IntPtr.Zero
    );
    if (h.IsInvalid)
    {
      int err = Marshal.GetLastWin32Error();
      return (err == ERROR_FILE_NOT_FOUND || err == ERROR_PATH_NOT_FOUND) ? "missing" : "preserved";
    }
    using (h)
    {
      BY_HANDLE_FILE_INFORMATION info;
      if (!GetFileInformationByHandle(h, out info))
      {
        return "preserved";
      }
      if ((info.FileAttributes & ATTR_REPARSE_POINT) != 0u || (info.FileAttributes & ATTR_DIRECTORY) == 0u)
      {
        return "preserved";
      }
      if (!IdentityMatches(info, expectedDev, expectedIno))
      {
        return "preserved";
      }
      string finalPath = ReadFinalPath(h);
      if (!IsExactFinalPathUnderRoot(finalPath, rootFinalPath, relPosix))
      {
        return "preserved";
      }
      return ClearReadOnlyAndDeleteHandle(h, true) ? "deleted" : "preserved";
    }
  }

  public static JsllS06RollbackOutcome Execute(
    string targetDir,
    string rootDev,
    string rootIno,
    bool restoreEmptyShell,
    string pendingRelName,
    long pendingSize,
    string pendingSha256,
    string pendingDev,
    string pendingIno,
    string[] fileRelPaths,
    long[] fileSizes,
    string[] fileSha256s,
    string[] fileDevs,
    string[] fileInos,
    string[] dirRelPaths,
    string[] dirDevs,
    string[] dirInos,
    string testPostQuarantineFault
  )
  {
    JsllS06RollbackOutcome outcome = new JsllS06RollbackOutcome();
    string rootFinalPath = string.Empty;
    bool quarantineDeleted = false;

    SafeFileHandle rootPin = CreateFileW(
      ToExtendedPath(targetDir),
      FILE_READ_ATTRIBUTES | SYNCHRONIZE,
      FILE_SHARE_READ_WRITE,
      IntPtr.Zero,
      OPEN_EXISTING,
      FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
      IntPtr.Zero
    );
    if (rootPin.IsInvalid)
    {
      int err = Marshal.GetLastWin32Error();
      outcome.Status = (err == ERROR_FILE_NOT_FOUND || err == ERROR_PATH_NOT_FOUND)
        ? "missing"
        : "root_identity_mismatch";
      outcome.PreservedAny = true;
      return outcome;
    }
    using (rootPin)
    {
      BY_HANDLE_FILE_INFORMATION rootInfo;
      if (!GetFileInformationByHandle(rootPin, out rootInfo))
      {
        outcome.Status = "root_identity_mismatch";
        outcome.PreservedAny = true;
        return outcome;
      }
      if ((rootInfo.FileAttributes & ATTR_REPARSE_POINT) != 0u ||
          (rootInfo.FileAttributes & ATTR_DIRECTORY) == 0u ||
          !IdentityMatches(rootInfo, rootDev, rootIno) ||
          HasTargetAncestorReparse(targetDir))
      {
        outcome.Status = "root_identity_mismatch";
        outcome.PreservedAny = true;
        return outcome;
      }
      rootFinalPath = ReadFinalPath(rootPin);
      if (string.IsNullOrEmpty(rootFinalPath))
      {
        outcome.Status = "root_identity_mismatch";
        outcome.PreservedAny = true;
        return outcome;
      }

      string pendingFullPath = Path.Combine(targetDir, pendingRelName);
      SafeFileHandle pendingHandle = CreateFileW(
        ToExtendedPath(pendingFullPath),
        FILE_READ_DATA | FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES | DELETE | SYNCHRONIZE,
        FILE_SHARE_NONE,
        IntPtr.Zero,
        OPEN_EXISTING,
        FILE_FLAG_OPEN_REPARSE_POINT,
        IntPtr.Zero
      );
      if (pendingHandle.IsInvalid)
      {
        int err = Marshal.GetLastWin32Error();
        if (err == ERROR_FILE_NOT_FOUND || err == ERROR_PATH_NOT_FOUND)
        {
          outcome.Status = "pending_missing";
          outcome.PendingStatus = "missing";
        }
        else
        {
          outcome.Status = "pending_identity_mismatch";
          outcome.PendingStatus = "preserved";
        }
        outcome.PreservedAny = true;
        return outcome;
      }

      byte[] verifiedPendingBytes = null;
      string pendingExactLeaf = "";
      using (pendingHandle)
      {
        BY_HANDLE_FILE_INFORMATION pendingInfo;
        string pendingFinalPath = ReadFinalPath(pendingHandle);
        pendingExactLeaf = GetExtendedLeafName(pendingFinalPath);
        if (!GetFileInformationByHandle(pendingHandle, out pendingInfo) ||
            (pendingInfo.FileAttributes & ATTR_REPARSE_POINT) != 0u ||
            (pendingInfo.FileAttributes & ATTR_DIRECTORY) != 0u ||
            !IdentityMatches(pendingInfo, pendingDev, pendingIno) ||
            !IsExactFinalPathUnderRoot(pendingFinalPath, rootFinalPath, pendingRelName) ||
            string.IsNullOrEmpty(pendingExactLeaf))
        {
          outcome.Status = "pending_identity_mismatch";
          outcome.PendingStatus = "preserved";
          outcome.PreservedAny = true;
          return outcome;
        }
        verifiedPendingBytes = TryVerifyAndCapturePendingContent(pendingHandle, pendingSize, pendingSha256);
        if (verifiedPendingBytes == null)
        {
          outcome.Status = "pending_identity_mismatch";
          outcome.PendingStatus = "preserved";
          outcome.PreservedAny = true;
          return outcome;
        }

        int fileCount = fileRelPaths != null ? fileRelPaths.Length : 0;
        for (int i = 0; i < fileCount; i++)
        {
          string res = VerifyAndDeleteFileExclusive(
            targetDir,
            rootFinalPath,
            fileRelPaths[i],
            fileSizes[i],
            fileSha256s[i],
            fileDevs[i],
            fileInos[i]
          );
          if (res == "deleted") outcome.FilesDeleted++;
          else if (res == "missing") outcome.FilesMissing++;
          else
          {
            outcome.FilesPreserved++;
            outcome.PreservedAny = true;
          }
        }

        int dirCount = dirRelPaths != null ? dirRelPaths.Length : 0;
        for (int i = 0; i < dirCount; i++)
        {
          string res = VerifyAndDeleteEmptyDirExclusive(
            targetDir,
            rootFinalPath,
            dirRelPaths[i],
            dirDevs[i],
            dirInos[i]
          );
          if (res == "deleted") outcome.DirsDeleted++;
          else if (res == "missing") outcome.DirsMissing++;
          else
          {
            outcome.DirsPreserved++;
            outcome.PreservedAny = true;
          }
        }

        if (!outcome.PreservedAny && HasNonPendingRootEntries(rootFinalPath, pendingExactLeaf))
        {
          outcome.PreservedAny = true;
        }

        if (outcome.PreservedAny)
        {
          outcome.PendingStatus = "retained_incomplete";
        }
      }

      if (!outcome.PreservedAny)
      {
        rootPin.Dispose();
        string parentDir = GetExtendedParentDir(rootFinalPath);
        bool quarantineReady = false;
        if (!string.IsNullOrEmpty(parentDir))
        {
          string qPrefix = parentDir.EndsWith("\\", StringComparison.Ordinal) ? parentDir : parentDir + "\\";
          string quarantineDest = qPrefix + ".jsll-mig-cleanup-" + Guid.NewGuid().ToString("N");
          SafeFileHandle rootOp = CreateFileW(
            ToExtendedPath(targetDir),
            FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES | DELETE | SYNCHRONIZE,
            FILE_SHARE_READ_WRITE,
            IntPtr.Zero,
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
            IntPtr.Zero
          );
          if (!rootOp.IsInvalid)
          {
            using (rootOp)
            {
              BY_HANDLE_FILE_INFORMATION rootOpInfo;
              if (GetFileInformationByHandle(rootOp, out rootOpInfo) &&
                  (rootOpInfo.FileAttributes & ATTR_REPARSE_POINT) == 0u &&
                  (rootOpInfo.FileAttributes & ATTR_DIRECTORY) != 0u &&
                  IdentityMatches(rootOpInfo, rootDev, rootIno) &&
                  string.Equals(ReadFinalPath(rootOp), rootFinalPath, StringComparison.Ordinal) &&
                  RenameHandle(rootOp, quarantineDest))
              {
                quarantineReady = true;
                string quarantineFinalPath = ReadFinalPath(rootOp);
                if (string.IsNullOrEmpty(quarantineFinalPath))
                {
                  outcome.PendingStatus = "retained_incomplete";
                  outcome.PreservedAny = true;
                }
                else
                {
                  string qBase = quarantineFinalPath.EndsWith("\\", StringComparison.Ordinal) ? quarantineFinalPath : quarantineFinalPath + "\\";
                  string quarantinedPendingPath = qBase + pendingExactLeaf;
                  if (testPostQuarantineFault == "delete_pending_before_phase2_open")
                  {
                    SafeFileHandle faultPending = CreateFileW(
                      quarantinedPendingPath,
                      FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES | DELETE | SYNCHRONIZE,
                      FILE_SHARE_NONE,
                      IntPtr.Zero,
                      OPEN_EXISTING,
                      FILE_FLAG_OPEN_REPARSE_POINT,
                      IntPtr.Zero
                    );
                    if (!faultPending.IsInvalid)
                    {
                      using (faultPending)
                      {
                        ClearReadOnlyAndDeleteHandle(faultPending, false);
                      }
                    }
                  }
                  SafeFileHandle pendingHandle2 = CreateFileW(
                    quarantinedPendingPath,
                    FILE_READ_DATA | FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES | DELETE | SYNCHRONIZE,
                    FILE_SHARE_NONE,
                    IntPtr.Zero,
                    OPEN_EXISTING,
                    FILE_FLAG_OPEN_REPARSE_POINT,
                    IntPtr.Zero
                  );
                  bool pending2OpenFailed = pendingHandle2.IsInvalid;
                  int pending2OpenErr = pending2OpenFailed ? Marshal.GetLastWin32Error() : 0;
                  bool readyToDelete = false;
                  bool pending2IdentityMismatch = false;
                  byte[] verifiedPendingBytes2 = null;
                  if (!pending2OpenFailed)
                  {
                    using (pendingHandle2)
                    {
                      BY_HANDLE_FILE_INFORMATION pendingInfo2;
                      if (!GetFileInformationByHandle(pendingHandle2, out pendingInfo2) ||
                          (pendingInfo2.FileAttributes & ATTR_REPARSE_POINT) != 0u ||
                          (pendingInfo2.FileAttributes & ATTR_DIRECTORY) != 0u ||
                          !IdentityMatches(pendingInfo2, pendingDev, pendingIno) ||
                          !IsExactFinalPathUnderRoot(ReadFinalPath(pendingHandle2), quarantineFinalPath, pendingExactLeaf))
                      {
                        pending2IdentityMismatch = true;
                      }
                      else
                      {
                        verifiedPendingBytes2 = TryVerifyAndCapturePendingContent(pendingHandle2, pendingSize, pendingSha256);
                        if (verifiedPendingBytes2 == null)
                        {
                          pending2IdentityMismatch = true;
                        }
                        else if (!HasNonPendingRootEntries(quarantineFinalPath, pendingExactLeaf) &&
                                 ClearReadOnlyAndDeleteHandle(pendingHandle2, false))
                        {
                          readyToDelete = true;
                        }
                      }
                    }
                  }
                  byte[] restoreBytes = verifiedPendingBytes2 != null ? verifiedPendingBytes2 : verifiedPendingBytes;
                  if (pending2OpenFailed)
                  {
                    if (pending2OpenErr == ERROR_FILE_NOT_FOUND || pending2OpenErr == ERROR_PATH_NOT_FOUND)
                    {
                      TryRestorePendingFile(quarantineFinalPath, pendingExactLeaf, restoreBytes);
                    }
                    outcome.PendingStatus = "retained_incomplete";
                    outcome.PreservedAny = true;
                  }
                  else if (pending2IdentityMismatch)
                  {
                    outcome.Status = "pending_identity_mismatch";
                    outcome.PendingStatus = "preserved";
                    outcome.PreservedAny = true;
                    return outcome;
                  }
                  else if (!readyToDelete)
                  {
                    outcome.PendingStatus = "retained_incomplete";
                    outcome.PreservedAny = true;
                  }
                  else
                  {
                    if (testPostQuarantineFault == "drop_residue_and_block_restore_after_delete")
                    {
                      TryRestorePendingFile(quarantineFinalPath, "post-delete-race.txt", Encoding.UTF8.GetBytes("raced-user-data"));
                      CreateDirectoryW(quarantinedPendingPath, IntPtr.Zero);
                    }
                    if (HasAnyRootEntry(quarantineFinalPath))
                    {
                      TryRestorePendingFile(quarantineFinalPath, pendingExactLeaf, restoreBytes);
                      outcome.PendingStatus = "retained_incomplete";
                      outcome.PreservedAny = true;
                    }
                    else
                    {
                      bool deniedRestore = false;
                      if (testPostQuarantineFault == "race_before_kernel_delete_and_deny_restore")
                      {
                        TryRestorePendingFile(quarantineFinalPath, "kernel-delete-race.txt", Encoding.UTF8.GetBytes("kernel-delete-raced"));
                        deniedRestore = ToggleCurrentUserDenyRule(quarantineFinalPath, FileSystemRights.CreateFiles, true);
                      }
                      try
                      {
                        if (ClearReadOnlyAndDeleteHandle(rootOp, true))
                        {
                          quarantineDeleted = true;
                          outcome.PendingStatus = "deleted";
                          outcome.RootDeleted = true;
                        }
                        else
                        {
                          TryRestorePendingFile(quarantineFinalPath, pendingExactLeaf, restoreBytes);
                          outcome.PendingStatus = "retained_incomplete";
                          outcome.PreservedAny = true;
                        }
                      }
                      finally
                      {
                        if (deniedRestore)
                        {
                          ToggleCurrentUserDenyRule(quarantineFinalPath, FileSystemRights.CreateFiles, false);
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }
        if (!quarantineReady)
        {
          outcome.PendingStatus = "retained_incomplete";
          outcome.PreservedAny = true;
        }
      }
    }

    if (quarantineDeleted && restoreEmptyShell)
    {
      bool deniedParent = false;
      string parentDirForShell = GetExtendedParentDir(rootFinalPath);
      if (testPostQuarantineFault == "deny_parent_for_shell_recreate" && !string.IsNullOrEmpty(parentDirForShell))
      {
        deniedParent = ToggleCurrentUserDenyRule(parentDirForShell, FileSystemRights.CreateDirectories, true);
      }
      try
      {
        if (CreateDirectoryW(rootFinalPath, IntPtr.Zero))
        {
          outcome.ShellRecreated = true;
        }
        else
        {
          outcome.ShellRecreateError = Marshal.GetLastWin32Error();
          if (outcome.ShellRecreateError != ERROR_ALREADY_EXISTS)
          {
            outcome.PreservedAny = true;
          }
        }
      }
      finally
      {
        if (deniedParent)
        {
          ToggleCurrentUserDenyRule(parentDirForShell, FileSystemRights.CreateDirectories, false);
        }
      }
    }

    outcome.Status = "completed";
    return outcome;
  }

  public static string DeleteSwitchedPendingHandle(
    string baseDir,
    string expectedDirDev,
    string expectedDirIno,
    string pendingFileName,
    long expectedPendSize,
    string expectedPendSha256,
    string expectedPendDev,
    string expectedPendIno,
    string quarantinePrefix
  )
  {
    if (string.IsNullOrEmpty(baseDir) || string.IsNullOrEmpty(pendingFileName))
    {
      return "invalid_args";
    }
    string[] preParts = baseDir.Split(new char[] { '\\', '/' }, StringSplitOptions.RemoveEmptyEntries);
    foreach (string part in preParts)
    {
      if (part.StartsWith(quarantinePrefix, StringComparison.OrdinalIgnoreCase))
      {
        return "target_in_quarantine";
      }
    }
    if (HasTargetAncestorReparse(baseDir))
    {
      return "ancestor_reparse_point";
    }
    SafeFileHandle hDir = CreateFileW(
      ToExtendedPath(baseDir),
      FILE_READ_ATTRIBUTES | SYNCHRONIZE,
      FILE_SHARE_READ_WRITE,
      IntPtr.Zero,
      OPEN_EXISTING,
      FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
      IntPtr.Zero
    );
    if (hDir.IsInvalid)
    {
      int err = Marshal.GetLastWin32Error();
      hDir.Dispose();
      return (err == ERROR_FILE_NOT_FOUND || err == ERROR_PATH_NOT_FOUND) ? "root_missing" : ("root_open_failed:" + err);
    }
    using (hDir)
    {
      BY_HANDLE_FILE_INFORMATION dirInfo;
      if (!GetFileInformationByHandle(hDir, out dirInfo) ||
          (dirInfo.FileAttributes & ATTR_REPARSE_POINT) != 0u ||
          (dirInfo.FileAttributes & ATTR_DIRECTORY) == 0u ||
          !IdentityMatches(dirInfo, expectedDirDev, expectedDirIno))
      {
        return "root_identity_mismatch";
      }
      string dirFinal = ReadFinalPath(hDir);
      if (string.IsNullOrEmpty(dirFinal))
      {
        return "root_final_path_empty";
      }
      string[] finalParts = dirFinal.Split(new char[] { '\\', '/' }, StringSplitOptions.RemoveEmptyEntries);
      foreach (string part in finalParts)
      {
        if (part.StartsWith(quarantinePrefix, StringComparison.OrdinalIgnoreCase))
        {
          return "root_final_in_quarantine";
        }
      }
      string pendPath = Path.Combine(dirFinal, pendingFileName);
      SafeFileHandle hPend = CreateFileW(
        ToExtendedPath(pendPath),
        FILE_READ_DATA | FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES | DELETE | SYNCHRONIZE,
        FILE_SHARE_NONE,
        IntPtr.Zero,
        OPEN_EXISTING,
        FILE_FLAG_OPEN_REPARSE_POINT,
        IntPtr.Zero
      );
      if (hPend.IsInvalid)
      {
        int pErr = Marshal.GetLastWin32Error();
        hPend.Dispose();
        return "pending_open_failed:" + pErr;
      }
      using (hPend)
      {
        BY_HANDLE_FILE_INFORMATION pendInfo;
        if (!GetFileInformationByHandle(hPend, out pendInfo) ||
            (pendInfo.FileAttributes & ATTR_REPARSE_POINT) != 0u ||
            (pendInfo.FileAttributes & ATTR_DIRECTORY) != 0u ||
            pendInfo.NumberOfLinks != 1u ||
            !IdentityMatches(pendInfo, expectedPendDev, expectedPendIno))
        {
          return "pending_identity_mismatch";
        }
        string pendFinal = ReadFinalPath(hPend);
        if (!IsExactFinalPathUnderRoot(pendFinal, dirFinal, pendingFileName))
        {
          return "pending_final_escaped";
        }
        if (!VerifyFileHandleContent(hPend, expectedPendSize, expectedPendSha256))
        {
          return "pending_sha256_mismatch";
        }
        BY_HANDLE_FILE_INFORMATION reDirInfo;
        if (!GetFileInformationByHandle(hDir, out reDirInfo) ||
            (reDirInfo.FileAttributes & ATTR_REPARSE_POINT) != 0u ||
            (reDirInfo.FileAttributes & ATTR_DIRECTORY) == 0u ||
            !IdentityMatches(reDirInfo, expectedDirDev, expectedDirIno) ||
            !string.Equals(ReadFinalPath(hDir), dirFinal, StringComparison.OrdinalIgnoreCase))
        {
          return "root_identity_mismatch_before_delete";
        }
        if (!ClearReadOnlyAndDeleteHandle(hPend, false))
        {
          return "pending_delete_failed:" + Marshal.GetLastWin32Error();
        }
      }
      BY_HANDLE_FILE_INFORMATION postDirInfo;
      if (!GetFileInformationByHandle(hDir, out postDirInfo) ||
          (postDirInfo.FileAttributes & ATTR_REPARSE_POINT) != 0u ||
          (postDirInfo.FileAttributes & ATTR_DIRECTORY) == 0u ||
          !IdentityMatches(postDirInfo, expectedDirDev, expectedDirIno))
      {
        return "root_identity_mismatch_after_delete";
      }
      return "deleted";
    }
  }
}
`;

interface Win32RollbackResult {
  Status: string;
  PreservedAny: boolean;
  FilesDeleted: number;
  FilesMissing: number;
  FilesPreserved: number;
  DirsDeleted: number;
  DirsMissing: number;
  DirsPreserved: number;
  PendingStatus: string;
  RootDeleted: boolean;
  ShellRecreated: boolean;
  ShellRecreateError: number;
}

type TestPostQuarantineFault =
  | 'delete_pending_before_phase2_open'
  | 'drop_residue_and_block_restore_after_delete'
  | 'race_before_kernel_delete_and_deny_restore'
  | 'deny_parent_for_shell_recreate';

function executeWin32HandleBoundRollback(plan: {
  targetDir: string;
  targetDirIdentity: KernelObjectIdentity;
  restoreEmptyShell: boolean;
  pendingFileName: string;
  pendingExpected: { size: number; sha256: string; dev: string; ino: string };
  files: MigrationPendingFileEntry[];
  directories: MigrationPendingDirEntry[];
  testPostQuarantineFault?: TestPostQuarantineFault | '';
}): Win32RollbackResult {
  const planB64 = Buffer.from(JSON.stringify(plan), 'utf8').toString('base64');
  const codeB64 = Buffer.from(WIN32_ROLLBACK_GUARD_CSHARP, 'utf8').toString('base64');
  const psScript = [
    "$ErrorActionPreference = 'Stop'",
    '$csB64 = [Console]::In.ReadLine()',
    '$plB64 = [Console]::In.ReadLine()',
    '$cs = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($csB64))',
    '$plan = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($plB64)) | ConvertFrom-Json',
    'if (-not ("JsllS06RollbackGuard" -as [type])) { Add-Type -TypeDefinition $cs }',
    '[string[]]$fRel = @($plan.files | ForEach-Object { [string]$_.relativePath })',
    '[long[]]$fSize = @($plan.files | ForEach-Object { [long]$_.size })',
    '[string[]]$fSha = @($plan.files | ForEach-Object { [string]$_.sha256 })',
    '[string[]]$fDev = @($plan.files | ForEach-Object { [string]$_.dev })',
    '[string[]]$fIno = @($plan.files | ForEach-Object { [string]$_.ino })',
    '[string[]]$dRel = @($plan.directories | ForEach-Object { [string]$_.relativePath })',
    '[string[]]$dDev = @($plan.directories | ForEach-Object { [string]$_.dev })',
    '[string[]]$dIno = @($plan.directories | ForEach-Object { [string]$_.ino })',
    '$fault = if ($null -eq $plan.testPostQuarantineFault) { "" } else { [string]$plan.testPostQuarantineFault }',
    '$res = [JsllS06RollbackGuard]::Execute([string]$plan.targetDir, [string]$plan.targetDirIdentity.dev, [string]$plan.targetDirIdentity.ino, [bool]$plan.restoreEmptyShell, [string]$plan.pendingFileName, [long]$plan.pendingExpected.size, [string]$plan.pendingExpected.sha256, [string]$plan.pendingExpected.dev, [string]$plan.pendingExpected.ino, $fRel, $fSize, $fSha, $fDev, $fIno, $dRel, $dDev, $dIno, $fault)',
    '$res | ConvertTo-Json -Compress',
  ].join('\n');

  const proc = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
    {
      encoding: 'utf8',
      input: `${codeB64}\n${planB64}\n`,
      windowsHide: true,
      timeout: 30_000,
    },
  );
  if (proc.error || proc.status !== 0) {
    throw new Error(
      proc.error?.message || proc.stderr?.trim() || `PowerShell exited with ${proc.status}`,
    );
  }
  const lastLine = String(proc.stdout ?? '')
    .trim()
    .split(/\r?\n/)
    .pop();
  if (!lastLine) {
    throw new Error('Win32 句柄回滚未返回状态结果');
  }
  return JSON.parse(lastLine) as Win32RollbackResult;
}

export const WIN32_TARGET_SEAL_CSHARP = `
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using Microsoft.Win32.SafeHandles;

public static class JsllS06TargetSealGuard {
  private const uint FILE_LIST_DIRECTORY = 0x00000001u;
  private const uint FILE_READ_DATA = 0x00000001u;
  private const uint FILE_WRITE_DATA = 0x00000002u;
  private const uint FILE_READ_ATTRIBUTES = 0x00000080u;
  private const uint FILE_WRITE_ATTRIBUTES = 0x00000100u;
  private const uint DELETE = 0x00010000u;
  private const uint SYNCHRONIZE = 0x00100000u;
  private const uint FILE_SHARE_READ = 0x00000001u;
  private const uint FILE_SHARE_WRITE = 0x00000002u;
  private const uint FILE_SHARE_DELETE = 0x00000004u;
  private const uint CREATE_NEW = 1u;
  private const uint OPEN_EXISTING = 3u;
  private const uint FILE_FLAG_BACKUP_SEMANTICS = 0x02000000u;
  private const uint FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000u;
  private const uint ATTR_READONLY = 0x00000001u;
  private const uint ATTR_DIRECTORY = 0x00000010u;
  private const uint ATTR_NORMAL = 0x00000080u;
  private const uint ATTR_REPARSE_POINT = 0x00000400u;
  private const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000u;
  private const uint STILL_ACTIVE = 259u;
  private const int ERROR_FILE_NOT_FOUND = 2;
  private const int ERROR_PATH_NOT_FOUND = 3;
  private const int ERROR_ACCESS_DENIED = 5;

  [StructLayout(LayoutKind.Sequential)]
  private struct BY_HANDLE_FILE_INFORMATION {
    public uint FileAttributes;
    public uint CreationTimeLow;
    public uint CreationTimeHigh;
    public uint LastAccessTimeLow;
    public uint LastAccessTimeHigh;
    public uint LastWriteTimeLow;
    public uint LastWriteTimeHigh;
    public uint VolumeSerialNumber;
    public uint FileSizeHigh;
    public uint FileSizeLow;
    public uint NumberOfLinks;
    public uint FileIndexHigh;
    public uint FileIndexLow;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct FILE_BASIC_INFO {
    public long CreationTime;
    public long LastAccessTime;
    public long LastWriteTime;
    public long ChangeTime;
    public uint FileAttributes;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct FILE_DISPOSITION_INFO {
    [MarshalAs(UnmanagedType.U1)]
    public bool DeleteFile;
  }

  [DllImport("kernel32.dll", EntryPoint = "CreateFileW", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern SafeFileHandle CreateFileW(
    string lpFileName,
    uint dwDesiredAccess,
    uint dwShareMode,
    IntPtr lpSecurityAttributes,
    uint dwCreationDisposition,
    uint dwFlagsAndAttributes,
    IntPtr hTemplateFile);

  [DllImport("kernel32.dll", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool GetFileInformationByHandle(SafeFileHandle hFile, out BY_HANDLE_FILE_INFORMATION lpFileInformation);

  [DllImport("kernel32.dll", EntryPoint = "GetFinalPathNameByHandleW", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern uint GetFinalPathNameByHandleW(SafeFileHandle hFile, StringBuilder lpszFilePath, uint cchFilePath, uint dwFlags);

  [DllImport("kernel32.dll", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool WriteFile(SafeFileHandle hFile, byte[] lpBuffer, uint nNumberOfBytesToWrite, out uint lpNumberOfBytesWritten, IntPtr lpOverlapped);

  [DllImport("kernel32.dll", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool ReadFile(SafeFileHandle hFile, byte[] lpBuffer, uint nNumberOfBytesToRead, out uint lpNumberOfBytesRead, IntPtr lpOverlapped);

  [DllImport("kernel32.dll", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool FlushFileBuffers(SafeFileHandle hFile);

  [DllImport("kernel32.dll", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool SetFilePointerEx(SafeFileHandle hFile, long liDistanceToMove, out long lpNewFilePointer, uint dwMoveMethod);

  [DllImport("kernel32.dll", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool SetEndOfFile(SafeFileHandle hFile);

  [DllImport("kernel32.dll", EntryPoint = "SetFileInformationByHandle", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool SetFileBasicInfoByHandle(SafeFileHandle hFile, int fileInformationClass, ref FILE_BASIC_INFO lpFileInformation, uint dwBufferSize);

  [DllImport("kernel32.dll", EntryPoint = "SetFileInformationByHandle", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool SetFileDispositionInfoByHandle(SafeFileHandle hFile, int fileInformationClass, ref FILE_DISPOSITION_INFO lpFileInformation, uint dwBufferSize);

  [DllImport("kernel32.dll", EntryPoint = "SetFileInformationByHandle", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool SetFileInfoRawByHandle(SafeFileHandle hFile, int fileInformationClass, IntPtr lpFileInformation, uint dwBufferSize);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern IntPtr OpenProcess(uint dwDesiredAccess, [MarshalAs(UnmanagedType.Bool)] bool bInheritHandle, uint dwProcessId);

  [DllImport("kernel32.dll", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

  [DllImport("kernel32.dll", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool CloseHandle(IntPtr hObject);

  private static bool IsPidAlive(int pid) {
    if (pid <= 0) return false;
    IntPtr hProc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, (uint)pid);
    if (hProc == IntPtr.Zero) {
      return Marshal.GetLastWin32Error() == ERROR_ACCESS_DENIED;
    }
    try {
      uint code = 0u;
      if (!GetExitCodeProcess(hProc, out code)) return true;
      return code == STILL_ACTIVE;
    } finally {
      CloseHandle(hProc);
    }
  }

  private static string StripTrailingBackslashExceptDriveRoot(string p) {
    if (p.Length > 3 && p.EndsWith("\\\\", StringComparison.Ordinal)) {
      return p.TrimEnd('\\\\');
    }
    return p;
  }

  private static string ToExtendedPath(string p) {
    if (p.StartsWith("\\\\\\\\?\\\\", StringComparison.Ordinal)) return p;
    if (p.StartsWith("\\\\\\\\", StringComparison.Ordinal)) return "\\\\\\\\?\\\\UNC\\\\" + p.Substring(2);
    return "\\\\\\\\?\\\\" + p;
  }

  private static string NormalizeFinalPath(string raw) {
    if (raw.StartsWith("\\\\\\\\?\\\\UNC\\\\", StringComparison.OrdinalIgnoreCase)) {
      throw new Exception("UNC_NOT_SUPPORTED");
    }
    if (raw.StartsWith("\\\\\\\\?\\\\", StringComparison.Ordinal)) {
      return StripTrailingBackslashExceptDriveRoot(raw.Substring(4));
    }
    return StripTrailingBackslashExceptDriveRoot(raw);
  }

  private static string GetFinalPath(SafeFileHandle h) {
    var sb = new StringBuilder(32768);
    uint len = GetFinalPathNameByHandleW(h, sb, (uint)sb.Capacity, 0u);
    if (len == 0) throw new Exception("GetFinalPath failed: win32=" + Marshal.GetLastWin32Error());
    if (len >= sb.Capacity) {
      sb = new StringBuilder((int)len + 8);
      len = GetFinalPathNameByHandleW(h, sb, (uint)sb.Capacity, 0u);
      if (len == 0 || len >= sb.Capacity) throw new Exception("GetFinalPath buf failed");
    }
    return NormalizeFinalPath(sb.ToString(0, (int)len));
  }

  private static bool HasQuarantineSegment(string fullPath, string quarantinePrefix) {
    string[] parts = fullPath.Split(new char[] { '\\\\', '/' }, StringSplitOptions.RemoveEmptyEntries);
    foreach (string part in parts) {
      if (part.StartsWith(quarantinePrefix, StringComparison.OrdinalIgnoreCase)) return true;
    }
    return false;
  }

  private static string IdentityDev(BY_HANDLE_FILE_INFORMATION info) {
    return ((ulong)info.VolumeSerialNumber).ToString();
  }

  private static string IdentityIno(BY_HANDLE_FILE_INFORMATION info) {
    return ((((ulong)info.FileIndexHigh) << 32) | (ulong)info.FileIndexLow).ToString();
  }

  private static bool RenameHandle(SafeFileHandle handle, string destExtendedPath, bool replaceIfExists) {
    if (handle == null || handle.IsInvalid || string.IsNullOrEmpty(destExtendedPath)) {
      return false;
    }
    byte[] nameBytes = Encoding.Unicode.GetBytes(destExtendedPath);
    int hdr = (IntPtr.Size == 8) ? 20 : 12;
    byte[] buf = new byte[hdr + nameBytes.Length + 2];
    buf[0] = (byte)(replaceIfExists ? 1 : 0);
    int lenOff = (IntPtr.Size == 8) ? 16 : 8;
    BitConverter.GetBytes((uint)nameBytes.Length).CopyTo(buf, lenOff);
    Array.Copy(nameBytes, 0, buf, hdr, nameBytes.Length);
    GCHandle pin = GCHandle.Alloc(buf, GCHandleType.Pinned);
    try {
      return SetFileInfoRawByHandle(handle, 3, pin.AddrOfPinnedObject(), (uint)buf.Length);
    } finally {
      pin.Free();
    }
  }

  private static void ClearReadOnlyAndDeleteHandle(SafeFileHandle handle) {
    BY_HANDLE_FILE_INFORMATION info;
    if (!GetFileInformationByHandle(handle, out info)) return;
    if ((info.FileAttributes & ATTR_READONLY) != 0u) {
      uint newAttrs = info.FileAttributes & (~ATTR_READONLY);
      if (newAttrs == 0u) newAttrs = ATTR_NORMAL;
      FILE_BASIC_INFO basic = new FILE_BASIC_INFO();
      basic.FileAttributes = newAttrs;
      SetFileBasicInfoByHandle(handle, 0, ref basic, (uint)Marshal.SizeOf(typeof(FILE_BASIC_INFO)));
    }
    FILE_DISPOSITION_INFO disp = new FILE_DISPOSITION_INFO();
    disp.DeleteFile = true;
    SetFileDispositionInfoByHandle(handle, 4, ref disp, (uint)Marshal.SizeOf(typeof(FILE_DISPOSITION_INFO)));
  }

  private static byte[] ReadSmallHandleBytes(SafeFileHandle h) {
    long ignored = 0L;
    SetFilePointerEx(h, 0L, out ignored, 0u);
    using (var ms = new MemoryStream()) {
      byte[] buf = new byte[16384];
      while (true) {
        uint read = 0u;
        if (!ReadFile(h, buf, (uint)buf.Length, out read, IntPtr.Zero)) {
          throw new Exception("read_failed: win32=" + Marshal.GetLastWin32Error());
        }
        if (read == 0u) break;
        ms.Write(buf, 0, (int)read);
        if (ms.Length > 1024 * 1024) {
          throw new Exception("lock_too_large");
        }
      }
      return ms.ToArray();
    }
  }

  private static string ComputeSha256Hex(byte[] data) {
    using (var sha = SHA256.Create()) {
      byte[] hash = sha.ComputeHash(data);
      var sb = new StringBuilder(hash.Length * 2);
      foreach (byte b in hash) sb.Append(b.ToString("x2"));
      return sb.ToString();
    }
  }

  private static string CheckExistingLockAuthorization(
    SafeFileHandle hFile,
    string expectedNonce,
    Func<string, string[]> parseExistingLock,
    out bool isPermanentAlready) {
    isPermanentAlready = false;
    byte[] rawBytes = ReadSmallHandleBytes(hFile);
    if (rawBytes.Length == 0) {
      return "existing_lock_unauthorized";
    }
    string rawText = Encoding.UTF8.GetString(rawBytes);
    string[] parts = parseExistingLock(rawText);
    if (parts == null || parts.Length < 4 || parts[0] != "1") {
      return "existing_lock_unauthorized";
    }
    int exPid = 0;
    if (!int.TryParse(parts[1] ?? "", out exPid) || exPid <= 0) {
      return "existing_lock_unauthorized";
    }
    string exNonce = parts[2] ?? "";
    if (string.IsNullOrEmpty(exNonce)) {
      return "existing_lock_unauthorized";
    }
    if (parts[3] == "1") {
      isPermanentAlready = true;
      return "";
    }
    if (!string.Equals(exNonce, expectedNonce, StringComparison.Ordinal) && IsPidAlive(exPid)) {
      return "existing_lock_live_foreign_pid";
    }
    return "";
  }

  public sealed class SealOutcome {
    public bool Sealed;
    public string Reason = "";
  }

  public static SealOutcome Seal(
    string targetDir,
    string expectedDev,
    string expectedIno,
    string quarantinePrefix,
    string lockFileName,
    string expectedNonce,
    string lockBytesB64,
    string expectedSha256,
    Func<string, string[]> parseExistingLock) {
    var outcome = new SealOutcome();
    if (HasQuarantineSegment(Path.GetFullPath(targetDir), quarantinePrefix)) {
      outcome.Reason = "target_in_quarantine";
      return outcome;
    }
    SafeFileHandle hDir = CreateFileW(
      ToExtendedPath(targetDir),
      FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES | SYNCHRONIZE,
      FILE_SHARE_READ | FILE_SHARE_WRITE,
      IntPtr.Zero,
      OPEN_EXISTING,
      FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
      IntPtr.Zero);
    if (hDir.IsInvalid) {
      int err = Marshal.GetLastWin32Error();
      hDir.Dispose();
      outcome.Reason = (err == ERROR_FILE_NOT_FOUND || err == ERROR_PATH_NOT_FOUND) ? "target_missing" : ("target_open_failed:" + err);
      return outcome;
    }
    SafeFileHandle hTmp = null;
    SafeFileHandle hExisting = null;
    SafeFileHandle hVerify = null;
    bool renamed = false;
    try {
      BY_HANDLE_FILE_INFORMATION tInfo;
      if (!GetFileInformationByHandle(hDir, out tInfo) ||
          (tInfo.FileAttributes & ATTR_REPARSE_POINT) != 0u ||
          (tInfo.FileAttributes & ATTR_DIRECTORY) == 0u ||
          IdentityDev(tInfo) != expectedDev ||
          IdentityIno(tInfo) != expectedIno) {
        outcome.Reason = "target_identity_mismatch";
        return outcome;
      }
      string dirFinal = GetFinalPath(hDir);
      if (HasQuarantineSegment(dirFinal, quarantinePrefix)) {
        outcome.Reason = "target_final_in_quarantine";
        return outcome;
      }

      byte[] data = Convert.FromBase64String(lockBytesB64);
      string lockPath = Path.Combine(dirFinal, lockFileName);
      hExisting = CreateFileW(
        ToExtendedPath(lockPath),
        DELETE | FILE_READ_DATA | FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES | SYNCHRONIZE,
        FILE_SHARE_READ,
        IntPtr.Zero,
        OPEN_EXISTING,
        FILE_FLAG_OPEN_REPARSE_POINT,
        IntPtr.Zero);
      if (hExisting.IsInvalid) {
        int exErr = Marshal.GetLastWin32Error();
        hExisting.Dispose();
        hExisting = null;
        if (exErr == ERROR_ACCESS_DENIED) {
          SafeFileHandle hRo = CreateFileW(
            ToExtendedPath(lockPath),
            FILE_READ_DATA | FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES | SYNCHRONIZE,
            FILE_SHARE_READ,
            IntPtr.Zero,
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
            IntPtr.Zero);
          if (hRo.IsInvalid) {
            int roErr = Marshal.GetLastWin32Error();
            hRo.Dispose();
            outcome.Reason = "existing_lock_stat_failed:" + roErr;
            return outcome;
          }
          string roDev = "";
          string roIno = "";
          bool roPerm = false;
          using (hRo) {
            BY_HANDLE_FILE_INFORMATION roInfo;
            if (!GetFileInformationByHandle(hRo, out roInfo)) {
              outcome.Reason = "existing_lock_stat_failed";
              return outcome;
            }
            if ((roInfo.FileAttributes & ATTR_REPARSE_POINT) != 0u) {
              outcome.Reason = "existing_lock_is_symlink";
              return outcome;
            }
            if ((roInfo.FileAttributes & ATTR_DIRECTORY) != 0u) {
              outcome.Reason = "existing_lock_not_regular_file";
              return outcome;
            }
            if (roInfo.NumberOfLinks != 1u) {
              outcome.Reason = "existing_lock_hardlink";
              return outcome;
            }
            string authErrRo = CheckExistingLockAuthorization(hRo, expectedNonce, parseExistingLock, out roPerm);
            if (!string.IsNullOrEmpty(authErrRo)) {
              outcome.Reason = authErrRo;
              return outcome;
            }
            string roFinal = GetFinalPath(hRo);
            if (HasQuarantineSegment(roFinal, quarantinePrefix) ||
                !string.Equals(StripTrailingBackslashExceptDriveRoot(Path.GetDirectoryName(roFinal) ?? ""), dirFinal, StringComparison.OrdinalIgnoreCase) ||
                !string.Equals(Path.GetFileName(roFinal), lockFileName, StringComparison.OrdinalIgnoreCase)) {
              outcome.Reason = "existing_lock_final_escaped";
              return outcome;
            }
            if (roPerm) {
              BY_HANDLE_FILE_INFORMATION finDirRo;
              if (!GetFileInformationByHandle(hDir, out finDirRo) ||
                  (finDirRo.FileAttributes & ATTR_REPARSE_POINT) != 0u ||
                  (finDirRo.FileAttributes & ATTR_DIRECTORY) == 0u ||
                  IdentityDev(finDirRo) != expectedDev ||
                  IdentityIno(finDirRo) != expectedIno ||
                  !string.Equals(GetFinalPath(hDir), dirFinal, StringComparison.OrdinalIgnoreCase)) {
                outcome.Reason = "post_verify_target_dir_mismatch";
                return outcome;
              }
              outcome.Sealed = true;
              return outcome;
            }
            roDev = IdentityDev(roInfo);
            roIno = IdentityIno(roInfo);
            if ((roInfo.FileAttributes & ATTR_READONLY) != 0u) {
              uint newAttrs = roInfo.FileAttributes & (~ATTR_READONLY);
              if (newAttrs == 0u) newAttrs = ATTR_NORMAL;
              FILE_BASIC_INFO basic = new FILE_BASIC_INFO();
              basic.FileAttributes = newAttrs;
              if (!SetFileBasicInfoByHandle(hRo, 0, ref basic, (uint)Marshal.SizeOf(typeof(FILE_BASIC_INFO)))) {
                outcome.Reason = "existing_lock_clear_readonly_failed:" + Marshal.GetLastWin32Error();
                return outcome;
              }
            }
          }
          hExisting = CreateFileW(
            ToExtendedPath(lockPath),
            DELETE | FILE_READ_DATA | FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES | SYNCHRONIZE,
            FILE_SHARE_READ,
            IntPtr.Zero,
            OPEN_EXISTING,
            FILE_FLAG_OPEN_REPARSE_POINT,
            IntPtr.Zero);
          if (hExisting.IsInvalid) {
            int reErr = Marshal.GetLastWin32Error();
            hExisting.Dispose();
            hExisting = null;
            outcome.Reason = "existing_lock_reopen_failed:" + reErr;
            return outcome;
          }
          BY_HANDLE_FILE_INFORMATION reExInfo;
          if (!GetFileInformationByHandle(hExisting, out reExInfo) ||
              IdentityDev(reExInfo) != roDev ||
              IdentityIno(reExInfo) != roIno) {
            outcome.Reason = "existing_lock_swapped_after_ro";
            return outcome;
          }
        } else if (exErr != ERROR_FILE_NOT_FOUND && exErr != ERROR_PATH_NOT_FOUND) {
          outcome.Reason = "existing_lock_stat_failed:" + exErr;
          return outcome;
        }
      }

      string exDev = "";
      string exIno = "";
      if (hExisting != null) {
        BY_HANDLE_FILE_INFORMATION exInfo;
        if (!GetFileInformationByHandle(hExisting, out exInfo)) {
          outcome.Reason = "existing_lock_stat_failed";
          return outcome;
        }
        if ((exInfo.FileAttributes & ATTR_REPARSE_POINT) != 0u) {
          outcome.Reason = "existing_lock_is_symlink";
          return outcome;
        }
        if ((exInfo.FileAttributes & ATTR_DIRECTORY) != 0u) {
          outcome.Reason = "existing_lock_not_regular_file";
          return outcome;
        }
        if (exInfo.NumberOfLinks != 1u) {
          outcome.Reason = "existing_lock_hardlink";
          return outcome;
        }
        string exFinal = GetFinalPath(hExisting);
        if (HasQuarantineSegment(exFinal, quarantinePrefix) ||
            !string.Equals(StripTrailingBackslashExceptDriveRoot(Path.GetDirectoryName(exFinal) ?? ""), dirFinal, StringComparison.OrdinalIgnoreCase) ||
            !string.Equals(Path.GetFileName(exFinal), lockFileName, StringComparison.OrdinalIgnoreCase)) {
          outcome.Reason = "existing_lock_final_escaped";
          return outcome;
        }
        bool isPermanentAlready = false;
        string authErr = CheckExistingLockAuthorization(hExisting, expectedNonce, parseExistingLock, out isPermanentAlready);
        if (!string.IsNullOrEmpty(authErr)) {
          outcome.Reason = authErr;
          return outcome;
        }
        if (isPermanentAlready) {
          BY_HANDLE_FILE_INFORMATION finExDir;
          if (!GetFileInformationByHandle(hDir, out finExDir) ||
              (finExDir.FileAttributes & ATTR_REPARSE_POINT) != 0u ||
              (finExDir.FileAttributes & ATTR_DIRECTORY) == 0u ||
              IdentityDev(finExDir) != expectedDev ||
              IdentityIno(finExDir) != expectedIno ||
              !string.Equals(GetFinalPath(hDir), dirFinal, StringComparison.OrdinalIgnoreCase)) {
            outcome.Reason = "post_verify_target_dir_mismatch";
            return outcome;
          }
          outcome.Sealed = true;
          return outcome;
        }
        exDev = IdentityDev(exInfo);
        exIno = IdentityIno(exInfo);
      }

      string tmpName = lockFileName + ".seal-" + Guid.NewGuid().ToString("N").Substring(0, 12) + ".tmp";
      string tmpPath = Path.Combine(dirFinal, tmpName);
      hTmp = CreateFileW(
        ToExtendedPath(tmpPath),
        DELETE | FILE_READ_DATA | FILE_WRITE_DATA | FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES | SYNCHRONIZE,
        FILE_SHARE_READ,
        IntPtr.Zero,
        CREATE_NEW,
        FILE_FLAG_OPEN_REPARSE_POINT,
        IntPtr.Zero);
      if (hTmp.IsInvalid) {
        int tmpErr = Marshal.GetLastWin32Error();
        hTmp.Dispose();
        hTmp = null;
        outcome.Reason = "temp_lock_open_failed:" + tmpErr;
        return outcome;
      }
      BY_HANDLE_FILE_INFORMATION tmpInfo;
      if (!GetFileInformationByHandle(hTmp, out tmpInfo) ||
          (tmpInfo.FileAttributes & ATTR_REPARSE_POINT) != 0u ||
          (tmpInfo.FileAttributes & ATTR_DIRECTORY) != 0u ||
          tmpInfo.NumberOfLinks != 1u) {
        outcome.Reason = "temp_lock_invalid";
        return outcome;
      }
      string tmpFinal = GetFinalPath(hTmp);
      if (HasQuarantineSegment(tmpFinal, quarantinePrefix) ||
          !string.Equals(StripTrailingBackslashExceptDriveRoot(Path.GetDirectoryName(tmpFinal) ?? ""), dirFinal, StringComparison.OrdinalIgnoreCase) ||
          !string.Equals(Path.GetFileName(tmpFinal), tmpName, StringComparison.OrdinalIgnoreCase)) {
        outcome.Reason = "temp_lock_final_escaped";
        return outcome;
      }
      string tmpDev = IdentityDev(tmpInfo);
      string tmpIno = IdentityIno(tmpInfo);

      int offset = 0;
      while (offset < data.Length) {
        int chunkLen = Math.Min(65536, data.Length - offset);
        byte[] chunk = (offset == 0 && chunkLen == data.Length) ? data : new byte[chunkLen];
        if (chunk != data) Array.Copy(data, offset, chunk, 0, chunkLen);
        uint written = 0u;
        if (!WriteFile(hTmp, chunk, (uint)chunkLen, out written, IntPtr.Zero) || written == 0u) {
          outcome.Reason = "temp_lock_write_failed:" + Marshal.GetLastWin32Error();
          return outcome;
        }
        offset += (int)written;
      }
      if (!FlushFileBuffers(hTmp)) {
        outcome.Reason = "temp_lock_flush_failed:" + Marshal.GetLastWin32Error();
        return outcome;
      }
      if (!string.Equals(ComputeSha256Hex(ReadSmallHandleBytes(hTmp)), expectedSha256, StringComparison.OrdinalIgnoreCase)) {
        outcome.Reason = "temp_lock_sha256_mismatch";
        return outcome;
      }

      BY_HANDLE_FILE_INFORMATION reInfo;
      if (!GetFileInformationByHandle(hDir, out reInfo) ||
          (reInfo.FileAttributes & ATTR_REPARSE_POINT) != 0u ||
          (reInfo.FileAttributes & ATTR_DIRECTORY) == 0u ||
          IdentityDev(reInfo) != expectedDev ||
          IdentityIno(reInfo) != expectedIno ||
          !string.Equals(GetFinalPath(hDir), dirFinal, StringComparison.OrdinalIgnoreCase)) {
        outcome.Reason = "target_identity_changed_before_rename";
        return outcome;
      }

      bool backedUp = false;
      if (hExisting != null) {
        BY_HANDLE_FILE_INFORMATION preSwapEx;
        if (!GetFileInformationByHandle(hExisting, out preSwapEx) ||
            IdentityDev(preSwapEx) != exDev ||
            IdentityIno(preSwapEx) != exIno ||
            preSwapEx.NumberOfLinks != 1u ||
            !string.Equals(GetFinalPath(hExisting), lockPath, StringComparison.OrdinalIgnoreCase)) {
          outcome.Reason = "existing_lock_swapped_before_backup";
          return outcome;
        }
        string backupPath = Path.Combine(dirFinal, lockFileName + ".old-" + Guid.NewGuid().ToString("N").Substring(0, 12) + ".tmp");
        if (!RenameHandle(hExisting, ToExtendedPath(backupPath), false)) {
          outcome.Reason = "existing_lock_backup_failed:" + Marshal.GetLastWin32Error();
          return outcome;
        }
        backedUp = true;
      }

      if (!RenameHandle(hTmp, ToExtendedPath(lockPath), false)) {
        int renErr = Marshal.GetLastWin32Error();
        if (backedUp && hExisting != null) {
          try { RenameHandle(hExisting, ToExtendedPath(lockPath), false); } catch { }
        }
        outcome.Reason = "rename_lock_failed:" + renErr;
        return outcome;
      }
      renamed = true;
      string renamedFinal = GetFinalPath(hTmp);
      if (HasQuarantineSegment(renamedFinal, quarantinePrefix) ||
          !string.Equals(StripTrailingBackslashExceptDriveRoot(Path.GetDirectoryName(renamedFinal) ?? ""), dirFinal, StringComparison.OrdinalIgnoreCase) ||
          !string.Equals(Path.GetFileName(renamedFinal), lockFileName, StringComparison.OrdinalIgnoreCase)) {
        outcome.Reason = "renamed_lock_final_escaped";
        return outcome;
      }
      BY_HANDLE_FILE_INFORMATION postTmpInfo;
      if (!GetFileInformationByHandle(hTmp, out postTmpInfo) ||
          (postTmpInfo.FileAttributes & ATTR_REPARSE_POINT) != 0u ||
          (postTmpInfo.FileAttributes & ATTR_DIRECTORY) != 0u ||
          postTmpInfo.NumberOfLinks != 1u ||
          IdentityDev(postTmpInfo) != tmpDev ||
          IdentityIno(postTmpInfo) != tmpIno) {
        outcome.Reason = "post_verify_identity_mismatch";
        return outcome;
      }

      hVerify = CreateFileW(
        ToExtendedPath(lockPath),
        FILE_READ_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        IntPtr.Zero,
        OPEN_EXISTING,
        FILE_FLAG_OPEN_REPARSE_POINT,
        IntPtr.Zero);
      if (hVerify.IsInvalid) {
        int verErr = Marshal.GetLastWin32Error();
        hVerify.Dispose();
        hVerify = null;
        outcome.Reason = "post_verify_open_failed:" + verErr;
        return outcome;
      }
      BY_HANDLE_FILE_INFORMATION vInfo;
      if (!GetFileInformationByHandle(hVerify, out vInfo) ||
          (vInfo.FileAttributes & ATTR_REPARSE_POINT) != 0u ||
          (vInfo.FileAttributes & ATTR_DIRECTORY) != 0u ||
          vInfo.NumberOfLinks != 1u ||
          IdentityDev(vInfo) != tmpDev ||
          IdentityIno(vInfo) != tmpIno) {
        outcome.Reason = "post_verify_identity_mismatch";
        return outcome;
      }
      string vFinal = GetFinalPath(hVerify);
      if (!string.Equals(StripTrailingBackslashExceptDriveRoot(Path.GetDirectoryName(vFinal) ?? ""), dirFinal, StringComparison.OrdinalIgnoreCase) ||
          !string.Equals(Path.GetFileName(vFinal), lockFileName, StringComparison.OrdinalIgnoreCase)) {
        outcome.Reason = "post_verify_final_escaped";
        return outcome;
      }
      if (!string.Equals(ComputeSha256Hex(ReadSmallHandleBytes(hVerify)), expectedSha256, StringComparison.OrdinalIgnoreCase)) {
        outcome.Reason = "post_verify_sha256_mismatch";
        return outcome;
      }
      BY_HANDLE_FILE_INFORMATION finDirInfo;
      if (!GetFileInformationByHandle(hDir, out finDirInfo) ||
          (finDirInfo.FileAttributes & ATTR_REPARSE_POINT) != 0u ||
          (finDirInfo.FileAttributes & ATTR_DIRECTORY) == 0u ||
          IdentityDev(finDirInfo) != expectedDev ||
          IdentityIno(finDirInfo) != expectedIno ||
          !string.Equals(GetFinalPath(hDir), dirFinal, StringComparison.OrdinalIgnoreCase)) {
        outcome.Reason = "post_verify_target_dir_mismatch";
        return outcome;
      }
      if (backedUp && hExisting != null) {
        try { ClearReadOnlyAndDeleteHandle(hExisting); } catch { }
      }
      outcome.Sealed = true;
      return outcome;
    } catch (Exception ex) {
      outcome.Reason = ex.Message;
      return outcome;
    } finally {
      if (hVerify != null) {
        try { hVerify.Dispose(); } catch { }
      }
      if (hExisting != null) {
        try { hExisting.Dispose(); } catch { }
      }
      if (hTmp != null) {
        if (!renamed) {
          try { ClearReadOnlyAndDeleteHandle(hTmp); } catch { }
        }
        try { hTmp.Dispose(); } catch { }
      }
      hDir.Dispose();
    }
  }
}
`;

export const POSIX_TARGET_SEAL_PY = [
  'import base64, errno, fcntl, hashlib, json, os, stat, sys, tempfile',
  'plan = json.loads(sys.stdin.read())',
  'target_dir = plan["targetDir"]',
  'exp_dev = plan["expectedDev"]',
  'exp_ino = plan["expectedIno"]',
  'q_prefix = plan["quarantinePrefix"]',
  'lock_name = plan["lockFileName"]',
  'exp_nonce = plan.get("expectedNonce", "")',
  'lock_bytes = base64.b64decode(plan["lockBytesB64"])',
  'exp_sha = plan["expectedSha256"].lower()',
  'def has_q(p):',
  '  return any(seg.startswith(q_prefix) for seg in p.split("/") if seg)',
  'def read_all_fd(fd):',
  '  os.lseek(fd, 0, os.SEEK_SET)',
  '  chunks = []',
  '  total = 0',
  '  while True:',
  '    c = os.read(fd, 16384)',
  '    if not c: break',
  '    total += len(c)',
  '    if total > 1048576: raise RuntimeError("lock_too_large")',
  '    chunks.append(c)',
  '  return b"".join(chunks)',
  'def check_existing_auth(raw_bytes):',
  '  try: obj = json.loads(raw_bytes.decode("utf-8"))',
  '  except Exception: return "existing_lock_unauthorized", False',
  '  if not isinstance(obj, dict): return "existing_lock_unauthorized", False',
  '  pid = obj.get("pid")',
  '  nonce = obj.get("nonce")',
  '  acq = obj.get("acquiredAt")',
  '  if not isinstance(pid, int) or isinstance(pid, bool) or pid <= 0 or not isinstance(nonce, str) or not nonce or not isinstance(acq, str) or not acq:',
  '    return "existing_lock_unauthorized", False',
  '  if obj.get("permanentReadOnly") is True:',
  '    return "", True',
  '  if exp_nonce and nonce == exp_nonce:',
  '    return "", False',
  '  alive = False',
  '  try:',
  '    os.kill(pid, 0)',
  '    alive = True',
  '  except OSError as ke:',
  '    alive = (ke.errno == errno.EPERM)',
  '  if alive: return "existing_lock_live_foreign_pid", False',
  '  return "", False',
  'def verify_target_chain(chain, target_fd, cur_path, real_target, pst):',
  '  for fd, pfd, seg_name, cdev, cino, direct_p in chain:',
  '    fst = os.fstat(fd)',
  '    if not stat.S_ISDIR(fst.st_mode) or fst.st_dev != cdev or fst.st_ino != cino:',
  '      return False',
  '    lst = os.lstat(seg_name, dir_fd=pfd) if (seg_name is not None and pfd is not None) else os.lstat(direct_p)',
  '    if stat.S_ISLNK(lst.st_mode) or not stat.S_ISDIR(lst.st_mode) or lst.st_dev != cdev or lst.st_ino != cino:',
  '      return False',
  '  post_f = os.fstat(target_fd)',
  '  post_real = os.path.realpath(cur_path)',
  '  post_lst = os.lstat(real_target)',
  '  if (not stat.S_ISDIR(post_f.st_mode) or has_q(post_real) or post_real != real_target or',
  '      str(post_f.st_dev) != exp_dev or str(post_f.st_ino) != exp_ino or',
  '      stat.S_ISLNK(post_lst.st_mode) or not stat.S_ISDIR(post_lst.st_mode) or',
  '      post_lst.st_dev != pst.st_dev or post_lst.st_ino != pst.st_ino):',
  '    return False',
  '  return True',
  'open_fds = []',
  'chain = []',
  'old_fd = -1',
  'tmp_fd = -1',
  'target_fd = -1',
  'tmp_name = ""',
  'published = False',
  'try:',
  '  tmp_real = os.path.realpath(tempfile.gettempdir())',
  '  cur_fd = os.open("/", os.O_RDONLY | os.O_DIRECTORY)',
  '  open_fds.append(cur_fd)',
  '  rst = os.fstat(cur_fd)',
  '  chain.append((cur_fd, None, None, rst.st_dev, rst.st_ino, "/"))',
  '  cur_path = "/"',
  '  parts = [p for p in os.path.abspath(target_dir).split("/") if p]',
  '  for idx, seg in enumerate(parts):',
  '    if not seg or seg in (".", "..") or seg.startswith(q_prefix):',
  '      print(json.dumps({"sealed": False, "reason": "bad_target_segment"}))',
  '      sys.exit(0)',
  '    seg_path = "/" + seg if cur_path == "/" else cur_path + "/" + seg',
  '    try:',
  '      fd = os.open(seg, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=cur_fd)',
  '      sst = os.fstat(fd)',
  '      open_fds.append(fd)',
  '      chain.append((fd, cur_fd, seg, sst.st_dev, sst.st_ino, seg_path))',
  '      cur_fd = fd',
  '      cur_path = seg_path',
  '    except OSError as e:',
  '      if idx == 0 and e.errno in (errno.ELOOP, errno.ENOTDIR):',
  '        st_l = os.lstat(seg, dir_fd=cur_fd)',
  '        if stat.S_ISLNK(st_l.st_mode):',
  '          real_seg = os.path.realpath(seg_path)',
  '          if not has_q(real_seg) and (tmp_real == real_seg or tmp_real.startswith(real_seg.rstrip("/") + "/")):',
  '            fd = os.open(real_seg, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)',
  '            sst = os.fstat(fd)',
  '            open_fds.append(fd)',
  '            chain.append((fd, None, None, sst.st_dev, sst.st_ino, real_seg))',
  '            cur_fd = fd',
  '            cur_path = real_seg',
  '            continue',
  '      print(json.dumps({"sealed": False, "reason": "target_open_failed:" + str(e)}))',
  '      sys.exit(0)',
  '  target_fd = cur_fd',
  '  pst = os.fstat(target_fd)',
  '  real_target = os.path.realpath(cur_path)',
  '  if not stat.S_ISDIR(pst.st_mode) or has_q(real_target) or str(pst.st_dev) != exp_dev or str(pst.st_ino) != exp_ino:',
  '    print(json.dumps({"sealed": False, "reason": "target_identity_mismatch"}))',
  '    sys.exit(0)',
  '  cur_lst = os.lstat(real_target)',
  '  if stat.S_ISLNK(cur_lst.st_mode) or not stat.S_ISDIR(cur_lst.st_mode) or cur_lst.st_dev != pst.st_dev or cur_lst.st_ino != pst.st_ino:',
  '    print(json.dumps({"sealed": False, "reason": "target_identity_mismatch"}))',
  '    sys.exit(0)',
  '  old_dev = -1',
  '  old_ino = -1',
  '  try:',
  '    old_fd = os.open(lock_name, os.O_RDWR | os.O_NOFOLLOW, dir_fd=target_fd)',
  '  except OSError as le:',
  '    if le.errno == errno.ENOENT:',
  '      old_fd = -1',
  '    elif le.errno == errno.EACCES:',
  '      ro_fd = os.open(lock_name, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=target_fd)',
  '      try:',
  '        ro_st = os.fstat(ro_fd)',
  '        if not stat.S_ISREG(ro_st.st_mode) or ro_st.st_nlink != 1:',
  '          print(json.dumps({"sealed": False, "reason": "existing_lock_not_regular_file"}))',
  '          sys.exit(0)',
  '        ro_err, ro_perm = check_existing_auth(read_all_fd(ro_fd))',
  '        if ro_err:',
  '          print(json.dumps({"sealed": False, "reason": ro_err}))',
  '          sys.exit(0)',
  '        if ro_perm:',
  '          ro_lst = os.lstat(lock_name, dir_fd=target_fd)',
  '          if stat.S_ISLNK(ro_lst.st_mode) or not stat.S_ISREG(ro_lst.st_mode) or ro_lst.st_nlink != 1 or ro_lst.st_dev != ro_st.st_dev or ro_lst.st_ino != ro_st.st_ino:',
  '            print(json.dumps({"sealed": False, "reason": "post_verify_identity_mismatch"}))',
  '          elif not verify_target_chain(chain, target_fd, cur_path, real_target, pst):',
  '            print(json.dumps({"sealed": False, "reason": "post_verify_target_dir_mismatch"}))',
  '          else:',
  '            print(json.dumps({"sealed": True, "reason": ""}))',
  '          sys.exit(0)',
  '        os.fchmod(ro_fd, 0o600)',
  '        ro_dev, ro_ino = ro_st.st_dev, ro_st.st_ino',
  '      finally:',
  '        os.close(ro_fd)',
  '      old_fd = os.open(lock_name, os.O_RDWR | os.O_NOFOLLOW, dir_fd=target_fd)',
  '      re_st = os.fstat(old_fd)',
  '      if not stat.S_ISREG(re_st.st_mode) or re_st.st_nlink != 1 or re_st.st_dev != ro_dev or re_st.st_ino != ro_ino:',
  '        print(json.dumps({"sealed": False, "reason": "existing_lock_swapped_after_ro"}))',
  '        sys.exit(0)',
  '    else:',
  '      print(json.dumps({"sealed": False, "reason": "existing_lock_open_failed:" + str(le)}))',
  '      sys.exit(0)',
  '  if old_fd >= 0:',
  '    fcntl.flock(old_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)',
  '    lst = os.fstat(old_fd)',
  '    if not stat.S_ISREG(lst.st_mode) or lst.st_nlink != 1:',
  '      print(json.dumps({"sealed": False, "reason": "existing_lock_not_regular_file"}))',
  '      sys.exit(0)',
  '    ex_bytes = read_all_fd(old_fd)',
  '    auth_err, already_perm = check_existing_auth(ex_bytes)',
  '    if auth_err:',
  '      print(json.dumps({"sealed": False, "reason": auth_err}))',
  '      sys.exit(0)',
  '    old_dev, old_ino = lst.st_dev, lst.st_ino',
  '    if already_perm:',
  '      l_lst = os.lstat(lock_name, dir_fd=target_fd)',
  '      if (stat.S_ISLNK(l_lst.st_mode) or not stat.S_ISREG(l_lst.st_mode) or l_lst.st_nlink != 1 or',
  '          l_lst.st_dev != old_dev or l_lst.st_ino != old_ino):',
  '        print(json.dumps({"sealed": False, "reason": "post_verify_identity_mismatch"}))',
  '        sys.exit(0)',
  '      if not verify_target_chain(chain, target_fd, cur_path, real_target, pst):',
  '        print(json.dumps({"sealed": False, "reason": "post_verify_target_dir_mismatch"}))',
  '        sys.exit(0)',
  '      print(json.dumps({"sealed": True, "reason": ""}))',
  '      sys.exit(0)',
  '  tmp_name = f"{lock_name}.seal-{os.getpid()}-{os.urandom(4).hex()}.tmp"',
  '  tmp_fd = os.open(tmp_name, os.O_RDWR | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=target_fd)',
  '  fcntl.flock(tmp_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)',
  '  mv = memoryview(lock_bytes)',
  '  sent = 0',
  '  while sent < len(lock_bytes):',
  '    w = os.write(tmp_fd, mv[sent:])',
  '    if w <= 0: raise RuntimeError("short_write")',
  '    sent += w',
  '  os.fsync(tmp_fd)',
  '  if hashlib.sha256(read_all_fd(tmp_fd)).hexdigest().lower() != exp_sha:',
  '    print(json.dumps({"sealed": False, "reason": "temp_lock_sha256_mismatch"}))',
  '    sys.exit(0)',
  '  tmp_st = os.fstat(tmp_fd)',
  '  if not stat.S_ISREG(tmp_st.st_mode) or tmp_st.st_nlink != 1:',
  '    print(json.dumps({"sealed": False, "reason": "temp_lock_invalid"}))',
  '    sys.exit(0)',
  '  if not verify_target_chain(chain, target_fd, cur_path, real_target, pst):',
  '    print(json.dumps({"sealed": False, "reason": "target_dir_changed_before_rename"}))',
  '    sys.exit(0)',
  '  if old_fd >= 0:',
  '    pre_old_lst = os.lstat(lock_name, dir_fd=target_fd)',
  '    if stat.S_ISLNK(pre_old_lst.st_mode) or pre_old_lst.st_dev != old_dev or pre_old_lst.st_ino != old_ino:',
  '      print(json.dumps({"sealed": False, "reason": "existing_lock_swapped_before_rename"}))',
  '      sys.exit(0)',
  '    os.rename(tmp_name, lock_name, src_dir_fd=target_fd, dst_dir_fd=target_fd)',
  '    published = True',
  '  else:',
  '    os.link(tmp_name, lock_name, src_dir_fd=target_fd, dst_dir_fd=target_fd)',
  '    published = True',
  '    try: os.unlink(tmp_name, dir_fd=target_fd)',
  '    except Exception: pass',
  '  os.fsync(target_fd)',
  '  l_lst = os.lstat(lock_name, dir_fd=target_fd)',
  '  v_st = os.fstat(tmp_fd)',
  '  if (stat.S_ISLNK(l_lst.st_mode) or not stat.S_ISREG(v_st.st_mode) or v_st.st_nlink != 1 or',
  '      l_lst.st_dev != tmp_st.st_dev or l_lst.st_ino != tmp_st.st_ino or',
  '      v_st.st_dev != tmp_st.st_dev or v_st.st_ino != tmp_st.st_ino):',
  '    print(json.dumps({"sealed": False, "reason": "post_verify_identity_mismatch"}))',
  '    sys.exit(0)',
  '  if not verify_target_chain(chain, target_fd, cur_path, real_target, pst):',
  '    print(json.dumps({"sealed": False, "reason": "post_verify_target_dir_mismatch"}))',
  '    sys.exit(0)',
  '  print(json.dumps({"sealed": True, "reason": ""}))',
  'except Exception as e:',
  '  print(json.dumps({"sealed": False, "reason": str(e)}))',
  'finally:',
  '  if tmp_name and not published and target_fd >= 0:',
  '    try: os.unlink(tmp_name, dir_fd=target_fd)',
  '    except Exception: pass',
  '  if tmp_fd >= 0:',
  '    try: os.close(tmp_fd)',
  '    except Exception: pass',
  '  if old_fd >= 0:',
  '    try: os.close(old_fd)',
  '    except Exception: pass',
  '  for fd in reversed(open_fds):',
  '    try: os.close(fd)',
  '    except Exception: pass',
].join('\n');

function sealUncommittedTargetPermanentReadOnlyLock(
  targetDir: string,
  expectedTargetIdentity: KernelObjectIdentity,
  expectedNonce: string,
  testPlatformOverride?: NodeJS.Platform,
): { sealed: boolean; reason?: string } {
  const effectiveNonce = expectedNonce || `strict-rollback-seal-${crypto.randomUUID().slice(0, 8)}`;
  const payload = {
    pid: process.pid,
    nonce: effectiveNonce,
    acquiredAt: new Date().toISOString(),
    permanentReadOnly: true,
    targetDataDir: targetDir,
  };
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;
  const lockBytes = Buffer.from(serialized, 'utf8');
  const lockBytesB64 = lockBytes.toString('base64');
  const expectedSha256 = crypto.createHash('sha256').update(lockBytes).digest('hex');
  const isTestEnv = process.env.VITEST === 'true' || process.env.NODE_ENV === 'test';
  const effectivePlatform: NodeJS.Platform = isTestEnv
    ? (testPlatformOverride ?? process.platform)
    : process.platform;

  try {
    if (effectivePlatform === 'win32') {
      const planObj = {
        targetDir,
        expectedDev: expectedTargetIdentity.dev,
        expectedIno: expectedTargetIdentity.ino,
        quarantinePrefix: MIGRATION_CLEANUP_QUARANTINE_PREFIX,
        lockFileName: MIGRATION_LOCK_FILE_NAME,
        expectedNonce: effectiveNonce,
        lockBytesB64,
        expectedSha256,
      };
      const csB64 = Buffer.from(WIN32_TARGET_SEAL_CSHARP, 'utf8').toString('base64');
      const planB64 = Buffer.from(JSON.stringify(planObj), 'utf8').toString('base64');
      const psScript = [
        "$ErrorActionPreference = 'Stop'",
        '$csB64 = [Console]::In.ReadLine()',
        '$plB64 = [Console]::In.ReadLine()',
        '$cs = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($csB64))',
        '$plan = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($plB64)) | ConvertFrom-Json',
        'if (-not ("JsllS06TargetSealGuard" -as [type])) { Add-Type -TypeDefinition $cs -Language CSharp }',
        '$parseExisting = [Func[string, string[]]]{ param([string]$raw) try { $o = $raw | ConvertFrom-Json; if ($o -isnot [System.Management.Automation.PSCustomObject]) { return [string[]]@("0","","","") }; $pidVal = $o.pid; if (-not (($pidVal -is [int] -or $pidVal -is [long]) -and $pidVal -gt 0)) { return [string[]]@("0","","","") }; if (-not (($o.nonce -is [string]) -and $o.nonce.Length -gt 0) -or -not (($o.acquiredAt -is [string]) -and $o.acquiredAt.Length -gt 0)) { return [string[]]@("0","","","") }; $perm = if (($o.permanentReadOnly -is [bool]) -and $o.permanentReadOnly -eq $true) { "1" } else { "0" }; return [string[]]@("1", [string]$pidVal, [string]$o.nonce, $perm) } catch { return [string[]]@("0","","","") } }',
        '$res = [JsllS06TargetSealGuard]::Seal([string]$plan.targetDir, [string]$plan.expectedDev, [string]$plan.expectedIno, [string]$plan.quarantinePrefix, [string]$plan.lockFileName, [string]$plan.expectedNonce, [string]$plan.lockBytesB64, [string]$plan.expectedSha256, $parseExisting)',
        '$res | ConvertTo-Json -Compress',
      ].join('\n');
      const proc = spawnSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
        {
          encoding: 'utf8',
          input: `${csB64}\n${planB64}\n`,
          windowsHide: true,
          timeout: 20_000,
        },
      );
      if (proc.error || proc.status !== 0) {
        return {
          sealed: false,
          reason:
            proc.error?.message || proc.stderr?.trim() || `win32_seal_ps_exit_${proc.status}`,
        };
      }
      const lastLine = String(proc.stdout ?? '')
        .trim()
        .split(/\r?\n/)
        .pop();
      if (!lastLine) {
        return { sealed: false, reason: 'win32_seal_empty_output' };
      }
      const parsed = JSON.parse(lastLine) as { Sealed?: boolean; Reason?: string };
      if (parsed.Sealed !== true) {
        return { sealed: false, reason: parsed.Reason || 'win32_seal_failed' };
      }
    } else {
      const pyRes = spawnSync('python3', ['-c', POSIX_TARGET_SEAL_PY], {
        input: JSON.stringify({
          targetDir,
          expectedDev: expectedTargetIdentity.dev,
          expectedIno: expectedTargetIdentity.ino,
          quarantinePrefix: MIGRATION_CLEANUP_QUARANTINE_PREFIX,
          lockFileName: MIGRATION_LOCK_FILE_NAME,
          expectedNonce: effectiveNonce,
          lockBytesB64,
          expectedSha256,
        }),
        encoding: 'utf8',
        timeout: 15_000,
      });
      if (pyRes.error || pyRes.status !== 0) {
        return {
          sealed: false,
          reason:
            pyRes.error?.message || pyRes.stderr?.trim() || `posix_seal_exit_${pyRes.status}`,
        };
      }
      const parsedPy = JSON.parse(String(pyRes.stdout ?? '').trim()) as {
        sealed?: boolean;
        reason?: string;
      };
      if (parsedPy.sealed !== true) {
        return { sealed: false, reason: parsedPy.reason || 'posix_seal_failed' };
      }
    }

    return { sealed: true };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return {
      sealed: false,
      reason: code || (err instanceof Error ? err.message : 'seal_write_failed'),
    };
  }
}

function throwStrictImmediateMismatch(
  targetDir: string,
  expectedTargetIdentity: KernelObjectIdentity,
  expectedNonce: string,
  message: string,
  testPlatformOverride?: NodeJS.Platform,
): never {
  let sealRes: { sealed: boolean; reason?: string };
  try {
    sealRes = sealUncommittedTargetPermanentReadOnlyLock(
      targetDir,
      expectedTargetIdentity,
      expectedNonce,
      testPlatformOverride,
    );
  } catch {
    sealRes = { sealed: false, reason: 'seal_exception' };
  }
  if (!sealRes.sealed) {
    const sealErr = storageIsolationError(
      `${message} [TARGET_PERMANENT_SEAL_FAILED:${sealRes.reason ?? 'unknown'}]`,
    );
    (sealErr as { targetSealFailed?: boolean }).targetSealFailed = true;
    throw sealErr;
  }
  throw storageIsolationError(message);
}

export function rollbackOwnedMigrationTargetByPendingManifest(options: {
  sourceDataDir: string;
  targetDataDir: string;
  expectedNonce: string;
  localConfigPath?: string;
  fallbackTargetPreExisted?: boolean;
  onAfterPendingAuthorizedBeforeExecute?: () => void;
  testPostQuarantineFault?: TestPostQuarantineFault;
  testPlatformOverride?: NodeJS.Platform;
  strictImmediateRollback?: {
    expectedTargetIdentity: KernelObjectIdentity;
  };
}): void {
  if (!options.expectedNonce) {
    return;
  }
  const canonicalTarget = resolveCanonicalPath(options.targetDataDir);
  const canonicalSource = resolveCanonicalPath(options.sourceDataDir);
  if (canonicalTarget === canonicalSource) {
    return;
  }

  // 配置已切换至目标目录或无法核实配置时，绝不回滚目标副本
  if (typeof options.localConfigPath === 'string' && options.localConfigPath.trim().length > 0) {
    try {
      const currentCfg = readLocalConfigDataDir(options.localConfigPath);
      if (currentCfg && resolveCanonicalPath(currentCfg) === canonicalTarget) {
        return;
      }
    } catch {
      return;
    }
  }

  let targetStat: fs.BigIntStats;
  try {
    targetStat = fs.lstatSync(canonicalTarget, { bigint: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') {
      return;
    }
    throw storageIsolationError(
      `无法检查未提交迁移目标目录状态（${canonicalTarget}）：${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const strictTargetInPlace = Boolean(
    options.strictImmediateRollback &&
      !targetStat.isSymbolicLink() &&
      targetStat.isDirectory() &&
      targetStat.dev.toString() === options.strictImmediateRollback.expectedTargetIdentity.dev &&
      targetStat.ino.toString() === options.strictImmediateRollback.expectedTargetIdentity.ino,
  );
  if (targetStat.isSymbolicLink() || !targetStat.isDirectory()) {
    return;
  }

  const isTestEnv = process.env.VITEST === 'true' || process.env.NODE_ENV === 'test';
  const effectiveTestFault: TestPostQuarantineFault | '' = isTestEnv
    ? (options.testPostQuarantineFault ?? '')
    : '';
  const effectivePlatform: NodeJS.Platform = isTestEnv
    ? (options.testPlatformOverride ?? process.platform)
    : process.platform;

  // S06：通过单句柄原子读取校验 .migration.pending 严格 v2，将授权载荷与标快快照一并绑定给执行层，
  // 禁止随后按路径重读标记，且部分回滚保留任何文件或目录时继续保留 .migration.pending 拒写状态。
  const pendingCheck = inspectMigrationPendingMarker(canonicalTarget);
  if (pendingCheck.status === 'committed') {
    return;
  }
  if (pendingCheck.status !== 'valid') {
    if (strictTargetInPlace) {
      throwStrictImmediateMismatch(
        canonicalTarget,
        options.strictImmediateRollback!.expectedTargetIdentity,
        options.expectedNonce,
        `未提交迁移目标目录（${canonicalTarget}）的 ${MIGRATION_PENDING_FILE_NAME} 缺失或校验失败（status=${pendingCheck.status}），即时回滚拒绝静默放过`,
        effectivePlatform,
      );
    }
    return;
  }
  const pending = pendingCheck.payload;
  if (
    pending.migrationNonce !== options.expectedNonce ||
    resolveCanonicalPath(pending.sourceDataDir) !== canonicalSource ||
    resolveCanonicalPath(pending.targetDataDir) !== canonicalTarget
  ) {
    if (strictTargetInPlace) {
      throwStrictImmediateMismatch(
        canonicalTarget,
        options.strictImmediateRollback!.expectedTargetIdentity,
        options.expectedNonce,
        `未提交迁移目标目录（${canonicalTarget}）的 ${MIGRATION_PENDING_FILE_NAME} 元数据与本次迁移不匹配，即时回滚拒绝静默放过`,
        effectivePlatform,
      );
    }
    return;
  }

  if (
    targetStat.dev.toString() !== pending.targetDirIdentity.dev ||
    targetStat.ino.toString() !== pending.targetDirIdentity.ino
  ) {
    if (strictTargetInPlace) {
      throwStrictImmediateMismatch(
        canonicalTarget,
        options.strictImmediateRollback!.expectedTargetIdentity,
        options.expectedNonce,
        `未提交迁移目标目录（${canonicalTarget}）内核身份与标记不一致，即时回滚拒绝静默放过`,
        effectivePlatform,
      );
    }
    return;
  }

  options.onAfterPendingAuthorizedBeforeExecute?.();

  const restoreEmptyShell = pending.targetPreExisted || options.fallbackTargetPreExisted === true;
  const sortedDirs = [...pending.directories].sort(
    (a, b) => b.relativePath.split('/').length - a.relativePath.split('/').length,
  );

  try {
    if (effectivePlatform === 'win32') {
      const outcome = executeWin32HandleBoundRollback({
        targetDir: canonicalTarget,
        targetDirIdentity: pending.targetDirIdentity,
        restoreEmptyShell,
        pendingFileName: MIGRATION_PENDING_FILE_NAME,
        pendingExpected: pendingCheck.markerSnapshot,
        files: pending.files,
        directories: sortedDirs,
        testPostQuarantineFault: effectiveTestFault,
      });
      if (
        outcome.Status === 'pending_missing' ||
        outcome.Status === 'pending_identity_mismatch'
      ) {
        if (strictTargetInPlace) {
          throwStrictImmediateMismatch(
            canonicalTarget,
            options.strictImmediateRollback!.expectedTargetIdentity,
            options.expectedNonce,
            `未提交迁移目标目录（${canonicalTarget}）在句柄回滚执行期缺失或篡改了 ${MIGRATION_PENDING_FILE_NAME}（status=${outcome.Status}），即时回滚拒绝静默放过`,
            effectivePlatform,
          );
        }
        return;
      }
      if (
        outcome.Status === 'missing' ||
        outcome.Status === 'root_identity_mismatch'
      ) {
        return;
      }
      if (outcome.PendingStatus === 'retained_incomplete') {
        return;
      }
      if (outcome.PendingStatus !== 'deleted' && outcome.PendingStatus !== 'missing') {
        throw new Error(`未能在独占内核句柄上安全校验并清理 ${MIGRATION_PENDING_FILE_NAME}（${outcome.PendingStatus}）`);
      }
      if (restoreEmptyShell && outcome.RootDeleted && !outcome.ShellRecreated) {
        if (outcome.ShellRecreateError === 183) {
          console.warn(
            `[data-dir] 已原子清理未提交迁移目标副本，原路径已被并发占用（ERROR_ALREADY_EXISTS），未覆盖：${canonicalTarget}`,
          );
        } else {
          throw new Error(
            `已原子清理未提交迁移目标副本，但重建既有空目录壳失败（win32=${outcome.ShellRecreateError}）：${canonicalTarget}`,
          );
        }
      }
      return;
    }

    // 非 Windows 平台：Node.js 仅提供路径级 rename/rmdir/unlink，无法将目录清理与删除原子绑定到已校验内核句柄。
    // 按 fail-closed 保留目标目录与 .migration.pending 拒写标记，绝不降级为易受 TOCTOU 竞态的路径删除。
    console.warn(
      `[data-dir] 当前平台（${effectivePlatform}）缺少句柄绑定目录清理原语，已按 fail-closed 保留未提交迁移目标及 ${MIGRATION_PENDING_FILE_NAME} 拒写状态：${canonicalTarget}`,
    );
    return;
  } catch (err) {
    throw storageIsolationError(
      `无法回滚配置切换前崩溃遗留的目标目录（${canonicalTarget}）：${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function rollbackUncommittedMigrationTargetIfOwned(
  baseDataDir: string,
  payload: MigrationLockPayload,
): void {
  const targetRaw = payload.targetDataDir ?? payload.targetDir;
  if (typeof targetRaw !== 'string' || targetRaw.trim().length === 0 || !payload.nonce) {
    return;
  }
  rollbackOwnedMigrationTargetByPendingManifest({
    sourceDataDir: baseDataDir,
    targetDataDir: targetRaw,
    expectedNonce: payload.nonce,
    localConfigPath: payload.localConfigPath,
    fallbackTargetPreExisted: payload.targetPreExisted === true,
  });
}

function isMigrationLockStale(
  payload: MigrationLockPayload | null,
  options: {
    fileMtimeMs: number;
    nowMs: number;
    corruptGraceMs: number;
  },
): boolean {
  if (payload !== null) {
    // S06：两阶段写前封锁恢复判定 ——
    // 1）若原进程仍存活，提交窗口内绝不回收；
    // 2）若配置已切换或未绑定配置文件路径 / 读取配置异常，永久保留封锁；
    // 3）仅当原进程已死且 localConfigPath 仍指向迁移前旧值（未切换）时，安全回收以恢复正常启动。
    if (payload.permanentReadOnly === true) {
      if (isProcessAlive(payload.pid)) {
        return false;
      }
      if (
        typeof payload.localConfigPath !== 'string' ||
        payload.localConfigPath.length === 0 ||
        payload.previousConfigDataDir === undefined
      ) {
        return false;
      }
      try {
        const currentCfg = readLocalConfigDataDir(payload.localConfigPath);
        const currentNorm = currentCfg ? resolveCanonicalPath(currentCfg) : null;
        const prevNorm =
          typeof payload.previousConfigDataDir === 'string' &&
          payload.previousConfigDataDir.length > 0
            ? resolveCanonicalPath(payload.previousConfigDataDir)
            : null;
        const targetRaw = payload.targetDataDir ?? payload.targetDir;
        const targetNorm =
          typeof targetRaw === 'string' && targetRaw.length > 0
            ? resolveCanonicalPath(targetRaw)
            : null;
        if (targetNorm && currentNorm === targetNorm) {
          return false;
        }
        return currentNorm === prevNorm;
      } catch {
        return false;
      }
    }
    // S07：只要持有进程存活，无论经过多久（即使超过 10 分钟），一律绝不回收
    return !isProcessAlive(payload.pid);
  }
  // 锁文件损坏或不可解析时，仅在超过短宽限期后才判定失效，防止并发竞态误杀
  return options.nowMs - options.fileMtimeMs > options.corruptGraceMs;
}

function loadDatabaseSyncConstructor(): typeof NodeDatabaseSync {
  try {
    const mod = sqliteRequire('node:sqlite') as { DatabaseSync?: typeof NodeDatabaseSync };
    if (typeof mod.DatabaseSync !== 'function') {
      throw new Error('DatabaseSync export missing');
    }
    return mod.DatabaseSync;
  } catch (err) {
    throw storageIsolationError(
      `当前运行时不支持 node:sqlite，无法获取迁移锁内核互斥锁：${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export function getMigrationLockKernelMutexPath(baseDataDir: string): string {
  // S07：互斥锁文件唯一锚定在共享 baseDataDir 内，消除跨进程不同 TEMP/TMP 各自锁不同文件的绕过漏洞
  return path.join(resolveCanonicalPath(baseDataDir), MIGRATION_LOCK_MUTEX_FILE_NAME);
}

export function withMigrationLockKernelMutex<T>(
  baseDataDir: string,
  fn: () => T,
): T {
  const mutexDbPath = getMigrationLockKernelMutexPath(baseDataDir);
  fs.mkdirSync(path.dirname(mutexDbPath), { recursive: true });
  try {
    const stat = fs.lstatSync(mutexDbPath);
    if (stat.isSymbolicLink() || stat.isDirectory()) {
      throw storageIsolationError(
        `迁移锁内核互斥路径不是普通文件（${mutexDbPath}），已按 fail-closed 拒绝`,
      );
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'ENOENT') {
      if (isCoreError(err)) {
        throw err;
      }
      throw storageIsolationError(
        `无法检查迁移锁内核互斥路径状态（${mutexDbPath}）：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  let db: NodeDatabaseSync | null = null;
  let txActive = false;
  try {
    const DatabaseSync = loadDatabaseSyncConstructor();
    db = new DatabaseSync(mutexDbPath);
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = DELETE; BEGIN EXCLUSIVE;');
    txActive = true;
    const result = fn();
    db.exec('COMMIT;');
    txActive = false;
    return result;
  } catch (err) {
    if (isCoreError(err)) {
      throw err;
    }
    throw storageIsolationError(
      `数据目录迁移内核互斥锁操作失败（${mutexDbPath}）：${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    if (db) {
      if (txActive) {
        try {
          db.exec('ROLLBACK;');
        } catch {
          // ignore rollback error
        }
      }
      try {
        db.close();
      } catch {
        // ignore close error
      }
    }
  }
}

function readMigrationLockRawFailClosed(
  lockPath: string,
): { stat: fs.Stats; payload: MigrationLockPayload | null } | null {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(lockPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') {
      return null;
    }
    throw storageIsolationError(
      `无法检查数据目录迁移锁状态（${lockPath}）：${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!stat.isFile()) {
    throw storageIsolationError(
      `数据目录迁移锁路径不是普通文件（可能被目录占位或符号链接篡改）：${lockPath}`,
    );
  }
  let raw: string;
  try {
    raw = fs.readFileSync(lockPath, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') {
      return null;
    }
    throw storageIsolationError(
      `无法读取数据目录迁移锁内容（${lockPath}）：${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return {
    stat,
    payload: parseMigrationLockPayload(raw),
  };
}

function reclaimStaleMigrationLockUnlocked(
  baseDataDir: string,
  lockPath: string,
  expectedSnapshot: { stat: fs.Stats; payload: MigrationLockPayload | null },
  options: { nowMs: number; corruptGraceMs: number },
): MigrationLockPayload | null {
  const current = readMigrationLockRawFailClosed(lockPath);
  if (!current) {
    return null;
  }

  const sameFileIdentity =
    current.stat.ino === expectedSnapshot.stat.ino &&
    current.stat.mtimeMs === expectedSnapshot.stat.mtimeMs &&
    current.stat.size === expectedSnapshot.stat.size;
  const samePayloadIdentity =
    expectedSnapshot.payload === null
      ? current.payload === null
      : current.payload !== null &&
        current.payload.pid === expectedSnapshot.payload.pid &&
        current.payload.nonce === expectedSnapshot.payload.nonce &&
        current.payload.acquiredAt === expectedSnapshot.payload.acquiredAt &&
        current.payload.permanentReadOnly === expectedSnapshot.payload.permanentReadOnly;
  const stillStale = isMigrationLockStale(current.payload, {
    fileMtimeMs: current.stat.mtimeMs,
    nowMs: options.nowMs,
    corruptGraceMs: options.corruptGraceMs,
  });

  if (sameFileIdentity && samePayloadIdentity && stillStale) {
    // S06：清理配置切换前崩溃的旧锁前，若目标目录持有匹配的 .migration.pending 归属标记，先安全回滚未提交目标副本
    if (current.payload !== null) {
      rollbackUncommittedMigrationTargetIfOwned(baseDataDir, current.payload);
    }
    try {
      fs.unlinkSync(lockPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== 'ENOENT') {
        throw storageIsolationError(
          `无法清理陈旧数据目录迁移锁（${lockPath}）：${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return null;
  }

  // 锁已被继任者替换、封锁为永久只读或不再陈旧：绝不删除，直接返回当前锁状态
  return (
    current.payload ?? {
      pid: 0,
      nonce: 'corrupt-in-grace',
      acquiredAt: new Date(current.stat.mtimeMs).toISOString(),
    }
  );
}

export function reclaimStaleMigrationLock(
  baseDataDir: string,
  expectedSnapshot: { stat: fs.Stats; payload: MigrationLockPayload | null },
  options: { nowMs: number; corruptGraceMs: number },
): MigrationLockPayload | null {
  const lockPath = path.join(baseDataDir, MIGRATION_LOCK_FILE_NAME);
  return withMigrationLockKernelMutex(baseDataDir, () =>
    reclaimStaleMigrationLockUnlocked(baseDataDir, lockPath, expectedSnapshot, options),
  );
}

function readMigrationLockUnlocked(
  baseDataDir: string,
  lockPath: string,
  options: {
    nowMs: number;
    corruptGraceMs: number;
    expectedStaleSnapshot?: { stat: fs.Stats; payload: MigrationLockPayload | null };
  },
): MigrationLockPayload | null {
  const snapshot = readMigrationLockRawFailClosed(lockPath);
  if (!snapshot) {
    return null;
  }

  if (
    isMigrationLockStale(snapshot.payload, {
      fileMtimeMs: snapshot.stat.mtimeMs,
      nowMs: options.nowMs,
      corruptGraceMs: options.corruptGraceMs,
    })
  ) {
    const baseline = options.expectedStaleSnapshot ?? snapshot;
    return reclaimStaleMigrationLockUnlocked(baseDataDir, lockPath, baseline, {
      nowMs: options.nowMs,
      corruptGraceMs: options.corruptGraceMs,
    });
  }

  if (!snapshot.payload) {
    // 损坏锁仍在宽限期内：按 fail-closed 返回占位锁记录，拒绝回收也拒绝放行写入
    return {
      pid: 0,
      nonce: 'corrupt-in-grace',
      acquiredAt: new Date(snapshot.stat.mtimeMs).toISOString(),
    };
  }
  return snapshot.payload;
}

export function sealMigrationLockPermanentReadOnly(
  baseDataDir: string,
  targetDataDir: string,
  options?: {
    expectedNonce?: string;
    localConfigPath?: string;
    previousConfigDataDir?: string | null;
    targetPreExisted?: boolean;
  },
): void {
  fs.mkdirSync(baseDataDir, { recursive: true });
  const lockPath = path.join(baseDataDir, MIGRATION_LOCK_FILE_NAME);

  withMigrationLockKernelMutex(baseDataDir, () => {
    const current = readMigrationLockRawFailClosed(lockPath);
    if (!current || !current.payload) {
      throw storageIsolationError(
        `封锁旧数据目录永久只读失败：当前进程未持有有效迁移锁（${lockPath}）`,
      );
    }
    if (current.payload.pid !== process.pid) {
      throw storageIsolationError(
        `封锁旧数据目录永久只读失败：迁移锁当前由其他进程持有（holderPid=${current.payload.pid}, currentPid=${process.pid}）`,
      );
    }
    if (
      options?.expectedNonce !== undefined &&
      current.payload.nonce !== options.expectedNonce
    ) {
      throw storageIsolationError(
        `封锁旧数据目录永久只读失败：迁移锁 nonce 不匹配（${lockPath}）`,
      );
    }
    if (current.payload.permanentReadOnly === true) {
      throw storageIsolationError(
        `封锁旧数据目录永久只读失败：目录已被封锁为永久只读状态（${lockPath}）`,
      );
    }

    const effectivePreExisted =
      options?.targetPreExisted ?? current.payload.targetPreExisted;
    const payload: MigrationLockPayload = {
      pid: process.pid,
      nonce: current.payload.nonce,
      acquiredAt: new Date().toISOString(),
      permanentReadOnly: true,
      targetDataDir,
      targetDir: targetDataDir,
      ...(typeof options?.localConfigPath === 'string' && options.localConfigPath.trim().length > 0
        ? { localConfigPath: resolveCanonicalPath(options.localConfigPath.trim()) }
        : current.payload.localConfigPath
          ? { localConfigPath: current.payload.localConfigPath }
          : {}),
      ...(options && Object.prototype.hasOwnProperty.call(options, 'previousConfigDataDir')
        ? {
            previousConfigDataDir:
              typeof options.previousConfigDataDir === 'string' &&
              options.previousConfigDataDir.trim().length > 0
                ? resolveCanonicalPath(options.previousConfigDataDir.trim())
                : null,
          }
        : current.payload.previousConfigDataDir !== undefined
          ? { previousConfigDataDir: current.payload.previousConfigDataDir }
          : {}),
      ...(typeof effectivePreExisted === 'boolean'
        ? { targetPreExisted: effectivePreExisted }
        : {}),
    };
    const serialized = `${JSON.stringify(payload, null, 2)}\n`;
    const tmpPath = path.join(
      baseDataDir,
      `${MIGRATION_LOCK_FILE_NAME}.tmp-${process.pid}-${crypto.randomUUID().slice(0, 8)}`,
    );
    try {
      const fd = fs.openSync(tmpPath, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, serialized, 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmpPath, lockPath);
    } catch (err) {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        // ignore temp cleanup error
      }
      if (isCoreError(err)) {
        throw err;
      }
      throw storageIsolationError(
        `封锁旧数据目录永久只读锁写入失败（${lockPath}）：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  });
}

export function readMigrationLock(
  baseDataDir: string,
  options?: {
    staleAfterMs?: number;
    corruptGraceMs?: number;
    nowMs?: number;
    /** 仅测试用：检测到陈旧锁后、获取内核互斥锁前触发，用于模拟双回收方并发竞态。 */
    onBeforeStaleReclaim?: () => void;
  },
): MigrationLockPayload | null {
  const lockPath = path.join(baseDataDir, MIGRATION_LOCK_FILE_NAME);
  try {
    const dirStat = fs.lstatSync(baseDataDir);
    if (!dirStat.isDirectory() && !dirStat.isSymbolicLink()) {
      return null;
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') {
      return null;
    }
    throw storageIsolationError(
      `无法访问数据目录状态（${baseDataDir}）：${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const initialCheck = readMigrationLockRawFailClosed(lockPath);
  if (!initialCheck) {
    return null;
  }

  const corruptGraceMs =
    options?.corruptGraceMs ?? DEFAULT_MIGRATION_LOCK_CORRUPT_GRACE_MS;
  const nowMs = options?.nowMs ?? Date.now();

  let preHookSnapshot: { stat: fs.Stats; payload: MigrationLockPayload | null } | null = null;
  if (options?.onBeforeStaleReclaim) {
    const initial = initialCheck;
    if (
      initial &&
      isMigrationLockStale(initial.payload, {
        fileMtimeMs: initial.stat.mtimeMs,
        nowMs,
        corruptGraceMs,
      })
    ) {
      preHookSnapshot = initial;
      options.onBeforeStaleReclaim();
    }
  }

  return withMigrationLockKernelMutex(baseDataDir, () =>
    readMigrationLockUnlocked(baseDataDir, lockPath, {
      nowMs,
      corruptGraceMs,
      expectedStaleSnapshot: preHookSnapshot ?? undefined,
    }),
  );
}

export function acquireMigrationLock(
  baseDataDir: string,
  options?: {
    targetDir?: string;
    localConfigPath?: string;
    previousConfigDataDir?: string | null;
    targetPreExisted?: boolean;
    staleAfterMs?: number;
    corruptGraceMs?: number;
    nowMs?: number;
    /** 仅测试用：透传给陈旧检测阶段以模拟双回收方并发竞态。 */
    onBeforeStaleReclaim?: () => void;
  },
): MigrationLockRelease {
  fs.mkdirSync(baseDataDir, { recursive: true });
  const lockPath = path.join(baseDataDir, MIGRATION_LOCK_FILE_NAME);
  const corruptGraceMs =
    options?.corruptGraceMs ?? DEFAULT_MIGRATION_LOCK_CORRUPT_GRACE_MS;
  const nowMs = options?.nowMs ?? Date.now();
  const nonce = crypto.randomUUID();
  const payload: MigrationLockPayload = {
    pid: process.pid,
    nonce,
    acquiredAt: new Date(nowMs).toISOString(),
    ...(options?.targetDir ? { targetDir: options.targetDir } : {}),
    ...(typeof options?.localConfigPath === 'string' && options.localConfigPath.trim().length > 0
      ? { localConfigPath: resolveCanonicalPath(options.localConfigPath.trim()) }
      : {}),
    ...(options && Object.prototype.hasOwnProperty.call(options, 'previousConfigDataDir')
      ? {
          previousConfigDataDir:
            typeof options.previousConfigDataDir === 'string' &&
            options.previousConfigDataDir.trim().length > 0
              ? resolveCanonicalPath(options.previousConfigDataDir.trim())
              : null,
        }
      : {}),
    ...(typeof options?.targetPreExisted === 'boolean'
      ? { targetPreExisted: options.targetPreExisted }
      : {}),
  };
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;
  const tmpPath = path.join(
    baseDataDir,
    `${MIGRATION_LOCK_FILE_NAME}.tmp-${process.pid}-${nonce}`,
  );

  // S07：先将完整 JSON 落盘至同目录唯一临时文件，再在内核 LockFileEx 互斥保护下通过 linkSync 原子发布
  const fd = fs.openSync(tmpPath, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, serialized, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }

  try {
    let preHookSnapshot: { stat: fs.Stats; payload: MigrationLockPayload | null } | null = null;
    if (options?.onBeforeStaleReclaim) {
      const initial = readMigrationLockRawFailClosed(lockPath);
      if (
        initial &&
        isMigrationLockStale(initial.payload, {
          fileMtimeMs: initial.stat.mtimeMs,
          nowMs,
          corruptGraceMs,
        })
      ) {
        preHookSnapshot = initial;
        options.onBeforeStaleReclaim();
      }
    }

    return withMigrationLockKernelMutex(baseDataDir, () => {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          fs.linkSync(tmpPath, lockPath);
          const release: MigrationLockRelease = Object.assign(
            (releaseOptions?: { allowPermanentReadOnly?: boolean }) => {
              withMigrationLockKernelMutex(baseDataDir, () => {
                const current = readMigrationLockRawFailClosed(lockPath);
                if (!current || !current.payload) {
                  return;
                }
                if (
                  current.payload.nonce === nonce &&
                  current.payload.pid === process.pid &&
                  (releaseOptions?.allowPermanentReadOnly === true ||
                    current.payload.permanentReadOnly !== true)
                ) {
                  try {
                    fs.unlinkSync(lockPath);
                  } catch (err) {
                    const code = (err as NodeJS.ErrnoException | undefined)?.code;
                    if (code !== 'ENOENT') {
                      throw storageIsolationError(
                        `无法释放数据目录迁移锁（${lockPath}）：${err instanceof Error ? err.message : String(err)}`,
                      );
                    }
                  }
                }
              });
            },
            { nonce },
          );
          return release;
        } catch (err) {
          const code = (err as NodeJS.ErrnoException | undefined)?.code;
          if (code !== 'EEXIST') {
            throw err;
          }
          const existing = readMigrationLockUnlocked(baseDataDir, lockPath, {
            nowMs,
            corruptGraceMs,
            expectedStaleSnapshot: attempt === 0 ? (preHookSnapshot ?? undefined) : undefined,
          });
          if (existing) {
            if (existing.permanentReadOnly === true) {
              const targetHint = existing.targetDataDir ?? existing.targetDir ?? '新数据目录';
              throw storageIsolationError(
                `数据目录已迁移切换至 ${targetHint}，旧目录已永久锁定为只读状态（${lockPath}），拒绝写入或重复迁移`,
              );
            }
            throw storageIsolationError(
              `数据目录正在迁移中（由进程 pid=${existing.pid} 持有锁 ${lockPath}），请等待迁移完成后再试`,
            );
          }
          // 陈旧锁已在同一内核互斥区内安全回收，进入下一轮重试发布新锁
        }
      }

      throw storageIsolationError(`无法获取数据目录迁移排他锁：${lockPath}`);
    });
  } finally {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore temp cleanup error
    }
  }
}

export function writeMigrationCommittedMarker(
  baseDataDir: string,
  payload: MigrationCommittedPayload,
): void {
  fs.mkdirSync(baseDataDir, { recursive: true });
  const markerPath = path.join(baseDataDir, MIGRATION_COMMITTED_FILE_NAME);
  const tmpPath = path.join(
    baseDataDir,
    `${MIGRATION_COMMITTED_FILE_NAME}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`,
  );
  const fd = fs.openSync(tmpPath, 'w', 0o600);
  try {
    fs.writeFileSync(fd, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(tmpPath, markerPath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore tmp cleanup error
    }
    throw err;
  }
}

export function readMigrationCommittedMarker(
  baseDataDir: string,
): MigrationCommittedPayload | null {
  const markerPath = path.join(baseDataDir, MIGRATION_COMMITTED_FILE_NAME);
  if (!fs.existsSync(markerPath)) {
    return null;
  }
  try {
    const raw = fs.readFileSync(markerPath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<MigrationCommittedPayload>;
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      typeof parsed.previousDataDir !== 'string' ||
      typeof parsed.targetDataDir !== 'string' ||
      typeof parsed.committedAt !== 'string' ||
      typeof parsed.pid !== 'number'
    ) {
      return null;
    }
    return {
      previousDataDir: parsed.previousDataDir,
      targetDataDir: parsed.targetDataDir,
      committedAt: parsed.committedAt,
      pid: parsed.pid,
    };
  } catch {
    return null;
  }
}

export function hasMigrationQuarantinePathSegment(targetPath: string): boolean {
  const trimmed = targetPath.trim();
  if (!trimmed) {
    return false;
  }
  const hasSegment = (candidate: string): boolean => {
    const segments = candidate.split(/[\\/]+/).filter(Boolean);
    return segments.some((seg) =>
      seg.toLowerCase().startsWith(MIGRATION_CLEANUP_QUARANTINE_PREFIX),
    );
  };
  const rawResolved = path.resolve(trimmed);
  if (hasSegment(rawResolved)) {
    return true;
  }
  try {
    const canonical = resolveCanonicalPath(rawResolved);
    return hasSegment(canonical);
  } catch {
    return false;
  }
}

export const POSIX_FINALIZE_SWITCHED_PENDING_PY = [
  'import errno, fcntl, hashlib, json, os, stat, sys, tempfile',
  'plan = json.loads(sys.stdin.read())',
  'base_dir = plan["baseDir"]',
  'exp_dev = plan["expectedDirDev"]',
  'exp_ino = plan["expectedDirIno"]',
  'pname = plan["pendingFileName"]',
  'exp_pdev = plan["expectedPendDev"]',
  'exp_pino = plan["expectedPendIno"]',
  'exp_psha = plan["expectedPendSha256"].lower()',
  'q_prefix = plan["quarantinePrefix"]',
  'committed_obj = {',
  '  "schemaVersion": 2,',
  '  "status": "committed",',
  '  "migrationNonce": plan["migrationNonce"],',
  '  "targetDataDir": plan["targetDataDir"],',
  '  "targetDirIdentity": {"dev": str(exp_dev), "ino": str(exp_ino)},',
  '  "committedAt": plan["committedAt"],',
  '}',
  'committed_bytes = (json.dumps(committed_obj, ensure_ascii=False, indent=2) + "\\n").encode("utf-8")',
  'exp_csha = hashlib.sha256(committed_bytes).hexdigest().lower()',
  'def has_q(p):',
  '  return any(seg.startswith(q_prefix) for seg in p.split("/") if seg)',
  'def read_all_fd(fd):',
  '  os.lseek(fd, 0, os.SEEK_SET)',
  '  chunks = []',
  '  total = 0',
  '  while True:',
  '    c = os.read(fd, 16384)',
  '    if not c: break',
  '    total += len(c)',
  '    if total > 64 * 1024 * 1024: raise RuntimeError("pending_too_large")',
  '    chunks.append(c)',
  '  return b"".join(chunks)',
  'open_fds = []',
  'base_fd = -1',
  'pfd = -1',
  'tmp_cfd = -1',
  'tmp_cname = ""',
  'published = False',
  'try:',
  '  tmp_real = os.path.realpath(tempfile.gettempdir())',
  '  cur_fd = os.open("/", os.O_RDONLY | os.O_DIRECTORY)',
  '  open_fds.append(cur_fd)',
  '  cur_path = "/"',
  '  parts = [p for p in os.path.abspath(base_dir).split("/") if p]',
  '  for idx, seg in enumerate(parts):',
  '    if not seg or seg in (".", "..") or seg.startswith(q_prefix):',
  '      print(json.dumps({"ok": False, "reason": "bad_target_segment"}))',
  '      sys.exit(0)',
  '    seg_path = "/" + seg if cur_path == "/" else cur_path + "/" + seg',
  '    try:',
  '      fd = os.open(seg, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=cur_fd)',
  '      open_fds.append(fd)',
  '      cur_fd = fd',
  '      cur_path = seg_path',
  '    except OSError as e:',
  '      if idx == 0 and e.errno in (errno.ELOOP, errno.ENOTDIR):',
  '        st_l = os.lstat(seg, dir_fd=cur_fd)',
  '        if stat.S_ISLNK(st_l.st_mode):',
  '          real_seg = os.path.realpath(seg_path)',
  '          if not has_q(real_seg) and (tmp_real == real_seg or tmp_real.startswith(real_seg.rstrip("/") + "/")):',
  '            fd = os.open(real_seg, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)',
  '            open_fds.append(fd)',
  '            cur_fd = fd',
  '            cur_path = real_seg',
  '            continue',
  '      print(json.dumps({"ok": False, "reason": "root_open_failed:" + str(e)}))',
  '      sys.exit(0)',
  '  base_fd = cur_fd',
  '  bst = os.fstat(base_fd)',
  '  if not stat.S_ISDIR(bst.st_mode) or has_q(os.path.realpath(cur_path)) or str(bst.st_dev) != exp_dev or str(bst.st_ino) != exp_ino:',
  '    print(json.dumps({"ok": False, "reason": "root_identity_mismatch"}))',
  '    sys.exit(0)',
  '  pfd = os.open(pname, os.O_RDWR | os.O_NOFOLLOW, dir_fd=base_fd)',
  '  fcntl.flock(pfd, fcntl.LOCK_EX | fcntl.LOCK_NB)',
  '  pst = os.fstat(pfd)',
  '  plst = os.lstat(pname, dir_fd=base_fd)',
  '  if (not stat.S_ISREG(pst.st_mode) or stat.S_ISLNK(plst.st_mode) or pst.st_nlink != 1 or',
  '      str(pst.st_dev) != exp_pdev or str(pst.st_ino) != exp_pino or',
  '      str(plst.st_dev) != exp_pdev or str(plst.st_ino) != exp_pino):',
  '    print(json.dumps({"ok": False, "reason": "pending_identity_mismatch"}))',
  '    sys.exit(0)',
  '  if hashlib.sha256(read_all_fd(pfd)).hexdigest().lower() != exp_psha:',
  '    print(json.dumps({"ok": False, "reason": "pending_sha256_mismatch"}))',
  '    sys.exit(0)',
  '  tmp_cname = f"{pname}.commit-{os.getpid()}-{os.urandom(4).hex()}.tmp"',
  '  tmp_cfd = os.open(tmp_cname, os.O_RDWR | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=base_fd)',
  '  mv = memoryview(committed_bytes)',
  '  sent = 0',
  '  while sent < len(committed_bytes):',
  '    w = os.write(tmp_cfd, mv[sent:])',
  '    if w <= 0: raise RuntimeError("short_write")',
  '    sent += w',
  '  os.fsync(tmp_cfd)',
  '  if hashlib.sha256(read_all_fd(tmp_cfd)).hexdigest().lower() != exp_csha:',
  '    print(json.dumps({"ok": False, "reason": "committed_sha256_mismatch"}))',
  '    sys.exit(0)',
  '  tst = os.fstat(tmp_cfd)',
  '  pre_lst = os.lstat(pname, dir_fd=base_fd)',
  '  if str(pre_lst.st_dev) != exp_pdev or str(pre_lst.st_ino) != exp_pino:',
  '    print(json.dumps({"ok": False, "reason": "pending_swapped_before_rename"}))',
  '    sys.exit(0)',
  '  os.rename(tmp_cname, pname, src_dir_fd=base_fd, dst_dir_fd=base_fd)',
  '  published = True',
  '  os.fsync(base_fd)',
  '  post_plst = os.lstat(pname, dir_fd=base_fd)',
  '  post_bst = os.fstat(base_fd)',
  '  if (stat.S_ISLNK(post_plst.st_mode) or not stat.S_ISREG(post_plst.st_mode) or post_plst.st_nlink != 1 or',
  '      post_plst.st_dev != tst.st_dev or post_plst.st_ino != tst.st_ino or',
  '      str(post_bst.st_dev) != exp_dev or str(post_bst.st_ino) != exp_ino):',
  '    print(json.dumps({"ok": False, "reason": "post_verify_identity_mismatch"}))',
  '    sys.exit(0)',
  '  print(json.dumps({"ok": True, "reason": ""}))',
  'except Exception as e:',
  '  print(json.dumps({"ok": False, "reason": str(e)}))',
  'finally:',
  '  if tmp_cname and not published and base_fd >= 0:',
  '    try: os.unlink(tmp_cname, dir_fd=base_fd)',
  '    except Exception: pass',
  '  if tmp_cfd >= 0:',
  '    try: os.close(tmp_cfd)',
  '    except Exception: pass',
  '  if pfd >= 0:',
  '    try: os.close(pfd)',
  '    except Exception: pass',
  '  for fd in reversed(open_fds):',
  '    try: os.close(fd)',
  '    except Exception: pass',
].join('\n');

export function assertDataDirWritableForRuntime(
  baseDataDir: string,
  operationLabel = '数据目录写入',
  options?: {
    localConfigPath?: string;
    expectedLocalConfigIdentity?: KernelObjectIdentity;
    requireLocalConfigMatch?: boolean;
  },
): void {
  if (hasMigrationQuarantinePathSegment(baseDataDir)) {
    throw storageIsolationError(
      `${operationLabel}被拒绝：目录位于迁移回滚隔离暂存区（${MIGRATION_CLEANUP_QUARANTINE_PREFIX}*），即使缺少 ${MIGRATION_PENDING_FILE_NAME} 标记亦按 fail-closed 永久拒写。`,
    );
  }
  assertDataDirMatchesLocalConfigIdentity(
    baseDataDir,
    options?.localConfigPath,
    operationLabel,
    options?.localConfigPath ||
      options?.expectedLocalConfigIdentity ||
      options?.requireLocalConfigMatch
      ? {
          expectedIdentity: options?.expectedLocalConfigIdentity,
          requireConfigMatch: options?.requireLocalConfigMatch,
        }
      : undefined,
  );
  const pendingCheck = inspectMigrationPendingMarker(baseDataDir);
  if (pendingCheck.status === 'invalid') {
    throw storageIsolationError(
      `${operationLabel}被拒绝：目录中的 ${MIGRATION_PENDING_FILE_NAME} 标记异常或不可读取（${pendingCheck.reason}），已按 fail-closed 拒写。`,
    );
  }
  if (pendingCheck.status === 'valid') {
    const pending = pendingCheck.payload;
    const snap = pendingCheck.markerSnapshot;
    const canonicalBase = resolveCanonicalPath(baseDataDir);
    let switchedHere = false;
    try {
      const cfgEntry = readLocalConfigEntry(pending.localConfigPath);
      if (
        cfgEntry &&
        resolveCanonicalPath(pending.targetDataDir) === canonicalBase &&
        resolveCanonicalPath(cfgEntry.dataDir) === canonicalBase
      ) {
        const curStat = fs.lstatSync(baseDataDir, { bigint: true });
        if (
          !curStat.isSymbolicLink() &&
          curStat.isDirectory() &&
          curStat.dev.toString() === pending.targetDirIdentity.dev &&
          curStat.ino.toString() === pending.targetDirIdentity.ino &&
          (!cfgEntry.dataDirIdentity ||
            (curStat.dev.toString() === cfgEntry.dataDirIdentity.dev &&
              curStat.ino.toString() === cfgEntry.dataDirIdentity.ino))
        ) {
          switchedHere = true;
        }
      }
    } catch {
      switchedHere = false;
    }
    if (switchedHere) {
      if (
        isProcessAlive(pending.pid) ||
        (typeof pending.daemonPid === 'number' && isProcessAlive(pending.daemonPid))
      ) {
        throw storageIsolationError(
          `${operationLabel}被拒绝：迁移进程或父目录锁定守护（pid=${pending.pid}${
            pending.daemonPid ? `, daemonPid=${pending.daemonPid}` : ''
          }）仍在执行最终提交，禁止抢先清理 ${MIGRATION_PENDING_FILE_NAME}。`,
        );
      }
      if (process.platform === 'win32') {
        const planObj = {
          baseDir: baseDataDir,
          expectedDirDev: pending.targetDirIdentity.dev,
          expectedDirIno: pending.targetDirIdentity.ino,
          pendingFileName: MIGRATION_PENDING_FILE_NAME,
          expectedPendSize: snap.size,
          expectedPendSha256: snap.sha256,
          expectedPendDev: snap.dev,
          expectedPendIno: snap.ino,
          quarantinePrefix: MIGRATION_CLEANUP_QUARANTINE_PREFIX,
        };
        const codeB64 = Buffer.from(WIN32_ROLLBACK_GUARD_CSHARP, 'utf8').toString('base64');
        const planB64 = Buffer.from(JSON.stringify(planObj), 'utf8').toString('base64');
        const psScript = [
          "$ErrorActionPreference = 'Stop'",
          '$csB64 = [Console]::In.ReadLine()',
          '$plB64 = [Console]::In.ReadLine()',
          '$cs = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($csB64))',
          '$plan = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($plB64)) | ConvertFrom-Json',
          'if (-not ("JsllS06RollbackGuard" -as [type])) { Add-Type -TypeDefinition $cs }',
          '$res = [JsllS06RollbackGuard]::DeleteSwitchedPendingHandle([string]$plan.baseDir, [string]$plan.expectedDirDev, [string]$plan.expectedDirIno, [string]$plan.pendingFileName, [long]$plan.expectedPendSize, [string]$plan.expectedPendSha256, [string]$plan.expectedPendDev, [string]$plan.expectedPendIno, [string]$plan.quarantinePrefix)',
          'Write-Output $res',
        ].join('\n');
        const proc = spawnSync(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
          {
            encoding: 'utf8',
            input: `${codeB64}\n${planB64}\n`,
            windowsHide: true,
            timeout: 20_000,
          },
        );
        const lastStatus = String(proc.stdout ?? '')
          .trim()
          .split(/\r?\n/)
          .pop() ?? '';
        if (proc.error || proc.status !== 0 || lastStatus !== 'deleted') {
          throw storageIsolationError(
            `${operationLabel}被拒绝：本机配置虽已切换，但无法在独占句柄上核身并清理 ${MIGRATION_PENDING_FILE_NAME}（${lastStatus || proc.error?.message || `exit=${proc.status}`}）：${baseDataDir}`,
          );
        }
      } else {
        const planObj = {
          baseDir: baseDataDir,
          expectedDirDev: pending.targetDirIdentity.dev,
          expectedDirIno: pending.targetDirIdentity.ino,
          pendingFileName: MIGRATION_PENDING_FILE_NAME,
          expectedPendDev: snap.dev,
          expectedPendIno: snap.ino,
          expectedPendSha256: snap.sha256,
          quarantinePrefix: MIGRATION_CLEANUP_QUARANTINE_PREFIX,
          migrationNonce: pending.migrationNonce,
          targetDataDir: pending.targetDataDir,
          committedAt: new Date().toISOString(),
        };
        const proc = spawnSync('python3', ['-c', POSIX_FINALIZE_SWITCHED_PENDING_PY], {
          encoding: 'utf8',
          input: JSON.stringify(planObj),
          timeout: 20_000,
        });
        let parsed: { ok?: unknown; reason?: unknown } | null = null;
        try {
          const line = String(proc.stdout ?? '')
            .trim()
            .split(/\r?\n/)
            .pop();
          if (line) {
            parsed = JSON.parse(line) as { ok?: unknown; reason?: unknown };
          }
        } catch {
          parsed = null;
        }
        if (proc.error || proc.status !== 0 || parsed?.ok !== true) {
          throw storageIsolationError(
            `${operationLabel}被拒绝：本机配置虽已切换，但无法在 flock 互斥句柄上核身收口 ${MIGRATION_PENDING_FILE_NAME}（${String(parsed?.reason ?? proc.error?.message ?? `exit=${proc.status}`)}）：${baseDataDir}`,
          );
        }
      }
    } else {
      throw storageIsolationError(
        `${operationLabel}被拒绝：该目录为尚未完成配置切换的迁移暂存目标副本（source=${pending.sourceDataDir}），请从原数据目录启动恢复。`,
      );
    }
  }
  const committed = readMigrationCommittedMarker(baseDataDir);
  if (committed) {
    throw storageIsolationError(
      `${operationLabel}被拒绝：数据目录已成功迁移至 ${committed.targetDataDir}（${committed.committedAt}），旧目录已锁定为只读待重启状态。`,
    );
  }
  const activeLock = readMigrationLock(baseDataDir);
  if (activeLock) {
    if (activeLock.permanentReadOnly === true) {
      const targetHint = activeLock.targetDataDir ?? activeLock.targetDir ?? '新数据目录';
      throw storageIsolationError(
        `${operationLabel}被拒绝：数据目录已迁移切换至 ${targetHint}，旧目录已永久锁定为只读状态（${path.join(baseDataDir, MIGRATION_LOCK_FILE_NAME)}），拒绝写入。`,
      );
    }
    throw storageIsolationError(
      `${operationLabel}被拒绝：数据目录正在迁移中（pid=${activeLock.pid}），请等待迁移完成并重启。`,
    );
  }
}

interface ParsedRuntimeWriterLease {
  pid: number;
  purpose: string;
  acquiredAt: string;
}

function parseRuntimeWriterLeasePayload(raw: string): ParsedRuntimeWriterLease | null {
  try {
    const parsed = JSON.parse(raw) as Partial<ParsedRuntimeWriterLease>;
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      typeof parsed.pid !== 'number' ||
      !Number.isInteger(parsed.pid) ||
      parsed.pid <= 0 ||
      typeof parsed.purpose !== 'string' ||
      parsed.purpose.trim().length === 0 ||
      typeof parsed.acquiredAt !== 'string' ||
      parsed.acquiredAt.length === 0
    ) {
      return null;
    }
    return {
      pid: parsed.pid,
      purpose: parsed.purpose,
      acquiredAt: parsed.acquiredAt,
    };
  } catch {
    return null;
  }
}

export const WIN32_RUNTIME_DIR_PIN_CSHARP = `
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

public static class JsllS06RuntimeDirPinGuard {
  private const uint FILE_LIST_DIRECTORY = 0x00000001u;
  private const uint FILE_READ_ATTRIBUTES = 0x00000080u;
  private const uint SYNCHRONIZE = 0x00100000u;
  private const uint FILE_SHARE_READ = 0x00000001u;
  private const uint FILE_SHARE_WRITE = 0x00000002u;
  private const uint FILE_SHARE_DELETE = 0x00000004u;
  private const uint OPEN_EXISTING = 3u;
  private const uint FILE_FLAG_BACKUP_SEMANTICS = 0x02000000u;
  private const uint FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000u;
  private const uint FILE_ATTRIBUTE_DIRECTORY = 0x00000010u;
  private const uint FILE_ATTRIBUTE_REPARSE_POINT = 0x00000400u;

  [StructLayout(LayoutKind.Sequential)]
  private struct BY_HANDLE_FILE_INFORMATION {
    public uint FileAttributes;
    public uint CreationTimeLow;
    public uint CreationTimeHigh;
    public uint LastAccessTimeLow;
    public uint LastAccessTimeHigh;
    public uint LastWriteTimeLow;
    public uint LastWriteTimeHigh;
    public uint VolumeSerialNumber;
    public uint FileSizeHigh;
    public uint FileSizeLow;
    public uint NumberOfLinks;
    public uint FileIndexHigh;
    public uint FileIndexLow;
  }

  [DllImport("kernel32.dll", EntryPoint = "CreateFileW", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern SafeFileHandle CreateFileW(
    string lpFileName,
    uint dwDesiredAccess,
    uint dwShareMode,
    IntPtr lpSecurityAttributes,
    uint dwCreationDisposition,
    uint dwFlagsAndAttributes,
    IntPtr hTemplateFile);

  [DllImport("kernel32.dll", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool GetFileInformationByHandle(SafeFileHandle hFile, out BY_HANDLE_FILE_INFORMATION lpFileInformation);

  [DllImport("kernel32.dll", EntryPoint = "GetFinalPathNameByHandleW", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern uint GetFinalPathNameByHandleW(SafeFileHandle hFile, StringBuilder lpszFilePath, uint cchFilePath, uint dwFlags);

  private static string StripTrailingBackslashExceptDriveRoot(string p) {
    if (p.Length > 3 && p.EndsWith("\\\\", StringComparison.Ordinal)) {
      return p.TrimEnd('\\\\');
    }
    return p;
  }

  private static string ToExtendedPath(string p) {
    if (p.StartsWith("\\\\\\\\?\\\\", StringComparison.Ordinal)) return p;
    if (p.StartsWith("\\\\\\\\", StringComparison.Ordinal)) return "\\\\\\\\?\\\\UNC\\\\" + p.Substring(2);
    return "\\\\\\\\?\\\\" + p;
  }

  private static string NormalizeFinalPath(string raw) {
    if (raw.StartsWith("\\\\\\\\?\\\\UNC\\\\", StringComparison.OrdinalIgnoreCase)) {
      throw new Exception("UNC_NOT_SUPPORTED");
    }
    if (raw.StartsWith("\\\\\\\\?\\\\", StringComparison.Ordinal)) {
      return StripTrailingBackslashExceptDriveRoot(raw.Substring(4));
    }
    return StripTrailingBackslashExceptDriveRoot(raw);
  }

  private static string GetFinalPath(SafeFileHandle h) {
    var sb = new StringBuilder(32768);
    uint len = GetFinalPathNameByHandleW(h, sb, (uint)sb.Capacity, 0u);
    if (len == 0) throw new Exception("GetFinalPath failed: win32=" + Marshal.GetLastWin32Error());
    if (len >= sb.Capacity) {
      sb = new StringBuilder((int)len + 8);
      len = GetFinalPathNameByHandleW(h, sb, (uint)sb.Capacity, 0u);
      if (len == 0 || len >= sb.Capacity) throw new Exception("GetFinalPath buf failed");
    }
    return NormalizeFinalPath(sb.ToString(0, (int)len));
  }

  private static bool HasQuarantineSegment(string fullPath, string quarantinePrefix) {
    string[] parts = fullPath.Split(new char[] { '\\\\', '/' }, StringSplitOptions.RemoveEmptyEntries);
    foreach (string part in parts) {
      if (part.StartsWith(quarantinePrefix, StringComparison.OrdinalIgnoreCase)) return true;
    }
    return false;
  }

  private static string IdentityDev(BY_HANDLE_FILE_INFORMATION info) {
    return ((ulong)info.VolumeSerialNumber).ToString();
  }

  private static string IdentityIno(BY_HANDLE_FILE_INFORMATION info) {
    return ((((ulong)info.FileIndexHigh) << 32) | (ulong)info.FileIndexLow).ToString();
  }

  public static string EscapeJson(string s) {
    if (s == null) return "";
    var sb = new StringBuilder(s.Length + 8);
    foreach (char ch in s) {
      if (ch == '\\\\') sb.Append("\\\\\\\\");
      else if (ch == '"') sb.Append("\\\\\\"");
      else if (ch == '\\r') sb.Append("\\\\r");
      else if (ch == '\\n') sb.Append("\\\\n");
      else if (ch == '\\t') sb.Append("\\\\t");
      else if (ch < 32) sb.Append("\\\\u").Append(((int)ch).ToString("x4"));
      else sb.Append(ch);
    }
    return sb.ToString();
  }

  private static void WriteJsonAtomically(string targetPath, string json) {
    string tmp = targetPath + ".tmp";
    File.WriteAllText(tmp, json, new UTF8Encoding(false));
    File.Move(tmp, targetPath);
  }

  public static void Run(
    string baseDir,
    string expectedDev,
    string expectedIno,
    string quarantinePrefix,
    string readyFile,
    string stopFile,
    string doneFile,
    string ipcDir,
    int parentPid,
    string extraSubdirName) {
    var handles = new List<SafeFileHandle>();
    Process parentProc = null;
    bool parentDied = false;
    try {
      parentProc = Process.GetProcessById(parentPid);
      string full = StripTrailingBackslashExceptDriveRoot(Path.GetFullPath(baseDir));
      if (HasQuarantineSegment(full, quarantinePrefix)) {
        throw new Exception("QUARANTINE_SEGMENT_REJECTED");
      }
      string root = Path.GetPathRoot(full);
      if (string.IsNullOrEmpty(root)) throw new Exception("INVALID_ROOT");
      string rel = full.Length > root.Length ? full.Substring(root.Length) : "";
      string[] segs = string.IsNullOrEmpty(rel)
        ? new string[0]
        : rel.Split(new char[] { '\\\\', '/' }, StringSplitOptions.RemoveEmptyEntries);

      SafeFileHandle hRoot = CreateFileW(
        ToExtendedPath(root),
        FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES | SYNCHRONIZE,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        IntPtr.Zero,
        OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
        IntPtr.Zero);
      if (hRoot.IsInvalid) { hRoot.Dispose(); throw new Exception("OPEN_ROOT_FAILED"); }
      handles.Add(hRoot);
      BY_HANDLE_FILE_INFORMATION curInfo;
      if (!GetFileInformationByHandle(hRoot, out curInfo) ||
          (curInfo.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0u ||
          (curInfo.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0u) {
        throw new Exception("ROOT_REPARSE_OR_NON_DIR");
      }
      string prevFinal = GetFinalPath(hRoot);
      if (HasQuarantineSegment(prevFinal, quarantinePrefix)) throw new Exception("QUARANTINE_ROOT");

      foreach (string seg in segs) {
        if (seg.StartsWith(quarantinePrefix, StringComparison.OrdinalIgnoreCase)) {
          throw new Exception("QUARANTINE_SEG");
        }
        string cur = Path.Combine(prevFinal, seg);
        SafeFileHandle hSeg = CreateFileW(
          ToExtendedPath(cur),
          FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES | SYNCHRONIZE,
          FILE_SHARE_READ | FILE_SHARE_WRITE,
          IntPtr.Zero,
          OPEN_EXISTING,
          FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
          IntPtr.Zero);
        if (hSeg.IsInvalid) {
          int err = Marshal.GetLastWin32Error();
          hSeg.Dispose();
          throw new Exception("OPEN_DIR_FAILED:" + err);
        }
        handles.Add(hSeg);
        if (!GetFileInformationByHandle(hSeg, out curInfo) ||
            (curInfo.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0u ||
            (curInfo.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0u) {
          throw new Exception("DIR_REPARSE_OR_NON_DIR");
        }
        string segFinal = GetFinalPath(hSeg);
        if (HasQuarantineSegment(segFinal, quarantinePrefix)) throw new Exception("QUARANTINE_FINAL");
        string expParent = StripTrailingBackslashExceptDriveRoot(prevFinal);
        string actParent = StripTrailingBackslashExceptDriveRoot(Path.GetDirectoryName(segFinal) ?? "");
        string actName = Path.GetFileName(segFinal) ?? "";
        if (!string.Equals(actParent, expParent, StringComparison.OrdinalIgnoreCase) ||
            !string.Equals(actName, seg, StringComparison.OrdinalIgnoreCase)) {
          throw new Exception("ANCESTOR_ESCAPED:" + segFinal);
        }
        prevFinal = segFinal;
      }

      if (IdentityDev(curInfo) != expectedDev || IdentityIno(curInfo) != expectedIno) {
        throw new Exception("TARGET_IDENTITY_MISMATCH:" + IdentityDev(curInfo) + ":" + IdentityIno(curInfo));
      }
      string extraDev = "";
      string extraIno = "";
      if (!string.IsNullOrEmpty(extraSubdirName)) {
        string extraPath = Path.Combine(prevFinal, extraSubdirName);
        SafeFileHandle hExtra = CreateFileW(
          ToExtendedPath(extraPath),
          FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES | SYNCHRONIZE,
          FILE_SHARE_READ | FILE_SHARE_WRITE,
          IntPtr.Zero,
          OPEN_EXISTING,
          FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
          IntPtr.Zero);
        if (hExtra.IsInvalid) {
          int eErr = Marshal.GetLastWin32Error();
          hExtra.Dispose();
          throw new Exception("OPEN_EXTRA_SUBDIR_FAILED:" + eErr);
        }
        handles.Add(hExtra);
        BY_HANDLE_FILE_INFORMATION extraInfo;
        if (!GetFileInformationByHandle(hExtra, out extraInfo) ||
            (extraInfo.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0u ||
            (extraInfo.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0u) {
          throw new Exception("EXTRA_SUBDIR_REPARSE_OR_NON_DIR");
        }
        string extraFinal = GetFinalPath(hExtra);
        string extraParent = StripTrailingBackslashExceptDriveRoot(Path.GetDirectoryName(extraFinal) ?? "");
        string extraLeaf = Path.GetFileName(extraFinal) ?? "";
        if (HasQuarantineSegment(extraFinal, quarantinePrefix) ||
            !string.Equals(extraParent, StripTrailingBackslashExceptDriveRoot(prevFinal), StringComparison.OrdinalIgnoreCase) ||
            !string.Equals(extraLeaf, extraSubdirName, StringComparison.OrdinalIgnoreCase)) {
          throw new Exception("EXTRA_SUBDIR_ESCAPED:" + extraFinal);
        }
        extraDev = IdentityDev(extraInfo);
        extraIno = IdentityIno(extraInfo);
      }
      WriteJsonAtomically(readyFile, "{\\"ok\\":true,\\"finalPath\\":\\"" + EscapeJson(prevFinal) + "\\",\\"extraDev\\":\\"" + EscapeJson(extraDev) + "\\",\\"extraIno\\":\\"" + EscapeJson(extraIno) + "\\"}");

      while (!File.Exists(stopFile)) {
        if (parentProc == null || parentProc.WaitForExit(15)) {
          parentDied = true;
          break;
        }
      }
    } catch (Exception ex) {
      try {
        if (!File.Exists(readyFile)) {
          WriteJsonAtomically(readyFile, "{\\"ok\\":false,\\"error\\":\\"" + EscapeJson(ex.Message) + "\\"}");
        }
      } catch { }
      throw;
    } finally {
      for (int i = handles.Count - 1; i >= 0; i--) {
        try { handles[i].Dispose(); } catch { }
      }
      if (parentProc != null) {
        try { parentProc.Dispose(); } catch { }
      }
      try { File.WriteAllText(doneFile, "done", new UTF8Encoding(false)); } catch { }
      if (parentDied && !File.Exists(stopFile)) {
        try {
          if (Directory.Exists(ipcDir)) Directory.Delete(ipcDir, true);
        } catch { }
      }
    }
  }
}
`;

export function withPinnedLocalConfigDataDir<T>(
  baseDataDir: string,
  expectedIdentity: KernelObjectIdentity | undefined,
  operationLabel: string,
  fn: (ctx: PinnedDataDirContext) => T,
  options?: {
    pinIfExistingWithoutConfigIdentity?: boolean;
    extraSubdirName?: string;
    keepDirFdOpenOnSuccess?: boolean;
    testOnPinnedBeforeWrite?: () => void;
    onPostCheckError?: (result: T, dirFd?: number | null) => void;
  },
): T {
  if (hasMigrationQuarantinePathSegment(baseDataDir)) {
    const qErr = storageIsolationError(
      `${operationLabel}被拒绝：目录位于迁移回滚隔离暂存区（${MIGRATION_CLEANUP_QUARANTINE_PREFIX}*）：${baseDataDir}`,
    );
    (qErr as { rejectedDataDir?: string }).rejectedDataDir = path.resolve(baseDataDir);
    throw qErr;
  }
  let effectiveIdentity = expectedIdentity;
  if (!effectiveIdentity && options?.pinIfExistingWithoutConfigIdentity) {
    try {
      const existingStat = fs.lstatSync(baseDataDir, { bigint: true });
      if (existingStat.isSymbolicLink() || !existingStat.isDirectory()) {
        const typeErr = storageIsolationError(
          `${operationLabel}被拒绝：本机配置目录为符号链接或非目录（${baseDataDir}）`,
        );
        (typeErr as { rejectedDataDir?: string }).rejectedDataDir = path.resolve(baseDataDir);
        throw typeErr;
      }
      effectiveIdentity = {
        dev: existingStat.dev.toString(),
        ino: existingStat.ino.toString(),
      };
    } catch (statErr) {
      if ((statErr as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') {
        throw statErr;
      }
      if (hasSymbolicLinkOrReparseAncestor(baseDataDir)) {
        const symErr = storageIsolationError(
          `${operationLabel}被拒绝：本机配置目录祖先链存在符号链接或重解析点（${baseDataDir}）`,
        );
        (symErr as { rejectedDataDir?: string }).rejectedDataDir = path.resolve(baseDataDir);
        throw symErr;
      }
      fs.mkdirSync(baseDataDir, { recursive: true });
      const createdStat = fs.lstatSync(baseDataDir, { bigint: true });
      if (createdStat.isSymbolicLink() || !createdStat.isDirectory()) {
        const crErr = storageIsolationError(
          `${operationLabel}被拒绝：新建本机配置目录不是普通目录（${baseDataDir}）`,
        );
        (crErr as { rejectedDataDir?: string }).rejectedDataDir = path.resolve(baseDataDir);
        throw crErr;
      }
      effectiveIdentity = {
        dev: createdStat.dev.toString(),
        ino: createdStat.ino.toString(),
      };
    }
  }
  if (!effectiveIdentity) {
    return fn({ dirFd: null, pinnedBasePath: baseDataDir });
  }
  const isTestEnv = process.env.VITEST === 'true' || process.env.NODE_ENV === 'test';
  if (process.platform === 'win32') {
    const pinIpcDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-rt-pin-'));
    const readyFile = path.join(pinIpcDir, 'ready.json');
    const stopFile = path.join(pinIpcDir, 'stop');
    const doneFile = path.join(pinIpcDir, 'done');
    const inFile = path.join(pinIpcDir, 'in.txt');
    const planObj = {
      baseDir: path.resolve(baseDataDir),
      expectedDev: effectiveIdentity.dev,
      expectedIno: effectiveIdentity.ino,
      quarantinePrefix: MIGRATION_CLEANUP_QUARANTINE_PREFIX,
      readyFile,
      stopFile,
      doneFile,
      ipcDir: pinIpcDir,
      parentPid: process.pid,
      extraSubdirName: options?.extraSubdirName ?? '',
    };
    const csB64 = Buffer.from(WIN32_RUNTIME_DIR_PIN_CSHARP, 'utf8').toString('base64');
    const planB64 = Buffer.from(JSON.stringify(planObj), 'utf8').toString('base64');
    fs.writeFileSync(inFile, `${csB64}\n${planB64}\n`, 'utf8');
    const psScript = [
      "$ErrorActionPreference = 'Stop'",
      '$csB64 = [Console]::In.ReadLine()',
      '$plB64 = [Console]::In.ReadLine()',
      '$cs = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($csB64))',
      '$plan = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($plB64)) | ConvertFrom-Json',
      'if (-not ("JsllS06RuntimeDirPinGuard" -as [type])) { Add-Type -TypeDefinition $cs -Language CSharp }',
      'try {',
      '  [JsllS06RuntimeDirPinGuard]::Run([string]$plan.baseDir, [string]$plan.expectedDev, [string]$plan.expectedIno, [string]$plan.quarantinePrefix, [string]$plan.readyFile, [string]$plan.stopFile, [string]$plan.doneFile, [string]$plan.ipcDir, [int]$plan.parentPid, [string]$plan.extraSubdirName)',
      '} catch {',
      '  $errMsg = $_.Exception.Message',
      '  if ((Test-Path -LiteralPath ([string]$plan.ipcDir)) -and (-not [IO.File]::Exists([string]$plan.readyFile))) {',
      '    $tmp = ([string]$plan.readyFile) + ".tmp"',
      '    $payload = "{""ok"":false,""error"":""" + [JsllS06RuntimeDirPinGuard]::EscapeJson($errMsg) + """}"',
      '    [IO.File]::WriteAllText($tmp, $payload, [Text.UTF8Encoding]::new($false))',
      '    [IO.File]::Move($tmp, [string]$plan.readyFile)',
      '  }',
      '  exit 1',
      '}',
    ].join('\n');
    const psExe = path.join(
      process.env.SystemRoot || process.env.SYSTEMROOT || 'C:\\Windows',
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'powershell.exe',
    );
    const inFd = fs.openSync(inFile, 'r');
    let child: ReturnType<typeof spawn>;
    const spawnState: { err: Error | null } = { err: null };
    try {
      child = spawn(
        psExe,
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
        {
          stdio: [inFd, 'ignore', 'ignore'],
          windowsHide: true,
        },
      );
      child.on('error', (err) => {
        spawnState.err = err;
      });
    } finally {
      try {
        fs.closeSync(inFd);
      } catch {
        // ignore
      }
    }
    const sleepArr = new Int32Array(new SharedArrayBuffer(4));
    const waitReady = (): boolean => {
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline) {
        if (fs.existsSync(readyFile)) return true;
        if (spawnState.err !== null || typeof child.pid !== 'number') return false;
        if (child.exitCode !== null || child.signalCode !== null) return fs.existsSync(readyFile);
        Atomics.wait(sleepArr, 0, 0, 10);
      }
      return fs.existsSync(readyFile);
    };
    const isAlive = (): boolean =>
      child.exitCode === null &&
      child.signalCode === null &&
      typeof child.pid === 'number' &&
      isProcessAlive(child.pid);
    const releasePin = (): void => {
      try {
        fs.writeFileSync(stopFile, 'stop', 'utf8');
      } catch {
        // ignore
      }
      const stopDeadline = Date.now() + 5_000;
      while (Date.now() < stopDeadline && isAlive()) {
        if (fs.existsSync(doneFile)) {
          Atomics.wait(sleepArr, 0, 0, 10);
        } else {
          Atomics.wait(sleepArr, 0, 0, 10);
        }
      }
      if (isAlive()) {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        const killDeadline = Date.now() + 1_500;
        while (Date.now() < killDeadline && isAlive()) {
          Atomics.wait(sleepArr, 0, 0, 10);
        }
        if (isAlive() && typeof child.pid === 'number' && child.pid > 0) {
          try {
            spawnSync('taskkill', ['/F', '/T', '/PID', String(child.pid)], {
              windowsHide: true,
              timeout: 2_000,
            });
          } catch {
            // ignore
          }
        }
      }
      if (!isAlive()) {
        try {
          fs.rmSync(pinIpcDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        } catch {
          // ignore
        }
      }
    };

    try {
      if (!waitReady()) {
        const outErr = storageIsolationError(
          `${operationLabel}被拒绝：无法锁定并核验本机配置目录身份（${baseDataDir}）`,
        );
        (outErr as { rejectedDataDir?: string }).rejectedDataDir = path.resolve(baseDataDir);
        throw outErr;
      }
      let readyParsed: { ok?: unknown; error?: unknown } | null = null;
      try {
        readyParsed = JSON.parse(fs.readFileSync(readyFile, 'utf8')) as {
          ok?: unknown;
          error?: unknown;
        };
      } catch {
        readyParsed = null;
      }
      if (!readyParsed || readyParsed.ok !== true) {
        const outErr = storageIsolationError(
          `${operationLabel}被拒绝：本机配置目录锁定校验失败（${String(readyParsed?.error ?? 'invalid_ready')}）：${baseDataDir}`,
        );
        (outErr as { rejectedDataDir?: string }).rejectedDataDir = path.resolve(baseDataDir);
        throw outErr;
      }
      if (isTestEnv) {
        options?.testOnPinnedBeforeWrite?.();
      }
      const result = fn({
        dirFd: null,
        pinnedBasePath: baseDataDir,
        expectedIdentity: effectiveIdentity,
      });
      let aliveAfter = false;
      let aliveErr: unknown = null;
      try {
        aliveAfter = isAlive();
      } catch (e) {
        aliveErr = e;
      }
      if (!aliveAfter) {
        try {
          options?.onPostCheckError?.(result, null);
        } catch {
          // ignore cleanup failure
        }
        const outErr = storageIsolationError(
          `${operationLabel}被拒绝：锁定守护进程在操作期间提前退出${
            aliveErr ? `（${aliveErr instanceof Error ? aliveErr.message : String(aliveErr)}）` : ''
          }，无法保证目录身份未变化（${baseDataDir}）`,
        );
        (outErr as { rejectedDataDir?: string }).rejectedDataDir = path.resolve(baseDataDir);
        throw outErr;
      }
      return result;
    } finally {
      releasePin();
    }
  }

  const noFollowDirFlags =
    fs.constants.O_RDONLY |
    (fs.constants.O_DIRECTORY ?? 0) |
    (fs.constants.O_NOFOLLOW ?? 0);
  let dirFd: number | null = null;
  let succeeded = false;
  try {
    dirFd = fs.openSync(baseDataDir, noFollowDirFlags);
    const fdStat = fs.fstatSync(dirFd, { bigint: true });
    if (
      !fdStat.isDirectory() ||
      fdStat.dev.toString() !== effectiveIdentity.dev ||
      fdStat.ino.toString() !== effectiveIdentity.ino
    ) {
      const outErr = storageIsolationError(
        `${operationLabel}被拒绝：POSIX 目录句柄与本机配置登记身份不一致（${baseDataDir}）`,
      );
      (outErr as { rejectedDataDir?: string }).rejectedDataDir = path.resolve(baseDataDir);
      throw outErr;
    }
    const prePathStat = fs.lstatSync(baseDataDir, { bigint: true });
    let preRealPath = '';
    try {
      preRealPath = fs.realpathSync.native(baseDataDir);
    } catch {
      preRealPath = '';
    }
    if (
      prePathStat.isSymbolicLink() ||
      !prePathStat.isDirectory() ||
      prePathStat.dev !== fdStat.dev ||
      prePathStat.ino !== fdStat.ino ||
      !preRealPath ||
      hasMigrationQuarantinePathSegment(preRealPath) ||
      resolveCanonicalPath(preRealPath) !== resolveCanonicalPath(baseDataDir)
    ) {
      const outErr = storageIsolationError(
        `${operationLabel}被拒绝：POSIX 目录路径在锁定时发生替换或隔离重定向（${baseDataDir}）`,
      );
      (outErr as { rejectedDataDir?: string }).rejectedDataDir = path.resolve(baseDataDir);
      throw outErr;
    }
    let pinnedBasePath = baseDataDir;
    if (process.platform === 'linux') {
      const procFdPath = `/proc/self/fd/${dirFd}`;
      try {
        if (fs.existsSync(procFdPath)) {
          pinnedBasePath = procFdPath;
        }
      } catch {
        pinnedBasePath = baseDataDir;
      }
    }
    if (isTestEnv) {
      options?.testOnPinnedBeforeWrite?.();
    }
    const result = fn({
      dirFd,
      pinnedBasePath,
      expectedIdentity: effectiveIdentity,
    });
    let postMismatchDetail = '';
    try {
      const postPathStat = fs.lstatSync(baseDataDir, { bigint: true });
      const postFdStat = fs.fstatSync(dirFd, { bigint: true });
      const postRealPath = fs.realpathSync.native(baseDataDir);
      if (
        postPathStat.isSymbolicLink() ||
        !postPathStat.isDirectory() ||
        postPathStat.dev !== postFdStat.dev ||
        postPathStat.ino !== postFdStat.ino ||
        postFdStat.dev.toString() !== effectiveIdentity.dev ||
        postFdStat.ino.toString() !== effectiveIdentity.ino ||
        !postRealPath ||
        hasMigrationQuarantinePathSegment(postRealPath) ||
        resolveCanonicalPath(postRealPath) !== resolveCanonicalPath(baseDataDir)
      ) {
        postMismatchDetail = '目录身份或规范路径变化';
      }
    } catch (postErr) {
      postMismatchDetail = postErr instanceof Error ? postErr.message : String(postErr);
    }
    if (postMismatchDetail) {
      try {
        options?.onPostCheckError?.(result, dirFd);
      } catch {
        // ignore cleanup failure
      }
      const outErr = storageIsolationError(
        `${operationLabel}被拒绝：写入完成前后检测到目录被替换或不可达（${postMismatchDetail}）：${baseDataDir}`,
      );
      (outErr as { rejectedDataDir?: string }).rejectedDataDir = path.resolve(baseDataDir);
      throw outErr;
    }
    succeeded = true;
    return result;
  } finally {
    if (dirFd !== null && !(succeeded && options?.keepDirFdOpenOnSuccess === true)) {
      try {
        fs.closeSync(dirFd);
      } catch {
        // ignore close error
      }
    }
  }
}

export function acquireRuntimeWriterLease(
  baseDataDir: string,
  purpose: string,
  options?: {
    nowMs?: number;
    /** 仅测试用：在租约文件发布后、二次校验前触发以模拟并发迁移锁竞争。 */
    onAfterPublishBeforeRecheck?: () => void;
    /** S06：当来源为 local-config 时，绑定并在钉住目录内核身份后发布租约。 */
    localConfigCheck?: AssertDataDirWritableOptions;
    /** 仅测试用：内核钉住目录后、首次写入租约目录前触发。 */
    testOnPinnedBeforeWrite?: () => void;
  },
): RuntimeWriterLeaseHandle {
  const normalizedPurpose = purpose.trim() || 'runtime-write';
  const expectedIdForPin = options?.localConfigCheck?.expectedLocalConfigIdentity;
  return withPinnedLocalConfigDataDir(
    baseDataDir,
    expectedIdForPin,
    normalizedPurpose,
    (baseCtx) => {
      // 1) 发布前快速校验（含 local-config 二次核身）
      assertDataDirWritableForRuntime(
        baseDataDir,
        normalizedPurpose,
        options?.localConfigCheck,
      );
      const basePreStat = fs.lstatSync(baseDataDir, { bigint: true });
      if (basePreStat.isSymbolicLink() || !basePreStat.isDirectory()) {
        throw storageIsolationError(
          `${normalizedPurpose}被拒绝：数据目录路径为符号链接或非目录（${baseDataDir}）`,
        );
      }

      // 2) 创建并在内核身份锚定下原子发布租约文件（临时文件非 .json 后缀，避免被扫描到半写入内容）
      const leasesDirLogical = path.join(baseDataDir, RUNTIME_WRITER_LEASES_DIR);
      const leasesDirPinned = path.join(baseCtx.pinnedBasePath, RUNTIME_WRITER_LEASES_DIR);
      tryCreateDirExclusively(leasesDirPinned);
      const leasesPreStat = fs.lstatSync(leasesDirLogical, { bigint: true });
      if (leasesPreStat.isSymbolicLink() || !leasesPreStat.isDirectory()) {
        throw storageIsolationError(
          `${normalizedPurpose}被拒绝：租约目录路径为符号链接或非目录（${leasesDirLogical}）`,
        );
      }
      const leasesDirId: KernelObjectIdentity = {
        dev: leasesPreStat.dev.toString(),
        ino: leasesPreStat.ino.toString(),
      };
      const realLeasesPre = fs.realpathSync.native(leasesDirLogical);
      const realBasePre = fs.realpathSync.native(baseDataDir);
      if (
        resolveCanonicalPath(realLeasesPre) !==
        resolveCanonicalPath(path.join(realBasePre, RUNTIME_WRITER_LEASES_DIR))
      ) {
        throw storageIsolationError(
          `${normalizedPurpose}被拒绝：租约目录在发布前即存在符号链接或路径逃逸（${leasesDirLogical}）`,
        );
      }

      return withPinnedLocalConfigDataDir(
        leasesDirLogical,
        leasesDirId,
        `${normalizedPurpose}:leases-dir`,
        (leasesCtx) => {
          const nowMs = options?.nowMs ?? Date.now();
          const nonce = crypto.randomUUID().slice(0, 12);
          const leaseName = `${process.pid}-${nowMs}-${nonce}.json`;
          const leasePath = path.join(leasesDirLogical, leaseName);
          const leasePinnedPath = path.join(leasesCtx.pinnedBasePath, leaseName);
          const tmpPinnedPath = path.join(leasesCtx.pinnedBasePath, `.lease.tmp-${process.pid}-${nonce}`);
          const payload: ParsedRuntimeWriterLease = {
            pid: process.pid,
            purpose: normalizedPurpose,
            acquiredAt: new Date(nowMs).toISOString(),
          };
          const serialized = `${JSON.stringify(payload, null, 2)}\n`;

          const leaseNoFollow = fs.constants.O_NOFOLLOW ?? 0;
          const fd = fs.openSync(
            tmpPinnedPath,
            fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | leaseNoFollow,
            0o600,
          );
          let leaseFileId: KernelObjectIdentity;
          try {
            fs.writeFileSync(fd, serialized, 'utf8');
            fs.fsyncSync(fd);
            const tmpFstat = fs.fstatSync(fd, { bigint: true });
            leaseFileId = {
              dev: tmpFstat.dev.toString(),
              ino: tmpFstat.ino.toString(),
            };
          } finally {
            fs.closeSync(fd);
          }

          try {
            fs.linkSync(tmpPinnedPath, leasePinnedPath);
          } finally {
            try {
              fs.rmSync(tmpPinnedPath, { force: true });
            } catch {
              // ignore temp cleanup error
            }
          }

          const safeUnlinkOwnedLease = (): void => {
            try {
              const curLeasesStat = fs.lstatSync(leasesDirLogical, { bigint: true });
              if (
                curLeasesStat.isSymbolicLink() ||
                !curLeasesStat.isDirectory() ||
                curLeasesStat.dev.toString() !== leasesDirId.dev ||
                curLeasesStat.ino.toString() !== leasesDirId.ino
              ) {
                return;
              }
              const curFileStat = fs.lstatSync(leasePath, { bigint: true });
              if (
                curFileStat.isSymbolicLink() ||
                !curFileStat.isFile() ||
                curFileStat.dev.toString() !== leaseFileId.dev ||
                curFileStat.ino.toString() !== leaseFileId.ino
              ) {
                return;
              }
              fs.rmSync(leasePath, { force: true });
            } catch {
              // ignore release/cleanup error
            }
          };

          // 3) Dekker 内存屏障：发布租约后立即二次核验目录身份、租约文件身份与迁移状态
          try {
            options?.onAfterPublishBeforeRecheck?.();
            const basePostStat = fs.lstatSync(baseDataDir, { bigint: true });
            const leasesPostStat = fs.lstatSync(leasesDirLogical, { bigint: true });
            const leaseFilePostStat = fs.lstatSync(leasePath, { bigint: true });
            const realLeasesDir = fs.realpathSync.native(leasesDirLogical);
            const realBaseDir = fs.realpathSync.native(baseDataDir);
            if (
              basePostStat.isSymbolicLink() ||
              !basePostStat.isDirectory() ||
              basePostStat.dev !== basePreStat.dev ||
              basePostStat.ino !== basePreStat.ino ||
              leasesPostStat.isSymbolicLink() ||
              !leasesPostStat.isDirectory() ||
              leasesPostStat.dev !== leasesPreStat.dev ||
              leasesPostStat.ino !== leasesPreStat.ino ||
              leaseFilePostStat.isSymbolicLink() ||
              !leaseFilePostStat.isFile() ||
              leaseFilePostStat.nlink !== 1n ||
              leaseFilePostStat.dev.toString() !== leaseFileId.dev ||
              leaseFilePostStat.ino.toString() !== leaseFileId.ino ||
              resolveCanonicalPath(realLeasesDir) !==
                resolveCanonicalPath(path.join(realBaseDir, RUNTIME_WRITER_LEASES_DIR))
            ) {
              throw storageIsolationError(
                `${normalizedPurpose}被拒绝：租约目录或租约条目在发布后发生身份替换或路径逃逸（${leasesDirLogical}）`,
              );
            }
            assertDataDirWritableForRuntime(
              baseDataDir,
              normalizedPurpose,
              options?.localConfigCheck,
            );
          } catch (err) {
            safeUnlinkOwnedLease();
            throw err;
          }

          let released = false;
          return {
            leasePath,
            release: () => {
              if (released) {
                return;
              }
              released = true;
              safeUnlinkOwnedLease();
            },
          };
        },
      );
    },
    {
      pinIfExistingWithoutConfigIdentity: true,
      testOnPinnedBeforeWrite: options?.testOnPinnedBeforeWrite,
    },
  );
}

export function listLiveRuntimeWriterLeases(
  baseDataDir: string,
  options?: {
    excludePid?: number;
    nowMs?: number;
    corruptGraceMs?: number;
    expectedBaseIdentity?: KernelObjectIdentity;
  },
): RuntimeWriterLeaseRecord[] {
  const basePreStat = fs.lstatSync(baseDataDir, { bigint: true });
  if (
    basePreStat.isSymbolicLink() ||
    !basePreStat.isDirectory() ||
    (options?.expectedBaseIdentity &&
      (basePreStat.dev.toString() !== options.expectedBaseIdentity.dev ||
        basePreStat.ino.toString() !== options.expectedBaseIdentity.ino))
  ) {
    throw storageIsolationError(
      `运行时写租约检查被拒绝：数据目录内核身份异常或被替换（${baseDataDir}）`,
    );
  }
  const leasesDir = path.join(baseDataDir, RUNTIME_WRITER_LEASES_DIR);
  let dirStat: fs.Stats | fs.BigIntStats;
  try {
    dirStat = fs.lstatSync(leasesDir, { bigint: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
      let basePostStat: fs.BigIntStats;
      try {
        basePostStat = fs.lstatSync(baseDataDir, { bigint: true });
      } catch (postErr) {
        throw storageIsolationError(
          `运行时写租约扫描结束复核失败（数据目录在扫描期间消失或不可达）：${
            postErr instanceof Error ? postErr.message : String(postErr)
          }`,
        );
      }
      if (
        basePostStat.isSymbolicLink() ||
        !basePostStat.isDirectory() ||
        basePostStat.dev !== basePreStat.dev ||
        basePostStat.ino !== basePreStat.ino
      ) {
        throw storageIsolationError(
          `运行时写租约扫描结束复核失败：数据目录内核身份在扫描期间发生变化（${baseDataDir}）`,
        );
      }
      return [];
    }
    throw storageIsolationError(
      `无法检查运行时写租约目录状态（${leasesDir}）：${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw storageIsolationError(
      `运行时写租约目录路径不是有效文件夹（${leasesDir}），已按 fail-closed 中止`,
    );
  }
  const preLeasesDev = dirStat.dev;
  const preLeasesIno = dirStat.ino;

  let entries: string[];
  try {
    entries = fs.readdirSync(leasesDir);
  } catch (err) {
    throw storageIsolationError(
      `无法枚举运行时写租约目录（${leasesDir}）：${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const nowMs = options?.nowMs ?? Date.now();
  const corruptGraceMs =
    options?.corruptGraceMs ?? DEFAULT_MIGRATION_LOCK_CORRUPT_GRACE_MS;
  const active: RuntimeWriterLeaseRecord[] = [];
  const noFollowFlag = fs.constants.O_NOFOLLOW ?? 0;

  for (const entryName of entries) {
    if (!entryName.toLowerCase().endsWith('.json')) {
      continue;
    }
    const leasePath = path.join(leasesDir, entryName);
    let stat: fs.BigIntStats;
    try {
      stat = fs.lstatSync(leasePath, { bigint: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
        continue;
      }
      throw storageIsolationError(
        `无法检查运行时写租约文件状态（${leasePath}）：${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw storageIsolationError(
        `运行时写租约条目不是普通文件（可能被目录占位或符号链接篡改）：${leasePath}`,
      );
    }

    let raw: string;
    let leaseFd: number | null = null;
    try {
      leaseFd = fs.openSync(leasePath, fs.constants.O_RDONLY | noFollowFlag);
      const fdStat = fs.fstatSync(leaseFd, { bigint: true });
      if (!fdStat.isFile() || fdStat.dev !== stat.dev || fdStat.ino !== stat.ino) {
        throw storageIsolationError(
          `运行时写租约文件在读取时发生身份替换（${leasePath}）`,
        );
      }
      raw = fs.readFileSync(leaseFd, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
        continue;
      }
      if (isCoreError(err)) {
        throw err;
      }
      throw storageIsolationError(
        `无法读取运行时写租约文件内容（${leasePath}）：${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      if (leaseFd !== null) {
        try {
          fs.closeSync(leaseFd);
        } catch {
          // ignore close error
        }
      }
    }

    const parsed = parseRuntimeWriterLeasePayload(raw);
    if (parsed !== null) {
      if (!isProcessAlive(parsed.pid)) {
        try {
          const curStat = fs.lstatSync(leasePath, { bigint: true });
          if (!curStat.isSymbolicLink() && curStat.isFile() && curStat.dev === stat.dev && curStat.ino === stat.ino) {
            fs.rmSync(leasePath, { force: true });
          }
        } catch {
          // ignore dead lease cleanup error
        }
        continue;
      }
      if (options?.excludePid !== undefined && parsed.pid === options.excludePid) {
        continue;
      }
      active.push({
        leasePath,
        pid: parsed.pid,
        purpose: parsed.purpose,
        acquiredAt: parsed.acquiredAt,
      });
    } else if (nowMs - Number(stat.mtimeMs) > corruptGraceMs) {
      try {
        const curStat = fs.lstatSync(leasePath, { bigint: true });
        if (!curStat.isSymbolicLink() && curStat.isFile() && curStat.dev === stat.dev && curStat.ino === stat.ino) {
          fs.rmSync(leasePath, { force: true });
        }
      } catch {
        // ignore corrupt lease cleanup error
      }
    } else {
      // 损坏文件仍在宽限期内：保守按未知外部活跃租约处理
      active.push({
        leasePath,
        pid: 0,
        purpose: 'unknown-corrupt-lease-in-grace',
        acquiredAt: new Date(Number(stat.mtimeMs)).toISOString(),
      });
    }
  }

  let basePostStat: fs.BigIntStats;
  let postLeasesStat: fs.BigIntStats;
  try {
    basePostStat = fs.lstatSync(baseDataDir, { bigint: true });
    postLeasesStat = fs.lstatSync(leasesDir, { bigint: true });
  } catch (postErr) {
    throw storageIsolationError(
      `运行时写租约扫描结束复核失败（目录在扫描期间消失或不可达）：${
        postErr instanceof Error ? postErr.message : String(postErr)
      }`,
    );
  }
  if (
    basePostStat.isSymbolicLink() ||
    !basePostStat.isDirectory() ||
    basePostStat.dev !== basePreStat.dev ||
    basePostStat.ino !== basePreStat.ino ||
    postLeasesStat.isSymbolicLink() ||
    !postLeasesStat.isDirectory() ||
    postLeasesStat.dev !== preLeasesDev ||
    postLeasesStat.ino !== preLeasesIno
  ) {
    throw storageIsolationError(
      `运行时写租约扫描结束复核失败：租约目录或数据目录内核身份在扫描期间发生变化（${leasesDir}）`,
    );
  }

  return active;
}
