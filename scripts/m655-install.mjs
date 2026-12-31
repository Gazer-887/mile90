// 正式打包与静默覆装到目标安装目录（默认 AppData/Local/Programs/Mile90，可用 M90_INSTALL_DIR 覆盖）：
// 1. 覆装前校验零运行进程、记录数据目录（默认 AppData/Roaming/jiushililu，可用 M90_DATA_DIR 覆盖）基线、归档上一版安装包至 release/archive/；
// 2. 打包并匹配 Jiushililu-Setup-*-x64.exe，计算 SHA-256；
// 3. 入口先锁定构建基线 Git HEAD SHA；在执行 setup.exe 之前必须显式对锁定 SHA 创建本地附注回退 Git Tag（失败即止，绝不推送；严禁 --skip-tag 绕过真实覆装，仅 --dry-run 允许演练跳过）；
// 4. 启动 setup.exe 前复核 HEAD 未漂移；静默覆装并校验 resources ACL、app.asar 逐字节一致、official-plugins/ 与物理 icon.ico、正式数据零变化、零残留进程。
// 用法（在仓库根目录下）：node scripts/m655-install.mjs [--dry-run [--skip-tag]]
import { createHash } from 'node:crypto';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { checkArtifactRelease, checkRelease } from './quality/release-gate.mjs';

const DEFAULT_INSTALL_RUNTIME_POLICY_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  'build',
  'runtime-license-policy.json',
);

export const GIT_TAG_USER_NAME = 'Gazer-887';
export const GIT_TAG_USER_EMAIL = '226356882+Gazer-887@users.noreply.github.com';

export function computeFileSha256(filePath) {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

export function computeGitBlobSha1(filePath) {
  const buf = fs.readFileSync(filePath);
  return createHash('sha1')
    .update(Buffer.from(`blob ${buf.length}\0`, 'utf8'))
    .update(buf)
    .digest('hex');
}

function isPidAliveSync(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function resolveSevenZipExecutable(cwd) {
  const sevenZipPath = path.join(cwd, 'node_modules', 'electron-winstaller', 'vendor', '7z-x64.exe');
  if (!fs.existsSync(sevenZipPath)) {
    throw new Error(`未找到 7z-x64.exe（${sevenZipPath}），无法解包校验 Setup.exe 官方插件载荷`);
  }
  return sevenZipPath;
}

export function extractSetupArchiveOfficialPlugins({ setupPath, cwd }) {
  const sevenZip = resolveSevenZipExecutable(cwd);
  const resolvedSetup = path.resolve(setupPath);
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-s30-setup-extract-'));
  const cleanup = () => {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // ignore temp cleanup failure
    }
  };
  try {
    const outerRes = spawnSync(
      sevenZip,
      ['e', '-y', `-o${tempDir}`, resolvedSetup, '$PLUGINSDIR/app-64.7z'],
      { encoding: 'utf8', windowsHide: true, timeout: 120_000 },
    );
    const app64Path = path.join(tempDir, 'app-64.7z');
    if (outerRes.error || outerRes.status !== 0 || !fs.existsSync(app64Path)) {
      throw new Error(
        `从 Setup.exe 提取 app-64.7z 失败（exit=${outerRes.status ?? 'null'}）：${outerRes.error?.message || outerRes.stderr || outerRes.stdout}`,
      );
    }
    const app64Sha256 = computeFileSha256(app64Path);
    const extractDir = path.join(tempDir, 'unpacked');
    fs.mkdirSync(extractDir, { recursive: true });
    const innerRes = spawnSync(
      sevenZip,
      ['x', '-y', `-o${extractDir}`, app64Path, 'resources/official-plugins'],
      { encoding: 'utf8', windowsHide: true, timeout: 120_000 },
    );
    const officialPluginsDir = path.join(extractDir, 'resources', 'official-plugins');
    if (innerRes.error || innerRes.status !== 0 || !fs.existsSync(officialPluginsDir)) {
      throw new Error(
        `从 app-64.7z 提取 resources/official-plugins 失败（exit=${innerRes.status ?? 'null'}）：${innerRes.error?.message || innerRes.stderr || innerRes.stdout}`,
      );
    }
    return {
      tempDir,
      officialPluginsDir,
      app64Sha256,
      cleanup,
    };
  } catch (err) {
    cleanup();
    throw err;
  }
}

export const WIN32_SETUP_EXEC_PIN_CSHARP = String.raw`
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using Microsoft.Win32.SafeHandles;

public static class JsllS30SetupExecGuard {
  private const uint FILE_LIST_DIRECTORY = 0x0001u;
  private const uint FILE_READ_DATA = 0x0001u;
  private const uint FILE_READ_ATTRIBUTES = 0x0080u;
  private const uint SYNCHRONIZE = 0x00100000u;
  private const uint FILE_SHARE_READ = 0x00000001u;
  private const uint FILE_SHARE_WRITE = 0x00000002u;
  private const uint FILE_SHARE_DELETE = 0x00000004u;
  private const uint OPEN_EXISTING = 3u;
  private const uint FILE_FLAG_BACKUP_SEMANTICS = 0x02000000u;
  private const uint FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000u;
  private const uint FILE_ATTRIBUTE_DIRECTORY = 0x10u;
  private const uint FILE_ATTRIBUTE_REPARSE_POINT = 0x400u;

  [StructLayout(LayoutKind.Sequential)]
  private struct FILETIME {
    public uint dwLowDateTime;
    public uint dwHighDateTime;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct BY_HANDLE_FILE_INFORMATION {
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
  private static extern bool GetFileInformationByHandle(
    SafeFileHandle hFile,
    out BY_HANDLE_FILE_INFORMATION lpFileInformation);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern uint GetFinalPathNameByHandleW(
    SafeFileHandle hFile,
    StringBuilder lpszFilePath,
    uint cchFilePath,
    uint dwFlags);

  [DllImport("kernel32.dll", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool ReadFile(
    SafeFileHandle hFile,
    byte[] lpBuffer,
    uint nNumberOfBytesToRead,
    out uint lpNumberOfBytesRead,
    IntPtr lpOverlapped);

  private static string ToExtendedPath(string p) {
    string full = Path.GetFullPath(p);
    if (full.StartsWith("\\\\?\\", StringComparison.Ordinal)) return full;
    if (full.StartsWith("\\\\", StringComparison.Ordinal)) return "\\\\?\\UNC\\" + full.Substring(2);
    return "\\\\?\\" + full;
  }

  private static string NormalizeFinalPath(string raw) {
    if (raw.StartsWith("\\\\?\\UNC\\", StringComparison.OrdinalIgnoreCase)) {
      return "\\\\" + raw.Substring(8);
    }
    if (raw.StartsWith("\\\\?\\", StringComparison.Ordinal)) {
      return raw.Substring(4);
    }
    return raw;
  }

  private static string StripTrailingBackslashExceptDriveRoot(string p) {
    if (string.IsNullOrEmpty(p)) return p;
    string trimmed = p.TrimEnd('\\', '/');
    if (trimmed.Length == 2 && trimmed[1] == ':') return trimmed + "\\";
    return string.IsNullOrEmpty(trimmed) ? p : trimmed;
  }

  private static string GetFinalPath(SafeFileHandle h) {
    var sb = new StringBuilder(1024);
    uint len = GetFinalPathNameByHandleW(h, sb, (uint)sb.Capacity, 0u);
    if (len == 0) throw new Exception("GetFinalPathNameByHandleW failed: " + Marshal.GetLastWin32Error());
    if (len >= sb.Capacity) {
      sb = new StringBuilder((int)len + 8);
      len = GetFinalPathNameByHandleW(h, sb, (uint)sb.Capacity, 0u);
      if (len == 0 || len >= sb.Capacity) throw new Exception("GetFinalPath buf failed");
    }
    return NormalizeFinalPath(sb.ToString(0, (int)len));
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

  public static void Run(
    string setupPath,
    string readyFile,
    string stopFile,
    string doneFile,
    string ipcDir,
    int parentPid) {
    var handles = new List<SafeFileHandle>();
    Process parentProc = null;
    bool parentDied = false;
    try {
      if (string.IsNullOrWhiteSpace(setupPath)) throw new Exception("EMPTY_SETUP_PATH");
      if (setupPath.StartsWith("\\\\", StringComparison.Ordinal) || setupPath.StartsWith("//", StringComparison.Ordinal)) {
        throw new Exception("UNC_SETUP_PATH_REJECTED");
      }
      parentProc = Process.GetProcessById(parentPid);
      string full = Path.GetFullPath(setupPath);
      if (full.StartsWith("\\\\", StringComparison.Ordinal)) throw new Exception("UNC_SETUP_PATH_REJECTED");
      string root = Path.GetPathRoot(full);
      if (string.IsNullOrEmpty(root) || root.StartsWith("\\\\", StringComparison.Ordinal)) {
        throw new Exception("INVALID_SETUP_ROOT");
      }
      string rel = full.Length > root.Length ? full.Substring(root.Length) : "";
      string[] parts = string.IsNullOrEmpty(rel)
        ? new string[0]
        : rel.Split(new char[] { '\\', '/' }, StringSplitOptions.RemoveEmptyEntries);
      if (parts.Length == 0) throw new Exception("MISSING_SETUP_LEAF");

      SafeFileHandle hRoot = CreateFileW(
        ToExtendedPath(root),
        FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES | SYNCHRONIZE,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        IntPtr.Zero,
        OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
        IntPtr.Zero);
      if (hRoot.IsInvalid) {
        int rErr = Marshal.GetLastWin32Error();
        hRoot.Dispose();
        throw new Exception("OPEN_ROOT_FAILED:" + rErr);
      }
      handles.Add(hRoot);
      BY_HANDLE_FILE_INFORMATION rootInfo;
      if (!GetFileInformationByHandle(hRoot, out rootInfo) ||
          (rootInfo.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0u ||
          (rootInfo.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0u) {
        throw new Exception("ROOT_REPARSE_OR_NON_DIR");
      }
      string prevFinal = GetFinalPath(hRoot);
      SafeFileHandle hParentDir = hRoot;
      BY_HANDLE_FILE_INFORMATION parentDirInfo = rootInfo;

      for (int i = 0; i < parts.Length - 1; i++) {
        string seg = parts[i];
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
          int dErr = Marshal.GetLastWin32Error();
          hSeg.Dispose();
          throw new Exception("OPEN_DIR_FAILED:" + dErr);
        }
        handles.Add(hSeg);
        BY_HANDLE_FILE_INFORMATION segInfo;
        if (!GetFileInformationByHandle(hSeg, out segInfo) ||
            (segInfo.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0u ||
            (segInfo.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0u) {
          throw new Exception("DIR_REPARSE_OR_NON_DIR");
        }
        string segFinal = GetFinalPath(hSeg);
        if (segFinal.StartsWith("\\\\", StringComparison.Ordinal)) {
          throw new Exception("UNC_FINAL_REJECTED:" + segFinal);
        }
        string expParent = StripTrailingBackslashExceptDriveRoot(prevFinal);
        string actParent = StripTrailingBackslashExceptDriveRoot(Path.GetDirectoryName(segFinal) ?? "");
        string actName = Path.GetFileName(segFinal) ?? "";
        if (!string.Equals(actParent, expParent, StringComparison.OrdinalIgnoreCase) ||
            !string.Equals(actName, seg, StringComparison.OrdinalIgnoreCase)) {
          throw new Exception("ANCESTOR_ESCAPED:" + segFinal);
        }
        prevFinal = segFinal;
        hParentDir = hSeg;
        parentDirInfo = segInfo;
      }

      string leafName = parts[parts.Length - 1];
      string leafPath = Path.Combine(prevFinal, leafName);
      SafeFileHandle hSetup = CreateFileW(
        ToExtendedPath(leafPath),
        FILE_READ_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE,
        FILE_SHARE_READ,
        IntPtr.Zero,
        OPEN_EXISTING,
        FILE_FLAG_OPEN_REPARSE_POINT,
        IntPtr.Zero);
      if (hSetup.IsInvalid) {
        int sErr = Marshal.GetLastWin32Error();
        hSetup.Dispose();
        throw new Exception("OPEN_SETUP_FAILED:" + sErr);
      }
      handles.Add(hSetup);

      BY_HANDLE_FILE_INFORMATION setupInfo;
      if (!GetFileInformationByHandle(hSetup, out setupInfo) ||
          (setupInfo.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0u ||
          (setupInfo.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0u ||
          setupInfo.NumberOfLinks != 1u) {
        throw new Exception("SETUP_REPARSE_DIR_OR_HARDLINK");
      }
      string setupFinal = GetFinalPath(hSetup);
      if (setupFinal.StartsWith("\\\\", StringComparison.Ordinal)) {
        throw new Exception("UNC_SETUP_FINAL_REJECTED");
      }
      string setupParentFinal = StripTrailingBackslashExceptDriveRoot(Path.GetDirectoryName(setupFinal) ?? "");
      string setupLeafActual = Path.GetFileName(setupFinal) ?? "";
      if (!string.Equals(setupParentFinal, StripTrailingBackslashExceptDriveRoot(prevFinal), StringComparison.OrdinalIgnoreCase) ||
          !string.Equals(setupLeafActual, leafName, StringComparison.OrdinalIgnoreCase)) {
        throw new Exception("SETUP_FINAL_ESCAPED:" + setupFinal);
      }
      string setupDev = IdentityDev(setupInfo);
      string setupIno = IdentityIno(setupInfo);

      byte[] buf = new byte[65536];
      long totalSize = 0L;
      string shaHex = "";
      using (var sha = SHA256.Create()) {
        while (true) {
          uint readBytes = 0u;
          if (!ReadFile(hSetup, buf, (uint)buf.Length, out readBytes, IntPtr.Zero)) {
            throw new Exception("READ_SETUP_FAILED:" + Marshal.GetLastWin32Error());
          }
          if (readBytes == 0u) break;
          sha.TransformBlock(buf, 0, (int)readBytes, null, 0);
          totalSize += readBytes;
        }
        sha.TransformFinalBlock(new byte[0], 0, 0);
        byte[] hash = sha.Hash;
        var hsb = new StringBuilder(hash.Length * 2);
        foreach (byte b in hash) hsb.Append(b.ToString("x2"));
        shaHex = hsb.ToString();
      }

      BY_HANDLE_FILE_INFORMATION postParentInfo;
      if (!GetFileInformationByHandle(hParentDir, out postParentInfo) ||
          IdentityDev(postParentInfo) != IdentityDev(parentDirInfo) ||
          IdentityIno(postParentInfo) != IdentityIno(parentDirInfo) ||
          !string.Equals(GetFinalPath(hParentDir), prevFinal, StringComparison.OrdinalIgnoreCase)) {
        throw new Exception("PARENT_DIR_CHANGED_AFTER_HASH");
      }
      BY_HANDLE_FILE_INFORMATION postSetupInfo;
      if (!GetFileInformationByHandle(hSetup, out postSetupInfo) ||
          (postSetupInfo.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0u ||
          (postSetupInfo.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0u ||
          postSetupInfo.NumberOfLinks != 1u ||
          IdentityDev(postSetupInfo) != setupDev ||
          IdentityIno(postSetupInfo) != setupIno ||
          !string.Equals(GetFinalPath(hSetup), setupFinal, StringComparison.OrdinalIgnoreCase)) {
        throw new Exception("SETUP_CHANGED_AFTER_HASH");
      }

      string readyPayload = "{\"ok\":true,\"finalPath\":\"" + EscapeJson(setupFinal) +
        "\",\"dev\":\"" + EscapeJson(setupDev) +
        "\",\"ino\":\"" + EscapeJson(setupIno) +
        "\",\"size\":" + totalSize.ToString() +
        ",\"sha256\":\"" + EscapeJson(shaHex) + "\"}";
      WriteJsonAtomically(readyFile, readyPayload);

      while (!File.Exists(stopFile)) {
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

export function runWithPinnedSetupInstaller({ setupPath, onPinned }) {
  if (process.platform !== 'win32') {
    throw new Error('runWithPinnedSetupInstaller 仅支持 Win32 平台');
  }
  const resolvedSetup = path.resolve(setupPath);
  if (!fs.existsSync(resolvedSetup)) {
    throw new Error(`找不到安装包文件：${resolvedSetup}`);
  }
  const pinIpcDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-s30-setup-pin-'));
  const readyFile = path.join(pinIpcDir, 'ready.json');
  const stopFile = path.join(pinIpcDir, 'stop');
  const doneFile = path.join(pinIpcDir, 'done');
  const inFile = path.join(pinIpcDir, 'in.txt');
  const planObj = {
    setupPath: resolvedSetup,
    readyFile,
    stopFile,
    doneFile,
    ipcDir: pinIpcDir,
    parentPid: process.pid,
  };
  const csB64 = Buffer.from(WIN32_SETUP_EXEC_PIN_CSHARP, 'utf8').toString('base64');
  const planB64 = Buffer.from(JSON.stringify(planObj), 'utf8').toString('base64');
  fs.writeFileSync(inFile, `${csB64}\n${planB64}\n`, 'utf8');

  const psScript = [
    "$ErrorActionPreference = 'Stop'",
    '$csB64 = [Console]::In.ReadLine()',
    '$plB64 = [Console]::In.ReadLine()',
    '$cs = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($csB64))',
    '$plan = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($plB64)) | ConvertFrom-Json',
    'if (-not ("JsllS30SetupExecGuard" -as [type])) { Add-Type -TypeDefinition $cs -Language CSharp }',
    'try {',
    '  [JsllS30SetupExecGuard]::Run([string]$plan.setupPath, [string]$plan.readyFile, [string]$plan.stopFile, [string]$plan.doneFile, [string]$plan.ipcDir, [int]$plan.parentPid)',
    '} catch {',
    '  $errMsg = $_.Exception.Message',
    '  if ((Test-Path -LiteralPath ([string]$plan.ipcDir)) -and (-not [IO.File]::Exists([string]$plan.readyFile))) {',
    '    $tmp = ([string]$plan.readyFile) + ".tmp"',
    '    $payload = "{""ok"":false,""error"":""" + [JsllS30SetupExecGuard]::EscapeJson($errMsg) + """}"',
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
  const spawnState = { err: null };
  let child;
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
      // ignore close error
    }
  }

  const sleepArr = new Int32Array(new SharedArrayBuffer(4));
  const waitReady = () => {
    const deadline = Date.now() + 25_000;
    while (Date.now() < deadline) {
      if (fs.existsSync(readyFile)) return true;
      if (spawnState.err !== null || typeof child.pid !== 'number') return false;
      if (child.exitCode !== null || child.signalCode !== null) return fs.existsSync(readyFile);
      Atomics.wait(sleepArr, 0, 0, 10);
    }
    return fs.existsSync(readyFile);
  };
  const isAlive = () => {
    try {
      return (
        child.exitCode === null &&
        child.signalCode === null &&
        typeof child.pid === 'number' &&
        isPidAliveSync(child.pid)
      );
    } catch {
      return false;
    }
  };
  const releasePin = () => {
    try {
      fs.writeFileSync(stopFile, 'stop', 'utf8');
    } catch {
      // ignore
    }
    const stopDeadline = Date.now() + 5_000;
    while (Date.now() < stopDeadline && isAlive()) {
      Atomics.wait(sleepArr, 0, 0, 10);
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
      throw new Error(
        `Setup 安装包内核锁定守护进程未就绪（${spawnState.err?.message || `exit=${child.exitCode ?? 'null'}`}）：${resolvedSetup}`,
      );
    }
    let readyData = null;
    try {
      readyData = JSON.parse(fs.readFileSync(readyFile, 'utf8'));
    } catch {
      readyData = null;
    }
    if (
      !readyData ||
      readyData.ok !== true ||
      typeof readyData.finalPath !== 'string' ||
      !readyData.finalPath ||
      typeof readyData.dev !== 'string' ||
      !readyData.dev ||
      typeof readyData.ino !== 'string' ||
      !readyData.ino ||
      typeof readyData.size !== 'number' ||
      !Number.isFinite(readyData.size) ||
      typeof readyData.sha256 !== 'string' ||
      !/^[0-9a-f]{64}$/i.test(readyData.sha256)
    ) {
      throw new Error(
        `Setup 安装包内核锁定校验失败（${String(readyData?.error ?? 'invalid_ready')}）：${resolvedSetup}`,
      );
    }
    const result = onPinned({
      finalPath: readyData.finalPath,
      dev: readyData.dev,
      ino: readyData.ino,
      size: readyData.size,
      sha256: readyData.sha256.toLowerCase(),
      isAlive,
    });
    if (result && typeof result.then === 'function') {
      throw new Error('runWithPinnedSetupInstaller 仅支持同步 onPinned 回调');
    }
    if (!isAlive()) {
      throw new Error(`Setup 安装包内核锁定守护进程在操作期间提前退出：${resolvedSetup}`);
    }
    return result;
  } finally {
    releasePin();
  }
}

export function parseOfficialPluginExtraResources(builderYmlText) {
  const lines = String(builderYmlText ?? '').split(/\r?\n/);
  const entries = [];
  let inExtraResources = false;
  let current = null;
  let inFilter = false;

  const stripQuotes = (s) => s.trim().replace(/^["'](.*)["']$/, '$1');

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }
    if (!inExtraResources) {
      if (trimmed === 'extraResources:') {
        inExtraResources = true;
      }
      continue;
    }
    if (!/^\s/.test(rawLine)) {
      break;
    }
    const itemMatch = /^\s{2}-\s*from:\s*(.+)$/.exec(rawLine);
    if (itemMatch) {
      if (current) entries.push(current);
      current = { from: stripQuotes(itemMatch[1]), to: '', filter: [] };
      inFilter = false;
      continue;
    }
    if (!current) continue;
    const toMatch = /^\s{4}to:\s*(.+)$/.exec(rawLine);
    if (toMatch) {
      current.to = stripQuotes(toMatch[1]);
      inFilter = false;
      continue;
    }
    if (/^\s{4}filter:\s*$/.test(rawLine)) {
      inFilter = true;
      continue;
    }
    if (inFilter) {
      const filterItemMatch = /^\s{6}-\s*(.+)$/.exec(rawLine);
      if (filterItemMatch) {
        current.filter.push(stripQuotes(filterItemMatch[1]));
        continue;
      }
      inFilter = false;
    }
  }
  if (current) entries.push(current);

  const officialEntries = entries
    .map((e) => ({
      from: e.from.replace(/\\/g, '/').replace(/^\/+|\/+$/g, ''),
      to: e.to.replace(/\\/g, '/').replace(/^\/+|\/+$/g, ''),
      filter: e.filter,
    }))
    .filter((e) => e.to.startsWith('official-plugins/'));

  const sourceRules = [];
  const nodeModuleRules = [];
  for (const rule of officialEntries) {
    const relDest = rule.to.slice('official-plugins/'.length);
    if (relDest.includes('/node_modules/')) {
      nodeModuleRules.push({
        ...rule,
        relDest,
        packageName: relDest.slice(relDest.indexOf('/node_modules/') + '/node_modules/'.length),
      });
    } else {
      sourceRules.push({
        ...rule,
        relDest,
      });
    }
  }
  return { sourceRules, nodeModuleRules };
}

function matchesBuilderFilter(relPathInFrom, filters) {
  if (!filters || filters.length === 0) {
    return true;
  }
  const rel = relPathInFrom.replace(/\\/g, '/').replace(/^\/+/, '');
  return filters.some((patternRaw) => {
    const pattern = String(patternRaw).replace(/\\/g, '/').replace(/^\/+/, '');
    const regexStr = pattern
      .split('**/')
      .map((seg) =>
        seg
          .replace(/[.+^${}()|[\]\\]/g, '\\$&')
          .replace(/\*/g, '[^/]*')
          .replace(/\?/g, '[^/]'),
      )
      .join('(?:.*/)?');
    return new RegExp(`^${regexStr}$`).test(rel);
  });
}

export const NATIVE_DEPS_MANIFEST_REL_PATH = 'plugins/voice-input/native-deps-manifest.json';

const REQUIRED_NATIVE_PACKAGE_FILES = {
  'sherpa-onnx-node': ['package.json', 'sherpa-onnx.js', 'addon.js'],
  'sherpa-onnx-win-x64': [
    'package.json',
    'index.js',
    'sherpa-onnx.node',
    'onnxruntime.dll',
    'onnxruntime_providers_shared.dll',
    'sherpa-onnx-c-api.dll',
    'sherpa-onnx-cxx-api.dll',
  ],
};

function isSafeManifestRelPath(relPosix) {
  if (typeof relPosix !== 'string' || relPosix.length === 0) return false;
  if (
    relPosix.includes('\\') ||
    relPosix.includes('\0') ||
    relPosix.includes(':') ||
    relPosix.startsWith('/') ||
    relPosix.endsWith('/')
  ) {
    return false;
  }
  return relPosix.split('/').every((seg) => seg.length > 0 && seg !== '.' && seg !== '..');
}

function collectDirectoryFilesWithDigest(rootDir, filters = []) {
  const files = new Map();
  const walk = (dir, relPrefix) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const relPosix = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const fullPath = path.join(dir, entry.name);
      const stat = fs.lstatSync(fullPath);
      if (entry.isSymbolicLink() || stat.isSymbolicLink()) {
        throw new Error(`发现不受支持的符号链接或联接点：${fullPath}`);
      }
      if (stat.isDirectory()) {
        walk(fullPath, relPosix);
      } else if (stat.isFile()) {
        if (filters.length === 0 || matchesBuilderFilter(relPosix, filters)) {
          const buf = fs.readFileSync(fullPath);
          const sha256 = createHash('sha256').update(buf).digest('hex').toLowerCase();
          files.set(relPosix, { size: buf.length, sha256 });
        }
      } else {
        throw new Error(`发现非普通文件或目录条目：${fullPath}`);
      }
    }
  };
  walk(rootDir, '');
  return files;
}

export function parseSriIntegrity(integrity) {
  if (typeof integrity !== 'string' || !integrity.startsWith('sha512-')) {
    throw new Error(`无效或不支持的完整性摘要格式（需要 sha512-）：${String(integrity)}`);
  }
  const b64 = integrity.slice('sha512-'.length).trim();
  const raw = Buffer.from(b64, 'base64');
  if (!b64 || raw.length !== 64 || raw.toString('base64') !== b64) {
    throw new Error(`无效的 sha512 integrity base64：${integrity}`);
  }
  return {
    algorithm: 'sha512',
    base64: b64,
    hex: raw.toString('hex').toLowerCase(),
  };
}

export function resolveDefaultNpmCacheDir() {
  if (typeof process.env.npm_config_cache === 'string' && process.env.npm_config_cache.trim()) {
    return process.env.npm_config_cache.trim();
  }
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(localAppData, 'npm-cache');
  }
  return path.join(os.homedir(), '.npm');
}

export function resolveNpmCacheTarballPath(npmCacheDir, integrity) {
  if (!npmCacheDir || typeof npmCacheDir !== 'string') return null;
  const parsed = parseSriIntegrity(integrity);
  return path.join(
    npmCacheDir,
    '_cacache',
    'content-v2',
    'sha512',
    parsed.hex.slice(0, 2),
    parsed.hex.slice(2, 4),
    parsed.hex.slice(4),
  );
}

function readTarAsciiString(buf, start, length) {
  let end = start;
  const max = start + length;
  while (end < max && buf[end] !== 0) end += 1;
  return buf.subarray(start, end).toString('utf8');
}

function readTarOctalNumber(buf, start, length) {
  const raw = readTarAsciiString(buf, start, length).trim();
  if (!raw) return 0;
  if (!/^[0-7]+$/.test(raw)) {
    throw new Error(`Tar 头字段包含非八进制数字：${raw}`);
  }
  return Number.parseInt(raw, 8);
}

function parsePaxExtendedPath(paxBuf) {
  let pos = 0;
  let pathOverride = null;
  while (pos < paxBuf.length) {
    const spaceIdx = paxBuf.indexOf(0x20, pos);
    if (spaceIdx < 0) break;
    const lenStr = paxBuf.subarray(pos, spaceIdx).toString('ascii');
    const recLen = Number.parseInt(lenStr, 10);
    if (!Number.isInteger(recLen) || recLen <= 0 || pos + recLen > paxBuf.length) {
      break;
    }
    const line = paxBuf.subarray(spaceIdx + 1, pos + recLen - 1).toString('utf8');
    const eqIdx = line.indexOf('=');
    if (eqIdx > 0 && line.slice(0, eqIdx) === 'path') {
      pathOverride = line.slice(eqIdx + 1);
    }
    pos += recLen;
  }
  return pathOverride;
}

export function parseTarArchiveFiles(tarBuf) {
  if (!Buffer.isBuffer(tarBuf) || tarBuf.length % 512 !== 0) {
    throw new Error('Tar 归档字节长度不是 512 的整数倍');
  }
  const files = new Map();
  let offset = 0;
  let nextPaxPath = null;
  let nextGnuLongPath = null;

  while (offset + 512 <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + 512);
    offset += 512;
    if (header.every((b) => b === 0)) {
      break;
    }

    const namePart = readTarAsciiString(header, 0, 100);
    const prefixPart = readTarAsciiString(header, 345, 155);
    const headerSize = (header[124] & 0x80) !== 0
      ? Number(
          header.subarray(125, 136).reduce((acc, byte) => (acc << 8n) | BigInt(byte), 0n),
        )
      : readTarOctalNumber(header, 124, 12);
    const typeFlag = header[156] === 0 ? '0' : String.fromCharCode(header[156]);
    const dataEnd = offset + headerSize;
    if (dataEnd > tarBuf.length) {
      throw new Error(`Tar 条目越界：${namePart}`);
    }
    const dataBuf = tarBuf.subarray(offset, dataEnd);
    const paddedBlocks = Math.ceil(headerSize / 512) * 512;
    offset += paddedBlocks;

    if (typeFlag === 'x') {
      nextPaxPath = parsePaxExtendedPath(dataBuf) ?? nextPaxPath;
      continue;
    }
    if (typeFlag === 'g') {
      continue;
    }
    if (typeFlag === 'L') {
      nextGnuLongPath = dataBuf.toString('utf8').replace(/\0+$/, '');
      continue;
    }

    const rawPath = nextPaxPath ?? nextGnuLongPath ?? (prefixPart ? `${prefixPart}/${namePart}` : namePart);
    nextPaxPath = null;
    nextGnuLongPath = null;

    if (typeFlag === '1' || typeFlag === '2') {
      throw new Error(`原生包 tar 归档包含不受支持的链接条目（type=${typeFlag}）：${rawPath}`);
    }
    if (typeFlag === '5') {
      continue;
    }
    if (typeFlag !== '0') {
      continue;
    }

    let normalized = rawPath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
    if (normalized.startsWith('package/')) {
      normalized = normalized.slice('package/'.length);
    }
    if (!isSafeManifestRelPath(normalized)) {
      throw new Error(`原生包 tar 归档包含非法路径：${rawPath}`);
    }
    if (files.has(normalized)) {
      throw new Error(`原生包 tar 归档包含重复路径：${normalized}`);
    }
    const sha256 = createHash('sha256').update(dataBuf).digest('hex').toLowerCase();
    files.set(normalized, { size: dataBuf.length, sha256 });
  }

  return files;
}

export function verifyTarballAndExtractFileDigests({ tgzPath, expectedIntegrity }) {
  const expected = parseSriIntegrity(expectedIntegrity);
  const tgzBuf = fs.readFileSync(tgzPath);
  const actualB64 = createHash('sha512').update(tgzBuf).digest('base64');
  const actualIntegrity = `sha512-${actualB64}`;
  if (actualB64 !== expected.base64) {
    throw new Error(
      `原生包 .tgz 完整性 integrity 校验失败（${path.basename(tgzPath)}）：actual=${actualIntegrity}, expected=${expectedIntegrity}`,
    );
  }
  const tarBuf = gunzipSync(tgzBuf);
  const files = parseTarArchiveFiles(tarBuf);
  return {
    size: tgzBuf.length,
    integrity: actualIntegrity,
    files,
  };
}

export function formatRollbackTimestamp(now = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}-` +
    `${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`
  );
}

export function buildPreInstallRollbackTagName({ version, headSha, now = new Date() }) {
  const cleanVersion = String(version ?? '').trim().replace(/[^0-9A-Za-z._-]/g, '');
  if (!cleanVersion) {
    throw new Error('Missing valid version for pre-install rollback tag');
  }
  const cleanSha = String(headSha ?? '').trim();
  if (!/^[0-9a-f]{7,40}$/i.test(cleanSha)) {
    throw new Error(`Invalid HEAD SHA for pre-install rollback tag: ${cleanSha}`);
  }
  const shortSha = cleanSha.slice(0, 7).toLowerCase();
  const stamp = formatRollbackTimestamp(now);
  return `pre-install-v${cleanVersion}-${stamp}-${shortSha}`;
}

export function buildPreInstallRollbackAnnotation({
  setupFile,
  setupSha256,
  headSha,
  headTreeSha,
  installDir,
  timestamp,
}) {
  const lines = [
    'Pre-install local rollback tag (local only, never pushed)',
    `setupFile: ${setupFile}`,
    `setupSha256: ${setupSha256}`,
    `headSha: ${headSha}`,
  ];
  if (headTreeSha) {
    lines.push(`headTreeSha: ${headTreeSha}`);
  }
  lines.push(`installDir: ${installDir}`, `timestamp: ${timestamp}`);
  return lines.join('\n');
}

export function readGitHeadSha(cwd, runGit = spawnSync) {
  const res = runGit('git', ['rev-parse', 'HEAD'], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
  });
  if (res.error || res.status !== 0) {
    const errText = res.error?.message || res.stderr?.trim() || `git rev-parse HEAD exited with ${res.status}`;
    return { ok: false, headSha: null, error: errText };
  }
  const headSha = String(res.stdout ?? '').trim();
  if (!/^[0-9a-f]{7,40}$/i.test(headSha)) {
    return { ok: false, headSha: null, error: `Unexpected git HEAD SHA: ${headSha}` };
  }
  return { ok: true, headSha, error: null };
}

export function readGitHeadTreeSha(cwd, runGit = spawnSync, ref = 'HEAD') {
  const res = runGit('git', ['rev-parse', `${ref}^{tree}`], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
  });
  if (res.error || res.status !== 0) {
    const errText =
      res.error?.message || res.stderr?.trim() || `git rev-parse ${ref}^{tree} exited with ${res.status}`;
    return { ok: false, treeSha: null, error: errText };
  }
  const treeSha = String(res.stdout ?? '').trim();
  if (!/^[0-9a-f]{7,64}$/i.test(treeSha)) {
    return { ok: false, treeSha: null, error: `Unexpected git tree SHA for ${ref}: ${treeSha}` };
  }
  return { ok: true, treeSha, error: null };
}

export function assertCleanTrackedTreeForInstall(cwd, runGit = spawnSync) {
  const statusRes = runGit('git', ['status', '--porcelain', '--untracked-files=all'], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
  });
  if (statusRes.error || statusRes.status !== 0) {
    const errText =
      statusRes.error?.message ||
      statusRes.stderr?.trim() ||
      `git status --porcelain --untracked-files=all exited with ${statusRes.status}`;
    throw new Error(`无法校验构建输入工作树状态（fail-closed 拒装）：${errText}`);
  }
  const dirtyLines = String(statusRes.stdout ?? '')
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter(Boolean)
    .filter((line) => {
      // 仅豁免本地 Vitest 运行缓存目录（非安装包收集输入），其余所有已跟踪/未跟踪条目一律拦截
      const rel = line.slice(3).trim().replace(/^"(.*)"$/, '$1').replace(/\\/g, '/');
      return rel !== '.vitest' && rel !== '.vitest/' && !rel.startsWith('.vitest/');
    });
  if (dirtyLines.length > 0) {
    throw new Error(
      `工作树或暂存区存在未提交改动或未跟踪文件（可能进入安装包），拒绝构建与覆装：\n${dirtyLines.join('\n')}`,
    );
  }

  const diffRes = runGit('git', ['diff', '--quiet', 'HEAD'], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
  });
  if (diffRes.error || diffRes.status !== 0) {
    const errText =
      diffRes.error?.message || diffRes.stderr?.trim() || `git diff --quiet HEAD exited with ${diffRes.status}`;
    throw new Error(`工作树相对 HEAD 存在未提交改动，拒绝构建与覆装：${errText}`);
  }

  const cachedDiffRes = runGit('git', ['diff', '--cached', '--quiet', 'HEAD'], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
  });
  if (cachedDiffRes.error || cachedDiffRes.status !== 0) {
    const errText =
      cachedDiffRes.error?.message ||
      cachedDiffRes.stderr?.trim() ||
      `git diff --cached --quiet HEAD exited with ${cachedDiffRes.status}`;
    throw new Error(`暂存区相对 HEAD 存在未提交改动，拒绝构建与覆装：${errText}`);
  }

  return { ok: true, dirtyEntries: [] };
}

export function assertPackagedOfficialPluginsMatchLockedHead({
  cwd,
  releaseDir,
  headSha,
  officialPackedDirOverride = null,
  runGit = spawnSync,
  npmCacheDir = resolveDefaultNpmCacheDir(),
  requireTarballIntegrity = false,
}) {
  const officialPackedDir = officialPackedDirOverride
    ? path.resolve(officialPackedDirOverride)
    : path.join(releaseDir, 'win-unpacked', 'resources', 'official-plugins');
  if (!fs.existsSync(officialPackedDir)) {
    throw new Error(`打包产物缺少 official-plugins 目录（${officialPackedDir}），无法校验构建输入完整性`);
  }

  // S30：从锁定提交读取真实的 electron-builder.yml、package-lock.json 与独立原生清单 native-deps-manifest.json
  const ymlRes = runGit('git', ['show', `${headSha}:electron-builder.yml`], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
  });
  if (ymlRes.error || ymlRes.status !== 0) {
    throw new Error(
      `无法读取锁定提交 ${headSha} 的 electron-builder.yml：${ymlRes.stderr || ymlRes.error?.message}`,
    );
  }
  const { sourceRules, nodeModuleRules } = parseOfficialPluginExtraResources(ymlRes.stdout);
  if (sourceRules.length === 0) {
    throw new Error(`锁定提交 ${headSha} 的 electron-builder.yml 未解析出官方插件打包规则`);
  }

  const expectedByRel = new Map();
  for (const rule of sourceRules) {
    const lsRes = runGit('git', ['ls-tree', '-r', '-z', headSha, '--', rule.from], {
      cwd,
      encoding: 'utf8',
      windowsHide: true,
    });
    if (lsRes.error || lsRes.status !== 0) {
      throw new Error(`无法读取锁定提交 ${headSha} 下 ${rule.from} 清单：${lsRes.stderr || lsRes.error?.message}`);
    }
    const prefixWithSlash = `${rule.from}/`;
    const entries = String(lsRes.stdout ?? '').split('\0').filter(Boolean);
    for (const entry of entries) {
      const tabIdx = entry.indexOf('\t');
      if (tabIdx < 0) continue;
      const meta = entry.slice(0, tabIdx).trim().split(/\s+/);
      const blobSha = meta[2];
      const gitRel = entry.slice(tabIdx + 1).replace(/\\/g, '/');
      if (!blobSha || !gitRel.startsWith(prefixWithSlash)) continue;
      const relInFrom = gitRel.slice(prefixWithSlash.length);
      if (!matchesBuilderFilter(relInFrom, rule.filter)) {
        continue;
      }
      expectedByRel.set(`${rule.relDest}/${relInFrom}`, blobSha.toLowerCase());
    }
  }
  if (expectedByRel.size === 0) {
    throw new Error(`锁定提交 ${headSha} 下官方插件预期打包文件集合为空`);
  }

  const expectedNodeModuleVersions = new Map();
  let lockedManifest = null;
  if (nodeModuleRules.length > 0) {
    const lockRes = runGit('git', ['show', `${headSha}:plugins/voice-input/package-lock.json`], {
      cwd,
      encoding: 'utf8',
      windowsHide: true,
    });
    if (lockRes.error || lockRes.status !== 0) {
      throw new Error(
        `无法读取锁定提交 ${headSha} 的 plugins/voice-input/package-lock.json：${lockRes.stderr || lockRes.error?.message}`,
      );
    }
    let lockJson;
    try {
      lockJson = JSON.parse(String(lockRes.stdout ?? '{}'));
    } catch (err) {
      throw new Error(
        `锁定提交 ${headSha} 的 voice-input package-lock.json 解析失败：${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
    const pkgs = lockJson?.packages ?? {};

    const manifestRes = runGit('git', ['show', `${headSha}:${NATIVE_DEPS_MANIFEST_REL_PATH}`], {
      cwd,
      encoding: 'utf8',
      windowsHide: true,
    });
    if (manifestRes.error || manifestRes.status !== 0) {
      throw new Error(
        `无法读取锁定提交 ${headSha} 的独立原生清单 ${NATIVE_DEPS_MANIFEST_REL_PATH}：${manifestRes.stderr || manifestRes.error?.message}`,
      );
    }
    try {
      lockedManifest = JSON.parse(String(manifestRes.stdout ?? '{}'));
    } catch (err) {
      throw new Error(
        `锁定提交 ${headSha} 的 ${NATIVE_DEPS_MANIFEST_REL_PATH} 解析失败：${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
    if (!lockedManifest || lockedManifest.schemaVersion !== 1 || typeof lockedManifest.packages !== 'object') {
      throw new Error(`锁定提交 ${headSha} 的 ${NATIVE_DEPS_MANIFEST_REL_PATH} 结构无效`);
    }

    for (const rule of nodeModuleRules) {
      const lockedEntry = pkgs[`node_modules/${rule.packageName}`];
      if (!lockedEntry || typeof lockedEntry.version !== 'string' || !lockedEntry.version.trim()) {
        throw new Error(`package-lock.json 缺少官方插件原生依赖锁定版本：${rule.packageName}`);
      }
      if (typeof lockedEntry.integrity !== 'string' || !lockedEntry.integrity.trim().startsWith('sha512-')) {
        throw new Error(`package-lock.json 缺少有效的 sha512 integrity：${rule.packageName}`);
      }
      expectedNodeModuleVersions.set(rule.relDest, {
        rule,
        packageName: rule.packageName,
        version: lockedEntry.version.trim(),
        integrity: lockedEntry.integrity.trim(),
      });
    }
  }

  const nodeModuleErrors = [];
  const expectedNmParents = new Set(
    nodeModuleRules.map((rule) => rule.relDest.slice(0, rule.relDest.indexOf('/node_modules/') + '/node_modules'.length)),
  );

  for (const nmRelParent of expectedNmParents) {
    const nmDirAbs = path.join(officialPackedDir, nmRelParent);
    if (!fs.existsSync(nmDirAbs) || !fs.statSync(nmDirAbs).isDirectory()) {
      nodeModuleErrors.push(`缺少预编译依赖目录：${nmRelParent}`);
      continue;
    }
    const allowedPkgNames = new Set(
      nodeModuleRules
        .filter((r) => r.relDest.startsWith(`${nmRelParent}/`))
        .map((r) => r.packageName),
    );
    for (const dirent of fs.readdirSync(nmDirAbs, { withFileTypes: true })) {
      if (dirent.isSymbolicLink() || !dirent.isDirectory() || !allowedPkgNames.has(dirent.name)) {
        nodeModuleErrors.push(`存在未声明的 node_modules 条目：${nmRelParent}/${dirent.name}`);
      }
    }
  }

  let nativeFilesVerified = 0;
  const tarballVerifiedPackages = [];
  for (const [relDest, expectedPkg] of expectedNodeModuleVersions.entries()) {
    const pkgDir = path.join(officialPackedDir, relDest);
    const pkgJsonPath = path.join(pkgDir, 'package.json');

    let packedStat;
    try {
      packedStat = fs.lstatSync(pkgDir);
    } catch {
      packedStat = null;
    }
    if (!packedStat || packedStat.isSymbolicLink() || !packedStat.isDirectory()) {
      nodeModuleErrors.push(`缺少锁定原生依赖包目录：${relDest}`);
      continue;
    }
    if (!fs.existsSync(pkgJsonPath) || !fs.statSync(pkgJsonPath).isFile()) {
      nodeModuleErrors.push(`原生依赖包缺少 package.json：${relDest}`);
      continue;
    }

    const manifestPkg = lockedManifest?.packages?.[expectedPkg.packageName];
    if (!manifestPkg || typeof manifestPkg !== 'object' || typeof manifestPkg.files !== 'object' || !manifestPkg.files) {
      nodeModuleErrors.push(`独立原生清单缺少依赖包登记：${expectedPkg.packageName}`);
      continue;
    }
    if (manifestPkg.version !== expectedPkg.version) {
      nodeModuleErrors.push(
        `独立原生清单版本与 package-lock.json 不一致：${expectedPkg.packageName} manifest=${manifestPkg.version} lock=${expectedPkg.version}`,
      );
      continue;
    }
    if (manifestPkg.integrity !== expectedPkg.integrity) {
      nodeModuleErrors.push(
        `独立原生清单 integrity 与 package-lock.json 不一致：${expectedPkg.packageName}`,
      );
      continue;
    }

    const allManifestKeys = Object.keys(manifestPkg.files);
    if (manifestPkg.fileCount !== allManifestKeys.length || allManifestKeys.length === 0) {
      nodeModuleErrors.push(`独立原生清单 fileCount 与文件集合不匹配：${expectedPkg.packageName}`);
      continue;
    }

    const expectedNativeFiles = new Map();
    let manifestMalformed = false;
    for (const relFile of allManifestKeys) {
      const meta = manifestPkg.files[relFile];
      if (
        !isSafeManifestRelPath(relFile) ||
        !meta ||
        typeof meta !== 'object' ||
        typeof meta.size !== 'number' ||
        !Number.isSafeInteger(meta.size) ||
        meta.size < 0 ||
        typeof meta.sha256 !== 'string' ||
        !/^[0-9a-f]{64}$/i.test(meta.sha256)
      ) {
        nodeModuleErrors.push(`独立原生清单条目元数据无效：${expectedPkg.packageName}/${relFile}`);
        manifestMalformed = true;
        break;
      }
      if (expectedPkg.rule.filter.length === 0 || matchesBuilderFilter(relFile, expectedPkg.rule.filter)) {
        expectedNativeFiles.set(relFile, {
          size: meta.size,
          sha256: meta.sha256.toLowerCase(),
        });
      }
    }
    if (manifestMalformed || expectedNativeFiles.size === 0) {
      if (!manifestMalformed) {
        nodeModuleErrors.push(`独立原生清单筛选后预期文件集合为空：${expectedPkg.packageName}`);
      }
      continue;
    }

    let tgzPath;
    try {
      tgzPath = npmCacheDir ? resolveNpmCacheTarballPath(npmCacheDir, expectedPkg.integrity) : null;
    } catch (err) {
      nodeModuleErrors.push(err instanceof Error ? err.message : String(err));
      continue;
    }
    if (tgzPath && fs.existsSync(tgzPath)) {
      try {
        const tarRes = verifyTarballAndExtractFileDigests({
          tgzPath,
          expectedIntegrity: expectedPkg.integrity,
        });
        let tarMismatch = false;
        for (const [relFile, expDigest] of expectedNativeFiles.entries()) {
          const tarDigest = tarRes.files.get(relFile);
          if (!tarDigest || tarDigest.size !== expDigest.size || tarDigest.sha256 !== expDigest.sha256) {
            nodeModuleErrors.push(
              `独立原生清单与 .tgz 原包解包内容不一致：${expectedPkg.packageName}/${relFile}`,
            );
            tarMismatch = true;
            break;
          }
        }
        if (!tarMismatch) {
          for (const relFile of tarRes.files.keys()) {
            if (
              (expectedPkg.rule.filter.length === 0 || matchesBuilderFilter(relFile, expectedPkg.rule.filter)) &&
              !expectedNativeFiles.has(relFile)
            ) {
              nodeModuleErrors.push(
                `.tgz 原包存在未登记进独立原生清单的文件：${expectedPkg.packageName}/${relFile}`,
              );
              tarMismatch = true;
              break;
            }
          }
        }
        if (!tarMismatch) {
          tarballVerifiedPackages.push(expectedPkg.packageName);
        }
      } catch (err) {
        nodeModuleErrors.push(err instanceof Error ? err.message : String(err));
        continue;
      }
    } else if (requireTarballIntegrity) {
      nodeModuleErrors.push(
        `缺少与 package-lock.json integrity 匹配的上游原生包 .tgz 缓存：${expectedPkg.packageName}`,
      );
      continue;
    }

    let packedPkgMeta;
    try {
      packedPkgMeta = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
      if (packedPkgMeta.name !== expectedPkg.packageName || packedPkgMeta.version !== expectedPkg.version) {
        nodeModuleErrors.push(
          `原生依赖版本不匹配：${relDest} actual=${packedPkgMeta.name}@${packedPkgMeta.version} expected=${expectedPkg.packageName}@${expectedPkg.version}`,
        );
      }
    } catch (err) {
      nodeModuleErrors.push(
        `读取原生依赖 package.json 失败（${relDest}）：${err instanceof Error ? err.message : String(err)}`,
      );
      continue;
    }

    let packedNativeFiles;
    try {
      packedNativeFiles = collectDirectoryFilesWithDigest(pkgDir, []);
    } catch (err) {
      nodeModuleErrors.push(
        `扫描原生依赖运行文件失败（${relDest}）：${err instanceof Error ? err.message : String(err)}`,
      );
      continue;
    }

    const requiredFiles = new Set(REQUIRED_NATIVE_PACKAGE_FILES[expectedPkg.packageName] ?? ['package.json']);
    if (typeof packedPkgMeta?.main === 'string' && packedPkgMeta.main.trim()) {
      const normalizedMain = packedPkgMeta.main.trim().replace(/\\/g, '/').replace(/^\.\//, '');
      if (normalizedMain && !normalizedMain.startsWith('..')) {
        requiredFiles.add(normalizedMain);
      }
    }
    for (const reqFile of requiredFiles) {
      if (!expectedNativeFiles.has(reqFile)) {
        nodeModuleErrors.push(`独立原生清单缺少必备原生运行文件：${expectedPkg.packageName}/${reqFile}`);
      }
      if (!packedNativeFiles.has(reqFile)) {
        nodeModuleErrors.push(`缺少必备原生运行文件：${relDest}/${reqFile}`);
      }
    }

    for (const [relFile, expectedDigest] of expectedNativeFiles.entries()) {
      const packedDigest = packedNativeFiles.get(relFile);
      if (!packedDigest) {
        nodeModuleErrors.push(`漏包原生运行文件：${relDest}/${relFile}`);
      } else if (packedDigest.size !== expectedDigest.size || packedDigest.sha256 !== expectedDigest.sha256) {
        nodeModuleErrors.push(
          `原生运行文件 SHA-256 不一致：${relDest}/${relFile} (packed=${packedDigest.sha256}, locked=${expectedDigest.sha256})`,
        );
      } else {
        nativeFilesVerified += 1;
      }
    }
    for (const relFile of packedNativeFiles.keys()) {
      if (!expectedNativeFiles.has(relFile)) {
        nodeModuleErrors.push(`存在额外未登记原生文件：${relDest}/${relFile}`);
      }
    }
  }

  const unexpectedFiles = [];
  const mismatchedFiles = [];
  const verifiedFiles = new Set();

  const walkPacked = (dir, relPrefix) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const fullPath = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        unexpectedFiles.push(`${rel} (symlink)`);
        continue;
      }
      if (entry.isDirectory()) {
        if (expectedNmParents.has(rel)) continue;
        walkPacked(fullPath, rel);
      } else if (entry.isFile()) {
        const expectedSha = expectedByRel.get(rel);
        if (!expectedSha) {
          unexpectedFiles.push(rel);
          continue;
        }
        const actualSha = computeGitBlobSha1(fullPath).toLowerCase();
        if (actualSha !== expectedSha) {
          mismatchedFiles.push(`${rel} (packed=${actualSha}, locked=${expectedSha})`);
        } else {
          verifiedFiles.add(rel);
        }
      }
    }
  };
  walkPacked(officialPackedDir, '');

  const missingFiles = [...expectedByRel.keys()].filter(
    (rel) => !verifiedFiles.has(rel) && !mismatchedFiles.some((m) => m.startsWith(`${rel} `)),
  );

  const problems = [];
  if (unexpectedFiles.length > 0) {
    problems.push(`未在锁定提交 ${headSha} 打包规则登记的额外文件：${unexpectedFiles.join(', ')}`);
  }
  if (missingFiles.length > 0) {
    problems.push(`漏包锁定提交 ${headSha} 应收集的官方插件文件：${missingFiles.join(', ')}`);
  }
  if (mismatchedFiles.length > 0) {
    problems.push(`官方插件产物内容与锁定提交 ${headSha} Git blob SHA 不一致：${mismatchedFiles.join('; ')}`);
  }
  if (nodeModuleErrors.length > 0) {
    problems.push(`官方插件预编译原生依赖校验失败：${nodeModuleErrors.join('; ')}`);
  }
  if (problems.length > 0) {
    throw new Error(`安装包 official-plugins 一致性校验失败：\n${problems.join('\n')}`);
  }
  return {
    ok: true,
    checkedCount: verifiedFiles.size,
    expectedCount: expectedByRel.size,
    nodeModulesVerified: expectedNodeModuleVersions.size,
    nativeFilesVerified,
    nativeBaselineSource: `git-locked:${NATIVE_DEPS_MANIFEST_REL_PATH}`,
    tarballIntegrityVerified:
      expectedNodeModuleVersions.size > 0 &&
      tarballVerifiedPackages.length === expectedNodeModuleVersions.size,
    tarballVerifiedPackages,
  };
}

export function createPreInstallRollbackTag({
  cwd,
  version,
  headSha,
  headTreeSha,
  setupFile,
  setupSha256,
  installDir,
  now = new Date(),
  runGit = spawnSync,
}) {
  let resolvedHeadSha = headSha;
  if (!resolvedHeadSha) {
    const headRes = readGitHeadSha(cwd, runGit);
    if (!headRes.ok) {
      return {
        ok: false,
        tagName: null,
        headSha: null,
        headTreeSha: null,
        timestamp: now.toISOString(),
        error: headRes.error,
      };
    }
    resolvedHeadSha = headRes.headSha;
  }

  let resolvedHeadTreeSha = headTreeSha;
  if (!resolvedHeadTreeSha) {
    const treeRes = readGitHeadTreeSha(cwd, runGit, resolvedHeadSha);
    if (!treeRes.ok) {
      return {
        ok: false,
        tagName: null,
        headSha: resolvedHeadSha,
        headTreeSha: null,
        timestamp: now.toISOString(),
        error: treeRes.error,
      };
    }
    resolvedHeadTreeSha = treeRes.treeSha;
  }

  if (!setupFile || !setupSha256) {
    return {
      ok: false,
      tagName: null,
      headSha: resolvedHeadSha,
      headTreeSha: resolvedHeadTreeSha,
      timestamp: now.toISOString(),
      error: 'Missing setupFile or setupSha256 for rollback tag annotation',
    };
  }

  let tagName;
  try {
    tagName = buildPreInstallRollbackTagName({ version, headSha: resolvedHeadSha, now });
  } catch (err) {
    return {
      ok: false,
      tagName: null,
      headSha: resolvedHeadSha,
      headTreeSha: resolvedHeadTreeSha,
      timestamp: now.toISOString(),
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const timestamp = now.toISOString();
  const annotation = buildPreInstallRollbackAnnotation({
    setupFile,
    setupSha256,
    headSha: resolvedHeadSha,
    headTreeSha: resolvedHeadTreeSha,
    installDir,
    timestamp,
  });

  const tagRes = runGit(
    'git',
    [
      '-c',
      `user.name=${GIT_TAG_USER_NAME}`,
      '-c',
      `user.email=${GIT_TAG_USER_EMAIL}`,
      'tag',
      '-a',
      tagName,
      resolvedHeadSha,
      '-m',
      annotation,
    ],
    {
      cwd,
      encoding: 'utf8',
      windowsHide: true,
    },
  );

  if (tagRes.error || tagRes.status !== 0) {
    const errText =
      tagRes.error?.message || tagRes.stderr?.trim() || `git tag exited with code ${tagRes.status}`;
    return {
      ok: false,
      tagName,
      headSha: resolvedHeadSha,
      headTreeSha: resolvedHeadTreeSha,
      timestamp,
      annotation,
      error: errText,
    };
  }

  return {
    ok: true,
    tagName,
    headSha: resolvedHeadSha,
    headTreeSha: resolvedHeadTreeSha,
    timestamp,
    annotation,
    error: null,
  };
}

const APP_ID_SHELL_REFRESH_SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function normalizeWinLookupPath(rawPath) {
  if (typeof rawPath !== 'string') return '';
  const trimmed = rawPath.trim();
  if (!trimmed) return '';
  return path.win32.resolve(trimmed).toLowerCase();
}

export function verifyExecutableEmbedsIcoEntries(exePath, icoPath) {
  if (!exePath || !fs.existsSync(exePath)) {
    return {
      ok: false,
      totalEntries: 0,
      matchedEntries: 0,
      missingSizes: [],
      allPlanesOne: false,
      sizes: [],
      error: `可执行文件不存在：${String(exePath)}`,
    };
  }
  if (!icoPath || !fs.existsSync(icoPath)) {
    return {
      ok: false,
      totalEntries: 0,
      matchedEntries: 0,
      missingSizes: [],
      allPlanesOne: false,
      sizes: [],
      error: `ICO 文件不存在：${String(icoPath)}`,
    };
  }
  const icoBuf = fs.readFileSync(icoPath);
  if (icoBuf.length < 6) {
    return {
      ok: false,
      totalEntries: 0,
      matchedEntries: 0,
      missingSizes: [],
      allPlanesOne: false,
      sizes: [],
      error: 'ICO 文件头长度不足 6 字节',
    };
  }
  const reserved = icoBuf.readUInt16LE(0);
  const type = icoBuf.readUInt16LE(2);
  const count = icoBuf.readUInt16LE(4);
  if (reserved !== 0 || type !== 1 || count < 1 || icoBuf.length < 6 + count * 16) {
    return {
      ok: false,
      totalEntries: count,
      matchedEntries: 0,
      missingSizes: [],
      allPlanesOne: false,
      sizes: [],
      error: `无效的 ICO 目录头（reserved=${reserved}, type=${type}, count=${count}）`,
    };
  }

  const exeBuf = fs.readFileSync(exePath);
  const entries = [];
  const missingSizes = [];
  let matchedEntries = 0;
  let invalidSlices = 0;

  for (let i = 0; i < count; i += 1) {
    const base = 6 + i * 16;
    const width = icoBuf.readUInt8(base) || 256;
    const height = icoBuf.readUInt8(base + 1) || 256;
    const planes = icoBuf.readUInt16LE(base + 4);
    const bpp = icoBuf.readUInt16LE(base + 6);
    const size = icoBuf.readUInt32LE(base + 8);
    const offset = icoBuf.readUInt32LE(base + 12);
    const label = `${width}x${height}`;
    entries.push({ width, height, planes, bpp, size, offset, label });

    if (size === 0 || offset < 6 + count * 16 || offset + size > icoBuf.length) {
      invalidSlices += 1;
      missingSizes.push(label);
      continue;
    }
    const slice = icoBuf.subarray(offset, offset + size);
    if (exeBuf.indexOf(slice) !== -1) {
      matchedEntries += 1;
    } else {
      missingSizes.push(label);
    }
  }

  const allPlanesOne = entries.length > 0 && entries.every((e) => e.planes === 1);
  return {
    ok: entries.length >= 1 && matchedEntries === entries.length && allPlanesOne && invalidSlices === 0,
    totalEntries: entries.length,
    matchedEntries,
    missingSizes,
    allPlanesOne,
    sizes: entries.map((e) => e.label),
  };
}

export function evaluateStartMenuAppIdIntegrity({
  appId,
  expectedExePath,
  expectedName,
  shortcuts = [],
  appsFolderEntries = [],
}) {
  const expectedNorm = normalizeWinLookupPath(expectedExePath);
  const targetAppIdLower = String(appId ?? '').toLowerCase();
  const matchingShortcuts = [];
  const conflictingShortcuts = [];
  const issues = [];

  for (const sc of shortcuts) {
    const normTarget = normalizeWinLookupPath(sc?.targetPath);
    const targetExists = sc?.targetExists === true;
    const row = {
      lnkPath: sc?.lnkPath ?? '',
      targetPath: sc?.targetPath ?? '',
      targetExists,
    };
    if (targetExists && normTarget && normTarget === expectedNorm) {
      matchingShortcuts.push(row);
    } else {
      conflictingShortcuts.push(row);
      issues.push(
        `发现抢占 ${appId} 的异常开始菜单快捷方式：${row.lnkPath} -> ${row.targetPath || '<empty>'} (exists=${targetExists})`,
      );
    }
  }

  if (matchingShortcuts.length === 0) {
    issues.push(`未找到指向 ${expectedExePath} 且目标存在的 ${appId} 开始菜单快捷方式`);
  }

  const matchedApps = appsFolderEntries.filter(
    (entry) => String(entry?.appId ?? '').toLowerCase() === targetAppIdLower,
  );
  if (matchedApps.length === 0) {
    issues.push(`shell:AppsFolder 中未解析到 ${appId} 条目`);
  }
  for (const entry of matchedApps) {
    if (entry.name !== expectedName) {
      issues.push(`AppsFolder 条目名称异常：预期 ${expectedName}，实际 ${String(entry.name)}`);
    }
    const normEntryTarget = normalizeWinLookupPath(entry.targetPath);
    if (normEntryTarget && normEntryTarget !== expectedNorm) {
      issues.push(`AppsFolder 目标路径异常：预期 ${expectedExePath}，实际 ${String(entry.targetPath)}`);
    }
  }

  return {
    ok: issues.length === 0,
    issues,
    matchingShortcuts,
    conflictingShortcuts,
    appsFolderEntries: matchedApps,
  };
}

export function verifyStartMenuAppIdIntegrity({
  appId,
  expectedExePath,
  expectedName,
  retryCount = 3,
  retryDelayMs = 1000,
}) {
  if (process.platform !== 'win32') {
    return {
      ok: true,
      skipped: true,
      issues: [],
      matchingShortcuts: [],
      conflictingShortcuts: [],
      appsFolderEntries: [],
    };
  }

  const psScript = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$appId = $env:JSLL_CHECK_APP_ID
$needleU = [System.Text.Encoding]::Unicode.GetBytes($appId)
$needleA = [System.Text.Encoding]::ASCII.GetBytes($appId)
function Test-ByteSeq([byte[]]$hay, [byte[]]$pat) {
  if ($pat.Length -eq 0 -or $hay.Length -lt $pat.Length) { return $false }
  for ($i = 0; $i -le ($hay.Length - $pat.Length); $i++) {
    $ok = $true
    for ($j = 0; $j -lt $pat.Length; $j++) {
      if ($hay[$i + $j] -ne $pat[$j]) { $ok = $false; break }
    }
    if ($ok) { return $true }
  }
  return $false
}
$wsh = New-Object -ComObject WScript.Shell
$shortcuts = @()
$roots = @(
  (Join-Path $env:APPDATA 'Microsoft\\Windows\\Start Menu'),
  (Join-Path $env:ProgramData 'Microsoft\\Windows\\Start Menu')
)
foreach ($root in $roots) {
  if (Test-Path -LiteralPath $root) {
    Get-ChildItem -LiteralPath $root -Recurse -Filter '*.lnk' -ErrorAction SilentlyContinue | ForEach-Object {
      $bytes = [System.IO.File]::ReadAllBytes($_.FullName)
      if ((Test-ByteSeq $bytes $needleU) -or (Test-ByteSeq $bytes $needleA)) {
        $sc = $wsh.CreateShortcut($_.FullName)
        $tp = [string]$sc.TargetPath
        $exists = if ($tp) { Test-Path -LiteralPath $tp } else { $false }
        $shortcuts += [PSCustomObject]@{ lnkPath = $_.FullName; targetPath = $tp; targetExists = $exists }
      }
    }
  }
}
$appsFolderEntries = @()
$shell = New-Object -ComObject Shell.Application
$af = $shell.NameSpace('shell:AppsFolder')
if ($af) {
  foreach ($item in $af.Items()) {
    $itemAppId = [string]$item.ExtendedProperty('System.AppUserModel.ID')
    if ($item.Path -eq $appId -or $itemAppId -eq $appId) {
      $appsFolderEntries += [PSCustomObject]@{
        name = [string]$item.Name
        appId = if ($itemAppId) { $itemAppId } else { [string]$item.Path }
        targetPath = [string]$item.ExtendedProperty('System.Link.TargetParsingPath')
      }
    }
  }
}
[PSCustomObject]@{
  shortcuts = $shortcuts
  appsFolderEntries = $appsFolderEntries
} | ConvertTo-Json -Depth 4 -Compress
`;

  const refreshPs = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class JsllAppIdNotify {
  [DllImport("shell32.dll", EntryPoint = "SHChangeNotify")]
  public static extern void Notify(uint e, uint f, IntPtr d1, IntPtr d2);
}
"@
[JsllAppIdNotify]::Notify(0x08000000, 0x1000, [IntPtr]::Zero, [IntPtr]::Zero)
`;

  let lastEval = null;
  const maxAttempts = Math.max(1, retryCount);
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const res = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psScript],
      {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 30_000,
        env: { ...process.env, JSLL_CHECK_APP_ID: appId },
      },
    );
    if (res.error || res.status !== 0) {
      lastEval = {
        ok: false,
        issues: [`PowerShell 查询 AppsFolder 失败（exit=${res.status ?? 'null'}）：${res.error?.message || res.stderr}`],
        matchingShortcuts: [],
        conflictingShortcuts: [],
        appsFolderEntries: [],
      };
    } else {
      try {
        const parsed = JSON.parse((res.stdout ?? '').trim() || '{}');
        const shortcuts = Array.isArray(parsed.shortcuts)
          ? parsed.shortcuts
          : parsed.shortcuts
            ? [parsed.shortcuts]
            : [];
        const appsFolderEntries = Array.isArray(parsed.appsFolderEntries)
          ? parsed.appsFolderEntries
          : parsed.appsFolderEntries
            ? [parsed.appsFolderEntries]
            : [];
        lastEval = evaluateStartMenuAppIdIntegrity({
          appId,
          expectedExePath,
          expectedName,
          shortcuts,
          appsFolderEntries,
        });
      } catch (err) {
        lastEval = {
          ok: false,
          issues: [`解析 AppsFolder 查询 JSON 失败：${err instanceof Error ? err.message : String(err)}`],
          matchingShortcuts: [],
          conflictingShortcuts: [],
          appsFolderEntries: [],
        };
      }
    }

    if (lastEval.ok || attempt >= maxAttempts) {
      return lastEval;
    }

    try {
      spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', refreshPs], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 15_000,
      });
    } catch {
      // ignore refresh notify error before retry
    }
    if (retryDelayMs > 0) {
      Atomics.wait(APP_ID_SHELL_REFRESH_SLEEP_BUF, 0, 0, retryDelayMs);
    }
  }
  return lastEval;
}

export function validateInstallCliFlags(argv = []) {
  const skipTag = argv.includes('--skip-tag');
  const dryRun = argv.includes('--dry-run');
  if (new Set(argv).size !== argv.length || argv.some(arg => !['--dry-run', '--skip-tag'].includes(arg))) {
    return { ok: false, skipTag, dryRun, error: '覆装参数重复或不支持' };
  }
  if (skipTag && !dryRun) {
    return {
      ok: false,
      skipTag,
      dryRun,
      error:
        '禁止在未传 --dry-run 时使用 --skip-tag 绕过覆装前本地回退 Git Tag（真实覆装必须建立回退标签）',
    };
  }
  return { ok: true, skipTag, dryRun, error: null };
}

/**
 * 覆装前强制制品许可门禁（可直接供隔离测试在“零安装动作”前提下验证防绕过）：
 * 核验 Stage 2 artifact-license.json 回执、实时解包产物、经内核锁定的 Setup.exe 内部 app-64.7z 完整载荷
 * 与锁定提交、政策及哈希逐项一致；任一不符即在建标和启动 setup.exe 之前抛错拒绝。
 */
export function verifyPinnedInstallerPreInstall({
  rootDir,
  releaseDir,
  setupPath,
  setupSha256,
  portablePath = null,
  lockedHeadSha,
  lockedTreeSha,
  reviewSha256,
  receiptPath = null,
  policyPath = DEFAULT_INSTALL_RUNTIME_POLICY_PATH,
  manifestPath = undefined,
  trustedBinariesPath = undefined,
  allowRuntimeLgpl = false,
  autoVerifyRecordedPackages = true,
  extractPayloadFn = undefined,
  verifyStage1Fn = undefined,
}) {
  if (!setupPath || !fs.existsSync(setupPath)) {
    throw new Error(`Setup 安装包缺失：${String(setupPath)}`);
  }
  if (!setupSha256 || !/^[a-f0-9]{64}$/.test(setupSha256)) {
    throw new Error('verifyPinnedInstallerPreInstall 必须显式传入锁定的 Setup SHA-256');
  }
  const actualSetupSha256 = computeFileSha256(setupPath);
  if (actualSetupSha256 !== setupSha256) {
    throw new Error(`Setup 安装包哈希与锁定句柄不一致（期望=${setupSha256}，实际=${actualSetupSha256}）`);
  }
  return checkArtifactRelease(rootDir, {
    locked: { head: lockedHeadSha, tree: lockedTreeSha, digest: reviewSha256 },
    unpackedDir: path.join(releaseDir, 'win-unpacked'),
    setupPath,
    portablePath,
    receiptPath: receiptPath ?? path.join(rootDir, 'evidence', 'quality', lockedHeadSha, 'artifact-license.json'),
    policyPath,
    manifestPath,
    trustedBinariesPath,
    allowRuntimeLgpl,
    requireSetup: true,
    requirePortable: true,
    autoVerifyRecordedPackages,
    extractPayloadFn,
    verifyStage1Fn,
  });
}

export function runInstall(argv = process.argv.slice(2)) {
  const flagCheck = validateInstallCliFlags(argv);
  if (!flagCheck.ok) {
    console.error(`✗ ${flagCheck.error}`);
    process.exit(2);
  }
  const { skipTag, dryRun } = flagCheck;

  const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const work = ROOT;
  const appDir =
    process.env.M90_INSTALL_DIR ||
    path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'Mile90');
  const dataDir =
    process.env.M90_DATA_DIR || path.join(os.homedir(), 'AppData', 'Roaming', 'jiushililu');
  const storage = path.join(dataDir, 'storage');
  const voiceDir = path.join(dataDir, 'plugin-data', 'voice-input', 'voice');
  const releaseDir = path.join(work, 'release');
  const archiveDir = path.join(releaseDir, 'archive');

  const lockedHeadRes = readGitHeadSha(ROOT);
  if (!lockedHeadRes.ok || !lockedHeadRes.headSha) {
    console.error(`✗ 无法在入口锁定构建基线 Git HEAD SHA：${lockedHeadRes.error ?? 'unknown'}`);
    process.exit(1);
  }
  const lockedHeadSha = lockedHeadRes.headSha;

  const lockedTreeRes = readGitHeadTreeSha(ROOT);
  if (!lockedTreeRes.ok || !lockedTreeRes.treeSha) {
    console.error(`✗ 无法在入口锁定构建基线 Git Tree SHA：${lockedTreeRes.error ?? 'unknown'}`);
    process.exit(1);
  }
  const lockedTreeSha = lockedTreeRes.treeSha;

  let cleanTrackedTree = false;
  let dirtyTreeError = null;
  try {
    assertCleanTrackedTreeForInstall(ROOT);
    cleanTrackedTree = true;
  } catch (err) {
    dirtyTreeError = err instanceof Error ? err.message : String(err);
  }

  if (dryRun) {
    console.log(
      `✓ DRY_RUN lockedHeadSha=${lockedHeadSha} lockedTreeSha=${lockedTreeSha} cleanTrackedTree=${cleanTrackedTree} skipTag=${skipTag}（演练模式，未执行打包、建标或覆装${dirtyTreeError ? `；脏工作树：${dirtyTreeError.replace(/\s+/g, ' ')}` : ''}）`,
    );
    return;
  }

  if (!cleanTrackedTree) {
    console.error(`✗ ${dirtyTreeError}`);
    process.exit(1);
  }

  const locked = checkRelease(ROOT, { head: lockedHeadSha, tree: lockedTreeSha });
  const evidenceDir = path.join(work, 'evidence', 'e2e-real-2026-11-18', 'm6-5', `5-install-${Date.now()}`);

  fs.mkdirSync(evidenceDir, { recursive: true });
  const report = {
    steps: [],
    rollbackTag: null,
    rollbackTagSkipped: skipTag,
    setupFile: null,
    setupSha256: null,
    headSha: lockedHeadSha,
    headTreeSha: lockedTreeSha,
    reviewSha256: locked.digest,
    cleanTrackedTree,
  };
  const step = (name, ok, detail) => {
    report.steps.push({ name, ok, detail });
    console.log(`${ok ? '✓' : '✗'} ${name}${detail === undefined ? '' : ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}`);
    if (!ok) {
      fs.writeFileSync(path.join(evidenceDir, 'install-report.json'), JSON.stringify(report, null, 2));
      process.exit(1);
    }
  };

  const snapshotData = () => {
    const rows = [];
    if (fs.existsSync(storage)) {
      for (const name of fs.readdirSync(storage).sort()) {
        if (!/^jiushililu\.db(?:-wal|-shm)?$/.test(name) && !name.includes('.bak-pre-')) continue;
        const file = path.join(storage, name);
        if (fs.statSync(file).isFile()) {
          rows.push({ name, size: fs.statSync(file).size, sha256: computeFileSha256(file) });
        }
      }
    }
    const walk = (dir, prefix) => {
      if (!fs.existsSync(dir)) return;
      for (const name of fs.readdirSync(dir).sort()) {
        const file = path.join(dir, name);
        const stat = fs.statSync(file);
        if (stat.isDirectory()) walk(file, `${prefix}${name}/`);
        else rows.push({ name: `voice/${prefix}${name}`, size: stat.size, sha256: computeFileSha256(file) });
      }
    };
    walk(voiceDir, '');
    return rows;
  };

  const running = () => {
    const out = execFileSync('tasklist.exe', ['/FO', 'CSV', '/NH'], { encoding: 'utf8' });
    return out.split(/\r?\n/).filter((line) => /^"(九十里路\.exe|electron\.exe)"/i.test(line));
  };

  const archivePreviousInstallers = () => {
    if (!fs.existsSync(releaseDir)) return [];
    fs.mkdirSync(archiveDir, { recursive: true });
    const archived = [];
    for (const name of fs.readdirSync(releaseDir)) {
      if (!/^(?:Jiushililu-(?:Setup|Portable)-.*-x64|九十里路-.*-(?:setup|portable)-x64)\.exe$/i.test(name)) {
        continue;
      }
      const src = path.join(releaseDir, name);
      if (!fs.statSync(src).isFile()) continue;
      const stamp = new Date(fs.statSync(src).mtimeMs).toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const destName = `${path.basename(name, '.exe')}-${stamp}.exe`;
      const dest = path.join(archiveDir, destName);
      if (!fs.existsSync(dest)) {
        fs.renameSync(src, dest);
        archived.push(destName);
      }
    }
    return archived;
  };

  step('入口已锁定构建基线 Git HEAD SHA 与 Tree SHA 且工作树干净', Boolean(lockedHeadSha && lockedTreeSha && cleanTrackedTree), {
    lockedHeadSha,
    lockedTreeSha,
  });
  step('没有运行中的九十里路或 Electron 进程（不强杀，发现就停）', running().length === 0, running());
  const before = snapshotData();
  step('记录正式数据基线', before.length > 0, { files: before.length });

  checkRelease(ROOT, locked);
  const archivedInstallers = archivePreviousInstallers();
  step('归档上一版安装包至 release/archive/', true, { archived: archivedInstallers });

  let preBuildCleanOk = false;
  let preBuildCleanErr = null;
  try {
    assertCleanTrackedTreeForInstall(ROOT);
    preBuildCleanOk = true;
  } catch (err) {
    preBuildCleanErr = err instanceof Error ? err.message : String(err);
  }
  const preBuildHeadRes = readGitHeadSha(ROOT);
  const preBuildTreeRes = readGitHeadTreeSha(ROOT);
  step(
    '打包前复核构建输入与锁定提交完全一致',
    preBuildHeadRes.ok &&
      preBuildHeadRes.headSha === lockedHeadSha &&
      preBuildTreeRes.ok &&
      preBuildTreeRes.treeSha === lockedTreeSha &&
      preBuildCleanOk,
    {
      lockedHeadSha,
      lockedTreeSha,
      error: preBuildHeadRes.error || preBuildTreeRes.error || preBuildCleanErr,
    },
  );

  checkRelease(ROOT, locked);
  const dist = spawnSync(process.execPath, ['scripts/build/run-dist.mjs'], {
    cwd: work,
    env: { ...process.env, M90_RELEASE_REVIEW_SHA256: locked.digest },
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  fs.writeFileSync(path.join(evidenceDir, 'dist.log'), `${dist.stdout ?? ''}\n${dist.stderr ?? ''}`);
  step('打包 run-dist.mjs 成功', dist.status === 0, {
    exit: dist.status,
    tail: (dist.stdout ?? '').trim().split('\n').slice(-3),
  });

  checkRelease(ROOT, locked);
  const pkg = JSON.parse(fs.readFileSync(path.join(work, 'package.json'), 'utf8'));
  const setupFile = `Jiushililu-Setup-${pkg.version}-x64.exe`;
  const setupPath = path.join(releaseDir, setupFile);
  const digests = [...dist.stdout.matchAll(/^DIST_SETUP_SHA256=([a-f0-9]{64})$/gm)];
  report.setupFile = setupFile;
  if (digests.length !== 1 || !fs.lstatSync(setupPath, { throwIfNoEntry: false })?.isFile()) {
    step('本轮安装包或打包摘要缺失或不唯一', false, null);
    return;
  }

  runWithPinnedSetupInstaller({
    setupPath,
    onPinned: (pinned) => {
      report.setupSha256 = pinned.sha256;
      step(
        '找到本轮 ASCII 安装包 Jiushililu-Setup-*-x64.exe 并建立只读共享内核绑定',
        digests[0][1] === pinned.sha256 && pinned.isAlive(),
        {
          file: setupFile,
          finalPath: pinned.finalPath,
          dev: pinned.dev,
          ino: pinned.ino,
          size: pinned.size,
          sha256: pinned.sha256,
        },
      );

      const builtAsar = path.join(releaseDir, 'win-unpacked', 'resources', 'app.asar');
      step('构建产物 app.asar 存在', fs.existsSync(builtAsar));

      let packedInputsOk = false;
      let packedInputsErr = null;
      let packedCheckedCount = 0;
      let setupArchiveApp64Sha256 = null;
      try {
        const extracted = extractSetupArchiveOfficialPlugins({
          setupPath: pinned.finalPath,
          cwd: work,
        });
        setupArchiveApp64Sha256 = extracted.app64Sha256;
        try {
          const setupChk = assertPackagedOfficialPluginsMatchLockedHead({
            cwd: work,
            releaseDir,
            headSha: lockedHeadSha,
            officialPackedDirOverride: extracted.officialPluginsDir,
          });
          const unpackedChk = assertPackagedOfficialPluginsMatchLockedHead({
            cwd: work,
            releaseDir,
            headSha: lockedHeadSha,
          });
          packedInputsOk = setupChk.ok && unpackedChk.ok;
          packedCheckedCount = setupChk.checkedCount;
        } finally {
          extracted.cleanup();
        }
      } catch (err) {
        packedInputsErr = err instanceof Error ? err.message : String(err);
      }
      step('核对 Setup 归档及构建产物 official-plugins 清单与锁定提交完全一致', packedInputsOk && pinned.isAlive(), {
        checkedCount: packedCheckedCount,
        setupSha256: pinned.sha256,
        app64Sha256: setupArchiveApp64Sha256,
        error: packedInputsErr,
      });

      let artifactGateOk = false;
      let artifactGateErr = null;
      let artifactReceiptSha256 = null;
      try {
        const artifactGate = verifyPinnedInstallerPreInstall({
          rootDir: ROOT,
          releaseDir,
          setupPath: pinned.finalPath,
          setupSha256: pinned.sha256,
          lockedHeadSha,
          lockedTreeSha,
          reviewSha256: locked.digest,
        });
        artifactGateOk = true;
        artifactReceiptSha256 = artifactGate.artifactReceiptSha256;
      } catch (err) {
        artifactGateErr = err instanceof Error ? err.message : String(err);
      }
      step(
        '覆装前强制核验解包制品与 Setup 载荷许可完整性、路线 A 政策与 Stage 2 回执绑定',
        artifactGateOk && pinned.isAlive(),
        {
          artifactReceiptSha256,
          setupSha256: pinned.sha256,
          error: artifactGateErr,
        },
      );

      checkRelease(ROOT, locked);
      step('建标前安装包内核锁仍有效', pinned.isAlive());
      const tagRes = createPreInstallRollbackTag({
        cwd: work,
        version: pkg.version,
        headSha: lockedHeadSha,
        headTreeSha: lockedTreeSha,
        setupFile,
        setupSha256: pinned.sha256,
        installDir: appDir,
      });
      report.rollbackTag = tagRes.ok ? tagRes.tagName : null;
      step(
        `覆装前显式对锁定 SHA 创建本地回退 Git Tag（绝不推送）${tagRes.tagName ? ` ${tagRes.tagName}` : ''}`,
        tagRes.ok && pinned.isAlive(),
        tagRes.ok
          ? { rollbackTag: tagRes.tagName, headSha: tagRes.headSha, headTreeSha: tagRes.headTreeSha, setupFile, setupSha256: pinned.sha256 }
          : { error: tagRes.error },
      );

      const preInstallHeadRes = readGitHeadSha(ROOT);
      const preInstallTreeRes = readGitHeadTreeSha(ROOT);
      let preInstallCleanOk = false;
      let preInstallCleanErr = null;
      try {
        assertCleanTrackedTreeForInstall(ROOT);
        preInstallCleanOk = true;
      } catch (err) {
        preInstallCleanErr = err instanceof Error ? err.message : String(err);
      }
      checkRelease(ROOT, locked);
      let pinnedStatMatch;
      try {
        const curStat = fs.lstatSync(pinned.finalPath, { bigint: true });
        pinnedStatMatch =
          !curStat.isSymbolicLink() &&
          curStat.isFile() &&
          curStat.dev.toString() === pinned.dev &&
          curStat.ino.toString() === pinned.ino;
      } catch {
        pinnedStatMatch = false;
      }
      const preInstallInputsMatch =
        preInstallHeadRes.ok && preInstallHeadRes.headSha === lockedHeadSha &&
        preInstallTreeRes.ok && preInstallTreeRes.treeSha === lockedTreeSha &&
        preInstallCleanOk &&
        pinned.isAlive() &&
        pinnedStatMatch;
      step(
        '启动 setup.exe 前复核 Git HEAD SHA、Tree SHA 未漂移且已锁定 Setup 文件身份一致',
        preInstallInputsMatch,
        {
          lockedHeadSha,
          currentHeadSha: preInstallHeadRes.headSha,
          lockedTreeSha,
          currentTreeSha: preInstallTreeRes.treeSha,
          cleanTrackedTree: preInstallCleanOk,
          pinAlive: pinned.isAlive(),
          pinnedStatMatch,
          error: preInstallHeadRes.error || preInstallTreeRes.error || preInstallCleanErr,
        },
      );

      const install = spawnSync(pinned.finalPath, ['/S', `/D=${appDir}`], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 10 * 60 * 1000,
      });
      step(`静默覆装 /S /D=${appDir}`, install.status === 0 && pinned.isAlive(), {
        exit: install.status,
        pinAliveAfterSpawn: pinned.isAlive(),
        error: install.error?.message ?? null,
      });
    },
  });

  const builtAsar = path.join(releaseDir, 'win-unpacked', 'resources', 'app.asar');

  const resourcesDir = path.join(appDir, 'resources');
  const aclOut = execFileSync('icacls', [resourcesDir], { encoding: 'utf8', windowsHide: true });
  const aclOk = /(?:S-1-15-2-1|ALL APPLICATION PACKAGES)/i.test(aclOut) && /\(RX\)/i.test(aclOut);
  step('安装 resources 目录 ACL 包含 ALL APPLICATION PACKAGES (RX)', aclOk, aclOut.trim().split(/\r?\n/).slice(0, 6));

  const installedAsar = path.join(resourcesDir, 'app.asar');
  const a = { size: fs.statSync(builtAsar).size, sha256: computeFileSha256(builtAsar) };
  const b = fs.existsSync(installedAsar)
    ? { size: fs.statSync(installedAsar).size, sha256: computeFileSha256(installedAsar) }
    : null;
  step('安装版 app.asar 与构建产物逐字节一致', Boolean(b) && a.size === b.size && a.sha256 === b.sha256, {
    built: a,
    installed: b,
  });

  const iconCandidates = [
    path.join(resourcesDir, 'resources', 'icon.ico'),
    path.join(resourcesDir, 'icon.ico'),
  ];
  const physicalIcon = iconCandidates.find((p) => fs.existsSync(p)) ?? null;
  step('物理任务栏图标 icon.ico 已随包分发到 resources', Boolean(physicalIcon), physicalIcon);

  const exeIconCheck = verifyExecutableEmbedsIcoEntries(
    path.join(appDir, '九十里路.exe'),
    path.join(work, 'resources', 'icon.ico'),
  );
  step('安装版主程序内嵌完整多尺寸 icon.ico 帧', exeIconCheck.ok, exeIconCheck);

  const appIdIntegrity = verifyStartMenuAppIdIntegrity({
    appId: 'com.jiushililu.desktop',
    expectedExePath: path.join(appDir, '九十里路.exe'),
    expectedName: '九十里路',
  });
  step(
    '开始菜单快捷方式与 AppsFolder (com.jiushililu.desktop) 未被劫持',
    appIdIntegrity.ok,
    appIdIntegrity,
  );

  const officialPluginManifests = Object.fromEntries(
    ['voice-input', 'sticker-pack', 'hardware-diagnostics'].map((id) => [
      id, fs.existsSync(path.join(resourcesDir, 'official-plugins', id, 'manifest.json')),
    ]),
  );
  const hasBuiltinPlugins = fs.existsSync(path.join(resourcesDir, 'plugins'));
  step(
    '官方可选装插件源 official-plugins/ 分发完整且默认不占 builtin',
    Object.values(officialPluginManifests).every(Boolean) && !hasBuiltinPlugins,
    { officialPluginManifests, hasBuiltinPlugins },
  );

  const after = snapshotData();
  const diff = before
    .filter((row) => {
      const match = after.find((x) => x.name === row.name);
      return !match || match.size !== row.size || match.sha256 !== row.sha256;
    })
    .map((row) => row.name)
    .concat(after.filter((x) => !before.some((row) => row.name === x.name)).map((x) => `新增:${x.name}`));
  step('正式数据（库、备份、语音模型）覆装前后零变化', diff.length === 0, diff.length ? diff : { files: after.length });
  step('装后没有自动启动正式版', running().length === 0, running());

  report.before = before;
  report.after = after;
  fs.writeFileSync(path.join(evidenceDir, 'install-report.json'), JSON.stringify(report, null, 2));
  console.log(`INSTALL_OK evidence=${evidenceDir}`);
}

const isMainModule =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMainModule) {
  runInstall();
}
