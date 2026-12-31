import { spawnSync } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import path from 'node:path';
import { resolveCanonicalPath } from '../core/paths.js';
import {
  MIGRATION_CLEANUP_QUARANTINE_PREFIX, hasMigrationQuarantinePathSegment,
  type HostDataLayout,
} from '../host/data-dir.js';
import { redactSensitiveText } from '../host/ipc-schemas.js';
import {
  readGuardedLogPath, type GuardedLogCommand, type RuntimeLogWork,
} from './runtime-log-writer.js';
import {
  APP_ID, APP_DATA_MARKER_FILE, APP_DATA_MARKER_SCHEMA_VERSION, APP_DATA_ALLOWED_SUBDIRS,
  APP_DATA_ALLOWED_ROOT_FILE_SET,
} from './startup-data-dir.js';

const DEFAULT_CRASH_LOG_MAX_BYTES = 2 * 1024 * 1024;

export function redactCrashText(input: string): string {
  let out = redactSensitiveText(input);
  out = out.replace(/((?:https?|wss?|ftp):\/\/)[^/\s:@]+:[^/\s@]+@/gi, '$1***@');
  out = out.replace(
    /([?&](?:api[_-]?key|token|access_token|secret|password|key)=)[^&\s#]+/gi,
    '$1***',
  );
  out = out.replace(/([A-Za-z]:\\Users\\)[^\\/\s:]+/gi, '$1<user>');
  out = out.replace(/(\/(?:Users|home)\/)[^/\s:]+/g, '$1<user>');
  return out;
}

export function formatCrashLogEntry(
  kind: string,
  detail: unknown,
  now: Date = new Date(),
): string {
  let rawDetail: string;
  if (detail instanceof Error) {
    rawDetail = detail.stack || detail.message || String(detail);
  } else if (typeof detail === 'string') {
    rawDetail = detail;
  } else {
    try {
      rawDetail = JSON.stringify(detail);
    } catch {
      rawDetail = String(detail);
    }
  }
  const safeDetail = redactCrashText(rawDetail);
  return `[${now.toISOString()}] [${kind}] ${safeDetail}\n`;
}

const WIN32_CRASH_LOG_CSHARP = String.raw`
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

public static class JsllS06CrashLogGuard {
  private const uint FILE_LIST_DIRECTORY = 0x00000001u;
  private const uint FILE_READ_DATA = 0x00000001u;
  private const uint FILE_WRITE_DATA = 0x00000002u;
  private const uint FILE_APPEND_DATA = 0x00000004u;
  private const uint GENERIC_WRITE = 0x40000000u;
  private const uint FILE_READ_ATTRIBUTES = 0x00000080u;
  private const uint FILE_WRITE_ATTRIBUTES = 0x00000100u;
  private const uint DELETE = 0x00010000u;
  private const uint SYNCHRONIZE = 0x00100000u;
  private const uint FILE_SHARE_READ = 0x00000001u;
  private const uint FILE_SHARE_WRITE = 0x00000002u;
  private const uint FILE_SHARE_DELETE = 0x00000004u;
  private const uint CREATE_NEW = 1u;
  private const uint OPEN_EXISTING = 3u;
  private const uint OPEN_ALWAYS = 4u;
  private const uint FILE_FLAG_BACKUP_SEMANTICS = 0x02000000u;
  private const uint FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000u;
  private const uint ATTR_READONLY = 0x00000001u;
  private const uint FILE_ATTRIBUTE_DIRECTORY = 0x00000010u;
  private const uint ATTR_NORMAL = 0x00000080u;
  private const uint FILE_ATTRIBUTE_REPARSE_POINT = 0x00000400u;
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

  private static void WriteAllBytes(SafeFileHandle h, byte[] data) {
    int offset = 0;
    while (offset < data.Length) {
      int chunkLen = Math.Min(65536, data.Length - offset);
      byte[] chunk = (offset == 0 && chunkLen == data.Length) ? data : new byte[chunkLen];
      if (chunk != data) {
        Array.Copy(data, offset, chunk, 0, chunkLen);
      }
      uint written;
      if (!WriteFile(h, chunk, (uint)chunkLen, out written, IntPtr.Zero) || written == 0u) {
        throw new Exception("WriteFile failed: win32=" + Marshal.GetLastWin32Error());
      }
      offset += (int)written;
    }
    if (!FlushFileBuffers(h)) {
      throw new Exception("FlushFileBuffers failed: win32=" + Marshal.GetLastWin32Error());
    }
  }

  private static byte[] ReadSmallFileBytes(SafeFileHandle h) {
    using (var ms = new MemoryStream()) {
      byte[] buf = new byte[16384];
      while (true) {
        uint read = 0u;
        if (!ReadFile(h, buf, (uint)buf.Length, out read, IntPtr.Zero)) {
          throw new Exception("ReadFile failed: win32=" + Marshal.GetLastWin32Error());
        }
        if (read == 0u) break;
        ms.Write(buf, 0, (int)read);
        if (ms.Length > 262144) {
          throw new Exception("Marker file too large");
        }
      }
      return ms.ToArray();
    }
  }

  private static string OpenAndPinDirectorySegment(
    string parentFinal,
    string segName,
    string quarantinePrefix,
    List<SafeFileHandle> dirHandles,
    out bool preExisted) {
    if (string.IsNullOrEmpty(segName) || segName.StartsWith(quarantinePrefix, StringComparison.OrdinalIgnoreCase)) {
      throw new Exception("QUARANTINE_SEGMENT_REJECTED: " + segName);
    }
    string cur = Path.Combine(parentFinal, segName);
    preExisted = true;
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
        preExisted = false;
        if (!CreateDirectoryW(cur, IntPtr.Zero)) {
          int mkErr = Marshal.GetLastWin32Error();
          if (mkErr != ERROR_ALREADY_EXISTS) {
            throw new Exception("CreateDirectoryW failed (" + mkErr + "): " + cur);
          }
          preExisted = true;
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
        throw new Exception("CreateFileW dir failed (" + err + "): " + cur);
      }
    }
    dirHandles.Add(hDir);
    BY_HANDLE_FILE_INFORMATION info;
    if (!GetFileInformationByHandle(hDir, out info)) {
      throw new Exception("GetFileInformationByHandle dir failed: " + Marshal.GetLastWin32Error());
    }
    if ((info.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0u ||
        (info.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0u) {
      throw new Exception("REPARSE_OR_NON_DIR_SEGMENT: " + cur);
    }
    string finalDir = GetFinalPath(hDir);
    if (HasQuarantineSegment(finalDir, quarantinePrefix)) {
      throw new Exception("QUARANTINE_FINAL_PATH: " + finalDir);
    }
    string expectedParent = StripTrailingBackslashExceptDriveRoot(parentFinal);
    string actualParent = StripTrailingBackslashExceptDriveRoot(Path.GetDirectoryName(finalDir) ?? "");
    string actualName = Path.GetFileName(finalDir) ?? "";
    if (!string.Equals(actualParent, expectedParent, StringComparison.OrdinalIgnoreCase) ||
        !string.Equals(actualName, segName, StringComparison.OrdinalIgnoreCase)) {
      throw new Exception("ANCESTOR_ESCAPED: " + finalDir);
    }
    return finalDir;
  }

  private static SafeFileHandle OpenVerifiedRegularFile(
    string parentFinal,
    string fileName,
    string quarantinePrefix,
    uint desiredAccess,
    uint shareMode,
    uint disposition,
    out BY_HANDLE_FILE_INFORMATION info) {
    string target = Path.Combine(parentFinal, fileName);
    SafeFileHandle h = CreateFileW(
      target,
      desiredAccess,
      shareMode,
      IntPtr.Zero,
      disposition,
      FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
      IntPtr.Zero);
    if (h.IsInvalid) {
      int err = Marshal.GetLastWin32Error();
      h.Dispose();
      throw new Exception("CreateFileW file failed (" + err + "): " + target);
    }
    try {
      if (!GetFileInformationByHandle(h, out info)) {
        throw new Exception("GetFileInformationByHandle file failed: " + Marshal.GetLastWin32Error());
      }
      if ((info.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0u ||
          (info.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0u) {
        throw new Exception("REPARSE_OR_DIR_FILE_REJECTED: " + target);
      }
      if (info.NumberOfLinks != 1u) {
        throw new Exception("HARDLINK_FILE_REJECTED: links=" + info.NumberOfLinks + ", path=" + target);
      }
      string finalFile = GetFinalPath(h);
      if (HasQuarantineSegment(finalFile, quarantinePrefix)) {
        throw new Exception("QUARANTINE_FILE_FINAL_PATH: " + finalFile);
      }
      string actualParent = StripTrailingBackslashExceptDriveRoot(Path.GetDirectoryName(finalFile) ?? "");
      string actualName = Path.GetFileName(finalFile) ?? "";
      if (!string.Equals(actualParent, StripTrailingBackslashExceptDriveRoot(parentFinal), StringComparison.OrdinalIgnoreCase) ||
          !string.Equals(actualName, fileName, StringComparison.OrdinalIgnoreCase)) {
        throw new Exception("FILE_ESCAPED: " + finalFile);
      }
      return h;
    } catch {
      h.Dispose();
      throw;
    }
  }

  public static string Write(
    string baseDataDir,
    string quarantinePrefix,
    string logFileName,
    string rotatedFileName,
    string lineUtf8B64,
    long maxBytes,
    string markerFileName,
    Func<string, string> markerUpdater,
    string testReadyFile,
    string testContinueFile) {
    var dirHandles = new List<SafeFileHandle>();
    SafeFileHandle hLog = null;
    try {
      string fullBase = Path.GetFullPath(baseDataDir);
      if (fullBase.StartsWith("\\\\", StringComparison.Ordinal) || fullBase.StartsWith("//", StringComparison.Ordinal)) {
        throw new Exception("UNC base rejected");
      }
      if (HasQuarantineSegment(fullBase, quarantinePrefix)) {
        throw new Exception("QUARANTINE_BASE_REJECTED: " + fullBase);
      }
      string root = Path.GetPathRoot(fullBase);
      if (string.IsNullOrEmpty(root) || root.StartsWith("\\\\", StringComparison.Ordinal)) {
        throw new Exception("Invalid root");
      }
      string rel = fullBase.Substring(root.Length);
      string[] segs = rel.Split(new char[] { '\\', '/' }, StringSplitOptions.RemoveEmptyEntries);
      if (segs.Length == 0) {
        throw new Exception("Root dir rejected");
      }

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
        throw new Exception("CreateFileW root failed (" + err + ")");
      }
      dirHandles.Add(hRoot);
      BY_HANDLE_FILE_INFORMATION rootInfo;
      if (!GetFileInformationByHandle(hRoot, out rootInfo) ||
          (rootInfo.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0u ||
          (rootInfo.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0u) {
        throw new Exception("Invalid volume root handle");
      }
      string prevFinal = GetFinalPath(hRoot);
      bool dummyExisted;
      for (int i = 0; i < segs.Length; i++) {
        prevFinal = OpenAndPinDirectorySegment(prevFinal, segs[i], quarantinePrefix, dirHandles, out dummyExisted);
      }
      string baseFinal = prevFinal;

      bool logsPreExisted;
      string logsFinal = OpenAndPinDirectorySegment(baseFinal, "logs", quarantinePrefix, dirHandles, out logsPreExisted);

      if (!string.IsNullOrEmpty(testReadyFile) && !string.IsNullOrEmpty(testContinueFile)) {
        string tmpReady = testReadyFile + ".tmp";
        File.WriteAllText(tmpReady, "ready", new UTF8Encoding(false));
        File.Move(tmpReady, testReadyFile);
        var sw = Stopwatch.StartNew();
        while (!File.Exists(testContinueFile)) {
          if (sw.ElapsedMilliseconds > 10000) {
            throw new Exception("TEST_PIN_PROBE_TIMEOUT");
          }
          System.Threading.Thread.Sleep(15);
        }
      }

      BY_HANDLE_FILE_INFORMATION logInfo;
      hLog = OpenVerifiedRegularFile(
        logsFinal,
        logFileName,
        quarantinePrefix,
        FILE_APPEND_DATA | DELETE | FILE_READ_ATTRIBUTES | SYNCHRONIZE,
        FILE_SHARE_READ,
        OPEN_ALWAYS,
        out logInfo);

      ulong fileSize = (((ulong)logInfo.FileSizeHigh) << 32) | logInfo.FileSizeLow;
      if (maxBytes >= 0 && fileSize >= (ulong)maxBytes) {
        string rotTarget = Path.Combine(logsFinal, rotatedFileName);
        SafeFileHandle hRot = CreateFileW(
          rotTarget,
          DELETE | FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES,
          0u,
          IntPtr.Zero,
          OPEN_EXISTING,
          FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
          IntPtr.Zero);
        if (hRot.IsInvalid) {
          int rotErr = Marshal.GetLastWin32Error();
          hRot.Dispose();
          if (rotErr != ERROR_FILE_NOT_FOUND) {
            throw new Exception("Open existing rotated log failed (" + rotErr + ")");
          }
        } else {
          using (hRot) {
            BY_HANDLE_FILE_INFORMATION rotInfo;
            if (!GetFileInformationByHandle(hRot, out rotInfo) ||
                (rotInfo.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0u ||
                (rotInfo.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0u ||
                rotInfo.NumberOfLinks != 1u) {
              throw new Exception("Rotated log path is reparse point, dir, or hardlink");
            }
            string rotFinal = GetFinalPath(hRot);
            if (!string.Equals(StripTrailingBackslashExceptDriveRoot(Path.GetDirectoryName(rotFinal) ?? ""), StripTrailingBackslashExceptDriveRoot(logsFinal), StringComparison.OrdinalIgnoreCase) ||
                !string.Equals(Path.GetFileName(rotFinal), rotatedFileName, StringComparison.OrdinalIgnoreCase)) {
              throw new Exception("Rotated log escaped");
            }
            if (!ClearReadOnlyAndDeleteHandle(hRot, false)) {
              throw new Exception("Delete existing rotated log failed");
            }
          }
        }

        if (!RenameHandle(hLog, ToExtendedPath(rotTarget), false)) {
          throw new Exception("RenameHandle log rotation failed: win32=" + Marshal.GetLastWin32Error());
        }
        hLog.Dispose();
        hLog = null;

        hLog = OpenVerifiedRegularFile(
          logsFinal,
          logFileName,
          quarantinePrefix,
          FILE_APPEND_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE,
          FILE_SHARE_READ,
          CREATE_NEW,
          out logInfo);
      }

      byte[] lineBytes = Convert.FromBase64String(lineUtf8B64);
      WriteAllBytes(hLog, lineBytes);

      if (!logsPreExisted && markerUpdater != null && !string.IsNullOrEmpty(markerFileName)) {
        string markerPath = Path.Combine(baseFinal, markerFileName);
        SafeFileHandle hMarker = CreateFileW(
          markerPath,
          FILE_READ_DATA | FILE_WRITE_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE,
          0u,
          IntPtr.Zero,
          OPEN_EXISTING,
          FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
          IntPtr.Zero);
        if (hMarker.IsInvalid) {
          hMarker.Dispose();
        } else {
          using (hMarker) {
            BY_HANDLE_FILE_INFORMATION mkInfo;
            if (GetFileInformationByHandle(hMarker, out mkInfo) &&
                (mkInfo.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) == 0u &&
                (mkInfo.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0u &&
                mkInfo.NumberOfLinks == 1u) {
              string mkFinal = GetFinalPath(hMarker);
              if (!HasQuarantineSegment(mkFinal, quarantinePrefix) &&
                  string.Equals(StripTrailingBackslashExceptDriveRoot(Path.GetDirectoryName(mkFinal) ?? ""), StripTrailingBackslashExceptDriveRoot(baseFinal), StringComparison.OrdinalIgnoreCase) &&
                  string.Equals(Path.GetFileName(mkFinal), markerFileName, StringComparison.OrdinalIgnoreCase)) {
                string rawMarker = Encoding.UTF8.GetString(ReadSmallFileBytes(hMarker));
                string updatedJson = markerUpdater(rawMarker);
                if (!string.IsNullOrEmpty(updatedJson)) {
                  byte[] markerBytes = new UTF8Encoding(false).GetBytes(updatedJson);
                  long newPos;
                  if (!SetFilePointerEx(hMarker, 0L, out newPos, 0u)) {
                    throw new Exception("SetFilePointerEx marker failed: win32=" + Marshal.GetLastWin32Error());
                  }
                  WriteAllBytes(hMarker, markerBytes);
                  if (!SetEndOfFile(hMarker)) {
                    throw new Exception("SetEndOfFile marker failed: win32=" + Marshal.GetLastWin32Error());
                  }
                  if (!FlushFileBuffers(hMarker)) {
                    throw new Exception("FlushFileBuffers marker failed: win32=" + Marshal.GetLastWin32Error());
                  }
                }
              }
            }
          }
        }
      }

      return Path.Combine(logsFinal, logFileName);
    } finally {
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

export const POSIX_CRASH_LOG_PY = [
  'import base64, datetime, errno, fcntl, json, os, stat, sys, tempfile, time',
  'plan = json.load(sys.stdin)',
  'base_dir = os.path.abspath(plan["baseDataDir"])',
  'q_prefix = plan["quarantinePrefix"]',
  'def has_q(p):',
  '  return any(part.startswith(q_prefix) for part in p.split("/") if part)',
  'def write_all_fd(fd, data):',
  '  mv = memoryview(data)',
  '  sent = 0',
  '  while sent < len(data):',
  '    n = os.write(fd, mv[sent:])',
  '    if n <= 0:',
  '      raise RuntimeError("short_write")',
  '    sent += n',
  'def read_small_bytes_fd(fd, limit=262144):',
  '  os.lseek(fd, 0, os.SEEK_SET)',
  '  chunks = []',
  '  total = 0',
  '  while True:',
  '    b = os.read(fd, 16384)',
  '    if not b:',
  '      break',
  '    total += len(b)',
  '    if total > limit:',
  '      raise RuntimeError("file_too_large")',
  '    chunks.append(b)',
  '  return b"".join(chunks)',
  'if not os.path.isabs(base_dir) or base_dir == "/" or has_q(base_dir):',
  '  sys.exit(2)',
  'tmp_real = os.path.realpath(tempfile.gettempdir())',
  'open_fds = []',
  'try:',
  '  cur_fd = os.open("/", os.O_RDONLY | os.O_DIRECTORY)',
  '  open_fds.append(cur_fd)',
  '  cur_path = "/"',
  '  parts = [p for p in base_dir.split("/") if p]',
  '  def open_dir_seg(parent_fd, parent_path, seg, allow_os_tmp_link=False):',
  '    if not seg or seg in (".", "..") or seg.startswith(q_prefix):',
  '      raise RuntimeError("quarantine_or_bad_seg")',
  '    seg_path = "/" + seg if parent_path == "/" else parent_path + "/" + seg',
  '    existed = True',
  '    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW',
  '    try:',
  '      fd = os.open(seg, flags, dir_fd=parent_fd)',
  '    except OSError as e:',
  '      if e.errno in (errno.ELOOP, errno.ENOTDIR) and allow_os_tmp_link:',
  '        st = os.lstat(seg, dir_fd=parent_fd)',
  '        if stat.S_ISLNK(st.st_mode):',
  '          real_seg = os.path.realpath(seg_path)',
  '          if not has_q(real_seg) and (tmp_real == real_seg or tmp_real.startswith(real_seg.rstrip("/") + "/")):',
  '            fd = os.open(real_seg, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)',
  '            open_fds.append(fd)',
  '            return fd, real_seg, True',
  '        raise',
  '      if e.errno == errno.ENOENT:',
  '        existed = False',
  '        try:',
  '          os.mkdir(seg, 0o700, dir_fd=parent_fd)',
  '        except FileExistsError:',
  '          existed = True',
  '        fd = os.open(seg, flags, dir_fd=parent_fd)',
  '      else:',
  '        raise',
  '    open_fds.append(fd)',
  '    st_dir = os.fstat(fd)',
  '    if not stat.S_ISDIR(st_dir.st_mode):',
  '      raise RuntimeError("not_dir")',
  '    return fd, seg_path, existed',
  '  for idx, seg in enumerate(parts):',
  '    cur_fd, cur_path, _ = open_dir_seg(cur_fd, cur_path, seg, allow_os_tmp_link=(idx == 0))',
  '  base_fd = cur_fd',
  '  base_path = cur_path',
  '  logs_fd, logs_path, logs_existed = open_dir_seg(base_fd, base_path, "logs", False)',
  '  if has_q(os.path.realpath(base_path)) or has_q(os.path.realpath(logs_path)):',
  '    sys.exit(3)',
  '  log_name = plan["logFileName"]',
  '  rot_name = plan["rotatedFileName"]',
  '  log_fd = -1',
  '  try:',
  '    log_fd = os.open(log_name, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600, dir_fd=logs_fd)',
  '    try:',
  '      fcntl.flock(log_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)',
  '    except OSError:',
  '      sys.exit(8)',
  '    st = os.fstat(log_fd)',
  '    if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1:',
  '      sys.exit(4)',
  '    if plan["maxBytes"] >= 0 and st.st_size >= plan["maxBytes"]:',
  '      rot_fd = os.open(rot_name, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600, dir_fd=logs_fd)',
  '      try:',
  '        try:',
  '          fcntl.flock(rot_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)',
  '        except OSError:',
  '          sys.exit(8)',
  '        rot_st = os.fstat(rot_fd)',
  '        if not stat.S_ISREG(rot_st.st_mode) or rot_st.st_nlink != 1 or (rot_st.st_dev == st.st_dev and rot_st.st_ino == st.st_ino):',
  '          sys.exit(5)',
  '        os.lseek(log_fd, 0, os.SEEK_SET)',
  '        os.lseek(rot_fd, 0, os.SEEK_SET)',
  '        copied = 0',
  '        while True:',
  '          chunk = os.read(log_fd, 65536)',
  '          if not chunk:',
  '            break',
  '          write_all_fd(rot_fd, chunk)',
  '          copied += len(chunk)',
  '        os.ftruncate(rot_fd, copied)',
  '        os.fsync(rot_fd)',
  '      finally:',
  '        os.close(rot_fd)',
  '      os.lseek(log_fd, 0, os.SEEK_SET)',
  '      os.ftruncate(log_fd, 0)',
  '    else:',
  '      os.lseek(log_fd, 0, os.SEEK_END)',
  '    data = base64.b64decode(plan["lineB64"])',
  '    write_all_fd(log_fd, data)',
  '    os.fsync(log_fd)',
  '  finally:',
  '    if log_fd >= 0:',
  '      try:',
  '        os.close(log_fd)',
  '      except Exception:',
  '        pass',
  '  if not logs_existed and plan.get("markerFileName"):',
  '    try:',
  '      mk_name = plan["markerFileName"]',
  '      mk_fd = os.open(mk_name, os.O_RDWR | os.O_NOFOLLOW, dir_fd=base_fd)',
  '      try:',
  '        fcntl.flock(mk_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)',
  '        mk_st = os.fstat(mk_fd)',
  '        if stat.S_ISREG(mk_st.st_mode) and mk_st.st_nlink == 1 and mk_st.st_size <= 262144:',
  '          obj = json.loads(read_small_bytes_fd(mk_fd, 262144).decode("utf-8"))',
  '          if isinstance(obj.get("schemaVersion"), int) and obj["schemaVersion"] >= plan["markerSchemaVersion"] and obj.get("appId") == plan["appId"] and obj.get("createdEmpty") is True and isinstance(obj.get("ownedSubdirs"), list) and isinstance(obj.get("ownedFiles"), list):',
  '            subs = list(obj["ownedSubdirs"])',
  '            if not any(isinstance(x, str) and x.lower() == "logs" for x in subs):',
  '              obj["ownedSubdirs"] = subs + ["logs"]',
  '              obj["updatedAt"] = datetime.datetime.now(datetime.timezone.utc).isoformat().replace("+00:00", "Z")',
  '              out_bytes = (json.dumps(obj, indent=2, ensure_ascii=False) + "\\n").encode("utf-8")',
  '              os.lseek(mk_fd, 0, os.SEEK_SET)',
  '              write_all_fd(mk_fd, out_bytes)',
  '              os.ftruncate(mk_fd, len(out_bytes))',
  '              os.fsync(mk_fd)',
  '      finally:',
  '        os.close(mk_fd)',
  '    except FileNotFoundError:',
  '      pass',
  '  print(json.dumps({"ok": True, "logPath": os.path.join(logs_path, log_name)}))',
  'finally:',
  '  for fd in reversed(open_fds):',
  '    try:',
  '      os.close(fd)',
  '    except Exception:',
  '      pass',
].join('\n');

function prepareGuardedLogAppend(
  baseDataDir: string | null | undefined,
  logFileName: string,
  rotatedFileName: string,
  line: string,
  maxBytes: number,
  testPinProbe?: { readyFile: string; continueFile: string },
): GuardedLogCommand | null {
  try {
    const trimmed = baseDataDir?.trim() ?? '';
    if (!trimmed || trimmed.startsWith('\\\\') || trimmed.startsWith('//') || trimmed.includes('\0')) {
      return null;
    }
    const resolvedBase = path.resolve(trimmed);
    const canonicalBase = resolveCanonicalPath(resolvedBase);
    if (
      path.parse(resolvedBase).root === resolvedBase ||
      hasMigrationQuarantinePathSegment(resolvedBase) ||
      hasMigrationQuarantinePathSegment(canonicalBase)
    ) {
      return null;
    }
    const lineUtf8B64 = Buffer.from(line, 'utf8').toString('base64');
    const isTestEnv = process.env.VITEST === 'true' || process.env.NODE_ENV === 'test';
    const testReadyFile = isTestEnv && testPinProbe ? testPinProbe.readyFile : '';
    const testContinueFile = isTestEnv && testPinProbe ? testPinProbe.continueFile : '';

    if (process.platform === 'win32') {
      const planObj = {
        baseDataDir: resolvedBase,
        quarantinePrefix: MIGRATION_CLEANUP_QUARANTINE_PREFIX,
        logFileName,
        rotatedFileName,
        lineUtf8B64,
        maxBytes,
        markerFileName: APP_DATA_MARKER_FILE,
        appId: APP_ID,
        markerSchemaVersion: APP_DATA_MARKER_SCHEMA_VERSION,
        allowedSubdirs: [...APP_DATA_ALLOWED_SUBDIRS],
        allowedFiles: [...APP_DATA_ALLOWED_ROOT_FILE_SET],
        testReadyFile,
        testContinueFile,
      };
      const csB64 = Buffer.from(WIN32_CRASH_LOG_CSHARP, 'utf8').toString('base64');
      const planB64 = Buffer.from(JSON.stringify(planObj), 'utf8').toString('base64');
      const psScript = [
        "$ErrorActionPreference = 'Stop'",
        '$csB64 = [Console]::In.ReadLine()',
        '$plB64 = [Console]::In.ReadLine()',
        '$cs = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($csB64))',
        '$plan = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($plB64)) | ConvertFrom-Json',
        'if (-not ("JsllS06CrashLogGuard" -as [type])) { Add-Type -TypeDefinition $cs -Language CSharp }',
        '$allowedSubSet = New-Object "System.Collections.Generic.HashSet[string]" ([System.StringComparer]::OrdinalIgnoreCase)',
        'foreach ($s in @($plan.allowedSubdirs)) { [void]$allowedSubSet.Add([string]$s) }',
        '$allowedFileSet = New-Object "System.Collections.Generic.HashSet[string]" ([System.StringComparer]::OrdinalIgnoreCase)',
        'foreach ($f in @($plan.allowedFiles)) { [void]$allowedFileSet.Add([string]$f) }',
        '$updater = [Func[string, string]]{',
        '  param([string]$rawJson)',
        '  try {',
        '    $obj = $rawJson | ConvertFrom-Json',
        '    if ($null -eq $obj -or $obj.appId -cne [string]$plan.appId -or $obj.createdEmpty -ne $true) { return "" }',
        '    $sv = [double]$obj.schemaVersion',
        '    if ([Math]::Floor($sv) -ne $sv -or $sv -lt [int]$plan.markerSchemaVersion) { return "" }',
        '    $subs = New-Object "System.Collections.Generic.List[string]"',
        '    $hasLogs = $false',
        '    foreach ($item in @($obj.ownedSubdirs)) {',
        '      $str = [string]$item',
        '      if (-not $allowedSubSet.Contains($str)) { return "" }',
        '      if ($str.Equals("logs", [System.StringComparison]::OrdinalIgnoreCase)) { $hasLogs = $true }',
        '      $subs.Add($str)',
        '    }',
        '    if ($hasLogs) { return "" }',
        '    $files = New-Object "System.Collections.Generic.List[string]"',
        '    foreach ($item in @($obj.ownedFiles)) {',
        '      $str = [string]$item',
        '      if (-not $allowedFileSet.Contains($str)) { return "" }',
        '      $files.Add($str)',
        '    }',
        '    $subs.Add("logs")',
        '    $nextObj = [ordered]@{',
        '      schemaVersion = [int]$sv',
        '      appId = [string]$plan.appId',
        '      createdEmpty = $true',
        '      ownedSubdirs = @($subs.ToArray())',
        '      ownedFiles = @($files.ToArray())',
        '      updatedAt = [DateTime]::UtcNow.ToString("o")',
        '    }',
        '    return (($nextObj | ConvertTo-Json -Depth 4).Replace("`r`n", "`n") + "`n")',
        '  } catch { return "" }',
        '}',
        '$logPath = [JsllS06CrashLogGuard]::Write([string]$plan.baseDataDir, [string]$plan.quarantinePrefix, [string]$plan.logFileName, [string]$plan.rotatedFileName, [string]$plan.lineUtf8B64, [long]$plan.maxBytes, [string]$plan.markerFileName, $updater, [string]$plan.testReadyFile, [string]$plan.testContinueFile)',
        '[Console]::Out.WriteLine(([ordered]@{ ok = $true; logPath = $logPath } | ConvertTo-Json -Compress))',
      ].join('\n');
      const psExe = path.join(
        process.env.SystemRoot || process.env.SYSTEMROOT || 'C:\\Windows',
        'System32',
        'WindowsPowerShell',
        'v1.0',
        'powershell.exe',
      );
      return {
        executable: psExe,
        args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
        input: `${csB64}\n${planB64}\n`,
        timeoutMs: 20_000,
      };
    }

    const pyPlan = {
      baseDataDir: resolvedBase,
      quarantinePrefix: MIGRATION_CLEANUP_QUARANTINE_PREFIX,
      logFileName,
      rotatedFileName,
      lineB64: lineUtf8B64,
      maxBytes,
      markerFileName: APP_DATA_MARKER_FILE,
      appId: APP_ID,
      markerSchemaVersion: APP_DATA_MARKER_SCHEMA_VERSION,
    };
    return {
      executable: 'python3',
      args: ['-c', POSIX_CRASH_LOG_PY],
      input: JSON.stringify(pyPlan),
      timeoutMs: 15_000,
    };
  } catch {
    return null;
  }
}

export function writeCrashLogEntry(
  baseDataDir: string | null | undefined,
  kind: string,
  detail: unknown,
  options?: {
    now?: Date;
    maxBytes?: number;
    testPinProbe?: { readyFile: string; continueFile: string };
  },
): string | null {
  try {
    const now = options?.now ?? new Date();
    const datePart = now.toISOString().slice(0, 10);
    const command = prepareGuardedLogAppend(
      baseDataDir,
      `crash-${datePart}.log`,
      `crash-${datePart}.1.log`,
      formatCrashLogEntry(kind, detail, now),
      options?.maxBytes ?? DEFAULT_CRASH_LOG_MAX_BYTES,
      options?.testPinProbe,
    );
    if (!command) return null;
    const result = spawnSync(command.executable, command.args, {
      input: command.input,
      encoding: 'utf8',
      timeout: command.timeoutMs,
      windowsHide: true,
    });
    return result.error || result.status !== 0 ? null : readGuardedLogPath(result.stdout);
  } catch {
    return null;
  }
}

export async function appendRuntimeDiagnosticLog(
  layout: HostDataLayout,
  line: string,
  signal: AbortSignal,
  runWrite: (work: RuntimeLogWork) => Promise<string | null> = startRuntimeLogWorker,
): Promise<string | null> {
  if (layout.isTestMode || signal.aborted) return null;
  try {
    const command = prepareGuardedLogAppend(layout.baseDataDir, 'app.log', 'app.1.log', line, DEFAULT_CRASH_LOG_MAX_BYTES);
    return command ? await runWrite({ kind: 'runtime-log-write', layout, command }) : null;
  } catch {
    return null;
  }
}

function startRuntimeLogWorker(work: RuntimeLogWork): Promise<string | null> {
  return new Promise((resolve) => {
    const worker = new Worker(new URL('./runtime-log-writer.js', import.meta.url), { workerData: work });
    let result: string | null = null;
    worker.on('message', (path: unknown) => { if (typeof path === 'string') result = path; });
    worker.on('error', () => { result = null; });
    worker.once('exit', (code) => resolve(code === 0 ? result : null));
  });
}
