# Jiushililu Uninstall Cleanup Guard (S08 + S09)
# Strict v3 .appdata-marker empirical ownership verification (ownedSubdirs +
# ownedFiles intersection), Win32 handle-bound directory identity binding
# (check -> clean), full-ancestor and nested ReparsePoint rejection, and
# handle-verified non-recursive bottom-up cleanup (pure Win32 handle disposition).
param(
  [ValidateSet('check', 'clean')]
  [string]$Mode = $(if ($env:JSLL_UNINST_MODE) { $env:JSLL_UNINST_MODE } else { 'check' }),
  [string]$TargetDir = $env:JSLL_UNINST_DIR,
  [string]$ExpectedId = $env:JSLL_UNINST_EXPECTED_ID,
  [string]$SnapshotFile = $env:JSLL_UNINST_SNAPSHOT_FILE
)

$ErrorActionPreference = 'Stop'

$EXPECTED_APP_ID = 'com.jiushililu.desktop'
$ALLOWED_SUBDIRS = @(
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
  '.runtime-writer-leases'
)
$ALLOWED_ROOT_FILES = @(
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
  'window-state.json'
)

$Win32GuardSource = @'
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

public sealed class JsllWin32Identity
{
  public bool Exists;
  public bool Opened;
  public bool IsDirectory;
  public bool IsReparsePoint;
  public string IdentityKey;
  public string FinalPath;
  public int Win32Error;
}

public sealed class JsllPinnedHandle : IDisposable
{
  private SafeFileHandle _handle;
  public bool Exists;
  public bool Opened;
  public bool Pinned;
  public bool IsDirectory;
  public bool IsReparsePoint;
  public uint FileAttributes;
  public string IdentityKey;
  public string FinalPath;
  public int Win32Error;
  public string RejectReason;

  public JsllPinnedHandle()
  {
    IdentityKey = string.Empty;
    FinalPath = string.Empty;
    RejectReason = string.Empty;
  }

  public SafeFileHandle Handle
  {
    get { return _handle; }
  }

  public bool HasLiveHandle
  {
    get { return _handle != null && !_handle.IsInvalid && !_handle.IsClosed; }
  }

  internal void AttachHandle(SafeFileHandle handle)
  {
    _handle = handle;
  }

  public void Dispose()
  {
    if (_handle != null)
    {
      _handle.Dispose();
      _handle = null;
    }
  }
}

public sealed class JsllPinnedFileReadResult
{
  public bool Exists;
  public bool Opened;
  public bool Ok;
  public bool IsDirectory;
  public bool IsReparsePoint;
  public string IdentityKey;
  public string FinalPath;
  public string Content;
  public string Error;
  public int Win32Error;

  public JsllPinnedFileReadResult()
  {
    IdentityKey = string.Empty;
    FinalPath = string.Empty;
    Content = string.Empty;
    Error = string.Empty;
  }
}

public static class JsllWin32Guard
{
  private const uint FILE_READ_DATA = 0x00000001u;
  private const uint FILE_READ_ATTRIBUTES = 0x00000080u;
  private const uint FILE_WRITE_ATTRIBUTES = 0x00000100u;
  private const uint DELETE = 0x00010000u;
  private const uint SYNCHRONIZE = 0x00100000u;
  private const uint FILE_SHARE_READ = 0x00000001u;
  private const uint FILE_SHARE_WRITE = 0x00000002u;
  private const uint FILE_SHARE_ALL = 0x00000007u;
  private const uint OPEN_EXISTING = 3u;
  private const uint FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000u;
  private const uint FILE_FLAG_BACKUP_SEMANTICS = 0x02000000u;
  private const uint OPEN_FLAGS = FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT;
  private const uint ATTR_READONLY = 0x00000001u;
  private const uint ATTR_DIRECTORY = 0x00000010u;
  private const uint ATTR_NORMAL = 0x00000080u;
  private const uint ATTR_REPARSE_POINT = 0x00000400u;
  private const int ERROR_FILE_NOT_FOUND = 2;
  private const int ERROR_PATH_NOT_FOUND = 3;
  private const int ERROR_ACCESS_DENIED = 5;
  private const int ERROR_DIR_NOT_EMPTY = 145;
  private const int MAX_MARKER_BYTES = 4 * 1024 * 1024;
  private const uint MOVEFILE_REPLACE_EXISTING = 0x00000001u;
  private const uint MOVEFILE_WRITE_THROUGH = 0x00000008u;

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

  [DllImport("kernel32.dll", EntryPoint = "MoveFileExW", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool MoveFileExW(
    string lpExistingFileName,
    string lpNewFileName,
    uint dwFlags
  );

  private static string ToExtendedPath(string path)
  {
    if (string.IsNullOrEmpty(path)) return path;
    if (path.StartsWith("\\\\?\\", StringComparison.Ordinal)) return path;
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
    if (p.Length >= 6 && p.StartsWith("\\\\?\\", StringComparison.Ordinal) && char.IsLetter(p[4]) && p[5] == ':')
    {
      p = p.Substring(4);
    }
    if (p.Length > 3)
    {
      p = p.TrimEnd('\\');
    }
    return p;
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

  private static string FormatIdentityKey(BY_HANDLE_FILE_INFORMATION info)
  {
    return string.Format(
      "{0:X8}-{1:X8}-{2:X8}",
      info.VolumeSerialNumber,
      info.FileIndexHigh,
      info.FileIndexLow
    );
  }

  public static bool IsUnderRootFinalPath(string childFinalPath, string rootFinalPath)
  {
    if (string.IsNullOrEmpty(childFinalPath) || string.IsNullOrEmpty(rootFinalPath)) return false;
    string rootNorm = NormalizeFinalPath(rootFinalPath);
    string childNorm = NormalizeFinalPath(childFinalPath);
    string prefix = rootNorm.EndsWith("\\", StringComparison.Ordinal) ? rootNorm : (rootNorm + "\\");
    return childNorm.StartsWith(prefix, StringComparison.OrdinalIgnoreCase);
  }

  public static bool IsDirectChildFinalPath(string childFinalPath, string parentFinalPath)
  {
    if (!IsUnderRootFinalPath(childFinalPath, parentFinalPath)) return false;
    string parentNorm = NormalizeFinalPath(parentFinalPath);
    string childNorm = NormalizeFinalPath(childFinalPath);
    string childParent = Path.GetDirectoryName(childNorm);
    if (string.IsNullOrEmpty(childParent)) return false;
    return string.Equals(NormalizeFinalPath(childParent), parentNorm, StringComparison.OrdinalIgnoreCase);
  }

  public static JsllWin32Identity GetIdentity(string path)
  {
    JsllWin32Identity result = new JsllWin32Identity();
    result.IdentityKey = string.Empty;
    result.FinalPath = string.Empty;
    SafeFileHandle handle = CreateFileW(
      ToExtendedPath(path),
      FILE_READ_ATTRIBUTES,
      FILE_SHARE_ALL,
      IntPtr.Zero,
      OPEN_EXISTING,
      OPEN_FLAGS,
      IntPtr.Zero
    );
    if (handle.IsInvalid)
    {
      int err = Marshal.GetLastWin32Error();
      result.Win32Error = err;
      result.Exists = (err != ERROR_FILE_NOT_FOUND && err != ERROR_PATH_NOT_FOUND);
      result.Opened = false;
      return result;
    }
    using (handle)
    {
      result.Exists = true;
      BY_HANDLE_FILE_INFORMATION info;
      if (!GetFileInformationByHandle(handle, out info))
      {
        result.Opened = false;
        result.Win32Error = Marshal.GetLastWin32Error();
        return result;
      }
      result.Opened = true;
      result.IsDirectory = (info.FileAttributes & ATTR_DIRECTORY) != 0u;
      result.IsReparsePoint = (info.FileAttributes & ATTR_REPARSE_POINT) != 0u;
      result.IdentityKey = FormatIdentityKey(info);
      result.FinalPath = ReadFinalPath(handle);
      return result;
    }
  }

  private static JsllPinnedHandle OpenPinnedInternal(string path, uint desiredAccess, uint flags, bool expectDirectory)
  {
    JsllPinnedHandle result = new JsllPinnedHandle();
    SafeFileHandle handle = CreateFileW(
      ToExtendedPath(path),
      desiredAccess,
      FILE_SHARE_READ | FILE_SHARE_WRITE,
      IntPtr.Zero,
      OPEN_EXISTING,
      flags,
      IntPtr.Zero
    );
    if (handle.IsInvalid)
    {
      int err = Marshal.GetLastWin32Error();
      result.Win32Error = err;
      result.Exists = (err != ERROR_FILE_NOT_FOUND && err != ERROR_PATH_NOT_FOUND);
      result.Opened = false;
      result.Pinned = false;
      result.RejectReason = result.Exists ? ("OPEN_FAILED:" + err) : "MISSING";
      return result;
    }
    try
    {
      result.Exists = true;
      BY_HANDLE_FILE_INFORMATION info;
      if (!GetFileInformationByHandle(handle, out info))
      {
        result.Opened = false;
        result.Win32Error = Marshal.GetLastWin32Error();
        result.RejectReason = "INFO_FAILED:" + result.Win32Error;
        return result;
      }
      result.Opened = true;
      result.FileAttributes = info.FileAttributes;
      result.IsDirectory = (info.FileAttributes & ATTR_DIRECTORY) != 0u;
      result.IsReparsePoint = (info.FileAttributes & ATTR_REPARSE_POINT) != 0u;
      result.IdentityKey = FormatIdentityKey(info);
      result.FinalPath = ReadFinalPath(handle);
      if (result.IsReparsePoint)
      {
        result.RejectReason = "REPARSE";
        return result;
      }
      if (result.IsDirectory != expectDirectory)
      {
        result.RejectReason = expectDirectory ? "NOT_DIRECTORY" : "IS_DIRECTORY";
        return result;
      }
      if (string.IsNullOrEmpty(result.IdentityKey) || string.IsNullOrEmpty(result.FinalPath))
      {
        result.RejectReason = "IDENTITY_UNAVAILABLE";
        return result;
      }
      result.AttachHandle(handle);
      result.Pinned = true;
      result.RejectReason = "OK";
      return result;
    }
    finally
    {
      if (!result.Pinned)
      {
        handle.Dispose();
      }
    }
  }

  public static JsllPinnedHandle OpenPinnedDirectory(string path)
  {
    return OpenPinnedInternal(
      path,
      FILE_READ_ATTRIBUTES | DELETE | SYNCHRONIZE,
      FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
      true
    );
  }

  public static JsllPinnedHandle OpenPinnedFile(string path)
  {
    return OpenPinnedInternal(
      path,
      DELETE | FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES,
      FILE_FLAG_OPEN_REPARSE_POINT,
      false
    );
  }

  public static JsllPinnedFileReadResult ReadPinnedTextFile(
    string path,
    string expectedParentFinalPath,
    string expectedRootFinalPath
  )
  {
    JsllPinnedFileReadResult result = new JsllPinnedFileReadResult();
    SafeFileHandle handle = CreateFileW(
      ToExtendedPath(path),
      FILE_READ_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE,
      FILE_SHARE_READ | FILE_SHARE_WRITE,
      IntPtr.Zero,
      OPEN_EXISTING,
      FILE_FLAG_OPEN_REPARSE_POINT,
      IntPtr.Zero
    );
    if (handle.IsInvalid)
    {
      int err = Marshal.GetLastWin32Error();
      result.Win32Error = err;
      result.Exists = (err != ERROR_FILE_NOT_FOUND && err != ERROR_PATH_NOT_FOUND);
      result.Opened = false;
      result.Error = result.Exists ? ("OPEN_FAILED:" + err) : "MISSING";
      return result;
    }
    using (handle)
    {
      result.Exists = true;
      BY_HANDLE_FILE_INFORMATION info;
      if (!GetFileInformationByHandle(handle, out info))
      {
        result.Opened = false;
        result.Win32Error = Marshal.GetLastWin32Error();
        result.Error = "INFO_FAILED:" + result.Win32Error;
        return result;
      }
      result.Opened = true;
      result.IsDirectory = (info.FileAttributes & ATTR_DIRECTORY) != 0u;
      result.IsReparsePoint = (info.FileAttributes & ATTR_REPARSE_POINT) != 0u;
      result.IdentityKey = FormatIdentityKey(info);
      result.FinalPath = ReadFinalPath(handle);
      if (result.IsDirectory)
      {
        result.Error = "IS_DIRECTORY";
        return result;
      }
      if (result.IsReparsePoint)
      {
        result.Error = "REPARSE";
        return result;
      }
      if (!IsDirectChildFinalPath(result.FinalPath, expectedParentFinalPath) ||
          !IsUnderRootFinalPath(result.FinalPath, expectedRootFinalPath))
      {
        result.Error = "PATH_ESCAPE";
        return result;
      }
      using (MemoryStream ms = new MemoryStream())
      {
        byte[] buffer = new byte[8192];
        uint bytesRead;
        while (ReadFile(handle, buffer, (uint)buffer.Length, out bytesRead, IntPtr.Zero) && bytesRead > 0u)
        {
          if (ms.Length + bytesRead > MAX_MARKER_BYTES)
          {
            result.Error = "FILE_TOO_LARGE";
            return result;
          }
          ms.Write(buffer, 0, (int)bytesRead);
        }
        byte[] rawBytes = ms.ToArray();
        int offset = 0;
        if (rawBytes.Length >= 3 && rawBytes[0] == 0xEF && rawBytes[1] == 0xBB && rawBytes[2] == 0xBF)
        {
          offset = 3;
        }
        result.Content = new UTF8Encoding(false, true).GetString(rawBytes, offset, rawBytes.Length - offset);
        result.Ok = true;
        return result;
      }
    }
  }

  private static string ReverifyPinnedHandle(
    JsllPinnedHandle pin,
    bool expectDirectory,
    string expectedIdentityKey,
    out string liveFinalPath
  )
  {
    liveFinalPath = string.Empty;
    if (pin == null || !pin.Pinned || !pin.HasLiveHandle)
    {
      return "INVALID_HANDLE";
    }
    BY_HANDLE_FILE_INFORMATION info;
    if (!GetFileInformationByHandle(pin.Handle, out info))
    {
      return "INFO_FAILED:" + Marshal.GetLastWin32Error();
    }
    if ((info.FileAttributes & ATTR_REPARSE_POINT) != 0u)
    {
      return "REPARSE";
    }
    bool isDir = (info.FileAttributes & ATTR_DIRECTORY) != 0u;
    if (isDir != expectDirectory)
    {
      return "TYPE_MISMATCH";
    }
    string liveId = FormatIdentityKey(info);
    if (!string.Equals(liveId, pin.IdentityKey, StringComparison.OrdinalIgnoreCase))
    {
      return "ID_MISMATCH";
    }
    if (!string.IsNullOrEmpty(expectedIdentityKey) &&
        !string.Equals(liveId, expectedIdentityKey, StringComparison.OrdinalIgnoreCase))
    {
      return "ID_MISMATCH";
    }
    liveFinalPath = ReadFinalPath(pin.Handle);
    if (string.IsNullOrEmpty(liveFinalPath))
    {
      return "FINALPATH_FAILED";
    }
    if (!string.Equals(liveFinalPath, pin.FinalPath, StringComparison.OrdinalIgnoreCase))
    {
      return "FINALPATH_CHANGED";
    }
    return "OK";
  }

  public static string DeleteByHandle(SafeFileHandle handle)
  {
    if (handle == null || handle.IsInvalid || handle.IsClosed)
    {
      return "INVALID_HANDLE";
    }
    BY_HANDLE_FILE_INFORMATION info;
    if (!GetFileInformationByHandle(handle, out info))
    {
      return "INFO_FAILED:" + Marshal.GetLastWin32Error();
    }
    if ((info.FileAttributes & ATTR_REPARSE_POINT) != 0u)
    {
      return "REPARSE";
    }
    bool isDir = (info.FileAttributes & ATTR_DIRECTORY) != 0u;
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
          return "CLEAR_RO_FAILED:" + roErr;
        }
      }
    }
    FILE_DISPOSITION_INFO disp = new FILE_DISPOSITION_INFO();
    disp.DeleteFile = true;
    uint dispSize = (uint)Marshal.SizeOf(typeof(FILE_DISPOSITION_INFO));
    if (!SetFileDispositionInfoByHandle(handle, 4, ref disp, dispSize))
    {
      int err = Marshal.GetLastWin32Error();
      if (err == ERROR_DIR_NOT_EMPTY) return "DIR_NOT_EMPTY";
      return "DELETE_FAILED:" + err;
    }
    return "DELETED";
  }

  public static string DeletePinnedChild(
    JsllPinnedHandle childPin,
    JsllPinnedHandle parentPin,
    JsllPinnedHandle rootPin,
    bool expectDirectory
  )
  {
    string rootFinal;
    string rootVerdict = ReverifyPinnedHandle(rootPin, true, string.Empty, out rootFinal);
    if (rootVerdict != "OK") return "ROOT_" + rootVerdict;

    string parentFinal;
    string parentVerdict = ReverifyPinnedHandle(parentPin, true, string.Empty, out parentFinal);
    if (parentVerdict != "OK") return "PARENT_" + parentVerdict;

    string childFinal;
    string childVerdict = ReverifyPinnedHandle(childPin, expectDirectory, string.Empty, out childFinal);
    if (childVerdict != "OK") return childVerdict;

    if (!IsDirectChildFinalPath(childFinal, parentFinal) || !IsUnderRootFinalPath(childFinal, rootFinal))
    {
      return "PATH_ESCAPE";
    }
    if (!object.ReferenceEquals(parentPin, rootPin) && !IsUnderRootFinalPath(parentFinal, rootFinal))
    {
      return "PATH_ESCAPE";
    }
    return DeleteByHandle(childPin.Handle);
  }

  public static string DeletePinnedRoot(JsllPinnedHandle rootPin, string expectedIdentityKey)
  {
    string rootFinal;
    string verdict = ReverifyPinnedHandle(rootPin, true, expectedIdentityKey, out rootFinal);
    if (verdict != "OK") return verdict;
    return DeleteByHandle(rootPin.Handle);
  }

  public static void WriteTextAtomically(string targetPath, string content)
  {
    string tmpPath = targetPath + ".tmp." + Guid.NewGuid().ToString("N").Substring(0, 8);
    try
    {
      File.WriteAllText(tmpPath, content, new UTF8Encoding(false));
      if (!MoveFileExW(ToExtendedPath(tmpPath), ToExtendedPath(targetPath), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH))
      {
        int err = Marshal.GetLastWin32Error();
        throw new IOException("MoveFileExW failed with Win32 error " + err);
      }
    }
    catch
    {
      try
      {
        using (JsllPinnedHandle tmpPin = OpenPinnedFile(tmpPath))
        {
          if (tmpPin.Exists && tmpPin.Pinned)
          {
            DeleteByHandle(tmpPin.Handle);
          }
        }
      }
      catch
      {
      }
      throw;
    }
  }
}
'@

if (-not ('JsllWin32Guard' -as [type])) {
  Add-Type -TypeDefinition $Win32GuardSource -ErrorAction Stop
}

function Test-ValidSingleSegment {
  param([object]$Value)
  if ($null -eq $Value -or -not ($Value -is [string])) { return $false }
  if ([string]::IsNullOrWhiteSpace($Value)) { return $false }
  if ($Value -eq '.' -or $Value -eq '..') { return $false }
  if ($Value.Contains('/') -or $Value.Contains([char]92) -or $Value.Contains(':')) { return $false }
  if ($Value.Contains('..')) { return $false }
  return $true
}

function Test-FinalPathUnderRoot {
  param(
    [string]$FinalPath,
    [string]$RootFinalPath
  )
  return [JsllWin32Guard]::IsUnderRootFinalPath($FinalPath, $RootFinalPath)
}

function Add-NormalizedPathVariants {
  param(
    [string]$RawPath,
    [System.Collections.Generic.List[string]]$OutList
  )
  if ([string]::IsNullOrWhiteSpace($RawPath)) {
    return
  }
  $v = $RawPath.Trim()
  if ($v.Length -ge 6 -and $v.StartsWith('\\?\', [System.StringComparison]::Ordinal) -and [char]::IsLetter($v[4]) -and $v[5] -eq ':') {
    $v = $v.Substring(4)
  }
  $vFull = [System.IO.Path]::GetFullPath($v)
  if ($vFull.Length -gt 3) {
    $vFull = $vFull.TrimEnd([char]92)
  }
  $null = $OutList.Add($vFull.ToLowerInvariant())
  $vId = [JsllWin32Guard]::GetIdentity($vFull)
  if ($vId.Exists -and $vId.Opened -and -not [string]::IsNullOrWhiteSpace($vId.FinalPath)) {
    $vf = $vId.FinalPath
    if ($vf.Length -ge 6 -and $vf.StartsWith('\\?\', [System.StringComparison]::Ordinal) -and [char]::IsLetter($vf[4]) -and $vf[5] -eq ':') {
      $vf = $vf.Substring(4)
    }
    if ($vf.Length -gt 3) {
      $vf = $vf.TrimEnd([char]92)
    }
    $vfLower = $vf.ToLowerInvariant()
    if (-not $OutList.Contains($vfLower)) {
      $null = $OutList.Add($vfLower)
    }
  }
}

function Test-ForbiddenTargetPath {
  param([string]$CandidatePath)
  if ([string]::IsNullOrWhiteSpace($CandidatePath)) {
    return 'REJECT:EMPTY_TARGET'
  }
  $p = $CandidatePath.Trim()
  if ($p.Length -ge 6 -and $p.StartsWith('\\?\', [System.StringComparison]::Ordinal) -and [char]::IsLetter($p[4]) -and $p[5] -eq ':') {
    $p = $p.Substring(4)
  }
  $sep = [string][char]92
  if ($p.StartsWith($sep + $sep, [System.StringComparison]::Ordinal)) {
    return 'REJECT:UNC_PATH'
  }
  if ($p -notmatch '^[A-Za-z]:[\\/]') {
    return 'REJECT:NON_DRIVE_ABSOLUTE_PATH'
  }
  $norm = [System.IO.Path]::GetFullPath($p)
  if ($norm.Length -gt 3) {
    $norm = $norm.TrimEnd([char]92)
  }
  if ($norm -notmatch '^[A-Za-z]:\\.+') {
    return 'REJECT:DRIVE_ROOT'
  }

  $pl = $norm.ToLowerInvariant()
  $sysVariants = New-Object System.Collections.Generic.List[string]
  foreach ($raw in @($env:WINDIR, $env:SystemRoot, $env:ProgramFiles, ${env:ProgramFiles(x86)})) {
    Add-NormalizedPathVariants -RawPath $raw -OutList $sysVariants
  }
  foreach ($s in $sysVariants) {
    if ($pl -eq $s -or $s.StartsWith($pl + $sep) -or $pl.StartsWith($s + $sep)) {
      return "REJECT:SYSTEM_DIR:$norm"
    }
  }

  $userVariants = New-Object System.Collections.Generic.List[string]
  foreach ($raw in @($env:USERPROFILE, $env:APPDATA, $env:LOCALAPPDATA)) {
    Add-NormalizedPathVariants -RawPath $raw -OutList $userVariants
  }
  foreach ($u in $userVariants) {
    if ($pl -eq $u -or $u.StartsWith($pl + $sep)) {
      return "REJECT:USER_ROOT:$norm"
    }
  }

  return ''
}

function Assert-AncestorsNotReparse {
  param([string]$TargetPath)
  $sep = [string][char]92
  $rootDrive = [System.IO.Path]::GetPathRoot($TargetPath)
  $relPath = $TargetPath.Substring($rootDrive.Length)
  $segments = $relPath.Split([char]92, [System.StringSplitOptions]::RemoveEmptyEntries)
  $curPath = $rootDrive.TrimEnd([char]92)
  foreach ($seg in $segments) {
    $curPath = $curPath + $sep + $seg
    $curId = [JsllWin32Guard]::GetIdentity($curPath)
    if (-not $curId.Exists) {
      return @{ ExitCode = 20; Message = "REJECT:ANCESTOR_MISSING:$curPath" }
    }
    if (-not $curId.Opened) {
      return @{ ExitCode = 20; Message = "REJECT:ANCESTOR_UNREADABLE:$curPath" }
    }
    if ($curId.IsReparsePoint) {
      return @{ ExitCode = 21; Message = "REJECT:REPARSE_ANCESTOR:$curPath" }
    }
  }
  return @{ ExitCode = 0; Message = '' }
}

function Read-AndValidateMarker {
  param([string]$RootFinalPath)
  $markerPath = Join-Path $RootFinalPath '.appdata-marker'
  $markerRead = [JsllWin32Guard]::ReadPinnedTextFile($markerPath, $RootFinalPath, $RootFinalPath)
  if (-not $markerRead.Exists -or -not $markerRead.Opened -or $markerRead.IsDirectory) {
    return @{ Ok = $false; Message = "REJECT:MARKER_MISSING:$markerPath" }
  }
  if ($markerRead.IsReparsePoint -or $markerRead.Error -eq 'REPARSE' -or $markerRead.Error -eq 'PATH_ESCAPE') {
    return @{ Ok = $false; Message = "REJECT:MARKER_REPARSE:$markerPath" }
  }
  if (-not $markerRead.Ok) {
    return @{ Ok = $false; Message = ('REJECT:MARKER_UNREADABLE:' + $markerRead.Error) }
  }

  $marker = $null
  try {
    $marker = $markerRead.Content | ConvertFrom-Json -ErrorAction Stop
  } catch {
    return @{ Ok = $false; Message = 'REJECT:MARKER_INVALID_JSON' }
  }
  if ($null -eq $marker) {
    return @{ Ok = $false; Message = 'REJECT:MARKER_NULL' }
  }

  $sv = $marker.schemaVersion
  $svIsNum = ($sv -is [int]) -or ($sv -is [long]) -or ($sv -is [double]) -or ($sv -is [decimal])
  if (-not $svIsNum -or ([double]$sv -lt 3) -or ([math]::Floor([double]$sv) -ne [double]$sv)) {
    return @{ Ok = $false; Message = 'REJECT:MARKER_SCHEMA_VERSION' }
  }

  if (-not ($marker.appId -is [string]) -or ($marker.appId -cne $EXPECTED_APP_ID)) {
    return @{ Ok = $false; Message = 'REJECT:MARKER_APP_ID' }
  }

  if (-not ($marker.createdEmpty -is [bool]) -or -not $marker.createdEmpty) {
    return @{ Ok = $false; Message = 'REJECT:MARKER_CREATED_EMPTY' }
  }

  $ownedSubdirsRaw = $marker.ownedSubdirs
  if ($null -eq $ownedSubdirsRaw -or -not ($ownedSubdirsRaw -is [System.Array])) {
    return @{ Ok = $false; Message = 'REJECT:MARKER_OWNED_SUBDIRS' }
  }

  $ownedFilesRaw = $marker.ownedFiles
  if ($null -eq $ownedFilesRaw -or -not ($ownedFilesRaw -is [System.Array])) {
    return @{ Ok = $false; Message = 'REJECT:MARKER_OWNED_FILES' }
  }

  $cleanSubdirs = New-Object System.Collections.Generic.List[string]
  $seenSubdirs = New-Object System.Collections.Generic.HashSet[string]([System.StringComparer]::OrdinalIgnoreCase)
  foreach ($entry in $ownedSubdirsRaw) {
    if (-not (Test-ValidSingleSegment -Value $entry)) {
      continue
    }
    if ($ALLOWED_SUBDIRS -ccontains $entry) {
      if ($seenSubdirs.Add($entry)) {
        $cleanSubdirs.Add($entry)
      }
    }
  }

  $cleanFiles = New-Object System.Collections.Generic.List[string]
  $seenFiles = New-Object System.Collections.Generic.HashSet[string]([System.StringComparer]::OrdinalIgnoreCase)
  foreach ($entry in $ownedFilesRaw) {
    if (-not (Test-ValidSingleSegment -Value $entry)) {
      continue
    }
    if ($ALLOWED_ROOT_FILES -ccontains $entry) {
      if ($seenFiles.Add($entry)) {
        $cleanFiles.Add($entry)
      }
    }
  }

  if ($cleanSubdirs.Count -eq 0 -and $cleanFiles.Count -eq 0) {
    return @{ Ok = $false; Message = 'REJECT:MARKER_OWNED_EMPTY' }
  }
  if ([string]::IsNullOrWhiteSpace($markerRead.IdentityKey)) {
    return @{ Ok = $false; Message = 'REJECT:MARKER_IDENTITY_UNAVAILABLE' }
  }

  return @{
    Ok = $true
    Message = ''
    MarkerPath = $markerPath
    MarkerIdentityKey = $markerRead.IdentityKey.ToUpperInvariant()
    CleanSubdirs = $cleanSubdirs
    CleanFiles = $cleanFiles
  }
}

function Get-TopLevelIdentitySnapshot {
  param(
    [string]$RootFinalPath,
    [System.Collections.Generic.List[string]]$CleanSubdirs,
    [System.Collections.Generic.List[string]]$CleanFiles,
    [string]$MarkerIdentityKey
  )
  $subdirEntries = New-Object System.Collections.Generic.List[object]
  foreach ($sub in $CleanSubdirs) {
    $subPath = Join-Path $RootFinalPath $sub
    $subId = [JsllWin32Guard]::GetIdentity($subPath)
    if (-not $subId.Exists) {
      $subdirEntries.Add(@{ name = $sub; identityKey = 'ABSENT' })
      continue
    }
    if (-not $subId.Opened) {
      throw ('Cannot inspect top-level subdir handle: ' + $subPath + ' (win32=' + $subId.Win32Error + ')')
    }
    if ($subId.IsReparsePoint -or
        -not [JsllWin32Guard]::IsDirectChildFinalPath($subId.FinalPath, $RootFinalPath) -or
        -not [JsllWin32Guard]::IsUnderRootFinalPath($subId.FinalPath, $RootFinalPath)) {
      $subdirEntries.Add(@{ name = $sub; identityKey = 'REPARSE' })
      continue
    }
    if (-not $subId.IsDirectory) {
      $subdirEntries.Add(@{ name = $sub; identityKey = 'TYPE_MISMATCH' })
      continue
    }
    $subdirEntries.Add(@{ name = $sub; identityKey = $subId.IdentityKey.ToUpperInvariant() })
  }

  $fileEntries = New-Object System.Collections.Generic.List[object]
  foreach ($rf in $CleanFiles) {
    if ($rf -ieq '.appdata-marker') {
      $fileEntries.Add(@{ name = '.appdata-marker'; identityKey = $MarkerIdentityKey.ToUpperInvariant() })
      continue
    }
    $rfPath = Join-Path $RootFinalPath $rf
    $rfId = [JsllWin32Guard]::GetIdentity($rfPath)
    if (-not $rfId.Exists) {
      $fileEntries.Add(@{ name = $rf; identityKey = 'ABSENT' })
      continue
    }
    if (-not $rfId.Opened) {
      throw ('Cannot inspect top-level file handle: ' + $rfPath + ' (win32=' + $rfId.Win32Error + ')')
    }
    if ($rfId.IsReparsePoint -or
        -not [JsllWin32Guard]::IsDirectChildFinalPath($rfId.FinalPath, $RootFinalPath) -or
        -not [JsllWin32Guard]::IsUnderRootFinalPath($rfId.FinalPath, $RootFinalPath)) {
      $fileEntries.Add(@{ name = $rf; identityKey = 'REPARSE' })
      continue
    }
    if ($rfId.IsDirectory) {
      $fileEntries.Add(@{ name = $rf; identityKey = 'TYPE_MISMATCH' })
      continue
    }
    $fileEntries.Add(@{ name = $rf; identityKey = $rfId.IdentityKey.ToUpperInvariant() })
  }

  return @{
    Subdirs = $subdirEntries
    Files = $fileEntries
  }
}

function Remove-VerifiedSubtree {
  param(
    [string]$SubDirPath,
    [JsllPinnedHandle]$RootPin,
    [System.Collections.Generic.List[string]]$PreservedMessages,
    [string]$ExpectedIdentityKey = ''
  )
  $preservedAny = $false
  $activePins = New-Object System.Collections.Generic.List[JsllPinnedHandle]
  $stack = New-Object System.Collections.Generic.Stack[object]
  $stack.Push(@{
    Path = $SubDirPath
    ExpectedIdentityKey = $ExpectedIdentityKey
    ParentPin = $RootPin
    ParentFrame = $null
    Pin = $null
    Expanded = $false
    HasPreserved = $false
  })

  try {
    while ($stack.Count -gt 0) {
      $node = $stack.Pop()
      if ($node.Expanded) {
        $curPin = [JsllPinnedHandle]$node.Pin
        $remainingEntries = [System.IO.Directory]::GetFileSystemEntries($curPin.FinalPath)
        if ($node.HasPreserved -or $remainingEntries.Length -gt 0) {
          if ($null -ne $node.ParentFrame) {
            $node.ParentFrame.HasPreserved = $true
          }
          $preservedAny = $true
          $null = $activePins.Remove($curPin)
          $curPin.Dispose()
          continue
        }

        $delRes = [JsllWin32Guard]::DeletePinnedChild($curPin, $node.ParentPin, $RootPin, $true)
        $null = $activePins.Remove($curPin)
        $curPin.Dispose()
        if ($delRes -eq 'DELETED' -or $delRes -eq 'MISSING') {
          continue
        }
        if ($delRes -eq 'DIR_NOT_EMPTY') {
          if ($null -ne $node.ParentFrame) {
            $node.ParentFrame.HasPreserved = $true
          }
          $preservedAny = $true
          continue
        }
        if ($delRes -eq 'REPARSE' -or $delRes -eq 'PATH_ESCAPE') {
          $null = $PreservedMessages.Add("PRESERVED:REPARSE_SUBDIR:$($node.Path)")
          if ($null -ne $node.ParentFrame) {
            $node.ParentFrame.HasPreserved = $true
          }
          $preservedAny = $true
          continue
        }
        throw ('Failed to delete directory ' + $node.Path + ' (' + $delRes + ')')
      }

      $curPath = [string]$node.Path
      $parentPin = [JsllPinnedHandle]$node.ParentPin
      $dirPin = [JsllWin32Guard]::OpenPinnedDirectory($curPath)
      if (-not $dirPin.Exists) {
        $dirPin.Dispose()
        continue
      }
      if ($dirPin.IsReparsePoint) {
        $dirPin.Dispose()
        $null = $PreservedMessages.Add("PRESERVED:REPARSE_SUBDIR:$curPath")
        if ($null -ne $node.ParentFrame) {
          $node.ParentFrame.HasPreserved = $true
        }
        $preservedAny = $true
        continue
      }
      if (-not $dirPin.IsDirectory) {
        $dirPin.Dispose()
        if (-not [string]::IsNullOrWhiteSpace([string]$node.ExpectedIdentityKey)) {
          $null = $PreservedMessages.Add("PRESERVED:IDENTITY_CHANGED:$curPath")
          if ($null -ne $node.ParentFrame) {
            $node.ParentFrame.HasPreserved = $true
          }
          $preservedAny = $true
        }
        continue
      }
      if (-not $dirPin.Pinned) {
        $winErr = $dirPin.Win32Error
        $rej = $dirPin.RejectReason
        $dirPin.Dispose()
        throw ('Cannot pin directory handle: ' + $curPath + ' (win32=' + $winErr + ' reason=' + $rej + ')')
      }
      if (-not [JsllWin32Guard]::IsDirectChildFinalPath($dirPin.FinalPath, $parentPin.FinalPath) -or
          -not [JsllWin32Guard]::IsUnderRootFinalPath($dirPin.FinalPath, $RootPin.FinalPath)) {
        $dirPin.Dispose()
        $null = $PreservedMessages.Add("PRESERVED:REPARSE_SUBDIR:$curPath")
        if ($null -ne $node.ParentFrame) {
          $node.ParentFrame.HasPreserved = $true
        }
        $preservedAny = $true
        continue
      }
      if (-not [string]::IsNullOrWhiteSpace([string]$node.ExpectedIdentityKey) -and
          $dirPin.IdentityKey.ToUpperInvariant() -cne ([string]$node.ExpectedIdentityKey).ToUpperInvariant()) {
        $dirPin.Dispose()
        $null = $PreservedMessages.Add("PRESERVED:IDENTITY_CHANGED:$curPath")
        if ($null -ne $node.ParentFrame) {
          $node.ParentFrame.HasPreserved = $true
        }
        $preservedAny = $true
        continue
      }

      $null = $activePins.Add($dirPin)
      $curFrame = @{
        Path = $dirPin.FinalPath
        ParentPin = $parentPin
        ParentFrame = $node.ParentFrame
        Pin = $dirPin
        Expanded = $true
        HasPreserved = $false
      }
      $stack.Push($curFrame)

      $entries = [System.IO.Directory]::GetFileSystemEntries($dirPin.FinalPath)
      foreach ($entryPath in $entries) {
        $childId = [JsllWin32Guard]::GetIdentity($entryPath)
        if (-not $childId.Exists) {
          continue
        }
        if (-not $childId.Opened) {
          throw ('Cannot open entry handle: ' + $entryPath + ' (win32=' + $childId.Win32Error + ')')
        }
        if ($childId.IsReparsePoint -or
            -not [JsllWin32Guard]::IsDirectChildFinalPath($childId.FinalPath, $dirPin.FinalPath) -or
            -not [JsllWin32Guard]::IsUnderRootFinalPath($childId.FinalPath, $RootPin.FinalPath)) {
          if ($childId.IsDirectory) {
            $null = $PreservedMessages.Add("PRESERVED:REPARSE_SUBDIR:$entryPath")
          } else {
            $null = $PreservedMessages.Add("PRESERVED:REPARSE_FILE:$entryPath")
          }
          $curFrame.HasPreserved = $true
          $preservedAny = $true
          continue
        }
        if ($childId.IsDirectory) {
          $stack.Push(@{
            Path = $entryPath
            ExpectedIdentityKey = $childId.IdentityKey.ToUpperInvariant()
            ParentPin = $dirPin
            ParentFrame = $curFrame
            Pin = $null
            Expanded = $false
            HasPreserved = $false
          })
          continue
        }

        $filePin = [JsllWin32Guard]::OpenPinnedFile($entryPath)
        try {
          if (-not $filePin.Exists) {
            continue
          }
          if ($filePin.IsReparsePoint) {
            $null = $PreservedMessages.Add("PRESERVED:REPARSE_FILE:$entryPath")
            $curFrame.HasPreserved = $true
            $preservedAny = $true
            continue
          }
          if ($filePin.IsDirectory -or
              ($filePin.Opened -and $filePin.IdentityKey.ToUpperInvariant() -cne $childId.IdentityKey.ToUpperInvariant())) {
            $null = $PreservedMessages.Add("PRESERVED:IDENTITY_CHANGED:$entryPath")
            $curFrame.HasPreserved = $true
            $preservedAny = $true
            continue
          }
          if (-not $filePin.Pinned) {
            throw ('Cannot pin file handle: ' + $entryPath + ' (win32=' + $filePin.Win32Error + ' reason=' + $filePin.RejectReason + ')')
          }
          if (-not [JsllWin32Guard]::IsDirectChildFinalPath($filePin.FinalPath, $dirPin.FinalPath) -or
              -not [JsllWin32Guard]::IsUnderRootFinalPath($filePin.FinalPath, $RootPin.FinalPath)) {
            $null = $PreservedMessages.Add("PRESERVED:REPARSE_FILE:$entryPath")
            $curFrame.HasPreserved = $true
            $preservedAny = $true
            continue
          }
          $fileDel = [JsllWin32Guard]::DeletePinnedChild($filePin, $dirPin, $RootPin, $false)
          if ($fileDel -eq 'DELETED' -or $fileDel -eq 'MISSING') {
            continue
          }
          if ($fileDel -eq 'REPARSE' -or $fileDel -eq 'PATH_ESCAPE') {
            $null = $PreservedMessages.Add("PRESERVED:REPARSE_FILE:$entryPath")
            $curFrame.HasPreserved = $true
            $preservedAny = $true
            continue
          }
          throw ('Failed to delete file ' + $entryPath + ' (' + $fileDel + ')')
        } finally {
          $filePin.Dispose()
        }
      }
    }
  } finally {
    for ($i = $activePins.Count - 1; $i -ge 0; $i--) {
      $activePins[$i].Dispose()
    }
  }

  return $preservedAny
}

try {
  if ([string]::IsNullOrWhiteSpace($TargetDir)) {
    Write-Output 'REJECT:EMPTY_TARGET'
    exit 20
  }

  $trimmed = $TargetDir.Trim()
  if ($trimmed.StartsWith([string][char]92 + [char]92)) {
    Write-Output 'REJECT:UNC_PATH'
    exit 20
  }
  if ($trimmed -notmatch '^[A-Za-z]:[\\/]') {
    Write-Output 'REJECT:NON_DRIVE_ABSOLUTE_PATH'
    exit 20
  }

  $full = [System.IO.Path]::GetFullPath($trimmed).TrimEnd([char]92)
  $lexicalReject = Test-ForbiddenTargetPath -CandidatePath $full
  if ($lexicalReject) {
    Write-Output $lexicalReject
    exit 20
  }

  $ancRes = Assert-AncestorsNotReparse -TargetPath $full
  if ($ancRes.ExitCode -ne 0) {
    Write-Output $ancRes.Message
    exit $ancRes.ExitCode
  }

  if ($Mode -eq 'check') {
    $targetId = [JsllWin32Guard]::GetIdentity($full)
    if (-not $targetId.Exists -or -not $targetId.Opened -or -not $targetId.IsDirectory) {
      Write-Output "REJECT:NOT_DIRECTORY:$full"
      exit 20
    }
    if ($targetId.IsReparsePoint) {
      Write-Output "REJECT:REPARSE_ANCESTOR:$full"
      exit 21
    }
    if ([string]::IsNullOrWhiteSpace($targetId.IdentityKey) -or [string]::IsNullOrWhiteSpace($targetId.FinalPath)) {
      Write-Output "REJECT:IDENTITY_UNAVAILABLE:$full"
      exit 23
    }
    $targetFinalPath = $targetId.FinalPath
    $finalReject = Test-ForbiddenTargetPath -CandidatePath $targetFinalPath
    if ($finalReject) {
      Write-Output $finalReject
      exit 20
    }
    $ancFinalRes = Assert-AncestorsNotReparse -TargetPath $targetFinalPath
    if ($ancFinalRes.ExitCode -ne 0) {
      Write-Output $ancFinalRes.Message
      exit $ancFinalRes.ExitCode
    }
    $parsedMarker = Read-AndValidateMarker -RootFinalPath $targetFinalPath
    if (-not $parsedMarker.Ok) {
      Write-Output $parsedMarker.Message
      exit 22
    }
    if (-not [string]::IsNullOrWhiteSpace($SnapshotFile)) {
      $snapFull = [System.IO.Path]::GetFullPath($SnapshotFile.Trim())
      $snapId = [JsllWin32Guard]::GetIdentity($snapFull)
      if ($snapId.Exists -and $snapId.IsReparsePoint) {
        Write-Output "REJECT:SNAPSHOT_REPARSE:$snapFull"
        exit 23
      }
      $snapParent = [System.IO.Path]::GetDirectoryName($snapFull)
      if (-not [string]::IsNullOrWhiteSpace($snapParent) -and -not [System.IO.Directory]::Exists($snapParent)) {
        $null = [System.IO.Directory]::CreateDirectory($snapParent)
      }
      $topSnap = Get-TopLevelIdentitySnapshot -RootFinalPath $targetFinalPath -CleanSubdirs $parsedMarker.CleanSubdirs -CleanFiles $parsedMarker.CleanFiles -MarkerIdentityKey $parsedMarker.MarkerIdentityKey
      $snapPayload = [ordered]@{
        schemaVersion = 1
        rootIdentityKey = $targetId.IdentityKey.ToUpperInvariant()
        rootFinalPath = $targetFinalPath
        markerIdentityKey = $parsedMarker.MarkerIdentityKey.ToUpperInvariant()
        subdirs = $topSnap.Subdirs.ToArray()
        files = $topSnap.Files.ToArray()
      }
      $snapJson = $snapPayload | ConvertTo-Json -Depth 6
      [JsllWin32Guard]::WriteTextAtomically($snapFull, ($snapJson + [char]10))
    }
    Write-Output ('OK:CHECK:' + $targetId.IdentityKey + ':' + $full)
    exit 0
  }

  $rootPin = $null
  try {
    $rootPin = [JsllWin32Guard]::OpenPinnedDirectory($full)
    if (-not $rootPin.Exists) {
      Write-Output "REJECT:NOT_DIRECTORY:$full"
      exit 20
    }
    if ($rootPin.IsReparsePoint) {
      Write-Output "REJECT:REPARSE_ANCESTOR:$full"
      exit 21
    }
    if (-not $rootPin.Opened -or -not $rootPin.IsDirectory) {
      Write-Output "REJECT:NOT_DIRECTORY:$full"
      exit 20
    }
    if (-not $rootPin.Pinned -or [string]::IsNullOrWhiteSpace($rootPin.IdentityKey) -or [string]::IsNullOrWhiteSpace($rootPin.FinalPath)) {
      Write-Output "REJECT:IDENTITY_UNAVAILABLE:$full"
      exit 23
    }

    $rootFinalPath = $rootPin.FinalPath
    $finalReject = Test-ForbiddenTargetPath -CandidatePath $rootFinalPath
    if ($finalReject) {
      Write-Output $finalReject
      exit 20
    }
    $ancFinalRes = Assert-AncestorsNotReparse -TargetPath $rootFinalPath
    if ($ancFinalRes.ExitCode -ne 0) {
      Write-Output $ancFinalRes.Message
      exit $ancFinalRes.ExitCode
    }

    if (-not [string]::IsNullOrWhiteSpace($ExpectedId)) {
      $expectedTrimmed = $ExpectedId.Trim().ToUpperInvariant()
      if ($expectedTrimmed -notmatch '^[0-9A-F]{8}-[0-9A-F]{8}-[0-9A-F]{8}$' -or $expectedTrimmed -cne $rootPin.IdentityKey.ToUpperInvariant()) {
        Write-Output ('REJECT:DIR_IDENTITY_MISMATCH:expected=' + $expectedTrimmed + ':actual=' + $rootPin.IdentityKey)
        exit 23
      }
    }

    $parsedMarker = Read-AndValidateMarker -RootFinalPath $rootFinalPath
    if (-not $parsedMarker.Ok) {
      Write-Output $parsedMarker.Message
      exit 22
    }

    if ([string]::IsNullOrWhiteSpace($ExpectedId)) {
      Write-Output 'REJECT:DIR_IDENTITY_MISMATCH:MISSING_EXPECTED_ID'
      exit 23
    }
    $expectedTrimmed2 = $ExpectedId.Trim().ToUpperInvariant()
    if ($expectedTrimmed2 -notmatch '^[0-9A-F]{8}-[0-9A-F]{8}-[0-9A-F]{8}$' -or $expectedTrimmed2 -cne $rootPin.IdentityKey.ToUpperInvariant()) {
      Write-Output ('REJECT:DIR_IDENTITY_MISMATCH:expected=' + $expectedTrimmed2 + ':actual=' + $rootPin.IdentityKey)
      exit 23
    }

    $cleanSubdirs = $parsedMarker.CleanSubdirs
    $cleanFiles = $parsedMarker.CleanFiles
    $markerPath = [string]$parsedMarker.MarkerPath

    $expectedSubdirIds = New-Object 'System.Collections.Generic.Dictionary[string,string]' ([System.StringComparer]::OrdinalIgnoreCase)
    $expectedFileIds = New-Object 'System.Collections.Generic.Dictionary[string,string]' ([System.StringComparer]::OrdinalIgnoreCase)
    $expectedMarkerId = $parsedMarker.MarkerIdentityKey.ToUpperInvariant()

    if (-not [string]::IsNullOrWhiteSpace($SnapshotFile)) {
      $snapFull = [System.IO.Path]::GetFullPath($SnapshotFile.Trim())
      $snapId = [JsllWin32Guard]::GetIdentity($snapFull)
      if (-not $snapId.Exists -or -not $snapId.Opened -or $snapId.IsDirectory) {
        Write-Output "REJECT:SNAPSHOT_MISSING:$snapFull"
        exit 23
      }
      if ($snapId.IsReparsePoint) {
        Write-Output "REJECT:SNAPSHOT_REPARSE:$snapFull"
        exit 23
      }
      $snapObj = $null
      try {
        $snapRaw = [System.IO.File]::ReadAllText($snapFull, [System.Text.Encoding]::UTF8)
        $snapObj = $snapRaw | ConvertFrom-Json -ErrorAction Stop
      } catch {
        Write-Output 'REJECT:SNAPSHOT_INVALID_JSON'
        exit 23
      }
      if ($null -eq $snapObj -or [int]$snapObj.schemaVersion -ne 1) {
        Write-Output 'REJECT:SNAPSHOT_SCHEMA'
        exit 23
      }
      if (-not ($snapObj.rootIdentityKey -is [string]) -or $snapObj.rootIdentityKey.ToUpperInvariant() -cne $expectedTrimmed2) {
        Write-Output 'REJECT:SNAPSHOT_ROOT_MISMATCH'
        exit 23
      }
      if (-not ($snapObj.markerIdentityKey -is [string]) -or $snapObj.markerIdentityKey.ToUpperInvariant() -cne $expectedMarkerId) {
        Write-Output "PRESERVED:IDENTITY_CHANGED:$markerPath"
        Write-Output "REJECT:MARKER_IDENTITY_MISMATCH:$markerPath"
        exit 23
      }
      foreach ($item in @($snapObj.subdirs)) {
        if ($null -ne $item -and ($item.name -is [string]) -and ($item.identityKey -is [string])) {
          $expectedSubdirIds[$item.name] = $item.identityKey.ToUpperInvariant()
        }
      }
      foreach ($item in @($snapObj.files)) {
        if ($null -ne $item -and ($item.name -is [string]) -and ($item.identityKey -is [string])) {
          $expectedFileIds[$item.name] = $item.identityKey.ToUpperInvariant()
        }
      }
    } else {
      $topSnap = Get-TopLevelIdentitySnapshot -RootFinalPath $rootFinalPath -CleanSubdirs $cleanSubdirs -CleanFiles $cleanFiles -MarkerIdentityKey $expectedMarkerId
      foreach ($item in $topSnap.Subdirs) {
        $expectedSubdirIds[[string]$item.name] = ([string]$item.identityKey).ToUpperInvariant()
      }
      foreach ($item in $topSnap.Files) {
        $expectedFileIds[[string]$item.name] = ([string]$item.identityKey).ToUpperInvariant()
      }
    }

    $preserved = $false
    foreach ($sub in $cleanSubdirs) {
      $subPath = Join-Path $rootFinalPath $sub
      $expSubId = if ($expectedSubdirIds.ContainsKey($sub)) { $expectedSubdirIds[$sub] } else { 'ABSENT' }
      if ($expSubId -ceq 'REPARSE') {
        Write-Output "PRESERVED:REPARSE_SUBDIR:$subPath"
        $preserved = $true
        continue
      }
      if ($expSubId -ceq 'TYPE_MISMATCH') {
        Write-Output "PRESERVED:IDENTITY_CHANGED:$subPath"
        $preserved = $true
        continue
      }
      if ($expSubId -ceq 'ABSENT') {
        $curSubId = [JsllWin32Guard]::GetIdentity($subPath)
        if ($curSubId.Exists) {
          Write-Output "PRESERVED:IDENTITY_CHANGED:$subPath"
          $preserved = $true
        }
        continue
      }
      $subMessages = New-Object System.Collections.Generic.List[string]
      $subPreserved = Remove-VerifiedSubtree -SubDirPath $subPath -RootPin $rootPin -PreservedMessages $subMessages -ExpectedIdentityKey $expSubId
      foreach ($msg in $subMessages) {
        Write-Output $msg
      }
      if ($subPreserved) {
        $preserved = $true
      }
    }

    $deleteMarkerLast = $false
    foreach ($rf in $cleanFiles) {
      if ($rf -ieq '.appdata-marker') {
        $deleteMarkerLast = $true
        continue
      }
      $rfPath = Join-Path $rootFinalPath $rf
      $expRfId = if ($expectedFileIds.ContainsKey($rf)) { $expectedFileIds[$rf] } else { 'ABSENT' }
      if ($expRfId -ceq 'REPARSE') {
        Write-Output "PRESERVED:REPARSE_FILE:$rfPath"
        $preserved = $true
        continue
      }
      if ($expRfId -ceq 'TYPE_MISMATCH') {
        Write-Output "PRESERVED:IDENTITY_CHANGED:$rfPath"
        $preserved = $true
        continue
      }
      $rfPin = [JsllWin32Guard]::OpenPinnedFile($rfPath)
      try {
        if (-not $rfPin.Exists) {
          continue
        }
        if ($rfPin.IsReparsePoint) {
          Write-Output "PRESERVED:REPARSE_FILE:$rfPath"
          $preserved = $true
          continue
        }
        if ($expRfId -ceq 'ABSENT' -or $rfPin.IsDirectory) {
          Write-Output "PRESERVED:IDENTITY_CHANGED:$rfPath"
          $preserved = $true
          continue
        }
        if (-not $rfPin.Pinned) {
          throw ('Cannot pin root file handle: ' + $rfPath + ' (win32=' + $rfPin.Win32Error + ' reason=' + $rfPin.RejectReason + ')')
        }
        if ($rfPin.IdentityKey.ToUpperInvariant() -cne $expRfId) {
          Write-Output "PRESERVED:IDENTITY_CHANGED:$rfPath"
          $preserved = $true
          continue
        }
        if (-not [JsllWin32Guard]::IsDirectChildFinalPath($rfPin.FinalPath, $rootFinalPath)) {
          Write-Output "PRESERVED:REPARSE_FILE:$rfPath"
          $preserved = $true
          continue
        }
        $rfDel = [JsllWin32Guard]::DeletePinnedChild($rfPin, $rootPin, $rootPin, $false)
        if ($rfDel -eq 'REPARSE' -or $rfDel -eq 'PATH_ESCAPE') {
          Write-Output "PRESERVED:REPARSE_FILE:$rfPath"
          $preserved = $true
          continue
        }
        if ($rfDel -ne 'DELETED' -and $rfDel -ne 'MISSING') {
          throw ('Failed to delete root file ' + $rfPath + ' (' + $rfDel + ')')
        }
      } finally {
        $rfPin.Dispose()
      }
    }

    if ($deleteMarkerLast) {
      $mkPin = [JsllWin32Guard]::OpenPinnedFile($markerPath)
      try {
        if ($mkPin.Exists) {
          if ($mkPin.IsReparsePoint -or -not [JsllWin32Guard]::IsDirectChildFinalPath($mkPin.FinalPath, $rootFinalPath)) {
            Write-Output "PRESERVED:REPARSE_FILE:$markerPath"
            $preserved = $true
          } elseif ($mkPin.IsDirectory) {
            Write-Output "PRESERVED:IDENTITY_CHANGED:$markerPath"
            $preserved = $true
          } elseif (-not $mkPin.Pinned) {
            throw ('Cannot pin marker file handle: ' + $markerPath + ' (win32=' + $mkPin.Win32Error + ' reason=' + $mkPin.RejectReason + ')')
          } elseif ($mkPin.IdentityKey.ToUpperInvariant() -cne $expectedMarkerId) {
            Write-Output "PRESERVED:IDENTITY_CHANGED:$markerPath"
            $preserved = $true
          } else {
            $mkDel = [JsllWin32Guard]::DeletePinnedChild($mkPin, $rootPin, $rootPin, $false)
            if ($mkDel -eq 'REPARSE' -or $mkDel -eq 'PATH_ESCAPE') {
              Write-Output "PRESERVED:REPARSE_FILE:$markerPath"
              $preserved = $true
            } elseif ($mkDel -ne 'DELETED' -and $mkDel -ne 'MISSING') {
              throw ('Failed to delete marker file ' + $markerPath + ' (' + $mkDel + ')')
            }
          }
        }
      } finally {
        $mkPin.Dispose()
      }
    }

    $remaining = [System.IO.Directory]::GetFileSystemEntries($rootFinalPath)
    if ($remaining.Length -eq 0 -and -not $preserved) {
      $rootDel = [JsllWin32Guard]::DeletePinnedRoot($rootPin, $expectedTrimmed2)
      $rootPin.Dispose()
      if ($rootDel -eq 'DELETED') {
        Write-Output "OK:CLEAN_REMOVED_ROOT:$full"
      } elseif ($rootDel -eq 'DIR_NOT_EMPTY') {
        Write-Output "OK:CLEAN_PRESERVED_ROOT:$full"
      } else {
        throw ('Failed to delete root directory ' + $full + ' (' + $rootDel + ')')
      }
    } else {
      Write-Output "OK:CLEAN_PRESERVED_ROOT:$full"
    }
    exit 0
  } finally {
    if ($null -ne $rootPin) {
      $rootPin.Dispose()
    }
  }
} catch {
  Write-Output ('REJECT:EXCEPTION:' + $_.Exception.Message)
  exit 23
}
