import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { storageIsolationError, validationError } from '../core/errors.js';
import {
  TEST_DIR_MARKER_FILE,
  isPathSameOrInside,
  resolveAppDataSubdirs,
  resolveCanonicalPath,
} from '../core/paths.js';
import type { DataDirMigrationPreview, DataDirMigrationResult } from '../shared/desktop.js';
import {
  MIGRATION_CLEANUP_QUARANTINE_PREFIX,
  MIGRATION_COMMITTED_FILE_NAME,
  MIGRATION_LOCK_FILE_NAME,
  MIGRATION_LOCK_MUTEX_FILE_NAME,
  MIGRATION_PENDING_FILE_NAME,
  RUNTIME_WRITER_LEASES_DIR,
  acquireMigrationLock,
  computeFileSizeAndSha256,
  hasMigrationQuarantinePathSegment,
  listLiveRuntimeWriterLeases,
  readKernelObjectIdentity,
  readLocalConfigDataDir,
  rollbackOwnedMigrationTargetByPendingManifest,
  sealMigrationLockPermanentReadOnly,
  writeMigrationCommittedMarker,
  type HostDataLayout,
  type KernelObjectIdentity,
  type MigrationPendingDirEntry,
  type MigrationPendingFileEntry,
  type MigrationPendingPayload,
} from './data-dir.js';

const sqliteRequire = createRequire(import.meta.url);

function isChildPidAliveSync(pid: number | undefined): boolean {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return code === 'EPERM';
  }
}

export interface DataDirMigrationPreviewInput {
  layout: HostDataLayout;
  targetDir: string;
  localConfigPath: string;
  workspaceRoots: readonly string[];
  activeTaskCount: number;
}

export interface CopiedMigrationFileInfo {
  relativePath: string;
  targetPath: string;
  size: number;
  sha256: string;
}

export interface ExecuteDataDirMigrationInput extends DataDirMigrationPreviewInput {
  walCheckpoint: () => { busy: number; log: number; checkpointed: number };
  /** P0-04：在最终 walCheckpoint 前冻结宿主所有新写入并排空延迟写。 */
  freezeWrites?: () => void;
  /** S06：walCheckpoint 完成后立即将旧 SQLite 连接锁定为 query_only，防止提交窗内直写库旁路。 */
  lockStorageReadOnly?: () => void;
  /** P0-04：迁移失败回滚时恢复宿主写入（成功提交后保持冻结只读直至重启）。 */
  unfreezeWrites?: () => void;
  /** S06：写入 .migration.lock permanentReadOnly 后、切 local-config.json 前触发（供崩溃恢复实测）。 */
  onAfterSealBeforeConfigSwitch?: () => void;
  /** S06：local-config.json 原子切换成功后立即触发，确保旧库在 committed marker 落盘前即锁 query_only。 */
  onLocalConfigSwitched?: () => void;
  /** P0-04：迁移成功提交并锁定只读状态后的回调。 */
  onMigrationCommitted?: (result: DataDirMigrationResult) => void;
  /** 测试用钩子：在提交 localConfigPath 之前检查或模拟目标文件篡改。 */
  beforeCommitVerify?: (ctx: {
    targetDataDir: string;
    copiedFiles: readonly CopiedMigrationFileInfo[];
  }) => void;
  /** 仅测试用（需 VITEST/NODE_ENV=test）：预检通过后、锁定目标父目录与创建 stagingDir 前触发。 */
  onAfterPreviewBeforeStaging?: () => void;
  /** 仅测试用（需 VITEST/NODE_ENV=test）：移除既为空目标目录后、改名就位前触发。 */
  onAfterRemoveEmptyTargetBeforeRename?: () => void;
  /** 仅测试用（需 VITEST/NODE_ENV=test）：进入 catch 回滚块、清理 staging/建壳前触发（用于验证父目录锁仍持有）。 */
  onBeforeCatchCleanup?: () => void;
  /** 仅测试用（需 VITEST/NODE_ENV=test）：覆盖父目录锁分支平台以跨平台实证 POSIX 前置防建与边界核验。 */
  testParentPinPlatformOverride?: NodeJS.Platform;
  /** 仅测试用（需 VITEST/NODE_ENV=test）：覆盖内核锁子进程可执行文件路径，以实证 spawn 异常失败安全收敛。 */
  testPinExecutablePath?: string;
  /** 仅测试用（需 VITEST/NODE_ENV=test）：透传给即时失败回滚以注入建壳失败等故障。 */
  testRollbackPostQuarantineFault?: Parameters<
    typeof rollbackOwnedMigrationTargetByPendingManifest
  >[0]['testPostQuarantineFault'];
  /** 仅测试用（需 VITEST/NODE_ENV=test）：Win32 改名 staging->target 后、打开 .migration.pending 句柄前注入竞态。 */
  testAfterRenameBeforePendingOpen?: { readyFile: string; continueFile: string };
  /** 仅测试用（需 VITEST/NODE_ENV=test）：模拟原子提交收尾句柄删除 .migration.pending 失败。 */
  testFailFinishCommitPendingDelete?: boolean;
  /** 仅测试用（需 VITEST/NODE_ENV=test）：模拟改名后 ack-rename-pin.json 响应损坏/不可解析。 */
  testSimulateRenameAckCorrupt?: boolean;
  /** 仅测试用（需 VITEST/NODE_ENV=test）：精细模拟改名应答损坏/结构非法/超时后迟到改名/缺失 lockSealed/自相矛盾 ok=true。 */
  testSimulateRenameAckMode?:
    | 'corrupt-json'
    | 'invalid-schema'
    | 'timeout-late-rename'
    | 'missing-lock-sealed'
    | 'contradictory-ok-true'
    | 'contradictory-quarantined';
  /** 仅测试用（需 VITEST/NODE_ENV=test）：自定义 renameAndPinTarget 应答超时时间（ms）。 */
  testRenameAckTimeoutMs?: number;
  /** 仅测试用（需 VITEST/NODE_ENV=test）：模拟改名后 .migration.pending 异常且原地隔离改名亦失败。 */
  testFailPostRenameQuarantine?: boolean;
  /** 仅测试用（需 VITEST/NODE_ENV=test）：local-config 切换后、调用 finishCommitAndDeletePending 前触发。 */
  testOnAfterConfigWriteBeforeFinishCommit?: () => void;
  /** 仅测试用（需 VITEST/NODE_ENV=test）：自定义守护进程退出等待超时（ms）。 */
  testPinStopTimeoutMs?: number;
  /** 仅测试用（需 VITEST/NODE_ENV=test）：模拟释放时跳过强制 kill 以实测未确认停止的 fail-closed 拦截。 */
  testSimulatePinKillFail?: boolean;
  /** 仅测试用（需 VITEST/NODE_ENV=test）：模拟 removeEmptyTargetDir 时锁定守护进程无响应超时。 */
  testSimulateRemoveEmptyPinUnresponsive?: boolean;
  /** 仅测试用（需 VITEST/NODE_ENV=test）：模拟 removeEmptyTargetDir 真实删除空壳目录后应答超时，验证停守后空壳可恢复。 */
  testSimulateRemoveEmptyAfterDeletePinUnresponsive?: boolean;
  /** 仅测试用（需 VITEST/NODE_ENV=test）：模拟 unpinTarget 时锁定守护进程无响应超时。 */
  testSimulateUnpinPinUnresponsive?: boolean;
  /** 仅测试用（需 VITEST/NODE_ENV=test）：模拟 finishCommitAndDeletePending 收尾停守无法确认。 */
  testSimulateFinishCommitStopFail?: boolean;
  /** 仅测试用（需 VITEST/NODE_ENV=test）：模拟 finishCommitAndDeletePending 命令 ACK 无响应超时。 */
  testSimulateFinishCommitAckTimeout?: boolean;
}

interface SourceFileEntry {
  relativePath: string;
  sourcePath: string;
  size: number;
}

const ELECTRON_USERDATA_DIR_NAME = 'electron-userdata';
const ELECTRON_USERDATA_PERSISTENT_FILES = new Set(['local state', 'preferences']);

export const APP_DATA_MARKER_FILE_NAME = '.appdata-marker';
export const APP_DATA_MARKER_SCHEMA_VERSION_V3 = 3;
export const APP_DATA_MARKER_APP_ID = 'com.jiushililu.desktop';

export const APP_DATA_ALLOWED_SUBDIRS = [
  'storage',
  'credentials',
  'config',
  'logs',
  'plugins',
  'plugin-data',
  'electron-userdata',
  'default-workspace',
  'schedules',
  'mcp',
  'hooks',
  'skills',
  'commands',
  'agents',
  'updates',
  'memory',
  'tmp',
  'cache',
  '.runtime-writer-leases',
] as const;

export const APP_DATA_ALLOWED_ROOT_FILES = [
  '.appdata-marker',
  '.migration.lock',
  '.migration.lock.mutex',
  '.migration.committed',
  '.jiushililu-test-dir',
  '.test-local-config.json',
  'personal-schedules.json',
  'local-config.json',
  'config.json',
  'settings.json',
  'window-state.json',
] as const;

const ALLOWED_SUBDIR_CANONICAL = new Map<string, string>(
  APP_DATA_ALLOWED_SUBDIRS.map((name) => [name.toLowerCase(), name]),
);
const ALLOWED_ROOT_FILE_CANONICAL = new Map<string, string>(
  APP_DATA_ALLOWED_ROOT_FILES.map((name) => [name.toLowerCase(), name]),
);

// S28：仅按明确相对路径排除已知运行时瞬态项，绝不对用户工作区/插件目录或根级 lockfile/storage/.tmp-* 泛化过滤
const EXCLUDED_ROOT_RUNTIME_ENTRIES = new Set([
  APP_DATA_MARKER_FILE_NAME.toLowerCase(),
  MIGRATION_LOCK_FILE_NAME.toLowerCase(),
  MIGRATION_LOCK_MUTEX_FILE_NAME.toLowerCase(),
  `${MIGRATION_LOCK_MUTEX_FILE_NAME.toLowerCase()}-journal`,
  `${MIGRATION_LOCK_MUTEX_FILE_NAME.toLowerCase()}-wal`,
  `${MIGRATION_LOCK_MUTEX_FILE_NAME.toLowerCase()}-shm`,
  MIGRATION_PENDING_FILE_NAME.toLowerCase(),
  MIGRATION_COMMITTED_FILE_NAME.toLowerCase(),
  '.migration-committed.json',
  RUNTIME_WRITER_LEASES_DIR.toLowerCase(),
  '.test-local-config.json',
  'singletonlock',
  'singletoncookie',
  'singletonsocket',
]);

const EXCLUDED_STORAGE_RUNTIME_FILES = new Set([
  'storage/jiushililu.db-wal',
  'storage/jiushililu.db-shm',
  'storage/jiushililu.db-journal',
]);

function normalizeRelativePath(relPath: string): string {
  return relPath.replace(/\\/g, '/').replace(/^\/+/, '');
}

function isKnownStorageRuntimeTempFile(normalized: string): boolean {
  return EXCLUDED_STORAGE_RUNTIME_FILES.has(normalized);
}

function isExcludedRuntimeRelativePath(
  relPath: string,
  entryKind: { isFile: boolean; isDirectory: boolean },
): boolean {
  const normalized = normalizeRelativePath(relPath).toLowerCase();
  if (!normalized) {
    return false;
  }

  // 根目录已知运行时瞬态项与原子写临时文件
  if (!normalized.includes('/')) {
    if (
      (entryKind.isFile || entryKind.isDirectory) &&
      EXCLUDED_ROOT_RUNTIME_ENTRIES.has(normalized)
    ) {
      return true;
    }
    if (
      entryKind.isFile &&
      (normalized.startsWith(`${MIGRATION_LOCK_FILE_NAME.toLowerCase()}.tmp-`) ||
        normalized.startsWith(`${APP_DATA_MARKER_FILE_NAME.toLowerCase()}.tmp-`) ||
        normalized.startsWith(`${MIGRATION_PENDING_FILE_NAME.toLowerCase()}.tmp-`) ||
        (normalized.startsWith(`${MIGRATION_COMMITTED_FILE_NAME.toLowerCase()}.`) &&
          normalized.endsWith('.tmp')) ||
        normalized.startsWith('.jsll-write-probe-'))
    ) {
      return true;
    }
    return false;
  }

  // 跨进程写租约目录全部属于运行时瞬态
  if (
    (entryKind.isFile || entryKind.isDirectory) &&
    normalized.startsWith(`${RUNTIME_WRITER_LEASES_DIR.toLowerCase()}/`)
  ) {
    return true;
  }

  // S28：仅当目标条目确认是普通文件且命中明确已知的 SQLite 瞬态常规文件时才排除
  if (entryKind.isFile && isKnownStorageRuntimeTempFile(normalized)) {
    return true;
  }

  // electron-userdata/ 下的已知 Chromium 锁与缓存路径（外加下方白名单限制）
  if (
    (entryKind.isFile || entryKind.isDirectory) &&
    (normalized === `${ELECTRON_USERDATA_DIR_NAME}/singletonlock` ||
      normalized === `${ELECTRON_USERDATA_DIR_NAME}/singletoncookie` ||
      normalized === `${ELECTRON_USERDATA_DIR_NAME}/singletonsocket` ||
      normalized === `${ELECTRON_USERDATA_DIR_NAME}/lockfile` ||
      normalized === `${ELECTRON_USERDATA_DIR_NAME}/cache` ||
      normalized.startsWith(`${ELECTRON_USERDATA_DIR_NAME}/cache/`))
  ) {
    return true;
  }

  return false;
}

function isValidSingleSegmentName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value !== '.' &&
    value !== '..' &&
    !value.includes('/') &&
    !value.includes('\\') &&
    !value.includes(':')
  );
}

interface ValidatedAppDataMarkerV3 {
  schemaVersion: number;
  appId: string;
  createdEmpty: true;
  ownedSubdirs: string[];
  ownedFiles: string[];
}

function readValidSourceAppDataMarkerV3(
  sourceBaseDir: string,
): ValidatedAppDataMarkerV3 | null {
  const markerPath = path.join(sourceBaseDir, APP_DATA_MARKER_FILE_NAME);
  try {
    const markerStat = fs.lstatSync(markerPath);
    if (markerStat.isSymbolicLink() || !markerStat.isFile()) {
      return null;
    }
    const parsed = JSON.parse(fs.readFileSync(markerPath, 'utf8')) as {
      schemaVersion?: unknown;
      appId?: unknown;
      createdEmpty?: unknown;
      ownedSubdirs?: unknown;
      ownedFiles?: unknown;
    };
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      Array.isArray(parsed) ||
      typeof parsed.schemaVersion !== 'number' ||
      !Number.isInteger(parsed.schemaVersion) ||
      parsed.schemaVersion < APP_DATA_MARKER_SCHEMA_VERSION_V3 ||
      parsed.appId !== APP_DATA_MARKER_APP_ID ||
      parsed.createdEmpty !== true ||
      !Array.isArray(parsed.ownedSubdirs) ||
      !Array.isArray(parsed.ownedFiles)
    ) {
      return null;
    }

    const ownedSubdirs: string[] = [];
    for (const item of parsed.ownedSubdirs) {
      if (!isValidSingleSegmentName(item)) {
        return null;
      }
      const canonical = ALLOWED_SUBDIR_CANONICAL.get(item.toLowerCase());
      if (!canonical) {
        return null;
      }
      ownedSubdirs.push(canonical);
    }

    const ownedFiles: string[] = [];
    for (const item of parsed.ownedFiles) {
      if (!isValidSingleSegmentName(item)) {
        return null;
      }
      const canonical = ALLOWED_ROOT_FILE_CANONICAL.get(item.toLowerCase());
      if (!canonical) {
        return null;
      }
      ownedFiles.push(canonical);
    }

    return {
      schemaVersion: parsed.schemaVersion,
      appId: APP_DATA_MARKER_APP_ID,
      createdEmpty: true,
      ownedSubdirs,
      ownedFiles,
    };
  } catch {
    return null;
  }
}

function writeStagingAppDataMarkerV3(sourceBaseDir: string, stagingDir: string): void {
  const stagingMarkerPath = path.join(stagingDir, APP_DATA_MARKER_FILE_NAME);
  const sourceMarker = readValidSourceAppDataMarkerV3(sourceBaseDir);

  if (!sourceMarker) {
    // S08：源目录无合法 v3 .appdata-marker 时严禁给暂存区生成标记；
    // 若暂存区意外存在旧版或无效标记，立即移除以保持未打标安全态。
    if (tryLstatSync(stagingMarkerPath) !== null) {
      fs.rmSync(stagingMarkerPath, { recursive: true, force: true });
    }
    return;
  }

  const stagingExistingSubdirs = new Set<string>();
  const stagingExistingRootFiles = new Set<string>();

  const topEntries = fs.readdirSync(stagingDir, { withFileTypes: true });
  for (const entry of topEntries) {
    const lower = entry.name.toLowerCase();
    if (entry.isDirectory()) {
      stagingExistingSubdirs.add(lower);
    } else if (entry.isFile()) {
      stagingExistingRootFiles.add(lower);
    }
  }

  const sourceOwnedSubdirsSet = new Set(sourceMarker.ownedSubdirs.map((s) => s.toLowerCase()));
  const sourceOwnedFilesSet = new Set(sourceMarker.ownedFiles.map((f) => f.toLowerCase()));

  const ownedSubdirs = APP_DATA_ALLOWED_SUBDIRS.filter(
    (name) =>
      sourceOwnedSubdirsSet.has(name.toLowerCase()) &&
      stagingExistingSubdirs.has(name.toLowerCase()),
  );
  const ownedFiles = APP_DATA_ALLOWED_ROOT_FILES.filter(
    (name) =>
      name === APP_DATA_MARKER_FILE_NAME ||
      (sourceOwnedFilesSet.has(name.toLowerCase()) &&
        stagingExistingRootFiles.has(name.toLowerCase())),
  );

  const payload = `${JSON.stringify(
    {
      schemaVersion: APP_DATA_MARKER_SCHEMA_VERSION_V3,
      appId: APP_DATA_MARKER_APP_ID,
      createdEmpty: true,
      ownedSubdirs,
      ownedFiles,
      updatedAt: new Date().toISOString(),
    },
    null,
    2,
  )}\n`;

  if (tryLstatSync(stagingMarkerPath) !== null) {
    fs.rmSync(stagingMarkerPath, { recursive: true, force: true });
  }
  const tmpMarkerPath = path.join(
    stagingDir,
    `${APP_DATA_MARKER_FILE_NAME}.tmp-${process.pid}-${crypto.randomUUID().slice(0, 8)}`,
  );
  const fd = fs.openSync(tmpMarkerPath, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, payload, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(tmpMarkerPath, stagingMarkerPath);
  } catch (err) {
    try {
      fs.rmSync(tmpMarkerPath, { force: true });
    } catch {
      // ignore temp cleanup error
    }
    throw err;
  }
}

function getForbiddenSystemDirs(): string[] {
  const dirs: string[] = [];
  const execDir = path.dirname(process.execPath);
  if (execDir) {
    dirs.push(execDir);
  }
  if (process.platform === 'win32') {
    const sysDrive = process.env.SystemDrive?.trim() || 'C:';
    const candidates = [
      process.env.SystemRoot,
      process.env.WINDIR,
      process.env.ProgramFiles,
      process.env['ProgramFiles(x86)'],
      process.env.ProgramData,
      path.join(sysDrive, 'Windows'),
      path.join(sysDrive, 'Program Files'),
      path.join(sysDrive, 'Program Files (x86)'),
      path.join(sysDrive, 'ProgramData'),
    ];
    for (const item of candidates) {
      if (item && item.trim().length > 0) {
        dirs.push(path.resolve(item.trim()));
      }
    }
  } else if (process.platform === 'darwin') {
    dirs.push('/System', '/Library', '/Applications', '/usr', '/bin', '/sbin', '/etc');
  } else {
    dirs.push('/usr', '/bin', '/sbin', '/etc', '/var', '/boot', '/proc', '/sys');
  }
  return Array.from(new Set(dirs.map((d) => path.resolve(d))));
}

function collectSourceFiles(
  baseDir: string,
  options: { rejectSymlinks: boolean },
): { files: SourceFileEntry[]; totalBytes: number } {
  const files: SourceFileEntry[] = [];
  let totalBytes = 0;

  if (!fs.existsSync(baseDir)) {
    return { files, totalBytes };
  }

  const walk = (currentDir: string, relPrefix: string): void => {
    const entries = fs.readdirSync(currentDir);
    for (const entryName of entries) {
      const relPath = relPrefix ? path.join(relPrefix, entryName) : entryName;
      const fullPath = path.join(currentDir, entryName);
      const stat = fs.lstatSync(fullPath);

      if (stat.isSymbolicLink()) {
        if (options.rejectSymlinks) {
          const realTarget = resolveSymlinkTarget(fullPath);
          if (!realTarget || !isPathSameOrInside(realTarget, baseDir)) {
            throw storageIsolationError(`数据目录存在逃逸或悬空符号链接，拒绝迁移：${relPath}`);
          }
          throw storageIsolationError(`数据目录不支持包含符号链接，拒绝迁移：${relPath}`);
        }
        continue;
      }

      if (
        isExcludedRuntimeRelativePath(relPath, {
          isFile: stat.isFile(),
          isDirectory: stat.isDirectory(),
        })
      ) {
        continue;
      }

      if (stat.isDirectory()) {
        if (relPrefix === '' && entryName.toLowerCase() === ELECTRON_USERDATA_DIR_NAME) {
          // 仅迁移安全的持久化浏览器元数据（Local State 含 os_crypt 密钥，Preferences 含首选项），
          // 跳过 Chromium 缓存与独占锁目录/文件，防止运行期 EBUSY 与百 MB 缓存膨胀。
          const udEntries = fs.readdirSync(fullPath);
          for (const udName of udEntries) {
            if (!ELECTRON_USERDATA_PERSISTENT_FILES.has(udName.toLowerCase())) {
              continue;
            }
            const udFullPath = path.join(fullPath, udName);
            const udRelPath = path.join(relPath, udName);
            const udStat = fs.lstatSync(udFullPath);
            if (udStat.isSymbolicLink()) {
              if (options.rejectSymlinks) {
                const realTarget = resolveSymlinkTarget(udFullPath);
                if (!realTarget || !isPathSameOrInside(realTarget, baseDir)) {
                  throw storageIsolationError(`数据目录存在逃逸或悬空符号链接，拒绝迁移：${udRelPath}`);
                }
                throw storageIsolationError(`数据目录不支持包含符号链接，拒绝迁移：${udRelPath}`);
              }
              continue;
            }
            if (udStat.isFile()) {
              files.push({
                relativePath: udRelPath,
                sourcePath: udFullPath,
                size: udStat.size,
              });
              totalBytes += udStat.size;
            }
          }
          continue;
        }
        walk(fullPath, relPath);
      } else if (stat.isFile()) {
        files.push({
          relativePath: relPath,
          sourcePath: fullPath,
          size: stat.size,
        });
        totalBytes += stat.size;
      }
    }
  };

  walk(baseDir, '');
  return { files, totalBytes };
}

function tryLstatSync(targetPath: string): fs.Stats | null {
  try {
    return fs.lstatSync(targetPath);
  } catch {
    return null;
  }
}

type LstatProbeResult =
  | { status: 'exists'; stat: fs.Stats }
  | { status: 'enoent' }
  | { status: 'error'; error: unknown };

function probeLstatSync(targetPath: string): LstatProbeResult {
  try {
    return { status: 'exists', stat: fs.lstatSync(targetPath) };
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
      return { status: 'enoent' };
    }
    return { status: 'error', error: err };
  }
}

function resolveSymlinkTarget(linkPath: string): string | null {
  try {
    return fs.realpathSync(linkPath);
  } catch {
    return null;
  }
}

function probeWritableDir(dirPath: string): boolean {
  const probeFile = path.join(dirPath, `.jsll-write-probe-${crypto.randomUUID()}`);
  try {
    fs.writeFileSync(probeFile, 'probe\n', 'utf8');
    fs.unlinkSync(probeFile);
    return true;
  } catch {
    try {
      if (fs.existsSync(probeFile)) {
        fs.unlinkSync(probeFile);
      }
    } catch {
      // ignore probe cleanup error
    }
    return false;
  }
}

function findNearestExistingAncestor(targetPath: string): string | null {
  let cursor = path.dirname(targetPath);
  while (true) {
    if (fs.existsSync(cursor)) {
      return cursor;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return null;
    }
    cursor = parent;
  }
}

function sha256File(filePath: string): { size: number; sha256: string } {
  return computeFileSizeAndSha256(filePath);
}

function collectStagingManifest(stagingDir: string): {
  targetDirIdentity: KernelObjectIdentity;
  files: MigrationPendingFileEntry[];
  directories: MigrationPendingDirEntry[];
} {
  const targetDirIdentity = readKernelObjectIdentity(stagingDir);
  const files: MigrationPendingFileEntry[] = [];
  const directories: MigrationPendingDirEntry[] = [];

  const walk = (dirPath: string, relPrefix: string): void => {
    const names = fs.readdirSync(dirPath).sort();
    for (const name of names) {
      const relPosix = relPrefix ? `${relPrefix}/${name}` : name;
      if (!relPrefix && name.toLowerCase() === MIGRATION_PENDING_FILE_NAME.toLowerCase()) {
        continue;
      }
      const fullPath = path.join(dirPath, name);
      const stat = fs.lstatSync(fullPath, { bigint: true });
      if (stat.isSymbolicLink()) {
        throw validationError(`迁移暂存区包含不受支持的符号链接或联接点：${relPosix}`);
      }
      const dev = stat.dev.toString();
      const ino = stat.ino.toString();
      if (stat.isDirectory()) {
        directories.push({ relativePath: relPosix, dev, ino });
        walk(fullPath, relPosix);
      } else if (stat.isFile()) {
        const digest = computeFileSizeAndSha256(fullPath);
        files.push({
          relativePath: relPosix,
          size: digest.size,
          sha256: digest.sha256,
          dev,
          ino,
        });
      } else {
        throw validationError(`迁移暂存区包含非普通文件/目录条目：${relPosix}`);
      }
    }
  };

  walk(stagingDir, '');
  return { targetDirIdentity, files, directories };
}

function runIntegrityCheckReadOnly(dbPath: string): void {
  const mod = sqliteRequire('node:sqlite') as {
    DatabaseSync?: new (
      filePath: string,
      options?: { readOnly?: boolean },
    ) => {
      prepare(sql: string): { all(): Array<Record<string, unknown>> };
      close(): void;
    };
  };
  if (typeof mod.DatabaseSync !== 'function') {
    throw validationError('当前运行时不支持 node:sqlite，无法校验目标数据库完整性');
  }
  const walPath = `${dbPath}-wal`;
  const shmPath = `${dbPath}-shm`;
  const hadWalBefore = fs.existsSync(walPath);
  const hadShmBefore = fs.existsSync(shmPath);
  const db = new mod.DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db.prepare('PRAGMA integrity_check').all();
    const messages = rows.map((row) => String(Object.values(row)[0] ?? 'unknown'));
    if (messages.length !== 1 || messages[0] !== 'ok') {
      throw validationError(
        `目标数据库完整性校验失败（PRAGMA integrity_check=${messages.slice(0, 3).join('; ') || 'unknown'}）`,
      );
    }
  } finally {
    db.close();
    if (!hadWalBefore) {
      try {
        if (fs.existsSync(walPath) && fs.statSync(walPath).size === 0) {
          fs.unlinkSync(walPath);
        }
      } catch {
        // ignore sidecar cleanup error
      }
    }
    if (!hadShmBefore) {
      try {
        fs.rmSync(shmPath, { force: true });
      } catch {
        // ignore sidecar cleanup error
      }
    }
  }
}

function writeLocalConfigAtomically(
  localConfigPath: string,
  payload: {
    dataDir: string;
    dataDirIdentity?: KernelObjectIdentity;
    migratedFrom: string;
    migratedAt: string;
  },
): void {
  let existing: Record<string, unknown> = {};
  if (fs.existsSync(localConfigPath)) {
    try {
      const raw = fs.readFileSync(localConfigPath, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        existing = parsed as Record<string, unknown>;
      }
    } catch {
      existing = {};
    }
  }

  const nextConfig = {
    ...existing,
    dataDir: payload.dataDir,
    ...(payload.dataDirIdentity ? { dataDirIdentity: payload.dataDirIdentity } : {}),
    migratedFrom: payload.migratedFrom,
    migratedAt: payload.migratedAt,
  };

  const parentDir = path.dirname(localConfigPath);
  fs.mkdirSync(parentDir, { recursive: true });
  const tmpPath = path.join(
    parentDir,
    `${path.basename(localConfigPath)}.${process.pid}.${Date.now()}.tmp`,
  );
  const fd = fs.openSync(tmpPath, 'w', 0o600);
  try {
    fs.writeFileSync(fd, `${JSON.stringify(nextConfig, null, 2)}\n`, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(tmpPath, localConfigPath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore tmp cleanup error
    }
    throw err;
  }
}

interface TargetPathBoundaryInput {
  layout: Pick<HostDataLayout, 'baseDataDir' | 'isTestMode'>;
  localConfigPath: string;
  workspaceRoots: readonly string[];
}

interface PinAckBase {
  ok: boolean;
  error?: string;
  renamedToTarget?: boolean;
  quarantined?: boolean;
  quarantinePath?: string;
  pendingRestored?: boolean;
  lockSealed?: boolean;
  sealError?: string;
  finalParentPath?: string;
  parentDev?: string;
  parentIno?: string;
  dev?: string;
  ino?: string;
}

function parseValidatedPinAck<T extends PinAckBase>(
  ackFile: string,
  targetParentDir: string,
  label: string,
): T {
  let rawAck: string;
  try {
    rawAck = fs.readFileSync(ackFile, 'utf8');
  } catch (readErr) {
    const err = storageIsolationError(
      `${label}读取应答失败（${readErr instanceof Error ? readErr.message : String(readErr)}）：${targetParentDir}`,
    );
    (err as { pinUnresponsive?: boolean }).pinUnresponsive = true;
    throw err;
  } finally {
    try {
      fs.rmSync(ackFile, { force: true });
    } catch {
      // ignore ack cleanup
    }
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawAck);
  } catch (parseErr) {
    const err = storageIsolationError(
      `${label}应答解析失败（${parseErr instanceof Error ? parseErr.message : String(parseErr)}）：${targetParentDir}`,
    );
    (err as { pinUnresponsive?: boolean }).pinUnresponsive = true;
    throw err;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    const err = storageIsolationError(`${label}应答结构无效（非 JSON 对象）：${targetParentDir}`);
    (err as { pinUnresponsive?: boolean }).pinUnresponsive = true;
    throw err;
  }
  const obj = parsed as Record<string, unknown>;
  if (
    typeof obj.ok !== 'boolean' ||
    (obj.error !== undefined && typeof obj.error !== 'string') ||
    (obj.renamedToTarget !== undefined && typeof obj.renamedToTarget !== 'boolean') ||
    (obj.quarantined !== undefined && typeof obj.quarantined !== 'boolean') ||
    (obj.quarantinePath !== undefined && typeof obj.quarantinePath !== 'string') ||
    (obj.pendingRestored !== undefined && typeof obj.pendingRestored !== 'boolean') ||
    (obj.lockSealed !== undefined && typeof obj.lockSealed !== 'boolean') ||
    (obj.sealError !== undefined && typeof obj.sealError !== 'string')
  ) {
    const err = storageIsolationError(`${label}应答字段类型非法：${targetParentDir}`);
    (err as { pinUnresponsive?: boolean }).pinUnresponsive = true;
    throw err;
  }
  if (
    obj.renamedToTarget === true &&
    obj.quarantined !== true &&
    typeof obj.lockSealed !== 'boolean'
  ) {
    const err = storageIsolationError(
      `${label}应答缺少改名未隔离时必需的封锁状态 lockSealed：${targetParentDir}`,
    );
    (err as { pinUnresponsive?: boolean }).pinUnresponsive = true;
    throw err;
  }
  if (
    obj.ok === true &&
    (obj.quarantined === true ||
      obj.lockSealed === false ||
      (typeof obj.error === 'string' && obj.error.length > 0) ||
      (typeof obj.sealError === 'string' && obj.sealError.length > 0))
  ) {
    const err = storageIsolationError(
      `${label}应答出现自相矛盾的成功与失败状态字段：${targetParentDir}`,
    );
    (err as { pinUnresponsive?: boolean }).pinUnresponsive = true;
    throw err;
  }
  if (
    obj.quarantined === true &&
    (obj.ok !== false ||
      obj.renamedToTarget !== true ||
      typeof obj.quarantinePath !== 'string' ||
      obj.quarantinePath.trim().length === 0 ||
      !hasMigrationQuarantinePathSegment(obj.quarantinePath))
  ) {
    const err = storageIsolationError(
      `${label}应答声明已隔离但缺少合法改名或 quarantinePath 状态：${targetParentDir}`,
    );
    (err as { pinUnresponsive?: boolean }).pinUnresponsive = true;
    throw err;
  }
  return parsed as T;
}

interface MigrationTargetParentPin {
  daemonPid?: number;
  finalParentPath: string;
  parentIdentity: KernelObjectIdentity;
  createStagingDir: (stagingDir: string) => KernelObjectIdentity;
  removeEmptyTargetDir: (effectiveTarget: string) => void;
  restoreEmptyTargetDir: (effectiveTarget: string) => void;
  renameAndPinTarget: (input: {
    stagingDir: string;
    effectiveTarget: string;
    expectedTargetIdentity: KernelObjectIdentity;
    expectedPendingIdentity: KernelObjectIdentity;
    expectedPendingSha256: string;
    expectedNonce?: string;
    testAfterRenameBeforePendingOpen?: { readyFile: string; continueFile: string };
    testSimulateRenameAckCorrupt?: boolean;
    testSimulateRenameAckMode?:
      | 'corrupt-json'
      | 'invalid-schema'
      | 'timeout-late-rename'
      | 'missing-lock-sealed'
      | 'contradictory-ok-true'
      | 'contradictory-quarantined';
    testRenameAckTimeoutMs?: number;
    testFailPostRenameQuarantine?: boolean;
  }) => void;
  unpinTarget: () => void;
  finishCommitAndDeletePending: (
    effectiveTarget: string,
    expectedTargetIdentity: KernelObjectIdentity,
    options?: {
      migrationNonce?: string;
      committedAt?: string;
      testFailFinishCommitPendingDelete?: boolean;
      testSimulateFinishCommitStopFail?: boolean;
      testSimulatePinUnresponsive?: boolean;
    },
  ) => void;
  release: () => boolean;
}

function tryRealpath(targetPath: string): string | null {
  try {
    return fs.realpathSync.native(targetPath);
  } catch {
    return null;
  }
}

function validateTargetPathBoundaries(
  candidateTarget: string,
  input: TargetPathBoundaryInput,
): { blockedReasons: string[]; hasIsolationFailure: boolean } {
  const blockedReasons: string[] = [];
  let hasIsolationFailure = false;
  const realCandidate = tryRealpath(candidateTarget);
  const candidatePaths =
    realCandidate && resolveCanonicalPath(realCandidate) !== resolveCanonicalPath(candidateTarget)
      ? [candidateTarget, realCandidate]
      : [candidateTarget];

  // 1. 禁止磁盘根目录、用户主目录本体、系统目录及应用安装目录
  if (candidatePaths.some((p) => path.dirname(p) === p)) {
    blockedReasons.push(`不能将磁盘根目录设为数据目录：${candidateTarget}`);
  }

  const homeDir = os.homedir();
  const realHome = tryRealpath(homeDir);
  if (
    candidatePaths.some(
      (p) =>
        resolveCanonicalPath(p) === resolveCanonicalPath(homeDir) ||
        (realHome !== null && resolveCanonicalPath(p) === resolveCanonicalPath(realHome)),
    )
  ) {
    blockedReasons.push(`不能将用户主目录本体设为数据目录：${candidateTarget}`);
  }

  const sysDirs = getForbiddenSystemDirs();
  let hitSys = false;
  for (const sysDir of sysDirs) {
    const realSys = tryRealpath(sysDir);
    if (
      candidatePaths.some(
        (p) => isPathSameOrInside(p, sysDir) || (realSys !== null && isPathSameOrInside(p, realSys)),
      )
    ) {
      hitSys = true;
      break;
    }
  }
  if (hitSys) {
    blockedReasons.push(`不能将系统目录或应用安装目录设为数据目录：${candidateTarget}`);
  }

  // 1.5 S06：禁止将迁移回滚隔离暂存区（.jsll-mig-cleanup-*）或其子目录设为迁移目标
  if (candidatePaths.some((p) => hasMigrationQuarantinePathSegment(p))) {
    hasIsolationFailure = true;
    blockedReasons.push(
      `不能将迁移回滚隔离暂存区（${MIGRATION_CLEANUP_QUARANTINE_PREFIX}*）或其子目录设为数据目录：${candidateTarget}`,
    );
  }

  // 2. 自包含互锁
  const realBase = tryRealpath(input.layout.baseDataDir);
  const basePaths =
    realBase && resolveCanonicalPath(realBase) !== resolveCanonicalPath(input.layout.baseDataDir)
      ? [input.layout.baseDataDir, realBase]
      : [input.layout.baseDataDir];
  if (
    candidatePaths.some((cand) =>
      basePaths.some((base) => isPathSameOrInside(cand, base) || isPathSameOrInside(base, cand)),
    )
  ) {
    hasIsolationFailure = true;
    blockedReasons.push(
      `目标目录不能与当前数据目录相同或互相包含：current=${input.layout.baseDataDir}, target=${candidateTarget}`,
    );
  }

  // 3. 工作区隔离双向校验
  const buildProtectedSet = (baseDir: string): string[] => {
    const subdirs = resolveAppDataSubdirs(baseDir);
    return [
      baseDir,
      subdirs.storageDir,
      path.join(subdirs.baseDataDir, 'credentials'),
      subdirs.logsDir,
      subdirs.configPath,
    ];
  };
  const protectedGroups = candidatePaths.map((p) => buildProtectedSet(p));
  for (const ws of input.workspaceRoots) {
    if (typeof ws !== 'string' || ws.trim().length === 0) continue;
    const resolvedWs = path.resolve(ws.trim());
    const realWs = tryRealpath(resolvedWs);
    const wsCandidates =
      realWs && resolveCanonicalPath(realWs) !== resolveCanonicalPath(resolvedWs)
        ? [resolvedWs, realWs]
        : [resolvedWs];
    let overlapped = false;
    for (const targetProtected of protectedGroups) {
      for (const item of targetProtected) {
        for (const wsItem of wsCandidates) {
          if (isPathSameOrInside(item, wsItem) || isPathSameOrInside(wsItem, item)) {
            overlapped = true;
            break;
          }
        }
        if (overlapped) break;
      }
      if (overlapped) break;
    }
    if (overlapped) {
      hasIsolationFailure = true;
      blockedReasons.push(
        `目标数据目录或其受保护子目录不能与工作区重合或互相包含：workspace=${resolvedWs}`,
      );
      break;
    }
  }

  // 4. 测试隔离保护
  if (input.layout.isTestMode) {
    const tmpRoot = os.tmpdir();
    const realTmp = tryRealpath(tmpRoot);
    const isStrictlyInsideDir = (target: string, rootDir: string): boolean =>
      isPathSameOrInside(target, rootDir) &&
      resolveCanonicalPath(target) !== resolveCanonicalPath(rootDir);
    const isNotTmpRootItself = (target: string): boolean =>
      resolveCanonicalPath(target) !== resolveCanonicalPath(tmpRoot) &&
      (realTmp === null || resolveCanonicalPath(target) !== resolveCanonicalPath(realTmp));
    const isStrictlyInsideTmp = (target: string): boolean =>
      isNotTmpRootItself(target) &&
      (isStrictlyInsideDir(target, tmpRoot) ||
        (realTmp !== null && isStrictlyInsideDir(target, realTmp)));
    const targetInTmp = candidatePaths.every((p) => isStrictlyInsideTmp(p));
    const configInTmp = isStrictlyInsideTmp(input.localConfigPath);
    if (!targetInTmp || !configInTmp) {
      hasIsolationFailure = true;
      blockedReasons.push(
        '测试隔离模式下，目标数据目录与本地配置文件必须严格位于系统临时目录（os.tmpdir）内部',
      );
    }
  }

  return { blockedReasons, hasIsolationFailure };
}

export const POSIX_PARENT_PIN_PY = [
  'import errno, hashlib, json, os, shutil, stat, sys, tempfile, time, uuid',
  'plan = json.load(sys.stdin)',
  'deepest = plan["deepestExisting"]',
  'missing = plan["missingSegments"]',
  'q_prefix = plan["quarantinePrefix"]',
  'ready_file = plan["readyFile"]',
  'stop_file = plan["stopFile"]',
  'done_file = plan["doneFile"]',
  'ipc_dir = plan["ipcDir"]',
  'parent_pid = int(plan["parentPid"])',
  'cmd_create_staging = plan["cmdCreateStagingFile"]',
  'ack_create_staging = plan["ackCreateStagingFile"]',
  'cmd_remove_empty = plan["cmdRemoveEmptyFile"]',
  'ack_remove_empty = plan["ackRemoveEmptyFile"]',
  'cmd_rename_pin = plan["cmdRenamePinFile"]',
  'ack_rename_pin = plan["ackRenamePinFile"]',
  'cmd_unpin_target = plan["cmdUnpinTargetFile"]',
  'ack_unpin_target = plan["ackUnpinTargetFile"]',
  'cmd_finish_commit = plan["cmdFinishCommitFile"]',
  'ack_finish_commit = plan["ackFinishCommitFile"]',
  'cmd_restore_empty = plan["cmdRestoreEmptyFile"]',
  'ack_restore_empty = plan["ackRestoreEmptyFile"]',
  'def has_q(p):',
  '  return any(part.startswith(q_prefix) for part in p.split("/") if part)',
  'def write_json_atomically(path_out, obj):',
  '  tmp = path_out + ".tmp"',
  '  fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)',
  '  try:',
  '    os.write(fd, json.dumps(obj, ensure_ascii=False).encode("utf-8"))',
  '    os.fsync(fd)',
  '  finally:',
  '    os.close(fd)',
  '  os.replace(tmp, path_out)',
  'def parent_alive():',
  '  if parent_pid <= 0:',
  '    return False',
  '  try:',
  '    os.kill(parent_pid, 0)',
  '    return True',
  '  except ProcessLookupError:',
  '    return False',
  '  except PermissionError:',
  '    return True',
  'def read_small_bytes(fd):',
  '  os.lseek(fd, 0, os.SEEK_SET)',
  '  chunks = []',
  '  total = 0',
  '  while True:',
  '    chunk = os.read(fd, 16384)',
  '    if not chunk:',
  '      break',
  '    total += len(chunk)',
  '    if total > 16 * 1024 * 1024:',
  '      raise RuntimeError("pending_too_large")',
  '    chunks.append(chunk)',
  '  return b"".join(chunks)',
  'def write_new_exclusive_file(dir_fd, fname, raw_bytes):',
  '  nfd = os.open(fname, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=dir_fd)',
  '  try:',
  '    nst = os.fstat(nfd)',
  '    if not stat.S_ISREG(nst.st_mode) or nst.st_nlink != 1:',
  '      raise RuntimeError("exclusive_file_invalid")',
  '    mv = memoryview(raw_bytes)',
  '    sent = 0',
  '    while sent < len(raw_bytes):',
  '      w = os.write(nfd, mv[sent:])',
  '      if w <= 0:',
  '        raise RuntimeError("short_write")',
  '      sent += w',
  '    os.fsync(nfd)',
  '  finally:',
  '    os.close(nfd)',
  'def is_lock_authorized(raw_bytes, exp_nonce):',
  '  try:',
  '    obj = json.loads(raw_bytes.decode("utf-8"))',
  '  except Exception:',
  '    return False, False',
  '  if not isinstance(obj, dict):',
  '    return False, False',
  '  pid = obj.get("pid")',
  '  nonce = obj.get("nonce")',
  '  acq = obj.get("acquiredAt")',
  '  perm = obj.get("permanentReadOnly")',
  '  if not isinstance(pid, int) or isinstance(pid, bool) or pid <= 0:',
  '    return False, False',
  '  if not isinstance(nonce, str) or not nonce or not isinstance(acq, str) or not acq:',
  '    return False, False',
  '  if perm is True:',
  '    return True, True',
  '  if exp_nonce and nonce == exp_nonce:',
  '    return True, False',
  '  alive = False',
  '  try:',
  '    os.kill(pid, 0)',
  '    alive = True',
  '  except OSError as e:',
  '    alive = (e.errno == errno.EPERM)',
  '  if alive:',
  '    return False, False',
  '  return True, False',
  'def seal_lock_in_dir_fd(dir_fd, fname, raw_bytes, exp_nonce, parent_fd, tname, exp_tdev, exp_tino):',
  '  old_fd = -1',
  '  tmp_fd = -1',
  '  tmp_name = ""',
  '  published = False',
  '  exp_sha = hashlib.sha256(raw_bytes).hexdigest().lower()',
  '  try:',
  '    old_dev = -1',
  '    old_ino = -1',
  '    try:',
  '      old_fd = os.open(fname, os.O_RDWR | os.O_NOFOLLOW, dir_fd=dir_fd)',
  '    except OSError as oe:',
  '      if oe.errno == errno.ENOENT:',
  '        old_fd = -1',
  '      elif oe.errno == errno.EACCES:',
  '        try:',
  '          ro_fd = os.open(fname, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=dir_fd)',
  '        except Exception as ro_e:',
  '          return False, "existing_lock_ro_open_failed:" + str(ro_e)',
  '        try:',
  '          ro_st = os.fstat(ro_fd)',
  '          if not stat.S_ISREG(ro_st.st_mode) or ro_st.st_nlink != 1:',
  '            return False, "existing_lock_not_regular_file"',
  '          ok_ro, is_perm_ro = is_lock_authorized(read_small_bytes(ro_fd), exp_nonce)',
  '          if not ok_ro:',
  '            return False, "existing_lock_unauthorized"',
  '          if is_perm_ro:',
  '            ro_lst = os.lstat(fname, dir_fd=dir_fd)',
  '            d_st = os.fstat(dir_fd)',
  '            t_lst = os.lstat(tname, dir_fd=parent_fd)',
  '            if (stat.S_ISLNK(ro_lst.st_mode) or not stat.S_ISREG(ro_lst.st_mode) or ro_lst.st_nlink != 1 or',
  '                ro_lst.st_dev != ro_st.st_dev or ro_lst.st_ino != ro_st.st_ino or',
  '                str(d_st.st_dev) != exp_tdev or str(d_st.st_ino) != exp_tino or',
  '                str(t_lst.st_dev) != exp_tdev or str(t_lst.st_ino) != exp_tino):',
  '              return False, "existing_lock_identity_mismatch"',
  '            return True, ""',
  '          os.fchmod(ro_fd, 0o600)',
  '          exp_dev, exp_ino = ro_st.st_dev, ro_st.st_ino',
  '        finally:',
  '          os.close(ro_fd)',
  '        try:',
  '          old_fd = os.open(fname, os.O_RDWR | os.O_NOFOLLOW, dir_fd=dir_fd)',
  '        except Exception as re_e:',
  '          return False, "existing_lock_reopen_failed:" + str(re_e)',
  '        re_st = os.fstat(old_fd)',
  '        if not stat.S_ISREG(re_st.st_mode) or re_st.st_nlink != 1 or re_st.st_dev != exp_dev or re_st.st_ino != exp_ino:',
  '          return False, "existing_lock_swapped_after_ro"',
  '      else:',
  '        return False, "existing_lock_open_failed:" + str(oe)',
  '    if old_fd >= 0:',
  '      fcntl.flock(old_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)',
  '      ex_st = os.fstat(old_fd)',
  '      if not stat.S_ISREG(ex_st.st_mode) or ex_st.st_nlink != 1:',
  '        return False, "existing_lock_not_regular_file"',
  '      os.lseek(old_fd, 0, os.SEEK_SET)',
  '      existing_bytes = read_small_bytes(old_fd)',
  '      ok_ex, is_perm_ex = is_lock_authorized(existing_bytes, exp_nonce)',
  '      if not ok_ex:',
  '        return False, "existing_lock_unauthorized"',
  '      old_dev, old_ino = ex_st.st_dev, ex_st.st_ino',
  '      if is_perm_ex:',
  '        l_lst = os.lstat(fname, dir_fd=dir_fd)',
  '        d_st = os.fstat(dir_fd)',
  '        t_lst = os.lstat(tname, dir_fd=parent_fd)',
  '        if (stat.S_ISLNK(l_lst.st_mode) or l_lst.st_dev != old_dev or l_lst.st_ino != old_ino or',
  '            str(d_st.st_dev) != exp_tdev or str(d_st.st_ino) != exp_tino or',
  '            str(t_lst.st_dev) != exp_tdev or str(t_lst.st_ino) != exp_tino):',
  '          return False, "post_verify_identity_mismatch"',
  '        return True, ""',
  '    tmp_name = fname + ".seal-" + uuid.uuid4().hex[:8] + ".tmp"',
  '    tmp_fd = os.open(tmp_name, os.O_RDWR | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=dir_fd)',
  '    fcntl.flock(tmp_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)',
  '    mv = memoryview(raw_bytes)',
  '    sent = 0',
  '    while sent < len(raw_bytes):',
  '      w = os.write(tmp_fd, mv[sent:])',
  '      if w <= 0:',
  '        return False, "temp_lock_short_write"',
  '      sent += w',
  '    os.fsync(tmp_fd)',
  '    os.lseek(tmp_fd, 0, os.SEEK_SET)',
  '    if hashlib.sha256(read_small_bytes(tmp_fd)).hexdigest().lower() != exp_sha:',
  '      return False, "temp_lock_sha256_mismatch"',
  '    tmp_st = os.fstat(tmp_fd)',
  '    if not stat.S_ISREG(tmp_st.st_mode) or tmp_st.st_nlink != 1:',
  '      return False, "temp_lock_invalid"',
  '    if old_fd >= 0:',
  '      pre_ex = os.lstat(fname, dir_fd=dir_fd)',
  '      if stat.S_ISLNK(pre_ex.st_mode) or pre_ex.st_dev != old_dev or pre_ex.st_ino != old_ino:',
  '        return False, "existing_lock_swapped_before_rename"',
  '      os.rename(tmp_name, fname, src_dir_fd=dir_fd, dst_dir_fd=dir_fd)',
  '      published = True',
  '    else:',
  '      os.link(tmp_name, fname, src_dir_fd=dir_fd, dst_dir_fd=dir_fd)',
  '      published = True',
  '      try: os.unlink(tmp_name, dir_fd=dir_fd)',
  '      except Exception: pass',
  '    os.fsync(dir_fd)',
  '    fin_lst = os.lstat(fname, dir_fd=dir_fd)',
  '    fin_fst = os.fstat(tmp_fd)',
  '    fin_dst = os.fstat(dir_fd)',
  '    fin_tlst = os.lstat(tname, dir_fd=parent_fd)',
  '    if (stat.S_ISLNK(fin_lst.st_mode) or not stat.S_ISREG(fin_fst.st_mode) or fin_fst.st_nlink != 1 or',
  '        fin_lst.st_dev != tmp_st.st_dev or fin_lst.st_ino != tmp_st.st_ino or',
  '        fin_fst.st_dev != tmp_st.st_dev or fin_fst.st_ino != tmp_st.st_ino or',
  '        str(fin_dst.st_dev) != exp_tdev or str(fin_dst.st_ino) != exp_tino or',
  '        str(fin_tlst.st_dev) != exp_tdev or str(fin_tlst.st_ino) != exp_tino):',
  '      return False, "post_verify_identity_mismatch"',
  '    return True, ""',
  '  except Exception as se:',
  '    return False, "seal_exception:" + str(se)',
  '  finally:',
  '    if tmp_name and not published:',
  '      try: os.unlink(tmp_name, dir_fd=dir_fd)',
  '      except Exception: pass',
  '    if tmp_fd >= 0:',
  '      try: os.close(tmp_fd)',
  '      except Exception: pass',
  '    if old_fd >= 0:',
  '      try: os.close(old_fd)',
  '      except Exception: pass',
  'open_fds = []',
  'stg_fd = None',
  'pend_fd = None',
  'parent_died = False',
  'try:',
  '  if has_q(deepest) or has_q(os.path.realpath(deepest)):',
  '    raise RuntimeError("QUARANTINE_FINAL_PATH_DETECTED")',
  '  tmp_real = os.path.realpath(tempfile.gettempdir())',
  '  cur_fd = os.open("/", os.O_RDONLY | os.O_DIRECTORY)',
  '  open_fds.append(cur_fd)',
  '  cur_path = "/"',
  '  parts = [p for p in os.path.abspath(deepest).split("/") if p]',
  '  for idx, seg in enumerate(parts):',
  '    if not seg or seg in (".", "..") or seg.startswith(q_prefix):',
  '      raise RuntimeError("QUARANTINE_OR_BAD_SEG: " + seg)',
  '    seg_path = "/" + seg if cur_path == "/" else cur_path + "/" + seg',
  '    try:',
  '      fd = os.open(seg, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=cur_fd)',
  '    except OSError as e:',
  '      if idx == 0 and e.errno in (errno.ELOOP, errno.ENOTDIR):',
  '        st = os.lstat(seg, dir_fd=cur_fd)',
  '        if stat.S_ISLNK(st.st_mode):',
  '          real_seg = os.path.realpath(seg_path)',
  '          if not has_q(real_seg) and (tmp_real == real_seg or tmp_real.startswith(real_seg.rstrip("/") + "/")):',
  '            fd = os.open(real_seg, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)',
  '            open_fds.append(fd)',
  '            cur_fd = fd',
  '            cur_path = real_seg',
  '            continue',
  '      raise',
  '    open_fds.append(fd)',
  '    cur_fd = fd',
  '    cur_path = seg_path',
  '  for seg in missing:',
  '    if not seg or seg in (".", "..") or seg.startswith(q_prefix):',
  '      raise RuntimeError("QUARANTINE_OR_BAD_MISSING_SEG: " + seg)',
  '    try:',
  '      os.mkdir(seg, 0o700, dir_fd=cur_fd)',
  '    except FileExistsError:',
  '      pass',
  '    fd = os.open(seg, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=cur_fd)',
  '    open_fds.append(fd)',
  '    if not stat.S_ISDIR(os.fstat(fd).st_mode):',
  '      raise RuntimeError("NON_DIR_SEGMENT")',
  '    cur_fd = fd',
  '    cur_path = "/" + seg if cur_path == "/" else cur_path + "/" + seg',
  '  parent_fd = cur_fd',
  '  final_parent = os.path.realpath(cur_path)',
  '  if has_q(final_parent):',
  '    raise RuntimeError("QUARANTINE_FINAL_PARENT_DETECTED")',
  '  pst = os.fstat(parent_fd)',
  '  l_pst = os.lstat(final_parent)',
  '  if not stat.S_ISDIR(l_pst.st_mode) or l_pst.st_dev != pst.st_dev or l_pst.st_ino != pst.st_ino:',
  '    raise RuntimeError("PARENT_FD_PATH_MISMATCH")',
  '  write_json_atomically(ready_file, {"ok": True, "finalParentPath": final_parent, "parentDev": str(pst.st_dev), "parentIno": str(pst.st_ino)})',
  '  while not os.path.exists(stop_file):',
  '    if os.path.exists(cmd_create_staging):',
  '      raw = open(cmd_create_staging, "r", encoding="utf-8").read()',
  '      try:',
  '        os.unlink(cmd_create_staging)',
  '      except Exception:',
  '        pass',
  '      try:',
  '        req = json.loads(raw)',
  '        sname = req["stagingName"]',
  '        if not sname or "/" in sname or sname in (".", "..") or sname.startswith(q_prefix):',
  '          raise RuntimeError("invalid_staging_name")',
  '        cur_pst = os.lstat(final_parent)',
  '        if cur_pst.st_dev != pst.st_dev or cur_pst.st_ino != pst.st_ino:',
  '          raise RuntimeError("parent_identity_changed")',
  '        os.mkdir(sname, 0o700, dir_fd=parent_fd)',
  '        new_stg_fd = os.open(sname, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent_fd)',
  '        sst = os.fstat(new_stg_fd)',
  '        if stg_fd is not None:',
  '          try:',
  '            os.close(stg_fd)',
  '          except Exception:',
  '            pass',
  '        stg_fd = new_stg_fd',
  '        write_json_atomically(ack_create_staging, {"ok": True, "dev": str(sst.st_dev), "ino": str(sst.st_ino)})',
  '      except Exception as e:',
  '        write_json_atomically(ack_create_staging, {"ok": False, "error": str(e)})',
  '      continue',
  '    if os.path.exists(cmd_remove_empty):',
  '      raw = open(cmd_remove_empty, "r", encoding="utf-8").read()',
  '      try:',
  '        os.unlink(cmd_remove_empty)',
  '      except Exception:',
  '        pass',
  '      try:',
  '        req = json.loads(raw)',
  '        if req.get("testSimulatePinUnresponsive") is True:',
  '          continue',
  '        tname = req["targetName"]',
  '        tfd = os.open(tname, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent_fd)',
  '        try:',
  '          if not stat.S_ISDIR(os.fstat(tfd).st_mode):',
  '            raise RuntimeError("target_not_dir")',
  '        finally:',
  '          os.close(tfd)',
  '        os.rmdir(tname, dir_fd=parent_fd)',
  '        if req.get("testSimulateAfterDeletePinUnresponsive") is True:',
  '          continue',
  '        write_json_atomically(ack_remove_empty, {"ok": True})',
  '      except Exception as e:',
  '        write_json_atomically(ack_remove_empty, {"ok": False, "error": str(e)})',
  '      continue',
  '    if os.path.exists(cmd_restore_empty):',
  '      raw = open(cmd_restore_empty, "r", encoding="utf-8").read()',
  '      try:',
  '        os.unlink(cmd_restore_empty)',
  '      except Exception:',
  '        pass',
  '      try:',
  '        req = json.loads(raw)',
  '        tname = req["targetName"]',
  '        os.mkdir(tname, 0o700, dir_fd=parent_fd)',
  '        write_json_atomically(ack_restore_empty, {"ok": True})',
  '      except Exception as e:',
  '        write_json_atomically(ack_restore_empty, {"ok": False, "error": str(e)})',
  '      continue',
  '    if os.path.exists(cmd_rename_pin):',
  '      raw = open(cmd_rename_pin, "r", encoding="utf-8").read()',
  '      try:',
  '        os.unlink(cmd_rename_pin)',
  '      except Exception:',
  '        pass',
      '      renamed = False',
      '      target_identity_verified = False',
      '      quarantined = False',
      '      q_path = ""',
      '      pending_restored = False',
      '      lock_sealed = False',
      '      seal_error = ""',
      '      tmp_pend_fd = None',
      '      pre_pend_bytes = b""',
      '      test_fail_quarantine = False',
      '      pname = ".migration.pending"',
      '      tname = ""',
      '      exp_tdev = ""',
      '      exp_tino = ""',
      '      exp_nonce = ""',
      '      try:',
      '        req = json.loads(raw)',
      '        sname = req["stagingName"]',
      '        tname = req["targetName"]',
      '        exp_tdev = req["expectedTargetDev"]',
      '        exp_tino = req["expectedTargetIno"]',
      '        pname = req["pendingFileName"]',
      '        exp_pdev = req["expectedPendingDev"]',
      '        exp_pino = req["expectedPendingIno"]',
      '        exp_psha = req["expectedPendingSha256"]',
      '        exp_nonce = req.get("expectedNonce", "")',
      '        test_ack_mode = req.get("testSimulateCorruptAck", "")',
      '        test_fail_quarantine = req.get("testFailPostRenameQuarantine") == "1"',
      '        if stg_fd is None:',
      '          stg_fd = os.open(sname, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent_fd)',
      '        sst = os.fstat(stg_fd)',
      '        if str(sst.st_dev) != exp_tdev or str(sst.st_ino) != exp_tino:',
      '          raise RuntimeError("staging_identity_mismatch")',
      '        pre_pfd = os.open(pname, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=stg_fd)',
      '        try:',
      '          ppst = os.fstat(pre_pfd)',
      '          if not stat.S_ISREG(ppst.st_mode) or ppst.st_nlink != 1 or str(ppst.st_dev) != exp_pdev or str(ppst.st_ino) != exp_pino:',
      '            raise RuntimeError("pre_pending_identity_mismatch")',
      '          pre_pend_bytes = read_small_bytes(pre_pfd)',
      '          if hashlib.sha256(pre_pend_bytes).hexdigest().lower() != exp_psha.lower():',
      '            raise RuntimeError("pre_pending_sha256_mismatch")',
      '        finally:',
      '          os.close(pre_pfd)',
      '        if test_ack_mode == "timeout-late-rename":',
      '          time.sleep(0.35)',
      '        elif os.path.exists(stop_file):',
      '          raise RuntimeError("PIN_STOP_REQUESTED_BEFORE_RENAME")',
      '        os.rename(sname, tname, src_dir_fd=parent_fd, dst_dir_fd=parent_fd)',
      '        renamed = True',
      '        cur_pst = os.lstat(final_parent)',
      '        if not stat.S_ISDIR(cur_pst.st_mode) or cur_pst.st_dev != pst.st_dev or cur_pst.st_ino != pst.st_ino:',
      '          raise RuntimeError("post_parent_identity_mismatch")',
      '        post_sst = os.fstat(stg_fd)',
      '        if str(post_sst.st_dev) != exp_tdev or str(post_sst.st_ino) != exp_tino:',
      '          raise RuntimeError("post_target_identity_mismatch")',
      '        post_tname_lst = os.lstat(tname, dir_fd=parent_fd)',
      '        if not stat.S_ISDIR(post_tname_lst.st_mode) or str(post_tname_lst.st_dev) != exp_tdev or str(post_tname_lst.st_ino) != exp_tino:',
      '          raise RuntimeError("post_target_entry_mismatch")',
      '        joined_target = os.path.join(final_parent, tname)',
      '        post_full_lst = os.lstat(joined_target)',
      '        if not stat.S_ISDIR(post_full_lst.st_mode) or str(post_full_lst.st_dev) != exp_tdev or str(post_full_lst.st_ino) != exp_tino or os.path.realpath(joined_target) != joined_target:',
      '          raise RuntimeError("post_target_fullpath_mismatch")',
      '        target_identity_verified = True',
      '        tmp_pend_fd = os.open(pname, os.O_RDWR | os.O_NOFOLLOW, dir_fd=stg_fd)',
      '        fcntl.flock(tmp_pend_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)',
      '        pfst = os.fstat(tmp_pend_fd)',
      '        if not stat.S_ISREG(pfst.st_mode) or pfst.st_nlink != 1 or str(pfst.st_dev) != exp_pdev or str(pfst.st_ino) != exp_pino:',
      '          raise RuntimeError("post_pending_identity_mismatch")',
      '        if hashlib.sha256(read_small_bytes(tmp_pend_fd)).hexdigest().lower() != exp_psha.lower():',
      '          raise RuntimeError("post_pending_sha256_mismatch")',
      '        if pend_fd is not None:',
      '          try:',
      '            os.close(pend_fd)',
      '          except Exception:',
      '            pass',
      '        pend_fd = tmp_pend_fd',
      '        tmp_pend_fd = None',
      '        if test_ack_mode in ("1", "corrupt-json"):',
      '          tmp_ack = ack_rename_pin + ".tmp"',
      '          afd = os.open(tmp_ack, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)',
      '          os.write(afd, b"{corrupt-ack-json")',
      '          os.fsync(afd)',
      '          os.close(afd)',
      '          os.replace(tmp_ack, ack_rename_pin)',
      '        elif test_ack_mode == "invalid-schema":',
      '          write_json_atomically(ack_rename_pin, {"status": "missing-ok-boolean"})',
      '        elif test_ack_mode == "missing-lock-sealed":',
      '          write_json_atomically(ack_rename_pin, {"ok": False, "renamedToTarget": True, "quarantined": False, "error": "simulated_missing_lock_sealed"})',
      '        elif test_ack_mode == "contradictory-ok-true":',
      '          write_json_atomically(ack_rename_pin, {"ok": True, "renamedToTarget": True, "quarantined": True, "quarantinePath": "/tmp/fake-q", "error": "contradictory"})',
      '        elif test_ack_mode == "contradictory-quarantined":',
      '          write_json_atomically(ack_rename_pin, {"ok": False, "renamedToTarget": False, "quarantined": True, "quarantinePath": "", "lockSealed": False, "error": "simulated_contradictory_quarantined"})',
      '        elif test_ack_mode == "timeout-late-rename":',
      '          pass',
      '        else:',
      '          write_json_atomically(ack_rename_pin, {"ok": True})',
      '      except Exception as e:',
      '        if tmp_pend_fd is not None:',
      '          try:',
      '            os.close(tmp_pend_fd)',
      '          except Exception:',
      '            pass',
      '        if renamed:',
      '          if target_identity_verified:',
      '            for q_attempt in range(5):',
      '              if test_fail_quarantine:',
      '                break',
      '              try:',
      '                chk_t = os.lstat(tname, dir_fd=parent_fd)',
      '                if not stat.S_ISDIR(chk_t.st_mode) or str(chk_t.st_dev) != exp_tdev or str(chk_t.st_ino) != exp_tino:',
      '                  break',
      '              except Exception:',
      '                break',
      '              qname = q_prefix + uuid.uuid4().hex[:12]',
      '              try:',
      '                os.rename(tname, qname, src_dir_fd=parent_fd, dst_dir_fd=parent_fd)',
      '                os.fsync(parent_fd)',
      '                chk_q = os.lstat(qname, dir_fd=parent_fd)',
      '                post_stg = os.fstat(stg_fd) if stg_fd is not None else None',
      '                if (stat.S_ISDIR(chk_q.st_mode) and str(chk_q.st_dev) == exp_tdev and str(chk_q.st_ino) == exp_tino and',
      '                    (post_stg is None or (chk_q.st_dev == post_stg.st_dev and chk_q.st_ino == post_stg.st_ino))):',
      '                  quarantined = True',
      '                  q_path = os.path.join(final_parent, qname)',
      '                break',
      '              except Exception:',
      '                if q_attempt < 4:',
      '                  time.sleep(0.025)',
      '          if not quarantined and stg_fd is not None:',
      '            if pre_pend_bytes:',
      '              try:',
      '                write_new_exclusive_file(stg_fd, pname, pre_pend_bytes)',
      '                pending_restored = True',
      '              except Exception:',
      '                try:',
      '                  p_ex = os.lstat(pname, dir_fd=stg_fd)',
      '                  if stat.S_ISREG(p_ex.st_mode): pending_restored = True',
      '                except Exception: pass',
      '            lock_payload = json.dumps({"pid": parent_pid, "nonce": "post-rename-quarantine-failed-" + uuid.uuid4().hex[:12], "acquiredAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "permanentReadOnly": True, "targetDataDir": os.path.join(final_parent, tname)}, ensure_ascii=False) + "\\n"',
      '            lock_sealed, seal_reason = seal_lock_in_dir_fd(stg_fd, ".migration.lock", lock_payload.encode("utf-8"), exp_nonce, parent_fd, tname, exp_tdev, exp_tino)',
      '            if not lock_sealed:',
      '              seal_error = "TARGET_PERMANENT_SEAL_FAILED:" + (seal_reason or "unknown")',
      '        write_json_atomically(ack_rename_pin, {"ok": False, "renamedToTarget": renamed, "quarantined": quarantined, "quarantinePath": q_path, "pendingRestored": pending_restored, "lockSealed": lock_sealed, "sealError": seal_error, "error": str(e)})',
  '      continue',
  '    if os.path.exists(cmd_unpin_target):',
  '      unpin_raw = ""',
  '      try:',
  '        unpin_raw = open(cmd_unpin_target, "r", encoding="utf-8").read()',
  '      except Exception:',
  '        pass',
  '      try:',
  '        os.unlink(cmd_unpin_target)',
  '      except Exception:',
  '        pass',
  '      try:',
  '        req_unpin = json.loads(unpin_raw) if unpin_raw else {}',
  '      except Exception:',
  '        req_unpin = {}',
  '      if req_unpin.get("testSimulatePinUnresponsive") is True:',
  '        continue',
  '      if pend_fd is not None:',
  '        try:',
  '          os.close(pend_fd)',
  '        except Exception:',
  '          pass',
  '        pend_fd = None',
  '      if stg_fd is not None:',
  '        try:',
  '          os.close(stg_fd)',
  '        except Exception:',
  '          pass',
  '        stg_fd = None',
  '      write_json_atomically(ack_unpin_target, {"ok": True})',
  '      continue',
  '    if os.path.exists(cmd_finish_commit):',
  '      finish_raw = ""',
  '      finish_read_err = None',
  '      try:',
  '        finish_raw = open(cmd_finish_commit, "r", encoding="utf-8").read()',
  '      except Exception as re:',
  '        finish_read_err = "READ_FINISH_CMD_FAILED:" + str(re)',
  '      try:',
  '        os.unlink(cmd_finish_commit)',
  '      except Exception:',
  '        pass',
  '      commit_err = finish_read_err',
  '      try:',
  '        if commit_err is None:',
  '          req = json.loads(finish_raw) if finish_raw else {}',
  '          if not isinstance(req, dict):',
  '            commit_err = "PARSE_FINISH_CMD_FAILED:not_object"',
  '          elif req.get("testSimulatePinUnresponsive") is True:',
  '            continue',
  '          elif req.get("failFinishCommit") is True:',
  '            commit_err = "TEST_INJECTED_FINISH_COMMIT_FAILURE"',
  '          elif stg_fd is None or pend_fd is None:',
  '            commit_err = "MISSING_PENDING_HANDLE_AT_COMMIT"',
  '          else:',
  '            tname = req.get("targetName", "")',
  '            expected_target_path = req.get("expectedTargetPath", "")',
  '            exp_tdev = req.get("expectedTargetDev", "")',
  '            exp_tino = req.get("expectedTargetIno", "")',
  '            pname = req.get("pendingFileName", ".migration.pending")',
  '            exp_nonce = req.get("migrationNonce", "")',
  '            committed_at = req.get("committedAt", "")',
  '            if (not isinstance(tname, str) or not tname or',
  '                not isinstance(expected_target_path, str) or not expected_target_path or',
  '                not isinstance(exp_tdev, str) or not exp_tdev or',
  '                not isinstance(exp_tino, str) or not exp_tino or',
  '                not isinstance(pname, str) or not pname or',
  '                not isinstance(exp_nonce, str) or not exp_nonce or',
  '                not isinstance(committed_at, str) or not committed_at):',
  '              commit_err = "PARSE_FINISH_CMD_INCOMPLETE"',
  '            else:',
  '              try:',
  '                cur_pst = os.lstat(final_parent)',
  '                st_stg = os.fstat(stg_fd)',
  '                tlst = os.lstat(tname, dir_fd=parent_fd)',
  '                cfg_st = os.lstat(expected_target_path)',
  '                real_cfg = os.path.realpath(expected_target_path)',
  '              except OSError as te:',
  '                commit_err = "TARGET_IDENTITY_OR_PATH_MISMATCH_AT_COMMIT:" + str(te)',
  '                cur_pst = None',
  '                st_stg = None',
  '                tlst = None',
  '                cfg_st = None',
  '                real_cfg = ""',
  '              if commit_err is None:',
  '                if (not cur_pst or not st_stg or not tlst or not cfg_st or',
  '                    not stat.S_ISDIR(cur_pst.st_mode) or cur_pst.st_dev != pst.st_dev or cur_pst.st_ino != pst.st_ino or has_q(os.path.realpath(final_parent)) or',
  '                    not stat.S_ISDIR(tlst.st_mode) or not stat.S_ISDIR(cfg_st.st_mode) or',
  '                    str(st_stg.st_dev) != exp_tdev or str(st_stg.st_ino) != exp_tino or',
  '                    str(tlst.st_dev) != exp_tdev or str(tlst.st_ino) != exp_tino or',
  '                    str(cfg_st.st_dev) != exp_tdev or str(cfg_st.st_ino) != exp_tino or',
  '                    real_cfg != os.path.join(final_parent, tname)):',
  '                  commit_err = "TARGET_IDENTITY_OR_PATH_MISMATCH_AT_COMMIT"',
  '                else:',
  '                  try:',
  '                    pfst = os.fstat(pend_fd)',
  '                    clst = os.lstat(pname, dir_fd=stg_fd)',
  '                  except OSError as pe:',
  '                    commit_err = "MISSING_PENDING_HANDLE_AT_COMMIT:" + str(pe)',
  '                    pfst = None',
  '                    clst = None',
  '                  if commit_err is None:',
  '                    if not stat.S_ISREG(clst.st_mode) or clst.st_nlink != 1 or clst.st_dev != pfst.st_dev or clst.st_ino != pfst.st_ino:',
  '                      commit_err = "PENDING_IDENTITY_MISMATCH_AT_COMMIT"',
  '                    else:',
  '                      committed_obj = {',
  '                        "schemaVersion": 2,',
  '                        "status": "committed",',
  '                        "migrationNonce": exp_nonce,',
  '                        "targetDataDir": expected_target_path,',
  '                        "targetDirIdentity": {"dev": str(exp_tdev), "ino": str(exp_tino)},',
  '                        "committedAt": committed_at,',
  '                      }',
  '                      committed_bytes = (json.dumps(committed_obj, ensure_ascii=False, indent=2) + "\\n").encode("utf-8")',
  '                      exp_csha = hashlib.sha256(committed_bytes).hexdigest().lower()',
  '                      tmp_commit_name = ".migration.pending.commit-" + str(os.getpid()) + "-" + uuid.uuid4().hex[:8] + ".tmp"',
  '                      tmp_cfd = -1',
  '                      commit_published = False',
  '                      try:',
  '                        tmp_cfd = os.open(tmp_commit_name, os.O_RDWR | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=stg_fd)',
  '                        cmv = memoryview(committed_bytes)',
  '                        csent = 0',
  '                        while csent < len(committed_bytes):',
  '                          cw = os.write(tmp_cfd, cmv[csent:])',
  '                          if cw <= 0:',
  '                            raise RuntimeError("PENDING_COMMIT_REWRITE_FAILED")',
  '                          csent += cw',
  '                        os.fsync(tmp_cfd)',
  '                        os.lseek(tmp_cfd, 0, os.SEEK_SET)',
  '                        if hashlib.sha256(read_small_bytes(tmp_cfd)).hexdigest().lower() != exp_csha:',
  '                          raise RuntimeError("PENDING_COMMIT_REWRITE_FAILED")',
  '                        tst = os.fstat(tmp_cfd)',
  '                        pre_clst = os.lstat(pname, dir_fd=stg_fd)',
  '                        if pre_clst.st_dev != pfst.st_dev or pre_clst.st_ino != pfst.st_ino:',
  '                          raise RuntimeError("PENDING_IDENTITY_MISMATCH_AT_COMMIT")',
  '                        os.rename(tmp_commit_name, pname, src_dir_fd=stg_fd, dst_dir_fd=stg_fd)',
  '                        commit_published = True',
  '                        os.fsync(stg_fd)',
  '                        post_pfst = os.fstat(tmp_cfd)',
  '                        post_clst = os.lstat(pname, dir_fd=stg_fd)',
  '                        post_stg2 = os.fstat(stg_fd)',
  '                        post_tlst2 = os.lstat(tname, dir_fd=parent_fd)',
  '                        if (not stat.S_ISREG(post_clst.st_mode) or post_clst.st_nlink != 1 or',
  '                            post_clst.st_dev != tst.st_dev or post_clst.st_ino != tst.st_ino or',
  '                            post_pfst.st_dev != tst.st_dev or post_pfst.st_ino != tst.st_ino or',
  '                            str(post_stg2.st_dev) != exp_tdev or str(post_stg2.st_ino) != exp_tino or',
  '                            str(post_tlst2.st_dev) != exp_tdev or str(post_tlst2.st_ino) != exp_tino):',
  '                          commit_err = "PENDING_IDENTITY_MISMATCH_AT_COMMIT"',
  '                      finally:',
  '                        if tmp_commit_name and not commit_published:',
  '                          try: os.unlink(tmp_commit_name, dir_fd=stg_fd)',
  '                          except Exception: pass',
  '                        if tmp_cfd >= 0:',
  '                          try: os.close(tmp_cfd)',
  '                          except Exception: pass',
  '      except Exception as e:',
  '        commit_err = str(e)',
  '      if pend_fd is not None:',
  '        try:',
  '          os.close(pend_fd)',
  '        except Exception:',
  '          pass',
  '        pend_fd = None',
  '      if stg_fd is not None:',
  '        try:',
  '          os.close(stg_fd)',
  '        except Exception:',
  '          pass',
  '        stg_fd = None',
  '      if commit_err:',
  '        write_json_atomically(ack_finish_commit, {"ok": False, "error": commit_err})',
  '      else:',
  '        write_json_atomically(ack_finish_commit, {"ok": True})',
  '      break',
  '    if not parent_alive():',
  '      parent_died = True',
  '      break',
  '    time.sleep(0.015)',
  'except Exception as ex:',
  '  try:',
  '    if not os.path.exists(ready_file):',
  '      write_json_atomically(ready_file, {"ok": False, "error": str(ex)})',
  '  except Exception:',
  '    pass',
  '  sys.exit(1)',
  'finally:',
  '  for fd in (pend_fd, stg_fd):',
  '    if fd is not None:',
  '      try:',
  '        os.close(fd)',
  '      except Exception:',
  '        pass',
  '  for fd in reversed(open_fds):',
  '    try:',
  '      os.close(fd)',
  '    except Exception:',
  '      pass',
  '  try:',
  '    open(done_file, "w", encoding="utf-8").write("done")',
  '  except Exception:',
  '    pass',
  '  if parent_died and not os.path.exists(stop_file):',
  '    try:',
  '      shutil.rmtree(ipc_dir, ignore_errors=True)',
  '    except Exception:',
  '      pass',
].join('\n');

const WIN32_PARENT_PIN_CSHARP = String.raw`
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using Microsoft.Win32.SafeHandles;

public static class JsllS06ParentPinGuard {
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
  private const uint FILE_ATTRIBUTE_DIRECTORY = 0x00000010u;
  private const uint ATTR_NORMAL = 0x00000080u;
  private const uint FILE_ATTRIBUTE_REPARSE_POINT = 0x00000400u;
  private const uint INVALID_FILE_ATTRIBUTES = 0xFFFFFFFFu;
  private const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000u;
  private const uint STILL_ACTIVE = 259u;
  private const int ERROR_FILE_NOT_FOUND = 2;
  private const int ERROR_PATH_NOT_FOUND = 3;
  private const int ERROR_ACCESS_DENIED = 5;
  private const int ERROR_ALREADY_EXISTS = 183;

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

  [DllImport("kernel32.dll", EntryPoint = "CreateDirectoryW", CharSet = CharSet.Unicode, SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool CreateDirectoryW(string lpPathName, IntPtr lpSecurityAttributes);

  [DllImport("kernel32.dll", EntryPoint = "GetFileInformationByHandle", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool GetFileInformationByHandle(SafeFileHandle hFile, out BY_HANDLE_FILE_INFORMATION lpFileInformation);

  [DllImport("kernel32.dll", EntryPoint = "GetFinalPathNameByHandleW", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern uint GetFinalPathNameByHandleW(SafeFileHandle hFile, StringBuilder lpszFilePath, uint cchFilePath, uint dwFlags);

  [DllImport("kernel32.dll", EntryPoint = "ReadFile", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool ReadFile(SafeFileHandle hFile, byte[] lpBuffer, uint nNumberOfBytesToRead, out uint lpNumberOfBytesRead, IntPtr lpOverlapped);

  [DllImport("kernel32.dll", EntryPoint = "WriteFile", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool WriteFile(SafeFileHandle hFile, byte[] lpBuffer, uint nNumberOfBytesToWrite, out uint lpNumberOfBytesWritten, IntPtr lpOverlapped);

  [DllImport("kernel32.dll", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool FlushFileBuffers(SafeFileHandle hFile);

  [DllImport("kernel32.dll", EntryPoint = "SetFileInformationByHandle", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool SetFileBasicInfoByHandle(SafeFileHandle hFile, int fileInformationClass, ref FILE_BASIC_INFO lpFileInformation, uint dwBufferSize);

  [DllImport("kernel32.dll", EntryPoint = "SetFileInformationByHandle", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool SetFileDispositionInfoByHandle(SafeFileHandle hFile, int fileInformationClass, ref FILE_DISPOSITION_INFO lpFileInformation, uint dwBufferSize);

  [DllImport("kernel32.dll", EntryPoint = "GetFileAttributesW", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern uint GetFileAttributesW(string lpFileName);

  [DllImport("kernel32.dll", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool SetFilePointerEx(SafeFileHandle hFile, long liDistanceToMove, out long lpNewFilePointer, uint dwMoveMethod);

  [DllImport("kernel32.dll", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool SetEndOfFile(SafeFileHandle hFile);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern IntPtr OpenProcess(uint dwDesiredAccess, [MarshalAs(UnmanagedType.Bool)] bool bInheritHandle, uint dwProcessId);

  [DllImport("kernel32.dll", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

  [DllImport("kernel32.dll", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool CloseHandle(IntPtr hObject);

  [DllImport("kernel32.dll", EntryPoint = "SetFileInformationByHandle", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool SetFileInfoRawByHandle(SafeFileHandle hFile, int fileInformationClass, IntPtr lpFileInformation, uint dwBufferSize);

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

  private static int ProbeCommandFileState(string path) {
    uint attrs = GetFileAttributesW(ToExtendedPath(path));
    if (attrs != INVALID_FILE_ATTRIBUTES) {
      return 1;
    }
    int err = Marshal.GetLastWin32Error();
    if (err == ERROR_FILE_NOT_FOUND || err == ERROR_PATH_NOT_FOUND) {
      return 0;
    }
    return -1;
  }

  private static string StripTrailingBackslashExceptDriveRoot(string p) {
    if (p.Length > 3 && p.EndsWith("\\", StringComparison.Ordinal)) {
      return p.TrimEnd('\\');
    }
    return p;
  }

  private static string ToExtendedPath(string p) {
    if (p.StartsWith("\\\\?\\", StringComparison.Ordinal)) return p;
    if (p.StartsWith("\\\\", StringComparison.Ordinal)) return "\\\\?\\UNC\\" + p.Substring(2);
    return "\\\\?\\" + p;
  }

  private static string NormalizeFinalPath(string raw) {
    if (raw.StartsWith("\\\\?\\UNC\\", StringComparison.OrdinalIgnoreCase)) {
      throw new Exception("UNC paths are not supported");
    }
    if (raw.StartsWith("\\\\?\\", StringComparison.Ordinal)) {
      return StripTrailingBackslashExceptDriveRoot(raw.Substring(4));
    }
    return StripTrailingBackslashExceptDriveRoot(raw);
  }

  private static string GetFinalPath(SafeFileHandle h) {
    var sb = new StringBuilder(32768);
    uint len = GetFinalPathNameByHandleW(h, sb, (uint)sb.Capacity, 0u);
    if (len == 0) {
      throw new Exception("GetFinalPathNameByHandleW failed: win32=" + Marshal.GetLastWin32Error());
    }
    if (len >= sb.Capacity) {
      sb = new StringBuilder((int)len + 8);
      len = GetFinalPathNameByHandleW(h, sb, (uint)sb.Capacity, 0u);
      if (len == 0 || len >= sb.Capacity) {
        throw new Exception("GetFinalPathNameByHandleW buffer failed: win32=" + Marshal.GetLastWin32Error());
      }
    }
    return NormalizeFinalPath(sb.ToString(0, (int)len));
  }

  private static bool HasQuarantineSegment(string fullPath, string quarantinePrefix) {
    string[] parts = fullPath.Split(new char[] { '\\', '/' }, StringSplitOptions.RemoveEmptyEntries);
    foreach (string part in parts) {
      if (part.StartsWith(quarantinePrefix, StringComparison.OrdinalIgnoreCase)) {
        return true;
      }
    }
    return false;
  }

  public static string EscapeJson(string s) {
    if (s == null) return "";
    var sb = new StringBuilder(s.Length + 8);
    foreach (char ch in s) {
      if (ch == '\\') sb.Append("\\\\");
      else if (ch == '"') sb.Append("\\\"");
      else if (ch == '\r') sb.Append("\\r");
      else if (ch == '\n') sb.Append("\\n");
      else if (ch == '\t') sb.Append("\\t");
      else if (ch < 32) sb.Append("\\u").Append(((int)ch).ToString("x4"));
      else sb.Append(ch);
    }
    return sb.ToString();
  }

  private static void WriteJsonAtomically(string targetPath, string json) {
    string tmp = targetPath + ".tmp";
    File.WriteAllText(tmp, json, new UTF8Encoding(false));
    File.Move(tmp, targetPath);
  }

  private static string ReadCmdTextWithRetry(string path) {
    Exception lastEx = null;
    for (int attempt = 0; attempt < 20; attempt++) {
      try {
        using (var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
        using (var sr = new StreamReader(fs, Encoding.UTF8)) {
          return sr.ReadToEnd();
        }
      } catch (Exception ex) {
        lastEx = ex;
        if (attempt < 19) System.Threading.Thread.Sleep(15);
      }
    }
    if (lastEx != null) throw lastEx;
    return "";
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

  private static bool ClearReadOnlyAndDeleteHandle(SafeFileHandle handle, bool isDir) {
    BY_HANDLE_FILE_INFORMATION info;
    if (!GetFileInformationByHandle(handle, out info)) {
      return false;
    }
    if ((info.FileAttributes & ATTR_READONLY) != 0u) {
      uint newAttrs = info.FileAttributes & (~ATTR_READONLY);
      if (newAttrs == 0u) newAttrs = ATTR_NORMAL;
      FILE_BASIC_INFO basic = new FILE_BASIC_INFO();
      basic.FileAttributes = newAttrs;
      uint basicSize = (uint)Marshal.SizeOf(typeof(FILE_BASIC_INFO));
      if (!SetFileBasicInfoByHandle(handle, 0, ref basic, basicSize)) {
        int roErr = Marshal.GetLastWin32Error();
        if (!isDir || roErr != ERROR_ACCESS_DENIED) {
          return false;
        }
      }
    }
    FILE_DISPOSITION_INFO disp = new FILE_DISPOSITION_INFO();
    disp.DeleteFile = true;
    uint dispSize = (uint)Marshal.SizeOf(typeof(FILE_DISPOSITION_INFO));
    return SetFileDispositionInfoByHandle(handle, 4, ref disp, dispSize);
  }

  private static string IdentityDev(BY_HANDLE_FILE_INFORMATION info) {
    return ((ulong)info.VolumeSerialNumber).ToString();
  }

  private static string IdentityIno(BY_HANDLE_FILE_INFORMATION info) {
    return ((((ulong)info.FileIndexHigh) << 32) | (ulong)info.FileIndexLow).ToString();
  }

  private static byte[] ReadSmallHandleBytes(SafeFileHandle h) {
    long ignored = 0L;
    SetFilePointerEx(h, 0L, out ignored, 0u);
    using (var ms = new MemoryStream()) {
      byte[] buf = new byte[16384];
      while (true) {
        uint read = 0u;
        if (!ReadFile(h, buf, (uint)buf.Length, out read, IntPtr.Zero)) {
          throw new Exception("ReadFile pending failed: win32=" + Marshal.GetLastWin32Error());
        }
        if (read == 0u) break;
        ms.Write(buf, 0, (int)read);
        if (ms.Length > 16 * 1024 * 1024) {
          throw new Exception("Pending manifest too large");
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

  private static bool TryWriteNewRegularFileAtomically(
    string dirFinal,
    string fileName,
    byte[] data) {
    if (string.IsNullOrEmpty(dirFinal) || string.IsNullOrEmpty(fileName) || data == null) {
      return false;
    }
    string dest = Path.Combine(dirFinal, fileName);
    SafeFileHandle hExisting = CreateFileW(
      ToExtendedPath(dest),
      FILE_READ_ATTRIBUTES,
      FILE_SHARE_READ,
      IntPtr.Zero,
      OPEN_EXISTING,
      FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
      IntPtr.Zero);
    if (!hExisting.IsInvalid) {
      hExisting.Dispose();
      return false;
    } else {
      int exErr = Marshal.GetLastWin32Error();
      hExisting.Dispose();
      if (exErr != ERROR_FILE_NOT_FOUND && exErr != ERROR_PATH_NOT_FOUND) {
        return false;
      }
    }
    string tmpName = fileName + ".seal-" + Guid.NewGuid().ToString("N").Substring(0, 10) + ".tmp";
    string tmpPath = Path.Combine(dirFinal, tmpName);
    SafeFileHandle hTmp = null;
    bool renamed = false;
    try {
      hTmp = CreateFileW(
        ToExtendedPath(tmpPath),
        DELETE | FILE_WRITE_DATA | FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES | SYNCHRONIZE,
        0u,
        IntPtr.Zero,
        CREATE_NEW,
        FILE_FLAG_OPEN_REPARSE_POINT,
        IntPtr.Zero);
      if (hTmp.IsInvalid) {
        hTmp.Dispose();
        hTmp = null;
        return false;
      }
      BY_HANDLE_FILE_INFORMATION info;
      if (!GetFileInformationByHandle(hTmp, out info) ||
          (info.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 ||
          (info.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0 ||
          info.NumberOfLinks != 1u) {
        return false;
      }
      string actualFinal = GetFinalPath(hTmp);
      if (HasQuarantineSegment(actualFinal, ".jsll-mig-cleanup-") ||
          !string.Equals(StripTrailingBackslashExceptDriveRoot(Path.GetDirectoryName(actualFinal) ?? ""), StripTrailingBackslashExceptDriveRoot(dirFinal), StringComparison.OrdinalIgnoreCase) ||
          !string.Equals(Path.GetFileName(actualFinal), tmpName, StringComparison.OrdinalIgnoreCase)) {
        return false;
      }
      int offset = 0;
      while (offset < data.Length) {
        int chunkLen = Math.Min(65536, data.Length - offset);
        byte[] chunk = (offset == 0 && chunkLen == data.Length) ? data : new byte[chunkLen];
        if (chunk != data) Array.Copy(data, offset, chunk, 0, chunkLen);
        uint written = 0u;
        if (!WriteFile(hTmp, chunk, (uint)chunkLen, out written, IntPtr.Zero) || written == 0u) {
          return false;
        }
        offset += (int)written;
      }
      if (!FlushFileBuffers(hTmp)) {
        return false;
      }
      if (!RenameHandle(hTmp, ToExtendedPath(dest), false)) {
        return false;
      }
      string renamedFinal = GetFinalPath(hTmp);
      if (HasQuarantineSegment(renamedFinal, ".jsll-mig-cleanup-") ||
          !string.Equals(StripTrailingBackslashExceptDriveRoot(Path.GetDirectoryName(renamedFinal) ?? ""), StripTrailingBackslashExceptDriveRoot(dirFinal), StringComparison.OrdinalIgnoreCase) ||
          !string.Equals(Path.GetFileName(renamedFinal), fileName, StringComparison.OrdinalIgnoreCase)) {
        return false;
      }
      renamed = true;
      return true;
    } catch {
      return false;
    } finally {
      if (hTmp != null) {
        if (!renamed) {
          try { ClearReadOnlyAndDeleteHandle(hTmp, false); } catch { }
        }
        try { hTmp.Dispose(); } catch { }
      }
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

  private static bool TrySealLockInPinnedDirAtomically(
    SafeFileHandle hRollbackDir,
    string expectedDirDev,
    string expectedDirIno,
    string dirFinal,
    string fileName,
    byte[] data,
    string expectedNonce,
    string quarantinePrefix,
    Func<string, string[]> parseExistingLock,
    out string failReason) {
    failReason = "";
    if (hRollbackDir == null || hRollbackDir.IsInvalid ||
        string.IsNullOrEmpty(dirFinal) || string.IsNullOrEmpty(fileName) ||
        data == null || parseExistingLock == null ||
        HasQuarantineSegment(dirFinal, quarantinePrefix)) {
      failReason = "invalid_seal_args_or_quarantine";
      return false;
    }
    SafeFileHandle hExisting = null;
    SafeFileHandle hTmp = null;
    SafeFileHandle hVerify = null;
    bool renamed = false;
    bool backedUp = false;
    try {
      string normDirFinal = StripTrailingBackslashExceptDriveRoot(dirFinal);
      BY_HANDLE_FILE_INFORMATION preRbInfo;
      if (!GetFileInformationByHandle(hRollbackDir, out preRbInfo) ||
          (preRbInfo.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 ||
          (preRbInfo.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0 ||
          IdentityDev(preRbInfo) != expectedDirDev ||
          IdentityIno(preRbInfo) != expectedDirIno) {
        failReason = "rollback_dir_identity_mismatch";
        return false;
      }
      string rbPreFinal = StripTrailingBackslashExceptDriveRoot(GetFinalPath(hRollbackDir));
      if (HasQuarantineSegment(rbPreFinal, quarantinePrefix) ||
          !string.Equals(rbPreFinal, normDirFinal, StringComparison.OrdinalIgnoreCase)) {
        failReason = "rollback_dir_final_mismatch";
        return false;
      }
      string expectedSha256 = ComputeSha256Hex(data);
      string lockPath = Path.Combine(normDirFinal, fileName);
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
            failReason = "existing_lock_ro_open_failed:" + Marshal.GetLastWin32Error();
            hRo.Dispose();
            return false;
          }
          string roDev = "";
          string roIno = "";
          bool roPerm = false;
          using (hRo) {
            BY_HANDLE_FILE_INFORMATION roInfo;
            if (!GetFileInformationByHandle(hRo, out roInfo)) {
              failReason = "existing_lock_ro_stat_failed:" + Marshal.GetLastWin32Error();
              return false;
            }
            if ((roInfo.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 ||
                (roInfo.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0 ||
                roInfo.NumberOfLinks != 1u) {
              failReason = "existing_lock_not_regular_file";
              return false;
            }
            string authErrRo = CheckExistingLockAuthorization(hRo, expectedNonce, parseExistingLock, out roPerm);
            if (!string.IsNullOrEmpty(authErrRo)) {
              failReason = authErrRo;
              return false;
            }
            string roFinal = GetFinalPath(hRo);
            if (HasQuarantineSegment(roFinal, quarantinePrefix) ||
                !string.Equals(StripTrailingBackslashExceptDriveRoot(Path.GetDirectoryName(roFinal) ?? ""), normDirFinal, StringComparison.OrdinalIgnoreCase) ||
                !string.Equals(Path.GetFileName(roFinal), fileName, StringComparison.OrdinalIgnoreCase)) {
              failReason = "existing_lock_final_escaped";
              return false;
            }
            if (roPerm) {
              BY_HANDLE_FILE_INFORMATION rbRoInfo;
              if (!GetFileInformationByHandle(hRollbackDir, out rbRoInfo) ||
                  IdentityDev(rbRoInfo) != expectedDirDev ||
                  IdentityIno(rbRoInfo) != expectedDirIno) {
                failReason = "post_verify_target_dir_mismatch";
                return false;
              }
              string rbRoFinal = StripTrailingBackslashExceptDriveRoot(GetFinalPath(hRollbackDir));
              if (HasQuarantineSegment(rbRoFinal, quarantinePrefix) ||
                  !string.Equals(rbRoFinal, normDirFinal, StringComparison.OrdinalIgnoreCase)) {
                failReason = "post_verify_target_dir_mismatch";
                return false;
              }
              return true;
            }
            roDev = IdentityDev(roInfo);
            roIno = IdentityIno(roInfo);
            if ((roInfo.FileAttributes & ATTR_READONLY) != 0u) {
              uint newAttrs = roInfo.FileAttributes & (~ATTR_READONLY);
              if (newAttrs == 0u) newAttrs = ATTR_NORMAL;
              FILE_BASIC_INFO basic = new FILE_BASIC_INFO();
              basic.FileAttributes = newAttrs;
              if (!SetFileBasicInfoByHandle(hRo, 0, ref basic, (uint)Marshal.SizeOf(typeof(FILE_BASIC_INFO)))) {
                failReason = "existing_lock_clear_readonly_failed:" + Marshal.GetLastWin32Error();
                return false;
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
            failReason = "existing_lock_reopen_failed:" + Marshal.GetLastWin32Error();
            hExisting.Dispose();
            hExisting = null;
            return false;
          }
          BY_HANDLE_FILE_INFORMATION reExInfo;
          if (!GetFileInformationByHandle(hExisting, out reExInfo) ||
              IdentityDev(reExInfo) != roDev ||
              IdentityIno(reExInfo) != roIno) {
            failReason = "existing_lock_swapped_after_ro";
            return false;
          }
        } else if (exErr != ERROR_FILE_NOT_FOUND && exErr != ERROR_PATH_NOT_FOUND) {
          failReason = "existing_lock_open_failed:" + exErr;
          return false;
        }
      }

      string exDev = "";
      string exIno = "";
      if (hExisting != null) {
        BY_HANDLE_FILE_INFORMATION exInfo;
        if (!GetFileInformationByHandle(hExisting, out exInfo) ||
            (exInfo.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 ||
            (exInfo.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0 ||
            exInfo.NumberOfLinks != 1u) {
          failReason = "existing_lock_not_regular_file";
          return false;
        }
        string exFinal = GetFinalPath(hExisting);
        if (HasQuarantineSegment(exFinal, quarantinePrefix) ||
            !string.Equals(StripTrailingBackslashExceptDriveRoot(Path.GetDirectoryName(exFinal) ?? ""), normDirFinal, StringComparison.OrdinalIgnoreCase) ||
            !string.Equals(Path.GetFileName(exFinal), fileName, StringComparison.OrdinalIgnoreCase)) {
          failReason = "existing_lock_final_escaped";
          return false;
        }
        bool isPermanentAlready = false;
        string authErr = CheckExistingLockAuthorization(hExisting, expectedNonce, parseExistingLock, out isPermanentAlready);
        if (!string.IsNullOrEmpty(authErr)) {
          failReason = authErr;
          return false;
        }
        if (isPermanentAlready) {
          BY_HANDLE_FILE_INFORMATION rbExInfo;
          if (!GetFileInformationByHandle(hRollbackDir, out rbExInfo) ||
              IdentityDev(rbExInfo) != expectedDirDev ||
              IdentityIno(rbExInfo) != expectedDirIno) {
            failReason = "post_verify_target_dir_mismatch";
            return false;
          }
          string rbPostEx = StripTrailingBackslashExceptDriveRoot(GetFinalPath(hRollbackDir));
          if (HasQuarantineSegment(rbPostEx, quarantinePrefix) ||
              !string.Equals(rbPostEx, normDirFinal, StringComparison.OrdinalIgnoreCase)) {
            failReason = "post_verify_target_dir_mismatch";
            return false;
          }
          return true;
        }
        exDev = IdentityDev(exInfo);
        exIno = IdentityIno(exInfo);
      }

      string tmpName = fileName + ".seal-" + Guid.NewGuid().ToString("N").Substring(0, 10) + ".tmp";
      string tmpPath = Path.Combine(normDirFinal, tmpName);
      hTmp = CreateFileW(
        ToExtendedPath(tmpPath),
        DELETE | FILE_READ_DATA | FILE_WRITE_DATA | FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES | SYNCHRONIZE,
        FILE_SHARE_READ,
        IntPtr.Zero,
        CREATE_NEW,
        FILE_FLAG_OPEN_REPARSE_POINT,
        IntPtr.Zero);
      if (hTmp.IsInvalid) {
        failReason = "temp_lock_open_failed:" + Marshal.GetLastWin32Error();
        hTmp.Dispose();
        hTmp = null;
        return false;
      }
      BY_HANDLE_FILE_INFORMATION tmpInfo;
      if (!GetFileInformationByHandle(hTmp, out tmpInfo) ||
          (tmpInfo.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 ||
          (tmpInfo.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0 ||
          tmpInfo.NumberOfLinks != 1u) {
        failReason = "temp_lock_invalid";
        return false;
      }
      string tmpFinal = GetFinalPath(hTmp);
      if (HasQuarantineSegment(tmpFinal, quarantinePrefix) ||
          !string.Equals(StripTrailingBackslashExceptDriveRoot(Path.GetDirectoryName(tmpFinal) ?? ""), normDirFinal, StringComparison.OrdinalIgnoreCase) ||
          !string.Equals(Path.GetFileName(tmpFinal), tmpName, StringComparison.OrdinalIgnoreCase)) {
        failReason = "temp_lock_final_escaped";
        return false;
      }
      string tmpDev = IdentityDev(tmpInfo);
      string tmpIno = IdentityIno(tmpInfo);

      int offsetNew = 0;
      while (offsetNew < data.Length) {
        int chunkLen = Math.Min(65536, data.Length - offsetNew);
        byte[] chunk = (offsetNew == 0 && chunkLen == data.Length) ? data : new byte[chunkLen];
        if (chunk != data) Array.Copy(data, offsetNew, chunk, 0, chunkLen);
        uint written = 0u;
        if (!WriteFile(hTmp, chunk, (uint)chunkLen, out written, IntPtr.Zero) || written == 0u) {
          failReason = "temp_lock_write_failed:" + Marshal.GetLastWin32Error();
          return false;
        }
        offsetNew += (int)written;
      }
      if (!FlushFileBuffers(hTmp)) {
        failReason = "temp_lock_flush_failed:" + Marshal.GetLastWin32Error();
        return false;
      }
      if (!string.Equals(ComputeSha256Hex(ReadSmallHandleBytes(hTmp)), expectedSha256, StringComparison.OrdinalIgnoreCase)) {
        failReason = "temp_lock_sha256_mismatch";
        return false;
      }
      BY_HANDLE_FILE_INFORMATION rbBeforeInfo;
      if (!GetFileInformationByHandle(hRollbackDir, out rbBeforeInfo) ||
          IdentityDev(rbBeforeInfo) != expectedDirDev ||
          IdentityIno(rbBeforeInfo) != expectedDirIno) {
        failReason = "target_identity_changed_before_rename";
        return false;
      }
      string rbBeforeRen = StripTrailingBackslashExceptDriveRoot(GetFinalPath(hRollbackDir));
      if (HasQuarantineSegment(rbBeforeRen, quarantinePrefix) ||
          !string.Equals(rbBeforeRen, normDirFinal, StringComparison.OrdinalIgnoreCase)) {
        failReason = "target_identity_changed_before_rename";
        return false;
      }

      if (hExisting != null) {
        BY_HANDLE_FILE_INFORMATION preSwapEx;
        if (!GetFileInformationByHandle(hExisting, out preSwapEx) ||
            IdentityDev(preSwapEx) != exDev ||
            IdentityIno(preSwapEx) != exIno ||
            preSwapEx.NumberOfLinks != 1u ||
            !string.Equals(GetFinalPath(hExisting), lockPath, StringComparison.OrdinalIgnoreCase)) {
          failReason = "existing_lock_swapped_before_backup";
          return false;
        }
        string backupPath = Path.Combine(normDirFinal, fileName + ".old-" + Guid.NewGuid().ToString("N").Substring(0, 10) + ".tmp");
        if (!RenameHandle(hExisting, ToExtendedPath(backupPath), false)) {
          failReason = "existing_lock_backup_failed:" + Marshal.GetLastWin32Error();
          return false;
        }
        backedUp = true;
      }

      if (!RenameHandle(hTmp, ToExtendedPath(lockPath), false)) {
        int renErr = Marshal.GetLastWin32Error();
        if (backedUp && hExisting != null) {
          try { RenameHandle(hExisting, ToExtendedPath(lockPath), false); } catch { }
        }
        failReason = "rename_lock_failed:" + renErr;
        return false;
      }
      renamed = true;
      string renamedFinal = GetFinalPath(hTmp);
      if (HasQuarantineSegment(renamedFinal, quarantinePrefix) ||
          !string.Equals(StripTrailingBackslashExceptDriveRoot(Path.GetDirectoryName(renamedFinal) ?? ""), normDirFinal, StringComparison.OrdinalIgnoreCase) ||
          !string.Equals(Path.GetFileName(renamedFinal), fileName, StringComparison.OrdinalIgnoreCase)) {
        failReason = "renamed_lock_final_escaped";
        return false;
      }
      BY_HANDLE_FILE_INFORMATION postTmpInfo;
      if (!GetFileInformationByHandle(hTmp, out postTmpInfo) ||
          (postTmpInfo.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0u ||
          (postTmpInfo.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0u ||
          postTmpInfo.NumberOfLinks != 1u ||
          IdentityDev(postTmpInfo) != tmpDev ||
          IdentityIno(postTmpInfo) != tmpIno) {
        failReason = "post_verify_identity_mismatch";
        return false;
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
        failReason = "post_verify_open_failed:" + Marshal.GetLastWin32Error();
        hVerify.Dispose();
        hVerify = null;
        return false;
      }
      BY_HANDLE_FILE_INFORMATION vInfo;
      if (!GetFileInformationByHandle(hVerify, out vInfo) ||
          (vInfo.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0u ||
          (vInfo.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0u ||
          vInfo.NumberOfLinks != 1u ||
          IdentityDev(vInfo) != tmpDev ||
          IdentityIno(vInfo) != tmpIno) {
        failReason = "post_verify_identity_mismatch";
        return false;
      }
      string vFinal = GetFinalPath(hVerify);
      if (HasQuarantineSegment(vFinal, quarantinePrefix) ||
          !string.Equals(StripTrailingBackslashExceptDriveRoot(Path.GetDirectoryName(vFinal) ?? ""), normDirFinal, StringComparison.OrdinalIgnoreCase) ||
          !string.Equals(Path.GetFileName(vFinal), fileName, StringComparison.OrdinalIgnoreCase)) {
        failReason = "post_verify_final_escaped";
        return false;
      }
      if (!string.Equals(ComputeSha256Hex(ReadSmallHandleBytes(hVerify)), expectedSha256, StringComparison.OrdinalIgnoreCase)) {
        failReason = "post_verify_sha256_mismatch";
        return false;
      }
      BY_HANDLE_FILE_INFORMATION rbPostInfo;
      if (!GetFileInformationByHandle(hRollbackDir, out rbPostInfo) ||
          IdentityDev(rbPostInfo) != expectedDirDev ||
          IdentityIno(rbPostInfo) != expectedDirIno) {
        failReason = "post_verify_target_dir_mismatch";
        return false;
      }
      string rbPostNew = StripTrailingBackslashExceptDriveRoot(GetFinalPath(hRollbackDir));
      if (HasQuarantineSegment(rbPostNew, quarantinePrefix) ||
          !string.Equals(rbPostNew, normDirFinal, StringComparison.OrdinalIgnoreCase)) {
        failReason = "post_verify_target_dir_mismatch";
        return false;
      }
      if (backedUp && hExisting != null) {
        try { ClearReadOnlyAndDeleteHandle(hExisting, false); } catch { }
      }
      return true;
    } catch (Exception ex) {
      failReason = "seal_exception:" + ex.Message;
      return false;
    } finally {
      if (hVerify != null) {
        try { hVerify.Dispose(); } catch { }
      }
      if (hExisting != null) {
        try { hExisting.Dispose(); } catch { }
      }
      if (hTmp != null) {
        if (!renamed) {
          try { ClearReadOnlyAndDeleteHandle(hTmp, false); } catch { }
        }
        try { hTmp.Dispose(); } catch { }
      }
    }
  }

  public static void Run(
    string targetParentDir,
    string quarantinePrefix,
    string readyFile,
    string stopFile,
    string doneFile,
    string ipcDir,
    int parentPid,
    string cmdRenamePinFile,
    string ackRenamePinFile,
    string cmdUnpinTargetFile,
    string ackUnpinTargetFile,
    string cmdFinishCommitFile,
    string ackFinishCommitFile,
    Func<string, string[]> parseCmd,
    Func<string, string[]> parseFinishCmd,
    Func<string, string[]> parseExistingLock) {
    var handles = new List<SafeFileHandle>();
    Process parentProc = null;
    SafeFileHandle hTarget = null;
    SafeFileHandle hPending = null;
    bool parentDied = false;
    try {
      try { parentProc = Process.GetProcessById(parentPid); } catch { parentProc = null; }
      string fullParent = Path.GetFullPath(targetParentDir);
      if (fullParent.StartsWith("\\\\", StringComparison.Ordinal) || fullParent.StartsWith("//", StringComparison.Ordinal)) {
        throw new Exception("UNC parent path rejected");
      }
      if (HasQuarantineSegment(fullParent, quarantinePrefix)) {
        throw new Exception("QUARANTINE_SEGMENT_DETECTED: " + fullParent);
      }
      string root = Path.GetPathRoot(fullParent);
      if (string.IsNullOrEmpty(root) || root.StartsWith("\\\\", StringComparison.Ordinal)) {
        throw new Exception("Invalid volume root: " + fullParent);
      }
      string rel = fullParent.Substring(root.Length);
      string[] segs = rel.Split(new char[] { '\\', '/' }, StringSplitOptions.RemoveEmptyEntries);

      SafeFileHandle hRoot = CreateFileW(
        root,
        FILE_LIST_DIRECTORY,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        IntPtr.Zero,
        OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
        IntPtr.Zero);
      if (hRoot.IsInvalid) {
        int err = Marshal.GetLastWin32Error();
        hRoot.Dispose();
        throw new Exception("CreateFileW root failed (" + err + "): " + root);
      }
      handles.Add(hRoot);
      BY_HANDLE_FILE_INFORMATION rootInfo;
      if (!GetFileInformationByHandle(hRoot, out rootInfo)) {
        throw new Exception("GetFileInformationByHandle root failed: " + Marshal.GetLastWin32Error());
      }
      if ((rootInfo.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 ||
          (rootInfo.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0) {
        throw new Exception("REPARSE_POINT_ROOT_DETECTED: " + root);
      }
      string prevFinal = GetFinalPath(hRoot);
      BY_HANDLE_FILE_INFORMATION lastInfo = rootInfo;

      for (int i = 0; i < segs.Length; i++) {
        string seg = segs[i];
        if (seg.StartsWith(quarantinePrefix, StringComparison.OrdinalIgnoreCase)) {
          throw new Exception("QUARANTINE_SEGMENT_REJECTED: " + seg);
        }
        string cur = Path.Combine(prevFinal, seg);
        SafeFileHandle hDir = CreateFileW(
          cur,
          FILE_LIST_DIRECTORY,
          FILE_SHARE_READ | FILE_SHARE_WRITE,
          IntPtr.Zero,
          OPEN_EXISTING,
          FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
          IntPtr.Zero);
        if (hDir.IsInvalid) {
          int err = Marshal.GetLastWin32Error();
          hDir.Dispose();
          if (err == ERROR_FILE_NOT_FOUND || err == ERROR_PATH_NOT_FOUND) {
            if (!CreateDirectoryW(cur, IntPtr.Zero)) {
              int mkErr = Marshal.GetLastWin32Error();
              if (mkErr != ERROR_ALREADY_EXISTS) {
                throw new Exception("CreateDirectoryW failed (" + mkErr + "): " + cur);
              }
            }
            hDir = CreateFileW(
              cur,
              FILE_LIST_DIRECTORY,
              FILE_SHARE_READ | FILE_SHARE_WRITE,
              IntPtr.Zero,
              OPEN_EXISTING,
              FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
              IntPtr.Zero);
            if (hDir.IsInvalid) {
              int reErr = Marshal.GetLastWin32Error();
              hDir.Dispose();
              throw new Exception("CreateFileW after mkdir failed (" + reErr + "): " + cur);
            }
          } else {
            throw new Exception("CreateFileW segment failed (" + err + "): " + cur);
          }
        }
        handles.Add(hDir);
        BY_HANDLE_FILE_INFORMATION dirInfo;
        if (!GetFileInformationByHandle(hDir, out dirInfo)) {
          throw new Exception("GetFileInformationByHandle failed (" + Marshal.GetLastWin32Error() + "): " + cur);
        }
        if ((dirInfo.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
          throw new Exception("REPARSE_POINT_OR_JUNCTION_DETECTED: " + cur);
        }
        if ((dirInfo.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0) {
          throw new Exception("NON_DIRECTORY_SEGMENT: " + cur);
        }
        string dirFinal = GetFinalPath(hDir);
        if (HasQuarantineSegment(dirFinal, quarantinePrefix)) {
          throw new Exception("QUARANTINE_FINAL_PATH_DETECTED: " + dirFinal);
        }
        string expectedParent = StripTrailingBackslashExceptDriveRoot(prevFinal);
        string actualParent = StripTrailingBackslashExceptDriveRoot(Path.GetDirectoryName(dirFinal) ?? "");
        if (!string.Equals(actualParent, expectedParent, StringComparison.OrdinalIgnoreCase)) {
          throw new Exception("ANCESTOR_PATH_ESCAPED: expectedParent=" + expectedParent + ", actualParent=" + actualParent + ", final=" + dirFinal);
        }
        prevFinal = dirFinal;
        lastInfo = dirInfo;
      }

      string pinnedParentFinal = prevFinal;
      string json = "{\"ok\":true,\"finalParentPath\":\"" + EscapeJson(pinnedParentFinal) +
                    "\",\"parentDev\":\"" + IdentityDev(lastInfo) +
                    "\",\"parentIno\":\"" + IdentityIno(lastInfo) + "\"}";
      WriteJsonAtomically(readyFile, json);

      while (!File.Exists(stopFile)) {
        if (File.Exists(cmdRenamePinFile)) {
          string raw = ReadCmdTextWithRetry(cmdRenamePinFile);
          try { File.Delete(cmdRenamePinFile); } catch { }
          bool renamed = false;
          bool quarantined = false;
          string quarantinePath = "";
          SafeFileHandle hStg = null;
          SafeFileHandle hPend = null;
          byte[] prePendBytes = null;
          string pendingFileName = ".migration.pending";
          string testSimulateCorruptAck = "";
          string testFailPostRenameQuarantine = "";
          string expectedNonce = "";
          string expectedTargetDev = "";
          string expectedTargetIno = "";
          try {
            string[] fields = parseCmd(raw);
            string stagingName = fields[0];
            string targetName = fields[1];
            expectedTargetDev = fields[2];
            expectedTargetIno = fields[3];
            pendingFileName = fields[4];
            string expectedPendingDev = fields[5];
            string expectedPendingIno = fields[6];
            string expectedPendingSha256 = fields.Length > 7 ? (fields[7] ?? "") : "";
            string testAfterRenameReadyFile = fields.Length > 8 ? (fields[8] ?? "") : "";
            string testAfterRenameContinueFile = fields.Length > 9 ? (fields[9] ?? "") : "";
            testSimulateCorruptAck = fields.Length > 10 ? (fields[10] ?? "") : "";
            testFailPostRenameQuarantine = fields.Length > 11 ? (fields[11] ?? "") : "";
            expectedNonce = fields.Length > 12 ? (fields[12] ?? "") : "";
            string stagingPath = Path.Combine(pinnedParentFinal, stagingName);
            string targetPath = Path.Combine(pinnedParentFinal, targetName);
            hStg = CreateFileW(
              stagingPath,
              FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES | DELETE | SYNCHRONIZE,
              FILE_SHARE_READ | FILE_SHARE_WRITE,
              IntPtr.Zero,
              OPEN_EXISTING,
              FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
              IntPtr.Zero);
            if (hStg.IsInvalid) {
              int e = Marshal.GetLastWin32Error();
              hStg.Dispose();
              hStg = null;
              throw new Exception("Open staging handle failed (" + e + ")");
            }
            BY_HANDLE_FILE_INFORMATION stgInfo;
            if (!GetFileInformationByHandle(hStg, out stgInfo) ||
                (stgInfo.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 ||
                (stgInfo.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0) {
              throw new Exception("Staging handle is reparse or non-dir");
            }
            if (IdentityDev(stgInfo) != expectedTargetDev || IdentityIno(stgInfo) != expectedTargetIno) {
              throw new Exception("Staging identity mismatch before rename");
            }
            string stgFinal = GetFinalPath(hStg);
            if (!string.Equals(StripTrailingBackslashExceptDriveRoot(Path.GetDirectoryName(stgFinal) ?? ""), StripTrailingBackslashExceptDriveRoot(pinnedParentFinal), StringComparison.OrdinalIgnoreCase) ||
                !string.Equals(Path.GetFileName(stgFinal), stagingName, StringComparison.OrdinalIgnoreCase)) {
              throw new Exception("Staging parent escaped: " + stgFinal);
            }
            if (!string.IsNullOrEmpty(expectedPendingSha256)) {
              string prePendPath = Path.Combine(stgFinal, pendingFileName);
              SafeFileHandle hPrePend = CreateFileW(
                prePendPath,
                FILE_READ_DATA | FILE_READ_ATTRIBUTES,
                FILE_SHARE_READ,
                IntPtr.Zero,
                OPEN_EXISTING,
                FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
                IntPtr.Zero);
              if (hPrePend.IsInvalid) {
                int pePre = Marshal.GetLastWin32Error();
                hPrePend.Dispose();
                throw new Exception("Open pre-rename pending handle failed (" + pePre + ")");
              }
              using (hPrePend) {
                BY_HANDLE_FILE_INFORMATION prePendInfo;
                if (!GetFileInformationByHandle(hPrePend, out prePendInfo) ||
                    (prePendInfo.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 ||
                    (prePendInfo.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0 ||
                    prePendInfo.NumberOfLinks != 1u) {
                  throw new Exception("Pre-rename pending handle invalid or hardlink");
                }
                if (IdentityDev(prePendInfo) != expectedPendingDev || IdentityIno(prePendInfo) != expectedPendingIno) {
                  throw new Exception("Pre-rename pending identity mismatch");
                }
                string prePendFinal = GetFinalPath(hPrePend);
                if (HasQuarantineSegment(prePendFinal, quarantinePrefix) ||
                    !string.Equals(StripTrailingBackslashExceptDriveRoot(Path.GetDirectoryName(prePendFinal) ?? ""), StripTrailingBackslashExceptDriveRoot(stgFinal), StringComparison.OrdinalIgnoreCase) ||
                    !string.Equals(Path.GetFileName(prePendFinal), pendingFileName, StringComparison.OrdinalIgnoreCase)) {
                  throw new Exception("Pre-rename pending final path escaped: " + prePendFinal);
                }
                prePendBytes = ReadSmallHandleBytes(hPrePend);
                string preSha = ComputeSha256Hex(prePendBytes);
                if (!string.Equals(preSha, expectedPendingSha256, StringComparison.OrdinalIgnoreCase)) {
                  throw new Exception("Pre-rename pending sha256 mismatch");
                }
              }
            }
            if (testSimulateCorruptAck == "timeout-late-rename") {
              System.Threading.Thread.Sleep(350);
            } else if (File.Exists(stopFile)) {
              throw new Exception("PIN_STOP_REQUESTED_BEFORE_RENAME");
            }
            if (!RenameHandle(hStg, ToExtendedPath(targetPath), false)) {
              throw new Exception("RenameHandle staging->target failed: win32=" + Marshal.GetLastWin32Error());
            }
            renamed = true;
            if (!string.IsNullOrEmpty(testAfterRenameReadyFile) && !string.IsNullOrEmpty(testAfterRenameContinueFile)) {
              WriteJsonAtomically(testAfterRenameReadyFile, "{\"afterRename\":true}");
              var swRace = Stopwatch.StartNew();
              while (!File.Exists(testAfterRenameContinueFile)) {
                if (swRace.ElapsedMilliseconds > 10000) {
                  throw new Exception("TEST_AFTER_RENAME_WAIT_TIMEOUT");
                }
                System.Threading.Thread.Sleep(15);
              }
            }
            string postFinal = GetFinalPath(hStg);
            if (HasQuarantineSegment(postFinal, quarantinePrefix) ||
                !string.Equals(StripTrailingBackslashExceptDriveRoot(postFinal), StripTrailingBackslashExceptDriveRoot(targetPath), StringComparison.OrdinalIgnoreCase)) {
              throw new Exception("Target final path escaped after rename: " + postFinal);
            }
            string pendPath = Path.Combine(postFinal, pendingFileName);
            hPend = CreateFileW(
              pendPath,
              DELETE | FILE_READ_DATA | FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES,
              FILE_SHARE_READ,
              IntPtr.Zero,
              OPEN_EXISTING,
              FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
              IntPtr.Zero);
            if (hPend.IsInvalid) {
              int pe = Marshal.GetLastWin32Error();
              hPend.Dispose();
              hPend = null;
              throw new Exception("Open pending handle failed (" + pe + ")");
            }
            BY_HANDLE_FILE_INFORMATION pendInfo;
            if (!GetFileInformationByHandle(hPend, out pendInfo) ||
                (pendInfo.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 ||
                (pendInfo.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0 ||
                pendInfo.NumberOfLinks != 1u) {
              throw new Exception("Pending handle is reparse, directory, or hardlink");
            }
            if (IdentityDev(pendInfo) != expectedPendingDev || IdentityIno(pendInfo) != expectedPendingIno) {
              throw new Exception("Pending identity mismatch");
            }
            string pendFinal = GetFinalPath(hPend);
            if (HasQuarantineSegment(pendFinal, quarantinePrefix) ||
                !string.Equals(StripTrailingBackslashExceptDriveRoot(Path.GetDirectoryName(pendFinal) ?? ""), StripTrailingBackslashExceptDriveRoot(postFinal), StringComparison.OrdinalIgnoreCase) ||
                !string.Equals(Path.GetFileName(pendFinal), pendingFileName, StringComparison.OrdinalIgnoreCase)) {
              throw new Exception("Pending final path escaped: " + pendFinal);
            }
            if (!string.IsNullOrEmpty(expectedPendingSha256)) {
              string postSha = ComputeSha256Hex(ReadSmallHandleBytes(hPend));
              if (!string.Equals(postSha, expectedPendingSha256, StringComparison.OrdinalIgnoreCase)) {
                throw new Exception("Pending sha256 mismatch after rename");
              }
            }
            if (hPending != null) { hPending.Dispose(); hPending = null; }
            if (hTarget != null) { hTarget.Dispose(); hTarget = null; }
            hTarget = hStg; hStg = null;
            hPending = hPend; hPend = null;
            if (testSimulateCorruptAck == "1" || testSimulateCorruptAck == "corrupt-json") {
              WriteJsonAtomically(ackRenamePinFile, "{corrupt-ack-json");
            } else if (testSimulateCorruptAck == "invalid-schema") {
              WriteJsonAtomically(ackRenamePinFile, "{\"status\":\"missing-ok-boolean\"}");
            } else if (testSimulateCorruptAck == "missing-lock-sealed") {
              WriteJsonAtomically(ackRenamePinFile, "{\"ok\":false,\"renamedToTarget\":true,\"quarantined\":false,\"error\":\"simulated_missing_lock_sealed\"}");
            } else if (testSimulateCorruptAck == "contradictory-ok-true") {
              WriteJsonAtomically(ackRenamePinFile, "{\"ok\":true,\"renamedToTarget\":true,\"quarantined\":true,\"quarantinePath\":\"simulated-q-path\",\"error\":\"contradictory\"}");
            } else if (testSimulateCorruptAck == "contradictory-quarantined") {
              WriteJsonAtomically(ackRenamePinFile, "{\"ok\":false,\"renamedToTarget\":false,\"quarantined\":true,\"quarantinePath\":\"\",\"lockSealed\":false,\"error\":\"simulated_contradictory_quarantined\"}");
            } else if (testSimulateCorruptAck == "timeout-late-rename") {
              // skip ack write to exercise timeout + release-before-probe rollback
            } else {
              WriteJsonAtomically(ackRenamePinFile, "{\"ok\":true}");
            }
          } catch (Exception cmdEx) {
            if (hPend != null) { try { hPend.Dispose(); } catch { } hPend = null; }
            SafeFileHandle hRollbackStg = hStg ?? (renamed ? hTarget : null);
            bool pendingRestored = false;
            bool lockSealed = false;
            string sealError = "";
            if (renamed && hRollbackStg != null && !hRollbackStg.IsInvalid) {
              for (int qAttempt = 0; qAttempt < 5; qAttempt++) {
                if (testFailPostRenameQuarantine == "1") {
                  break;
                }
                try {
                  string qPath = Path.Combine(pinnedParentFinal, quarantinePrefix + Guid.NewGuid().ToString("N").Substring(0, 12));
                  if (RenameHandle(hRollbackStg, ToExtendedPath(qPath), false)) {
                    quarantined = true;
                    quarantinePath = qPath;
                    break;
                  }
                } catch { }
                if (qAttempt < 4) {
                  System.Threading.Thread.Sleep(25);
                }
              }
              if (!quarantined) {
                try {
                  string rollbackFinal = GetFinalPath(hRollbackStg);
                  if (!string.IsNullOrEmpty(rollbackFinal)) {
                    if (prePendBytes != null && prePendBytes.Length > 0) {
                      pendingRestored = TryWriteNewRegularFileAtomically(rollbackFinal, pendingFileName, prePendBytes);
                    }
                    string lockJson = "{\"pid\":" + parentPid +
                      ",\"nonce\":\"post-rename-quarantine-failed-" + Guid.NewGuid().ToString("N").Substring(0, 12) +
                      "\",\"acquiredAt\":\"" + EscapeJson(DateTime.UtcNow.ToString("o")) +
                      "\",\"permanentReadOnly\":true,\"targetDataDir\":\"" + EscapeJson(rollbackFinal) + "\"}\n";
                    string sealFailReason = "";
                    lockSealed = TrySealLockInPinnedDirAtomically(hRollbackStg, expectedTargetDev, expectedTargetIno, rollbackFinal, ".migration.lock", Encoding.UTF8.GetBytes(lockJson), expectedNonce, quarantinePrefix, parseExistingLock, out sealFailReason);
                    if (!lockSealed) {
                      sealError = "TARGET_PERMANENT_SEAL_FAILED:" + (string.IsNullOrEmpty(sealFailReason) ? "unknown" : sealFailReason);
                    }
                  } else {
                    sealError = "TARGET_FINAL_PATH_EMPTY";
                  }
                } catch (Exception sealEx) {
                  sealError = "TARGET_PERMANENT_SEAL_FAILED:" + sealEx.Message;
                }
              }
            }
            if (hStg != null) { try { hStg.Dispose(); } catch { } hStg = null; }
            if (renamed && hTarget != null && quarantined) {
              if (hPending != null) { try { hPending.Dispose(); } catch { } hPending = null; }
              try { hTarget.Dispose(); } catch { } hTarget = null;
            }
            if (testSimulateCorruptAck != "timeout-late-rename") {
              WriteJsonAtomically(
                ackRenamePinFile,
                "{\"ok\":false,\"renamedToTarget\":" + (renamed ? "true" : "false") +
                ",\"quarantined\":" + (quarantined ? "true" : "false") +
                ",\"quarantinePath\":\"" + EscapeJson(quarantinePath) +
                "\",\"pendingRestored\":" + (pendingRestored ? "true" : "false") +
                ",\"lockSealed\":" + (lockSealed ? "true" : "false") +
                ",\"sealError\":\"" + EscapeJson(sealError) +
                "\",\"error\":\"" + EscapeJson(cmdEx.Message) + "\"}");
            }
          }
          continue;
        }
        if (File.Exists(cmdUnpinTargetFile)) {
          string unpinRaw = "";
          try { unpinRaw = ReadCmdTextWithRetry(cmdUnpinTargetFile); } catch { }
          try { File.Delete(cmdUnpinTargetFile); } catch { }
          if (unpinRaw.IndexOf("testSimulatePinUnresponsive", StringComparison.Ordinal) >= 0 &&
              unpinRaw.IndexOf("true", StringComparison.Ordinal) >= 0) {
            continue;
          }
          if (hPending != null) { try { hPending.Dispose(); } catch { } hPending = null; }
          if (hTarget != null) { try { hTarget.Dispose(); } catch { } hTarget = null; }
          WriteJsonAtomically(ackUnpinTargetFile, "{\"ok\":true}");
          continue;
        }
        if (ProbeCommandFileState(cmdFinishCommitFile) != 0) {
          string finishRaw = "";
          string finishReadErr = null;
          try {
            finishRaw = ReadCmdTextWithRetry(cmdFinishCommitFile);
          } catch (Exception readEx) {
            finishReadErr = "READ_FINISH_CMD_FAILED:" + readEx.Message;
          }
          try { File.Delete(cmdFinishCommitFile); } catch { }
          string[] fFields = new string[0];
          if (string.IsNullOrEmpty(finishReadErr)) {
            if (string.IsNullOrEmpty(finishRaw)) {
              finishReadErr = "PARSE_FINISH_CMD_INCOMPLETE:empty_command";
            } else {
              try {
                fFields = parseFinishCmd(finishRaw);
                if (fFields == null || fFields.Length < 5) {
                  finishReadErr = "PARSE_FINISH_CMD_INCOMPLETE:fields=" + (fFields == null ? 0 : fFields.Length);
                }
              } catch (Exception parseEx) {
                finishReadErr = "PARSE_FINISH_CMD_FAILED:" + parseEx.Message;
              }
            }
          }
          if (fFields != null && fFields.Length > 0 && fFields[0] == "2") {
            continue;
          }
          bool forceFailFinish = fFields != null && fFields.Length > 0 && fFields[0] == "1";
          string finExpPath = fFields != null && fFields.Length > 1 ? (fFields[1] ?? "") : "";
          string finExpDev = fFields != null && fFields.Length > 2 ? (fFields[2] ?? "") : "";
          string finExpIno = fFields != null && fFields.Length > 3 ? (fFields[3] ?? "") : "";
          string finPendingName = fFields != null && fFields.Length > 4 ? (fFields[4] ?? "") : "";
          string commitErr = finishReadErr;
          if (string.IsNullOrEmpty(commitErr)) {
            if (forceFailFinish) {
              commitErr = "TEST_INJECTED_FINISH_COMMIT_FAILURE";
            } else if (string.IsNullOrWhiteSpace(finExpPath) ||
                       string.IsNullOrWhiteSpace(finExpDev) ||
                       string.IsNullOrWhiteSpace(finExpIno) ||
                       string.IsNullOrWhiteSpace(finPendingName)) {
              commitErr = "PARSE_FINISH_CMD_INCOMPLETE:blank_required_field";
            } else if (hPending == null || hPending.IsInvalid || hTarget == null || hTarget.IsInvalid) {
              commitErr = "MISSING_PENDING_OR_TARGET_HANDLE_AT_COMMIT";
            } else {
              try {
                BY_HANDLE_FILE_INFORMATION targetFinInfo;
                if (!GetFileInformationByHandle(hTarget, out targetFinInfo) ||
                    (targetFinInfo.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 ||
                    (targetFinInfo.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0 ||
                    IdentityDev(targetFinInfo) != finExpDev ||
                    IdentityIno(targetFinInfo) != finExpIno) {
                  commitErr = "TARGET_IDENTITY_OR_PATH_MISMATCH_AT_COMMIT";
                } else {
                  string finActualTarget = StripTrailingBackslashExceptDriveRoot(GetFinalPath(hTarget));
                  string finExpectedNorm = StripTrailingBackslashExceptDriveRoot(Path.GetFullPath(finExpPath));
                  if (HasQuarantineSegment(finActualTarget, quarantinePrefix) ||
                      !string.Equals(finActualTarget, finExpectedNorm, StringComparison.OrdinalIgnoreCase)) {
                    commitErr = "TARGET_IDENTITY_OR_PATH_MISMATCH_AT_COMMIT";
                  } else {
                    BY_HANDLE_FILE_INFORMATION finPendInfo;
                    if (!GetFileInformationByHandle(hPending, out finPendInfo) ||
                        (finPendInfo.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 ||
                        (finPendInfo.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0 ||
                        finPendInfo.NumberOfLinks != 1u) {
                      commitErr = "PENDING_IDENTITY_MISMATCH_AT_COMMIT";
                    } else {
                      string finPendFinal = GetFinalPath(hPending);
                      if (HasQuarantineSegment(finPendFinal, quarantinePrefix) ||
                          !string.Equals(StripTrailingBackslashExceptDriveRoot(Path.GetDirectoryName(finPendFinal) ?? ""), finActualTarget, StringComparison.OrdinalIgnoreCase) ||
                          !string.Equals(Path.GetFileName(finPendFinal), finPendingName, StringComparison.OrdinalIgnoreCase)) {
                        commitErr = "PENDING_IDENTITY_MISMATCH_AT_COMMIT";
                      } else if (!ClearReadOnlyAndDeleteHandle(hPending, false)) {
                        commitErr = "ClearReadOnlyAndDeleteHandle failed: win32=" + Marshal.GetLastWin32Error();
                      }
                    }
                  }
                }
              } catch (Exception finEx) {
                commitErr = finEx.Message;
              }
            }
          }
          if (hPending != null) {
            try { hPending.Dispose(); } catch { }
            hPending = null;
          }
          if (hTarget != null) {
            try { hTarget.Dispose(); } catch { }
            hTarget = null;
          }
          if (!string.IsNullOrEmpty(commitErr)) {
            WriteJsonAtomically(ackFinishCommitFile, "{\"ok\":false,\"error\":\"" + EscapeJson(commitErr) + "\"}");
          } else {
            WriteJsonAtomically(ackFinishCommitFile, "{\"ok\":true}");
          }
          break;
        }
        if (parentProc == null || parentProc.WaitForExit(15)) {
          parentDied = true;
          break;
        }
      }
    } catch (Exception ex) {
      try {
        if (!File.Exists(readyFile)) {
          WriteJsonAtomically(readyFile, "{\"ok\":false,\"error\":\"" + EscapeJson(ex.Message) + "\"}");
        }
      } catch { }
      throw;
    } finally {
      if (hPending != null) {
        try { hPending.Dispose(); } catch { }
      }
      if (hTarget != null) {
        try { hTarget.Dispose(); } catch { }
      }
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

function acquireMigrationTargetParentPin(
  targetParentDir: string,
  targetBaseName: string,
  boundaryInput: TargetPathBoundaryInput,
  options?: {
    platformOverride?: NodeJS.Platform;
    executablePathOverride?: string;
    testPinStopTimeoutMs?: number;
    testSimulatePinKillFail?: boolean;
    testSimulateRemoveEmptyPinUnresponsive?: boolean;
    testSimulateRemoveEmptyAfterDeletePinUnresponsive?: boolean;
    testSimulateUnpinPinUnresponsive?: boolean;
  },
): MigrationTargetParentPin {
  if (hasMigrationQuarantinePathSegment(targetParentDir)) {
    throw storageIsolationError(
      `禁止在迁移回滚隔离暂存区（${MIGRATION_CLEANUP_QUARANTINE_PREFIX}*）内锁定或创建迁移目标父目录：${targetParentDir}`,
    );
  }

  const effectivePlatform = options?.platformOverride ?? process.platform;
  if (effectivePlatform !== 'win32') {
    const resolvedParent = path.resolve(targetParentDir);
    const parsedRoot = path.parse(resolvedParent).root;
    const rel = resolvedParent.slice(parsedRoot.length);
    const segments = rel.split(/[\\/]+/).filter(Boolean);
    const realTmp = tryRealpath(os.tmpdir());

    let cursor = parsedRoot;
    let deepestExisting = parsedRoot;
    const missingSegments: string[] = [];

    for (let i = 0; i < segments.length; i += 1) {
      const seg = segments[i]!;
      cursor = path.join(cursor, seg);
      if (hasMigrationQuarantinePathSegment(cursor)) {
        throw storageIsolationError(
          `目标父目录涉嫌命中迁移回滚隔离暂存区（${MIGRATION_CLEANUP_QUARANTINE_PREFIX}*）：${cursor}`,
        );
      }
      try {
        const st = fs.lstatSync(cursor);
        if (st.isSymbolicLink()) {
          const linkReal = tryRealpath(cursor);
          if (!linkReal || hasMigrationQuarantinePathSegment(linkReal)) {
            throw storageIsolationError(`目标父目录符号链接解析失败或指向隔离暂存区：${cursor}`);
          }
          const isOsTmpPrefixAlias =
            i === 0 &&
            realTmp !== null &&
            isPathSameOrInside(realTmp, linkReal) &&
            resolveCanonicalPath(linkReal) !== resolveCanonicalPath(cursor);
          if (!isOsTmpPrefixAlias) {
            throw storageIsolationError(`目标父目录包含不受支持的符号链接或联接点：${cursor}`);
          }
          deepestExisting = linkReal;
          cursor = linkReal;
          continue;
        }
        if (!st.isDirectory()) {
          throw storageIsolationError(`目标父路径不是有效文件夹：${cursor}`);
        }
        deepestExisting = cursor;
      } catch (err) {
        if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
          missingSegments.push(seg, ...segments.slice(i + 1));
          break;
        }
        throw err;
      }
    }

    const realDeepest = fs.realpathSync.native(deepestExisting);
    if (hasMigrationQuarantinePathSegment(realDeepest)) {
      throw storageIsolationError(
        `目标父目录实际解析路径落入迁移回滚隔离暂存区（${MIGRATION_CLEANUP_QUARANTINE_PREFIX}*）：${realDeepest}`,
      );
    }

    const projectedParent =
      missingSegments.length > 0 ? path.join(realDeepest, ...missingSegments) : realDeepest;
    const projectedTarget = path.join(projectedParent, targetBaseName);
    const projectedCheck = validateTargetPathBoundaries(projectedTarget, boundaryInput);
    if (projectedCheck.blockedReasons.length > 0 || projectedCheck.hasIsolationFailure) {
      throw storageIsolationError(
        `目标目录实际解析路径越界（${projectedCheck.blockedReasons[0] ?? '隔离边界校验失败'}）：${projectedTarget}`,
      );
    }

    if (process.platform !== 'win32') {
      const pyIpcDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-posix-pin-'));
      const pyReadyFile = path.join(pyIpcDir, 'ready.json');
      const pyStopFile = path.join(pyIpcDir, 'stop');
      const pyDoneFile = path.join(pyIpcDir, 'done');
      const cmdCreateStagingFile = path.join(pyIpcDir, 'cmd-create-staging.json');
      const ackCreateStagingFile = path.join(pyIpcDir, 'ack-create-staging.json');
      const cmdRemoveEmptyFile = path.join(pyIpcDir, 'cmd-remove-empty.json');
      const ackRemoveEmptyFile = path.join(pyIpcDir, 'ack-remove-empty.json');
      const cmdRenamePinFile = path.join(pyIpcDir, 'cmd-rename-pin.json');
      const ackRenamePinFile = path.join(pyIpcDir, 'ack-rename-pin.json');
      const cmdUnpinTargetFile = path.join(pyIpcDir, 'cmd-unpin-target.json');
      const ackUnpinTargetFile = path.join(pyIpcDir, 'ack-unpin-target.json');
      const cmdFinishCommitFile = path.join(pyIpcDir, 'cmd-finish-commit.json');
      const ackFinishCommitFile = path.join(pyIpcDir, 'ack-finish-commit.json');
      const cmdRestoreEmptyFile = path.join(pyIpcDir, 'cmd-restore-empty.json');
      const ackRestoreEmptyFile = path.join(pyIpcDir, 'ack-restore-empty.json');
      const pyInFile = path.join(pyIpcDir, 'in.json');
      fs.writeFileSync(
        pyInFile,
        JSON.stringify({
          deepestExisting: realDeepest,
          missingSegments,
          quarantinePrefix: MIGRATION_CLEANUP_QUARANTINE_PREFIX,
          readyFile: pyReadyFile,
          stopFile: pyStopFile,
          doneFile: pyDoneFile,
          ipcDir: pyIpcDir,
          parentPid: process.pid,
          cmdCreateStagingFile,
          ackCreateStagingFile,
          cmdRemoveEmptyFile,
          ackRemoveEmptyFile,
          cmdRenamePinFile,
          ackRenamePinFile,
          cmdUnpinTargetFile,
          ackUnpinTargetFile,
          cmdFinishCommitFile,
          ackFinishCommitFile,
          cmdRestoreEmptyFile,
          ackRestoreEmptyFile,
        }),
        'utf8',
      );
      const pyInFd = fs.openSync(pyInFile, 'r');
      let pyChild: ReturnType<typeof spawn>;
      const pySpawnState: { err: Error | null } = { err: null };
      try {
        pyChild = spawn('python3', ['-c', POSIX_PARENT_PIN_PY], {
          stdio: [pyInFd, 'ignore', 'ignore'],
        });
        pyChild.on('error', (err) => {
          pySpawnState.err = err;
        });
      } finally {
        fs.closeSync(pyInFd);
      }
      const pySleepArr = new Int32Array(new SharedArrayBuffer(4));
      const waitPyFileOrExit = (filePath: string, timeoutMs: number): boolean => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          if (fs.existsSync(filePath)) return true;
          if (pySpawnState.err !== null || typeof pyChild.pid !== 'number') return false;
          if (pyChild.exitCode !== null || pyChild.signalCode !== null) {
            return fs.existsSync(filePath);
          }
          Atomics.wait(pySleepArr, 0, 0, 10);
        }
        return fs.existsSync(filePath);
      };
      const cleanupFailedPy = (): void => {
        try { fs.writeFileSync(pyStopFile, 'stop', 'utf8'); } catch { /* ignore */ }
        if (pyChild.exitCode === null && pyChild.signalCode === null) {
          try { pyChild.kill(); } catch { /* ignore */ }
        }
        try { fs.rmSync(pyIpcDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* ignore */ }
      };
      if (!waitPyFileOrExit(pyReadyFile, 20_000)) {
        const exitInfo = pySpawnState.err
          ? `spawn-error:${pySpawnState.err.message}`
          : (pyChild.exitCode ?? pyChild.signalCode ?? 'timeout');
        cleanupFailedPy();
        throw storageIsolationError(
          `POSIX 常驻 dir_fd 守护进程未就绪（status=${String(exitInfo)}）：${targetParentDir}`,
        );
      }
      let parsedPyReady: unknown;
      try {
        parsedPyReady = JSON.parse(fs.readFileSync(pyReadyFile, 'utf8'));
      } catch (err) {
        cleanupFailedPy();
        throw storageIsolationError(
          `无法解析 POSIX 常驻 dir_fd 守护响应（${err instanceof Error ? err.message : String(err)}）：${targetParentDir}`,
        );
      }
      if (typeof parsedPyReady !== 'object' || parsedPyReady === null || Array.isArray(parsedPyReady)) {
        cleanupFailedPy();
        throw storageIsolationError(
          `POSIX 常驻 dir_fd 守护响应结构无效（非 JSON 对象）：${targetParentDir}`,
        );
      }
      const pyReady = parsedPyReady as {
        ok?: unknown;
        error?: unknown;
        finalParentPath?: unknown;
        parentDev?: unknown;
        parentIno?: unknown;
      };
      if (
        pyReady.ok !== true ||
        typeof pyReady.finalParentPath !== 'string' ||
        typeof pyReady.parentDev !== 'string' ||
        typeof pyReady.parentIno !== 'string'
      ) {
        const detail = typeof pyReady.error === 'string' && pyReady.error ? pyReady.error : 'unknown';
        cleanupFailedPy();
        throw storageIsolationError(
          `POSIX dir_fd 父目录拦截或锁定失败（${detail}）：${targetParentDir}`,
        );
      }
      const realParent = pyReady.finalParentPath;
      const realProjected = path.join(realParent, targetBaseName);
      if (hasMigrationQuarantinePathSegment(realParent)) {
        cleanupFailedPy();
        throw storageIsolationError(
          `目标父目录实际解析路径落入迁移回滚隔离暂存区（${MIGRATION_CLEANUP_QUARANTINE_PREFIX}*）：${realParent}`,
        );
      }
      const postCheck = validateTargetPathBoundaries(realProjected, boundaryInput);
      if (postCheck.blockedReasons.length > 0 || postCheck.hasIsolationFailure) {
        cleanupFailedPy();
        throw storageIsolationError(
          `目标父目录解析路径违反隔离边界（${postCheck.blockedReasons[0] ?? '隔离校验失败'}）：${realProjected}`,
        );
      }
      const sendPyCmd = <T extends PinAckBase>(
        cmdFile: string,
        ackFile: string,
        payload: Record<string, unknown>,
        timeoutMs = 15_000,
      ): T => {
        if (
          pySpawnState.err !== null ||
          typeof pyChild.pid !== 'number' ||
          pyChild.exitCode !== null ||
          pyChild.signalCode !== null
        ) {
          const e = storageIsolationError(`POSIX dir_fd 守护进程已退出，中止迁移提交：${targetParentDir}`);
          (e as { pinUnresponsive?: boolean }).pinUnresponsive = true;
          throw e;
        }
        const tmp = `${cmdFile}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(payload), 'utf8');
        fs.renameSync(tmp, cmdFile);
        if (!waitPyFileOrExit(ackFile, timeoutMs)) {
          const e = storageIsolationError(`POSIX dir_fd 守护进程应答超时：${targetParentDir}`);
          (e as { pinUnresponsive?: boolean }).pinUnresponsive = true;
          throw e;
        }
        return parseValidatedPinAck<T>(ackFile, targetParentDir, 'POSIX dir_fd 守护进程');
      };
      let pyReleased = false;
      let pyConfirmedStopped = false;
      const isPyAlive = (): boolean =>
        options?.testSimulatePinKillFail === true ||
        (pyChild.exitCode === null &&
          pyChild.signalCode === null &&
          isChildPidAliveSync(pyChild.pid));
      const pyRelease = (): boolean => {
        if (pyConfirmedStopped) return true;
        if (!pyReleased) {
          pyReleased = true;
          try {
            fs.writeFileSync(pyStopFile, 'stop', 'utf8');
          } catch {
            /* ignore */
          }
        }
        const stopTimeoutMs =
          typeof options?.testPinStopTimeoutMs === 'number' && options.testPinStopTimeoutMs > 0
            ? options.testPinStopTimeoutMs
            : 5_000;
        const deadline = Date.now() + stopTimeoutMs;
        while (Date.now() < deadline) {
          if (
            options?.testSimulatePinKillFail !== true &&
            (fs.existsSync(pyDoneFile) || !isPyAlive())
          ) {
            break;
          }
          Atomics.wait(pySleepArr, 0, 0, 10);
        }
        if (options?.testSimulatePinKillFail === true || (!fs.existsSync(pyDoneFile) && isPyAlive())) {
          if (options?.testSimulatePinKillFail !== true) {
            try {
              pyChild.kill('SIGKILL');
            } catch {
              /* ignore */
            }
          }
          const killTimeoutMs =
            typeof options?.testPinStopTimeoutMs === 'number' && options.testPinStopTimeoutMs > 0
              ? options.testPinStopTimeoutMs
              : 2_000;
          const killDeadline = Date.now() + killTimeoutMs;
          while (Date.now() < killDeadline) {
            if (
              options?.testSimulatePinKillFail !== true &&
              (fs.existsSync(pyDoneFile) || !isPyAlive())
            ) {
              break;
            }
            Atomics.wait(pySleepArr, 0, 0, 10);
          }
        }
        const confirmedStopped =
          options?.testSimulatePinKillFail !== true &&
          (fs.existsSync(pyDoneFile) || !isPyAlive());
        if (confirmedStopped) {
          pyConfirmedStopped = true;
          try {
            fs.rmSync(pyIpcDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
          } catch {
            /* ignore */
          }
        }
        return confirmedStopped;
      };
      const parentIdentity: KernelObjectIdentity = {
        dev: pyReady.parentDev,
        ino: pyReady.parentIno,
      };
      return {
        daemonPid: pyChild.pid,
        finalParentPath: realParent,
        parentIdentity,
        createStagingDir: (stagingDirPath) => {
          const ack = sendPyCmd<PinAckBase>(
            cmdCreateStagingFile,
            ackCreateStagingFile,
            { stagingName: path.basename(stagingDirPath) },
          );
          if (ack.ok !== true || typeof ack.dev !== 'string' || typeof ack.ino !== 'string') {
            throw storageIsolationError(`POSIX dir_fd 创建 staging 失败（${ack.error || 'unknown'}）：${stagingDirPath}`);
          }
          return { dev: ack.dev, ino: ack.ino };
        },
        removeEmptyTargetDir: (effectiveTarget) => {
          const simulateTimeout = options?.testSimulateRemoveEmptyPinUnresponsive === true;
          const simulateAfterDeleteTimeout =
            !simulateTimeout && options?.testSimulateRemoveEmptyAfterDeletePinUnresponsive === true;
          const ack = sendPyCmd<PinAckBase>(
            cmdRemoveEmptyFile,
            ackRemoveEmptyFile,
            {
              targetName: path.basename(effectiveTarget),
              ...(simulateTimeout ? { testSimulatePinUnresponsive: true } : {}),
              ...(simulateAfterDeleteTimeout
                ? { testSimulateAfterDeletePinUnresponsive: true }
                : {}),
            },
            simulateTimeout || simulateAfterDeleteTimeout ? 120 : 15_000,
          );
          if (ack.ok !== true) {
            throw storageIsolationError(`POSIX dir_fd 移除空目标目录失败（${ack.error || 'unknown'}）：${effectiveTarget}`);
          }
        },
        restoreEmptyTargetDir: (effectiveTarget) => {
          const ack = sendPyCmd<PinAckBase>(
            cmdRestoreEmptyFile,
            ackRestoreEmptyFile,
            { targetName: path.basename(effectiveTarget) },
          );
          if (ack.ok !== true) {
            throw new Error(ack.error || 'unknown posix restore error');
          }
        },
        renameAndPinTarget: ({
          stagingDir,
          effectiveTarget,
          expectedTargetIdentity,
          expectedPendingIdentity,
          expectedPendingSha256,
          expectedNonce,
          testSimulateRenameAckCorrupt,
          testSimulateRenameAckMode,
          testRenameAckTimeoutMs,
          testFailPostRenameQuarantine,
        }) => {
          const postBoundary = validateTargetPathBoundaries(effectiveTarget, boundaryInput);
          if (postBoundary.blockedReasons.length > 0 || postBoundary.hasIsolationFailure) {
            throw storageIsolationError(
              `改名前复核目标越界（${postBoundary.blockedReasons[0] ?? '隔离校验失败'}）：${effectiveTarget}`,
            );
          }
          const ackMode =
            testSimulateRenameAckMode ?? (testSimulateRenameAckCorrupt ? 'corrupt-json' : '');
          const ack = sendPyCmd<PinAckBase>(
            cmdRenamePinFile,
            ackRenamePinFile,
            {
              stagingName: path.basename(stagingDir),
              targetName: path.basename(effectiveTarget),
              expectedTargetDev: expectedTargetIdentity.dev,
              expectedTargetIno: expectedTargetIdentity.ino,
              pendingFileName: MIGRATION_PENDING_FILE_NAME,
              expectedPendingDev: expectedPendingIdentity.dev,
              expectedPendingIno: expectedPendingIdentity.ino,
              expectedPendingSha256,
              expectedNonce: expectedNonce ?? '',
              testSimulateCorruptAck: ackMode,
              testFailPostRenameQuarantine: testFailPostRenameQuarantine ? '1' : '',
            },
            testRenameAckTimeoutMs,
          );
          if (ack.ok !== true) {
            const sealFailSuffix =
              ack.renamedToTarget === true &&
              ack.quarantined !== true &&
              ack.lockSealed !== true
                ? ` [TARGET_PERMANENT_SEAL_FAILED:${ack.sealError || 'unknown'}]`
                : '';
            const err = storageIsolationError(
              `POSIX dir_fd 改名锁定迁移目标目录失败（${ack.error || 'unknown'}）：${effectiveTarget}${sealFailSuffix}`,
              ack.error,
            );
            if (ack.renamedToTarget === true) {
              (err as { renamedToTarget?: boolean }).renamedToTarget = true;
            }
            if (ack.quarantined === true) {
              (err as { quarantined?: boolean; quarantinePath?: string }).quarantined = true;
              (err as { quarantinePath?: string }).quarantinePath = ack.quarantinePath || '';
            }
            if (
              ack.renamedToTarget === true &&
              ack.quarantined !== true &&
              ack.lockSealed !== true
            ) {
              (err as { targetSealFailed?: boolean }).targetSealFailed = true;
            }
            throw err;
          }
        },
        unpinTarget: () => {
          if (pyReleased || pyChild.exitCode !== null || pyChild.signalCode !== null) return;
          const simulateTimeout = options?.testSimulateUnpinPinUnresponsive === true;
          const ack = sendPyCmd<PinAckBase>(
            cmdUnpinTargetFile,
            ackUnpinTargetFile,
            simulateTimeout ? { testSimulatePinUnresponsive: true } : {},
            simulateTimeout ? 120 : 15_000,
          );
          if (ack.ok !== true) {
            throw storageIsolationError(`POSIX dir_fd 释放目标句柄失败（${ack.error || 'unknown'}）：${targetParentDir}`);
          }
        },
        finishCommitAndDeletePending: (effectiveTarget, expectedTargetIdentity, opts) => {
          const ack = sendPyCmd<PinAckBase>(
            cmdFinishCommitFile,
            ackFinishCommitFile,
            {
              targetName: path.basename(effectiveTarget),
              expectedTargetPath: effectiveTarget,
              expectedTargetDev: expectedTargetIdentity.dev,
              expectedTargetIno: expectedTargetIdentity.ino,
              pendingFileName: MIGRATION_PENDING_FILE_NAME,
              migrationNonce: opts?.migrationNonce ?? '',
              committedAt: opts?.committedAt ?? new Date().toISOString(),
              failFinishCommit: opts?.testFailFinishCommitPendingDelete === true,
              testSimulatePinUnresponsive: opts?.testSimulatePinUnresponsive === true,
            },
            opts?.testSimulatePinUnresponsive === true ? 120 : 15_000,
          );
          if (ack.ok !== true) {
            throw storageIsolationError(
              `POSIX dir_fd 句柄级更新 ${MIGRATION_PENDING_FILE_NAME} 提交回执失败（${ack.error || 'unknown'}）：${effectiveTarget}`,
            );
          }
          const stopped = pyRelease();
          if (!stopped || opts?.testSimulateFinishCommitStopFail === true) {
            throw storageIsolationError(
              `POSIX dir_fd 提交收尾后无法确认锁定守护进程已停止（PIN_DAEMON_STOP_UNCONFIRMED）：${effectiveTarget}`,
              'PIN_DAEMON_STOP_UNCONFIRMED',
            );
          }
        },
        release: pyRelease,
      };
    }

    if (missingSegments.length > 0) {
      let mkCur = realDeepest;
      for (const seg of missingSegments) {
        if (hasMigrationQuarantinePathSegment(seg)) {
          throw storageIsolationError(`禁止在隔离暂存区创建目录：${seg}`);
        }
        mkCur = path.join(mkCur, seg);
        fs.mkdirSync(mkCur);
        const mkStat = fs.lstatSync(mkCur);
        if (mkStat.isSymbolicLink() || !mkStat.isDirectory()) {
          throw storageIsolationError(`新建父目录段落变成符号链接或非目录：${mkCur}`);
        }
      }
    }

    const realParent = fs.realpathSync.native(resolvedParent);
    const realProjected = path.join(realParent, targetBaseName);
    if (hasMigrationQuarantinePathSegment(realParent)) {
      throw storageIsolationError(
        `目标父目录实际解析路径落入迁移回滚隔离暂存区（${MIGRATION_CLEANUP_QUARANTINE_PREFIX}*）：${realParent}`,
      );
    }
    const postCheck = validateTargetPathBoundaries(realProjected, boundaryInput);
    if (postCheck.blockedReasons.length > 0 || postCheck.hasIsolationFailure) {
      throw storageIsolationError(
        `目标父目录解析路径违反隔离边界（${postCheck.blockedReasons[0] ?? '隔离校验失败'}）：${realProjected}`,
      );
    }
    const parentIdentity = readKernelObjectIdentity(realParent);
    const selfPin: MigrationTargetParentPin = {
      finalParentPath: realParent,
      parentIdentity,
      createStagingDir: (stagingDirPath) => {
        verifyPinnedParentIdentity(selfPin, stagingDirPath);
        fs.mkdirSync(stagingDirPath);
        return readKernelObjectIdentity(stagingDirPath);
      },
      removeEmptyTargetDir: (effectiveTarget) => {
        if (options?.testSimulateRemoveEmptyPinUnresponsive === true) {
          const e = storageIsolationError(`目标父目录锁定守护进程无响应（模拟 removeEmpty）：${effectiveTarget}`);
          (e as { pinUnresponsive?: boolean }).pinUnresponsive = true;
          throw e;
        }
        verifyPinnedParentIdentity(selfPin, effectiveTarget);
        fs.rmdirSync(effectiveTarget);
        if (options?.testSimulateRemoveEmptyAfterDeletePinUnresponsive === true) {
          const e = storageIsolationError(
            `目标父目录锁定守护进程移除空目录后应答无响应（模拟）：${effectiveTarget}`,
          );
          (e as { pinUnresponsive?: boolean }).pinUnresponsive = true;
          throw e;
        }
      },
      restoreEmptyTargetDir: (effectiveTarget) => {
        verifyPinnedParentIdentity(selfPin, effectiveTarget);
        fs.mkdirSync(effectiveTarget);
      },
      renameAndPinTarget: ({ stagingDir, effectiveTarget, expectedTargetIdentity }) => {
        const postBoundary = validateTargetPathBoundaries(effectiveTarget, boundaryInput);
        if (postBoundary.blockedReasons.length > 0 || postBoundary.hasIsolationFailure) {
          throw storageIsolationError(
            `改名前复核目标越界（${postBoundary.blockedReasons[0] ?? '隔离校验失败'}）：${effectiveTarget}`,
          );
        }
        const stgStat = fs.lstatSync(stagingDir);
        if (stgStat.isSymbolicLink() || !stgStat.isDirectory()) {
          throw storageIsolationError(`暂存目录状态异常：${stagingDir}`);
        }
        const stgIdentity = readKernelObjectIdentity(stagingDir);
        if (
          stgIdentity.dev !== expectedTargetIdentity.dev ||
          stgIdentity.ino !== expectedTargetIdentity.ino
        ) {
          throw storageIsolationError(`暂存目录内核身份在改名前发生变化：${stagingDir}`);
        }
        fs.renameSync(stagingDir, effectiveTarget);
        try {
          const postIdentity = readKernelObjectIdentity(effectiveTarget);
          if (
            postIdentity.dev !== expectedTargetIdentity.dev ||
            postIdentity.ino !== expectedTargetIdentity.ino
          ) {
            throw storageIsolationError(`目标目录在改名后发生内核身份变化：${effectiveTarget}`);
          }
          const realPostTarget = fs.realpathSync.native(effectiveTarget);
          if (
            hasMigrationQuarantinePathSegment(realPostTarget) ||
            resolveCanonicalPath(realPostTarget) !== resolveCanonicalPath(effectiveTarget)
          ) {
            throw storageIsolationError(`目标目录在改名后发生路径重定向：${realPostTarget}`);
          }
        } catch (postErr) {
          if (postErr && typeof postErr === 'object') {
            (postErr as { renamedToTarget?: boolean }).renamedToTarget = true;
          }
          throw postErr;
        }
      },
      unpinTarget: () => {
        if (options?.testSimulateUnpinPinUnresponsive === true) {
          const e = storageIsolationError(`目标父目录锁定守护进程无响应（模拟 unpinTarget）：${targetParentDir}`);
          (e as { pinUnresponsive?: boolean }).pinUnresponsive = true;
          throw e;
        }
      },
      finishCommitAndDeletePending: (effectiveTarget, expectedTargetIdentity, opts) => {
        if (opts?.testSimulatePinUnresponsive === true) {
          const e = storageIsolationError(
            `目标父目录锁定守护进程无响应（模拟 finishCommit）：${effectiveTarget}`,
          );
          (e as { pinUnresponsive?: boolean }).pinUnresponsive = true;
          throw e;
        }
        if (opts?.testFailFinishCommitPendingDelete) {
          throw storageIsolationError(
            `句柄级清理 ${MIGRATION_PENDING_FILE_NAME} 失败（TEST_INJECTED_FINISH_COMMIT_FAILURE）：${effectiveTarget}`,
          );
        }
        const targetId = readKernelObjectIdentity(effectiveTarget);
        const realPostTarget = fs.realpathSync.native(effectiveTarget);
        if (
          targetId.dev !== expectedTargetIdentity.dev ||
          targetId.ino !== expectedTargetIdentity.ino ||
          resolveCanonicalPath(realPostTarget) !== resolveCanonicalPath(effectiveTarget)
        ) {
          throw storageIsolationError(`提交清理前目标目录身份发生变化：${effectiveTarget}`);
        }
        fs.rmSync(path.join(effectiveTarget, MIGRATION_PENDING_FILE_NAME), { force: false });
        const stopped = selfPin.release();
        if (!stopped || opts?.testSimulateFinishCommitStopFail === true) {
          throw storageIsolationError(
            `提交收尾后无法确认锁定守护进程已停止（PIN_DAEMON_STOP_UNCONFIRMED）：${effectiveTarget}`,
            'PIN_DAEMON_STOP_UNCONFIRMED',
          );
        }
      },
      release: () => options?.testSimulatePinKillFail !== true,
    };
    return selfPin;
  }

  const pinIpcDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-mig-pin-'));
  const inputFile = path.join(pinIpcDir, 'in.txt');
  const readyFile = path.join(pinIpcDir, 'ready.json');
  const stopFile = path.join(pinIpcDir, 'stop');
  const doneFile = path.join(pinIpcDir, 'done');
  const cmdRenamePinFile = path.join(pinIpcDir, 'cmd-rename-pin.json');
  const ackRenamePinFile = path.join(pinIpcDir, 'ack-rename-pin.json');
  const cmdUnpinTargetFile = path.join(pinIpcDir, 'cmd-unpin-target.json');
  const ackUnpinTargetFile = path.join(pinIpcDir, 'ack-unpin-target.json');
  const cmdFinishCommitFile = path.join(pinIpcDir, 'cmd-finish-commit.json');
  const ackFinishCommitFile = path.join(pinIpcDir, 'ack-finish-commit.json');
  const planObj = {
    targetParentDir: path.resolve(targetParentDir),
    quarantinePrefix: MIGRATION_CLEANUP_QUARANTINE_PREFIX,
    readyFile,
    stopFile,
    doneFile,
    ipcDir: pinIpcDir,
    parentPid: process.pid,
    cmdRenamePinFile,
    ackRenamePinFile,
    cmdUnpinTargetFile,
    ackUnpinTargetFile,
    cmdFinishCommitFile,
    ackFinishCommitFile,
  };
  const csB64 = Buffer.from(WIN32_PARENT_PIN_CSHARP, 'utf8').toString('base64');
  const planB64 = Buffer.from(JSON.stringify(planObj), 'utf8').toString('base64');
  fs.writeFileSync(inputFile, `${csB64}\n${planB64}\n`, 'utf8');

  const psScript = [
    "$ErrorActionPreference = 'Stop'",
    '$csB64 = [Console]::In.ReadLine()',
    '$plB64 = [Console]::In.ReadLine()',
    '$cs = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($csB64))',
    '$plan = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($plB64)) | ConvertFrom-Json',
    'if (-not ("JsllS06ParentPinGuard" -as [type])) { Add-Type -TypeDefinition $cs -Language CSharp }',
    '$parseCmd = [Func[string, string[]]]{ param([string]$raw) $o = $raw | ConvertFrom-Json; return [string[]]@([string]$o.stagingName, [string]$o.targetName, [string]$o.expectedTargetDev, [string]$o.expectedTargetIno, [string]$o.pendingFileName, [string]$o.expectedPendingDev, [string]$o.expectedPendingIno, [string]$o.expectedPendingSha256, [string]$o.testAfterRenameReadyFile, [string]$o.testAfterRenameContinueFile, [string]$o.testSimulateCorruptAck, [string]$o.testFailPostRenameQuarantine, [string]$o.expectedNonce) }',
    '$parseFinish = [Func[string, string[]]]{ param([string]$raw) $o = $raw | ConvertFrom-Json; if ($o -isnot [System.Management.Automation.PSCustomObject]) { throw "finish_cmd_not_object" }; $ff = if ($o.testSimulatePinUnresponsive -eq $true) { "2" } elseif ($o.failFinishCommit -eq $true) { "1" } else { "0" }; if ($ff -eq "0" -and ([string]::IsNullOrWhiteSpace([string]$o.expectedTargetPath) -or [string]::IsNullOrWhiteSpace([string]$o.expectedTargetDev) -or [string]::IsNullOrWhiteSpace([string]$o.expectedTargetIno) -or [string]::IsNullOrWhiteSpace([string]$o.pendingFileName))) { throw "missing_required_finish_fields" }; return [string[]]@($ff, [string]$o.expectedTargetPath, [string]$o.expectedTargetDev, [string]$o.expectedTargetIno, [string]$o.pendingFileName) }',
    '$parseExisting = [Func[string, string[]]]{ param([string]$raw) try { $o = $raw | ConvertFrom-Json; if ($o -isnot [System.Management.Automation.PSCustomObject]) { return [string[]]@("0","","","") }; $pidVal = $o.pid; if (-not (($pidVal -is [int] -or $pidVal -is [long]) -and $pidVal -gt 0)) { return [string[]]@("0","","","") }; if (-not (($o.nonce -is [string]) -and $o.nonce.Length -gt 0) -or -not (($o.acquiredAt -is [string]) -and $o.acquiredAt.Length -gt 0)) { return [string[]]@("0","","","") }; $perm = if (($o.permanentReadOnly -is [bool]) -and $o.permanentReadOnly -eq $true) { "1" } else { "0" }; return [string[]]@("1", [string]$pidVal, [string]$o.nonce, $perm) } catch { return [string[]]@("0","","","") } }',
    'try {',
    '  [JsllS06ParentPinGuard]::Run([string]$plan.targetParentDir, [string]$plan.quarantinePrefix, [string]$plan.readyFile, [string]$plan.stopFile, [string]$plan.doneFile, [string]$plan.ipcDir, [int]$plan.parentPid, [string]$plan.cmdRenamePinFile, [string]$plan.ackRenamePinFile, [string]$plan.cmdUnpinTargetFile, [string]$plan.ackUnpinTargetFile, [string]$plan.cmdFinishCommitFile, [string]$plan.ackFinishCommitFile, $parseCmd, $parseFinish, $parseExisting)',
    '} catch {',
    '  $errMsg = $_.Exception.Message',
    '  if ((Test-Path -LiteralPath ([string]$plan.ipcDir)) -and (-not [IO.File]::Exists([string]$plan.readyFile))) {',
    '    $tmp = ([string]$plan.readyFile) + ".tmp"',
    '    $payload = "{""ok"":false,""error"":""" + [JsllS06ParentPinGuard]::EscapeJson($errMsg) + """}"',
    '    [IO.File]::WriteAllText($tmp, $payload, [Text.UTF8Encoding]::new($false))',
    '    [IO.File]::Move($tmp, [string]$plan.readyFile)',
    '  }',
    '  exit 1',
    '}',
  ].join('\n');

  const psExe =
    options?.executablePathOverride ??
    path.join(
      process.env.SystemRoot || process.env.SYSTEMROOT || 'C:\\Windows',
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'powershell.exe',
    );
  const inFd = fs.openSync(inputFile, 'r');
  let pinChild: ReturnType<typeof spawn>;
  const spawnState: { err: Error | null } = { err: null };
  try {
    pinChild = spawn(
      psExe,
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
      {
        stdio: [inFd, 'ignore', 'ignore'],
        windowsHide: true,
      },
    );
    pinChild.on('error', (err) => {
      spawnState.err = err;
    });
  } finally {
    fs.closeSync(inFd);
  }

  const sleepArr = new Int32Array(new SharedArrayBuffer(4));
  const waitForFileOrExit = (filePath: string, timeoutMs: number): boolean => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (fs.existsSync(filePath)) {
        return true;
      }
      if (spawnState.err !== null || typeof pinChild.pid !== 'number') {
        return false;
      }
      if (pinChild.exitCode !== null || pinChild.signalCode !== null) {
        return fs.existsSync(filePath);
      }
      Atomics.wait(sleepArr, 0, 0, 10);
    }
    return fs.existsSync(filePath);
  };

  const cleanupFailedPin = (): void => {
    try {
      fs.writeFileSync(stopFile, 'stop', 'utf8');
    } catch {
      // ignore stop file write error
    }
    if (pinChild.exitCode === null && pinChild.signalCode === null) {
      try {
        pinChild.kill();
      } catch {
        // ignore kill error
      }
    }
    try {
      fs.rmSync(pinIpcDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // ignore ipc dir cleanup error
    }
  };

  if (!waitForFileOrExit(readyFile, 20_000)) {
    const exitInfo = spawnState.err
      ? `spawn-error:${spawnState.err.message}`
      : typeof pinChild.pid !== 'number'
        ? `spawn-error:child-pid-unavailable(${psExe})`
        : (pinChild.exitCode ?? pinChild.signalCode ?? 'timeout');
    cleanupFailedPin();
    throw storageIsolationError(
      `目标父目录内核锁定进程未就绪（status=${String(exitInfo)}）：${targetParentDir}`,
    );
  }

  let parsedReadyData: unknown;
  try {
    parsedReadyData = JSON.parse(fs.readFileSync(readyFile, 'utf8'));
  } catch (parseErr) {
    cleanupFailedPin();
    throw storageIsolationError(
      `无法解析目标父目录内核锁响应（${parseErr instanceof Error ? parseErr.message : String(parseErr)}）：${targetParentDir}`,
    );
  }
  if (typeof parsedReadyData !== 'object' || parsedReadyData === null || Array.isArray(parsedReadyData)) {
    cleanupFailedPin();
    throw storageIsolationError(
      `目标父目录内核锁响应结构无效（非 JSON 对象）：${targetParentDir}`,
    );
  }
  const readyData = parsedReadyData as {
    ok?: unknown;
    error?: unknown;
    finalParentPath?: unknown;
    parentDev?: unknown;
    parentIno?: unknown;
  };

  if (
    readyData.ok !== true ||
    typeof readyData.finalParentPath !== 'string' ||
    typeof readyData.parentDev !== 'string' ||
    typeof readyData.parentIno !== 'string'
  ) {
    const detail =
      typeof readyData.error === 'string' && readyData.error ? readyData.error : '未知内核锁定失败';
    cleanupFailedPin();
    throw storageIsolationError(
      `目标父目录涉嫌符号链接/联接点重定向、路径逃逸或处于迁移隔离暂存区（${detail}）：${targetParentDir}`,
      detail,
    );
  }

  const sendPinCommand = <T extends PinAckBase>(
    cmdFile: string,
    ackFile: string,
    payload: Record<string, unknown>,
    timeoutMs = 15_000,
  ): T => {
    if (
      spawnState.err !== null ||
      typeof pinChild.pid !== 'number' ||
      pinChild.exitCode !== null ||
      pinChild.signalCode !== null
    ) {
      const exitErr = storageIsolationError(`目标父目录内核锁进程已提前退出，中止原子提交：${targetParentDir}`);
      (exitErr as { pinUnresponsive?: boolean }).pinUnresponsive = true;
      throw exitErr;
    }
    const tmpCmd = `${cmdFile}.tmp`;
    fs.writeFileSync(tmpCmd, JSON.stringify(payload), 'utf8');
    fs.renameSync(tmpCmd, cmdFile);
    if (!waitForFileOrExit(ackFile, timeoutMs)) {
      const timeoutErr = storageIsolationError(`目标父目录内核锁提交应答超时：${targetParentDir}`);
      (timeoutErr as { pinUnresponsive?: boolean }).pinUnresponsive = true;
      throw timeoutErr;
    }
    return parseValidatedPinAck<T>(ackFile, targetParentDir, 'Win32 目标父目录内核锁');
  };

  let released = false;
  let pinConfirmedStopped = false;
  const isPinAlive = (): boolean =>
    options?.testSimulatePinKillFail === true ||
    (pinChild.exitCode === null &&
      pinChild.signalCode === null &&
      isChildPidAliveSync(pinChild.pid));
  const release = (): boolean => {
    if (pinConfirmedStopped) {
      return true;
    }
    if (!released) {
      released = true;
      try {
        fs.writeFileSync(stopFile, 'stop', 'utf8');
      } catch {
        // ignore stop signal error
      }
    }
    const stopTimeoutMs =
      typeof options?.testPinStopTimeoutMs === 'number' && options.testPinStopTimeoutMs > 0
        ? options.testPinStopTimeoutMs
        : 5_000;
    const stopDeadline = Date.now() + stopTimeoutMs;
    while (Date.now() < stopDeadline) {
      if (
        options?.testSimulatePinKillFail !== true &&
        (fs.existsSync(doneFile) || !isPinAlive())
      ) {
        break;
      }
      Atomics.wait(sleepArr, 0, 0, 10);
    }
    if (options?.testSimulatePinKillFail !== true && fs.existsSync(doneFile) && isPinAlive()) {
      const drainDeadline = Date.now() + Math.min(stopTimeoutMs, 300);
      while (Date.now() < drainDeadline && isPinAlive()) {
        Atomics.wait(sleepArr, 0, 0, 10);
      }
    }
    if (isPinAlive()) {
      if (options?.testSimulatePinKillFail !== true) {
        try {
          pinChild.kill('SIGKILL');
        } catch {
          // ignore kill error
        }
      }
      const killTimeoutMs =
        typeof options?.testPinStopTimeoutMs === 'number' && options.testPinStopTimeoutMs > 0
          ? options.testPinStopTimeoutMs
          : 2_000;
      const killDeadline = Date.now() + killTimeoutMs;
      while (Date.now() < killDeadline) {
        if (!isPinAlive()) {
          break;
        }
        Atomics.wait(sleepArr, 0, 0, 10);
      }
      if (
        options?.testSimulatePinKillFail !== true &&
        isPinAlive() &&
        typeof pinChild.pid === 'number' &&
        pinChild.pid > 0
      ) {
        try {
          spawnSync('taskkill', ['/F', '/T', '/PID', String(pinChild.pid)], {
            windowsHide: true,
            timeout: 2_000,
          });
        } catch {
          // ignore taskkill error
        }
        const tkDeadline = Date.now() + Math.min(killTimeoutMs, 1_000);
        while (Date.now() < tkDeadline) {
          if (!isPinAlive()) {
            break;
          }
          Atomics.wait(sleepArr, 0, 0, 10);
        }
      }
    }
    const confirmedStopped = options?.testSimulatePinKillFail !== true && !isPinAlive();
    if (confirmedStopped) {
      pinConfirmedStopped = true;
      try {
        fs.rmSync(pinIpcDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        // ignore ipc dir cleanup error
      }
    }
    return confirmedStopped;
  };

  const win32Pin: MigrationTargetParentPin = {
    daemonPid: pinChild.pid,
    finalParentPath: readyData.finalParentPath,
    parentIdentity: {
      dev: readyData.parentDev,
      ino: readyData.parentIno,
    },
    createStagingDir: (stagingDirPath) => {
      verifyPinnedParentIdentity(win32Pin, stagingDirPath);
      fs.mkdirSync(stagingDirPath);
      return readKernelObjectIdentity(stagingDirPath);
    },
    removeEmptyTargetDir: (effectiveTarget) => {
      if (options?.testSimulateRemoveEmptyPinUnresponsive === true) {
        const err = storageIsolationError(
          `目标父目录内核锁移除空目录无响应（模拟）：${effectiveTarget}`,
        );
        (err as { pinUnresponsive?: boolean }).pinUnresponsive = true;
        throw err;
      }
      verifyPinnedParentIdentity(win32Pin, effectiveTarget);
      fs.rmdirSync(effectiveTarget);
      if (options?.testSimulateRemoveEmptyAfterDeletePinUnresponsive === true) {
        const err = storageIsolationError(
          `目标父目录内核锁移除空目录后应答无响应（模拟）：${effectiveTarget}`,
        );
        (err as { pinUnresponsive?: boolean }).pinUnresponsive = true;
        throw err;
      }
    },
    restoreEmptyTargetDir: (effectiveTarget) => {
      verifyPinnedParentIdentity(win32Pin, effectiveTarget);
      fs.mkdirSync(effectiveTarget);
    },
    renameAndPinTarget: ({
      stagingDir,
      effectiveTarget,
      expectedTargetIdentity,
      expectedPendingIdentity,
      expectedPendingSha256,
      expectedNonce,
      testAfterRenameBeforePendingOpen,
      testSimulateRenameAckCorrupt,
      testSimulateRenameAckMode,
      testRenameAckTimeoutMs,
      testFailPostRenameQuarantine,
    }) => {
      const ackMode =
        testSimulateRenameAckMode ?? (testSimulateRenameAckCorrupt ? 'corrupt-json' : '');
      const ack = sendPinCommand<PinAckBase>(
        cmdRenamePinFile,
        ackRenamePinFile,
        {
          stagingName: path.basename(stagingDir),
          targetName: path.basename(effectiveTarget),
          expectedTargetDev: expectedTargetIdentity.dev,
          expectedTargetIno: expectedTargetIdentity.ino,
          pendingFileName: MIGRATION_PENDING_FILE_NAME,
          expectedPendingDev: expectedPendingIdentity.dev,
          expectedPendingIno: expectedPendingIdentity.ino,
          expectedPendingSha256,
          testAfterRenameReadyFile: testAfterRenameBeforePendingOpen?.readyFile ?? '',
          testAfterRenameContinueFile: testAfterRenameBeforePendingOpen?.continueFile ?? '',
          testSimulateCorruptAck: ackMode,
          testFailPostRenameQuarantine: testFailPostRenameQuarantine ? '1' : '',
          expectedNonce: expectedNonce ?? '',
        },
        testRenameAckTimeoutMs,
      );
      if (ack.ok !== true) {
        const sealFailSuffix =
          ack.renamedToTarget === true && ack.quarantined !== true && ack.lockSealed !== true
            ? ` [TARGET_PERMANENT_SEAL_FAILED:${ack.sealError || 'unknown'}]`
            : '';
        const err = storageIsolationError(
          `句柄级改名锁定迁移目标目录失败（${ack.error || 'unknown'}）：${effectiveTarget}${sealFailSuffix}`,
          ack.error,
        );
        if (ack.renamedToTarget === true) {
          (err as { renamedToTarget?: boolean }).renamedToTarget = true;
        }
        if (ack.quarantined === true) {
          (err as { quarantined?: boolean; quarantinePath?: string }).quarantined = true;
          (err as { quarantinePath?: string }).quarantinePath = ack.quarantinePath || '';
        }
        if (ack.renamedToTarget === true && ack.quarantined !== true && ack.lockSealed !== true) {
          (err as { targetSealFailed?: boolean }).targetSealFailed = true;
        }
        throw err;
      }
    },
    unpinTarget: () => {
      if (released || pinChild.exitCode !== null || pinChild.signalCode !== null) {
        return;
      }
      const simulateTimeout = options?.testSimulateUnpinPinUnresponsive === true;
      const ack = sendPinCommand<PinAckBase>(
        cmdUnpinTargetFile,
        ackUnpinTargetFile,
        simulateTimeout ? { testSimulatePinUnresponsive: true } : {},
        simulateTimeout ? 120 : 15_000,
      );
      if (ack.ok !== true) {
        throw storageIsolationError(`释放未提交目标子句柄失败：${targetParentDir}`);
      }
    },
    finishCommitAndDeletePending: (effectiveTarget, expectedTargetIdentity, opts) => {
      const ack = sendPinCommand<PinAckBase>(
        cmdFinishCommitFile,
        ackFinishCommitFile,
        {
          expectedTargetPath: effectiveTarget,
          expectedTargetDev: expectedTargetIdentity.dev,
          expectedTargetIno: expectedTargetIdentity.ino,
          pendingFileName: MIGRATION_PENDING_FILE_NAME,
          failFinishCommit: opts?.testFailFinishCommitPendingDelete === true,
          testSimulatePinUnresponsive: opts?.testSimulatePinUnresponsive === true,
        },
        opts?.testSimulatePinUnresponsive === true ? 120 : 15_000,
      );
      if (ack.ok !== true) {
        throw storageIsolationError(
          `句柄级清理 ${MIGRATION_PENDING_FILE_NAME} 失败（${ack.error || 'unknown'}）：${targetParentDir}`,
        );
      }
      const stopped = release();
      if (!stopped || opts?.testSimulateFinishCommitStopFail === true) {
        throw storageIsolationError(
          `提交收尾后无法确认锁定守护进程已停止（PIN_DAEMON_STOP_UNCONFIRMED）：${effectiveTarget}`,
          'PIN_DAEMON_STOP_UNCONFIRMED',
        );
      }
    },
    release,
  };
  return win32Pin;
}

function verifyPinnedParentIdentity(
  pin: MigrationTargetParentPin,
  effectiveTarget: string,
  expectedTargetIdentity?: KernelObjectIdentity,
): void {
  if (hasMigrationQuarantinePathSegment(effectiveTarget)) {
    throw storageIsolationError(
      `目标路径校验失败：命中迁移回滚隔离暂存区（${MIGRATION_CLEANUP_QUARANTINE_PREFIX}*）：${effectiveTarget}`,
    );
  }
  const currentParentIdentity = readKernelObjectIdentity(pin.finalParentPath);
  if (
    currentParentIdentity.dev !== pin.parentIdentity.dev ||
    currentParentIdentity.ino !== pin.parentIdentity.ino
  ) {
    throw storageIsolationError(
      `目标父目录内核身份发生变化（expected=${pin.parentIdentity.dev}:${pin.parentIdentity.ino}, actual=${currentParentIdentity.dev}:${currentParentIdentity.ino}）：${pin.finalParentPath}`,
    );
  }
  if (expectedTargetIdentity) {
    const actualTargetIdentity = readKernelObjectIdentity(effectiveTarget);
    if (
      actualTargetIdentity.dev !== expectedTargetIdentity.dev ||
      actualTargetIdentity.ino !== expectedTargetIdentity.ino
    ) {
      throw storageIsolationError(
        `迁移目标目录在改名后发生内核身份变化（expected=${expectedTargetIdentity.dev}:${expectedTargetIdentity.ino}, actual=${actualTargetIdentity.dev}:${actualTargetIdentity.ino}）：${effectiveTarget}`,
      );
    }
    const realTarget = fs.realpathSync.native(effectiveTarget);
    if (
      hasMigrationQuarantinePathSegment(realTarget) ||
      resolveCanonicalPath(realTarget) !== resolveCanonicalPath(effectiveTarget)
    ) {
      throw storageIsolationError(
        `迁移目标目录实际路径发生重定向或落入隔离暂存区：expected=${effectiveTarget}, real=${realTarget}`,
      );
    }
  }
}

interface InternalValidationResult {
  preview: DataDirMigrationPreview;
  hasIsolationFailure: boolean;
  resolvedTarget: string | null;
}

function evaluateMigrationPreview(
  input: DataDirMigrationPreviewInput,
): InternalValidationResult {
  const blockedReasons: string[] = [];
  const warnings: string[] = [];
  let hasIsolationFailure = false;

  const isOverridden = input.layout.source === 'env';
  const overrideReason = isOverridden
    ? '当前通过 --data-dir 或环境变量 JIUSHILILU_DATA_DIR 覆盖了数据目录，覆盖态下禁止改写全局 local-config.json；请移除覆盖参数后再执行迁移。'
    : null;
  if (overrideReason) {
    blockedReasons.push(overrideReason);
    warnings.push(overrideReason);
  }

  const rawTarget = typeof input.targetDir === 'string' ? input.targetDir.trim() : '';
  let resolvedTarget: string | null = null;

  if (!rawTarget) {
    blockedReasons.push('目标路径不能为空');
  } else if (!path.isAbsolute(rawTarget)) {
    blockedReasons.push('目标路径必须是绝对路径');
  } else {
    resolvedTarget = path.resolve(rawTarget);
  }

  if (input.activeTaskCount > 0) {
    blockedReasons.push(
      `当前有 ${input.activeTaskCount} 个运行中的任务，请等待任务完成或停止后再迁移数据目录`,
    );
  }

  if (resolvedTarget) {
    const boundaryCheck = validateTargetPathBoundaries(resolvedTarget, input);
    blockedReasons.push(...boundaryCheck.blockedReasons);
    if (boundaryCheck.hasIsolationFailure) {
      hasIsolationFailure = true;
    }

    // 5. P2-08：仅当前置所有静态/隔离校验全部通过时，才执行磁盘写探针，避免向被拒父目录写探针文件
    if (blockedReasons.length === 0 && !hasIsolationFailure) {
      const targetStat = tryLstatSync(resolvedTarget);

      if (targetStat !== null) {
        if (targetStat.isSymbolicLink() || !targetStat.isDirectory()) {
          blockedReasons.push(`目标路径已存在且不是普通文件夹：${resolvedTarget}`);
        } else {
          let entries: string[] | null = null;
          try {
            entries = fs.readdirSync(resolvedTarget);
          } catch {
            blockedReasons.push(`无法读取目标目录内容：${resolvedTarget}`);
          }
          // S32：读取目标目录失败后直接跳过非空判定与写探针，绝不向已拒目标写探针文件
          if (entries !== null) {
            if (entries.length > 0) {
              blockedReasons.push(`目标文件夹非空，请选择空文件夹或新建目录：${resolvedTarget}`);
            } else if (blockedReasons.length === 0 && !probeWritableDir(resolvedTarget)) {
              blockedReasons.push(`目标文件夹不可写，请检查目录权限：${resolvedTarget}`);
            }
          }
        }
      } else {
        const ancestor = findNearestExistingAncestor(resolvedTarget);
        if (!ancestor) {
          blockedReasons.push(`找不到目标路径的可用父目录：${resolvedTarget}`);
        } else {
          const ancestorStat = tryLstatSync(ancestor);
          if (!ancestorStat || !ancestorStat.isDirectory()) {
            blockedReasons.push(`目标父路径不是有效文件夹：${ancestor}`);
          } else if (!probeWritableDir(ancestor)) {
            blockedReasons.push(`目标所在父目录不可写，请检查权限：${ancestor}`);
          }
        }
      }
    }
  }

  let fileCount = 0;
  let totalBytes = 0;
  try {
    const scanned = collectSourceFiles(input.layout.baseDataDir, { rejectSymlinks: false });
    fileCount = scanned.files.length;
    totalBytes = scanned.totalBytes;
  } catch (err) {
    blockedReasons.push(err instanceof Error ? err.message : String(err));
  }

  return {
    preview: {
      currentDataDir: input.layout.baseDataDir,
      currentSource: input.layout.source,
      targetDataDir: resolvedTarget ?? rawTarget,
      localConfigPath: input.localConfigPath,
      canMigrate: blockedReasons.length === 0,
      isOverridden,
      overrideReason,
      blockedReasons,
      warnings,
      activeTaskCount: input.activeTaskCount,
      fileCount,
      totalBytes,
    },
    hasIsolationFailure,
    resolvedTarget,
  };
}

export function previewDataDirMigration(
  input: DataDirMigrationPreviewInput,
): DataDirMigrationPreview {
  return evaluateMigrationPreview(input).preview;
}

export function executeDataDirMigration(
  input: ExecuteDataDirMigrationInput,
): DataDirMigrationResult {
  const evaluation = evaluateMigrationPreview(input);
  const { preview, hasIsolationFailure, resolvedTarget } = evaluation;

  if (!preview.canMigrate || !resolvedTarget) {
    const message = preview.blockedReasons[0] ?? '当前条件不满足，无法迁移数据目录';
    if (hasIsolationFailure) {
      throw storageIsolationError(message);
    }
    throw validationError(message);
  }

  const releaseLock = acquireMigrationLock(input.layout.baseDataDir, {
    targetDir: resolvedTarget,
    localConfigPath: input.localConfigPath,
  });

  const isTestEnv = process.env.VITEST === 'true' || process.env.NODE_ENV === 'test';
  let parentPin: MigrationTargetParentPin | null = null;
  let effectiveTarget = resolvedTarget;
  let stagingDir = path.join(
    path.dirname(resolvedTarget),
    `${path.basename(resolvedTarget)}.staging-${crypto.randomUUID().slice(0, 8)}`,
  );
  const copiedFiles: CopiedMigrationFileInfo[] = [];
  let copiedBytes = 0;
  let dbSha256: string | null = null;
  let dbVerified = false;
  let stagingCreated = false;
  let stagingIdentity: KernelObjectIdentity | null = null;
  let stagingManifest: ReturnType<typeof collectStagingManifest> | null = null;
  let targetPreExisted = false;
  let targetEmptyShellRemovalAttempted = false;
  let targetEmptyShellRemoved = false;
  let targetRenamed = false;
  let localConfigSwitched = false;
  let committedMarkerWritten = false;
  let keepPermanentLock = false;
  let tryOrCatchFailed = false;
  let pinStopUnconfirmed = false;
  let savedParentPath = '';
  let savedParentIdentity: KernelObjectIdentity | null = null;

  try {
    if (isTestEnv) {
      input.onAfterPreviewBeforeStaging?.();
    }
    parentPin = acquireMigrationTargetParentPin(
      path.dirname(resolvedTarget),
      path.basename(resolvedTarget),
      input,
      isTestEnv
        ? {
            platformOverride: input.testParentPinPlatformOverride,
            executablePathOverride: input.testPinExecutablePath,
            testPinStopTimeoutMs: input.testPinStopTimeoutMs,
            testSimulatePinKillFail: input.testSimulatePinKillFail,
            testSimulateRemoveEmptyPinUnresponsive: input.testSimulateRemoveEmptyPinUnresponsive,
            testSimulateRemoveEmptyAfterDeletePinUnresponsive:
              input.testSimulateRemoveEmptyAfterDeletePinUnresponsive,
            testSimulateUnpinPinUnresponsive: input.testSimulateUnpinPinUnresponsive,
          }
        : undefined,
    );
    savedParentPath = parentPin.finalParentPath;
    savedParentIdentity = parentPin.parentIdentity;
    effectiveTarget = path.join(parentPin.finalParentPath, path.basename(resolvedTarget));
    if (hasMigrationQuarantinePathSegment(effectiveTarget)) {
      throw storageIsolationError(
        `迁移目标目录落入迁移回滚隔离暂存区（${MIGRATION_CLEANUP_QUARANTINE_PREFIX}*）：${effectiveTarget}`,
      );
    }
    const resolvedBoundaryCheck = validateTargetPathBoundaries(effectiveTarget, input);
    if (
      resolvedBoundaryCheck.blockedReasons.length > 0 ||
      resolvedBoundaryCheck.hasIsolationFailure
    ) {
      throw storageIsolationError(
        `迁移目标实际路径违反隔离边界（${resolvedBoundaryCheck.blockedReasons[0] ?? '隔离校验失败'}）：${effectiveTarget}`,
      );
    }
    verifyPinnedParentIdentity(parentPin, effectiveTarget);
    stagingDir = path.join(
      parentPin.finalParentPath,
      `${path.basename(effectiveTarget)}.staging-${crypto.randomUUID().slice(0, 8)}`,
    );

    // P0-04：在最终 walCheckpoint 前冻结宿主所有新写入并排空延迟写
    input.freezeWrites?.();

    const sourceBaseIdentity = readKernelObjectIdentity(input.layout.baseDataDir);
    const assertSourceBaseUnchanged = (): void => {
      const curSourceStat = fs.lstatSync(input.layout.baseDataDir, { bigint: true });
      if (
        curSourceStat.isSymbolicLink() ||
        !curSourceStat.isDirectory() ||
        curSourceStat.dev.toString() !== sourceBaseIdentity.dev ||
        curSourceStat.ino.toString() !== sourceBaseIdentity.ino
      ) {
        throw storageIsolationError(
          `检测到源数据目录在迁移检查或拷贝期间内核身份发生变化，已中止迁移：${input.layout.baseDataDir}`,
        );
      }
    };

    // S04：获取迁移锁并冻结本进程写入后、执行最终 WAL checkpoint 前，确认不存在其他外部存活写租约
    const externalLeases = listLiveRuntimeWriterLeases(input.layout.baseDataDir, {
      excludePid: process.pid,
      expectedBaseIdentity: sourceBaseIdentity,
    });
    if (externalLeases.length > 0) {
      const leaseDetails = externalLeases
        .map((lease) => `pid=${lease.pid}(${lease.purpose})`)
        .join(', ');
      throw storageIsolationError(
        `检测到外部进程仍持有数据目录写租约（${leaseDetails}），已中止迁移；请等待外部写入进程退出后重试。`,
      );
    }

    const checkpoint = input.walCheckpoint();
    if (checkpoint.busy !== 0) {
      throw validationError(
        `数据库 WAL 检查点未能完整落盘（busy=${checkpoint.busy}），请等待任务空闲后重试`,
      );
    }
    assertSourceBaseUnchanged();
    input.lockStorageReadOnly?.();

    const { files } = collectSourceFiles(input.layout.baseDataDir, {
      rejectSymlinks: true,
    });

    // P1-16：先拷贝到同卷独占暂存目录，全部校验通过后再原子改名就位
    stagingIdentity = parentPin.createStagingDir(stagingDir);
    stagingCreated = true;

    for (const file of files) {
      const stagingTargetPath = path.join(stagingDir, file.relativePath);
      fs.mkdirSync(path.dirname(stagingTargetPath), { recursive: true });
      const srcHash = sha256File(file.sourcePath);
      fs.copyFileSync(file.sourcePath, stagingTargetPath);
      const dstHash = sha256File(stagingTargetPath);

      if (srcHash.size !== dstHash.size || srcHash.sha256 !== dstHash.sha256) {
        throw validationError(`文件校验不一致，已中止迁移：${file.relativePath}`);
      }

      copiedFiles.push({
        relativePath: file.relativePath,
        targetPath: stagingTargetPath,
        size: dstHash.size,
        sha256: dstHash.sha256,
      });
      copiedBytes += dstHash.size;
    }
    assertSourceBaseUnchanged();

    if (input.layout.isTestMode) {
      const rootMarker = path.join(stagingDir, TEST_DIR_MARKER_FILE);
      if (!fs.existsSync(rootMarker)) {
        fs.writeFileSync(rootMarker, 'isolated-test-storage\n', 'utf8');
      }
      const targetStorageDir = path.join(stagingDir, 'storage');
      fs.mkdirSync(targetStorageDir, { recursive: true });
      const storageMarker = path.join(targetStorageDir, TEST_DIR_MARKER_FILE);
      if (!fs.existsSync(storageMarker)) {
        fs.writeFileSync(storageMarker, 'isolated-test-storage\n', 'utf8');
      }
    }

    if (input.beforeCommitVerify) {
      input.beforeCommitVerify({
        targetDataDir: stagingDir,
        copiedFiles,
      });
    }

    // P1-16：正式提交前无条件执行全量文件 SHA-256 复核
    for (const copied of copiedFiles) {
      const current = sha256File(copied.targetPath);
      if (current.size !== copied.size || current.sha256 !== copied.sha256) {
        throw validationError(`提交前完整性二次校验失败，已回滚迁移：${copied.relativePath}`);
      }
    }

    // P1-16：若存在主库，无条件执行只读 PRAGMA integrity_check
    const dbRelative = path.join('storage', 'jiushililu.db');
    const copiedDb = copiedFiles.find((f) => f.relativePath === dbRelative);
    if (copiedDb) {
      runIntegrityCheckReadOnly(copiedDb.targetPath);
      dbSha256 = copiedDb.sha256;
      dbVerified = true;
    }

    // S08：严格继承源目录已确认的 v3 .appdata-marker 归属与实际迁入条目的交集；
    // 若源目录无合法 v3 标记，绝不为暂存区生成标记并清理暂存区可能存在的旧版/无效标记。
    writeStagingAppDataMarkerV3(input.layout.baseDataDir, stagingDir);

    // 原子改名就位：若目标为空目录，先移除空壳再整体改名
    const existingTargetStat = tryLstatSync(effectiveTarget);
    if (existingTargetStat !== null) {
      if (existingTargetStat.isSymbolicLink() || !existingTargetStat.isDirectory()) {
        throw validationError(`目标路径已存在且不是普通文件夹：${effectiveTarget}`);
      }
      const existingEntries = fs.readdirSync(effectiveTarget);
      if (existingEntries.length > 0) {
        throw validationError(`目标文件夹在迁移期间变为非空，已中止迁移：${effectiveTarget}`);
      }
      targetPreExisted = true;
      targetEmptyShellRemovalAttempted = true;
      parentPin.removeEmptyTargetDir(effectiveTarget);
      targetEmptyShellRemoved = true;
      if (isTestEnv) {
        input.onAfterRemoveEmptyTargetBeforeRename?.();
      }
    }

    // S06：改名前先在 stagingDir 原子落盘可核验的 v2 .migration.pending 归属凭证（含目标根、文件与目录内核身份），
    // 确保改名后、配置切换前若崩溃，重启通过 Win32 独占内核句柄绑定校验与删除己方副本，绝不误删新增或掉包对象。
    stagingManifest = collectStagingManifest(stagingDir);
    const previousConfigRaw = readLocalConfigDataDir(input.localConfigPath);
    const previousConfigDataDir = previousConfigRaw
      ? resolveCanonicalPath(previousConfigRaw)
      : null;
    const pendingPayload: MigrationPendingPayload = {
      schemaVersion: 2,
      migrationNonce: releaseLock.nonce,
      sourceDataDir: resolveCanonicalPath(input.layout.baseDataDir),
      targetDataDir: resolveCanonicalPath(effectiveTarget),
      localConfigPath: resolveCanonicalPath(input.localConfigPath),
      previousConfigDataDir,
      targetPreExisted,
      targetDirIdentity: stagingManifest.targetDirIdentity,
      pid: process.pid,
      ...(typeof parentPin.daemonPid === 'number' ? { daemonPid: parentPin.daemonPid } : {}),
      createdAt: new Date().toISOString(),
      files: stagingManifest.files,
      directories: stagingManifest.directories,
    };
    const pendingTmpPath = path.join(
      stagingDir,
      `${MIGRATION_PENDING_FILE_NAME}.tmp-${process.pid}-${crypto.randomUUID().slice(0, 8)}`,
    );
    const pendingFinalPath = path.join(stagingDir, MIGRATION_PENDING_FILE_NAME);
    const pendingBytes = Buffer.from(`${JSON.stringify(pendingPayload, null, 2)}\n`, 'utf8');
    const pendingSha256 = crypto.createHash('sha256').update(pendingBytes).digest('hex');
    let pendingIdentity: KernelObjectIdentity;
    const pendingFd = fs.openSync(pendingTmpPath, 'wx', 0o600);
    try {
      fs.writeFileSync(pendingFd, pendingBytes);
      fs.fsyncSync(pendingFd);
      const pendingStat = fs.fstatSync(pendingFd, { bigint: true });
      pendingIdentity = {
        dev: pendingStat.dev.toString(),
        ino: pendingStat.ino.toString(),
      };
    } finally {
      fs.closeSync(pendingFd);
    }
    try {
      fs.renameSync(pendingTmpPath, pendingFinalPath);
    } catch (err) {
      try {
        fs.rmSync(pendingTmpPath, { force: true });
      } catch {
        // ignore temp cleanup error
      }
      throw err;
    }

    verifyPinnedParentIdentity(parentPin, effectiveTarget);
    try {
      parentPin.renameAndPinTarget({
        stagingDir,
        effectiveTarget,
        expectedTargetIdentity: stagingManifest.targetDirIdentity,
        expectedPendingIdentity: pendingIdentity,
        expectedPendingSha256: pendingSha256,
        expectedNonce: releaseLock.nonce,
        testAfterRenameBeforePendingOpen: isTestEnv
          ? input.testAfterRenameBeforePendingOpen
          : undefined,
        testSimulateRenameAckCorrupt: isTestEnv ? input.testSimulateRenameAckCorrupt : undefined,
        testSimulateRenameAckMode: isTestEnv ? input.testSimulateRenameAckMode : undefined,
        testRenameAckTimeoutMs: isTestEnv ? input.testRenameAckTimeoutMs : undefined,
        testFailPostRenameQuarantine: isTestEnv ? input.testFailPostRenameQuarantine : undefined,
      });
    } catch (renameErr) {
      const errObj = renameErr as {
        renamedToTarget?: boolean;
        quarantined?: boolean;
        pinUnresponsive?: boolean;
      } | null;
      if (errObj?.renamedToTarget === true && errObj?.quarantined === true) {
        targetRenamed = false;
      } else if (errObj?.renamedToTarget === true) {
        targetRenamed = true;
      } else if (errObj?.pinUnresponsive === true) {
        let pinStopped = false;
        try {
          pinStopped = parentPin.release();
        } catch {
          pinStopped = false;
        }
        if (!pinStopped) {
          pinStopUnconfirmed = true;
          parentPin = null;
          throw storageIsolationError(
            `无法确认锁定守护进程已停止，已中止对目标与暂存目录的后续探测和清理：${effectiveTarget}`,
            'PIN_DAEMON_STOP_UNCONFIRMED',
          );
        }
        parentPin = null;
        try {
          const targetNowStat = tryLstatSync(effectiveTarget);
          const stagingStillExists = tryLstatSync(stagingDir) !== null;
          if (targetNowStat !== null && !stagingStillExists) {
            targetRenamed = true;
          } else if (
            targetNowStat !== null &&
            !targetNowStat.isSymbolicLink() &&
            targetNowStat.isDirectory()
          ) {
            const curTargetId = readKernelObjectIdentity(effectiveTarget);
            if (
              curTargetId.dev === stagingManifest.targetDirIdentity.dev &&
              curTargetId.ino === stagingManifest.targetDirIdentity.ino
            ) {
              targetRenamed = true;
            }
          }
        } catch {
          // keep false only if target unreachable
        }
      }
      throw renameErr;
    }
    targetRenamed = true;
    verifyPinnedParentIdentity(parentPin, effectiveTarget, stagingManifest.targetDirIdentity);

    // S06 阶段 1（写前持久封锁）：先记录迁移前 local-config 指向，再将旧目录 .migration.lock
    // 原子升级为 permanentReadOnly: true 并 fsync 落盘；若在配置切换前崩溃，下次启动可识别、回滚目标并安全恢复；
    // 若配置已切换至新目录则永久拒开旧库。
    sealMigrationLockPermanentReadOnly(input.layout.baseDataDir, effectiveTarget, {
      expectedNonce: releaseLock.nonce,
      localConfigPath: input.localConfigPath,
      previousConfigDataDir,
      targetPreExisted,
    });
    input.onAfterSealBeforeConfigSwitch?.();

    verifyPinnedParentIdentity(parentPin, effectiveTarget, stagingManifest.targetDirIdentity);
    // S06 阶段 2（永久锁已落盘后再切 local-config.json）：
    const committedAt = new Date().toISOString();
    writeLocalConfigAtomically(input.localConfigPath, {
      dataDir: effectiveTarget,
      dataDirIdentity: stagingManifest.targetDirIdentity,
      migratedFrom: input.layout.baseDataDir,
      migratedAt: committedAt,
    });
    localConfigSwitched = true;
    keepPermanentLock = true;
    try {
      input.onLocalConfigSwitched?.();
    } catch {
      // preserve commit state while ensuring read-only lock is attempted
    }
    if (isTestEnv) {
      input.testOnAfterConfigWriteBeforeFinishCommit?.();
    }
    parentPin.finishCommitAndDeletePending(effectiveTarget, stagingManifest.targetDirIdentity, {
      migrationNonce: releaseLock.nonce,
      committedAt,
      testFailFinishCommitPendingDelete: isTestEnv
        ? input.testFailFinishCommitPendingDelete
        : undefined,
      testSimulateFinishCommitStopFail: isTestEnv
        ? input.testSimulateFinishCommitStopFail
        : undefined,
      testSimulatePinUnresponsive: isTestEnv
        ? input.testSimulateFinishCommitAckTimeout
        : undefined,
    });
    parentPin = null;

    // S06 阶段 3：落盘 .migration.committed 接力永久封锁旧目录；仅在成功后才允许 finally 释放 .migration.lock。
    writeMigrationCommittedMarker(input.layout.baseDataDir, {
      previousDataDir: input.layout.baseDataDir,
      targetDataDir: effectiveTarget,
      committedAt,
      pid: process.pid,
    });
    committedMarkerWritten = true;
    keepPermanentLock = false;
  } catch (err) {
    tryOrCatchFailed = true;
    let activeErr: unknown = err;
    const isPinUnresponsiveErr = (e: unknown): boolean =>
      e !== null &&
      typeof e === 'object' &&
      (e as { pinUnresponsive?: boolean }).pinUnresponsive === true;

    if (isPinUnresponsiveErr(activeErr) && parentPin) {
      let stopped: boolean;
      try {
        stopped = parentPin.release();
      } catch {
        stopped = false;
      }
      parentPin = null;
      if (!stopped) {
        pinStopUnconfirmed = true;
        if (!localConfigSwitched) {
          activeErr = storageIsolationError(
            `无法确认锁定守护进程已停止，已中止对目标与暂存目录的后续探测和清理：${effectiveTarget}`,
            'PIN_DAEMON_STOP_UNCONFIRMED',
          );
        }
      }
    }

    if (isTestEnv) {
      try {
        input.onBeforeCatchCleanup?.();
      } catch {
        // preserve rollback execution
      }
    }

    // S06：保持父目录内核锁直至 staging 清理 / 空壳重建 / 回滚全部完成
    if (!pinStopUnconfirmed && stagingCreated && !targetRenamed) {
      try {
        if (parentPin) {
          verifyPinnedParentIdentity(parentPin, effectiveTarget);
        }
        const stgStat = tryLstatSync(stagingDir);
        if (stgStat !== null && !stgStat.isSymbolicLink() && stgStat.isDirectory() && stagingIdentity) {
          const actualStgId = readKernelObjectIdentity(stagingDir);
          if (actualStgId.dev === stagingIdentity.dev && actualStgId.ino === stagingIdentity.ino) {
            fs.rmSync(stagingDir, { recursive: true, force: true });
          }
        }
      } catch {
        // ignore staging cleanup error
      }
    }

    let rollbackFailureDetail: string | null = null;
    let rollbackTargetSealFailed = false;
    if (!pinStopUnconfirmed && targetRenamed && !localConfigSwitched) {
      // staging 已改名为目标但 local-config 未切换：先仅释出目标与 .migration.pending 子句柄以便独占锁定，同时继续持稳父目录锁
      try {
        if (parentPin) {
          try {
            parentPin.unpinTarget();
          } catch (unpinErr) {
            if (isPinUnresponsiveErr(unpinErr)) {
              let stopped = false;
              try {
                stopped = parentPin.release();
              } catch {
                stopped = false;
              }
              parentPin = null;
              if (!stopped) {
                pinStopUnconfirmed = true;
                throw storageIsolationError(
                  `无法确认锁定守护进程已停止，已中止对目标与暂存目录的后续探测和清理：${effectiveTarget}`,
                  'PIN_DAEMON_STOP_UNCONFIRMED',
                );
              }
            } else {
              throw unpinErr;
            }
          }
        }
        rollbackOwnedMigrationTargetByPendingManifest({
          sourceDataDir: input.layout.baseDataDir,
          targetDataDir: effectiveTarget,
          expectedNonce: releaseLock.nonce,
          localConfigPath: input.localConfigPath,
          fallbackTargetPreExisted: targetPreExisted,
          testPostQuarantineFault: input.testRollbackPostQuarantineFault,
          strictImmediateRollback: stagingManifest
            ? { expectedTargetIdentity: stagingManifest.targetDirIdentity }
            : undefined,
        });
      } catch (rollbackErr) {
        rollbackTargetSealFailed =
          rollbackErr !== null &&
          typeof rollbackErr === 'object' &&
          (rollbackErr as { targetSealFailed?: boolean }).targetSealFailed === true;
        rollbackFailureDetail =
          rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr);
        console.error(
          `[data-dir-migration] 即时回滚未提交迁移目标失败（${effectiveTarget}）：`,
          rollbackFailureDetail,
        );
      }
    } else if (!pinStopUnconfirmed && !targetRenamed && targetPreExisted) {
      let shouldRestoreEmptyShell = targetEmptyShellRemoved;
      let shellProbeError: unknown = null;
      if (!shouldRestoreEmptyShell && targetEmptyShellRemovalAttempted) {
        const probe = probeLstatSync(effectiveTarget);
        if (probe.status === 'enoent') {
          shouldRestoreEmptyShell = true;
        } else if (probe.status === 'error') {
          shellProbeError = probe.error;
        }
      }
      if (shellProbeError) {
        rollbackFailureDetail = `探测既有空目录状态失败，无法确认是否需重建（${effectiveTarget}）：${
          shellProbeError instanceof Error ? shellProbeError.message : String(shellProbeError)
        }`;
        console.error('[data-dir-migration]', rollbackFailureDetail);
      } else if (shouldRestoreEmptyShell) {
        try {
          if (parentPin) {
            parentPin.restoreEmptyTargetDir(effectiveTarget);
          } else {
            if (!savedParentIdentity || hasMigrationQuarantinePathSegment(effectiveTarget)) {
              throw storageIsolationError(
                `缺少父目录内核身份基准或目标落入隔离区，拒绝按路径重建空壳：${effectiveTarget}`,
              );
            }
            const curParentStat = fs.lstatSync(savedParentPath, { bigint: true });
            if (
              curParentStat.isSymbolicLink() ||
              !curParentStat.isDirectory() ||
              curParentStat.dev.toString() !== savedParentIdentity.dev ||
              curParentStat.ino.toString() !== savedParentIdentity.ino
            ) {
              throw storageIsolationError(
                `目标父目录内核身份发生变化，拒绝重建空壳（${savedParentPath}）`,
              );
            }
            fs.mkdirSync(effectiveTarget);
          }
        } catch (restoreErr) {
          let stopSuffix = '';
          if (isPinUnresponsiveErr(restoreErr) && parentPin) {
            let stopped: boolean;
            try {
              stopped = parentPin.release();
            } catch {
              stopped = false;
            }
            parentPin = null;
            if (!stopped) {
              stopSuffix = '；且无法确认锁定守护进程已停止（PIN_DAEMON_STOP_UNCONFIRMED）';
            }
          }
          rollbackFailureDetail = `重建既有空目录壳失败（${effectiveTarget}${stopSuffix}）：${
            restoreErr instanceof Error ? restoreErr.message : String(restoreErr)
          }`;
          console.error('[data-dir-migration]', rollbackFailureDetail);
        }
      }
    }

    if (!localConfigSwitched) {
      try {
        input.unfreezeWrites?.();
      } catch {
        // ignore unfreeze error
      }
      if (rollbackFailureDetail) {
        const originalDetail = activeErr instanceof Error ? activeErr.message : String(activeErr);
        const outErr = storageIsolationError(
          `数据目录迁移失败（${originalDetail}），且即时回滚目标目录异常：${rollbackFailureDetail}`,
          rollbackFailureDetail,
        );
        if (
          rollbackTargetSealFailed ||
          (activeErr !== null &&
            typeof activeErr === 'object' &&
            (activeErr as { targetSealFailed?: boolean }).targetSealFailed === true)
        ) {
          (outErr as { targetSealFailed?: boolean }).targetSealFailed = true;
        }
        throw outErr;
      }
      throw activeErr;
    }

    // S06：一旦 localConfigSwitched === true 且 committed marker 写入失败，keepPermanentLock 保持为 true，
    // 阶段 1 已写入的 permanentReadOnly: true .migration.lock 在 finally 中绝不释放，确保后续新进程也永久拒写。
    keepPermanentLock = true;
    try {
      input.onLocalConfigSwitched?.();
    } catch {
      // preserve commit error
    }

    // 一旦 localConfigSwitched === true，严禁调用 unfreezeWrites()，保持旧运行时冻结只读并明确提示
    const detail = activeErr instanceof Error ? activeErr.message : String(activeErr);
    if (pinStopUnconfirmed || /PIN_DAEMON_STOP_UNCONFIRMED/.test(detail)) {
      throw storageIsolationError(
        `本地配置已切换，但无法确认迁移目标父目录锁定守护进程已停止（${effectiveTarget}）：${detail}。旧运行时已保持冻结只读状态，请先核查并清理残留守护进程后再重启应用。`,
        'PIN_DAEMON_STOP_UNCONFIRMED',
      );
    }
    if (/TARGET_IDENTITY_OR_PATH_MISMATCH_AT_COMMIT|MISSING_PENDING_HANDLE_AT_COMMIT|MISSING_PENDING_OR_TARGET_HANDLE_AT_COMMIT|PENDING_IDENTITY_MISMATCH_AT_COMMIT|PENDING_COMMIT_REWRITE_FAILED|READ_FINISH_CMD_FAILED|PARSE_FINISH_CMD_FAILED|PARSE_FINISH_CMD_INCOMPLETE|ENOENT|No such file|内核身份|身份.*变化|路径.*变化|身份|路径/.test(detail)) {
      throw storageIsolationError(
        `本地配置已切换，但迁移提交收尾校验发现目标目录内核身份或规范路径异常（${effectiveTarget}）：${detail}。已阻止将目标目录作为新数据目录启用，旧运行时保持冻结只读；请勿写入新目录并检查目录一致性后再做恢复或重新迁移。`,
      );
    }
    throw storageIsolationError(
      `本地配置已切换至新数据目录（${effectiveTarget}），但迁移提交收尾（清理 .migration.pending 或写入旧目录 .migration.committed）失败：${detail}。旧运行时已保持冻结只读状态，请立即重启应用以切换至新目录。`,
    );
  } finally {
    parentPin?.release();
    if (!keepPermanentLock && (!localConfigSwitched || committedMarkerWritten)) {
      if (tryOrCatchFailed) {
        try {
          releaseLock({ allowPermanentReadOnly: true });
        } catch {
          // preserve original migration failure error
        }
      } else {
        releaseLock({ allowPermanentReadOnly: true });
      }
    }
  }

  const result: DataDirMigrationResult = {
    migrated: true,
    previousDataDir: input.layout.baseDataDir,
    targetDataDir: effectiveTarget,
    localConfigPath: input.localConfigPath,
    copiedFileCount: copiedFiles.length,
    copiedBytes,
    dbSha256,
    dbVerified,
    needsRestart: true,
    warnings: preview.warnings,
    message: `已成功复制并校验 ${copiedFiles.length} 个文件至新目录，当前旧目录已锁定为只读，重启应用后生效（原目录已完整保留）。`,
  };
  input.onMigrationCommitted?.(result);
  return result;
}
