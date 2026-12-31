import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import path from 'node:path';
import readline from 'node:readline';
import { t } from '../../shared/i18n/index.js';
import { CoreError, approvalMismatch, unsupported, validationError } from '../errors.js';

function makeInternalError(message: string, detail?: string): CoreError {
  return new CoreError('INTERNAL_ERROR', message, {
    recoverable: false,
    detail: detail ?? null,
  });
}

function makeAbortedError(message: string): CoreError {
  return new CoreError('ABORTED', message, { recoverable: true });
}

export interface Win32ReadResponse {
  ok: true;
  finalPath: string;
  sizeBytes: number;
  truncated: boolean;
  sha256: string;
  hashScope: 'whole' | 'prefix';
  buffer: Buffer;
}

export interface Win32HashResponse {
  ok: true;
  finalPath: string;
  sizeBytes: number;
  sha256: string;
}

export interface Win32WriteResponse {
  ok: true;
  operation: 'create' | 'modify';
  finalPath: string;
  beforeHash: string | null;
  afterHash: string;
  bytesWritten: number;
  lockVerified: true;
  partialWrite: false;
}

export interface Win32StageCopyResponse {
  ok: true;
  finalPath: string;
  stagedPath: string;
  sizeBytes: number;
  stagedDev: string;
  stagedIno: string;
  nonceDirDev: string;
  nonceDirIno: string;
}

export interface Win32EarlyStageIdentity {
  stagedDev: string;
  stagedIno: string;
  nonceDirDev: string;
  nonceDirIno: string;
}

interface WorkerRawResponse {
  id: string;
  ok: boolean;
  code?: string;
  reasonCode?: string;
  message?: string;
  finalPath?: string;
  stagedPath?: string;
  stagedDev?: string;
  stagedIno?: string;
  nonceDirDev?: string;
  nonceDirIno?: string;
  removed?: boolean;
  sizeBytes?: number;
  truncated?: boolean;
  sha256?: string;
  hashScope?: 'whole' | 'prefix';
  contentBase64?: string;
  operation?: 'create' | 'modify';
  beforeHash?: string | null;
  afterHash?: string;
  bytesWritten?: number;
  partialWrite?: boolean;
  lockVerified?: boolean;
}

const RESPONSE_PREFIX = '__JSLL_W32__';
const EARLY_EVENT_PREFIX = '__JSLL_W32_EARLY__';
const EARLY_ACK_PREFIX = '__JSLL_W32_EARLY_ACK__';

const WIN32_CSHARP_SOURCE = `
using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using Microsoft.Win32.SafeHandles;

public static class JsllWin32Fs {
  public const uint FILE_LIST_DIRECTORY = 0x0001;
  public const uint GENERIC_READ = 0x80000000;
  public const uint GENERIC_WRITE = 0x40000000;
  public const uint FILE_SHARE_READ = 0x00000001;
  public const uint FILE_SHARE_WRITE = 0x00000002;
  public const uint CREATE_NEW = 1;
  public const uint OPEN_EXISTING = 3;
  public const uint FILE_FLAG_BACKUP_SEMANTICS = 0x02000000;
  public const uint FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000;
  public const uint FILE_ATTRIBUTE_READONLY = 0x00000001;
  public const uint FILE_ATTRIBUTE_DIRECTORY = 0x00000010;
  public const uint FILE_ATTRIBUTE_NORMAL = 0x00000080;
  public const uint FILE_ATTRIBUTE_REPARSE_POINT = 0x00000400;
  public const uint FILE_READ_ATTRIBUTES = 0x0080;
  public const uint FILE_WRITE_ATTRIBUTES = 0x0100;
  public const uint DELETE_ACCESS = 0x00010000;
  public const int FILE_INFO_BASIC = 0;
  public const int FILE_INFO_DISPOSITION = 4;
  public const int ERROR_FILE_NOT_FOUND = 2;
  public const int ERROR_PATH_NOT_FOUND = 3;
  public const int ERROR_SHARING_VIOLATION = 32;
  public const int ERROR_FILE_EXISTS = 80;
  public const int ERROR_ALREADY_EXISTS = 183;
  public const int ERROR_ACCESS_DENIED = 5;
  public const int ERROR_DIR_NOT_EMPTY = 145;

  private static readonly object _stagePinLock = new object();
  private static readonly Dictionary<string, SafeFileHandle> _pinnedStageHandles = new Dictionary<string, SafeFileHandle>(StringComparer.Ordinal);

  [StructLayout(LayoutKind.Sequential)]
  public struct FILETIME {
    public uint dwLowDateTime;
    public uint dwHighDateTime;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct BY_HANDLE_FILE_INFORMATION {
    public uint FileAttributes;
    public FILETIME CreationTime;
    public FILETIME LastAccessTime;
    public FILETIME LastWriteTime;
    public uint VolumeSerialNumber;
    public uint FileSizeHigh;
    public uint FileSizeLow;
    public uint NumberOfLinks;
    public uint FileIndexHigh;
    public uint FileIndexLow;
  }

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern SafeFileHandle CreateFileW(
    string lpFileName,
    uint dwDesiredAccess,
    uint dwShareMode,
    IntPtr lpSecurityAttributes,
    uint dwCreationDisposition,
    uint dwFlagsAndAttributes,
    IntPtr hTemplateFile);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern uint GetFinalPathNameByHandleW(
    SafeFileHandle hFile,
    StringBuilder lpszFilePath,
    uint cchFilePath,
    uint dwFlags);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool GetFileInformationByHandle(
    SafeFileHandle hFile,
    out BY_HANDLE_FILE_INFORMATION lpFileInformation);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool CreateDirectoryW(
    string lpPathName,
    IntPtr lpSecurityAttributes);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool ReadFile(
    SafeFileHandle hFile,
    byte[] lpBuffer,
    uint nNumberOfBytesToRead,
    out uint lpNumberOfBytesRead,
    IntPtr lpOverlapped);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool WriteFile(
    SafeFileHandle hFile,
    byte[] lpBuffer,
    uint nNumberOfBytesToWrite,
    out uint lpNumberOfBytesWritten,
    IntPtr lpOverlapped);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool SetFilePointerEx(
    SafeFileHandle hFile,
    long liDistanceToMove,
    out long lpNewFilePointer,
    uint dwMoveMethod);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool SetEndOfFile(SafeFileHandle hFile);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool FlushFileBuffers(SafeFileHandle hFile);

  [StructLayout(LayoutKind.Sequential)]
  public struct FILE_BASIC_INFO {
    public long CreationTime;
    public long LastAccessTime;
    public long LastWriteTime;
    public long ChangeTime;
    public uint FileAttributes;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct FILE_DISPOSITION_INFO {
    [MarshalAs(UnmanagedType.U1)]
    public bool DeleteFile;
  }

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool SetFileInformationByHandle(
    SafeFileHandle hFile,
    int FileInformationClass,
    ref FILE_BASIC_INFO FileInformation,
    uint dwBufferSize);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool SetFileInformationByHandle(
    SafeFileHandle hFile,
    int FileInformationClass,
    ref FILE_DISPOSITION_INFO FileInformation,
    uint dwBufferSize);

  public const uint OBJ_CASE_INSENSITIVE = 0x00000040u;
  public const uint NT_FILE_CREATE = 0x00000002u;
  public const uint NT_FILE_DIRECTORY_FILE = 0x00000001u;
  public const uint NT_FILE_SYNCHRONOUS_IO_NONALERT = 0x00000020u;
  public const uint NT_FILE_OPEN_REPARSE_POINT = 0x00200000u;
  public const uint NT_SYNCHRONIZE = 0x00100000u;
  public const int STATUS_OBJECT_NAME_COLLISION = unchecked((int)0xC0000035);

  [StructLayout(LayoutKind.Sequential)]
  public struct UNICODE_STRING {
    public ushort Length;
    public ushort MaximumLength;
    public IntPtr Buffer;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct OBJECT_ATTRIBUTES {
    public int Length;
    public IntPtr RootDirectory;
    public IntPtr ObjectName;
    public uint Attributes;
    public IntPtr SecurityDescriptor;
    public IntPtr SecurityQualityOfService;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct IO_STATUS_BLOCK {
    public IntPtr Status;
    public IntPtr Information;
  }

  [DllImport("ntdll.dll", ExactSpelling = true)]
  public static extern int NtCreateFile(
    out IntPtr FileHandle,
    uint DesiredAccess,
    ref OBJECT_ATTRIBUTES ObjectAttributes,
    out IO_STATUS_BLOCK IoStatusBlock,
    IntPtr AllocationSize,
    uint FileAttributes,
    uint ShareAccess,
    uint CreateDisposition,
    uint CreateOptions,
    IntPtr EaBuffer,
    uint EaLength);

  private static SafeFileHandle CreateNonceDirLocked(SafeFileHandle hRoot, string nonceSegment, string expectedNoncePath) {
    if (string.IsNullOrEmpty(nonceSegment) || nonceSegment.Length * 2 > ushort.MaxValue - 2) {
      throw new GuardException("VALIDATION_ERROR", "Invalid nonce directory segment");
    }
    bool rootRefAdded = false;
    IntPtr nameBuf = IntPtr.Zero;
    IntPtr uStrPtr = IntPtr.Zero;
    IntPtr rawHandle = IntPtr.Zero;
    int ntStatus = 0;
    try {
      hRoot.DangerousAddRef(ref rootRefAdded);
      nameBuf = Marshal.StringToHGlobalUni(nonceSegment);
      UNICODE_STRING uStr = new UNICODE_STRING();
      uStr.Length = (ushort)(nonceSegment.Length * 2);
      uStr.MaximumLength = (ushort)((nonceSegment.Length + 1) * 2);
      uStr.Buffer = nameBuf;
      uStrPtr = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(UNICODE_STRING)));
      Marshal.StructureToPtr(uStr, uStrPtr, false);

      OBJECT_ATTRIBUTES oa = new OBJECT_ATTRIBUTES();
      oa.Length = Marshal.SizeOf(typeof(OBJECT_ATTRIBUTES));
      oa.RootDirectory = hRoot.DangerousGetHandle();
      oa.ObjectName = uStrPtr;
      oa.Attributes = OBJ_CASE_INSENSITIVE;
      oa.SecurityDescriptor = IntPtr.Zero;
      oa.SecurityQualityOfService = IntPtr.Zero;

      IO_STATUS_BLOCK iosb;
      ntStatus = NtCreateFile(
        out rawHandle,
        FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES | NT_SYNCHRONIZE,
        ref oa,
        out iosb,
        IntPtr.Zero,
        FILE_ATTRIBUTE_NORMAL,
        FILE_SHARE_READ | FILE_SHARE_WRITE,
        NT_FILE_CREATE,
        NT_FILE_DIRECTORY_FILE | NT_FILE_OPEN_REPARSE_POINT | NT_FILE_SYNCHRONOUS_IO_NONALERT,
        IntPtr.Zero,
        0
      );
    } finally {
      if (uStrPtr != IntPtr.Zero) Marshal.FreeHGlobal(uStrPtr);
      if (nameBuf != IntPtr.Zero) Marshal.FreeHGlobal(nameBuf);
      if (rootRefAdded) hRoot.DangerousRelease();
    }

    if (ntStatus != 0) {
      if (rawHandle != IntPtr.Zero) {
        SafeFileHandle leaked = new SafeFileHandle(rawHandle, true);
        leaked.Dispose();
      }
      if (ntStatus == STATUS_OBJECT_NAME_COLLISION) {
        throw new GuardException("APPROVAL_MISMATCH", "STAGE_NONCE_DIR_EXISTS_RACE: " + expectedNoncePath);
      }
      throw new GuardException("VALIDATION_ERROR", "NtCreateFile(stageNonce) failed (0x" + ntStatus.ToString("X8") + "): " + expectedNoncePath);
    }

    SafeFileHandle hNonce = new SafeFileHandle(rawHandle, true);
    if (hNonce.IsInvalid) {
      hNonce.Dispose();
      throw new GuardException("APPROVAL_MISMATCH", "Failed to acquire valid handle for created nonce directory: " + expectedNoncePath);
    }
    return hNonce;
  }

  public class GuardException : Exception {
    public string Code { get; private set; }
    public bool PartialWrite { get; private set; }
    public string ReasonCode { get; private set; }
    public GuardException(string code, string message, bool partialWrite = false, string reasonCode = "") : base(message) {
      Code = code;
      PartialWrite = partialWrite;
      ReasonCode = reasonCode ?? "";
    }
  }

  private static string NormalizeFinalPath(string raw) {
    if (string.IsNullOrEmpty(raw)) return raw;
    if (raw.StartsWith("\\\\\\\\?\\\\UNC\\\\", StringComparison.OrdinalIgnoreCase)) {
      throw new GuardException("VALIDATION_ERROR", "UNC_FINAL_PATH_NOT_ALLOWED", false, "UNC_FINAL_PATH_NOT_ALLOWED");
    }
    if (raw.StartsWith("\\\\\\\\?\\\\", StringComparison.Ordinal)) {
      return raw.Substring(4);
    }
    return raw;
  }

  private static string GetFinalPath(SafeFileHandle handle) {
    var sb = new StringBuilder(32768);
    uint len = GetFinalPathNameByHandleW(handle, sb, (uint)sb.Capacity, 0);
    if (len == 0 || len >= sb.Capacity) {
      int err = Marshal.GetLastWin32Error();
      throw new GuardException("APPROVAL_MISMATCH", "GetFinalPathNameByHandleW failed: " + err);
    }
    return NormalizeFinalPath(sb.ToString(0, (int)len));
  }

  private static BY_HANDLE_FILE_INFORMATION GetInfo(SafeFileHandle handle, string context) {
    BY_HANDLE_FILE_INFORMATION info;
    if (!GetFileInformationByHandle(handle, out info)) {
      int err = Marshal.GetLastWin32Error();
      throw new GuardException("APPROVAL_MISMATCH", "GetFileInformationByHandle failed (" + context + "): " + err);
    }
    return info;
  }

  private static string EnsureTrailingSep(string p) {
    if (p.EndsWith("\\\\", StringComparison.Ordinal)) return p;
    return p + "\\\\";
  }

  private static string LockAncestors(
    string rootCanonical,
    string[] relSegments,
    bool allowCreateDirs,
    List<SafeFileHandle> locks,
    out string lockedRootFinal
  ) {
    var hRoot = CreateFileW(
      rootCanonical,
      FILE_LIST_DIRECTORY,
      FILE_SHARE_READ | FILE_SHARE_WRITE,
      IntPtr.Zero,
      OPEN_EXISTING,
      FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
      IntPtr.Zero
    );
    if (hRoot.IsInvalid) {
      int err = Marshal.GetLastWin32Error();
      hRoot.Dispose();
      if (err == ERROR_SHARING_VIOLATION) {
        throw new GuardException("APPROVAL_MISMATCH", "Root directory sharing violation while acquiring ancestor lock: " + rootCanonical);
      }
      throw new GuardException("VALIDATION_ERROR", "Cannot open workspace root with ancestor lock (" + err + "): " + rootCanonical);
    }
    locks.Add(hRoot);

    var rootInfo = GetInfo(hRoot, "root");
    if ((rootInfo.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
      throw new GuardException("VALIDATION_ERROR", "Root directory is a reparse point/junction: " + rootCanonical, false, "ROOT_REPARSE_POINT");
    }
    if ((rootInfo.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0) {
      throw new GuardException("VALIDATION_ERROR", "Root is not a directory: " + rootCanonical, false, "ROOT_NOT_DIRECTORY");
    }
    lockedRootFinal = GetFinalPath(hRoot);
    if (!string.Equals(lockedRootFinal, rootCanonical, StringComparison.OrdinalIgnoreCase)) {
      throw new GuardException("APPROVAL_MISMATCH", "Root final path mismatch: expected=" + rootCanonical + ", actual=" + lockedRootFinal, false, "ROOT_FINAL_PATH_MISMATCH");
    }

    string cursor = lockedRootFinal;
    string rootPrefix = EnsureTrailingSep(lockedRootFinal);

    for (int i = 0; i < relSegments.Length - 1; i++) {
      string seg = relSegments[i];
      string nextPath = Path.Combine(cursor, seg);
      var hDir = CreateFileW(
        nextPath,
        FILE_LIST_DIRECTORY,
        FILE_SHARE_READ | FILE_SHARE_WRITE,
        IntPtr.Zero,
        OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
        IntPtr.Zero
      );
      if (hDir.IsInvalid) {
        int err = Marshal.GetLastWin32Error();
        hDir.Dispose();
        if ((err == ERROR_FILE_NOT_FOUND || err == ERROR_PATH_NOT_FOUND) && allowCreateDirs) {
          if (!CreateDirectoryW(nextPath, IntPtr.Zero)) {
            int mkErr = Marshal.GetLastWin32Error();
            throw new GuardException("VALIDATION_ERROR", "CreateDirectoryW failed (" + mkErr + "): " + nextPath);
          }
          hDir = CreateFileW(
            nextPath,
            FILE_LIST_DIRECTORY,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            IntPtr.Zero,
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
            IntPtr.Zero
          );
          if (hDir.IsInvalid) {
            int reErr = Marshal.GetLastWin32Error();
            hDir.Dispose();
            throw new GuardException("APPROVAL_MISMATCH", "Failed to lock newly created directory (" + reErr + "): " + nextPath);
          }
        } else if (err == ERROR_SHARING_VIOLATION) {
          throw new GuardException("APPROVAL_MISMATCH", "Ancestor directory sharing violation: " + nextPath);
        } else {
          throw new GuardException("VALIDATION_ERROR", "Ancestor directory open failed (" + err + "): " + nextPath);
        }
      }
      locks.Add(hDir);

      var dirInfo = GetInfo(hDir, seg);
      if ((dirInfo.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
        throw new GuardException("VALIDATION_ERROR", "SYMLINK_OR_JUNCTION_DETECTED: " + nextPath, false, "SYMLINK_OR_JUNCTION_DETECTED");
      }
      if ((dirInfo.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0) {
        throw new GuardException("VALIDATION_ERROR", "NON_DIRECTORY_ANCESTOR: " + nextPath, false, "NON_DIRECTORY_ANCESTOR");
      }
      string dirFinal = GetFinalPath(hDir);
      if (!dirFinal.StartsWith(rootPrefix, StringComparison.OrdinalIgnoreCase)) {
        throw new GuardException("APPROVAL_MISMATCH", "Ancestor escaped root via GetFinalPathNameByHandleW: " + dirFinal, false, "ANCESTOR_ESCAPED_ROOT");
      }
      string expectedDir = Path.Combine(cursor, seg);
      if (!string.Equals(dirFinal, expectedDir, StringComparison.OrdinalIgnoreCase)) {
        throw new GuardException("VALIDATION_ERROR", "ALIAS_OR_REPARSE_MISMATCH: expected=" + expectedDir + ", actual=" + dirFinal, false, "ALIAS_OR_REPARSE_MISMATCH");
      }
      cursor = dirFinal;
    }

    return cursor;
  }

  private static byte[] ReadAllFromHandle(SafeFileHandle handle, long totalSize, int maxReadBytes, out bool truncated) {
    long zero = 0;
    if (!SetFilePointerEx(handle, 0, out zero, 0)) {
      throw new GuardException("INTERNAL_ERROR", "SetFilePointerEx(0) failed: " + Marshal.GetLastWin32Error());
    }
    truncated = maxReadBytes >= 0 && totalSize > maxReadBytes;
    int toRead = maxReadBytes >= 0 ? (int)Math.Min(totalSize, (long)maxReadBytes) : (int)totalSize;
    byte[] result = new byte[toRead];
    int offset = 0;
    while (offset < toRead) {
      int chunk = Math.Min(65536, toRead - offset);
      byte[] buf = new byte[chunk];
      uint readCount = 0;
      if (!ReadFile(handle, buf, (uint)chunk, out readCount, IntPtr.Zero)) {
        throw new GuardException("INTERNAL_ERROR", "ReadFile failed: " + Marshal.GetLastWin32Error());
      }
      if (readCount == 0) break;
      Buffer.BlockCopy(buf, 0, result, offset, (int)readCount);
      offset += (int)readCount;
    }
    if (offset == result.Length) return result;
    byte[] trimmed = new byte[offset];
    Buffer.BlockCopy(result, 0, trimmed, 0, offset);
    return trimmed;
  }

  private static string ComputeSha256FromHandle(SafeFileHandle handle) {
    long zero = 0;
    if (!SetFilePointerEx(handle, 0, out zero, 0)) {
      throw new GuardException("INTERNAL_ERROR", "SetFilePointerEx(0) failed: " + Marshal.GetLastWin32Error());
    }
    using (var sha = SHA256.Create()) {
      byte[] buf = new byte[65536];
      while (true) {
        uint readCount = 0;
        if (!ReadFile(handle, buf, (uint)buf.Length, out readCount, IntPtr.Zero)) {
          throw new GuardException("INTERNAL_ERROR", "ReadFile(hash) failed: " + Marshal.GetLastWin32Error());
        }
        if (readCount == 0) break;
        sha.TransformBlock(buf, 0, (int)readCount, null, 0);
      }
      sha.TransformFinalBlock(new byte[0], 0, 0);
      var sb = new StringBuilder(64);
      foreach (byte b in sha.Hash) sb.Append(b.ToString("x2"));
      return sb.ToString();
    }
  }

  // 有界哈希：最多读取 maxHashBytes 字节，避免无上限 CPU
  private static string ComputeSha256BoundedFromHandle(SafeFileHandle handle, long maxHashBytes) {
    long zero = 0;
    if (!SetFilePointerEx(handle, 0, out zero, 0)) {
      throw new GuardException("INTERNAL_ERROR", "SetFilePointerEx(0) failed: " + Marshal.GetLastWin32Error());
    }
    using (var sha = SHA256.Create()) {
      long remaining = maxHashBytes;
      byte[] buf = new byte[65536];
      while (remaining > 0) {
        int want = (int)Math.Min((long)buf.Length, remaining);
        uint readCount = 0;
        if (!ReadFile(handle, buf, (uint)want, out readCount, IntPtr.Zero)) {
          throw new GuardException("INTERNAL_ERROR", "ReadFile(hash) failed: " + Marshal.GetLastWin32Error());
        }
        if (readCount == 0) break;
        sha.TransformBlock(buf, 0, (int)readCount, null, 0);
        remaining -= readCount;
      }
      sha.TransformFinalBlock(new byte[0], 0, 0);
      var sb = new StringBuilder(64);
      foreach (byte b in sha.Hash) sb.Append(b.ToString("x2"));
      return sb.ToString();
    }
  }

  private static string ComputeSha256Bytes(byte[] data) {
    using (var sha = SHA256.Create()) {
      byte[] hash = sha.ComputeHash(data);
      var sb = new StringBuilder(64);
      foreach (byte b in hash) sb.Append(b.ToString("x2"));
      return sb.ToString();
    }
  }

  private static void WriteAllToHandle(SafeFileHandle handle, byte[] data) {
    int offset = 0;
    while (offset < data.Length) {
      int chunk = Math.Min(65536, data.Length - offset);
      byte[] buf = new byte[chunk];
      Buffer.BlockCopy(data, offset, buf, 0, chunk);
      uint written = 0;
      if (!WriteFile(handle, buf, (uint)chunk, out written, IntPtr.Zero) || written == 0) {
        int err = Marshal.GetLastWin32Error();
        throw new GuardException("INTERNAL_ERROR", "PARTIAL_WRITE_FAILED: written=" + offset + "/" + data.Length + ", err=" + err, true);
      }
      offset += (int)written;
    }
    if (!FlushFileBuffers(handle)) {
      int err = Marshal.GetLastWin32Error();
      throw new GuardException("INTERNAL_ERROR", "FlushFileBuffers failed after write (" + err + ")", true);
    }
  }

  public static object ReadLocked(string rootCanonical, string[] relSegments, int maxBytes) {
    var locks = new List<SafeFileHandle>();
    SafeFileHandle hFile = null;
    try {
      string rootFinal;
      string parentFinal = LockAncestors(rootCanonical, relSegments, false, locks, out rootFinal);
      string leafSeg = relSegments[relSegments.Length - 1];
      string targetPath = Path.Combine(parentFinal, leafSeg);

      hFile = CreateFileW(
        targetPath,
        GENERIC_READ,
        FILE_SHARE_READ,
        IntPtr.Zero,
        OPEN_EXISTING,
        FILE_FLAG_OPEN_REPARSE_POINT,
        IntPtr.Zero
      );
      if (hFile.IsInvalid) {
        int err = Marshal.GetLastWin32Error();
        if (err == ERROR_FILE_NOT_FOUND || err == ERROR_PATH_NOT_FOUND) {
          throw new GuardException("VALIDATION_ERROR", "TARGET_NOT_FOUND: " + targetPath);
        }
        if (err == ERROR_SHARING_VIOLATION) {
          throw new GuardException("APPROVAL_MISMATCH", "Target file locked by another process: " + targetPath);
        }
        throw new GuardException("VALIDATION_ERROR", "CreateFileW(read) failed (" + err + "): " + targetPath);
      }

      var info = GetInfo(hFile, "leaf");
      if ((info.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
        throw new GuardException("VALIDATION_ERROR", "SYMLINK_OR_JUNCTION_DETECTED: " + targetPath);
      }
      if ((info.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0) {
        throw new GuardException("VALIDATION_ERROR", "TARGET_IS_DIRECTORY: " + targetPath);
      }
      if (info.NumberOfLinks != 1) {
        throw new GuardException("VALIDATION_ERROR", "HARDLINK_NOT_ALLOWED (nlink=" + info.NumberOfLinks + "): " + targetPath);
      }

      string leafFinal = GetFinalPath(hFile);
      if (!string.Equals(leafFinal, targetPath, StringComparison.OrdinalIgnoreCase)) {
        throw new GuardException("VALIDATION_ERROR", "ALIAS_OR_REPARSE_MISMATCH: expected=" + targetPath + ", actual=" + leafFinal);
      }

      long totalSize = ((long)info.FileSizeHigh << 32) | info.FileSizeLow;
      bool truncated;
      byte[] slice = ReadAllFromHandle(hFile, totalSize, maxBytes, out truncated);
      // 有界哈希：只哈希实际返回的前缀，避免超大文件导致无上限 CPU
      string sha256 = ComputeSha256BoundedFromHandle(hFile, (long)slice.Length);

      return new {
        ok = true,
        finalPath = leafFinal,
        sizeBytes = totalSize,
        truncated = truncated,
        sha256 = sha256,
        hashScope = truncated ? "prefix" : "whole",
        contentBase64 = Convert.ToBase64String(slice)
      };
    } finally {
      if (hFile != null) hFile.Dispose();
      for (int i = locks.Count - 1; i >= 0; i--) locks[i].Dispose();
    }
  }

  // 只读哈希：为受保护文件的审批前绑定提供哈希与大小，绝不返回明文内容
  public static object HashLocked(string rootCanonical, string[] relSegments, long maxHashBytes) {
    var locks = new List<SafeFileHandle>();
    SafeFileHandle hFile = null;
    try {
      string rootFinal;
      string parentFinal = LockAncestors(rootCanonical, relSegments, false, locks, out rootFinal);
      string leafSeg = relSegments[relSegments.Length - 1];
      string targetPath = Path.Combine(parentFinal, leafSeg);

      hFile = CreateFileW(
        targetPath,
        GENERIC_READ,
        FILE_SHARE_READ,
        IntPtr.Zero,
        OPEN_EXISTING,
        FILE_FLAG_OPEN_REPARSE_POINT,
        IntPtr.Zero
      );
      if (hFile.IsInvalid) {
        int err = Marshal.GetLastWin32Error();
        if (err == ERROR_FILE_NOT_FOUND || err == ERROR_PATH_NOT_FOUND) {
          throw new GuardException("VALIDATION_ERROR", "TARGET_NOT_FOUND: " + targetPath);
        }
        if (err == ERROR_SHARING_VIOLATION) {
          throw new GuardException("APPROVAL_MISMATCH", "Target file locked by another process: " + targetPath);
        }
        throw new GuardException("VALIDATION_ERROR", "CreateFileW(hash) failed (" + err + "): " + targetPath);
      }

      var info = GetInfo(hFile, "leaf");
      if ((info.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
        throw new GuardException("VALIDATION_ERROR", "SYMLINK_OR_JUNCTION_DETECTED: " + targetPath);
      }
      if ((info.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0) {
        throw new GuardException("VALIDATION_ERROR", "TARGET_IS_DIRECTORY: " + targetPath);
      }
      if (info.NumberOfLinks != 1) {
        throw new GuardException("VALIDATION_ERROR", "HARDLINK_NOT_ALLOWED (nlink=" + info.NumberOfLinks + "): " + targetPath);
      }

      string leafFinal = GetFinalPath(hFile);
      if (!string.Equals(leafFinal, targetPath, StringComparison.OrdinalIgnoreCase)) {
        throw new GuardException("VALIDATION_ERROR", "ALIAS_OR_REPARSE_MISMATCH: expected=" + targetPath + ", actual=" + leafFinal);
      }

      long totalSize = ((long)info.FileSizeHigh << 32) | info.FileSizeLow;
      if (maxHashBytes >= 0 && totalSize > maxHashBytes) {
        throw new GuardException("VALIDATION_ERROR", "FILE_TOO_LARGE_FOR_BOUNDED_HASH: size=" + totalSize + " max=" + maxHashBytes + ": " + targetPath);
      }
      string sha256 = ComputeSha256FromHandle(hFile);

      return new {
        ok = true,
        finalPath = leafFinal,
        sizeBytes = totalSize,
        sha256 = sha256
      };
    } finally {
      if (hFile != null) hFile.Dispose();
      for (int i = locks.Count - 1; i >= 0; i--) locks[i].Dispose();
    }
  }

  public static object WriteExistingLocked(string rootCanonical, string[] relSegments, string expectedBeforeHash, byte[] newData, int holdLockMs, long maxHashBytes) {
    var locks = new List<SafeFileHandle>();
    SafeFileHandle hFile = null;
    try {
      string rootFinal;
      string parentFinal = LockAncestors(rootCanonical, relSegments, false, locks, out rootFinal);
      string leafSeg = relSegments[relSegments.Length - 1];
      string targetPath = Path.Combine(parentFinal, leafSeg);

      hFile = CreateFileW(
        targetPath,
        GENERIC_READ | GENERIC_WRITE,
        0, // dwShareMode = 0: EXCLUSIVE kernel lock
        IntPtr.Zero,
        OPEN_EXISTING,
        FILE_FLAG_OPEN_REPARSE_POINT,
        IntPtr.Zero
      );
      if (hFile.IsInvalid) {
        int err = Marshal.GetLastWin32Error();
        if (err == ERROR_SHARING_VIOLATION) {
          throw new GuardException("APPROVAL_MISMATCH", "SHARING_VIOLATION: target file is exclusively locked or open elsewhere: " + targetPath);
        }
        if (err == ERROR_FILE_NOT_FOUND || err == ERROR_PATH_NOT_FOUND) {
          throw new GuardException("APPROVAL_MISMATCH", "Target file disappeared before write: " + targetPath);
        }
        throw new GuardException("VALIDATION_ERROR", "CreateFileW(writeExisting) failed (" + err + "): " + targetPath);
      }

      var info = GetInfo(hFile, "leaf");
      if ((info.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
        throw new GuardException("VALIDATION_ERROR", "SYMLINK_OR_JUNCTION_DETECTED: " + targetPath);
      }
      if ((info.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0) {
        throw new GuardException("VALIDATION_ERROR", "TARGET_IS_DIRECTORY: " + targetPath);
      }
      if (info.NumberOfLinks != 1) {
        throw new GuardException("APPROVAL_MISMATCH", "HARDLINK_NOT_ALLOWED (nlink=" + info.NumberOfLinks + "): " + targetPath);
      }

      string leafFinal = GetFinalPath(hFile);
      if (!string.Equals(leafFinal, targetPath, StringComparison.OrdinalIgnoreCase)) {
        throw new GuardException("APPROVAL_MISMATCH", "ALIAS_OR_REPARSE_MISMATCH: expected=" + targetPath + ", actual=" + leafFinal);
      }

      long totalSize = ((long)info.FileSizeHigh << 32) | info.FileSizeLow;
      if (maxHashBytes >= 0 && totalSize > maxHashBytes) {
        throw new GuardException("VALIDATION_ERROR", "FILE_TOO_LARGE_FOR_BOUNDED_HASH: size=" + totalSize + " max=" + maxHashBytes + ": " + targetPath);
      }
      string actualBeforeHash = ComputeSha256FromHandle(hFile);
      if (!string.Equals(actualBeforeHash, expectedBeforeHash, StringComparison.OrdinalIgnoreCase)) {
        throw new GuardException("APPROVAL_MISMATCH", "BEFORE_HASH_MISMATCH: file changed before locked write on " + leafFinal);
      }

      if (holdLockMs > 0) {
        System.Threading.Thread.Sleep(holdLockMs);
      }

      long zero = 0;
      if (!SetFilePointerEx(hFile, 0, out zero, 0)) {
        throw new GuardException("INTERNAL_ERROR", "SetFilePointerEx(0) before truncate failed: " + Marshal.GetLastWin32Error());
      }
      if (!SetEndOfFile(hFile)) {
        throw new GuardException("INTERNAL_ERROR", "SetEndOfFile failed: " + Marshal.GetLastWin32Error(), true);
      }

      WriteAllToHandle(hFile, newData);
      string afterHash = ComputeSha256Bytes(newData);

      return new {
        ok = true,
        operation = "modify",
        finalPath = leafFinal,
        beforeHash = actualBeforeHash,
        afterHash = afterHash,
        bytesWritten = newData.Length,
        lockVerified = true,
        partialWrite = false
      };
    } finally {
      if (hFile != null) hFile.Dispose();
      for (int i = locks.Count - 1; i >= 0; i--) locks[i].Dispose();
    }
  }

  public static object CreateNewLocked(string rootCanonical, string[] relSegments, bool allowCreateDirs, byte[] newData) {
    var locks = new List<SafeFileHandle>();
    SafeFileHandle hFile = null;
    try {
      string rootFinal;
      string parentFinal = LockAncestors(rootCanonical, relSegments, allowCreateDirs, locks, out rootFinal);
      string leafSeg = relSegments[relSegments.Length - 1];
      string targetPath = Path.Combine(parentFinal, leafSeg);

      hFile = CreateFileW(
        targetPath,
        GENERIC_READ | GENERIC_WRITE,
        0, // dwShareMode = 0: EXCLUSIVE kernel lock
        IntPtr.Zero,
        CREATE_NEW,
        FILE_FLAG_OPEN_REPARSE_POINT,
        IntPtr.Zero
      );
      if (hFile.IsInvalid) {
        int err = Marshal.GetLastWin32Error();
        if (err == ERROR_FILE_EXISTS || err == ERROR_ALREADY_EXISTS) {
          throw new GuardException("APPROVAL_MISMATCH", "TARGET_ALREADY_EXISTS_RACE: " + targetPath);
        }
        throw new GuardException("VALIDATION_ERROR", "CreateFileW(createNew) failed (" + err + "): " + targetPath);
      }

      var info = GetInfo(hFile, "leaf");
      if ((info.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
        throw new GuardException("APPROVAL_MISMATCH", "SYMLINK_OR_JUNCTION_DETECTED: " + targetPath);
      }
      if ((info.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0) {
        throw new GuardException("VALIDATION_ERROR", "TARGET_IS_DIRECTORY: " + targetPath);
      }
      if (info.NumberOfLinks != 1) {
        throw new GuardException("APPROVAL_MISMATCH", "HARDLINK_NOT_ALLOWED: " + targetPath);
      }

      string leafFinal = GetFinalPath(hFile);
      if (!string.Equals(leafFinal, targetPath, StringComparison.OrdinalIgnoreCase)) {
        throw new GuardException("APPROVAL_MISMATCH", "ALIAS_OR_REPARSE_MISMATCH: expected=" + targetPath + ", actual=" + leafFinal);
      }

      WriteAllToHandle(hFile, newData);
      string afterHash = ComputeSha256Bytes(newData);

      return new {
        ok = true,
        operation = "create",
        finalPath = leafFinal,
        beforeHash = (string)null,
        afterHash = afterHash,
        bytesWritten = newData.Length,
        lockVerified = true,
        partialWrite = false
      };
    } finally {
      if (hFile != null) hFile.Dispose();
      for (int i = locks.Count - 1; i >= 0; i--) locks[i].Dispose();
    }
  }

  public static object StageCopyLocked(
    string rootCanonical,
    string[] relSegments,
    string destRootCanonical,
    string[] destRelSegments,
    long maxBytes,
    string pinId,
    string expectedDestRootDev,
    string expectedDestRootIno,
    string reqId = "",
    int holdCopyMs = 0,
    bool requireEarlyAck = false
  ) {
    if (destRelSegments == null || destRelSegments.Length != 2 || !IsLowerHex32(destRelSegments[0])) {
      throw new GuardException("VALIDATION_ERROR", "INVALID_STAGE_DEST_SEGMENTS");
    }
    var srcLocks = new List<SafeFileHandle>();
    var dstLocks = new List<SafeFileHandle>();
    SafeFileHandle hSrc = null;
    SafeFileHandle hDst = null;
    SafeFileHandle hPin = null;
    string dstTargetPath = null;
    string dstParentFinal = null;
    BY_HANDLE_FILE_INFORMATION dstInfo = default(BY_HANDLE_FILE_INFORMATION);
    bool hasDstInfo = false;
    BY_HANDLE_FILE_INFORMATION nonceDirInfo = default(BY_HANDLE_FILE_INFORMATION);
    bool hasNonceDirInfo = false;
    bool dstCreated = false;
    bool stagedCommitted = false;
    bool pinStored = false;
    try {
      string srcRootFinal;
      string srcParentFinal = LockAncestors(rootCanonical, relSegments, false, srcLocks, out srcRootFinal);
      string srcLeafSeg = relSegments[relSegments.Length - 1];
      string srcTargetPath = Path.Combine(srcParentFinal, srcLeafSeg);

      hSrc = CreateFileW(
        srcTargetPath,
        GENERIC_READ,
        FILE_SHARE_READ,
        IntPtr.Zero,
        OPEN_EXISTING,
        FILE_FLAG_OPEN_REPARSE_POINT,
        IntPtr.Zero
      );
      if (hSrc.IsInvalid) {
        int err = Marshal.GetLastWin32Error();
        if (err == ERROR_FILE_NOT_FOUND || err == ERROR_PATH_NOT_FOUND) {
          throw new GuardException("VALIDATION_ERROR", "TARGET_NOT_FOUND: " + srcTargetPath);
        }
        if (err == ERROR_SHARING_VIOLATION) {
          throw new GuardException("APPROVAL_MISMATCH", "Target file locked by another process: " + srcTargetPath);
        }
        throw new GuardException("VALIDATION_ERROR", "CreateFileW(stageSrc) failed (" + err + "): " + srcTargetPath);
      }

      BY_HANDLE_FILE_INFORMATION srcInfo = GetInfo(hSrc, "stageSrc");
      if ((srcInfo.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
        throw new GuardException("VALIDATION_ERROR", "SYMLINK_OR_JUNCTION_DETECTED: " + srcTargetPath);
      }
      if ((srcInfo.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0) {
        throw new GuardException("VALIDATION_ERROR", "TARGET_IS_DIRECTORY: " + srcTargetPath);
      }
      if (srcInfo.NumberOfLinks != 1) {
        throw new GuardException("VALIDATION_ERROR", "HARDLINK_NOT_ALLOWED (nlink=" + srcInfo.NumberOfLinks + "): " + srcTargetPath);
      }

      string srcFinal = GetFinalPath(hSrc);
      if (!string.Equals(srcFinal, srcTargetPath, StringComparison.OrdinalIgnoreCase)) {
        throw new GuardException("VALIDATION_ERROR", "ALIAS_OR_REPARSE_MISMATCH: expected=" + srcTargetPath + ", actual=" + srcFinal);
      }

      long totalSize = ((long)srcInfo.FileSizeHigh << 32) | srcInfo.FileSizeLow;
      if (totalSize < 0 || totalSize > maxBytes) {
        throw new GuardException("VALIDATION_ERROR", "FILE_TOO_LARGE_FOR_DRAG: size=" + totalSize + " max=" + maxBytes + ": " + srcFinal);
      }

      string expectedDestRootNorm = Path.GetFullPath(destRootCanonical).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
      string dstRootFinal;
      LockAncestors(destRootCanonical, new string[] { "_" }, false, dstLocks, out dstRootFinal);
      if (!string.Equals(dstRootFinal, expectedDestRootNorm, StringComparison.OrdinalIgnoreCase)) {
        throw new GuardException("APPROVAL_MISMATCH", "STAGE_DEST_ROOT_MISMATCH: expected=" + expectedDestRootNorm + ", actual=" + dstRootFinal);
      }
      AssertHandleIdentity(dstLocks[0], expectedDestRootDev, expectedDestRootIno, "STAGE_DEST_ROOT");
      string noncePath = Path.Combine(dstRootFinal, destRelSegments[0]);
      SafeFileHandle hNonce = CreateNonceDirLocked(dstLocks[0], destRelSegments[0], noncePath);
      dstLocks.Add(hNonce);
      BY_HANDLE_FILE_INFORMATION lockedNonce = GetInfo(hNonce, "stageNonceDir");
      if ((lockedNonce.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
        throw new GuardException("APPROVAL_MISMATCH", "SYMLINK_OR_JUNCTION_DETECTED: " + noncePath);
      }
      if ((lockedNonce.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0) {
        throw new GuardException("VALIDATION_ERROR", "NON_DIRECTORY_ANCESTOR: " + noncePath);
      }
      string nonceFinal = GetFinalPath(hNonce);
      if (!string.Equals(nonceFinal, noncePath, StringComparison.OrdinalIgnoreCase)) {
        throw new GuardException("APPROVAL_MISMATCH", "NONCE_DIR_ALIAS_MISMATCH: expected=" + noncePath + ", actual=" + nonceFinal);
      }
      nonceDirInfo = lockedNonce;
      hasNonceDirInfo = true;
      dstParentFinal = nonceFinal;
      string dstLeafSeg = destRelSegments[destRelSegments.Length - 1];
      dstTargetPath = Path.Combine(dstParentFinal, dstLeafSeg);

      hDst = CreateFileW(
        dstTargetPath,
        GENERIC_READ | GENERIC_WRITE | DELETE_ACCESS,
        0,
        IntPtr.Zero,
        CREATE_NEW,
        FILE_FLAG_OPEN_REPARSE_POINT | FILE_ATTRIBUTE_READONLY,
        IntPtr.Zero
      );
      if (hDst.IsInvalid) {
        int err = Marshal.GetLastWin32Error();
        if (err == ERROR_FILE_EXISTS || err == ERROR_ALREADY_EXISTS) {
          throw new GuardException("APPROVAL_MISMATCH", "STAGE_ALREADY_EXISTS_RACE: " + dstTargetPath);
        }
        throw new GuardException("VALIDATION_ERROR", "CreateFileW(stageDst) failed (" + err + "): " + dstTargetPath);
      }
      dstCreated = true;

      dstInfo = GetInfo(hDst, "stageDst");
      hasDstInfo = true;
      if ((dstInfo.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
        throw new GuardException("APPROVAL_MISMATCH", "SYMLINK_OR_JUNCTION_DETECTED: " + dstTargetPath);
      }
      if ((dstInfo.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0) {
        throw new GuardException("VALIDATION_ERROR", "TARGET_IS_DIRECTORY: " + dstTargetPath);
      }
      if (dstInfo.NumberOfLinks != 1) {
        throw new GuardException("APPROVAL_MISMATCH", "HARDLINK_NOT_ALLOWED: " + dstTargetPath);
      }

      string dstFinal = GetFinalPath(hDst);
      if (!string.Equals(dstFinal, dstTargetPath, StringComparison.OrdinalIgnoreCase)) {
        throw new GuardException("APPROVAL_MISMATCH", "ALIAS_OR_REPARSE_MISMATCH: expected=" + dstTargetPath + ", actual=" + dstFinal);
      }

      if (!string.IsNullOrEmpty(reqId)) {
        var safeReqSb = new StringBuilder(reqId.Length);
        for (int i = 0; i < reqId.Length; i++) {
          char ch = reqId[i];
          if ((ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch == '_' || ch == '-') {
            safeReqSb.Append(ch);
          }
        }
        string safeReqId = safeReqSb.ToString();
        if (safeReqId.Length > 0) {
          string earlyNonceDev = nonceDirInfo.VolumeSerialNumber.ToString();
          string earlyNonceIno = (((ulong)nonceDirInfo.FileIndexHigh << 32) | nonceDirInfo.FileIndexLow).ToString();
          string earlyFileDev = dstInfo.VolumeSerialNumber.ToString();
          string earlyFileIno = (((ulong)dstInfo.FileIndexHigh << 32) | dstInfo.FileIndexLow).ToString();
          const char q = (char)34;
          Console.WriteLine(
            "__JSLL_W32_EARLY__{" + q + "id" + q + ":" + q + safeReqId + q + "," +
            q + "stagedDev" + q + ":" + q + earlyFileDev + q + "," +
            q + "stagedIno" + q + ":" + q + earlyFileIno + q + "," +
            q + "nonceDirDev" + q + ":" + q + earlyNonceDev + q + "," +
            q + "nonceDirIno" + q + ":" + q + earlyNonceIno + q + "}"
          );
          Console.Out.Flush();
          if (requireEarlyAck) {
            string expectedAck = "__JSLL_W32_EARLY_ACK__:" + safeReqId + ":OK";
            string ackLine = Console.In.ReadLine();
            if (!string.Equals(ackLine, expectedAck, StringComparison.Ordinal)) {
              throw new GuardException(
                "VALIDATION_ERROR",
                "EARLY_MANIFEST_PERSIST_FAILED: " + dstTargetPath,
                false,
                "EARLY_MANIFEST_PERSIST_FAILED"
              );
            }
          }
        }
      }
      if (holdCopyMs > 0) {
        System.Threading.Thread.Sleep(holdCopyMs);
      }

      long copied = 0;
      byte[] buf = new byte[65536];
      string expectedSha256;
      using (var sha = SHA256.Create()) {
        while (true) {
          uint nRead = 0;
          if (!ReadFile(hSrc, buf, (uint)buf.Length, out nRead, IntPtr.Zero)) {
            throw new GuardException("INTERNAL_ERROR", "Stage ReadFile failed: " + Marshal.GetLastWin32Error());
          }
          if (nRead == 0) break;
          sha.TransformBlock(buf, 0, (int)nRead, null, 0);
          int offset = 0;
          while (offset < (int)nRead) {
            int chunkLen = (int)nRead - offset;
            byte[] writeBuf;
            if (offset == 0 && chunkLen == buf.Length) {
              writeBuf = buf;
            } else {
              writeBuf = new byte[chunkLen];
              Buffer.BlockCopy(buf, offset, writeBuf, 0, chunkLen);
            }
            uint nWritten = 0;
            if (!WriteFile(hDst, writeBuf, (uint)chunkLen, out nWritten, IntPtr.Zero) || nWritten == 0) {
              throw new GuardException("INTERNAL_ERROR", "Stage WriteFile failed: " + Marshal.GetLastWin32Error());
            }
            offset += (int)nWritten;
          }
          copied += nRead;
          if (copied > totalSize) {
            throw new GuardException("APPROVAL_MISMATCH", "STAGE_SOURCE_SIZE_GREW");
          }
        }
        sha.TransformFinalBlock(new byte[0], 0, 0);
        var shaSb = new StringBuilder(64);
        foreach (byte b in sha.Hash) shaSb.Append(b.ToString("x2"));
        expectedSha256 = shaSb.ToString();
      }
      if (copied != totalSize) {
        throw new GuardException("APPROVAL_MISMATCH", "STAGE_SOURCE_SIZE_SHRANK: copied=" + copied + ", expected=" + totalSize);
      }
      if (!FlushFileBuffers(hDst)) {
        throw new GuardException("INTERNAL_ERROR", "Stage FlushFileBuffers failed: " + Marshal.GetLastWin32Error());
      }

      // 仍持有目标父目录锁且 FILE_ATTRIBUTE_READONLY 已落盘下，切换只读驻留句柄并全量比对内容哈希（彻底封死等长内容替换）。
      BY_HANDLE_FILE_INFORMATION committedInfo = GetInfo(hDst, "stageDstCommit");
      dstInfo = committedInfo;
      hasDstInfo = true;
      hDst.Dispose();
      hDst = null;

      hPin = CreateFileW(
        dstTargetPath,
        GENERIC_READ,
        FILE_SHARE_READ,
        IntPtr.Zero,
        OPEN_EXISTING,
        FILE_FLAG_OPEN_REPARSE_POINT,
        IntPtr.Zero
      );
      if (hPin.IsInvalid) {
        int err = Marshal.GetLastWin32Error();
        throw new GuardException("APPROVAL_MISMATCH", "STAGE_PIN_OPEN_FAILED (" + err + "): " + dstTargetPath);
      }
      BY_HANDLE_FILE_INFORMATION pinInfo = GetInfo(hPin, "stagePin");
      if ((pinInfo.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
        throw new GuardException("APPROVAL_MISMATCH", "SYMLINK_OR_JUNCTION_DETECTED: " + dstTargetPath);
      }
      if ((pinInfo.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0) {
        throw new GuardException("VALIDATION_ERROR", "TARGET_IS_DIRECTORY: " + dstTargetPath);
      }
      if (pinInfo.NumberOfLinks != 1) {
        throw new GuardException("APPROVAL_MISMATCH", "HARDLINK_NOT_ALLOWED: " + dstTargetPath);
      }
      if (
        pinInfo.VolumeSerialNumber != committedInfo.VolumeSerialNumber ||
        pinInfo.FileIndexHigh != committedInfo.FileIndexHigh ||
        pinInfo.FileIndexLow != committedInfo.FileIndexLow ||
        pinInfo.FileSizeHigh != committedInfo.FileSizeHigh ||
        pinInfo.FileSizeLow != committedInfo.FileSizeLow
      ) {
        throw new GuardException("APPROVAL_MISMATCH", "STAGE_PIN_IDENTITY_MISMATCH: " + dstTargetPath);
      }
      string pinFinal = GetFinalPath(hPin);
      if (!string.Equals(pinFinal, dstTargetPath, StringComparison.OrdinalIgnoreCase)) {
        throw new GuardException("APPROVAL_MISMATCH", "ALIAS_OR_REPARSE_MISMATCH: expected=" + dstTargetPath + ", actual=" + pinFinal);
      }
      string pinSha256 = ComputeSha256FromHandle(hPin);
      if (!string.Equals(pinSha256, expectedSha256, StringComparison.OrdinalIgnoreCase)) {
        throw new GuardException("APPROVAL_MISMATCH", "STAGE_PIN_HASH_MISMATCH: expected=" + expectedSha256 + ", actual=" + pinSha256);
      }
      long resetZero = 0;
      if (!SetFilePointerEx(hPin, 0, out resetZero, 0)) {
        throw new GuardException("INTERNAL_ERROR", "Stage SetFilePointerEx(0) failed: " + Marshal.GetLastWin32Error());
      }

      if (!string.IsNullOrEmpty(pinId)) {
        lock (_stagePinLock) {
          SafeFileHandle existingPin;
          if (_pinnedStageHandles.TryGetValue(pinId, out existingPin)) {
            if (existingPin != null) existingPin.Dispose();
            _pinnedStageHandles.Remove(pinId);
          }
          _pinnedStageHandles[pinId] = hPin;
          pinStored = true;
        }
      }
      stagedCommitted = true;

      return new {
        ok = true,
        finalPath = srcFinal,
        stagedPath = pinFinal,
        sizeBytes = totalSize,
        stagedDev = pinInfo.VolumeSerialNumber.ToString(),
        stagedIno = (((ulong)pinInfo.FileIndexHigh << 32) | pinInfo.FileIndexLow).ToString(),
        nonceDirDev = nonceDirInfo.VolumeSerialNumber.ToString(),
        nonceDirIno = (((ulong)nonceDirInfo.FileIndexHigh << 32) | nonceDirInfo.FileIndexLow).ToString()
      };
    } finally {
      if (!pinStored && hPin != null) {
        hPin.Dispose();
        hPin = null;
      }
      bool dstDeletedCleanly = !dstCreated;
      if (dstCreated && !stagedCommitted && !string.IsNullOrEmpty(dstTargetPath)) {
        if (pinStored && !string.IsNullOrEmpty(pinId)) {
          ReleaseStagePin(pinId);
        }
        try {
          if (hDst != null && !hDst.IsInvalid) {
            DeleteOpenedPlainHandle(hDst, dstTargetPath, hasDstInfo, dstInfo, null, null);
          } else {
            DeleteFileByHandle(dstTargetPath, hasDstInfo, dstInfo, null, null);
          }
          dstDeletedCleanly = true;
        } catch {
          // 绝不回退按路径 DeleteFileW 删除，残留交由句柄身份校验清理流程处理
        }
      }
      if (hDst != null) {
        hDst.Dispose();
        hDst = null;
      }
      if (hSrc != null) hSrc.Dispose();
      if (dstDeletedCleanly && !stagedCommitted && hasNonceDirInfo && !string.IsNullOrEmpty(dstParentFinal) && dstLocks.Count >= 2) {
        SafeFileHandle hNonceHandle = dstLocks[dstLocks.Count - 1];
        dstLocks.RemoveAt(dstLocks.Count - 1);
        hNonceHandle.Dispose();
        try {
          DeleteEmptyDirByHandle(dstParentFinal, nonceDirInfo);
        } catch {
          // 若目录非空或身份不匹配，绝不删除
        }
      }
      for (int i = dstLocks.Count - 1; i >= 0; i--) dstLocks[i].Dispose();
      for (int i = srcLocks.Count - 1; i >= 0; i--) srcLocks[i].Dispose();
    }
  }

  private static bool IsLowerHex32(string s) {
    if (string.IsNullOrEmpty(s) || s.Length != 32) return false;
    for (int i = 0; i < s.Length; i++) {
      char c = s[i];
      if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return false;
    }
    return true;
  }

  private static bool IsTransientDeleteOpenError(int err) {
    return err == ERROR_SHARING_VIOLATION || err == ERROR_ACCESS_DENIED;
  }

  private static bool IsTransientEmptyDirDeleteError(int err) {
    return err == ERROR_DIR_NOT_EMPTY || err == ERROR_SHARING_VIOLATION || err == ERROR_ACCESS_DENIED;
  }

  private static bool DeleteEmptyDirByHandle(string expectedDirPath, BY_HANDLE_FILE_INFORMATION expectedInfo) {
    int[] retryDelaysMs = new int[] { 15, 25, 35, 50, 65, 80, 100 };
    for (int attempt = 0; ; attempt++) {
      SafeFileHandle hDirDel = CreateFileW(
        expectedDirPath,
        FILE_READ_ATTRIBUTES | DELETE_ACCESS,
        0,
        IntPtr.Zero,
        OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
        IntPtr.Zero
      );
      if (hDirDel.IsInvalid) {
        int err = Marshal.GetLastWin32Error();
        hDirDel.Dispose();
        if (err == ERROR_FILE_NOT_FOUND || err == ERROR_PATH_NOT_FOUND) return true;
        if (IsTransientDeleteOpenError(err) && attempt < retryDelaysMs.Length) {
          System.Threading.Thread.Sleep(retryDelaysMs[attempt]);
          continue;
        }
        throw new GuardException("APPROVAL_MISMATCH", "Open dir for handle delete failed (" + err + "): " + expectedDirPath);
      }
      int retryDispErr = 0;
      try {
        BY_HANDLE_FILE_INFORMATION delInfo = GetInfo(hDirDel, "deleteEmptyDir");
        if ((delInfo.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 || (delInfo.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0) {
          throw new GuardException("APPROVAL_MISMATCH", "NONCE_DIR_NOT_PLAIN_DIR: " + expectedDirPath, false, "NONCE_DIR_NOT_PLAIN_DIR");
        }
        if (
          delInfo.VolumeSerialNumber != expectedInfo.VolumeSerialNumber ||
          delInfo.FileIndexHigh != expectedInfo.FileIndexHigh ||
          delInfo.FileIndexLow != expectedInfo.FileIndexLow
        ) {
          throw new GuardException("APPROVAL_MISMATCH", "DIR_DELETE_IDENTITY_MISMATCH: " + expectedDirPath, false, "DIR_DELETE_IDENTITY_MISMATCH");
        }
        string actualFinal = GetFinalPath(hDirDel);
        if (!string.Equals(actualFinal, expectedDirPath, StringComparison.OrdinalIgnoreCase)) {
          throw new GuardException("APPROVAL_MISMATCH", "DIR_DELETE_PATH_MISMATCH: expected=" + expectedDirPath + ", actual=" + actualFinal, false, "DIR_DELETE_PATH_MISMATCH");
        }
        var disp = new FILE_DISPOSITION_INFO { DeleteFile = true };
        if (!SetFileInformationByHandle(hDirDel, FILE_INFO_DISPOSITION, ref disp, (uint)Marshal.SizeOf(typeof(FILE_DISPOSITION_INFO)))) {
          int err = Marshal.GetLastWin32Error();
          if (IsTransientEmptyDirDeleteError(err) && attempt < retryDelaysMs.Length) {
            retryDispErr = err;
          } else {
            throw new GuardException("APPROVAL_MISMATCH", "Remove empty dir by handle failed (" + err + "): " + expectedDirPath);
          }
        } else {
          return true;
        }
      } finally {
        hDirDel.Dispose();
      }
      if (retryDispErr != 0) {
        System.Threading.Thread.Sleep(retryDelaysMs[attempt]);
      }
    }
  }

  private static void DeleteOpenedPlainHandle(
    SafeFileHandle hFile,
    string expectedFullPath,
    bool verifyExpectedInfo,
    BY_HANDLE_FILE_INFORMATION expectedInfo,
    string expectedDev,
    string expectedIno
  ) {
    BY_HANDLE_FILE_INFORMATION info = GetInfo(hFile, "cleanChild");
    if ((info.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 || (info.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0 || info.NumberOfLinks != 1) {
      throw new GuardException("VALIDATION_ERROR", "Refuse handle delete on non-plain file: " + expectedFullPath, false, "NON_PLAIN_STAGE_FILE");
    }
    if (
      verifyExpectedInfo && (
        info.VolumeSerialNumber != expectedInfo.VolumeSerialNumber ||
        info.FileIndexHigh != expectedInfo.FileIndexHigh ||
        info.FileIndexLow != expectedInfo.FileIndexLow
      )
    ) {
      throw new GuardException("APPROVAL_MISMATCH", "STAGE_DELETE_IDENTITY_MISMATCH: " + expectedFullPath, false, "STAGE_DELETE_IDENTITY_MISMATCH");
    }
    if (!string.IsNullOrEmpty(expectedDev) || !string.IsNullOrEmpty(expectedIno)) {
      AssertHandleIdentity(hFile, expectedDev, expectedIno, "STAGE_FILE");
    }
    string actual = GetFinalPath(hFile);
    if (!string.Equals(actual, expectedFullPath, StringComparison.OrdinalIgnoreCase)) {
      throw new GuardException("APPROVAL_MISMATCH", "CLEAN_CHILD_PATH_MISMATCH: expected=" + expectedFullPath + ", actual=" + actual, false, "CLEAN_CHILD_PATH_MISMATCH");
    }
    if ((info.FileAttributes & FILE_ATTRIBUTE_READONLY) != 0) {
      uint clearedAttrs = info.FileAttributes & (~FILE_ATTRIBUTE_READONLY);
      if (clearedAttrs == 0) clearedAttrs = FILE_ATTRIBUTE_NORMAL;
      var basic = new FILE_BASIC_INFO {
        CreationTime = 0,
        LastAccessTime = 0,
        LastWriteTime = 0,
        ChangeTime = 0,
        FileAttributes = clearedAttrs
      };
      if (!SetFileInformationByHandle(hFile, FILE_INFO_BASIC, ref basic, (uint)Marshal.SizeOf(typeof(FILE_BASIC_INFO)))) {
        throw new GuardException("INTERNAL_ERROR", "Clear readonly attribute failed (" + Marshal.GetLastWin32Error() + "): " + expectedFullPath);
      }
    }
    var disp = new FILE_DISPOSITION_INFO { DeleteFile = true };
    if (!SetFileInformationByHandle(hFile, FILE_INFO_DISPOSITION, ref disp, (uint)Marshal.SizeOf(typeof(FILE_DISPOSITION_INFO)))) {
      throw new GuardException("APPROVAL_MISMATCH", "FileDispositionInfo delete failed (" + Marshal.GetLastWin32Error() + "): " + expectedFullPath);
    }
  }

  private static void DeleteFileByHandle(
    string expectedFullPath,
    bool verifyExpectedInfo,
    BY_HANDLE_FILE_INFORMATION expectedInfo,
    string expectedDev,
    string expectedIno
  ) {
    int[] retryDelaysMs = new int[] { 15, 25, 35, 50, 75 };
    for (int attempt = 0; ; attempt++) {
      SafeFileHandle hFile = CreateFileW(
        expectedFullPath,
        FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES | DELETE_ACCESS,
        0,
        IntPtr.Zero,
        OPEN_EXISTING,
        FILE_FLAG_OPEN_REPARSE_POINT,
        IntPtr.Zero
      );
      if (hFile.IsInvalid) {
        int err = Marshal.GetLastWin32Error();
        hFile.Dispose();
        if (err == ERROR_FILE_NOT_FOUND || err == ERROR_PATH_NOT_FOUND) return;
        if (IsTransientDeleteOpenError(err) && attempt < retryDelaysMs.Length) {
          System.Threading.Thread.Sleep(retryDelaysMs[attempt]);
          continue;
        }
        if (err == ERROR_SHARING_VIOLATION) {
          throw new GuardException("APPROVAL_MISMATCH", "STAGE_FILE_SHARING_VIOLATION (32): " + expectedFullPath);
        }
        throw new GuardException("APPROVAL_MISMATCH", "Open stage file for handle delete failed (" + err + "): " + expectedFullPath);
      }
      try {
        DeleteOpenedPlainHandle(hFile, expectedFullPath, verifyExpectedInfo, expectedInfo, expectedDev, expectedIno);
        return;
      } finally {
        hFile.Dispose();
      }
    }
  }

  private static string[] SplitDrivePathSegments(string rootCanonical, out string driveRoot) {
    string full = Path.GetFullPath(rootCanonical).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
    driveRoot = Path.GetPathRoot(full);
    if (string.IsNullOrEmpty(driveRoot)) {
      throw new GuardException("VALIDATION_ERROR", "INVALID_CLEAN_ROOT: " + rootCanonical, false, "INVALID_CLEAN_ROOT");
    }
    string rel = full.Length > driveRoot.Length ? full.Substring(driveRoot.Length) : "";
    string[] parts = rel.Split(new char[] { Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar }, StringSplitOptions.RemoveEmptyEntries);
    var withDummy = new string[parts.Length + 1];
    for (int i = 0; i < parts.Length; i++) withDummy[i] = parts[i];
    withDummy[parts.Length] = "_";
    return withDummy;
  }

  private static bool CleanNonceDirUnderLockedRoot(
    string rootFinal,
    string nonceSeg,
    string expectedDirDev,
    string expectedDirIno,
    string expectedFileName,
    string expectedFileDev,
    string expectedFileIno
  ) {
    if (!IsLowerHex32(nonceSeg)) return false;
    if (string.IsNullOrEmpty(expectedDirDev) || string.IsNullOrEmpty(expectedDirIno)) {
      throw new GuardException("VALIDATION_ERROR", "MISSING_NONCE_DIR_IDENTITY", false, "MISSING_NONCE_DIR_IDENTITY");
    }
    if (
      string.IsNullOrEmpty(expectedFileName) ||
      expectedFileName == "." ||
      expectedFileName == ".." ||
      expectedFileName.IndexOfAny(new char[] { Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar }) >= 0
    ) {
      throw new GuardException("VALIDATION_ERROR", "INVALID_STAGE_FILE_NAME: " + (expectedFileName ?? ""), false, "INVALID_STAGE_FILE_NAME");
    }
    if (string.IsNullOrEmpty(expectedFileDev) || string.IsNullOrEmpty(expectedFileIno)) {
      throw new GuardException("VALIDATION_ERROR", "MISSING_STAGE_FILE_IDENTITY", false, "MISSING_STAGE_FILE_IDENTITY");
    }
    string noncePath = Path.Combine(rootFinal, nonceSeg);
    SafeFileHandle hNonceLock = CreateFileW(
      noncePath,
      FILE_LIST_DIRECTORY,
      FILE_SHARE_READ | FILE_SHARE_WRITE,
      IntPtr.Zero,
      OPEN_EXISTING,
      FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
      IntPtr.Zero
    );
    if (hNonceLock.IsInvalid) {
      int err = Marshal.GetLastWin32Error();
      hNonceLock.Dispose();
      if (err == ERROR_FILE_NOT_FOUND || err == ERROR_PATH_NOT_FOUND) return true;
      throw new GuardException("APPROVAL_MISMATCH", "Open nonce dir lock failed (" + err + "): " + noncePath);
    }
    string nonceFinal;
    BY_HANDLE_FILE_INFORMATION lockedNonceInfo;
    try {
      lockedNonceInfo = GetInfo(hNonceLock, "cleanNonceDir");
      if ((lockedNonceInfo.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 || (lockedNonceInfo.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0) {
        throw new GuardException("APPROVAL_MISMATCH", "NONCE_DIR_NOT_PLAIN_DIR: " + noncePath, false, "NONCE_DIR_NOT_PLAIN_DIR");
      }
      nonceFinal = GetFinalPath(hNonceLock);
      if (!string.Equals(nonceFinal, noncePath, StringComparison.OrdinalIgnoreCase)) {
        throw new GuardException("APPROVAL_MISMATCH", "NONCE_DIR_ALIAS_MISMATCH: expected=" + noncePath + ", actual=" + nonceFinal, false, "NONCE_DIR_ALIAS_MISMATCH");
      }
      AssertHandleIdentity(hNonceLock, expectedDirDev, expectedDirIno, "NONCE_DIR");
      DeleteFileByHandle(Path.Combine(nonceFinal, expectedFileName), false, default(BY_HANDLE_FILE_INFORMATION), expectedFileDev, expectedFileIno);
    } finally {
      hNonceLock.Dispose();
    }

    return DeleteEmptyDirByHandle(nonceFinal, lockedNonceInfo);
  }

  private static void AssertHandleIdentity(SafeFileHandle handle, string expectedDev, string expectedIno, string opPrefix) {
    if (string.IsNullOrEmpty(expectedDev) || string.IsNullOrEmpty(expectedIno)) {
      throw new GuardException("VALIDATION_ERROR", "MISSING_" + opPrefix + "_IDENTITY", false, "MISSING_" + opPrefix + "_IDENTITY");
    }
    BY_HANDLE_FILE_INFORMATION rInfo = GetInfo(handle, opPrefix + "Identity");
    ulong actualIno = ((ulong)rInfo.FileIndexHigh << 32) | rInfo.FileIndexLow;
    if (
      !string.Equals(rInfo.VolumeSerialNumber.ToString(), expectedDev, StringComparison.Ordinal) ||
      !string.Equals(actualIno.ToString(), expectedIno, StringComparison.Ordinal)
    ) {
      throw new GuardException(
        "APPROVAL_MISMATCH",
        opPrefix + "_IDENTITY_MISMATCH: expected=" + expectedDev + ":" + expectedIno + ", actual=" + rInfo.VolumeSerialNumber + ":" + actualIno,
        false,
        opPrefix + "_IDENTITY_MISMATCH"
      );
    }
  }

  private static void AssertLockedRootIdentity(List<SafeFileHandle> locks, string expectedRootDev, string expectedRootIno) {
    if (locks == null || locks.Count == 0) {
      throw new GuardException("APPROVAL_MISMATCH", "MISSING_LOCKED_CLEAN_ROOT", false, "MISSING_LOCKED_CLEAN_ROOT");
    }
    AssertHandleIdentity(locks[locks.Count - 1], expectedRootDev, expectedRootIno, "CLEAN_ROOT");
  }

  public static object CleanNonceDirLocked(
    string rootCanonical,
    string nonceSeg,
    string expectedRootDev,
    string expectedRootIno,
    string expectedDirDev,
    string expectedDirIno,
    string expectedFileName,
    string expectedFileDev,
    string expectedFileIno
  ) {
    if (!IsLowerHex32(nonceSeg)) {
      throw new GuardException("VALIDATION_ERROR", "INVALID_NONCE_SEGMENT: " + (nonceSeg ?? ""), false, "INVALID_NONCE_SEGMENT");
    }
    var locks = new List<SafeFileHandle>();
    try {
      string driveRoot;
      string[] segs = SplitDrivePathSegments(rootCanonical, out driveRoot);
      string dummyDriveFinal;
      string rootFinal = LockAncestors(driveRoot, segs, false, locks, out dummyDriveFinal);
      if (!string.Equals(rootFinal, Path.GetFullPath(rootCanonical).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar), StringComparison.OrdinalIgnoreCase)) {
        throw new GuardException("APPROVAL_MISMATCH", "CLEAN_ROOT_MISMATCH: " + rootFinal, false, "CLEAN_ROOT_MISMATCH");
      }
      AssertLockedRootIdentity(locks, expectedRootDev, expectedRootIno);
      bool removed = CleanNonceDirUnderLockedRoot(rootFinal, nonceSeg, expectedDirDev, expectedDirIno, expectedFileName, expectedFileDev, expectedFileIno);
      return new { ok = true, removed = removed };
    } finally {
      for (int i = locks.Count - 1; i >= 0; i--) locks[i].Dispose();
    }
  }

  public static object ReleaseStagePin(string pinId) {
    bool existed = false;
    if (!string.IsNullOrEmpty(pinId)) {
      SafeFileHandle handle = null;
      lock (_stagePinLock) {
        if (_pinnedStageHandles.TryGetValue(pinId, out handle)) {
          _pinnedStageHandles.Remove(pinId);
          existed = true;
        }
      }
      if (handle != null) handle.Dispose();
    }
    return new { ok = true, released = existed };
  }

  public static object ReleaseAllStagePins() {
    var handles = new List<SafeFileHandle>();
    lock (_stagePinLock) {
      foreach (var kv in _pinnedStageHandles) {
        if (kv.Value != null) handles.Add(kv.Value);
      }
      _pinnedStageHandles.Clear();
    }
    for (int i = 0; i < handles.Count; i++) {
      handles[i].Dispose();
    }
    return new { ok = true, releasedCount = handles.Count };
  }
}
`;

const PS_WORKER_BOOTSTRAP = `
$ProgressPreference = 'SilentlyContinue'
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$csCode = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${Buffer.from(WIN32_CSHARP_SOURCE, 'utf8').toString('base64')}'))
Add-Type -TypeDefinition $csCode -Language CSharp
Write-Output '${RESPONSE_PREFIX}{"id":"__ready__","ok":true}'
[Console]::Out.Flush()

while (($line = [Console]::In.ReadLine()) -ne $null) {
  if ([string]::IsNullOrWhiteSpace($line)) { continue }
  $reqId = ""
  try {
    $req = $line | ConvertFrom-Json
    $reqId = [string]$req.id
    if ($req.op -eq "quit") {
      [void][JsllWin32Fs]::ReleaseAllStagePins()
      break
    }
    $segs = @($req.relSegments | ForEach-Object { [string]$_ })
    if ($req.op -eq "read") {
      $res = [JsllWin32Fs]::ReadLocked([string]$req.rootCanonical, $segs, [int]$req.maxBytes)
      $json = @{
        id = $reqId
        ok = $true
        finalPath = $res.finalPath
        sizeBytes = $res.sizeBytes
        truncated = $res.truncated
        sha256 = $res.sha256
        contentBase64 = $res.contentBase64
      } | ConvertTo-Json -Compress
      Write-Output ('${RESPONSE_PREFIX}' + $json)
    } elseif ($req.op -eq "writeExisting") {
      $bytes = [System.Convert]::FromBase64String([string]$req.contentBase64)
      $hold = if ($null -ne $req.holdLockMs) { [int]$req.holdLockMs } else { 0 }
      $res = [JsllWin32Fs]::WriteExistingLocked([string]$req.rootCanonical, $segs, [string]$req.expectedBeforeHash, $bytes, $hold, [long]$req.maxHashBytes)
      $json = @{
        id = $reqId
        ok = $true
        operation = $res.operation
        finalPath = $res.finalPath
        beforeHash = $res.beforeHash
        afterHash = $res.afterHash
        bytesWritten = $res.bytesWritten
        lockVerified = $res.lockVerified
        partialWrite = $res.partialWrite
      } | ConvertTo-Json -Compress
      Write-Output ('${RESPONSE_PREFIX}' + $json)
    } elseif ($req.op -eq "hash") {
      $res = [JsllWin32Fs]::HashLocked([string]$req.rootCanonical, $segs, [long]$req.maxHashBytes)
      $json = @{
        id = $reqId
        ok = $true
        finalPath = $res.finalPath
        sizeBytes = $res.sizeBytes
        sha256 = $res.sha256
      } | ConvertTo-Json -Compress
      Write-Output ('${RESPONSE_PREFIX}' + $json)
    } elseif ($req.op -eq "createNew") {
      $bytes = [System.Convert]::FromBase64String([string]$req.contentBase64)
      $res = [JsllWin32Fs]::CreateNewLocked([string]$req.rootCanonical, $segs, [bool]$req.allowCreateDirs, $bytes)
      $json = @{
        id = $reqId
        ok = $true
        operation = $res.operation
        finalPath = $res.finalPath
        beforeHash = $null
        afterHash = $res.afterHash
        bytesWritten = $res.bytesWritten
        lockVerified = $res.lockVerified
        partialWrite = $res.partialWrite
      } | ConvertTo-Json -Compress
      Write-Output ('${RESPONSE_PREFIX}' + $json)
    } elseif ($req.op -eq "stageCopy") {
      $destSegs = @($req.destRelSegments | ForEach-Object { [string]$_ })
      $pinId = if ($null -ne $req.pinId) { [string]$req.pinId } else { "" }
      $holdCopyMs = if ($null -ne $req.holdCopyMs) { [int]$req.holdCopyMs } else { 0 }
      $reqEarlyAck = if ($null -ne $req.requireEarlyAck) { [bool]$req.requireEarlyAck } else { $false }
      $res = [JsllWin32Fs]::StageCopyLocked([string]$req.rootCanonical, $segs, [string]$req.destRootCanonical, $destSegs, [long]$req.maxBytes, $pinId, [string]$req.destRootDev, [string]$req.destRootIno, $reqId, $holdCopyMs, $reqEarlyAck)
      $json = @{
        id = $reqId
        ok = $true
        finalPath = $res.finalPath
        stagedPath = $res.stagedPath
        stagedDev = $res.stagedDev
        stagedIno = $res.stagedIno
        nonceDirDev = $res.nonceDirDev
        nonceDirIno = $res.nonceDirIno
        sizeBytes = $res.sizeBytes
      } | ConvertTo-Json -Compress
      Write-Output ('${RESPONSE_PREFIX}' + $json)
    } elseif ($req.op -eq "releaseStagePin") {
      $res = [JsllWin32Fs]::ReleaseStagePin([string]$req.pinId)
      $json = @{ id = $reqId; ok = $true; released = $res.released } | ConvertTo-Json -Compress
      Write-Output ('${RESPONSE_PREFIX}' + $json)
    } elseif ($req.op -eq "cleanStageNonce") {
      $expDirDev = if ($null -ne $req.expectedDirDev) { [string]$req.expectedDirDev } else { "" }
      $expDirIno = if ($null -ne $req.expectedDirIno) { [string]$req.expectedDirIno } else { "" }
      $expName = if ($null -ne $req.expectedFileName) { [string]$req.expectedFileName } else { "" }
      $expDev = if ($null -ne $req.expectedFileDev) { [string]$req.expectedFileDev } else { "" }
      $expIno = if ($null -ne $req.expectedFileIno) { [string]$req.expectedFileIno } else { "" }
      $res = [JsllWin32Fs]::CleanNonceDirLocked([string]$req.rootCanonical, [string]$req.nonceSeg, [string]$req.expectedRootDev, [string]$req.expectedRootIno, $expDirDev, $expDirIno, $expName, $expDev, $expIno)
      $json = @{ id = $reqId; ok = $true; removed = $res.removed } | ConvertTo-Json -Compress
      Write-Output ('${RESPONSE_PREFIX}' + $json)
    } else {
      $json = @{ id = $reqId; ok = $false; code = "VALIDATION_ERROR"; message = ("Unknown op: " + $req.op) } | ConvertTo-Json -Compress
      Write-Output ('${RESPONSE_PREFIX}' + $json)
    }
  } catch {
    $ex = $_.Exception
    while ($null -ne $ex.InnerException) { $ex = $ex.InnerException }
    $code = "INTERNAL_ERROR"
    $reasonCode = ""
    $partial = $false
    if ($ex -is [JsllWin32Fs+GuardException]) {
      $code = $ex.Code
      $reasonCode = [string]$ex.ReasonCode
      $partial = $ex.PartialWrite
    }
    $json = @{ id = $reqId; ok = $false; code = $code; reasonCode = $reasonCode; message = [string]$ex.Message; partialWrite = $partial } | ConvertTo-Json -Compress
    Write-Output ('${RESPONSE_PREFIX}' + $json)
  }
  [Console]::Out.Flush()
}
`;

function buildMinimalPowerShellEnv(): NodeJS.ProcessEnv {
  const allowKeys = [
    'PATH',
    'Path',
    'SystemRoot',
    'SYSTEMROOT',
    'WINDIR',
    'COMSPEC',
    'TEMP',
    'TMP',
    'PATHEXT',
    'ProgramFiles',
    'ProgramFiles(x86)',
    'SystemDrive',
    'USERPROFILE',
  ];
  const env: NodeJS.ProcessEnv = {};
  for (const key of allowKeys) {
    const val = process.env[key];
    if (typeof val === 'string') {
      env[key] = val;
    }
  }
  return env;
}

class Win32WorkerClient {
  private child: ChildProcessWithoutNullStreams | null = null;
  private startPromise: Promise<void> | null = null;
  private queue: Promise<void> = Promise.resolve();
  private pending = new Map<
    string,
    { resolve: (res: WorkerRawResponse) => void; reject: (err: Error) => void }
  >();
  private readonly abandonedHandlers = new Map<
    string,
    { handle: (res: WorkerRawResponse) => Promise<void>; settle: () => void }
  >();
  private readonly earlyHandlers = new Map<
    string,
    { handler: (ev: Win32EarlyStageIdentity) => void; requireAck: boolean }
  >();
  private earlyAckId: string | null = null;
  private earlyAckWaiters: Array<() => void> = [];
  private seq = 0;

  private releaseEarlyAckGate(id?: string): void {
    if (id !== undefined && this.earlyAckId !== id) {
      return;
    }
    this.earlyAckId = null;
    const waiters = this.earlyAckWaiters;
    this.earlyAckWaiters = [];
    for (const wake of waiters) {
      wake();
    }
  }

  private async waitForEarlyAckGate(): Promise<void> {
    while (this.earlyAckId !== null) {
      await new Promise<void>((resolve) => {
        this.earlyAckWaiters.push(resolve);
      });
    }
  }
  private stderrTail = '';
  private idleTimer: NodeJS.Timeout | null = null;
  private readonly idleTimeoutMs = 5_000;
  private readonly pinnedStageIds = new Set<string>();

  hasRunningChild(): boolean {
    return Boolean(this.child && !this.child.killed && this.child.exitCode === null);
  }

  trackStagePin(pinId: string): void {
    if (pinId) {
      this.pinnedStageIds.add(pinId);
      this.clearIdleTimer();
    }
  }

  untrackStagePin(pinId: string): void {
    if (pinId) {
      this.pinnedStageIds.delete(pinId);
      if (
        this.pending.size === 0 &&
        this.abandonedHandlers.size === 0 &&
        this.pinnedStageIds.size === 0 &&
        this.hasRunningChild()
      ) {
        this.resetIdleTimer();
      }
    }
  }

  private refWorker(): void {
    const child = this.child;
    if (!child) {
      return;
    }
    try {
      child.ref();
    } catch {
      // ignore
    }
    const stdinRef = child.stdin as unknown as { ref?: () => void };
    const stdoutRef = child.stdout as unknown as { ref?: () => void };
    const stderrRef = child.stderr as unknown as { ref?: () => void };
    stdinRef.ref?.();
    stdoutRef.ref?.();
    stderrRef.ref?.();
  }

  private unrefWorker(): void {
    if (this.startPromise || this.pending.size > 0 || this.abandonedHandlers.size > 0) {
      return;
    }
    const child = this.child;
    if (!child) {
      return;
    }
    try {
      child.unref();
    } catch {
      // ignore
    }
    const stdinUnref = child.stdin as unknown as { unref?: () => void };
    const stdoutUnref = child.stdout as unknown as { unref?: () => void };
    const stderrUnref = child.stderr as unknown as { unref?: () => void };
    stdinUnref.unref?.();
    stdoutUnref.unref?.();
    stderrUnref.unref?.();
  }

  private resetIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
    }
    this.idleTimer = setTimeout(() => {
      if (
        this.pending.size === 0 &&
        this.abandonedHandlers.size === 0 &&
        this.pinnedStageIds.size === 0
      ) {
        this.dispose();
      }
    }, this.idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private async ensureStarted(): Promise<void> {
    if (process.platform !== 'win32') {
      throw unsupported('Win32HandleGuard 仅适用于 Windows 平台');
    }
    if (this.child && !this.child.killed && this.child.exitCode === null) {
      if (this.startPromise) {
        await this.startPromise;
      }
      return;
    }

    this.refWorker();

    this.stderrTail = '';
    const child = spawn(
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', '-'],
      {
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
        env: buildMinimalPowerShellEnv(),
      },
    );

    this.child = child;
    child.stderr.on('data', (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(-2000);
    });

    this.startPromise = new Promise<void>((resolveReady, rejectReady) => {
      let readySettled = false;
      const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });

      rl.on('line', (line: string) => {
        if (line.startsWith(EARLY_EVENT_PREFIX)) {
          const evJson = line.slice(EARLY_EVENT_PREFIX.length);
          let parsedEv: {
            id?: unknown;
            stagedDev?: unknown;
            stagedIno?: unknown;
            nonceDirDev?: unknown;
            nonceDirIno?: unknown;
          };
          try {
            parsedEv = JSON.parse(evJson) as typeof parsedEv;
          } catch {
            return;
          }
          if (
            typeof parsedEv.id === 'string' &&
            typeof parsedEv.stagedDev === 'string' &&
            parsedEv.stagedDev.length > 0 &&
            typeof parsedEv.stagedIno === 'string' &&
            parsedEv.stagedIno.length > 0 &&
            typeof parsedEv.nonceDirDev === 'string' &&
            parsedEv.nonceDirDev.length > 0 &&
            typeof parsedEv.nonceDirIno === 'string' &&
            parsedEv.nonceDirIno.length > 0
          ) {
            const earlyEntry = this.earlyHandlers.get(parsedEv.id);
            if (earlyEntry) {
              let ackOk = false;
              try {
                earlyEntry.handler({
                  stagedDev: parsedEv.stagedDev,
                  stagedIno: parsedEv.stagedIno,
                  nonceDirDev: parsedEv.nonceDirDev,
                  nonceDirIno: parsedEv.nonceDirIno,
                });
                ackOk = true;
              } catch {
                ackOk = false;
              } finally {
                if (earlyEntry.requireAck) {
                  if (this.child === child && child.exitCode === null) {
                    try {
                      child.stdin.write(
                        `${EARLY_ACK_PREFIX}:${parsedEv.id}:${ackOk ? 'OK' : 'FAIL'}\n`,
                        'utf8',
                      );
                    } catch {
                      // ignore write failure when worker exits
                    }
                  }
                  this.releaseEarlyAckGate(parsedEv.id);
                }
              }
            }
          }
          return;
        }
        if (!line.startsWith(RESPONSE_PREFIX)) {
          return;
        }
        const jsonStr = line.slice(RESPONSE_PREFIX.length);
        let parsed: WorkerRawResponse;
        try {
          parsed = JSON.parse(jsonStr) as WorkerRawResponse;
        } catch {
          return;
        }
        if (parsed.id === '__ready__') {
          if (!readySettled) {
            readySettled = true;
            resolveReady();
          }
          return;
        }
        const waiter = this.pending.get(parsed.id);
        if (waiter) {
          this.pending.delete(parsed.id);
          this.earlyHandlers.delete(parsed.id);
          this.releaseEarlyAckGate(parsed.id);
          waiter.resolve(parsed);
          return;
        }
        const lateEntry = this.abandonedHandlers.get(parsed.id);
        if (lateEntry) {
          this.abandonedHandlers.delete(parsed.id);
          this.earlyHandlers.delete(parsed.id);
          this.releaseEarlyAckGate(parsed.id);
          void lateEntry.handle(parsed).finally(() => {
            if (
              this.pending.size === 0 &&
              this.abandonedHandlers.size === 0 &&
              this.pinnedStageIds.size === 0 &&
              this.hasRunningChild()
            ) {
              this.resetIdleTimer();
            }
            this.unrefWorker();
          });
        }
      });

      child.once('error', (err) => {
        const error = unsupported(
          'Windows 原生句柄守护进程启动失败（拒绝静默降级为无锁写入）',
          err.message,
        );
        if (!readySettled) {
          readySettled = true;
          rejectReady(error);
        }
        for (const [, waiter] of this.pending) {
          waiter.reject(error);
        }
        this.pending.clear();
        for (const [, lateEntry] of this.abandonedHandlers) {
          lateEntry.settle();
        }
        this.abandonedHandlers.clear();
        this.earlyHandlers.clear();
        this.releaseEarlyAckGate();
        this.child = null;
      });

      child.once('exit', (code) => {
        const error = makeInternalError(
          `Windows 原生句柄守护进程意外退出（code=${String(code)}）`,
          this.stderrTail || undefined,
        );
        if (!readySettled) {
          readySettled = true;
          rejectReady(error);
        }
        for (const [, waiter] of this.pending) {
          waiter.reject(error);
        }
        this.pending.clear();
        for (const [, lateEntry] of this.abandonedHandlers) {
          lateEntry.settle();
        }
        this.abandonedHandlers.clear();
        this.earlyHandlers.clear();
        this.releaseEarlyAckGate();
        this.pinnedStageIds.clear();
        if (this.child === child) {
          this.child = null;
        }
      });

      const encodedBootstrap = Buffer.from(PS_WORKER_BOOTSTRAP, 'utf8').toString('base64');
      child.stdin.write(
        `Invoke-Expression ([System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${encodedBootstrap}')))\n`,
      );
    });

    try {
      await this.startPromise;
    } finally {
      this.startPromise = null;
      this.unrefWorker();
    }
  }

  async send(
    payload: Record<string, unknown>,
    options?: {
      timeoutMs?: number;
      signal?: AbortSignal;
      onEarlyEvent?: (ev: Win32EarlyStageIdentity) => void;
      requireEarlyAck?: boolean;
      onLateResponse?: (res: WorkerRawResponse) => void | Promise<void>;
      onLatePending?: (lateDone: Promise<void>) => void;
    },
  ): Promise<WorkerRawResponse> {
    const timeoutMs = options?.timeoutMs ?? 20_000;
    const signal = options?.signal;
    if (signal?.aborted) {
      throw makeAbortedError('Win32 句柄读取已被取消（放弃等待结果）');
    }
    const onEarlyEvent = options?.onEarlyEvent;
    const requireEarlyAck = Boolean(onEarlyEvent && options?.requireEarlyAck);
    const onLateResponse = options?.onLateResponse;
    const onLatePending = options?.onLatePending;
    let timeoutLateDone: Promise<void> | null = null;
    this.refWorker();

    const run = async (): Promise<WorkerRawResponse> => {
      await this.waitForEarlyAckGate();
      await this.ensureStarted();
      const child = this.child;
      if (!child || child.exitCode !== null) {
        throw makeInternalError('Win32 句柄守护进程不可用');
      }
      this.refWorker();
      const id = `w32_${++this.seq}`;
      const line = `${JSON.stringify({ id, ...payload })}\n`;

      return await new Promise<WorkerRawResponse>((resolve, reject) => {
        if (onEarlyEvent) {
          this.earlyHandlers.set(id, { handler: onEarlyEvent, requireAck: requireEarlyAck });
          if (requireEarlyAck) {
            this.earlyAckId = id;
          }
        }
        const timer = setTimeout(() => {
          this.pending.delete(id);
          if (onLateResponse) {
            let finishLate!: () => void;
            const lateDone = new Promise<void>((r) => {
              finishLate = r;
            });
            timeoutLateDone = lateDone;
            this.abandonedHandlers.set(id, {
              handle: async (lateRes) => {
                try {
                  await onLateResponse(lateRes);
                } catch {
                  // ignore late handler errors
                } finally {
                  finishLate();
                }
              },
              settle: finishLate,
            });
            try {
              onLatePending?.(lateDone);
            } catch {
              // ignore callback registration errors
            }
          } else {
            this.earlyHandlers.delete(id);
            this.releaseEarlyAckGate(id);
          }
          this.unrefWorker();
          reject(makeInternalError(`Win32 句柄操作超时（>${timeoutMs}ms）`));
        }, timeoutMs);
        timer.unref?.();

        this.pending.set(id, {
          resolve: (res) => {
            clearTimeout(timer);
            this.pending.delete(id);
            this.earlyHandlers.delete(id);
            this.releaseEarlyAckGate(id);
            this.unrefWorker();
            this.resetIdleTimer();
            resolve(res);
          },
          reject: (err) => {
            clearTimeout(timer);
            this.pending.delete(id);
            this.earlyHandlers.delete(id);
            this.releaseEarlyAckGate(id);
            this.unrefWorker();
            this.resetIdleTimer();
            reject(err);
          },
        });

        this.clearIdleTimer();
        child.stdin.write(line, 'utf8');
      });
    };

    const next = this.queue.then(run, run);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    try {
      if (!signal) {
        return await next;
      }
      return await new Promise<WorkerRawResponse>((resolve, reject) => {
        let callerAbandoned = false;
        let finishAbortLate: (() => void) | null = null;
        const onAbort = (): void => {
          callerAbandoned = true;
          if (onLateResponse) {
            let resolveAbort!: () => void;
            const abortLateDone = new Promise<void>((r) => {
              resolveAbort = r;
            });
            finishAbortLate = resolveAbort;
            try {
              onLatePending?.(abortLateDone);
            } catch {
              // ignore callback registration errors
            }
          }
          reject(makeAbortedError('Win32 句柄读取已被取消（放弃等待结果）'));
        };
        if (signal.aborted) {
          onAbort();
        } else {
          signal.addEventListener('abort', onAbort, { once: true });
        }
        next.then(
          (res) => {
            signal.removeEventListener('abort', onAbort);
            if (callerAbandoned) {
              if (onLateResponse) {
                void Promise.resolve(onLateResponse(res))
                  .catch(() => undefined)
                  .finally(() => {
                    finishAbortLate?.();
                  });
              } else {
                finishAbortLate?.();
              }
              return;
            }
            resolve(res);
          },
          (err) => {
            signal.removeEventListener('abort', onAbort);
            if (callerAbandoned) {
              if (timeoutLateDone) {
                void timeoutLateDone.finally(() => {
                  finishAbortLate?.();
                });
              } else {
                finishAbortLate?.();
              }
              return;
            }
            reject(err);
          },
        );
      });
    } finally {
      this.unrefWorker();
    }
  }

  dispose(): void {
    this.clearIdleTimer();
    const child = this.child;
    this.child = null;
    this.startPromise = null;
    this.pinnedStageIds.clear();
    for (const [, lateEntry] of this.abandonedHandlers) {
      lateEntry.settle();
    }
    this.abandonedHandlers.clear();
    this.earlyHandlers.clear();
    this.releaseEarlyAckGate();
    for (const [, waiter] of this.pending) {
      waiter.reject(makeInternalError('Win32 句柄守护进程已关闭'));
    }
    this.pending.clear();
    if (child && child.exitCode === null) {
      try {
        child.stdin.write(`${JSON.stringify({ id: 'quit', op: 'quit' })}\n`);
        child.stdin.end();
      } catch {
        // ignore
      }
      try {
        child.kill();
      } catch {
        // ignore
      }
    }
  }
}

const defaultWorker = new Win32WorkerClient();
process.once('beforeExit', () => {
  defaultWorker.dispose();
});
process.once('exit', () => {
  defaultWorker.dispose();
});

export function disposeWin32HandleWorker(): void {
  defaultWorker.dispose();
}

function splitForWin32Lock(
  targetCanonical: string,
  workspaceRootReal: string,
  isCrossWorkspace: boolean,
): { rootCanonical: string; relSegments: string[] } {
  if (!isCrossWorkspace) {
    const rel = path.relative(workspaceRootReal, targetCanonical);
    const segs = rel.split(/[\\/]+/).filter(Boolean);
    if (segs.length === 0) {
      throw validationError(`目标路径不能是工作区根目录自身：${targetCanonical}`);
    }
    return { rootCanonical: workspaceRootReal, relSegments: segs };
  }
  const parsed = path.parse(targetCanonical);
  const rootCanonical = parsed.root;
  const rel = targetCanonical.slice(rootCanonical.length);
  const segs = rel.split(/[\\/]+/).filter(Boolean);
  if (segs.length === 0) {
    throw validationError(`目标路径不能是磁盘根目录自身：${targetCanonical}`);
  }
  return { rootCanonical, relSegments: segs };
}

function throwMappedWin32Error(res: WorkerRawResponse): never {
  const msg = res.message ?? 'Win32 原生句柄校验失败';
  if (res.partialWrite) {
    throw new CoreError('INTERNAL_ERROR', `文件写入发生部分写入失败（未作假原子替换声明）：${msg}`, {
      detail: 'partial_write',
      displayMessage: () => t('errors.coreTools.win32PartialWrite', { diagnostic: msg }),
    });
  }
  switch (res.code) {
    case 'APPROVAL_MISMATCH':
      if (msg.startsWith('BEFORE_HASH_MISMATCH:')) {
        throw new CoreError('APPROVAL_MISMATCH', msg, {
          recoverable: true,
          displayMessage: () => t('errors.coreTools.win32SaveConflict', { diagnostic: msg }),
        });
      }
      throw approvalMismatch(msg);
    case 'UNSUPPORTED':
      throw unsupported(msg);
    case 'VALIDATION_ERROR':
      throw validationError(msg);
    default:
      throw makeInternalError(msg);
  }
}

export async function win32LockedReadFile(options: {
  targetCanonical: string;
  workspaceRootReal: string;
  isCrossWorkspace: boolean;
  maxBytes: number;
  signal?: AbortSignal;
}): Promise<Win32ReadResponse> {
  const { rootCanonical, relSegments } = splitForWin32Lock(
    options.targetCanonical,
    options.workspaceRootReal,
    options.isCrossWorkspace,
  );
  const res = await defaultWorker.send(
    {
      op: 'read',
      rootCanonical,
      relSegments,
      maxBytes: options.maxBytes,
    },
    { signal: options.signal },
  );
  if (!res.ok) {
    throwMappedWin32Error(res);
  }
  return {
    ok: true,
    finalPath: res.finalPath ?? options.targetCanonical,
    sizeBytes: res.sizeBytes ?? 0,
    truncated: Boolean(res.truncated),
    sha256: res.sha256 ?? '',
    hashScope: res.hashScope === 'prefix' ? 'prefix' : 'whole',
    buffer: Buffer.from(res.contentBase64 ?? '', 'base64'),
  };
}

export async function win32LockedHashFile(options: {
  targetCanonical: string;
  workspaceRootReal: string;
  isCrossWorkspace: boolean;
  maxHashBytes: number;
  signal?: AbortSignal;
}): Promise<Win32HashResponse> {
  const { rootCanonical, relSegments } = splitForWin32Lock(
    options.targetCanonical,
    options.workspaceRootReal,
    options.isCrossWorkspace,
  );
  const res = await defaultWorker.send(
    {
      op: 'hash',
      rootCanonical,
      relSegments,
      maxHashBytes: options.maxHashBytes,
    },
    { signal: options.signal },
  );
  if (!res.ok) {
    throwMappedWin32Error(res);
  }
  return {
    ok: true,
    finalPath: res.finalPath ?? options.targetCanonical,
    sizeBytes: res.sizeBytes ?? 0,
    sha256: res.sha256 ?? '',
  };
}

export async function win32LockedWriteExistingFile(options: {
  targetCanonical: string;
  workspaceRootReal: string;
  isCrossWorkspace: boolean;
  expectedBeforeHash: string;
  content: Buffer;
  holdLockMs?: number;
  maxHashBytes?: number;
  signal?: AbortSignal;
}): Promise<Win32WriteResponse> {
  if (options.signal?.aborted) {
    throw makeAbortedError('写操作在发送前已被取消：磁盘未做任何改动');
  }
  const { rootCanonical, relSegments } = splitForWin32Lock(
    options.targetCanonical,
    options.workspaceRootReal,
    options.isCrossWorkspace,
  );
  const res = await defaultWorker.send({
    op: 'writeExisting',
    rootCanonical,
    relSegments,
    expectedBeforeHash: options.expectedBeforeHash,
    contentBase64: options.content.toString('base64'),
    holdLockMs: options.holdLockMs ?? 0,
    maxHashBytes: options.maxHashBytes ?? -1,
  });
  if (!res.ok) {
    throwMappedWin32Error(res);
  }
  return {
    ok: true,
    operation: 'modify',
    finalPath: res.finalPath ?? options.targetCanonical,
    beforeHash: res.beforeHash ?? options.expectedBeforeHash,
    afterHash: res.afterHash ?? '',
    bytesWritten: res.bytesWritten ?? options.content.length,
    lockVerified: true,
    partialWrite: false,
  };
}

export async function win32LockedCreateNewFile(options: {
  targetCanonical: string;
  workspaceRootReal: string;
  isCrossWorkspace: boolean;
  allowCreateDirs: boolean;
  content: Buffer;
  signal?: AbortSignal;
}): Promise<Win32WriteResponse> {
  if (options.signal?.aborted) {
    throw makeAbortedError('写操作在发送前已被取消：磁盘未做任何改动');
  }
  const { rootCanonical, relSegments } = splitForWin32Lock(
    options.targetCanonical,
    options.workspaceRootReal,
    options.isCrossWorkspace,
  );
  const res = await defaultWorker.send({
    op: 'createNew',
    rootCanonical,
    relSegments,
    allowCreateDirs: options.allowCreateDirs,
    contentBase64: options.content.toString('base64'),
  });
  if (!res.ok) {
    throwMappedWin32Error(res);
  }
  return {
    ok: true,
    operation: 'create',
    finalPath: res.finalPath ?? options.targetCanonical,
    beforeHash: null,
    afterHash: res.afterHash ?? '',
    bytesWritten: res.bytesWritten ?? options.content.length,
    lockVerified: true,
    partialWrite: false,
  };
}

export async function win32LockedStageFile(options: {
  targetCanonical: string;
  workspaceRootReal: string;
  isCrossWorkspace: boolean;
  destRootCanonical: string;
  destRootDev: string;
  destRootIno: string;
  destRelSegments: readonly [string, string];
  maxBytes: number;
  pinId?: string;
  timeoutMs?: number;
  holdCopyMs?: number;
  signal?: AbortSignal;
  onEarlyStageIdentity?: (identity: Win32EarlyStageIdentity) => void;
  onLateStagePending?: (lateDone: Promise<void>) => void;
  onLateStageComplete?: (late: Win32StageCopyResponse) => void | Promise<void>;
  onLateStageFailed?: () => void | Promise<void>;
}): Promise<Win32StageCopyResponse> {
  if (options.signal?.aborted) {
    throw makeAbortedError('Win32 拖出文件暂存已被取消');
  }
  if (
    options.destRelSegments.length !== 2 ||
    options.destRelSegments.some((seg) => !seg || seg === '.' || seg === '..' || /[\\/]/.test(seg))
  ) {
    throw validationError('拖出暂存目标段名非法');
  }
  const { rootCanonical, relSegments } = splitForWin32Lock(
    options.targetCanonical,
    options.workspaceRootReal,
    options.isCrossWorkspace,
  );
  const pinId = options.pinId ?? '';
  let lateHandled = false;
  const handleLateStage = async (lateRes: WorkerRawResponse): Promise<void> => {
    if (lateHandled) return;
    lateHandled = true;
    if (
      lateRes.ok &&
      lateRes.stagedPath &&
      lateRes.stagedDev &&
      lateRes.stagedIno &&
      lateRes.nonceDirDev &&
      lateRes.nonceDirIno
    ) {
      const lateObj: Win32StageCopyResponse = {
        ok: true,
        finalPath: lateRes.finalPath ?? options.targetCanonical,
        stagedPath: lateRes.stagedPath,
        sizeBytes: lateRes.sizeBytes ?? 0,
        stagedDev: lateRes.stagedDev,
        stagedIno: lateRes.stagedIno,
        nonceDirDev: lateRes.nonceDirDev,
        nonceDirIno: lateRes.nonceDirIno,
      };
      if (options.onLateStageComplete) {
        await Promise.resolve(options.onLateStageComplete(lateObj)).catch(() => undefined);
      } else {
        await win32ReleaseStagedFilePin(pinId)
          .then(() =>
            win32CleanStagedNonceDir(
              options.destRootCanonical,
              options.destRelSegments[0],
              options.destRootDev,
              options.destRootIno,
              {
                fileName: options.destRelSegments[1],
                dev: lateObj.stagedDev,
                ino: lateObj.stagedIno,
                dirDev: lateObj.nonceDirDev,
                dirIno: lateObj.nonceDirIno,
              },
            ),
          )
          .catch(() => undefined);
      }
    } else {
      if (pinId && defaultWorker.hasRunningChild()) {
        await win32ReleaseStagedFilePin(pinId).catch(() => undefined);
      }
      if (options.onLateStageFailed) {
        await Promise.resolve(options.onLateStageFailed()).catch(() => undefined);
      }
    }
  };
  let res: WorkerRawResponse;
  try {
    res = await defaultWorker.send(
      {
        op: 'stageCopy',
        rootCanonical,
        relSegments,
        destRootCanonical: options.destRootCanonical,
        destRootDev: options.destRootDev,
        destRootIno: options.destRootIno,
        destRelSegments: [...options.destRelSegments],
        maxBytes: options.maxBytes,
        pinId,
        holdCopyMs: options.holdCopyMs ?? 0,
        requireEarlyAck: Boolean(options.onEarlyStageIdentity),
      },
      {
        timeoutMs: options.timeoutMs,
        signal: options.signal,
        onEarlyEvent: options.onEarlyStageIdentity,
        requireEarlyAck: Boolean(options.onEarlyStageIdentity),
        onLatePending: options.onLateStagePending,
        onLateResponse: handleLateStage,
      },
    );
  } catch (err) {
    if (pinId && defaultWorker.hasRunningChild()) {
      void defaultWorker.send({ op: 'releaseStagePin', pinId }).catch(() => undefined);
    }
    throw err;
  }
  if (!res.ok) {
    throwMappedWin32Error(res);
  }
  if (
    !res.stagedPath ||
    !res.stagedDev ||
    !res.stagedIno ||
    !res.nonceDirDev ||
    !res.nonceDirIno
  ) {
    throw makeInternalError('Win32 拖出暂存未返回目标路径与文件及目录身份');
  }
  if (pinId) {
    defaultWorker.trackStagePin(pinId);
  }
  return {
    ok: true,
    finalPath: res.finalPath ?? options.targetCanonical,
    stagedPath: res.stagedPath,
    sizeBytes: res.sizeBytes ?? 0,
    stagedDev: res.stagedDev,
    stagedIno: res.stagedIno,
    nonceDirDev: res.nonceDirDev,
    nonceDirIno: res.nonceDirIno,
  };
}

export async function win32ReleaseStagedFilePin(pinId: string): Promise<void> {
  if (!pinId) return;
  defaultWorker.untrackStagePin(pinId);
  if (process.platform !== 'win32' || !defaultWorker.hasRunningChild()) {
    return;
  }
  try {
    await defaultWorker.send({ op: 'releaseStagePin', pinId });
  } catch {
    // 守护进程已退出时内核自动释放所有驻留句柄
  }
}

export interface Win32CleanNonceResult {
  cleaned: boolean;
  retryable: boolean;
  reason?: string;
}

const PERMANENT_CLEAN_REASON_CODES = new Set<string>([
  'UNC_FINAL_PATH_NOT_ALLOWED',
  'ROOT_REPARSE_POINT',
  'ROOT_NOT_DIRECTORY',
  'ROOT_FINAL_PATH_MISMATCH',
  'SYMLINK_OR_JUNCTION_DETECTED',
  'NON_DIRECTORY_ANCESTOR',
  'ANCESTOR_ESCAPED_ROOT',
  'ALIAS_OR_REPARSE_MISMATCH',
  'NONCE_DIR_NOT_PLAIN_DIR',
  'DIR_DELETE_IDENTITY_MISMATCH',
  'DIR_DELETE_PATH_MISMATCH',
  'NON_PLAIN_STAGE_FILE',
  'STAGE_DELETE_IDENTITY_MISMATCH',
  'CLEAN_CHILD_PATH_MISMATCH',
  'INVALID_CLEAN_ROOT',
  'MISSING_NONCE_DIR_IDENTITY',
  'INVALID_STAGE_FILE_NAME',
  'MISSING_STAGE_FILE_IDENTITY',
  'NONCE_DIR_ALIAS_MISMATCH',
  'MISSING_CLEAN_ROOT_IDENTITY',
  'CLEAN_ROOT_IDENTITY_MISMATCH',
  'NONCE_DIR_IDENTITY_MISMATCH',
  'STAGE_FILE_IDENTITY_MISMATCH',
  'MISSING_LOCKED_CLEAN_ROOT',
  'INVALID_NONCE_SEGMENT',
  'CLEAN_ROOT_MISMATCH',
]);

export async function win32CleanStagedNonceDir(
  rootCanonical: string,
  nonceSeg: string,
  expectedRootDev: string,
  expectedRootIno: string,
  expectedFile: { fileName: string; dev: string; ino: string; dirDev: string; dirIno: string },
): Promise<Win32CleanNonceResult> {
  if (process.platform !== 'win32') {
    return { cleaned: true, retryable: false };
  }
  try {
    const res = await defaultWorker.send({
      op: 'cleanStageNonce',
      rootCanonical,
      nonceSeg,
      expectedRootDev,
      expectedRootIno,
      expectedDirDev: expectedFile.dirDev,
      expectedDirIno: expectedFile.dirIno,
      expectedFileName: expectedFile.fileName,
      expectedFileDev: expectedFile.dev,
      expectedFileIno: expectedFile.ino,
    });
    if (res.ok && res.removed === true) {
      return { cleaned: true, retryable: false };
    }
    if (res.ok) {
      return { cleaned: false, retryable: true, reason: 'NONCE_DIR_NOT_REMOVED' };
    }
    const msg = res.message ?? 'WIN32_CLEAN_FAILED';
    const reasonCode = typeof res.reasonCode === 'string' ? res.reasonCode : '';
    const permanent = reasonCode.length > 0 && PERMANENT_CLEAN_REASON_CODES.has(reasonCode);
    return {
      cleaned: false,
      retryable: !permanent,
      reason: reasonCode || msg,
    };
  } catch (err) {
    return {
      cleaned: false,
      retryable: true,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}
