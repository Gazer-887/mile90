import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { isPathSameOrInside, resolveCanonicalPath } from '../core/paths.js';
import {
  MIGRATION_CLEANUP_QUARANTINE_PREFIX, MIGRATION_COMMITTED_FILE_NAME,
  MIGRATION_LOCK_FILE_NAME, MIGRATION_LOCK_MUTEX_FILE_NAME, MIGRATION_PENDING_FILE_NAME,
  assertDataDirMatchesLocalConfigIdentity, assertDataDirWritableForRuntime,
  getDefaultLocalConfigPath, hasMigrationQuarantinePathSegment,
  hasSymbolicLinkOrReparseAncestor, resolveHostDataLayout, tryCreateDirExclusively,
  withPinnedLocalConfigDataDir,
} from '../host/data-dir.js';

export function getCliArgValue(
  flagName: string,
  argv: readonly string[] = process.argv,
): string | undefined {
  const eqPrefix = `${flagName}=`;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? '';
    if (arg.startsWith(eqPrefix)) {
      const val = arg.slice(eqPrefix.length).trim();
      return val || undefined;
    }
    if (arg === flagName) {
      const next = argv[i + 1];
      if (next && !next.startsWith('-')) {
        const trimmed = next.trim();
        return trimmed || undefined;
      }
      return undefined;
    }
  }
  return undefined;
}

export const APP_ID = 'com.jiushililu.desktop';

export const APP_DATA_MARKER_FILE = '.appdata-marker';

export const APP_DATA_MARKER_SCHEMA_VERSION = 3;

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

const APP_DATA_ALLOWED_SUBDIR_SET = new Set<string>(
  APP_DATA_ALLOWED_SUBDIRS.map((name) => name.toLowerCase()),
);

export const APP_DATA_ALLOWED_ROOT_FILE_SET = new Set<string>([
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
]);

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

interface AppDataMarkerV3 {
  schemaVersion: number;
  appId: string;
  createdEmpty: true;
  ownedSubdirs: string[];
  ownedFiles: string[];
  updatedAt: string;
}

function readValidAppDataMarkerV3(markerPath: string): AppDataMarkerV3 | null {
  try {
    const markerStat = fs.lstatSync(markerPath);
    if (markerStat.isSymbolicLink() || !markerStat.isFile()) {
      return null;
    }
    const existing = JSON.parse(fs.readFileSync(markerPath, 'utf8')) as {
      schemaVersion?: unknown;
      appId?: unknown;
      createdEmpty?: unknown;
      ownedSubdirs?: unknown;
      ownedFiles?: unknown;
      updatedAt?: unknown;
    };
    if (
      typeof existing?.schemaVersion !== 'number' ||
      !Number.isInteger(existing.schemaVersion) ||
      existing.schemaVersion < APP_DATA_MARKER_SCHEMA_VERSION ||
      existing.appId !== APP_ID ||
      existing.createdEmpty !== true ||
      !Array.isArray(existing.ownedSubdirs) ||
      !Array.isArray(existing.ownedFiles)
    ) {
      return null;
    }
    const ownedSubdirs: string[] = [];
    for (const item of existing.ownedSubdirs) {
      if (!isValidSingleSegmentName(item) || !APP_DATA_ALLOWED_SUBDIR_SET.has(item.toLowerCase())) {
        return null;
      }
      ownedSubdirs.push(item);
    }
    const ownedFiles: string[] = [];
    for (const item of existing.ownedFiles) {
      if (!isValidSingleSegmentName(item) || !APP_DATA_ALLOWED_ROOT_FILE_SET.has(item.toLowerCase())) {
        return null;
      }
      ownedFiles.push(item);
    }
    return {
      schemaVersion: existing.schemaVersion,
      appId: APP_ID,
      createdEmpty: true,
      ownedSubdirs,
      ownedFiles,
      updatedAt: typeof existing.updatedAt === 'string' ? existing.updatedAt : new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

function writeMarkerPayloadAtomically(markerPath: string, payloadObj: AppDataMarkerV3): void {
  const payload = `${JSON.stringify(payloadObj, null, 2)}\n`;
  const tmpPath = `${markerPath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpPath, payload, 'utf8');
  try {
    fs.renameSync(tmpPath, markerPath);
  } catch (err) {
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }
}

/**
 * S08（P0-05）：严格归属打标。
 * - 仅当目标目录不存在或完全为空（0 条目）时才自动创建 v3 `.appdata-marker`（初始 ownedSubdirs=[]，ownedFiles=['.appdata-marker']）。
 * - 绝不对任何已存在的非空目录自动打标（即使其中恰好只有同名 `logs`/`plugins`/`config.json`），避免误认领用户目录。
 */
export function writeAppDataMarker(
  baseDataDir: string,
  options?: { pinnedBasePath?: string },
): string | null {
  try {
    const trimmed = baseDataDir.trim();
    if (!trimmed || trimmed.startsWith('\\\\') || trimmed.startsWith('//')) {
      return null;
    }
    const resolved = path.resolve(trimmed);
    if (path.parse(resolved).root === resolved) {
      return null;
    }
    if (hasSymbolicLinkOrReparseAncestor(resolved)) {
      return null;
    }
    if (hasMigrationQuarantinePathSegment(resolved)) {
      return null;
    }

    const effectiveBase = options?.pinnedBasePath ?? resolved;
    const markerPath = path.join(effectiveBase, APP_DATA_MARKER_FILE);
    const logicalMarkerPath = path.join(resolved, APP_DATA_MARKER_FILE);
    if (fs.existsSync(effectiveBase)) {
      const rootStat = fs.lstatSync(resolved);
      if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
        return null;
      }
      if (fs.existsSync(markerPath)) {
        return readValidAppDataMarkerV3(markerPath) ? logicalMarkerPath : null;
      }
      // 非空目录一律拒绝自动打标（哪怕仅有同名 logs/plugins/config.json）
      const entries = fs.readdirSync(effectiveBase);
      if (entries.length > 0) {
        return null;
      }
    } else {
      fs.mkdirSync(effectiveBase, { recursive: true });
    }

    writeMarkerPayloadAtomically(markerPath, {
      schemaVersion: APP_DATA_MARKER_SCHEMA_VERSION,
      appId: APP_ID,
      createdEmpty: true,
      ownedSubdirs: [],
      ownedFiles: [APP_DATA_MARKER_FILE],
      updatedAt: new Date().toISOString(),
    });
    return logicalMarkerPath;
  } catch {
    return null;
  }
}

/**
 * S08（P0-05）：仅在已存在合法 v3 `.appdata-marker` 的目录中，登记应用实际创建的子目录与根级文件。
 */
export function recordAppOwnedEntries(
  baseDataDir: string,
  entries: { subdirs?: readonly string[]; files?: readonly string[] },
  options?: { pinnedBasePath?: string },
): boolean {
  try {
    const resolved = path.resolve(baseDataDir.trim());
    if (
      !resolved ||
      path.parse(resolved).root === resolved ||
      hasSymbolicLinkOrReparseAncestor(resolved) ||
      hasMigrationQuarantinePathSegment(resolved)
    ) {
      return false;
    }
    const effectiveBase = options?.pinnedBasePath ?? resolved;
    const markerPath = path.join(effectiveBase, APP_DATA_MARKER_FILE);
    const existing = readValidAppDataMarkerV3(markerPath);
    if (!existing) {
      return false;
    }
    const subdirMap = new Map<string, string>();
    for (const s of existing.ownedSubdirs) {
      subdirMap.set(s.toLowerCase(), s);
    }
    const fileMap = new Map<string, string>();
    for (const f of existing.ownedFiles) {
      fileMap.set(f.toLowerCase(), f);
    }
    let changed = false;
    for (const raw of entries.subdirs ?? []) {
      if (!isValidSingleSegmentName(raw)) continue;
      const canonical = APP_DATA_ALLOWED_SUBDIRS.find((s) => s.toLowerCase() === raw.toLowerCase());
      if (canonical && !subdirMap.has(canonical.toLowerCase())) {
        subdirMap.set(canonical.toLowerCase(), canonical);
        changed = true;
      }
    }
    for (const raw of entries.files ?? []) {
      if (!isValidSingleSegmentName(raw)) continue;
      const lower = raw.toLowerCase();
      if (APP_DATA_ALLOWED_ROOT_FILE_SET.has(lower) && !fileMap.has(lower)) {
        fileMap.set(lower, lower);
        changed = true;
      }
    }
    if (!changed) {
      return true;
    }
    writeMarkerPayloadAtomically(markerPath, {
      ...existing,
      ownedSubdirs: Array.from(subdirMap.values()),
      ownedFiles: Array.from(fileMap.values()),
      updatedAt: new Date().toISOString(),
    });
    return true;
  } catch {
    return false;
  }
}

export function initializeEarlyDesktopDataDir(options: {
  env: NodeJS.ProcessEnv;
  explicitDataDir?: string;
  localConfigPath?: string;
  testMode: boolean;
  setUserDataPath: (dir: string) => void;
  testOnPinnedBeforeWrite?: () => void;
}): ReturnType<typeof resolveHostDataLayout> {
  const layout = resolveHostDataLayout({
    env: options.env,
    explicitDataDir: options.explicitDataDir,
    localConfigPath: options.localConfigPath,
    testMode: options.testMode,
  });
  const localCfgCheckOpts =
    layout.source === 'local-config'
      ? {
          localConfigPath:
            layout.localConfigPath ??
            options.localConfigPath ??
            getDefaultLocalConfigPath({ env: options.env }),
          expectedLocalConfigIdentity: layout.localConfigIdentity,
          requireLocalConfigMatch: true,
        }
      : undefined;
  try {
    return withPinnedLocalConfigDataDir(
      layout.baseDataDir,
      localCfgCheckOpts?.expectedLocalConfigIdentity ?? layout.observedDataDirIdentity,
      '桌面端冷启动数据目录校验',
      (ctx) => {
        assertDataDirWritableForRuntime(
          layout.baseDataDir,
          '桌面端冷启动数据目录校验',
          localCfgCheckOpts,
        );
        const pinnedBase = !options.testMode ? ctx.pinnedBasePath : layout.baseDataDir;
        const earlyMarker = writeAppDataMarker(layout.baseDataDir, { pinnedBasePath: pinnedBase });
        const electronUserDataDir = path.join(layout.baseDataDir, 'electron-userdata');
        const createdElectronUserData = tryCreateDirExclusively(
          path.join(pinnedBase, 'electron-userdata'),
        );
        options.setUserDataPath(electronUserDataDir);
        if (earlyMarker && createdElectronUserData) {
          recordAppOwnedEntries(
            layout.baseDataDir,
            { subdirs: ['electron-userdata'] },
            { pinnedBasePath: pinnedBase },
          );
        }
        if (localCfgCheckOpts) {
          assertDataDirMatchesLocalConfigIdentity(
            layout.baseDataDir,
            localCfgCheckOpts.localConfigPath,
            '桌面端冷启动数据目录校验',
            {
              expectedIdentity: localCfgCheckOpts.expectedLocalConfigIdentity,
              requireConfigMatch: true,
            },
          );
        }
        return layout;
      },
      {
        pinIfExistingWithoutConfigIdentity: layout.source === 'local-config',
        testOnPinnedBeforeWrite: options.testOnPinnedBeforeWrite,
      },
    );
  } catch (err) {
    if (err && typeof err === 'object') {
      (err as { rejectedDataDir?: string }).rejectedDataDir = layout.baseDataDir;
    }
    throw err;
  }
}

export function resolveRejectedStartupDataDirs(
  err: unknown,
  options: {
    env?: NodeJS.ProcessEnv;
    explicitDataDir?: string;
    localConfigPath?: string;
  } = {},
): string[] {
  const dirs: string[] = [];
  const seen = new Set<string>();
  const pushUnique = (raw: unknown): void => {
    if (typeof raw !== 'string') {
      return;
    }
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) {
      return;
    }
    seen.add(trimmed);
    dirs.push(trimmed);
  };
  const attachedRejected =
    err && typeof err === 'object'
      ? (err as { rejectedDataDir?: unknown }).rejectedDataDir
      : undefined;
  const hasAttached = typeof attachedRejected === 'string' && attachedRejected.trim().length > 0;
  pushUnique(attachedRejected);
  pushUnique(options.explicitDataDir);
  pushUnique(options.env?.JIUSHILILU_DATA_DIR);
  if (!hasAttached) {
    try {
      const resolved = resolveHostDataLayout({
        env: options.env,
        explicitDataDir: options.explicitDataDir,
        localConfigPath: options.localConfigPath,
        testMode: false,
      });
      pushUnique(resolved.baseDataDir);
    } catch (fallbackErr) {
      const fallbackRejected =
        fallbackErr && typeof fallbackErr === 'object'
          ? (fallbackErr as { rejectedDataDir?: unknown }).rejectedDataDir
          : undefined;
      pushUnique(fallbackRejected);
    }
  }
  return dirs;
}

const WIN32_DIAG_LOG_CSHARP = `
using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

public static class JsllS06DiagLogGuard {
  private const uint FILE_LIST_DIRECTORY = 0x00000001u;
  private const uint FILE_READ_DATA = 0x00000001u;
  private const uint FILE_WRITE_DATA = 0x00000002u;
  private const uint FILE_APPEND_DATA = 0x00000004u;
  private const uint FILE_READ_ATTRIBUTES = 0x00000080u;
  private const uint FILE_WRITE_ATTRIBUTES = 0x00000100u;
  private const uint DELETE = 0x00010000u;
  private const uint SYNCHRONIZE = 0x00100000u;
  private const uint FILE_SHARE_READ = 0x00000001u;
  private const uint FILE_SHARE_WRITE = 0x00000002u;
  private const uint CREATE_NEW = 1u;
  private const uint OPEN_EXISTING = 3u;
  private const uint FILE_FLAG_BACKUP_SEMANTICS = 0x02000000u;
  private const uint FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000u;
  private const uint ATTR_READONLY = 0x00000001u;
  private const uint FILE_ATTRIBUTE_DIRECTORY = 0x00000010u;
  private const uint ATTR_NORMAL = 0x00000080u;
  private const uint FILE_ATTRIBUTE_REPARSE_POINT = 0x00000400u;
  private const uint INVALID_FILE_ATTRIBUTES = 0xFFFFFFFFu;
  private const uint LOCKFILE_FAIL_IMMEDIATELY = 0x00000001u;
  private const uint LOCKFILE_EXCLUSIVE_LOCK = 0x00000002u;
  private const int ERROR_FILE_NOT_FOUND = 2;
  private const int ERROR_PATH_NOT_FOUND = 3;
  private const int ERROR_LOCK_VIOLATION = 33;
  private const int ERROR_FILE_EXISTS = 80;
  private const int ERROR_ALREADY_EXISTS = 183;

  [StructLayout(LayoutKind.Sequential)]
  private struct OVERLAPPED {
    public UIntPtr Internal;
    public UIntPtr InternalHigh;
    public uint Offset;
    public uint OffsetHigh;
    public IntPtr hEvent;
  }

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

  [DllImport("kernel32.dll", EntryPoint = "GetFileAttributesW", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern uint GetFileAttributesW(string lpFileName);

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

  [DllImport("kernel32.dll", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool GetFileSizeEx(SafeFileHandle hFile, out long lpFileSize);

  [DllImport("kernel32.dll", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool SetFilePointerEx(SafeFileHandle hFile, long liDistanceToMove, out long lpNewFilePointer, uint dwMoveMethod);

  [DllImport("kernel32.dll", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool SetEndOfFile(SafeFileHandle hFile);

  [DllImport("kernel32.dll", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool LockFileEx(SafeFileHandle hFile, uint dwFlags, uint dwReserved, uint nNumberOfBytesToLockLow, uint nNumberOfBytesToLockHigh, ref OVERLAPPED lpOverlapped);

  [DllImport("kernel32.dll", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool UnlockFileEx(SafeFileHandle hFile, uint dwReserved, uint nNumberOfBytesToLockLow, uint nNumberOfBytesToLockHigh, ref OVERLAPPED lpOverlapped);

  [DllImport("kernel32.dll", EntryPoint = "SetFileInformationByHandle", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool SetFileBasicInfoByHandle(SafeFileHandle hFile, int fileInformationClass, ref FILE_BASIC_INFO lpFileInformation, uint dwBufferSize);

  [DllImport("kernel32.dll", EntryPoint = "SetFileInformationByHandle", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool SetFileDispositionInfoByHandle(SafeFileHandle hFile, int fileInformationClass, ref FILE_DISPOSITION_INFO lpFileInformation, uint dwBufferSize);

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

  private static bool IsSameOrInside(string candidate, string container) {
    string c = StripTrailingBackslashExceptDriveRoot(candidate);
    string p = StripTrailingBackslashExceptDriveRoot(container);
    if (string.Equals(c, p, StringComparison.OrdinalIgnoreCase)) return true;
    string prefix = p.EndsWith("\\\\", StringComparison.Ordinal) ? p : p + "\\\\";
    return c.StartsWith(prefix, StringComparison.OrdinalIgnoreCase);
  }

  private static void AssertAncestorsCleanOfMarkers(List<string> pinnedFinals, string[] markerNames) {
    foreach (string dirFinal in pinnedFinals) {
      foreach (string m in markerNames) {
        string mPath = ToExtendedPath(Path.Combine(dirFinal, m));
        uint attrs = GetFileAttributesW(mPath);
        if (attrs != INVALID_FILE_ATTRIBUTES) {
          throw new Exception("ANCESTOR_MARKER_PRESENT: " + mPath);
        }
        int err = Marshal.GetLastWin32Error();
        if (err != ERROR_FILE_NOT_FOUND && err != ERROR_PATH_NOT_FOUND) {
          throw new Exception("ANCESTOR_MARKER_PROBE_ERR: win32=" + err);
        }
      }
    }
  }

  private static void AssertDirHandlesFinalUnchanged(
    List<SafeFileHandle> dirHandles,
    List<string> pinnedFinals,
    string quarantinePrefix,
    string[] rejectedDirs) {
    for (int i = 0; i < dirHandles.Count; i++) {
      BY_HANDLE_FILE_INFORMATION dInfo;
      if (!GetFileInformationByHandle(dirHandles[i], out dInfo) ||
          (dInfo.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0u ||
          (dInfo.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0u) {
        throw new Exception("PINNED_DIR_INVALID_OR_REPARSE");
      }
      string curFinal = GetFinalPath(dirHandles[i]);
      if (HasQuarantineSegment(curFinal, quarantinePrefix) ||
          !string.Equals(curFinal, pinnedFinals[i], StringComparison.OrdinalIgnoreCase)) {
        throw new Exception("PINNED_DIR_FINAL_CHANGED: " + curFinal);
      }
      foreach (string rej in rejectedDirs) {
        if (!string.IsNullOrEmpty(rej)) {
          string rejFull = StripTrailingBackslashExceptDriveRoot(Path.GetFullPath(rej));
          if (IsSameOrInside(curFinal, rejFull)) {
            throw new Exception("INSIDE_REJECTED_DIR_AT_RECHECK: " + curFinal);
          }
        }
      }
    }
  }

  private static void AssertLogHandleUnchanged(
    SafeFileHandle hLog,
    string expectedParentFinal,
    string leafName,
    string quarantinePrefix,
    uint expectedVol,
    uint expectedIdxHigh,
    uint expectedIdxLow) {
    BY_HANDLE_FILE_INFORMATION curInfo;
    if (!GetFileInformationByHandle(hLog, out curInfo) ||
        (curInfo.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0u ||
        (curInfo.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0u ||
        curInfo.NumberOfLinks != 1u ||
        curInfo.VolumeSerialNumber != expectedVol ||
        curInfo.FileIndexHigh != expectedIdxHigh ||
        curInfo.FileIndexLow != expectedIdxLow) {
      throw new Exception("LOG_HANDLE_CHANGED_OR_UNLINKED");
    }
    string curFinal = GetFinalPath(hLog);
    if (HasQuarantineSegment(curFinal, quarantinePrefix) ||
        !string.Equals(StripTrailingBackslashExceptDriveRoot(Path.GetDirectoryName(curFinal) ?? ""), StripTrailingBackslashExceptDriveRoot(expectedParentFinal), StringComparison.OrdinalIgnoreCase) ||
        !string.Equals(Path.GetFileName(curFinal), leafName, StringComparison.OrdinalIgnoreCase)) {
      throw new Exception("LOG_FINAL_PATH_ESCAPED_ON_RECHECK");
    }
  }

  private static void SignalAndWaitRaceHook(string readyFile, string continueFile) {
    if (string.IsNullOrEmpty(readyFile) || string.IsNullOrEmpty(continueFile)) return;
    string tmpR = readyFile + ".tmp";
    File.WriteAllText(tmpR, "{\\"opened\\":true}", new UTF8Encoding(false));
    File.Move(tmpR, readyFile);
    var started = DateTime.UtcNow;
    while (!File.Exists(continueFile)) {
      if ((DateTime.UtcNow - started).TotalMilliseconds > 10000) {
        throw new Exception("TEST_DIAG_RACE_TIMEOUT");
      }
      System.Threading.Thread.Sleep(15);
    }
  }

  private static bool ClearReadOnlyAndDeleteHandle(SafeFileHandle handle) {
    BY_HANDLE_FILE_INFORMATION info;
    if (!GetFileInformationByHandle(handle, out info)) return false;
    if ((info.FileAttributes & ATTR_READONLY) != 0u) {
      uint newAttrs = info.FileAttributes & (~ATTR_READONLY);
      if (newAttrs == 0u) newAttrs = ATTR_NORMAL;
      FILE_BASIC_INFO basic = new FILE_BASIC_INFO();
      basic.FileAttributes = newAttrs;
      if (!SetFileBasicInfoByHandle(handle, 0, ref basic, (uint)Marshal.SizeOf(typeof(FILE_BASIC_INFO)))) {
        return false;
      }
    }
    FILE_DISPOSITION_INFO disp = new FILE_DISPOSITION_INFO();
    disp.DeleteFile = true;
    return SetFileDispositionInfoByHandle(handle, 4, ref disp, (uint)Marshal.SizeOf(typeof(FILE_DISPOSITION_INFO)));
  }

  private static void RollbackWrittenLog(SafeFileHandle hLog, bool createdNew, long preSize, byte[] writtenSlice) {
    if (hLog == null || hLog.IsInvalid) throw new Exception("ROLLBACK_INVALID_LOG_HANDLE");
    if (createdNew) {
      if (!ClearReadOnlyAndDeleteHandle(hLog)) {
        int delErr = Marshal.GetLastWin32Error();
        long ignored = 0L;
        if (SetFilePointerEx(hLog, 0L, out ignored, 0u)) {
          SetEndOfFile(hLog);
          FlushFileBuffers(hLog);
        }
        throw new Exception("ROLLBACK_DELETE_NEW_LOG_FAILED: win32=" + delErr);
      }
      return;
    }
    int expLen = writtenSlice == null ? 0 : writtenSlice.Length;
    long curSize = 0L;
    if (!GetFileSizeEx(hLog, out curSize)) {
      throw new Exception("ROLLBACK_GET_SIZE_FAILED: win32=" + Marshal.GetLastWin32Error());
    }
    if (curSize == preSize && expLen == 0) {
      return;
    }
    if (curSize != preSize + (long)expLen) {
      throw new Exception("ROLLBACK_SIZE_MISMATCH_FOREIGN_DATA");
    }
    if (expLen > 0) {
      long seekPos = 0L;
      if (!SetFilePointerEx(hLog, preSize, out seekPos, 0u) || seekPos != preSize) {
        throw new Exception("ROLLBACK_SEEK_VERIFY_FAILED: win32=" + Marshal.GetLastWin32Error());
      }
      int verified = 0;
      byte[] buf = new byte[Math.Min(65536, expLen)];
      while (verified < expLen) {
        uint toRead = (uint)Math.Min(buf.Length, expLen - verified);
        uint got = 0u;
        if (!ReadFile(hLog, buf, toRead, out got, IntPtr.Zero) || got == 0u) {
          throw new Exception("ROLLBACK_READ_VERIFY_FAILED: win32=" + Marshal.GetLastWin32Error());
        }
        for (int i = 0; i < (int)got; i++) {
          if (buf[i] != writtenSlice[verified + i]) {
            throw new Exception("ROLLBACK_TAIL_BYTES_MISMATCH");
          }
        }
        verified += (int)got;
      }
    }
    long truncPos = 0L;
    if (!SetFilePointerEx(hLog, preSize, out truncPos, 0u) ||
        truncPos != preSize ||
        !SetEndOfFile(hLog) ||
        !FlushFileBuffers(hLog)) {
      throw new Exception("ROLLBACK_TRUNCATE_LOG_FAILED: win32=" + Marshal.GetLastWin32Error());
    }
  }

  public static string Write(
    string parentDir,
    string leafName,
    string lineUtf8B64,
    string quarantinePrefix,
    string[] markerNames,
    string[] rejectedDirs,
    string testReadyFile,
    string testContinueFile,
    string testAfterWriteReadyFile,
    string testAfterWriteContinueFile) {
    string fullParent = StripTrailingBackslashExceptDriveRoot(Path.GetFullPath(parentDir));
    string root = Path.GetPathRoot(fullParent);
    if (string.IsNullOrEmpty(root)) throw new Exception("INVALID_ROOT");
    string rel = fullParent.Length > root.Length ? fullParent.Substring(root.Length) : "";
    string[] segs = string.IsNullOrEmpty(rel)
      ? new string[0]
      : rel.Split(new char[] { '\\\\', '/' }, StringSplitOptions.RemoveEmptyEntries);

    var dirHandles = new List<SafeFileHandle>();
    var pinnedFinals = new List<string>();
    SafeFileHandle hLog = null;
    bool logLocked = false;
    try {
      string cur = root;
      SafeFileHandle hRoot = CreateFileW(
        ToExtendedPath(cur),
        FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES,
        FILE_SHARE_READ | FILE_SHARE_WRITE,
        IntPtr.Zero,
        OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
        IntPtr.Zero);
      if (hRoot.IsInvalid) { hRoot.Dispose(); throw new Exception("OPEN_ROOT_FAILED"); }
      dirHandles.Add(hRoot);
      BY_HANDLE_FILE_INFORMATION rInfo;
      if (!GetFileInformationByHandle(hRoot, out rInfo) ||
          (rInfo.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0u ||
          (rInfo.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0u) {
        throw new Exception("ROOT_REPARSE_OR_NON_DIR");
      }
      string prevFinal = GetFinalPath(hRoot);
      if (HasQuarantineSegment(prevFinal, quarantinePrefix)) throw new Exception("QUARANTINE_ROOT");
      pinnedFinals.Add(prevFinal);

      foreach (string seg in segs) {
        if (seg.StartsWith(quarantinePrefix, StringComparison.OrdinalIgnoreCase)) {
          throw new Exception("QUARANTINE_SEG");
        }
        cur = Path.Combine(prevFinal, seg);
        SafeFileHandle hSeg = CreateFileW(
          ToExtendedPath(cur),
          FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES,
          FILE_SHARE_READ | FILE_SHARE_WRITE,
          IntPtr.Zero,
          OPEN_EXISTING,
          FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
          IntPtr.Zero);
        if (hSeg.IsInvalid) { hSeg.Dispose(); throw new Exception("OPEN_DIR_FAILED: " + cur); }
        dirHandles.Add(hSeg);
        BY_HANDLE_FILE_INFORMATION dInfo;
        if (!GetFileInformationByHandle(hSeg, out dInfo) ||
            (dInfo.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0u ||
            (dInfo.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0u) {
          throw new Exception("DIR_REPARSE_OR_NON_DIR: " + cur);
        }
        string segFinal = GetFinalPath(hSeg);
        if (HasQuarantineSegment(segFinal, quarantinePrefix)) throw new Exception("QUARANTINE_FINAL");
        string expParent = StripTrailingBackslashExceptDriveRoot(prevFinal);
        string actParent = StripTrailingBackslashExceptDriveRoot(Path.GetDirectoryName(segFinal) ?? "");
        string actName = Path.GetFileName(segFinal) ?? "";
        if (!string.Equals(actParent, expParent, StringComparison.OrdinalIgnoreCase) ||
            !string.Equals(actName, seg, StringComparison.OrdinalIgnoreCase)) {
          throw new Exception("ANCESTOR_ESCAPED: " + segFinal);
        }
        pinnedFinals.Add(segFinal);
        prevFinal = segFinal;
      }

      foreach (string rej in rejectedDirs) {
        if (!string.IsNullOrEmpty(rej)) {
          string rejFull = StripTrailingBackslashExceptDriveRoot(Path.GetFullPath(rej));
          if (IsSameOrInside(prevFinal, rejFull)) {
            throw new Exception("INSIDE_REJECTED_DIR: " + prevFinal);
          }
        }
      }

      AssertAncestorsCleanOfMarkers(pinnedFinals, markerNames);

      string destPath = Path.Combine(prevFinal, leafName);
      bool createdNew = false;
      hLog = CreateFileW(
        ToExtendedPath(destPath),
        FILE_READ_DATA | FILE_WRITE_DATA | FILE_APPEND_DATA | FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES | DELETE | SYNCHRONIZE,
        FILE_SHARE_READ | FILE_SHARE_WRITE,
        IntPtr.Zero,
        CREATE_NEW,
        FILE_FLAG_OPEN_REPARSE_POINT,
        IntPtr.Zero);
      int openErr = Marshal.GetLastWin32Error();
      if (!hLog.IsInvalid) {
        createdNew = true;
      } else {
        hLog.Dispose();
        hLog = null;
        if (openErr != ERROR_FILE_EXISTS && openErr != ERROR_ALREADY_EXISTS) {
          throw new Exception("OPEN_LOG_CREATE_FAILED: win32=" + openErr);
        }
        hLog = CreateFileW(
          ToExtendedPath(destPath),
          FILE_READ_DATA | FILE_WRITE_DATA | FILE_APPEND_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE,
          FILE_SHARE_READ | FILE_SHARE_WRITE,
          IntPtr.Zero,
          OPEN_EXISTING,
          FILE_FLAG_OPEN_REPARSE_POINT,
          IntPtr.Zero);
        openErr = Marshal.GetLastWin32Error();
        if (hLog.IsInvalid) {
          hLog.Dispose();
          hLog = null;
          throw new Exception("OPEN_LOG_EXISTING_FAILED: win32=" + openErr);
        }
        createdNew = false;
      }
      BY_HANDLE_FILE_INFORMATION lInfo;
      if (!GetFileInformationByHandle(hLog, out lInfo) ||
          (lInfo.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0u ||
          (lInfo.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0u ||
          lInfo.NumberOfLinks != 1u) {
        string delSuffix = (createdNew && !ClearReadOnlyAndDeleteHandle(hLog)) ? " | ROLLBACK_DELETE_NEW_LOG_FAILED: win32=" + Marshal.GetLastWin32Error() : "";
        throw new Exception("LOG_INVALID_OR_HARDLINK" + delSuffix);
      }
      string logFinal = GetFinalPath(hLog);
      if (HasQuarantineSegment(logFinal, quarantinePrefix) ||
          !string.Equals(StripTrailingBackslashExceptDriveRoot(Path.GetDirectoryName(logFinal) ?? ""), StripTrailingBackslashExceptDriveRoot(prevFinal), StringComparison.OrdinalIgnoreCase) ||
          !string.Equals(Path.GetFileName(logFinal), leafName, StringComparison.OrdinalIgnoreCase)) {
        string delSuffix = (createdNew && !ClearReadOnlyAndDeleteHandle(hLog)) ? " | ROLLBACK_DELETE_NEW_LOG_FAILED: win32=" + Marshal.GetLastWin32Error() : "";
        throw new Exception("LOG_FINAL_PATH_ESCAPED" + delSuffix);
      }
      uint logVolSerial = lInfo.VolumeSerialNumber;
      uint logIdxHigh = lInfo.FileIndexHigh;
      uint logIdxLow = lInfo.FileIndexLow;

      for (int attempt = 0; attempt < 20; attempt++) {
        var lockOv = new OVERLAPPED();
        if (LockFileEx(hLog, LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY, 0u, 0xFFFFFFFFu, 0xFFFFFFFFu, ref lockOv)) {
          logLocked = true;
          break;
        }
        int lockErr = Marshal.GetLastWin32Error();
        if (lockErr != ERROR_LOCK_VIOLATION || attempt == 19) {
          string delSuffix = (createdNew && !ClearReadOnlyAndDeleteHandle(hLog)) ? " | ROLLBACK_DELETE_NEW_LOG_FAILED: win32=" + Marshal.GetLastWin32Error() : "";
          throw new Exception("LOG_EXCLUSIVE_LOCK_FAILED: win32=" + lockErr + delSuffix);
        }
        System.Threading.Thread.Sleep(10);
      }

      try {
        SignalAndWaitRaceHook(testReadyFile, testContinueFile);
        AssertDirHandlesFinalUnchanged(dirHandles, pinnedFinals, quarantinePrefix, rejectedDirs);
        AssertLogHandleUnchanged(hLog, prevFinal, leafName, quarantinePrefix, logVolSerial, logIdxHigh, logIdxLow);
        AssertAncestorsCleanOfMarkers(pinnedFinals, markerNames);
      } catch (Exception preEx) {
        if (createdNew && !ClearReadOnlyAndDeleteHandle(hLog)) {
          throw new Exception(preEx.Message + " | ROLLBACK_DELETE_NEW_LOG_FAILED: win32=" + Marshal.GetLastWin32Error());
        }
        throw;
      }

      long preSize = 0L;
      if (!createdNew) {
        if (!SetFilePointerEx(hLog, 0L, out preSize, 2u)) {
          throw new Exception("SEEK_LOG_END_FAILED: win32=" + Marshal.GetLastWin32Error());
        }
      }

      byte[] data = Convert.FromBase64String(lineUtf8B64);
      int offset = 0;
      while (offset < data.Length) {
        int chunkLen = Math.Min(65536, data.Length - offset);
        byte[] chunk = (offset == 0 && chunkLen == data.Length) ? data : new byte[chunkLen];
        if (chunk != data) Array.Copy(data, offset, chunk, 0, chunkLen);
        uint written = 0u;
        if (!WriteFile(hLog, chunk, (uint)chunkLen, out written, IntPtr.Zero) || written == 0u) {
          int ioErr = Marshal.GetLastWin32Error();
          byte[] partial = new byte[offset + (int)written];
          if (partial.Length > 0) Array.Copy(data, 0, partial, 0, partial.Length);
          try {
            RollbackWrittenLog(hLog, createdNew, preSize, partial);
          } catch (Exception rbEx) {
            throw new Exception("WRITE_LOG_FAILED: win32=" + ioErr + " | ROLLBACK_FAILED: " + rbEx.Message);
          }
          throw new Exception("WRITE_LOG_FAILED: win32=" + ioErr);
        }
        offset += (int)written;
      }
      if (!FlushFileBuffers(hLog)) {
        int ioErr = Marshal.GetLastWin32Error();
        try {
          RollbackWrittenLog(hLog, createdNew, preSize, data);
        } catch (Exception rbEx) {
          throw new Exception("FLUSH_LOG_FAILED: win32=" + ioErr + " | ROLLBACK_FAILED: " + rbEx.Message);
        }
        throw new Exception("FLUSH_LOG_FAILED: win32=" + ioErr);
      }

      try {
        SignalAndWaitRaceHook(testAfterWriteReadyFile, testAfterWriteContinueFile);
        AssertDirHandlesFinalUnchanged(dirHandles, pinnedFinals, quarantinePrefix, rejectedDirs);
        AssertLogHandleUnchanged(hLog, prevFinal, leafName, quarantinePrefix, logVolSerial, logIdxHigh, logIdxLow);
        AssertAncestorsCleanOfMarkers(pinnedFinals, markerNames);
      } catch (Exception postEx) {
        try {
          RollbackWrittenLog(hLog, createdNew, preSize, data);
        } catch (Exception rbEx) {
          throw new Exception(postEx.Message + " | ROLLBACK_FAILED: " + rbEx.Message);
        }
        throw;
      }

      return logFinal;
    } finally {
      if (logLocked && hLog != null && !hLog.IsInvalid) {
        try {
          var unlockOv = new OVERLAPPED();
          UnlockFileEx(hLog, 0u, 0xFFFFFFFFu, 0xFFFFFFFFu, ref unlockOv);
        } catch { }
      }
      if (hLog != null) {
        try { hLog.Dispose(); } catch { }
      }
      for (int i = dirHandles.Count - 1; i >= 0; i--) {
        try { dirHandles[i].Dispose(); } catch { }
      }
    }
  }
}
`;

export const POSIX_DIAG_LOG_PY = [
  'import base64, errno, fcntl, json, os, stat, sys, tempfile, time',
  'plan = json.loads(sys.stdin.read())',
  'parent_dir = plan["parentDir"]',
  'leaf = plan["leafName"]',
  'q_prefix = plan["quarantinePrefix"]',
  'markers = [str(m).replace("\\\\", "/") for m in plan["markerNames"]]',
  'rejected_dirs = [os.path.realpath(r) for r in plan.get("rejectedDirs", []) if r]',
  'line_bytes = base64.b64decode(plan["lineUtf8B64"])',
  'test_ready = plan.get("testReadyFile", "")',
  'test_continue = plan.get("testContinueFile", "")',
  'test_after_write_ready = plan.get("testAfterWriteReadyFile", "")',
  'test_after_write_continue = plan.get("testAfterWriteContinueFile", "")',
  'def has_q(p):',
  '  return any(seg.startswith(q_prefix) for seg in p.split("/") if seg)',
  'def check_markers(fds):',
  '  for dfd in fds:',
  '    for m in markers:',
  '      parts = [p for p in m.split("/") if p]',
  '      cur = dfd',
  '      opened = []',
  '      found = True',
  '      try:',
  '        for seg in parts[:-1]:',
  '          cur = os.open(seg, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=cur)',
  '          opened.append(cur)',
  '        os.lstat(parts[-1], dir_fd=cur)',
  '      except (FileNotFoundError, NotADirectoryError):',
  '        found = False',
  '      except Exception:',
  '        found = True',
  '      finally:',
  '        for ofd in reversed(opened):',
  '          try: os.close(ofd)',
  '          except Exception: pass',
  '      if found:',
  '        raise RuntimeError("ANCESTOR_MARKER_PRESENT:" + m)',
  'def wait_hook(rfile, cfile):',
  '  if not rfile or not cfile:',
  '    return',
  '  tmp_r = rfile + ".tmp"',
  '  rfd = os.open(tmp_r, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)',
  '  try: os.write(rfd, b\'{"opened":true}\')',
  '  finally: os.close(rfd)',
  '  os.replace(tmp_r, rfile)',
  '  deadline = time.monotonic() + 10.0',
  '  while not os.path.exists(cfile):',
  '    if time.monotonic() > deadline:',
  '      raise RuntimeError("TEST_DIAG_RACE_TIMEOUT")',
  '    time.sleep(0.015)',
  'def verify_chain_and_markers(chain, open_fds, cur_path, parent_fd, leaf, log_fd, st, rejected_dirs):',
  '  for fd, pfd, seg_name, exp_dev, exp_ino, direct_path in chain:',
  '    fst_d = os.fstat(fd)',
  '    if not stat.S_ISDIR(fst_d.st_mode) or fst_d.st_dev != exp_dev or fst_d.st_ino != exp_ino:',
  '      raise RuntimeError("PINNED_CHAIN_FD_MISMATCH")',
  '    if seg_name is not None and pfd is not None:',
  '      lst_d = os.lstat(seg_name, dir_fd=pfd)',
  '    else:',
  '      lst_d = os.lstat(direct_path)',
  '    if stat.S_ISLNK(lst_d.st_mode) or not stat.S_ISDIR(lst_d.st_mode) or lst_d.st_dev != exp_dev or lst_d.st_ino != exp_ino:',
  '      raise RuntimeError("PINNED_CHAIN_ENTRY_SWAPPED")',
  '  cur_real = os.path.realpath(cur_path)',
  '  if has_q(cur_real):',
  '    raise RuntimeError("QUARANTINE_PARENT_RECHECK")',
  '  for r in rejected_dirs:',
  '    r_norm = r.rstrip("/") or "/"',
  '    p_norm = cur_real.rstrip("/") or "/"',
  '    if p_norm == r_norm or p_norm.startswith(r_norm.rstrip("/") + "/"):',
  '      raise RuntimeError("INSIDE_REJECTED_DIR_RECHECK")',
  '  lst_l = os.lstat(leaf, dir_fd=parent_fd)',
  '  fst_l = os.fstat(log_fd)',
  '  if (stat.S_ISLNK(lst_l.st_mode) or not stat.S_ISREG(fst_l.st_mode) or fst_l.st_nlink != 1 or',
  '      fst_l.st_dev != st.st_dev or fst_l.st_ino != st.st_ino or',
  '      lst_l.st_dev != st.st_dev or lst_l.st_ino != st.st_ino):',
  '    raise RuntimeError("LOG_SWAPPED_ON_RECHECK")',
  '  check_markers(open_fds)',
  '  return cur_real',
  'def rollback_log_fd(parent_fd, leaf_name, log_fd, st, pre_size, expected_bytes):',
  '  cur_size = os.fstat(log_fd).st_size',
  '  exp_len = len(expected_bytes)',
  '  if cur_size != pre_size + exp_len:',
  '    raise RuntimeError("ROLLBACK_SIZE_MISMATCH_FOREIGN_DATA")',
  '  if exp_len > 0:',
  '    tail = os.pread(log_fd, exp_len, pre_size)',
  '    if tail != expected_bytes:',
  '      raise RuntimeError("ROLLBACK_TAIL_BYTES_MISMATCH")',
  '  cur_lst = os.lstat(leaf_name, dir_fd=parent_fd)',
  '  cur_fst = os.fstat(log_fd)',
  '  if (stat.S_ISLNK(cur_lst.st_mode) or not stat.S_ISREG(cur_fst.st_mode) or cur_fst.st_nlink != 1 or',
  '      cur_lst.st_dev != st.st_dev or cur_lst.st_ino != st.st_ino or',
  '      cur_fst.st_dev != st.st_dev or cur_fst.st_ino != st.st_ino):',
  '    raise RuntimeError("ROLLBACK_IDENTITY_MISMATCH")',
  '  os.ftruncate(log_fd, pre_size)',
  '  os.fsync(log_fd)',
  '  os.unlink(leaf_name, dir_fd=parent_fd)',
  'open_fds = []',
  'chain = []',
  'log_fd = -1',
  'parent_fd = -1',
  'try:',
  '  tmp_real = os.path.realpath(tempfile.gettempdir())',
  '  cur_fd = os.open("/", os.O_RDONLY | os.O_DIRECTORY)',
  '  open_fds.append(cur_fd)',
  '  r_st = os.fstat(cur_fd)',
  '  chain.append((cur_fd, None, None, r_st.st_dev, r_st.st_ino, "/"))',
  '  cur_path = "/"',
  '  parts = [p for p in os.path.abspath(parent_dir).split("/") if p]',
  '  for idx, seg in enumerate(parts):',
  '    if not seg or seg in (".", "..") or seg.startswith(q_prefix):',
  '      raise RuntimeError("BAD_SEG:" + seg)',
  '    seg_path = "/" + seg if cur_path == "/" else cur_path + "/" + seg',
  '    try:',
  '      fd = os.open(seg, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=cur_fd)',
  '      s_st = os.fstat(fd)',
  '      open_fds.append(fd)',
  '      chain.append((fd, cur_fd, seg, s_st.st_dev, s_st.st_ino, seg_path))',
  '      cur_fd = fd',
  '      cur_path = seg_path',
  '    except OSError as e:',
  '      if idx == 0 and e.errno in (errno.ELOOP, errno.ENOTDIR):',
  '        st_lnk = os.lstat(seg, dir_fd=cur_fd)',
  '        if stat.S_ISLNK(st_lnk.st_mode):',
  '          real_seg = os.path.realpath(seg_path)',
  '          if not has_q(real_seg) and (tmp_real == real_seg or tmp_real.startswith(real_seg.rstrip("/") + "/")):',
  '            fd = os.open(real_seg, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)',
  '            s_st = os.fstat(fd)',
  '            open_fds.append(fd)',
  '            chain.append((fd, None, None, s_st.st_dev, s_st.st_ino, real_seg))',
  '            cur_fd = fd',
  '            cur_path = real_seg',
  '            continue',
  '      raise',
  '  parent_fd = cur_fd',
  '  real_parent = os.path.realpath(cur_path)',
  '  if has_q(real_parent):',
  '    raise RuntimeError("QUARANTINE_PARENT")',
  '  for r in rejected_dirs:',
  '    r_norm = r.rstrip("/") or "/"',
  '    p_norm = real_parent.rstrip("/") or "/"',
  '    if p_norm == r_norm or p_norm.startswith(r_norm.rstrip("/") + "/"):',
  '      raise RuntimeError("INSIDE_REJECTED_DIR")',
  '  check_markers(open_fds)',
  '  actual_leaf = leaf',
  '  try:',
  '    log_fd = os.open(leaf, os.O_RDWR | os.O_APPEND | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=parent_fd)',
  '  except FileExistsError:',
  '    for _ in range(16):',
  '      cand = f"{leaf}.jsll-diag-{os.getpid()}-{os.urandom(4).hex()}"',
  '      try:',
  '        log_fd = os.open(cand, os.O_RDWR | os.O_APPEND | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=parent_fd)',
  '        actual_leaf = cand',
  '        break',
  '      except FileExistsError:',
  '        continue',
  '    if log_fd < 0:',
  '      raise RuntimeError("EXCLUSIVE_DIAG_LOG_CREATE_FAILED")',
  '  fcntl.flock(log_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)',
  '  st = os.fstat(log_fd)',
  '  lst = os.lstat(actual_leaf, dir_fd=parent_fd)',
  '  if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1 or lst.st_dev != st.st_dev or lst.st_ino != st.st_ino:',
  '    raise RuntimeError("INVALID_OR_SWAPPED_LOG_FILE")',
  '  sent = 0',
  '  try:',
  '    wait_hook(test_ready, test_continue)',
  '    verify_chain_and_markers(chain, open_fds, cur_path, parent_fd, actual_leaf, log_fd, st, rejected_dirs)',
  '    pre_size = os.fstat(log_fd).st_size',
  '    if pre_size != 0:',
  '      raise RuntimeError("UNEXPECTED_NONEMPTY_EXCLUSIVE_DIAG_LOG")',
  '    mv = memoryview(line_bytes)',
  '    while sent < len(line_bytes):',
  '      w = os.write(log_fd, mv[sent:])',
  '      if w <= 0: raise RuntimeError("SHORT_WRITE")',
  '      sent += w',
  '    os.fsync(log_fd)',
  '    wait_hook(test_after_write_ready, test_after_write_continue)',
  '    real_parent = verify_chain_and_markers(chain, open_fds, cur_path, parent_fd, actual_leaf, log_fd, st, rejected_dirs)',
  '  except Exception:',
  '    rollback_log_fd(parent_fd, actual_leaf, log_fd, st, 0, line_bytes[:sent])',
  '    raise',
  '  print(json.dumps({"ok": True, "logPath": os.path.join(real_parent, actual_leaf)}))',
  'finally:',
  '  if log_fd >= 0:',
  '    try: os.close(log_fd)',
  '    except Exception: pass',
  '  for fd in reversed(open_fds):',
  '    try: os.close(fd)',
  '    except Exception: pass',
].join('\n');

export function appendSafeStartupDiagnosticLog(
  message: string,
  options?: {
    argv?: readonly string[];
    env?: NodeJS.ProcessEnv;
    rejectedDataDir?: string | null;
    rejectedDataDirs?: readonly (string | null | undefined)[];
    testAfterScanBeforeWrite?: { readyFile: string; continueFile: string };
    testAfterWriteBeforePostCheck?: { readyFile: string; continueFile: string };
  },
): string | null {
  try {
    const argv = options?.argv ?? process.argv;
    const env = options?.env ?? process.env;
    const cliLogFile = getCliArgValue('--log-file', argv);
    const envLogFile =
      typeof env.ELECTRON_LOG_FILE === 'string' ? env.ELECTRON_LOG_FILE.trim() : '';
    const rawLogFile = cliLogFile || envLogFile;
    if (
      !rawLogFile ||
      rawLogFile.startsWith('\\\\') ||
      rawLogFile.startsWith('//') ||
      rawLogFile.includes('\0')
    ) {
      return null;
    }
    const resolvedLogFile = path.resolve(rawLogFile);
    if (
      path.parse(resolvedLogFile).root === resolvedLogFile ||
      hasMigrationQuarantinePathSegment(resolvedLogFile)
    ) {
      return null;
    }
    const canonicalLogFile = resolveCanonicalPath(resolvedLogFile);
    if (hasMigrationQuarantinePathSegment(canonicalLogFile)) {
      return null;
    }
    if (hasSymbolicLinkOrReparseAncestor(resolvedLogFile)) {
      return null;
    }
    const rejectedList: string[] = [];
    const allRejected = [
      options?.rejectedDataDir,
      ...(options?.rejectedDataDirs ?? []),
    ];
    for (const rawRej of allRejected) {
      const rejectedRaw = typeof rawRej === 'string' ? rawRej.trim() : '';
      if (!rejectedRaw) {
        continue;
      }
      const resolvedRejected = path.resolve(rejectedRaw);
      rejectedList.push(resolvedRejected);
      if (
        isPathSameOrInside(resolvedLogFile, resolvedRejected) ||
        isPathSameOrInside(canonicalLogFile, resolvedRejected)
      ) {
        return null;
      }
    }
    const parentDir = path.dirname(resolvedLogFile);
    const parentStat = fs.lstatSync(parentDir);
    if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
      return null;
    }
    const markerNames = [
      MIGRATION_LOCK_FILE_NAME,
      MIGRATION_LOCK_MUTEX_FILE_NAME,
      MIGRATION_PENDING_FILE_NAME,
      MIGRATION_COMMITTED_FILE_NAME,
      APP_DATA_MARKER_FILE,
      path.join('storage', 'jiushililu.db'),
    ];
    let ancestorCursor = parentDir;
    while (true) {
      for (const markerName of markerNames) {
        try {
          fs.lstatSync(path.join(ancestorCursor, markerName));
          return null;
        } catch (markerErr) {
          const code = (markerErr as NodeJS.ErrnoException | undefined)?.code;
          if (code !== 'ENOENT' && code !== 'ENOTDIR') {
            return null;
          }
        }
      }
      const nextParent = path.dirname(ancestorCursor);
      if (nextParent === ancestorCursor) {
        break;
      }
      ancestorCursor = nextParent;
    }
    try {
      const existingStat = fs.lstatSync(resolvedLogFile);
      if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
        return null;
      }
    } catch (statErr) {
      if ((statErr as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') {
        return null;
      }
    }
    const isTestEnv = process.env.VITEST === 'true' || process.env.NODE_ENV === 'test';
    const testReadyFile = isTestEnv ? (options?.testAfterScanBeforeWrite?.readyFile ?? '') : '';
    const testContinueFile = isTestEnv ? (options?.testAfterScanBeforeWrite?.continueFile ?? '') : '';
    const testAfterWriteReadyFile = isTestEnv
      ? (options?.testAfterWriteBeforePostCheck?.readyFile ?? '')
      : '';
    const testAfterWriteContinueFile = isTestEnv
      ? (options?.testAfterWriteBeforePostCheck?.continueFile ?? '')
      : '';
    const leafName = path.basename(resolvedLogFile);
    const lineUtf8B64 = Buffer.from(`${message}\n`, 'utf8').toString('base64');

    if (process.platform === 'win32') {
      const planObj = {
        parentDir,
        leafName,
        lineUtf8B64,
        quarantinePrefix: MIGRATION_CLEANUP_QUARANTINE_PREFIX,
        markerNames,
        rejectedDirs: rejectedList,
        testReadyFile,
        testContinueFile,
        testAfterWriteReadyFile,
        testAfterWriteContinueFile,
      };
      const csB64 = Buffer.from(WIN32_DIAG_LOG_CSHARP, 'utf8').toString('base64');
      const planB64 = Buffer.from(JSON.stringify(planObj), 'utf8').toString('base64');
      const psScript = [
        "$ErrorActionPreference = 'Stop'",
        '$csB64 = [Console]::In.ReadLine()',
        '$plB64 = [Console]::In.ReadLine()',
        '$cs = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($csB64))',
        '$plan = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($plB64)) | ConvertFrom-Json',
        'if (-not ("JsllS06DiagLogGuard" -as [type])) { Add-Type -TypeDefinition $cs -Language CSharp }',
        '[string[]]$markers = @($plan.markerNames | ForEach-Object { [string]$_ })',
        '[string[]]$rej = @($plan.rejectedDirs | ForEach-Object { [string]$_ })',
        '$logPath = [JsllS06DiagLogGuard]::Write([string]$plan.parentDir, [string]$plan.leafName, [string]$plan.lineUtf8B64, [string]$plan.quarantinePrefix, $markers, $rej, [string]$plan.testReadyFile, [string]$plan.testContinueFile, [string]$plan.testAfterWriteReadyFile, [string]$plan.testAfterWriteContinueFile)',
        '[Console]::Out.WriteLine(([ordered]@{ ok = $true; logPath = $logPath } | ConvertTo-Json -Compress))',
      ].join('\n');
      const psExe = path.join(
        process.env.SystemRoot || process.env.SYSTEMROOT || 'C:\\Windows',
        'System32',
        'WindowsPowerShell',
        'v1.0',
        'powershell.exe',
      );
      const res = spawnSync(
        psExe,
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
        {
          input: `${csB64}\n${planB64}\n`,
          encoding: 'utf8',
          timeout: 20_000,
          windowsHide: true,
        },
      );
      if (res.error || res.status !== 0) {
        return null;
      }
      const parsed = JSON.parse((res.stdout || '').trim()) as { ok?: boolean; logPath?: unknown };
      if (parsed?.ok !== true || typeof parsed.logPath !== 'string' || !parsed.logPath) {
        return null;
      }
      if (hasMigrationQuarantinePathSegment(parsed.logPath)) {
        return null;
      }
      return parsed.logPath;
    }

    const pyPlan = {
      parentDir,
      leafName,
      lineUtf8B64,
      quarantinePrefix: MIGRATION_CLEANUP_QUARANTINE_PREFIX,
      markerNames,
      rejectedDirs: rejectedList,
      testReadyFile,
      testContinueFile,
      testAfterWriteReadyFile,
      testAfterWriteContinueFile,
    };
    const pyRes = spawnSync('python3', ['-c', POSIX_DIAG_LOG_PY], {
      input: JSON.stringify(pyPlan),
      encoding: 'utf8',
      timeout: 15_000,
    });
    if (pyRes.error || pyRes.status !== 0) {
      return null;
    }
    const parsedPy = JSON.parse((pyRes.stdout || '').trim()) as { ok?: boolean; logPath?: unknown };
    if (parsedPy?.ok !== true || typeof parsedPy.logPath !== 'string' || !parsedPy.logPath) {
      return null;
    }
    if (hasMigrationQuarantinePathSegment(parsedPy.logPath)) {
      return null;
    }
    return parsedPy.logPath;
  } catch {
    return null;
  }
}
